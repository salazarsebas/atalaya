import {
	type Abi,
	type AbiEvent,
	type AbiFunction,
	type AbiParam,
	type AbiStruct,
	asArray,
	asObject,
	asString,
	duplicate,
	type Entry,
} from "./abi";
import type { AbiType } from "./abi-type";
import { DecodeError } from "./felt";

/**
 * Parses the ABI of a Cairo 0 (deprecated) class, the JSON array stored in
 * its `abi`, into the same tree as a Sierra ABI:
 *
 * - `felt` is a `felt252`; a struct named `Uint256` with exactly `low: felt`
 *   and `high: felt` is a `u256`; tuples are tuples, and the names of a named
 *   tuple are dropped, so it decodes positionally.
 * - An argument `x: T*` must follow `x_len: felt`, as the compiler requires;
 *   the pair becomes one `x: Array<T>`, which serializes the same way.
 * - The `@raw_input` signature `(selector, calldata_size, calldata: felt*)`
 *   gives `inputs: null` and the `@raw_output` return
 *   `(retdata_size, retdata: felt*)` gives `outputs: null`: those felts are
 *   passed through unencoded.
 * - Events are Cairo 1.0 style `legacy` events: the compiler emits the event
 *   selector as the only key and every member in data. A name declared more
 *   than once, as when a contract imports a library that declares it too,
 *   goes to `ambiguousEvents` instead: every declaration is still checked.
 *
 * Throws `DecodeError` on anything the Cairo 0 compiler does not produce.
 */
export function parseCairo0Abi(entries: readonly unknown[]): Abi {
	const items = entries.map((item) => asObject(item, "abi entry"));
	const types = new Cairo0Types(items);
	const functions = new Map<string, AbiFunction>();
	const events = new Map<string, AbiEvent>();
	const declarations = new Map<string, number>();
	for (const item of items) {
		const type = asString(item.type, "abi entry type");
		const name = asString(item.name, `${type} name`);
		switch (type) {
			case "struct":
				break;
			case "event":
				declarations.set(name, (declarations.get(name) ?? 0) + 1);
				if (asArray(item.keys, `event ${name} keys`).length > 0) {
					throw new DecodeError(
						`event ${name} declares keys, which Cairo 0 events do not have`,
					);
				}
				events.set(name, {
					kind: "legacy",
					name,
					inputs: types.params(item.data, `event ${name} data`),
				});
				break;
			case "function":
			case "l1_handler":
			case "constructor":
				if (functions.has(name)) duplicate("function", name);
				functions.set(name, types.function(item, type, name));
				break;
			default:
				throw new DecodeError(`unknown Cairo 0 abi entry type ${type}`);
		}
	}
	const ambiguousEvents = new Map<string, number>();
	for (const [name, count] of declarations) {
		if (count === 1) continue;
		events.delete(name);
		ambiguousEvents.set(name, count);
	}
	return {
		functions,
		events,
		ambiguousEvents,
		structs: types.structs,
		enums: new Map(),
		interfaces: new Map(),
		impls: new Map(),
	};
}

const RAW_INPUT = [
	["selector", "felt"],
	["calldata_size", "felt"],
	["calldata", "felt*"],
];
const RAW_OUTPUT = [
	["retdata_size", "felt"],
	["retdata", "felt*"],
];

/** True when an argument list is exactly the given raw signature. */
function isRaw(value: unknown, raw: readonly string[][]): boolean {
	return (
		Array.isArray(value) &&
		value.length === raw.length &&
		value.every(
			(param, i) =>
				typeof param === "object" &&
				param !== null &&
				param.name === raw[i]?.[0] &&
				param.type === raw[i]?.[1],
		)
	);
}

class Cairo0Types {
	readonly structs = new Map<string, AbiStruct>();
	private readonly entries = new Map<string, Entry>();
	private readonly sizes = new Map<string, number>();
	private readonly resolved = new Map<string, AbiType>();
	private readonly visiting = new Set<string>();

	constructor(items: readonly Entry[]) {
		for (const item of items) {
			if (item.type !== "struct") continue;
			const name = asString(item.name, "struct name");
			if (this.entries.has(name)) duplicate("struct", name);
			this.entries.set(name, item);
		}
		for (const name of this.entries.keys()) this.struct(name);
	}

	function(item: Entry, type: string, name: string): AbiFunction {
		const context = `${type} ${name}`;
		const inputs = isRaw(item.inputs, RAW_INPUT)
			? null
			: this.params(item.inputs, `${context} inputs`);
		if (type === "constructor") {
			return { kind: "constructor", name, inputs, interface: null };
		}
		const outputs = isRaw(item.outputs, RAW_OUTPUT)
			? null
			: this.params(item.outputs, `${context} outputs`);
		const mutability = item.stateMutability;
		if (mutability !== undefined && mutability !== "view") {
			throw new DecodeError(
				`${context} has invalid stateMutability ${JSON.stringify(mutability)}`,
			);
		}
		return {
			kind: type === "l1_handler" ? "l1_handler" : "function",
			name,
			inputs,
			outputs: outputs?.map((output) => output.type) ?? null,
			stateMutability: mutability ?? "external",
			interface: null,
		};
	}

	/** Parses an argument list, folding each `x_len: felt, x: T*` pair into `x: Array<T>`. */
	params(value: unknown, context: string): AbiParam[] {
		const list = asArray(value, context).map((item) => {
			const param = asObject(item, context);
			const name = asString(param.name, `${context} name`);
			return { name, type: asString(param.type, `${context} ${name} type`) };
		});
		const params: AbiParam[] = [];
		for (const [i, param] of list.entries()) {
			const where = `${context} ${param.name}`;
			if (!param.type.endsWith("*")) {
				params.push({ name: param.name, type: this.type(param.type, where) });
				continue;
			}
			const length = list[i - 1];
			if (length?.name !== `${param.name}_len` || length.type !== "felt") {
				throw new DecodeError(
					`${where} is a pointer not preceded by ${param.name}_len: felt`,
				);
			}
			params[params.length - 1] = {
				name: param.name,
				type: {
					kind: "array",
					element: this.type(param.type.slice(0, -1), where),
				},
			};
		}
		return params;
	}

	/** Parses a pointer-free type name. */
	type(source: string, context: string): AbiType {
		return this.parse(source, context).type;
	}

	private parse(source: string, context: string): Sized {
		const parser = new Cairo0TypeParser(source, context, (name) => {
			if (!this.entries.has(name)) return null;
			return this.struct(name);
		});
		return parser.parse();
	}

	private struct(name: string): Sized {
		const done = this.resolved.get(name);
		const size = this.sizes.get(name);
		if (done !== undefined && size !== undefined) return { type: done, size };
		if (this.visiting.has(name)) {
			throw new DecodeError(`struct ${name} contains itself`);
		}
		this.visiting.add(name);
		const item = this.entries.get(name) as Entry;
		const context = `struct ${name}`;
		const members: AbiParam[] = [];
		const felts: string[] = [];
		let offset = 0;
		for (const raw of asArray(item.members, `${context} members`)) {
			const member = asObject(raw, `${context} member`);
			const memberName = asString(member.name, `${context} member name`);
			const where = `${context} member ${memberName}`;
			if (member.offset !== offset) {
				throw new DecodeError(
					`${where} has offset ${JSON.stringify(member.offset)}, expected ${offset}`,
				);
			}
			const typeName = asString(member.type, `${where} type`);
			const sized = this.parse(typeName, where);
			members.push({ name: memberName, type: sized.type });
			felts.push(`${memberName}: ${typeName}`);
			offset += sized.size;
		}
		if (item.size !== offset) {
			throw new DecodeError(
				`${context} has size ${JSON.stringify(item.size)}, but its members take ${offset}`,
			);
		}
		this.visiting.delete(name);
		this.structs.set(name, { name, members });
		const type: AbiType =
			name === "Uint256" && felts.join(", ") === "low: felt, high: felt"
				? { kind: "primitive", name: "u256" }
				: { kind: "struct", name };
		this.resolved.set(name, type);
		this.sizes.set(name, offset);
		return { type, size: offset };
	}
}

/** A type and the number of felts it occupies. */
interface Sized {
	type: AbiType;
	size: number;
}

/**
 * Parses a Cairo 0 type as the compiler formats it in an ABI: `felt`, a
 * struct name, or a tuple such as `(felt, Uint256)`, `(felt,)` or
 * `(a: felt, b: felt)`, where older compilers write `a : felt`. Pointers are
 * rejected: only a top-level argument may be one.
 */
class Cairo0TypeParser {
	private pos = 0;

	constructor(
		private readonly source: string,
		private readonly context: string,
		private readonly struct: (name: string) => Sized | null,
	) {}

	parse(): Sized {
		const sized = this.parseType();
		this.skipSpace();
		if (this.pos !== this.source.length) this.fail("unexpected trailing input");
		return sized;
	}

	private parseType(): Sized {
		this.skipSpace();
		const sized = this.source[this.pos] === "(" ? this.tuple() : this.named();
		this.skipSpace();
		if (this.source[this.pos] === "*")
			this.fail("pointers are only allowed as arguments");
		return sized;
	}

	private tuple(): Sized {
		this.pos++;
		const elements: AbiType[] = [];
		let size = 0;
		for (;;) {
			this.skipSpace();
			if (this.eat(")")) break;
			const name = /^([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(this.rest());
			if (name !== null) this.pos += name[0].length;
			const element = this.parseType();
			elements.push(element.type);
			size += element.size;
			this.skipSpace();
			if (this.eat(")")) break;
			if (!this.eat(",")) this.fail("expected ',' or ')' in tuple");
		}
		return {
			type:
				elements.length === 0 ? { kind: "unit" } : { kind: "tuple", elements },
			size,
		};
	}

	private named(): Sized {
		const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.rest())?.[0];
		if (name === undefined) this.fail("expected a type");
		this.pos += name.length;
		if (name === "felt")
			return { type: { kind: "primitive", name: "felt252" }, size: 1 };
		const struct = this.struct(name);
		if (struct === null) this.fail(`unknown type ${name}`);
		return struct;
	}

	private rest(): string {
		return this.source.slice(this.pos);
	}

	private skipSpace(): void {
		while (this.source[this.pos] === " ") this.pos++;
	}

	private eat(token: string): boolean {
		if (this.source[this.pos] !== token) return false;
		this.pos++;
		return true;
	}

	private fail(message: string): never {
		throw new DecodeError(
			`${this.context}: invalid Cairo 0 type ${JSON.stringify(this.source)} at ${this.pos}: ${message}`,
		);
	}
}
