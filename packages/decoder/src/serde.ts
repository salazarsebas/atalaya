import type { Abi } from "./abi";
import type { AbiType, PrimitiveName } from "./abi-type";
import {
	DecodeError,
	decodeBool,
	decodeByteArray,
	decodeSigned,
	decodeU256,
	decodeUnsigned,
	FIELD_PRIME,
} from "./felt";

/**
 * A decoded Cairo value. Integers, felts and addresses are bigints, `()` is
 * null, arrays and tuples are arrays, structs are objects keyed by member name
 * and enums (including `Option`) are `{ variant, value }`.
 */
export type DecodedValue =
	| bigint
	| boolean
	| string
	| null
	| DecodedValue[]
	| DecodedEnum
	| DecodedStruct;

export interface DecodedEnum {
	variant: string;
	value: DecodedValue;
}

export interface DecodedStruct {
	readonly [member: string]: DecodedValue;
}

const U32_LIMIT = 2n ** 32n;

/** Reads felts in order from one serialized sequence, such as event keys or data. */
export class FeltReader {
	private position = 0;

	constructor(
		private readonly felts: readonly bigint[],
		private readonly label: string,
	) {}

	get remaining(): number {
		return this.felts.length - this.position;
	}

	next(): bigint {
		const felt = this.felts[this.position];
		if (felt === undefined) {
			throw new DecodeError(
				`${this.label} run short at index ${this.position}`,
			);
		}
		this.position++;
		return felt;
	}

	byteArray(): string {
		const { value, consumed } = decodeByteArray(this.felts, this.position);
		this.position += consumed;
		return value;
	}

	expectEnd(): void {
		if (this.remaining > 0) {
			throw new DecodeError(`${this.remaining} ${this.label} left over`);
		}
	}
}

/** Deserializes one value of `type` the way Cairo's `Serde` does. */
export function decodeValue(
	abi: Abi,
	type: AbiType,
	reader: FeltReader,
): DecodedValue {
	switch (type.kind) {
		case "primitive":
			return decodePrimitive(type.name, reader);
		case "unit":
			return null;
		case "array": {
			const length = reader.next();
			if (length >= U32_LIMIT || length > BigInt(reader.remaining)) {
				throw new DecodeError(
					`array length ${length} exceeds the ${reader.remaining} felts left`,
				);
			}
			return Array.from({ length: Number(length) }, () =>
				decodeValue(abi, type.element, reader),
			);
		}
		case "fixed_array":
			return Array.from({ length: type.length }, () =>
				decodeValue(abi, type.element, reader),
			);
		case "tuple":
			return type.elements.map((element) => decodeValue(abi, element, reader));
		case "bounded_int": {
			const felt = reader.next();
			const value = felt > FIELD_PRIME / 2n ? felt - FIELD_PRIME : felt;
			if (value < type.min || value > type.max) {
				throw new DecodeError(
					`value ${value} is outside BoundedInt<${type.min}, ${type.max}>`,
				);
			}
			return value;
		}
		case "non_zero": {
			const value = decodeValue(abi, type.inner, reader);
			if (value === 0n) throw new DecodeError("NonZero value is zero");
			return value;
		}
		case "struct": {
			const struct = abi.structs.get(type.name);
			if (struct === undefined) {
				throw new DecodeError(`unknown struct ${type.name}`);
			}
			return Object.fromEntries(
				struct.members.map((member) => [
					member.name,
					decodeValue(abi, member.type, reader),
				]),
			);
		}
		case "enum": {
			const enumType = abi.enums.get(type.name);
			if (enumType === undefined) {
				throw new DecodeError(`unknown enum ${type.name}`);
			}
			const index = reader.next();
			const variant =
				index < BigInt(enumType.variants.length)
					? enumType.variants[Number(index)]
					: undefined;
			if (variant === undefined) {
				throw new DecodeError(`${type.name} has no variant ${index}`);
			}
			return {
				variant: variant.name,
				value: decodeValue(abi, variant.type, reader),
			};
		}
	}
}

function decodePrimitive(
	name: PrimitiveName,
	reader: FeltReader,
): DecodedValue {
	switch (name) {
		case "felt252":
			return reader.next();
		case "bool":
			return decodeBool(reader.next());
		case "u8":
		case "u16":
		case "u32":
		case "u64":
		case "u128":
			return decodeUnsigned(reader.next(), unsignedBits(name));
		case "i8":
		case "i16":
		case "i32":
		case "i64":
		case "i128":
			return decodeSigned(reader.next(), unsignedBits(name));
		case "u256": {
			const low = reader.next();
			return decodeU256(low, reader.next());
		}
		case "contract_address":
		case "class_hash":
		case "storage_address":
			return below(reader.next(), 251, name);
		case "eth_address":
			return below(reader.next(), 160, name);
		case "bytes31":
			return below(reader.next(), 248, name);
		case "byte_array":
			return reader.byteArray();
	}
}

function unsignedBits(name: string): 8 | 16 | 32 | 64 | 128 {
	return Number(name.slice(1)) as 8 | 16 | 32 | 64 | 128;
}

function below(felt: bigint, bits: number, name: string): bigint {
	if (felt >= 2n ** BigInt(bits)) {
		throw new DecodeError(`value ${felt} does not fit in ${name}`);
	}
	return felt;
}
