import { describe, expect, test } from "bun:test";
import {
	DecodeError,
	decodeBool,
	decodeByteArray,
	decodeShortString,
	decodeSigned,
	decodeU256,
	decodeUnsigned,
	FIELD_PRIME,
	toFelt,
} from "./felt";

describe("toFelt", () => {
	test("parses hex and decimal input", () => {
		expect(toFelt("0x1a")).toBe(26n);
		expect(toFelt("26")).toBe(26n);
		expect(toFelt(26)).toBe(26n);
	});

	test("rejects values outside the field", () => {
		expect(() => toFelt(FIELD_PRIME)).toThrow(DecodeError);
		expect(() => toFelt(-1n)).toThrow(DecodeError);
		expect(() => toFelt("not a number")).toThrow(DecodeError);
	});
});

describe("decodeBool", () => {
	test("accepts only 0 and 1", () => {
		expect(decodeBool(0n)).toBe(false);
		expect(decodeBool(1n)).toBe(true);
		expect(() => decodeBool(2n)).toThrow(DecodeError);
	});
});

describe("integers", () => {
	test("unsigned values must fit their width", () => {
		expect(decodeUnsigned(255n, 8)).toBe(255n);
		expect(() => decodeUnsigned(256n, 8)).toThrow(DecodeError);
	});

	test("negative signed values arrive as FIELD_PRIME - x", () => {
		expect(decodeSigned(FIELD_PRIME - 1n, 8)).toBe(-1n);
		expect(decodeSigned(FIELD_PRIME - 128n, 8)).toBe(-128n);
		expect(decodeSigned(127n, 8)).toBe(127n);
		expect(() => decodeSigned(128n, 8)).toThrow(DecodeError);
		expect(() => decodeSigned(FIELD_PRIME - 129n, 8)).toThrow(DecodeError);
	});

	test("u256 joins the low and high limbs", () => {
		expect(decodeU256(1n, 0n)).toBe(1n);
		expect(decodeU256(0n, 1n)).toBe(2n ** 128n);
		expect(decodeU256(2n ** 128n - 1n, 2n ** 128n - 1n)).toBe(2n ** 256n - 1n);
		expect(() => decodeU256(2n ** 128n, 0n)).toThrow(DecodeError);
	});
});

describe("strings", () => {
	test("short strings are big-endian ASCII", () => {
		// 'Ether' packed as a short string
		expect(decodeShortString(0x4574686572n)).toBe("Ether");
		expect(decodeShortString(0n)).toBe("");
	});

	test("ByteArray with only a pending word", () => {
		const felts = [0n, 0x68656c6c6fn, 5n];
		expect(decodeByteArray(felts)).toEqual({ value: "hello", consumed: 3 });
	});

	test("ByteArray with a full word and a pending word, read from an offset", () => {
		const full = "abcdefghijklmnopqrstuvwxyz01234";
		const fullWord = BigInt(`0x${Buffer.from(full).toString("hex")}`);
		const felts = [99n, 1n, fullWord, 0x3536n, 2n];
		expect(decodeByteArray(felts, 1)).toEqual({
			value: `${full}56`,
			consumed: 4,
		});
	});

	test("ByteArray keeps leading zero bytes inside full words", () => {
		const felts = [1n, 0x41n, 0n, 0n];
		const { value } = decodeByteArray(felts);
		expect(value.length).toBe(31);
		expect(value.endsWith("A")).toBe(true);
	});

	test("truncated ByteArray data throws", () => {
		expect(() => decodeByteArray([2n, 1n])).toThrow(DecodeError);
	});
});
