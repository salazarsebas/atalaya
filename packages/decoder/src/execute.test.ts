import { describe, expect, test } from "bun:test";
import {
	type Abi,
	parseAbi,
	parseClassAbi,
	UnsupportedClassError,
} from "./abi";
import {
	decodeCall,
	decodeExecute,
	executeLayout,
	splitExecuteCalldata,
	UnknownFunctionError,
} from "./execute";
import { DecodeError } from "./felt";
import { selector } from "./selector";

interface ClassFixture {
	source: { address: string; blockNumber: number; method: string };
	classHash: string;
	contractClassVersion: string;
	abi: string;
}

interface InvokeTransaction {
	transaction_hash: string;
	block_number: number;
	type: string;
	version: string;
	sender_address: string;
	calldata: string[];
}

const fixture = async <T>(name: string) =>
	(await Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).json()) as T;

/**
 * Mainnet invoke transactions recorded once with
 * `starknet_getTransactionByHash`, with the block number from the receipt.
 */
const txs = await fixture<{
	currentMulticall: InvokeTransaction;
	legacyMulticall: InvokeTransaction;
}>("mainnet-execute.json");

/** Braavos account 0x05317e2b...c531, class 0x816dd029...6253, recorded at block 900017. */
const braavos = await fixture<ClassFixture>("braavos-account.json");
/** STRK token 0x04718f5a...938d, class 0x4ad3c1dc...e4b, recorded at block 900017. */
const strk = parseAbi(
	(await fixture<ClassFixture>("strk-token-900017.json")).abi,
);
/** Nostra interest token 0x07c2e1e7...c1b, class 0x6afa2f21...e49, recorded at block 900017. */
const nostra = parseAbi(
	(await fixture<ClassFixture>("nostra-interest-token.json")).abi,
);

const STRK = 0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938dn;
const NOSTRA =
	0x7c2e1e733f28daa23e78be3a4f6c724c0ab06af65f6a95b5e0545215f1abc1bn;
const BRAAVOS =
	0x5317e2b02bd2b8f90dec3a97a47f05dfe1586e21fb9284f7585ce47dfc2c531n;
const AMOUNT = 0xd02ab486cedc0000n;

const cairo0Class = { program: "H4sI", entry_points_by_type: {}, abi: [] };

const abis = new Map<bigint, Abi>([
	[STRK, strk],
	[NOSTRA, nostra],
]);
const knownAbi = (to: bigint) => abis.get(to) ?? null;

describe("mainnet multicalls", () => {
	test("Braavos approve then mint, current layout (block 900017, tx 0x7f2b5e26...56d4)", () => {
		const tx = txs.currentMulticall;
		expect(executeLayout(sierraClass(braavos.abi))).toBe("current");
		expect(decodeExecute(tx.calldata, "current", knownAbi)).toEqual([
			{
				to: STRK,
				selector: selector("approve"),
				calldata: [NOSTRA, AMOUNT, 0n],
				function: "approve",
				inputs: { spender: NOSTRA, amount: AMOUNT },
			},
			{
				to: NOSTRA,
				selector: selector("mint"),
				calldata: [BRAAVOS, AMOUNT, 0n],
				function: "mint",
				inputs: { to: BRAAVOS, amount: AMOUNT },
			},
		]);
	});

	test("an unavailable target abi leaves only that call raw (block 900017, tx 0x7f2b5e26...56d4)", () => {
		const calls = decodeExecute(
			txs.currentMulticall.calldata,
			"current",
			(to) => (to === STRK ? strk : null),
		);
		expect(calls.map((call) => call.function)).toEqual(["approve", null]);
		expect(calls[1]).toEqual({
			to: NOSTRA,
			selector: selector("mint"),
			calldata: [BRAAVOS, AMOUNT, 0n],
			function: null,
			inputs: null,
		});
	});

	test("Cairo 0 account approve then swap, legacy layout (block 60000, tx 0x35fe1d2a...fd55)", () => {
		const tx = txs.legacyMulticall;
		const POOL =
			0x10884171baf1914edc28d7afb619b40a4051cfae78a094a55d230f19e944a28n;
		const TOKEN =
			0x53c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8n;
		expect(executeLayout(cairo0Class)).toBe("legacy");
		const calls = decodeExecute(tx.calldata, "legacy", () =>
			parseClassAbi(cairo0Class),
		);
		expect(calls).toEqual([
			{
				to: TOKEN,
				selector: selector("approve"),
				calldata: [POOL, 0xc0a1bbn, 0n],
				function: null,
				inputs: null,
			},
			{
				to: POOL,
				selector: selector("swap"),
				calldata: [1n, TOKEN, 0xc0a1bbn, 0n, 0x1839dc013e50c2n, 0n],
				function: null,
				inputs: null,
			},
		]);
	});

	test("the current layout rejects the legacy multicall (block 60000, tx 0x35fe1d2a...fd55)", () => {
		expect(() =>
			splitExecuteCalldata(txs.legacyMulticall.calldata, "current"),
		).toThrow(DecodeError);
	});
});

describe("splitExecuteCalldata", () => {
	test("splits an empty multicall in both layouts", () => {
		expect(splitExecuteCalldata(["0x0"], "current")).toEqual([]);
		expect(splitExecuteCalldata(["0x0", "0x0"], "legacy")).toEqual([]);
	});

	test("current: rejects truncated calldata", () => {
		expect(() => splitExecuteCalldata([2n, 1n, 2n, 0n], "current")).toThrow(
			"calldata run short",
		);
	});

	test("current: rejects a calldata length past the end", () => {
		expect(() => splitExecuteCalldata([1n, 1n, 2n, 3n, 9n], "current")).toThrow(
			"call calldata length 3 exceeds the 1 felts left",
		);
	});

	test("current: rejects a call count of 2^32 or more", () => {
		expect(() => splitExecuteCalldata([2n ** 32n], "current")).toThrow(
			"call count",
		);
	});

	test("current: rejects trailing felts", () => {
		expect(() =>
			splitExecuteCalldata([1n, 1n, 2n, 1n, 9n, 7n], "current"),
		).toThrow("1 calldata left over");
	});

	test("current: rejects a target that does not fit in a ContractAddress", () => {
		expect(() =>
			splitExecuteCalldata([1n, 2n ** 251n, 2n, 0n], "current"),
		).toThrow("does not fit in contract_address");
	});

	test("legacy: keeps a target of 2^251 or more as a felt", () => {
		expect(
			splitExecuteCalldata([1n, 2n ** 251n, 2n, 0n, 0n, 0n], "legacy"),
		).toEqual([{ to: 2n ** 251n, selector: 2n, calldata: [] }]);
	});

	test("legacy: slices calldata by offset, allowing overlaps and gaps", () => {
		const calldata = [
			2n,
			1n,
			2n,
			1n,
			2n,
			3n,
			4n,
			0n,
			2n,
			4n,
			10n,
			11n,
			12n,
			13n,
		];
		expect(splitExecuteCalldata(calldata, "legacy")).toEqual([
			{ to: 1n, selector: 2n, calldata: [11n, 12n] },
			{ to: 3n, selector: 4n, calldata: [10n, 11n] },
		]);
	});

	test("legacy: rejects a slice past calldata_len", () => {
		expect(() =>
			splitExecuteCalldata([1n, 1n, 2n, 1n, 2n, 2n, 10n, 11n], "legacy"),
		).toThrow("call 0 reads calldata [1, 3) past calldata_len 2");
	});

	test("legacy: rejects calldata_len shorter than the felts left, as with the v0 nonce argument", () => {
		expect(() =>
			splitExecuteCalldata([1n, 1n, 2n, 0n, 1n, 1n, 10n, 5n], "legacy"),
		).toThrow("1 calldata left over");
	});

	test("legacy: rejects calldata_len past the end", () => {
		expect(() =>
			splitExecuteCalldata([1n, 1n, 2n, 0n, 1n, 2n, 10n], "legacy"),
		).toThrow("calldata_len 2 exceeds the 1 felts left");
	});

	test("legacy: rejects call_array_len past the end before reading entries", () => {
		expect(() => splitExecuteCalldata([2n ** 32n, 0n], "legacy")).toThrow(
			"call_array_len",
		);
		expect(() => splitExecuteCalldata([5n, 0n], "legacy")).toThrow(
			"call_array_len 5 exceeds the 1 felts left",
		);
	});
});

describe("decodeCall", () => {
	const call = (name: string, calldata: bigint[]) => ({
		to: STRK,
		selector: selector(name),
		calldata,
	});

	test("rejects a selector the abi does not declare", () => {
		const unknown = call("no_such_function", []);
		let caught: unknown;
		try {
			decodeCall(strk, unknown);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(UnknownFunctionError);
		expect((caught as UnknownFunctionError).selector).toBe(unknown.selector);
	});

	test("does not match constructors", () => {
		const abi = parseAbi([
			{ type: "constructor", name: "constructor", inputs: [] },
		]);
		expect(() => decodeCall(abi, call("constructor", []))).toThrow(
			UnknownFunctionError,
		);
	});

	test("rejects arguments that run short", () => {
		expect(() => decodeCall(strk, call("approve", [NOSTRA, AMOUNT]))).toThrow(
			"approve input amount: calldata run short at index 2",
		);
	});

	test("rejects leftover arguments", () => {
		expect(() =>
			decodeCall(strk, call("approve", [NOSTRA, AMOUNT, 0n, 1n])),
		).toThrow("approve: 1 calldata left over");
	});
});

describe("decodeExecute", () => {
	test("propagates errors from abiOf other than UnsupportedClassError", () => {
		const failure = new Error("class registry offline");
		expect(() =>
			decodeExecute(txs.currentMulticall.calldata, "current", () => {
				throw failure;
			}),
		).toThrow(failure);
	});

	test("treats UnsupportedClassError from abiOf as an unavailable abi", () => {
		const calls = decodeExecute(
			txs.currentMulticall.calldata,
			"current",
			() => {
				throw new UnsupportedClassError("Cairo 0 classes are not supported");
			},
		);
		expect(calls.map((call) => call.inputs)).toEqual([null, null]);
	});
});

describe("executeLayout", () => {
	const account = (
		inputs: { name: string; type: string }[],
		calldataType = "core::array::Span::<core::felt252>",
	) =>
		sierraClass([
			{
				type: "struct",
				name: "core::starknet::account::Call",
				members: [
					{
						name: "target",
						type: "core::starknet::contract_address::ContractAddress",
					},
					{ name: "entry_point", type: "core::felt252" },
					{ name: "args", type: calldataType },
				],
			},
			{
				type: "function",
				name: "__execute__",
				inputs,
				outputs: [],
				state_mutability: "external",
			},
		]);
	const CALLS = "core::starknet::account::Call";

	test("accepts Array<Call> and Span<Call>, matching members by type", () => {
		for (const container of ["core::array::Array", "core::array::Span"]) {
			for (const calldata of [
				"core::array::Array::<core::felt252>",
				"core::array::Span::<core::felt252>",
			]) {
				expect(
					executeLayout(
						account(
							[{ name: "calls", type: `${container}::<${CALLS}>` }],
							calldata,
						),
					),
				).toBe("current");
			}
		}
	});

	test("rejects a class without __execute__", () => {
		expect(() => executeLayout(sierraClass([]))).toThrow(
			"account class has no __execute__ function",
		);
	});

	test("rejects an __execute__ with another shape", () => {
		const shapes = [
			[],
			[{ name: "calls", type: CALLS }],
			[
				{ name: "calls", type: `core::array::Array::<${CALLS}>` },
				{ name: "nonce", type: "core::felt252" },
			],
			[{ name: "calls", type: "core::array::Array::<core::felt252>" }],
		];
		for (const inputs of shapes) {
			expect(() => executeLayout(account(inputs))).toThrow(
				"account __execute__ does not take a single Array<Call> or Span<Call>",
			);
		}
		expect(() =>
			executeLayout(
				account(
					[{ name: "calls", type: `core::array::Array::<${CALLS}>` }],
					"core::array::Array::<core::integer::u8>",
				),
			),
		).toThrow("account __execute__ does not take");
	});

	test("rejects a call struct with an extra member", () => {
		const withExtraMember = sierraClass([
			{
				type: "struct",
				name: CALLS,
				members: [
					{
						name: "to",
						type: "core::starknet::contract_address::ContractAddress",
					},
					{ name: "selector", type: "core::felt252" },
					{ name: "calldata", type: "core::array::Array::<core::felt252>" },
					{ name: "extra", type: "core::felt252" },
				],
			},
			{
				type: "function",
				name: "__execute__",
				inputs: [{ name: "calls", type: `core::array::Array::<${CALLS}>` }],
				outputs: [],
				state_mutability: "external",
			},
		]);
		expect(() => executeLayout(withExtraMember)).toThrow(
			"account __execute__ does not take a single Array<Call> or Span<Call>",
		);
	});
});

function sierraClass(abi: string | unknown[]) {
	return {
		sierra_program: [],
		abi: typeof abi === "string" ? abi : JSON.stringify(abi),
	};
}
