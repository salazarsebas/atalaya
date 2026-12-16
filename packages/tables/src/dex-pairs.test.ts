import { describe, expect, test } from "bun:test";
import { selector } from "@atalaya/decoder";
import type { EventRow } from "@atalaya/storage";
import { type DexTrade, dexTrades } from "./dex";
import { dexPairRegistryRows, dexPairRows, dexPairs } from "./fixtures/mainnet";
import { leafName } from "./shared";

const ETH = "0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
const USDC =
	"0x53c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8";
const STRK =
	"0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
/** The JediSwap V1 pair ETH/USDC that took in both tokens in blocks 23431 and 25520. */
const JEDI_ETH_USDC =
	"0x4d0390b777b424e43839cd1e744799f3de6c176c7e32c1812a41dbd9c19db6a";
const JEDI_PAIR_PROXY =
	"0x7b5cd6a6949cc1730f89d795f2442f6ab431ea6c9a5be00685d50f97433c5eb";
const JEDI_PAIR =
	"0x2b39bc3f4c1fd5bef8b7d21504c44e0da59cf27b350551b13d913da52e40d3b";

const decimals = new Map(
	dexPairs.decimals.map((entry) => [entry.address, entry.decimals]),
);
const rows = await dexPairRows();
const same = (a: string, b: string) => BigInt(a) === BigInt(b);
const isSwap = (row: EventRow) => leafName(row) === "Swap";
const isCreation = (row: EventRow) =>
	["PairCreated", "StablePairCreated"].includes(leafName(row) ?? "");
const creationRows = rows.filter(isCreation);

function recorded(...labels: string[]) {
	const found = dexPairs.transactions.find((item) =>
		labels.every((label) => item.labels.includes(label)),
	);
	if (found === undefined) throw new Error(`no transaction ${labels}`);
	return found;
}
const rowsOf = (hash: string) =>
	rows.filter((row) => same(row.transactionHash, hash));
/** The rows of a recorded transaction with every creation in the input. */
const inputOf = (...labels: string[]) => [
	...creationRows,
	...rowsOf(recorded(...labels).transactionHash),
];
const swapOf = (...labels: string[]) =>
	rowsOf(recorded(...labels).transactionHash).find(isSwap) as EventRow;

/** The token, sender, recipient and amount of each recorded `Transfer` of a transaction. */
function transfersOf(hash: string) {
	const item = dexPairs.transactions.find((entry) =>
		same(entry.transactionHash, hash),
	);
	return (item?.transfers ?? []).map((event) => {
		const [from, to, low, high] = (
			event.keys.length === 3
				? [...event.keys.slice(1), ...event.data]
				: event.data
		).map((felt) => BigInt(felt));
		return {
			token: BigInt(event.from_address),
			from: from as bigint,
			to: to as bigint,
			amount: (low as bigint) + ((high as bigint) << 128n),
		};
	});
}
const sum = (amounts: bigint[]) => amounts.reduce((a, b) => a + b, 0n);
/** What the transfers of `trade`'s transaction moved into and out of its pool. */
function flows(trade: DexTrade) {
	const pool = BigInt(trade.pool);
	const transfers = transfersOf(trade.transactionHash);
	return {
		soldIn: sum(
			transfers
				.filter((t) => t.token === BigInt(trade.tokenSold) && t.to === pool)
				.map((t) => t.amount),
		),
		boughtOut: transfers.filter(
			(t) => t.token === BigInt(trade.tokenBought) && t.from === pool,
		),
	};
}

interface Swap {
	[field: string]: string;
}
/** A row with its decoded fields changed by `edit`, for the synthetic cases. */
function patch(row: EventRow, edit: (fields: Swap) => void): EventRow {
	const fields = JSON.parse(row.decoded ?? "{}");
	edit(fields);
	return { ...row, decoded: JSON.stringify(fields) };
}
const exclusions = (input: EventRow[]) => {
	const { trades, excluded } = dexTrades(input, { decimals });
	expect(trades).toEqual([]);
	return excluded.map(({ reason, detail }) => ({ reason, detail }));
};

describe("mainnet swaps of every protocol and class", () => {
	const { trades, excluded } = dexTrades(rows, { decimals });

	test("the only exclusions are the two swaps that took in both tokens and the unknown pair", () => {
		expect(
			excluded.map((item) =>
				[item.blockNumber, item.protocol, item.reason, item.detail].join(" "),
			),
		).toEqual([
			"23431 jediswap_v1 ambiguous_trade both tokens flow in",
			"25520 jediswap_v1 ambiguous_trade both tokens flow in",
			"53189 10kswap unknown_pool no creation of a 10kswap factory in the input names this pair",
		]);
	});

	test("every recorded Swap decodes and is a trade or excluded, and no creation is excluded", () => {
		const swaps = rows.filter(isSwap);
		expect(swaps.every((row) => row.decodeStatus === "ok")).toBe(true);
		expect(trades.length + excluded.length).toBe(swaps.length);
		expect(creationRows.length).toBe(dexPairs.creations.length);
		expect(creationRows.every((row) => row.decodeStatus === "ok")).toBe(true);
	});

	test("each recorded pair class has a swap that becomes a trade", () => {
		const classes = dexPairs.transactions.filter((item) =>
			item.labels.some((label) => label.startsWith("class ")),
		);
		expect(classes.length).toBe(10);
		for (const item of classes) {
			const classHash = item.labels[1]?.slice("class ".length) as string;
			const traded = trades.filter((trade) =>
				same(trade.transactionHash, item.transactionHash),
			);
			expect(
				traded.some((trade) =>
					dexPairs.classAt.some(
						(entry) =>
							same(entry.address, trade.pool) &&
							entry.blockNumber === item.blockNumber &&
							same(entry.classHash, classHash),
					),
				),
			).toBe(true);
		}
	});

	/**
	 * What the transfers move of the sold token into the pair is what the trade sold, and what
	 * they move of the bought token out of it is what it bought, sent to the `to` of the `Swap`.
	 */
	test("every trade matches the transfers into and out of its pair", () => {
		expect(trades.length).toBe(20);
		for (const trade of trades) {
			const { soldIn, boughtOut } = flows(trade);
			expect(soldIn).toBe(trade.amountSold);
			expect(boughtOut.map((t) => t.amount)).toEqual([trade.amountBought]);
			const swap = rows.find(
				(row) =>
					same(row.transactionHash, trade.transactionHash) &&
					row.eventIndex === trade.eventIndex,
			) as EventRow;
			expect(boughtOut[0]?.to).toBe(BigInt(JSON.parse(swap.decoded ?? "").to));
		}
	});

	test("the transfers of every Nostra class match its trade, as Nostra has no public source", () => {
		const nostra = dexPairs.transactions.filter(
			(item) =>
				item.labels.includes("nostra") &&
				item.labels.some((label) => label.startsWith("class ")),
		);
		expect(nostra.length).toBe(5);
		for (const item of nostra) {
			const traded = trades.filter((trade) =>
				same(trade.transactionHash, item.transactionHash),
			);
			expect(traded.length).toBe(1);
			const [trade] = traded as [DexTrade];
			expect(trade.protocol).toBe("nostra");
			expect(flows(trade).soldIn).toBe(trade.amountSold);
			expect(flows(trade).boughtOut.map((t) => t.amount)).toEqual([
				trade.amountBought,
			]);
		}
	});

	test("pool and contract are the pair, and trades keep input order", () => {
		expect(trades.every((trade) => trade.pool === trade.contractAddress)).toBe(
			true,
		);
		expect(trades.every((t) => t.amountSold > 0n && t.amountBought > 0n)).toBe(
			true,
		);
		const order = trades.map((t) => [t.blockNumber, t.eventIndex]);
		expect(order).toEqual(
			[...order].sort((a, b) => (a[0] as number) - (b[0] as number)),
		);
	});

	test("the creations can follow the swaps in the input", () => {
		const late = dexTrades([...rows].reverse(), { decimals });
		expect(late.trades.length).toBe(trades.length);
		expect(late.excluded.length).toBe(excluded.length);
	});
});

describe("mainnet cases", () => {
	test("a 10KSwap swap sells USDC for STRK", () => {
		const [trade] = dexTrades(inputOf("10kswap", "single"), { decimals })
			.trades as [DexTrade];
		expect(trade).toMatchObject({
			blockNumber: 19574830,
			protocol: "10kswap",
			pool: "0x66733193503019e4e9472f598ff32f15951a0ddb8fb5001f0beaa8bd1fb6840",
			trader:
				"0x73959acb4d6ae0940549fa409d580822455b2d5b12c32048dc3c07ddf2732d9",
			tokenSold: USDC,
			amountSold: 4179717n,
			decimalsSold: 6,
			amountSoldAdjusted: "4.179717",
			tokenBought: STRK,
			amountBought: 94438485279997263852n,
			decimalsBought: 18,
			amountBoughtAdjusted: "94.438485279997263852",
		});
	});

	test("a StarkDefi trader is the sender key, not the recipient key", () => {
		const trades = dexTrades(rows).trades.filter(
			(trade) => trade.protocol === "starkdefi",
		);
		const checked = trades.filter((trade) => {
			const row = rows.find(
				(item) =>
					same(item.transactionHash, trade.transactionHash) &&
					item.eventIndex === trade.eventIndex,
			) as EventRow;
			expect(BigInt(trade.trader)).toBe(BigInt(row.keys[1] as string));
			return !same(row.keys[1] as string, row.keys[2] as string);
		});
		expect(checked.length).toBeGreaterThan(0);
	});

	test("a multi-hop swap is one row per pair, in event order", () => {
		const trades = dexTrades(inputOf("10kswap", "multi-hop")).trades;
		expect(trades.length).toBe(2);
		const [first, second] = trades as [DexTrade, DexTrade];
		expect(first.eventIndex).toBeLessThan(second.eventIndex);
		expect(first.pool).not.toBe(second.pool);
		expect(first.tokenBought).toBe(second.tokenSold);
		expect(first.amountBought).toBe(second.amountSold);
	});

	test("a swap through two protocols is one row each", () => {
		const trades = dexTrades(inputOf("two protocols")).trades;
		expect(trades.map((trade) => trade.protocol).sort()).toEqual([
			"10kswap",
			"jediswap_v1",
		]);
	});

	/**
	 * Block 23431, tx 0x4ab6ef3a...77a0: the JediSwap ETH/USDC pair reports 5e13 wei of ETH and
	 * 10000 of USDC in and 90940 USDC out, while the only transfer into it is the trader's ETH: the
	 * USDC was already in the pair. Block 25520 is the same with the tokens the other way.
	 */
	test("a pair swap that took in both tokens is ambiguous", () => {
		for (const label of ["both in, token1 out", "both in, token0 out"]) {
			const swap = swapOf(label);
			expect(same(swap.contractAddress, JEDI_ETH_USDC)).toBe(true);
			expect(exclusions(inputOf(label))).toEqual([
				{ reason: "ambiguous_trade", detail: "both tokens flow in" },
			]);
			const into = transfersOf(swap.transactionHash).filter(
				(t) => t.to === BigInt(JEDI_ETH_USDC),
			);
			expect(into.length).toBe(1);
		}
		const fields = JSON.parse(swapOf("both in, token1 out").decoded ?? "");
		expect(BigInt(fields.amount1In)).toBe(10000n);
		expect(BigInt(fields.amount1Out)).toBe(90940n);
		expect(
			transfersOf(swapOf("both in, token1 out").transactionHash)
				.filter((t) => t.to === BigInt(JEDI_ETH_USDC))
				.map((t) => [t.token, t.amount]),
		).toEqual([[BigInt(ETH), 50000000000000n]]);
	});

	test("a JediSwap pair decoded through the registry reads as with the stub", async () => {
		const registryRows = await dexPairRegistryRows();
		const swap = registryRows.find(isSwap) as EventRow;
		expect(swap.decodeStatus).toBe("ok");
		expect(same(swap.classHash as string, JEDI_PAIR_PROXY)).toBe(true);
		expect(same(swap.implementationClassHash as string, JEDI_PAIR)).toBe(true);
		expect(
			registryRows.map((row) => [leafName(row), row.decodeStatus]),
		).toEqual([
			["Sync", "ok"],
			["Swap", "ok"],
		]);
		const abi = (dexPairs.classes[JEDI_PAIR]?.abi ?? []) as {
			type: string;
			name: string;
		}[];
		const declared = abi.filter(
			(entry) => entry.type === "event" && entry.name === "Transfer",
		);
		expect(declared.length).toBe(2);
		const viaRegistry = dexTrades([...creationRows, ...registryRows]).trades;
		const viaStub = dexTrades(inputOf("jediswap_v1", "single")).trades;
		expect(viaRegistry.length).toBe(1);
		expect(viaRegistry).toEqual(viaStub);
	});

	test("a swap of a pair of the 10KSwap class from another factory is an unknown pool", () => {
		expect(exclusions(inputOf("other factory"))).toEqual([
			{
				reason: "unknown_pool",
				detail: "no creation of a 10kswap factory in the input names this pair",
			},
		]);
	});

	test("a swap whose creation is not in the input is an unknown pool", () => {
		for (const item of dexPairs.transactions) {
			const { trades, excluded } = dexTrades(rowsOf(item.transactionHash));
			expect(trades).toEqual([]);
			expect(excluded.every((e) => e.reason === "unknown_pool")).toBe(true);
		}
	});
});

describe("synthetic cases", () => {
	const tenk = swapOf("10kswap", "single");
	const tenkInput = (row: EventRow) => [...creationRows, row];
	const creationOf = (pair: string) =>
		creationRows.find((row) => {
			const fields = JSON.parse(row.decoded ?? "{}");
			return same(fields.pair, pair);
		}) as EventRow;
	const others = (pair: string) =>
		creationRows.filter((row) => row !== creationOf(pair));

	test("the swap reads as recorded", () => {
		expect(dexTrades(tenkInput(tenk)).trades.length).toBe(1);
	});

	const amounts = (in0: string, in1: string, out0: string, out1: string) =>
		patch(tenk, (fields) => {
			Object.assign(fields, {
				amount0In: in0,
				amount1In: in1,
				amount0Out: out0,
				amount1Out: out1,
			});
		});

	test("token0 (STRK) in and token1 (USDC) out sells token0", () => {
		const [trade] = dexTrades(tenkInput(amounts("0x5", "0x0", "0x0", "0x7")))
			.trades as [DexTrade];
		expect(trade).toMatchObject({
			tokenSold: STRK,
			amountSold: 5n,
			tokenBought: USDC,
			amountBought: 7n,
		});
		const [reverse] = dexTrades(tenkInput(amounts("0x0", "0x5", "0x7", "0x0")))
			.trades as [DexTrade];
		expect(reverse).toMatchObject({
			tokenSold: USDC,
			amountSold: 5n,
			tokenBought: STRK,
			amountBought: 7n,
		});
	});

	test("both in, both out or both ways is ambiguous", () => {
		expect(exclusions(tenkInput(amounts("0x5", "0x1", "0x0", "0x7")))).toEqual([
			{ reason: "ambiguous_trade", detail: "both tokens flow in" },
		]);
		expect(exclusions(tenkInput(amounts("0x5", "0x0", "0x1", "0x7")))).toEqual([
			{ reason: "ambiguous_trade", detail: "both tokens flow out" },
		]);
		expect(exclusions(tenkInput(amounts("0x5", "0x1", "0x2", "0x7")))).toEqual([
			{ reason: "ambiguous_trade", detail: "both tokens flow in and out" },
		]);
	});

	test("one token moving alone is not a trade", () => {
		expect(exclusions(tenkInput(amounts("0x5", "0x0", "0x3", "0x0")))).toEqual([
			{ reason: "not_a_trade", detail: "only token0 moves" },
		]);
		expect(exclusions(tenkInput(amounts("0x0", "0x5", "0x0", "0x3")))).toEqual([
			{ reason: "not_a_trade", detail: "only token1 moves" },
		]);
	});

	test("nothing in or nothing out is inconsistent", () => {
		expect(exclusions(tenkInput(amounts("0x0", "0x0", "0x0", "0x7")))).toEqual([
			{ reason: "inconsistent_event", detail: "no amount flows in" },
		]);
		expect(exclusions(tenkInput(amounts("0x5", "0x0", "0x0", "0x0")))).toEqual([
			{ reason: "inconsistent_event", detail: "no amount flows out" },
		]);
	});

	test("fields that are not the declared ones are excluded", () => {
		const renamed = patch(tenk, (fields) => {
			fields.amount_0_in = fields.amount0In as string;
			delete fields.amount0In;
		});
		expect(exclusions(tenkInput(renamed))[0]?.reason).toBe("unexpected_fields");
		const negative = patch(tenk, (fields) => {
			fields.sender = "-0x1";
		});
		expect(exclusions(tenkInput(negative))).toEqual([
			{
				reason: "unexpected_fields",
				detail: "sender is not a non-negative integer",
			},
		]);
	});

	test("a named pair whose row carries another class is an unknown class", () => {
		expect(exclusions(tenkInput({ ...tenk, classHash: "0x1234" }))).toEqual([
			{
				reason: "unknown_class",
				detail: "class 0x1234 is not a mainnet version",
			},
		]);
		const nostra = swapOf("nostra", "multi-hop");
		expect(
			exclusions([...creationRows, { ...nostra, classHash: tenk.classHash }])[0]
				?.reason,
		).toBe("unknown_class");
	});

	test("a JediSwap pair needs both its proxy and its implementation class", () => {
		const jedi = swapOf("jediswap_v1", "single");
		expect(dexTrades([...creationRows, jedi]).trades.length).toBe(1);
		expect(
			exclusions([
				...creationRows,
				{ ...jedi, implementationClassHash: "0x1" },
			]),
		).toEqual([
			{
				reason: "unknown_class",
				detail: `proxy class ${jedi.classHash} with implementation 0x1 is not a mainnet version`,
			},
		]);
		expect(
			exclusions([...creationRows, { ...jedi, classHash: "0x2" }])[0]?.reason,
		).toBe("unknown_class");
		expect(
			exclusions([
				...creationRows,
				{ ...tenk, implementationClassHash: tenk.classHash },
			])[0]?.reason,
		).toBe("unknown_class");
	});

	test("a Swap of an unnamed contract running no pair class is not read", () => {
		const other = {
			...tenk,
			contractAddress: "0x1234",
			classHash: "0x1234",
		};
		expect(dexTrades([...creationRows, other])).toEqual({
			trades: [],
			excluded: [],
		});
	});

	test("an undecoded Swap of a named pair is excluded with its status", () => {
		const row: EventRow = {
			...tenk,
			decoded: null,
			eventName: null,
			eventPath: null,
			decodeStatus: "unknown_event",
			decodeError: "no event with this selector",
		};
		expect(BigInt(row.keys[0] as string)).toBe(selector("Swap"));
		expect(exclusions(tenkInput(row))).toEqual([
			{ reason: "unknown_event", detail: "no event with this selector" },
		]);
	});

	describe("creations", () => {
		const creation = creationOf(tenk.contractAddress);
		const unknownPool = {
			reason: "unknown_pool",
			detail: "no creation of a 10kswap factory in the input names this pair",
		} as const;

		test("a creation of an unrecorded factory class names no pair", () => {
			const { trades, excluded } = dexTrades([
				{ ...creation, classHash: "0x1234" },
				tenk,
			]);
			expect(trades).toEqual([]);
			expect(excluded.map((e) => [e.protocol, e.reason, e.detail])).toEqual([
				["10kswap", "unknown_class", "class 0x1234 is not a mainnet version"],
				["10kswap", unknownPool.reason, unknownPool.detail],
			]);
		});

		test("a JediSwap creation needs its factory implementation", () => {
			const jedi = swapOf("jediswap_v1", "single");
			const jediCreation = creationOf(jedi.contractAddress);
			expect(jediCreation.implementationClassHash).not.toBeNull();
			const { excluded } = dexTrades([
				{ ...jediCreation, implementationClassHash: "0x1" },
				jedi,
			]);
			expect(excluded.map((e) => e.reason)).toEqual([
				"unknown_class",
				"unknown_pool",
			]);
		});

		test("a creation with unsorted tokens or no pair names no pair", () => {
			const swapped = patch(creation, (fields) => {
				[fields.token0, fields.token1] = [
					fields.token1 as string,
					fields.token0 as string,
				];
			});
			const zero = patch(creation, (fields) => {
				fields.pair = "0x0";
			});
			for (const row of [swapped, zero]) {
				expect(exclusions([row, tenk])).toEqual([
					{
						reason: "inconsistent_event",
						detail:
							"PairCreated tokens are not sorted and non-zero, or its pair is zero",
					},
					unknownPool,
				]);
			}
		});

		test("a Nostra creation is read with the layout of its factory class", () => {
			const nostra = swapOf("nostra", "multi-hop");
			const nostraCreation = creationOf(nostra.contractAddress);
			expect(Object.keys(JSON.parse(nostraCreation.decoded ?? ""))).toEqual([
				"token_0",
				"token_1",
				"pair",
			]);
			const withCount = patch(nostraCreation, (fields) => {
				fields.total_pairs = "0x1";
			});
			expect(exclusions([withCount, nostra])[0]).toEqual({
				reason: "unexpected_fields",
				detail:
					"PairCreated has fields token_0, token_1, pair, total_pairs, not token_0, token_1, pair",
			});
		});

		test("two creations of one pair with other tokens make its swaps inconsistent", () => {
			const other = patch(
				{ ...creation, eventIndex: creation.eventIndex + 1 },
				(fields) => {
					fields.token0 = "0x1";
				},
			);
			const [entry] = exclusions([creation, other, tenk]);
			expect(entry?.reason).toBe("inconsistent_event");
			expect(entry?.detail).toContain(
				`${creation.transactionHash}:${creation.eventIndex}`,
			);
			expect(entry?.detail).toContain(
				`${creation.transactionHash}:${creation.eventIndex + 1}`,
			);
		});

		test("a creation repeated identically is not a conflict", () => {
			expect(dexTrades([creation, creation, tenk]).trades.length).toBe(1);
		});

		test("an undecoded creation is excluded with its status", () => {
			const row: EventRow = {
				...creation,
				decoded: null,
				eventName: null,
				eventPath: null,
				decodeStatus: "unknown_event",
				decodeError: "no event with this selector",
			};
			expect(exclusions([row, tenk])).toEqual([
				{ reason: "unknown_event", detail: "no event with this selector" },
				unknownPool,
			]);
		});

		test("other pairs' creations do not name this one", () => {
			expect(exclusions([...others(tenk.contractAddress), tenk])).toEqual([
				unknownPool,
			]);
		});
	});

	test("decimals are null when not given, never guessed", () => {
		const [trade] = dexTrades(tenkInput(tenk)).trades;
		expect(trade).toMatchObject({
			decimalsSold: null,
			amountSoldAdjusted: null,
			decimalsBought: null,
			amountBoughtAdjusted: null,
		});
	});
});
