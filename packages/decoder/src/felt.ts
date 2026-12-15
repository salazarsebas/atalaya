/** The Starknet field prime: 2^251 + 17 * 2^192 + 1. */
export const FIELD_PRIME = 2n ** 251n + 17n * 2n ** 192n + 1n;

const U128_MAX = 2n ** 128n - 1n;
const SHORT_STRING_MAX_BYTES = 31;

export class DecodeError extends Error {
	override name = "DecodeError";
}

/** Parses a felt from a hex string, decimal string, bigint or number, and checks it is inside the field. */
export function toFelt(value: string | bigint | number): bigint {
	let felt: bigint;
	try {
		felt = BigInt(value);
	} catch {
		throw new DecodeError(`not a valid felt: ${String(value)}`);
	}
	if (felt < 0n || felt >= FIELD_PRIME) {
		throw new DecodeError(`felt out of range: ${String(value)}`);
	}
	return felt;
}

/** Cairo serializes `bool` as a single felt that must be 0 or 1. */
export function decodeBool(felt: bigint): boolean {
	if (felt === 0n) return false;
	if (felt === 1n) return true;
	throw new DecodeError(`expected 0 or 1 for bool, got ${felt}`);
}

/** Unsigned integers up to `u128` fit in one felt. Checks the value fits in `bits`. */
export function decodeUnsigned(
	felt: bigint,
	bits: 8 | 16 | 32 | 64 | 128,
): bigint {
	if (felt >= 2n ** BigInt(bits)) {
		throw new DecodeError(`value ${felt} does not fit in u${bits}`);
	}
	return felt;
}

/**
 * Signed integers are serialized as field elements, so a negative value -x
 * arrives as FIELD_PRIME - x.
 */
export function decodeSigned(
	felt: bigint,
	bits: 8 | 16 | 32 | 64 | 128,
): bigint {
	const limit = 2n ** BigInt(bits - 1);
	const value = felt > FIELD_PRIME / 2n ? felt - FIELD_PRIME : felt;
	if (value < -limit || value >= limit) {
		throw new DecodeError(`value ${value} does not fit in i${bits}`);
	}
	return value;
}

/** `u256` is a struct of two `u128` limbs serialized as (low, high). */
export function decodeU256(low: bigint, high: bigint): bigint {
	if (low > U128_MAX || high > U128_MAX) {
		throw new DecodeError("u256 limbs must each fit in 128 bits");
	}
	return (high << 128n) + low;
}

/** Decodes a Cairo short string: up to 31 ASCII bytes packed big-endian into one felt. */
export function decodeShortString(felt: bigint): string {
	return bytesToString(feltToBytes(felt, null));
}

/**
 * Decodes a `ByteArray` starting at `offset`. The layout is
 * [full_words_len, ...full_words, pending_word, pending_word_len], where every
 * full word holds exactly 31 bytes. Returns the string and how many felts it used.
 */
export function decodeByteArray(
	felts: readonly bigint[],
	offset = 0,
): { value: string; consumed: number } {
	const count = Number(at(felts, offset));
	const bytes: number[] = [];
	for (let i = 0; i < count; i++) {
		bytes.push(
			...feltToBytes(at(felts, offset + 1 + i), SHORT_STRING_MAX_BYTES),
		);
	}
	const pendingWord = at(felts, offset + 1 + count);
	const pendingLen = Number(at(felts, offset + 2 + count));
	if (pendingLen >= SHORT_STRING_MAX_BYTES) {
		throw new DecodeError(
			`pending word length must be below 31, got ${pendingLen}`,
		);
	}
	bytes.push(...feltToBytes(pendingWord, pendingLen));
	return { value: bytesToString(bytes), consumed: count + 3 };
}

function at(felts: readonly bigint[], index: number): bigint {
	const felt = felts[index];
	if (felt === undefined) {
		throw new DecodeError(`unexpected end of data at index ${index}`);
	}
	return felt;
}

/** Big-endian bytes of a felt. With `length`, the output is left-padded to that size. */
function feltToBytes(felt: bigint, length: number | null): number[] {
	const bytes: number[] = [];
	let rest = felt;
	while (rest > 0n) {
		bytes.unshift(Number(rest & 0xffn));
		rest >>= 8n;
	}
	if (bytes.length > SHORT_STRING_MAX_BYTES) {
		throw new DecodeError(`felt ${felt} is wider than 31 bytes`);
	}
	if (length !== null) {
		if (bytes.length > length) {
			throw new DecodeError(`felt ${felt} is wider than ${length} bytes`);
		}
		while (bytes.length < length) bytes.unshift(0);
	}
	return bytes;
}

const utf8 = new TextDecoder("utf-8", { fatal: false });

function bytesToString(bytes: number[]): string {
	return utf8.decode(new Uint8Array(bytes));
}
