import { describe, expect, test } from "bun:test";
import { selector } from "@atalaya/decoder";
import type { EventRow } from "@atalaya/storage";
import {
	block60000Rows,
	identitySierraRows,
	lordsRows,
	strkRows,
	tokens,
} from "./fixtures/mainnet";
import {
	adjustAmount,
	TableError,
	type TokenTransfer,
	tokenTransfers,
} from "./transfers";

const TRANSFER =
	"0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9";
const STRK =
	"0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const ETH = "0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
const DAI = "0xda114221cb83fa859dbdb4c44beeaa0bb37c7537ad5ae66fe5e0efd20e6eb3";
const LORDS =
	"0x124aeb495b947201f5fac96fd1138e326ad86195b98df6dec9009158a533b49";
const IDENTITY =
	"0x5dbdedc203e92749e2e746e2d40a768d966bd243df04a6b712e222bc040a9af";
const U128 = 2n ** 128n;

/** `decimals()` of every recorded token, as `starknet_call` returned it. */
const decimals = new Map(
	tokens.decimals.map((entry) => [entry.address, entry.decimals]),
);

const pick = (
	rows: EventRow[],
	transactionIndex: number,
	eventIndex: number,
) => {
	const row = rows.find(
		(item) =>
			item.transactionIndex === transactionIndex &&
			item.eventIndex === eventIndex,
	);
	if (row === undefined) throw new Error("no such row");
	return row;
};

/** A recorded row with its felts and decoded fields replaced, for the synthetic cases. */
function withFelts(
	row: EventRow,
	keys: string[],
	data: string[],
	decoded: Record<string, string>,
): EventRow {
	return { ...row, keys, data, decoded: JSON.stringify(decoded) };
}

const hex = (value: bigint) => `0x${value.toString(16)}`;

describe("accepted layouts (mainnet)", () => {
	test("STRK with from and to as keys, OpenZeppelin component path ERC20Event/Transfer (block 8987786)", async () => {
		const rows = (await strkRows()).filter(
			(row) => row.blockNumber === 8987786,
		);
		const { transfers, excluded } = tokenTransfers(rows, { decimals });
		expect(excluded).toEqual([]);
		expect(transfers).toHaveLength(4);
		const row = pick(rows, 3, 4);
		expect(row.keys).toHaveLength(3);
		expect(row.eventPath).toEqual(["ERC20Event", "Transfer"]);
		expect(transfers.at(-1)).toEqual({
			blockNumber: 8987786,
			blockHash: row.blockHash,
			blockTimestamp: row.blockTimestamp,
			date: row.date,
			transactionHash: row.transactionHash,
			transactionIndex: 3,
			eventIndex: 4,
			tokenAddress: STRK,
			from: "0x569e3406933186c97be76d8076c3ec1b60f7ab68fa97fd43f30497e4fa55f4f",
			to: "0x1176a1bd84444c89232ec27754698e5d2e7e1a7f1539f12027f28b23ec9f3d8",
			amount: 0x172c6cd3fca7620n,
			decimals: 18,
			amountAdjusted: "0.104364326223771168",
		} satisfies TokenTransfer);
	});

	test("STRK before its upgrade, a Sierra token with every field in data (block 8987784, tx 0x66a0fdc0...3330)", async () => {
		const rows = (await strkRows()).filter(
			(row) => row.blockNumber === 8987784,
		);
		const { transfers, excluded } = tokenTransfers(rows, { decimals });
		expect(excluded).toEqual([]);
		expect(transfers).toHaveLength(7);
		const row = pick(rows, 0, 13);
		expect(row.keys).toEqual([TRANSFER]);
		expect(row.eventPath).toEqual(["Transfer"]);
		expect(transfers[0]).toMatchObject({
			transactionHash:
				"0x66a0fdc016e1e1cffdbdd0a92ef2dcc1b6a2ea2f78cb594e454179cef0f3330",
			from: row.data[0],
			to: row.data[1],
			amount: 0xab5fcfc1ff0b580n,
			decimals: 18,
			amountAdjusted: "0.77180107096173504",
		});
	});

	test("LORDS, a Sierra class with Cairo 1.0 events and an empty path (block 1000011, tx 0x1915a19c...1641)", async () => {
		const rows = await lordsRows();
		const [row] = rows;
		expect(row).toMatchObject({ eventName: "Transfer", eventPath: [] });
		const { transfers, excluded } = tokenTransfers(rows, { decimals });
		expect(excluded).toEqual([]);
		expect(transfers).toEqual([
			{
				blockNumber: 1000011,
				blockHash:
					"0x6accd01703b671c1a36a9541959b35a966c5f4cb740d8f9cd6f0c226254217e",
				blockTimestamp: 1734729239,
				date: "2024-12-20",
				transactionHash:
					"0x1915a19c1b053a532ceb65d9f2c725bfebc464a797e4404e307b2e4e2be1641",
				transactionIndex: 16,
				eventIndex: 2,
				tokenAddress: LORDS,
				from: "0x91b13b83e5c34112aa066a844d4cbe6af99b3d134293829ca1730ea4869a71",
				to: "0x355f4233c9a2e5ef395d744cfb8ddc25b00a22f6a9831b66a381fbcc7ade28f",
				amount: 0xfb79f773e2b32a94n,
				decimals: 18,
				amountAdjusted: "18.120786652798593684",
			},
		]);
	});

	test("ETH through its proxy (from_, to, value) and DAI (sender, recipient, value), block 60000, tx 0x659efd2d...39c5", async () => {
		const rows = await block60000Rows();
		const { transfers } = tokenTransfers(rows, { decimals });
		expect(
			transfers.map((transfer) => [
				transfer.tokenAddress,
				transfer.eventIndex,
				transfer.from,
				transfer.to,
				transfer.amount,
				transfer.amountAdjusted,
			]),
		).toEqual([
			[
				DAI,
				1,
				"0x6647e4014f073df9869e288f8a958a094564275f2ab48d2e7c8554990891fd2",
				"0x10884171baf1914edc28d7afb619b40a4051cfae78a094a55d230f19e944a28",
				0x76484e20ed8b58a1n,
				"8.523148198129916065",
			],
			[
				ETH,
				2,
				"0x10884171baf1914edc28d7afb619b40a4051cfae78a094a55d230f19e944a28",
				"0x6647e4014f073df9869e288f8a958a094564275f2ab48d2e7c8554990891fd2",
				0x10a12afbc3ef7cn,
				"0.004680805611990908",
			],
			[
				ETH,
				3,
				"0x6647e4014f073df9869e288f8a958a094564275f2ab48d2e7c8554990891fd2",
				"0x1176a1bd84444c89232ec27754698e5d2e7e1a7f1539f12027f28b23ec9f3d8",
				386618224886894n,
				"0.000386618224886894",
			],
		]);
		expect(pick(rows, 21, 2).implementationClassHash).not.toBeNull();
	});

	test("a token without given decimals keeps its amount and has null decimals", async () => {
		const { transfers } = tokenTransfers(await lordsRows());
		expect(transfers[0]).toMatchObject({
			amount: 0xfb79f773e2b32a94n,
			decimals: null,
			amountAdjusted: null,
		});
	});
});

describe("excluded rows", () => {
	test("Starknet ID, a Cairo 0 ERC721 serialized exactly like the ETH Transfer, is excluded by its field names (block 60000, tx 0x35ae1fd4...19f3)", async () => {
		const rows = await block60000Rows();
		const identity = pick(rows, 3, 4);
		const eth = pick(rows, 21, 2);
		expect(identity).toMatchObject({
			contractAddress: IDENTITY,
			decodeStatus: "ok",
			eventName: "Transfer",
			eventPath: [],
		});
		expect([identity.keys, identity.data.length]).toEqual([
			eth.keys,
			eth.data.length,
		]);
		expect(tokenTransfers(rows).excluded).toEqual([
			{
				blockNumber: 60000,
				transactionHash:
					"0x35ae1fd4b0762f529ccdff6471789e3927ce3a3405c4d99477ceada89a419f3",
				transactionIndex: 3,
				eventIndex: 4,
				contractAddress: IDENTITY,
				reason: "not_erc20_transfer",
				detail: "fields from_, to, tokenId are not those of an ERC20 Transfer",
			},
		]);
	});

	test("Starknet ID after its upgrade, a Sierra ERC721 with token_id in keys, is excluded (block 1000055, tx 0x64abc8ab...4ab8)", async () => {
		const rows = await identitySierraRows();
		expect(rows[0]).toMatchObject({
			decodeStatus: "ok",
			eventPath: ["ERC721Event", "Transfer"],
			data: [],
		});
		const { transfers, excluded } = tokenTransfers(rows);
		expect(transfers).toEqual([]);
		expect(excluded).toEqual([
			{
				blockNumber: 1000055,
				transactionHash:
					"0x64abc8ab34963ee42609843d37d534c2fad89a7f59fee6ed5bd394645394ab8",
				transactionIndex: 9,
				eventIndex: 4,
				contractAddress: IDENTITY,
				reason: "not_erc20_transfer",
				detail: "fields from, to, token_id are not those of an ERC20 Transfer",
			},
		]);
	});

	test("STRK Transfer rows of its upgrade block are excluded as ambiguous_class (block 8987785)", async () => {
		const rows = (await strkRows()).filter(
			(row) => row.blockNumber === 8987785,
		);
		const candidates = rows.filter((row) => row.keys[0] === TRANSFER);
		expect(candidates).toHaveLength(19);
		const { transfers, excluded } = tokenTransfers(rows, { decimals });
		expect(transfers).toEqual([]);
		expect(excluded).toEqual(
			candidates.map((row) => ({
				blockNumber: 8987785,
				transactionHash: row.transactionHash,
				transactionIndex: row.transactionIndex,
				eventIndex: row.eventIndex,
				contractAddress: STRK,
				reason: "ambiguous_class",
				detail: row.decodeError,
			})),
		);
	});

	test("an unresolved proxy Transfer is excluded as unresolved_proxy (synthetic: block 60000 with the Starknet ID implementation slot at zero)", async () => {
		const rows = await block60000Rows("0x0");
		const { excluded } = tokenTransfers(rows);
		expect(excluded).toEqual([
			expect.objectContaining({
				eventIndex: 4,
				contractAddress: IDENTITY,
				reason: "unresolved_proxy",
				detail: pick(rows, 3, 4).decodeError,
			}),
		]);
	});

	test("events that are not a Transfer are left out of both lists", async () => {
		const rows = await block60000Rows();
		const approvals = rows.filter((row) => row.eventName === "Approval");
		expect(approvals).toHaveLength(2);
		expect(tokenTransfers(approvals)).toEqual({ transfers: [], excluded: [] });
	});
});

describe("felt checks (synthetic rows built from recorded ones)", () => {
	const eth = async () => pick(await block60000Rows(), 21, 2);
	const detailOf = (row: EventRow) => tokenTransfers([row]).excluded[0]?.detail;

	test("a Transfer under a variant that is not flat, whose first key is the outer selector, is accepted", async () => {
		const row = pick(
			(await strkRows()).filter((item) => item.blockNumber === 8987786),
			3,
			4,
		);
		const nested = {
			...row,
			keys: [hex(selector("ERC20Event")), ...row.keys],
		};
		const { transfers, excluded } = tokenTransfers([nested]);
		expect(excluded).toEqual([]);
		expect(transfers.map((transfer) => transfer.amount)).toEqual([
			0x172c6cd3fca7620n,
		]);
	});

	test("a value with a nonzero high felt is accepted with the full u256", async () => {
		const row = await eth();
		const [from, to, low] = row.data as [string, string, string];
		const amount = BigInt(low) + 5n * U128;
		const { transfers } = tokenTransfers([
			withFelts(row, row.keys, [from, to, low, "0x5"], {
				from_: from,
				to,
				value: hex(amount),
			}),
		]);
		expect(transfers.map((transfer) => transfer.amount)).toEqual([amount]);
	});

	test("a value that ignores the high felt is excluded", async () => {
		const row = await eth();
		const [from, to, low] = row.data as [string, string, string];
		expect(
			detailOf(
				withFelts(row, row.keys, [from, to, low, "0x5"], {
					from_: from,
					to,
					value: low,
				}),
			),
		).toBe("value is not the u256 of the last two data felts");
	});

	test("a low felt of 128 bits or more is excluded even when the sum matches", async () => {
		const row = await eth();
		const [from, to] = row.data as [string, string];
		expect(
			detailOf(
				withFelts(row, row.keys, [from, to, hex(U128), "0x0"], {
					from_: from,
					to,
					value: hex(U128),
				}),
			),
		).toBe("value is not the u256 of the last two data felts");
	});

	test("a one felt value is excluded", async () => {
		const row = await eth();
		const [from, to, low] = row.data as [string, string, string];
		expect(
			detailOf(
				withFelts(row, row.keys, [from, to, low], {
					from_: from,
					to,
					value: low,
				}),
			),
		).toBe("value is not the u256 of the last two data felts");
	});

	test("from and to that are not the felts before the amount are excluded", async () => {
		const row = await eth();
		const [from, to, low] = row.data as [string, string, string];
		expect(
			detailOf(
				withFelts(row, row.keys, row.data, { from_: to, to: from, value: low }),
			),
		).toBe("from and to are not the two felts before the amount");
	});

	test("an amount serialized in keys is excluded (Sierra ERC721 felts with the field renamed to value)", async () => {
		const [row] = await identitySierraRows();
		if (row === undefined) throw new Error("no row");
		const [, from, to, low] = row.keys as [string, string, string, string];
		expect(
			detailOf(withFelts(row, row.keys, [], { from, to, value: low })),
		).toBe("the amount is not in data");
	});

	test("a field that is not a non-negative integer is excluded", async () => {
		const row = await eth();
		const [from, to] = row.data as [string, string];
		expect(
			detailOf(
				withFelts(row, row.keys, row.data, { from_: from, to, value: "-0x1" }),
			),
		).toBe("field value is not a non-negative integer");
	});
});

describe("decimals", () => {
	test("keys are matched in any felt form", async () => {
		const rows = await block60000Rows();
		for (const key of [
			"0x0049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7",
			"0x49D36570D4E46F48E99674BD3FCC84644DDD6B96F7C741B1562B82F9E004DC7",
		]) {
			const { transfers } = tokenTransfers(rows, {
				decimals: new Map([[key, 6]]),
			});
			expect(
				transfers.map((transfer) => [transfer.tokenAddress, transfer.decimals]),
			).toEqual([
				[DAI, null],
				[ETH, 6],
				[ETH, 6],
			]);
		}
	});

	test("invalid decimals throw", () => {
		for (const map of [
			new Map([["eth", 18]]),
			new Map([[ETH, 256]]),
			new Map([[ETH, -1]]),
			new Map([[ETH, 1.5]]),
			new Map([
				[ETH, 18],
				[`0x0${ETH.slice(2)}`, 6],
			]),
		]) {
			expect(() => tokenTransfers([], { decimals: map })).toThrow(TableError);
		}
	});

	test("adjustAmount is exact and trimmed", () => {
		expect(adjustAmount(1n, 6)).toBe("0.000001");
		expect(adjustAmount(1_500_000n, 6)).toBe("1.5");
		expect(adjustAmount(100_000_000n, 6)).toBe("100");
		expect(adjustAmount(0n, 18)).toBe("0");
		expect(adjustAmount(42n, 0)).toBe("42");
		expect(adjustAmount(2n ** 256n - 1n, 18)).toBe(
			"115792089237316195423570985008687907853269984665640564039457.584007913129639935",
		);
		expect(adjustAmount(1n, 255)).toBe(`0.${"0".repeat(254)}1`);
		expect(() => adjustAmount(-1n, 6)).toThrow(TableError);
		expect(() => adjustAmount(1n, 256)).toThrow(TableError);
	});
});
