import { describe, expect, test } from "bun:test";
import { selector } from "@atalaya/decoder";
import type { EventRow } from "@atalaya/storage";
import { type DexTrade, dexTrades } from "./dex";
import { dex, dexMigrationRows, dexRows } from "./fixtures/mainnet";

const ETH = "0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
const STRK =
	"0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const USDC =
	"0x53c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8";
const USDC_BRIDGED =
	"0x33068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const DAI = "0xda114221cb83fa859dbdb4c44beeaa0bb37c7537ad5ae66fe5e0efd20e6eb3";
/** The Ekubo Router that made the exact output swap (block 19578732). */
const ROUTER =
	"0x199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e";

/** `decimals()` of every token of the recorded swaps, as `starknet_call` returned it. */
const decimals = new Map(
	dex.decimals.map((entry) => [entry.address, entry.decimals]),
);

const rows = await dexRows();
const same = (a: string, b: string) => BigInt(a) === BigInt(b);

function recorded(label: string) {
	const found = dex.transactions.find((item) => item.labels.includes(label));
	if (found === undefined) throw new Error(`no transaction ${label}`);
	return found;
}
const rowsOf = (hash: string) =>
	rows.filter((row) => same(row.transactionHash, hash));
const swappedOf = (label: string) =>
	rowsOf(recorded(label).transactionHash).filter(
		(row) => row.eventPath?.at(-1) === "Swapped",
	);
const tradesOf = (label: string) =>
	dexTrades(rowsOf(recorded(label).transactionHash), { decimals }).trades;

/** The token, sender, recipient and amount of each recorded `Transfer` to or from the Core. */
function transfersOf(label: string) {
	return recorded(label).transfers.map((event) => {
		const [from, to, low, high] = (
			event.keys.length === 3
				? [...event.keys.slice(1), ...event.data]
				: event.data
		).map((felt) => BigInt(felt));
		return {
			token: `0x${BigInt(event.from_address).toString(16)}`,
			from: from as bigint,
			to: to as bigint,
			amount: (low as bigint) + ((high as bigint) << 128n),
		};
	});
}
const core = BigInt(dex.core);
const paidIn = (label: string, token: string) =>
	transfersOf(label).filter((item) => item.token === token && item.to === core);
const paidOut = (label: string, token: string) =>
	transfersOf(label).filter(
		(item) => item.token === token && item.from === core,
	);

interface I129 {
	mag: string;
	sign: boolean | string;
}
/** The decoded `Swapped` fields the synthetic cases change. */
interface Swapped {
	locker: string;
	pool_key: { token0: string; token1: string };
	params: { amount: I129; is_token1: boolean };
	delta: { amount0: I129; amount1: I129 };
}

/** A recorded row with its decoded `Swapped` changed by `edit`, for the synthetic cases. */
function patch(row: EventRow, edit: (fields: Swapped) => void): EventRow {
	const fields = JSON.parse(row.decoded ?? "{}");
	edit(fields);
	return { ...row, decoded: JSON.stringify(fields) };
}
const exactOutput = swappedOf("exact output")[0] as EventRow;
const only = (row: EventRow) => dexTrades([row], { decimals });
const exclusion = (row: EventRow) => {
	const { trades, excluded } = only(row);
	expect(trades).toEqual([]);
	return excluded.map(({ reason, detail }) => ({ reason, detail }));
};
const summary = (trades: DexTrade[]) =>
	trades.map((trade) =>
		[
			trade.amountSoldAdjusted,
			trade.tokenSold.slice(0, 6),
			"for",
			trade.amountBoughtAdjusted,
			trade.tokenBought.slice(0, 6),
		].join(" "),
	);

describe("mainnet swaps of every class", () => {
	const { trades, excluded } = dexTrades(rows, { decimals });

	test("the only recorded exclusions are swaps that move nothing", () => {
		expect(
			excluded.map((item) =>
				[item.blockNumber, item.eventIndex, item.reason, item.detail].join(" "),
			),
		).toEqual([
			"935991 2 not_a_trade neither amount moves",
			"935991 3 not_a_trade neither amount moves",
			"19583065 1 not_a_trade neither amount moves",
		]);
		expect(excluded.every((item) => item.protocol === "ekubo")).toBe(true);
	});

	test("every recorded Swapped is a trade or excluded, and nothing else is read", () => {
		const swapped = rows.filter((row) => row.eventPath?.at(-1) === "Swapped");
		expect(swapped.every((row) => row.decodeStatus === "ok")).toBe(true);
		expect(trades.length + excluded.length).toBe(swapped.length);
		expect(rows.length).toBeGreaterThan(swapped.length);
	});

	test("each of the 21 classes has a recorded swap that becomes a trade", () => {
		const classes = dex.transactions.filter((item) =>
			item.labels.some((label) => label.startsWith("class ")),
		);
		expect(classes.length).toBe(21);
		for (const item of classes) {
			const classHash = item.labels[0]?.slice("class ".length) as string;
			const at = dex.classAt.find(
				(entry) => entry.blockNumber === item.blockNumber,
			);
			expect(at?.classHash).toBe(classHash);
			expect(
				trades.some((trade) =>
					same(trade.transactionHash, item.transactionHash),
				),
			).toBe(true);
		}
	});

	/**
	 * Within a transaction whose Core events are only swaps and saved balances, what each token's
	 * `Transfer`s move into the Core, minus what they move out, is what the trades sold minus what
	 * they bought, plus what was saved in the Core.
	 */
	test("the Core's token flows in every transaction match its trades", () => {
		for (const item of dex.transactions) {
			if (item.labels.includes("migration")) continue;
			const hash = item.transactionHash;
			const flows = new Map<string, bigint>();
			const add = (token: string, amount: bigint) =>
				flows.set(token, (flows.get(token) ?? 0n) + amount);
			for (const transfer of transfersOf(item.labels[0] as string)) {
				add(
					transfer.token,
					transfer.to === core ? transfer.amount : -transfer.amount,
				);
			}
			for (const trade of trades.filter((t) => same(t.transactionHash, hash))) {
				add(trade.tokenSold, -trade.amountSold);
				add(trade.tokenBought, trade.amountBought);
			}
			for (const row of rowsOf(hash)) {
				const name = row.eventPath?.at(-1);
				expect(["Swapped", "SavedBalance"]).toContain(name as string);
				if (name !== "SavedBalance") continue;
				const saved = JSON.parse(row.decoded ?? "{}");
				add(`0x${BigInt(saved.key.token).toString(16)}`, -BigInt(saved.amount));
			}
			expect([...flows.values()].every((value) => value === 0n)).toBe(true);
		}
	});

	test("no trade sells or buys a zero amount, and trades keep input order", () => {
		expect(trades.every((t) => t.amountSold > 0n && t.amountBought > 0n)).toBe(
			true,
		);
		const order = trades.map((t) => [t.blockNumber, t.eventIndex]);
		expect(order).toEqual(
			[...order].sort((a, b) => (a[0] as number) - (b[0] as number)),
		);
	});
});

describe("mainnet cases", () => {
	test("an exact output swap names the token it paid in as sold", () => {
		const fields = JSON.parse(exactOutput.decoded ?? "{}");
		expect(fields.params.amount.sign).toBe(true);
		expect(fields.params.is_token1).toBe(true);
		const [trade] = tradesOf("exact output") as [DexTrade];
		expect(trade).toMatchObject({
			blockNumber: 19578732,
			protocol: "ekubo",
			trader: ROUTER,
			tokenSold: USDC_BRIDGED,
			amountSold: 60066140n,
			decimalsSold: 6,
			amountSoldAdjusted: "60.06614",
			tokenBought: STRK,
			amountBought: 1355105166796760176457n,
			decimalsBought: 18,
			amountBoughtAdjusted: "1355.105166796760176457",
			pool: `${USDC_BRIDGED}:${STRK}:0x20c49ba5e353f80000000000000000:0x3e8:0x0`,
		});
		expect(paidIn("exact output", USDC_BRIDGED).map((t) => t.amount)).toEqual([
			trade?.amountSold,
		]);
		expect(paidOut("exact output", STRK).map((t) => t.amount)).toEqual([
			trade?.amountBought,
		]);
	});

	test("a multi-hop swap is one row per pool, in event order", () => {
		const trades = tradesOf("multi-hop");
		expect(summary(trades)).toEqual([
			"15.793798 0x3306 for 0.011396225393153462 0x49d3",
			"15.888649606881267193 0xda11 for 15.812715 0x53c9",
			"15.812715 0x53c9 for 15.810549 0x3306",
		]);
		expect(trades.map((t) => t.eventIndex)).toEqual([0, 7, 8]);
		expect(new Set(trades.map((t) => t.trader)).size).toBe(1);
		expect(new Set(trades.map((t) => t.pool)).size).toBe(3);
		const [first, second, third] = trades as [DexTrade, DexTrade, DexTrade];
		expect(paidIn("multi-hop", DAI).map((t) => t.amount)).toEqual([
			second.amountSold,
		]);
		expect(paidOut("multi-hop", ETH).map((t) => t.amount)).toEqual([
			first.amountBought,
		]);
		expect(third.amountSold).toBe(second.amountBought);
		expect(transfersOf("multi-hop").length).toBe(2);
	});

	test("two swaps on one pool in one transaction are two rows", () => {
		const trades = tradesOf("same pool twice");
		expect(trades.length).toBe(2);
		expect(trades[0]?.pool).toBe(trades[1]?.pool as string);
		expect(summary(trades)).toEqual([
			"59.510021 0x53c9 for 59.501735 0x3306",
			"45.811316 0x53c9 for 45.804928 0x3306",
		]);
		expect(paidIn("same pool twice", USDC).map((t) => t.amount)).toEqual(
			trades.map((t) => t.amountSold),
		);
	});

	test("a pool with an extension keeps it in its key", () => {
		const [trade] = tradesOf("extension");
		expect(trade?.pool.split(":")).toEqual([
			STRK,
			"0x55a95cc3931a0cbc5ec3dbab8e453e2154843d1f3b4ff707edb0af2dba36c07",
			"0x28f5c28f5c28f5c28f5c28f5c28f5c2",
			"0x4e20",
			"0x6c90ced674399bf62eb83b6288e16c62c5e5a33819ce903452d8b278e739d52",
		]);
		expect(trade?.tokenSold).toBe(
			"0x55a95cc3931a0cbc5ec3dbab8e453e2154843d1f3b4ff707edb0af2dba36c07",
		);
	});

	/**
	 * Block 935991, tx 0x5447dbd4...1306: the owner replaces the Core's class with a migration
	 * class, 0x359c9d24...f2cb, which emits two `Swapped` with locker 0 and zero amounts and
	 * deltas, then replaces it with 0x27ecc724...871b within the same transaction. The state
	 * update of the block lists the Core in `replaced_classes`, so the registry gives every Core
	 * event of the block no class, as in every block where the Core replaced its class.
	 */
	test("the registry leaves the swaps of the 935991 migration ambiguous", async () => {
		const migration = await dexMigrationRows();
		const swapped = migration.filter(
			(row) => BigInt(row.keys[0] as string) === selector("Swapped"),
		);
		expect(swapped.length).toBe(2);
		expect(
			migration.every(
				(row) =>
					row.decodeStatus === "ambiguous_class" && row.classHash === null,
			),
		).toBe(true);
		const { trades, excluded } = dexTrades(migration, { decimals });
		expect(trades).toEqual([]);
		expect(excluded.map((item) => [item.eventIndex, item.reason])).toEqual([
			[2, "ambiguous_class"],
			[3, "ambiguous_class"],
		]);
		expect(recorded("migration").transfers).toEqual([]);
	});

	/**
	 * A defensive check, not the pipeline: `dexRows` pins the class at the block, which the
	 * registry would not. Even so, the migration's swaps move nothing and are not trades.
	 */
	test("the migration swaps are not trades even with the class pinned", () => {
		const swapped = swappedOf("migration");
		expect(swapped.length).toBe(2);
		for (const row of swapped) {
			expect(JSON.parse(row.decoded ?? "{}").locker).toBe("0x0");
			expect(exclusion(row)).toEqual([
				{ reason: "not_a_trade", detail: "neither amount moves" },
			]);
		}
	});

	test("a swap with a negative zero delta that moves nothing is not a trade", () => {
		const [row] = swappedOf("zero delta") as [EventRow];
		const fields = JSON.parse(row.decoded ?? "{}");
		expect(fields.delta).toEqual({
			amount0: { mag: "0x0", sign: false },
			amount1: { mag: "0x0", sign: true },
		});
		expect(exclusion(row)).toEqual([
			{ reason: "not_a_trade", detail: "neither amount moves" },
		]);
	});
});

describe("synthetic cases from the exact output swap", () => {
	test("the swap reads as it was recorded", () => {
		expect(only(exactOutput).trades.length).toBe(1);
	});

	test("a negative zero delta with the other side moving is one-sided", () => {
		const row = patch(exactOutput, (fields) => {
			fields.delta.amount1 = { mag: "0x0", sign: true };
		});
		expect(exclusion(row)).toEqual([
			{ reason: "not_a_trade", detail: "only amount0 moves" },
		]);
	});

	test("a swap where only one amount moves is not a trade", () => {
		const row = patch(exactOutput, (fields) => {
			fields.delta.amount0 = { mag: "0x0", sign: false };
		});
		expect(exclusion(row)).toEqual([
			{ reason: "not_a_trade", detail: "only amount1 moves" },
		]);
	});

	test("a negative zero params.amount allows no delta of the specified token", () => {
		const row = patch(exactOutput, (fields) => {
			fields.params.amount = { mag: "0x0", sign: true };
		});
		expect(exclusion(row)).toEqual([
			{
				reason: "inconsistent_event",
				detail: "the delta of the specified token is not within params.amount",
			},
		]);
	});

	test("both amounts flowing the same way is inconsistent", () => {
		const row = patch(exactOutput, (fields) => {
			fields.delta.amount1.sign = false;
		});
		expect(exclusion(row)).toEqual([
			{
				reason: "inconsistent_event",
				detail: "both deltas have the same sign",
			},
		]);
	});

	test("the specified token moving against params.amount is inconsistent", () => {
		const row = patch(exactOutput, (fields) => {
			fields.params.is_token1 = false;
		});
		expect(exclusion(row)).toEqual([
			{
				reason: "inconsistent_event",
				detail: "the delta of the specified token is not within params.amount",
			},
		]);
	});

	test("the specified token moving more than params.amount is inconsistent", () => {
		const row = patch(exactOutput, (fields) => {
			fields.params.amount.mag = `0x${(BigInt(fields.delta.amount1.mag) - 1n).toString(16)}`;
		});
		expect(exclusion(row)[0]?.reason).toBe("inconsistent_event");
	});

	test("a pool key whose tokens are not sorted is inconsistent", () => {
		const row = patch(exactOutput, (fields) => {
			const { token0, token1 } = fields.pool_key;
			fields.pool_key.token0 = token1;
			fields.pool_key.token1 = token0;
		});
		expect(exclusion(row)).toEqual([
			{
				reason: "inconsistent_event",
				detail: "pool key tokens are not sorted and non-zero",
			},
		]);
	});

	test("an unknown Core class is excluded", () => {
		expect(exclusion({ ...exactOutput, classHash: "0x1234" })).toEqual([
			{
				reason: "unknown_class",
				detail: "class 0x1234 is not a mainnet version",
			},
		]);
	});

	test("the class the Core was deployed with, which emitted no swap, is not known", () => {
		const deployed =
			"0x1de6097cf934095161fd2f5490ab3b5dc213edab7cdba0d7bad02a91f67977";
		expect(exclusion({ ...exactOutput, classHash: deployed })[0]?.reason).toBe(
			"unknown_class",
		);
	});

	test("fields that are not the declared ones are excluded", () => {
		const recordedFields = JSON.parse(exactOutput.decoded ?? "{}");
		const renamed = {
			...exactOutput,
			decoded: JSON.stringify({
				...recordedFields,
				delta: {
					amount_0: recordedFields.delta.amount0,
					amount1: recordedFields.delta.amount1,
				},
			}),
		};
		expect(exclusion(renamed)).toEqual([
			{
				reason: "unexpected_fields",
				detail: "delta has fields amount_0, amount1, not amount0, amount1",
			},
		]);
		const flag = patch(exactOutput, (fields) => {
			fields.delta.amount0.sign = "0x0";
		});
		expect(exclusion(flag)).toEqual([
			{
				reason: "unexpected_fields",
				detail: "delta.amount0.sign is not a bool",
			},
		]);
		const negative = patch(exactOutput, (fields) => {
			fields.locker = "-0x1";
		});
		expect(exclusion(negative)).toEqual([
			{
				reason: "unexpected_fields",
				detail: "locker is not a non-negative integer",
			},
		]);
	});

	test("an undecoded Core Swapped is excluded with its status", () => {
		const row: EventRow = {
			...exactOutput,
			decoded: null,
			eventName: null,
			eventPath: null,
			decodeStatus: "unknown_event",
			decodeError: "no event with this selector",
		};
		expect(exclusion(row)).toEqual([
			{ reason: "unknown_event", detail: "no event with this selector" },
		]);
	});

	test("a Swapped from another contract is not read", () => {
		const other = { ...exactOutput, contractAddress: ROUTER };
		expect(only(other)).toEqual({ trades: [], excluded: [] });
		expect(
			only({ ...other, decoded: null, decodeStatus: "unknown_event" }),
		).toEqual({ trades: [], excluded: [] });
	});

	test("other Core events are not read", () => {
		const saved = rowsOf(recorded("multi-hop").transactionHash).filter(
			(row) => row.eventPath?.at(-1) === "SavedBalance",
		);
		expect(saved.length).toBe(1);
		expect(dexTrades(saved)).toEqual({ trades: [], excluded: [] });
	});

	test("decimals are null when not given, never guessed", () => {
		const [trade] = dexTrades([exactOutput]).trades;
		expect(trade).toMatchObject({
			decimalsSold: null,
			amountSoldAdjusted: null,
			decimalsBought: null,
			amountBoughtAdjusted: null,
		});
	});
});
