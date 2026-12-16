import { describe, expect, test } from "bun:test";
import { hasDefaultEntryPoint } from "./abi";
import { parseCairo0Abi } from "./abi-cairo0";
import type { AbiType } from "./abi-type";
import { DecodeError } from "./felt";

interface Cairo0Fixture {
	address: string;
	blockNumber: number;
	classHash: string;
	method: string;
	abi: unknown[];
}

/** Cairo 0 class ABIs recorded once at mainnet block 60000, see `source` in the fixture. */
const classes = (await Bun.file(
	new URL("./fixtures/cairo0-classes.json", import.meta.url),
).json()) as Record<
	"dai" | "argentAccount" | "argentProxy" | "starkgateProxy" | "ozProxy",
	Cairo0Fixture
>;

/** DAI 0xda114221...6eb3, class 0x1cb96b93...9b46: a Cairo 0 ERC20 that is not a proxy. */
const dai = parseCairo0Abi(classes.dai.abi);
/** Argent account implementation, class 0x33434ad8...abe2. */
const argent = parseCairo0Abi(classes.argentAccount.abi);
/** StarkGate proxy of USDC 0x053c9125...68a8, class 0x52c7ba99...ff62. */
const starkgate = parseCairo0Abi(classes.starkgateProxy.abi);

/** JediSwap V1 pair 0x04d0390b...db6a, implementation class 0x2b39bc3f...0d3b behind an OpenZeppelin proxy. */
const jediswapPair = parseCairo0Abi(
	(
		(await Bun.file(
			new URL("./fixtures/jediswap-v1-pair.json", import.meta.url),
		).json()) as { abi: unknown[] }
	).abi,
);

const felt: AbiType = { kind: "primitive", name: "felt252" };
const u256: AbiType = { kind: "primitive", name: "u256" };
const feltArray: AbiType = { kind: "array", element: felt };

const fn = (name: string, inputs: unknown[], outputs: unknown[] = []) => ({
	type: "function",
	name,
	inputs,
	outputs,
});
const param = (name: string, type: string) => ({ name, type });
const struct = (name: string, members: [string, string][]) => ({
	type: "struct",
	name,
	size: members.length,
	members: members.map(([member, type], offset) => ({
		name: member,
		type,
		offset,
	})),
});
const typeOf = (type: string, entries: unknown[] = []) =>
	parseCairo0Abi([...entries, fn("f", [param("x", type)])]).functions.get("f");

describe("mainnet Cairo 0 classes (block 60000)", () => {
	test("DAI: Uint256 is a u256, functions and events", () => {
		expect(dai.functions.get("approve")).toEqual({
			kind: "function",
			name: "approve",
			inputs: [
				{ name: "spender", type: felt },
				{ name: "amount", type: u256 },
			],
			outputs: [felt],
			stateMutability: "external",
			interface: null,
		});
		expect(dai.functions.get("balanceOf")?.kind).toBe("function");
		expect(dai.functions.get("balanceOf")).toMatchObject({
			stateMutability: "view",
			outputs: [u256],
		});
		expect(dai.functions.get("constructor")).toEqual({
			kind: "constructor",
			name: "constructor",
			inputs: [{ name: "ward", type: felt }],
			interface: null,
		});
		expect(dai.events.get("Transfer")).toEqual({
			kind: "legacy",
			name: "Transfer",
			inputs: [
				{ name: "sender", type: felt },
				{ name: "recipient", type: felt },
				{ name: "value", type: u256 },
			],
		});
		expect(dai.structs.get("Uint256")).toEqual({
			name: "Uint256",
			members: [
				{ name: "low", type: felt },
				{ name: "high", type: felt },
			],
		});
		expect(hasDefaultEntryPoint(dai)).toBe(false);
	});

	test("Argent account: struct arrays, raw output and raw input", () => {
		expect(argent.functions.get("__execute__")).toMatchObject({
			inputs: [
				{
					name: "call_array",
					type: {
						kind: "array",
						element: { kind: "struct", name: "CallArray" },
					},
				},
				{ name: "calldata", type: feltArray },
			],
			outputs: null,
		});
		expect(argent.structs.get("CallArray")?.members.map((m) => m.name)).toEqual(
			["to", "selector", "data_offset", "data_len"],
		);
		expect(argent.functions.get("__validate_deploy__")).toMatchObject({
			inputs: null,
			outputs: [],
		});
		expect(argent.functions.get("upgrade")).toMatchObject({
			inputs: [
				{ name: "implementation", type: felt },
				{ name: "calldata", type: feltArray },
			],
			outputs: [feltArray],
		});
		expect(argent.events.get("transaction_executed")).toEqual({
			kind: "legacy",
			name: "transaction_executed",
			inputs: [
				{ name: "hash", type: felt },
				{ name: "response", type: feltArray },
			],
		});
		expect(hasDefaultEntryPoint(argent)).toBe(false);
	});

	test("proxies declare a raw __default__ and __l1_default__", () => {
		expect(starkgate.functions.get("__default__")).toEqual({
			kind: "function",
			name: "__default__",
			inputs: null,
			outputs: null,
			stateMutability: "external",
			interface: null,
		});
		expect(starkgate.functions.get("__l1_default__")).toMatchObject({
			kind: "l1_handler",
			inputs: null,
			outputs: [],
		});
		expect(starkgate.events.get("implementation_added")).toMatchObject({
			inputs: [
				{ name: "implementation_hash", type: felt },
				{ name: "eic_hash", type: felt },
				{ name: "init_vector", type: feltArray },
				{ name: "final", type: felt },
			],
		});
		for (const proxy of [
			classes.argentProxy,
			classes.starkgateProxy,
			classes.ozProxy,
		]) {
			expect(hasDefaultEntryPoint(parseCairo0Abi(proxy.abi))).toBe(true);
		}
	});
});

describe("event names declared more than once", () => {
	const event = (name: string, data: unknown[], keys: unknown[] = []) => ({
		type: "event",
		name,
		keys,
		data,
	});

	test("JediSwap V1 pair: Transfer and Approval from the ERC20 library and the pair (recorded at block 19590686)", () => {
		expect(jediswapPair.ambiguousEvents).toEqual(
			new Map([
				["Transfer", 2],
				["Approval", 2],
			]),
		);
		expect([...jediswapPair.events.keys()]).toEqual([
			"Upgraded",
			"AdminChanged",
			"Mint",
			"Burn",
			"Swap",
			"Sync",
		]);
		expect(jediswapPair.events.get("Swap")).toEqual({
			kind: "legacy",
			name: "Swap",
			inputs: [
				{ name: "sender", type: felt },
				{ name: "amount0In", type: u256 },
				{ name: "amount1In", type: u256 },
				{ name: "amount0Out", type: u256 },
				{ name: "amount1Out", type: u256 },
				{ name: "to", type: felt },
			],
		});
	});

	test("an event declared once is not ambiguous", () => {
		expect(dai.ambiguousEvents.size).toBe(0);
		expect(dai.events.has("Transfer")).toBe(true);
	});

	test("declarations of different layouts, counted", () => {
		const abi = parseCairo0Abi([
			event("E", [param("a", "felt")]),
			event("E", []),
			event("E", [param("a", "felt"), param("b", "felt")]),
			event("F", []),
		]);
		expect(abi.ambiguousEvents).toEqual(new Map([["E", 3]]));
		expect([...abi.events.keys()]).toEqual(["F"]);
	});

	test("every declaration is still checked", () => {
		expect(() =>
			parseCairo0Abi([event("E", []), event("E", [], [param("k", "felt")])]),
		).toThrow("event E declares keys, which Cairo 0 events do not have");
		expect(() =>
			parseCairo0Abi([event("E", []), event("E", [param("a", "Missing")])]),
		).toThrow("unknown type Missing");
	});
});

describe("types", () => {
	test("tuples, named tuples with either spacing, and nesting", () => {
		const pair: AbiType = { kind: "tuple", elements: [felt, felt] };
		for (const type of [
			"(felt, felt)",
			"(a: felt, b: felt)",
			"(a : felt, b : felt)",
		]) {
			expect(typeOf(type)?.inputs).toEqual([{ name: "x", type: pair }]);
		}
		expect(typeOf("(felt,)")?.inputs).toEqual([
			{ name: "x", type: { kind: "tuple", elements: [felt] } },
		]);
		expect(typeOf("()")?.inputs).toEqual([
			{ name: "x", type: { kind: "unit" } },
		]);
		expect(
			typeOf("(felt, (p: felt, q: Uint256))", [
				struct("Uint256", [
					["low", "felt"],
					["high", "felt"],
				]),
			])?.inputs,
		).toEqual([
			{
				name: "x",
				type: {
					kind: "tuple",
					elements: [felt, { kind: "tuple", elements: [felt, u256] }],
				},
			},
		]);
	});

	test("a Uint256 of another shape stays a struct", () => {
		for (const members of [
			[
				["high", "felt"],
				["low", "felt"],
			],
			[
				["low", "felt"],
				["high", "felt"],
				["extra", "felt"],
			],
		] as [string, string][][]) {
			expect(typeOf("Uint256", [struct("Uint256", members)])?.inputs).toEqual([
				{ name: "x", type: { kind: "struct", name: "Uint256" } },
			]);
		}
	});

	test("structs may be declared after their use and nest", () => {
		const abi = parseCairo0Abi([
			fn("f", [param("o", "Outer")]),
			{
				type: "struct",
				name: "Outer",
				size: 3,
				members: [
					{ name: "a", type: "Inner", offset: 0 },
					{ name: "b", type: "felt", offset: 2 },
				],
			},
			struct("Inner", [
				["x", "felt"],
				["y", "felt"],
			]),
		]);
		expect(abi.structs.get("Outer")?.members).toEqual([
			{ name: "a", type: { kind: "struct", name: "Inner" } },
			{ name: "b", type: felt },
		]);
	});

	test("rejects unknown types and pointers outside arguments", () => {
		expect(() => typeOf("Missing")).toThrow("unknown type Missing");
		expect(() => typeOf("felt**")).toThrow(DecodeError);
		expect(() => typeOf("(felt*, felt)")).toThrow(
			"pointers are only allowed as arguments",
		);
		expect(() => parseCairo0Abi([struct("S", [["p", "felt*"]])])).toThrow(
			"pointers are only allowed as arguments",
		);
	});
});

describe("x_len and x: T* arrays", () => {
	test("a pointer folds with the felt named after it just before", () => {
		const abi = parseCairo0Abi([
			fn("f", [
				param("a", "felt"),
				param("x_len", "felt"),
				param("x", "felt*"),
				param("amount_len", "felt"),
			]),
		]);
		expect(abi.functions.get("f")?.inputs).toEqual([
			{ name: "a", type: felt },
			{ name: "x", type: feltArray },
			{ name: "amount_len", type: felt },
		]);
	});

	test("rejects a pointer without its length right before it", () => {
		for (const inputs of [
			[param("x", "felt*")],
			[param("len", "felt"), param("x", "felt*")],
			[param("x_len", "Uint256"), param("x", "felt*")],
			[param("x_len", "felt"), param("y", "felt"), param("x", "felt*")],
		]) {
			expect(() =>
				parseCairo0Abi([
					struct("Uint256", [
						["low", "felt"],
						["high", "felt"],
					]),
					fn("f", inputs),
				]),
			).toThrow("function f inputs x is a pointer not preceded by x_len: felt");
		}
	});

	test("only the exact raw signatures are raw, whatever the function name", () => {
		const abi = parseCairo0Abi([
			fn("__default__", [param("x_len", "felt"), param("x", "felt*")]),
			fn(
				"forward",
				[
					param("selector", "felt"),
					param("calldata_size", "felt"),
					param("calldata", "felt*"),
				],
				[param("retdata_size", "felt"), param("retdata", "felt*")],
			),
		]);
		expect(abi.functions.get("__default__")?.inputs).toEqual([
			{ name: "x", type: feltArray },
		]);
		expect(hasDefaultEntryPoint(abi)).toBe(false);
		expect(abi.functions.get("forward")).toMatchObject({
			inputs: null,
			outputs: null,
		});
		expect(() =>
			parseCairo0Abi([
				fn("f", [param("calldata_size", "felt"), param("calldata", "felt*")]),
			]),
		).toThrow("is a pointer not preceded by calldata_len: felt");
	});
});

describe("malformed abis", () => {
	test("struct offsets and size must match the members", () => {
		const members = (offsets: number[]) =>
			offsets.map((offset, i) => ({ name: `m${i}`, type: "felt", offset }));
		expect(() =>
			parseCairo0Abi([
				{ type: "struct", name: "S", size: 2, members: members([0, 2]) },
			]),
		).toThrow("struct S member m1 has offset 2, expected 1");
		expect(() =>
			parseCairo0Abi([
				{ type: "struct", name: "S", size: 3, members: members([0, 1]) },
			]),
		).toThrow("struct S has size 3, but its members take 2");
		expect(() =>
			parseCairo0Abi([
				struct("Inner", [
					["x", "felt"],
					["y", "felt"],
				]),
				struct("S", [
					["a", "Inner"],
					["b", "felt"],
				]),
			]),
		).toThrow("struct S member b has offset 1, expected 2");
	});

	test("a struct that contains itself", () => {
		expect(() => parseCairo0Abi([struct("S", [["s", "S"]])])).toThrow(
			"struct S contains itself",
		);
	});

	test("event keys, entry types, mutability and duplicates", () => {
		expect(() =>
			parseCairo0Abi([
				{ type: "event", name: "E", keys: [param("k", "felt")], data: [] },
			]),
		).toThrow("event E declares keys, which Cairo 0 events do not have");
		expect(() =>
			parseCairo0Abi([{ type: "interface", name: "I", items: [] }]),
		).toThrow("unknown Cairo 0 abi entry type interface");
		expect(() =>
			parseCairo0Abi([{ ...fn("f", []), stateMutability: "external" }]),
		).toThrow('function f has invalid stateMutability "external"');
		expect(() => parseCairo0Abi([fn("f", []), fn("f", [])])).toThrow(
			"duplicate function f",
		);
		expect(() => parseCairo0Abi([struct("S", []), struct("S", [])])).toThrow(
			"duplicate struct S",
		);
	});
});
