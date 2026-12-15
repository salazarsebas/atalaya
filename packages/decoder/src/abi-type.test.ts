import { describe, expect, test } from "bun:test";
import { parseTypeName } from "./abi-type";
import { DecodeError } from "./felt";

const definitions: Record<string, "struct" | "enum"> = {
	"my::Point": "struct",
	"core::option::Option::<core::felt252>": "enum",
};
const resolve = (name: string) => definitions[name] ?? null;
const parse = (name: string) => parseTypeName(name, resolve);

describe("parseTypeName", () => {
	test("maps core types to primitives", () => {
		expect(parse("core::felt252")).toEqual({
			kind: "primitive",
			name: "felt252",
		});
		expect(parse("core::integer::u256")).toEqual({
			kind: "primitive",
			name: "u256",
		});
		expect(parse("core::integer::i128")).toEqual({
			kind: "primitive",
			name: "i128",
		});
		expect(parse("core::starknet::contract_address::ContractAddress")).toEqual({
			kind: "primitive",
			name: "contract_address",
		});
		expect(parse("core::byte_array::ByteArray")).toEqual({
			kind: "primitive",
			name: "byte_array",
		});
	});

	test("parses arrays and spans with nested generics", () => {
		expect(
			parse("core::array::Span::<core::array::Array::<core::bool>>"),
		).toEqual({
			kind: "array",
			element: { kind: "array", element: { kind: "primitive", name: "bool" } },
		});
	});

	test("treats a snapshot like its inner type", () => {
		expect(parse("@core::array::Array::<core::felt252>")).toEqual(
			parse("core::array::Array::<core::felt252>"),
		);
	});

	test("parses unit, tuples and one element tuples", () => {
		expect(parse("()")).toEqual({ kind: "unit" });
		expect(parse("(core::felt252, my::Point)")).toEqual({
			kind: "tuple",
			elements: [
				{ kind: "primitive", name: "felt252" },
				{ kind: "struct", name: "my::Point" },
			],
		});
		expect(parse("(core::felt252,)")).toEqual({
			kind: "tuple",
			elements: [{ kind: "primitive", name: "felt252" }],
		});
	});

	test("parses fixed size arrays", () => {
		expect(parse("[core::integer::u8; 4]")).toEqual({
			kind: "fixed_array",
			element: { kind: "primitive", name: "u8" },
			length: 4,
		});
	});

	test("parses bounded ints with integer literal arguments", () => {
		expect(parse("core::internal::bounded_int::BoundedInt::<0, 30>")).toEqual({
			kind: "bounded_int",
			min: 0n,
			max: 30n,
		});
		expect(
			parse("core::internal::bounded_int::BoundedInt::<-128, 127>"),
		).toEqual({ kind: "bounded_int", min: -128n, max: 127n });
	});

	test("parses NonZero", () => {
		expect(parse("core::zeroable::NonZero::<core::integer::u64>")).toEqual({
			kind: "non_zero",
			inner: { kind: "primitive", name: "u64" },
		});
	});

	test("resolves structs and generic enums by their full name", () => {
		expect(parse("my::Point")).toEqual({ kind: "struct", name: "my::Point" });
		expect(parse("core::option::Option::<core::felt252>")).toEqual({
			kind: "enum",
			name: "core::option::Option::<core::felt252>",
		});
	});

	test("rejects unknown types", () => {
		expect(() => parse("my::Missing")).toThrow("unknown type my::Missing");
		expect(() => parse("core::option::Option::<core::bool>")).toThrow(
			DecodeError,
		);
	});

	test("rejects malformed names", () => {
		for (const name of [
			"",
			"core::felt252 ",
			"core::",
			"(core::felt252 core::bool)",
			"(core::felt252",
			"[core::felt252; x]",
			"[core::felt252, 2]",
			"core::array::Array::<core::felt252",
		]) {
			expect(() => parse(name)).toThrow(DecodeError);
		}
	});

	test("rejects wrong generic arguments on core types", () => {
		for (const name of [
			"core::felt252::<core::felt252>",
			"core::array::Array::<1>",
			"core::array::Array::<core::felt252, core::felt252>",
			"core::internal::bounded_int::BoundedInt::<0>",
			"core::internal::bounded_int::BoundedInt::<core::felt252, 1>",
			"core::internal::bounded_int::BoundedInt::<5, 1>",
		]) {
			expect(() => parse(name)).toThrow(DecodeError);
		}
	});
});
