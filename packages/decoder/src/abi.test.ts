import { describe, expect, test } from "bun:test";
import { type Abi, parseAbi, parseClassAbi } from "./abi";
import { DecodeError } from "./felt";

/**
 * ABI of the STRK token class, recorded once with `starknet_getClassAt` for
 * the address and block in `source`. `abi` is the string exactly as returned;
 * `sierra_program` is left out.
 */
const strk = (await Bun.file(
	new URL("./fixtures/strk-token.json", import.meta.url),
).json()) as {
	source: { address: string; blockNumber: number; method: string };
	classHash: string;
	contractClassVersion: string;
	abi: string;
};

const ERC20 = "openzeppelin_token::erc20::erc20::ERC20Component";
const ROOT_EVENT = "strk::erc20_lockable::ERC20Lockable::Event";

describe("STRK token class (mainnet block 19559000)", () => {
	const abi = parseClassAbi({
		sierra_program: [],
		contract_class_version: strk.contractClassVersion,
		entry_points_by_type: {},
		abi: strk.abi,
	});

	test("contains every entry of the ABI", () => {
		const entries = JSON.parse(strk.abi) as {
			type: string;
			items?: unknown[];
		}[];
		const count = (type: string) =>
			entries.filter((entry) => entry.type === type).length;
		const nested = entries
			.filter((entry) => entry.type === "interface")
			.reduce((sum, entry) => sum + (entry.items?.length ?? 0), 0);
		expect(abi.functions.size).toBe(
			count("function") + count("l1_handler") + count("constructor") + nested,
		);
		expect(abi.events.size).toBe(count("event"));
		expect(abi.structs.size).toBe(count("struct"));
		expect(abi.enums.size).toBe(count("enum"));
		expect(abi.interfaces.size).toBe(count("interface"));
		expect(abi.impls.size).toBe(count("impl"));
	});

	test("parses struct events with key and data members", () => {
		expect(abi.events.get(`${ERC20}::Transfer`)).toEqual({
			kind: "struct",
			name: `${ERC20}::Transfer`,
			members: [
				{
					name: "from",
					kind: "key",
					type: { kind: "primitive", name: "contract_address" },
				},
				{
					name: "to",
					kind: "key",
					type: { kind: "primitive", name: "contract_address" },
				},
				{
					name: "value",
					kind: "data",
					type: { kind: "primitive", name: "u256" },
				},
			],
		});
	});

	test("parses enum events with nested and flat variants", () => {
		expect(abi.events.get(`${ERC20}::Event`)).toEqual({
			kind: "enum",
			name: `${ERC20}::Event`,
			variants: [
				{ name: "Transfer", kind: "nested", event: `${ERC20}::Transfer` },
				{ name: "Approval", kind: "nested", event: `${ERC20}::Approval` },
			],
		});
		const root = abi.events.get(ROOT_EVENT);
		expect(root?.kind).toBe("enum");
		if (root?.kind !== "enum") return;
		expect(root.variants[0]).toEqual({
			name: "ERC20Event",
			kind: "flat",
			event: `${ERC20}::Event`,
		});
		for (const variant of root.variants) {
			if (variant.kind !== "flat") continue;
			expect(abi.events.get(variant.event)?.kind).toBe("enum");
		}
	});

	test("maps interface functions to their interface", () => {
		expect(abi.functions.get("transfer")).toEqual({
			kind: "function",
			name: "transfer",
			inputs: [
				{
					name: "recipient",
					type: { kind: "primitive", name: "contract_address" },
				},
				{ name: "amount", type: { kind: "primitive", name: "u256" } },
			],
			outputs: [{ kind: "primitive", name: "bool" }],
			stateMutability: "external",
			interface: "openzeppelin_interfaces::token::erc20::IERC20",
		});
		expect(
			abi.interfaces.get(
				"openzeppelin_interfaces::token::erc20::IERC20Metadata",
			),
		).toEqual({
			name: "openzeppelin_interfaces::token::erc20::IERC20Metadata",
			functions: ["name", "symbol", "decimals"],
		});
		expect(abi.impls.get("ERC20MetadataImpl")).toEqual({
			name: "ERC20MetadataImpl",
			interfaceName: "openzeppelin_interfaces::token::erc20::IERC20Metadata",
		});
	});

	test("parses the constructor and the l1 handler", () => {
		const ctor = abi.functions.get("constructor");
		expect(ctor?.kind).toBe("constructor");
		expect(ctor?.inputs?.map((input) => input.name)).toEqual([
			"name",
			"symbol",
			"decimals",
			"initial_supply",
			"recipient",
			"permitted_minter",
			"provisional_governance_admin",
			"upgrade_delay",
		]);
		expect(abi.functions.get("approve_l1_address")).toEqual({
			kind: "l1_handler",
			name: "approve_l1_address",
			inputs: [
				{ name: "from_address", type: { kind: "primitive", name: "felt252" } },
				{
					name: "spender",
					type: { kind: "primitive", name: "contract_address" },
				},
			],
			outputs: [],
			stateMutability: "external",
			interface: null,
		});
	});

	test("resolves core types, snapshots and bounded ints inside definitions", () => {
		expect(abi.structs.get("core::byte_array::ByteArray")?.members).toEqual([
			{
				name: "data",
				type: {
					kind: "array",
					element: { kind: "primitive", name: "bytes31" },
				},
			},
			{ name: "pending_word", type: { kind: "primitive", name: "felt252" } },
			{
				name: "pending_word_len",
				type: { kind: "bounded_int", min: 0n, max: 30n },
			},
		]);
		expect(
			abi.structs.get("core::array::Span::<core::felt252>")?.members,
		).toEqual([
			{
				name: "snapshot",
				type: {
					kind: "array",
					element: { kind: "primitive", name: "felt252" },
				},
			},
		]);
		const option =
			"core::option::Option::<starkware_utils::components::replaceability::interface::EICData>";
		expect(abi.enums.get(option)?.variants).toEqual([
			{
				name: "Some",
				type: {
					kind: "struct",
					name: "starkware_utils::components::replaceability::interface::EICData",
				},
			},
			{ name: "None", type: { kind: "unit" } },
		]);
	});

	test("matches the snapshot", () => {
		expect(toPlain(abi)).toMatchSnapshot();
	});
});

describe("parseAbi", () => {
	test("parses an empty ABI string", () => {
		expect(parseAbi("").functions.size).toBe(0);
		expect(parseAbi("[]").events.size).toBe(0);
	});

	test("resolves types declared after their use", () => {
		const abi = parseAbi([
			fn("get", [], [{ type: "my::Point" }]),
			{ type: "struct", name: "my::Point", members: [felt("x")] },
		]);
		expect(abi.functions.get("get")).toMatchObject({
			outputs: [{ kind: "struct", name: "my::Point" }],
		});
	});

	test("parses Cairo 1.0 and 1.1 events declared with inputs", () => {
		const abi = parseAbi([
			fn("set", [felt("value")], []),
			{ type: "event", name: "ValueSet", inputs: [felt("value")] },
		]);
		expect(abi.events.get("ValueSet")).toEqual({
			kind: "legacy",
			name: "ValueSet",
			inputs: [{ name: "value", type: { kind: "primitive", name: "felt252" } }],
		});
	});

	test("parses an enum event variant with kind key", () => {
		const abi = parseAbi([
			{
				type: "event",
				name: "my::Event",
				kind: "enum",
				variants: [{ name: "Ping", type: "core::felt252", kind: "key" }],
			},
		]);
		expect(abi.events.get("my::Event")).toEqual({
			kind: "enum",
			name: "my::Event",
			variants: [
				{
					name: "Ping",
					kind: "key",
					type: { kind: "primitive", name: "felt252" },
				},
			],
		});
	});
});

describe("parseAbi rejects", () => {
	test("malformed JSON", () => {
		expect(() => parseAbi("[{")).toThrow("abi is not valid JSON");
	});

	test("an ABI that is not an array", () => {
		expect(() => parseAbi("{}")).toThrow("abi must be an array");
	});

	test("an entry that is not an object", () => {
		expect(() => parseAbi([1])).toThrow("abi entry must be an object");
	});

	test("an entry without a type", () => {
		expect(() => parseAbi([{ name: "x" }])).toThrow(
			"abi entry type must be a string",
		);
	});

	test("an entry without a name", () => {
		expect(() => parseAbi([{ type: "struct", members: [] }])).toThrow(
			"struct name must be a string",
		);
	});

	test("a field with the wrong type", () => {
		expect(() =>
			parseAbi([{ type: "struct", name: "my::S", members: {} }]),
		).toThrow("struct my::S members must be an array");
		expect(() =>
			parseAbi([
				{ type: "struct", name: "my::S", members: [{ name: "x", type: 1 }] },
			]),
		).toThrow("struct my::S members x type must be a string");
	});

	test("an unknown entry type", () => {
		expect(() => parseAbi([{ type: "storage", name: "x" }])).toThrow(
			"unknown abi entry type storage",
		);
	});

	test("an invalid state mutability", () => {
		expect(() =>
			parseAbi([
				{
					type: "function",
					name: "f",
					inputs: [],
					outputs: [],
					state_mutability: "pure",
				},
			]),
		).toThrow('function f has invalid state_mutability "pure"');
	});

	test("an invalid event kind", () => {
		expect(() =>
			parseAbi([{ type: "event", name: "E", kind: "union", members: [] }]),
		).toThrow('event E has invalid kind "union"');
	});

	test("an invalid event field kind", () => {
		expect(() =>
			parseAbi([
				{
					type: "event",
					name: "E",
					kind: "struct",
					members: [{ name: "x", type: "core::felt252", kind: "body" }],
				},
			]),
		).toThrow('event E members x has invalid kind "body"');
	});

	test("duplicate type names", () => {
		expect(() =>
			parseAbi([
				{ type: "struct", name: "my::T", members: [] },
				{ type: "enum", name: "my::T", variants: [] },
			]),
		).toThrow("duplicate type my::T");
	});

	test("duplicate event names, unlike Cairo 0", () => {
		const event = { type: "event", name: "E", kind: "struct", members: [] };
		expect(() => parseAbi([event, event])).toThrow("duplicate event E");
		expect(() =>
			parseAbi([
				{ type: "event", name: "Transfer", inputs: [] },
				{ type: "event", name: "Transfer", inputs: [] },
			]),
		).toThrow("duplicate event Transfer");
	});

	test("duplicate function names, identical or across interfaces", () => {
		expect(() => parseAbi([fn("f", [], []), fn("f", [], [])])).toThrow(
			"duplicate function f",
		);
		expect(() =>
			parseAbi([
				fn("f", [], []),
				{ type: "interface", name: "my::I", items: [fn("f", [], [])] },
			]),
		).toThrow("duplicate function f");
	});

	test("duplicate interface names", () => {
		const iface = { type: "interface", name: "my::I", items: [] };
		expect(() => parseAbi([iface, iface])).toThrow("duplicate interface my::I");
	});

	test("duplicate impl names", () => {
		const iface = { type: "interface", name: "my::I", items: [] };
		const impl = { type: "impl", name: "Impl", interface_name: "my::I" };
		expect(() => parseAbi([iface, impl, impl])).toThrow("duplicate impl Impl");
	});

	test("a reference to an unknown type", () => {
		expect(() => parseAbi([fn("f", [], [{ type: "my::Missing" }])])).toThrow(
			"unknown type my::Missing",
		);
	});

	test("a nested event field that references a non-event", () => {
		expect(() =>
			parseAbi([
				{ type: "struct", name: "my::S", members: [] },
				{
					type: "event",
					name: "E",
					kind: "enum",
					variants: [{ name: "S", type: "my::S", kind: "nested" }],
				},
			]),
		).toThrow("event E variants S references unknown event my::S");
	});

	test("a flat event field that references a struct event", () => {
		expect(() =>
			parseAbi([
				{ type: "event", name: "Inner", kind: "struct", members: [] },
				{
					type: "event",
					name: "E",
					kind: "enum",
					variants: [{ name: "Inner", type: "Inner", kind: "flat" }],
				},
			]),
		).toThrow("event E variants Inner is flat but Inner is not an enum event");
	});

	test("an impl of an unknown interface", () => {
		expect(() =>
			parseAbi([{ type: "impl", name: "Impl", interface_name: "my::I" }]),
		).toThrow("impl Impl references unknown interface my::I");
	});

	test("an interface that contains something other than functions", () => {
		expect(() =>
			parseAbi([
				{
					type: "interface",
					name: "my::I",
					items: [{ type: "struct", name: "my::S", members: [] }],
				},
			]),
		).toThrow(
			"interface my::I contains a struct entry, expected functions only",
		);
	});

	test("Cairo 1.0 events mixed with later events", () => {
		expect(() =>
			parseAbi([
				{ type: "event", name: "Old", inputs: [] },
				{ type: "event", name: "New", kind: "struct", members: [] },
			]),
		).toThrow("abi mixes Cairo 1.0 events with later events");
	});
});

describe("parseClassAbi", () => {
	test("parses a Cairo 0 class, whose abi is an array", () => {
		const abi = parseClassAbi({
			program: "H4sI",
			entry_points_by_type: {},
			abi: [{ type: "event", name: "Ping", keys: [], data: [] }],
		});
		expect(abi.events.get("Ping")).toEqual({
			kind: "legacy",
			name: "Ping",
			inputs: [],
		});
	});

	test("a Cairo 0 class with no abi is a decode error", () => {
		for (const abi of [undefined, null]) {
			const cls = { program: "H4sI", entry_points_by_type: {}, abi };
			expect(() => parseClassAbi(cls)).toThrow(
				new DecodeError("Cairo 0 class has no abi"),
			);
		}
		expect(() =>
			parseClassAbi({ program: "H4sI", entry_points_by_type: {} }),
		).toThrow("Cairo 0 class has no abi");
	});

	test("rejects a class without a sierra program", () => {
		expect(() => parseClassAbi({ abi: "[]" })).toThrow(
			"contract class has no sierra_program",
		);
		expect(() => parseClassAbi(null)).toThrow(
			"contract class must be an object",
		);
	});

	test("rejects a class whose abi is not a string", () => {
		expect(() => parseClassAbi({ sierra_program: [], abi: [] })).toThrow(
			"contract class abi must be a string",
		);
	});
});

function felt(name: string) {
	return { name, type: "core::felt252" };
}

function fn(name: string, inputs: unknown[], outputs: unknown[]) {
	return { type: "function", name, inputs, outputs, state_mutability: "view" };
}

/** Maps become arrays in ABI order, so the snapshot does not depend on how Maps are printed. */
function toPlain(abi: Abi) {
	return {
		functions: [...abi.functions.values()],
		events: [...abi.events.values()],
		structs: [...abi.structs.values()],
		enums: [...abi.enums.values()],
		interfaces: [...abi.interfaces.values()],
		impls: [...abi.impls.values()],
	};
}
