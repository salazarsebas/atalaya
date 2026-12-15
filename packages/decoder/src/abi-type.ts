import { DecodeError } from "./felt";

export type PrimitiveName =
	| "felt252"
	| "bool"
	| "u8"
	| "u16"
	| "u32"
	| "u64"
	| "u128"
	| "u256"
	| "i8"
	| "i16"
	| "i32"
	| "i64"
	| "i128"
	| "contract_address"
	| "class_hash"
	| "storage_address"
	| "eth_address"
	| "bytes31"
	| "byte_array";

/**
 * A Cairo type as it appears in a Sierra ABI. Structs and enums are references
 * by their exact ABI name, to be looked up in `Abi.structs` and `Abi.enums`.
 */
export type AbiType =
	| { kind: "primitive"; name: PrimitiveName }
	| { kind: "unit" }
	| { kind: "array"; element: AbiType }
	| { kind: "fixed_array"; element: AbiType; length: number }
	| { kind: "tuple"; elements: AbiType[] }
	| { kind: "bounded_int"; min: bigint; max: bigint }
	| { kind: "non_zero"; inner: AbiType }
	| { kind: "struct"; name: string }
	| { kind: "enum"; name: string };

/** Known core types. They take precedence over any definition the ABI carries for the same name. */
const PRIMITIVES: ReadonlyMap<string, PrimitiveName> = new Map([
	["core::felt252", "felt252"],
	["core::bool", "bool"],
	["core::integer::u8", "u8"],
	["core::integer::u16", "u16"],
	["core::integer::u32", "u32"],
	["core::integer::u64", "u64"],
	["core::integer::u128", "u128"],
	["core::integer::u256", "u256"],
	["core::integer::i8", "i8"],
	["core::integer::i16", "i16"],
	["core::integer::i32", "i32"],
	["core::integer::i64", "i64"],
	["core::integer::i128", "i128"],
	["core::starknet::contract_address::ContractAddress", "contract_address"],
	["core::starknet::class_hash::ClassHash", "class_hash"],
	["core::starknet::storage_access::StorageAddress", "storage_address"],
	["core::starknet::eth_address::EthAddress", "eth_address"],
	["core::bytes_31::bytes31", "bytes31"],
	["core::byte_array::ByteArray", "byte_array"],
]);

/** Resolves a name that is neither a core type nor generic over core types. */
export type NamedTypeResolver = (name: string) => "struct" | "enum" | null;

/**
 * Parses an ABI type name such as `core::array::Span::<core::felt252>`,
 * `(core::felt252, core::bool)` or `[core::integer::u8; 4]`. A snapshot `@T`
 * serializes like `T` and parses as `T`.
 */
export function parseTypeName(
	name: string,
	resolve: NamedTypeResolver,
): AbiType {
	const parser = new TypeNameParser(name, resolve);
	const type = parser.parseType();
	parser.expectEnd();
	return type;
}

type GenericArg = { type: AbiType } | { literal: bigint };

class TypeNameParser {
	private pos = 0;

	constructor(
		private readonly source: string,
		private readonly resolve: NamedTypeResolver,
	) {}

	parseType(): AbiType {
		if (this.eat("@")) return this.parseType();
		if (this.peek() === "(") return this.parseTuple();
		if (this.peek() === "[") return this.parseFixedArray();
		return this.parsePath();
	}

	expectEnd(): void {
		if (this.pos !== this.source.length) this.fail("unexpected trailing input");
	}

	private parseTuple(): AbiType {
		this.expect("(");
		const elements: AbiType[] = [];
		while (!this.eat(")")) {
			elements.push(this.parseType());
			if (!this.eat(", ") && !this.eat(",") && this.peek() !== ")") {
				this.fail("expected ',' or ')' in tuple");
			}
		}
		return elements.length === 0
			? { kind: "unit" }
			: { kind: "tuple", elements };
	}

	private parseFixedArray(): AbiType {
		this.expect("[");
		const element = this.parseType();
		this.expect("; ");
		const length = this.parseInteger();
		this.expect("]");
		if (length < 0n || length > BigInt(Number.MAX_SAFE_INTEGER)) {
			this.fail("invalid fixed array length");
		}
		return { kind: "fixed_array", element, length: Number(length) };
	}

	private parsePath(): AbiType {
		const start = this.pos;
		const segments: string[] = [];
		let args: GenericArg[] = [];
		for (;;) {
			const segment = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.rest())?.[0];
			if (segment === undefined) this.fail("expected a path segment");
			segments.push(segment);
			this.pos += segment.length;
			if (!this.eat("::")) break;
			if (this.peek() === "<") {
				args = this.parseGenericArgs();
				break;
			}
		}
		const base = segments.join("::");
		const fullName = this.source.slice(start, this.pos);
		const builtin = this.builtin(base, args);
		if (builtin !== null) return builtin;
		const named = this.resolve(fullName);
		if (named === null) this.fail(`unknown type ${fullName}`);
		return { kind: named, name: fullName };
	}

	private builtin(base: string, args: GenericArg[]): AbiType | null {
		const primitive = PRIMITIVES.get(base);
		if (primitive !== undefined) {
			if (args.length > 0) this.fail(`${base} takes no generic arguments`);
			return { kind: "primitive", name: primitive };
		}
		switch (base) {
			case "core::array::Array":
			case "core::array::Span":
				return { kind: "array", element: this.typeArg(base, args) };
			case "core::zeroable::NonZero":
				return { kind: "non_zero", inner: this.typeArg(base, args) };
			case "core::internal::bounded_int::BoundedInt": {
				const [min, max] = args;
				if (
					args.length !== 2 ||
					min === undefined ||
					max === undefined ||
					!("literal" in min) ||
					!("literal" in max) ||
					min.literal > max.literal
				) {
					this.fail(`${base} takes two ordered integer bounds`);
				}
				return { kind: "bounded_int", min: min.literal, max: max.literal };
			}
			default:
				return null;
		}
	}

	private typeArg(base: string, args: GenericArg[]): AbiType {
		const [arg] = args;
		if (args.length !== 1 || arg === undefined || !("type" in arg)) {
			this.fail(`${base} takes one type argument`);
		}
		return arg.type;
	}

	private parseGenericArgs(): GenericArg[] {
		this.expect("<");
		const args: GenericArg[] = [];
		do {
			args.push(
				/^-?[0-9]/.test(this.rest())
					? { literal: this.parseInteger() }
					: { type: this.parseType() },
			);
		} while (this.eat(", "));
		this.expect(">");
		return args;
	}

	private parseInteger(): bigint {
		const literal = /^-?[0-9]+/.exec(this.rest())?.[0];
		if (literal === undefined) this.fail("expected an integer");
		this.pos += literal.length;
		return BigInt(literal);
	}

	private peek(): string | undefined {
		return this.source[this.pos];
	}

	private rest(): string {
		return this.source.slice(this.pos);
	}

	private eat(token: string): boolean {
		if (!this.source.startsWith(token, this.pos)) return false;
		this.pos += token.length;
		return true;
	}

	private expect(token: string): void {
		if (!this.eat(token)) this.fail(`expected '${token}'`);
	}

	private fail(message: string): never {
		throw new DecodeError(
			`invalid type name ${JSON.stringify(this.source)} at ${this.pos}: ${message}`,
		);
	}
}
