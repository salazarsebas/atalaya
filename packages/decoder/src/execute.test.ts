import { describe, expect, test } from "bun:test";
import { type Abi, parseAbi } from "./abi";
import { parseCairo0Abi } from "./abi-cairo0";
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
	cairo0Multicall: InvokeTransaction;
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

/**
 * Cairo 0 class ABIs recorded at block 60000 with the address and class hash
 * next to each. The empty `program` only marks a class as Cairo 0.
 */
const cairo0 = await fixture<
	Record<
		| "dai"
		| "argentAccount"
		| "argentProxy"
		| "starkgateProxy"
		| "ozProxy"
		| "starkgateErc20",
		{ address: string; classHash: string; abi: unknown[] }
	>
>("cairo0-classes.json");
const cairo0Class = (abi: unknown[]) => ({
	program: "",
	entry_points_by_type: {},
	abi,
});
/** DAI, class 0x1cb96b93...9b46, not a proxy. */
const DAI = BigInt(cairo0.dai.address);
/** USDC, StarkGate proxy class 0x52c7ba99...ff62. */
const USDC = BigInt(cairo0.starkgateProxy.address);
/** mySwap, proxy class 0x7e35b811...9cf. */
const MYSWAP = BigInt(cairo0.ozProxy.address);
const cairo0Abis = new Map<bigint, Abi>([
	[DAI, parseCairo0Abi(cairo0.dai.abi)],
	[USDC, parseCairo0Abi(cairo0.starkgateProxy.abi)],
	[MYSWAP, parseCairo0Abi(cairo0.ozProxy.abi)],
]);
const cairo0Abi = (to: bigint) => cairo0Abis.get(to) ?? null;
/** The StarkGate ERC20, class 0x2760f25d...36a0, the implementation of USDC at block 60000. */
const starkgateErc20 = parseCairo0Abi(cairo0.starkgateErc20.abi);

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

	test("Cairo 0 account approve then swap, both targets proxies, legacy layout (block 60000, tx 0x35fe1d2a...fd55)", () => {
		const tx = txs.legacyMulticall;
		const POOL = MYSWAP;
		const TOKEN = USDC;
		expect(BigInt(tx.sender_address)).toBe(BigInt(cairo0.argentProxy.address));
		expect(executeLayout(cairo0Class(cairo0.argentProxy.abi))).toBe("legacy");
		const calls = decodeExecute(tx.calldata, "legacy", cairo0Abi);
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

	test("Cairo 0 DAI approve decoded, the swap through the mySwap proxy kept raw (block 60000, tx 0x659efd2d...39c5)", () => {
		const tx = txs.cairo0Multicall;
		const AMOUNT = 0x76484e20ed8b58a1n;
		expect(decodeExecute(tx.calldata, "legacy", cairo0Abi)).toEqual([
			{
				to: DAI,
				selector: selector("approve"),
				calldata: [MYSWAP, AMOUNT, 0n],
				function: "approve",
				inputs: { spender: MYSWAP, amount: AMOUNT },
			},
			{
				to: MYSWAP,
				selector: selector("swap"),
				calldata: [2n, DAI, AMOUNT, 0n, 0x106eed32129ee1n, 0n],
				function: null,
				inputs: null,
			},
		]);
	});

	test("Cairo 0 approve through the USDC proxy decoded with its implementation, the mySwap swap kept raw without one (block 60000, tx 0x35fe1d2a...fd55)", () => {
		const tx = txs.legacyMulticall;
		const asked: bigint[] = [];
		const implementationOf = (to: bigint) => {
			asked.push(to);
			return to === USDC ? starkgateErc20 : null;
		};
		const calls = decodeExecute(
			tx.calldata,
			"legacy",
			cairo0Abi,
			implementationOf,
		);
		expect(calls.map((call) => [call.function, call.inputs])).toEqual([
			["approve", { spender: MYSWAP, amount: 0xc0a1bbn }],
			[null, null],
		]);
		expect(asked).toEqual([USDC, MYSWAP]);
	});

	test("implementationOf is not asked for targets that are not proxies (block 60000, tx 0x659efd2d...39c5)", () => {
		const asked: bigint[] = [];
		decodeExecute(txs.cairo0Multicall.calldata, "legacy", cairo0Abi, (to) => {
			asked.push(to);
			return null;
		});
		expect(asked).toEqual([MYSWAP]);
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

	test("a proxy selector decodes with the implementation, which is not followed when it is a proxy too (synthetic: USDC transfer, block 60000)", () => {
		const usdc = cairo0Abis.get(USDC) ?? null;
		const transfer = {
			to: USDC,
			selector: selector("transfer"),
			calldata: [DAI, 5n, 0n],
		};
		expect(decodeCall(usdc, transfer, starkgateErc20)).toMatchObject({
			function: "transfer",
			inputs: { recipient: DAI, amount: 5n },
		});
		expect(decodeCall(usdc, transfer)).toMatchObject({ function: null });
		const nested = cairo0Abis.get(MYSWAP) ?? null;
		expect(decodeCall(usdc, transfer, nested)).toEqual({
			...transfer,
			function: null,
			inputs: null,
		});
		expect(() =>
			decodeCall(usdc, { ...transfer, selector: 1n }, starkgateErc20),
		).toThrow(UnknownFunctionError);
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
	test("propagates errors from abiOf", () => {
		const failure = new Error("class registry offline");
		expect(() =>
			decodeExecute(txs.currentMulticall.calldata, "current", () => {
				throw failure;
			}),
		).toThrow(failure);
	});

	test("propagates an unknown selector on a Cairo 0 class that is not a proxy (synthetic: block 60000 DAI approve with selector 0x1)", () => {
		const [approve] = splitExecuteCalldata(
			txs.cairo0Multicall.calldata,
			"legacy",
		);
		if (approve === undefined) throw new Error("empty multicall");
		expect(() =>
			decodeCall(cairo0Abi(DAI), { ...approve, selector: 1n }),
		).toThrow(UnknownFunctionError);
	});

	test("a raw input function keeps its felts under its name (synthetic call to the Argent __validate_deploy__)", () => {
		const argent = parseCairo0Abi(cairo0.argentAccount.abi);
		const call = {
			to: 1n,
			selector: selector("__validate_deploy__"),
			calldata: [7n, 8n],
		};
		expect(decodeCall(argent, call)).toEqual({
			...call,
			function: "__validate_deploy__",
			inputs: null,
		});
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

	test("Cairo 0: the Argent implementation and its proxy are legacy (block 60000)", () => {
		expect(executeLayout(cairo0Class(cairo0.argentAccount.abi))).toBe("legacy");
		expect(executeLayout(cairo0Class(cairo0.argentProxy.abi))).toBe("legacy");
	});

	test("Cairo 0: a proxy takes the layout of the implementation it is given (synthetic pairings)", () => {
		const proxy = cairo0Class(cairo0.argentProxy.abi);
		expect(executeLayout(proxy, cairo0Class(cairo0.argentAccount.abi))).toBe(
			"legacy",
		);
		expect(executeLayout(proxy, sierraClass(braavos.abi))).toBe("current");
		expect(() => executeLayout(proxy, cairo0Class(cairo0.dai.abi))).toThrow(
			"account class has no __execute__ function",
		);
	});

	test("Cairo 0: a class with neither __execute__ nor __default__ is rejected (DAI, block 60000)", () => {
		expect(() => executeLayout(cairo0Class(cairo0.dai.abi))).toThrow(
			"account class has no __execute__ function",
		);
	});

	test("Cairo 0: rejects an __execute__ of another shape", () => {
		const callArray = {
			type: "struct",
			name: "CallArray",
			size: 4,
			members: ["to", "selector", "data_offset", "data_len"].map(
				(name, offset) => ({ name, type: "felt", offset }),
			),
		};
		const execute = (inputs: [string, string][]) =>
			cairo0Class([
				callArray,
				{
					type: "function",
					name: "__execute__",
					inputs: inputs.map(([name, type]) => ({ name, type })),
					outputs: [],
				},
			]);
		const shapes: [string, string][][] = [
			[
				["to", "felt"],
				["selector", "felt"],
				["calldata_len", "felt"],
				["calldata", "felt*"],
				["nonce", "felt"],
			],
			[
				["call_array_len", "felt"],
				["call_array", "CallArray*"],
				["calldata_len", "felt"],
				["calldata", "felt*"],
				["nonce", "felt"],
			],
			[
				["call_array_len", "felt"],
				["call_array", "felt*"],
				["calldata_len", "felt"],
				["calldata", "felt*"],
			],
		];
		for (const inputs of shapes) {
			expect(() => executeLayout(execute(inputs))).toThrow(
				"Cairo 0 account __execute__ does not take (call_array: CallArray*, calldata: felt*)",
			);
		}
		expect(
			executeLayout(
				execute([
					["call_array_len", "felt"],
					["call_array", "CallArray*"],
					["calldata_len", "felt"],
					["calldata", "felt*"],
				]),
			),
		).toBe("legacy");
	});

	test("Cairo 0: rejects a call array that is not exactly four felts", () => {
		for (const names of [
			["to", "selector", "data_len"],
			["to", "selector", "data_offset", "data_len", "extra"],
		]) {
			const account = cairo0Class([
				{
					type: "struct",
					name: "CallArray",
					size: names.length,
					members: names.map((name, offset) => ({
						name,
						type: "felt",
						offset,
					})),
				},
				{
					type: "function",
					name: "__execute__",
					inputs: [
						{ name: "call_array_len", type: "felt" },
						{ name: "call_array", type: "CallArray*" },
						{ name: "calldata_len", type: "felt" },
						{ name: "calldata", type: "felt*" },
					],
					outputs: [],
				},
			]);
			expect(() => executeLayout(account)).toThrow(
				"Cairo 0 account __execute__ does not take (call_array: CallArray*, calldata: felt*)",
			);
		}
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
