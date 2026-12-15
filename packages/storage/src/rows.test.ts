import { describe, expect, test } from "bun:test";
import { UnknownClassError } from "@atalaya/registry";
import { StorageError } from "./events";
import {
	cairo0Events,
	cairo0Header,
	cairo0Registry,
	ethEvents,
	ethHeader,
	ethRegistry,
	fixtureCache,
	strkEvents,
	strkHeaders,
	strkRegistry,
	strkUpgrade,
} from "./fixtures/mainnet";
import { decodeEvents, encodeDecoded } from "./rows";

const STRK =
	"0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const TRANSFER =
	"0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9";

const decodeStrk = (events = strkEvents, cache = fixtureCache()) =>
	decodeEvents({
		headers: strkHeaders,
		events,
		registry: strkRegistry(),
		cache,
	});

describe("STRK events around its upgrade (blocks 8987784 to 8987786)", () => {
	test("every event becomes a row, ordered by block, transaction and event index", async () => {
		const rows = await decodeStrk([...strkEvents].reverse());
		expect(rows).toHaveLength(31);
		expect(
			rows.map((row) => [
				row.blockNumber,
				row.transactionIndex,
				row.eventIndex,
			]),
		).toEqual(
			strkEvents.map((event) => [
				event.blockNumber,
				event.transactionIndex,
				event.eventIndex,
			]),
		);
	});

	test("block 8987784 decodes with the old class (tx 0x66a0fdc0...3330)", async () => {
		const [first] = await decodeStrk();
		expect(first).toEqual({
			blockNumber: 8987784,
			blockHash:
				"0x6307714ce0cc81818828c867681f3c1f5c6d331ea3b0b9414693500b31f5883",
			blockTimestamp: 1776703076,
			date: "2026-04-20",
			transactionHash:
				"0x66a0fdc016e1e1cffdbdd0a92ef2dcc1b6a2ea2f78cb594e454179cef0f3330",
			transactionIndex: 0,
			eventIndex: 13,
			contractAddress: STRK,
			classHash: strkUpgrade.oldClassHash,
			eventName: "src::strk::erc20_lockable::ERC20Lockable::Transfer",
			eventPath: ["Transfer"],
			keys: [TRANSFER],
			data: [
				"0x3948411581286e31be9b1786f2c3cf0085b906e1b55a2bf52ec4c1ff99ace10",
				"0x1176a1bd84444c89232ec27754698e5d2e7e1a7f1539f12027f28b23ec9f3d8",
				"0xab5fcfc1ff0b580",
				"0x0",
			],
			decoded:
				'{"from":"0x3948411581286e31be9b1786f2c3cf0085b906e1b55a2bf52ec4c1ff99ace10","to":"0x1176a1bd84444c89232ec27754698e5d2e7e1a7f1539f12027f28b23ec9f3d8","value":"0xab5fcfc1ff0b580"}',
			decodeStatus: "ok",
			decodeError: null,
		});
	});

	test("block 8987785 is ambiguous: raw felts kept, no class and no decode", async () => {
		const rows = (await decodeStrk()).filter(
			(row) => row.blockNumber === 8987785,
		);
		expect(rows).toHaveLength(20);
		for (const row of rows) {
			expect(row).toMatchObject({
				classHash: null,
				eventName: null,
				eventPath: null,
				decoded: null,
				decodeStatus: "ambiguous_class",
				decodeError: `class of ${STRK} was replaced in block 8987785: ${strkUpgrade.oldClassHash} before the replace, ${strkUpgrade.newClassHash} after`,
			});
		}
		const event = strkEvents.find(
			(item) => item.transactionIndex === 7 && item.eventIndex === 1,
		);
		expect(
			rows.find((row) => row.transactionIndex === 7 && row.eventIndex === 1),
		).toMatchObject({ keys: event?.keys, data: event?.data });
		// The upgrade tx emits one event in each layout, so no single class decodes the block.
		expect(
			rows.map((row) => row.keys.length).filter((length) => length === 1),
		).toHaveLength(8);
	});

	test("block 8987786 decodes with the new class", async () => {
		const rows = (await decodeStrk()).filter(
			(row) => row.blockNumber === 8987786,
		);
		expect(rows).toHaveLength(4);
		for (const row of rows) {
			expect(row).toMatchObject({
				classHash: strkUpgrade.newClassHash,
				eventName: "openzeppelin_token::erc20::erc20::ERC20Component::Transfer",
				eventPath: ["ERC20Event", "Transfer"],
				decodeStatus: "ok",
				decodeError: null,
			});
		}
		expect(rows.at(-1)?.decoded).toBe(
			'{"from":"0x569e3406933186c97be76d8076c3ec1b60f7ab68fa97fd43f30497e4fa55f4f","to":"0x1176a1bd84444c89232ec27754698e5d2e7e1a7f1539f12027f28b23ec9f3d8","value":"0x172c6cd3fca7620"}',
		);
	});

	test("each class is fetched and parsed once per call", async () => {
		const cache = fixtureCache();
		await decodeStrk(strkEvents, cache);
		expect(Object.fromEntries(cache.lookups)).toEqual({
			[strkUpgrade.oldClassHash]: 1,
			[strkUpgrade.newClassHash]: 1,
		});
	});
});

describe("Cairo 0 classes", () => {
	test("a proxy's own event decodes with the proxy abi (ETH governor_nominated, block 2678, tx 0x4c20b6b8...7210)", async () => {
		const rows = await decodeEvents({
			headers: [ethHeader],
			events: ethEvents,
			registry: ethRegistry,
			cache: fixtureCache(),
		});
		expect(rows).toEqual([
			{
				blockNumber: 2678,
				blockHash:
					"0x5e2d5d6637e0a2f90eb348914983de9a55692a458bb6576b8f0959ce8c7d47c",
				blockTimestamp: 1655162829,
				date: "2022-06-13",
				transactionHash:
					"0x4c20b6b88dfc77562937fde6c1c7ca13104f3b0695e03219aea09b77b47210",
				transactionIndex: 39,
				eventIndex: 0,
				contractAddress:
					"0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7",
				classHash:
					"0xd0e183745e9dae3e4e78a8ffedcce0903fc4900beace4e0abf192d4c202da3",
				eventName: "governor_nominated",
				eventPath: [],
				keys: [
					"0x3774b0545aabb37c45c1eddc6a7dae57de498aae6d5e3589e362d4b4323a533",
				],
				data: [
					"0x72a2ca0a2df0eb633441e9c696a1759c0374e3aa04becf5a79c03826231911f",
					"0x714ae72367a39c17df987cf00f7cbb69c8cdcfa611e69e3511b5d16a23e2ec5",
				],
				decoded:
					'{"new_governor_nominee":"0x72a2ca0a2df0eb633441e9c696a1759c0374e3aa04becf5a79c03826231911f","nominated_by":"0x714ae72367a39c17df987cf00f7cbb69c8cdcfa611e69e3511b5d16a23e2ec5"}',
				decodeStatus: "ok",
				decodeError: null,
			},
		]);
	});

	test("DAI rows are ok and ETH Transfer rows are unresolved_proxy (block 60000, tx 0x659efd2d...39c5)", async () => {
		const rows = await decodeEvents({
			headers: [cairo0Header],
			events: cairo0Events,
			registry: cairo0Registry,
			cache: fixtureCache(),
		});
		const DAI =
			"0xda114221cb83fa859dbdb4c44beeaa0bb37c7537ad5ae66fe5e0efd20e6eb3";
		const ETH =
			"0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
		const ACCOUNT =
			"0x6647e4014f073df9869e288f8a958a094564275f2ab48d2e7c8554990891fd2";
		const MYSWAP =
			"0x10884171baf1914edc28d7afb619b40a4051cfae78a094a55d230f19e944a28";
		const block = {
			blockNumber: 60000,
			blockHash:
				"0x5c800c0b2c6a46f8d158f1ffa800124b237e07da542756a7796ddefbf9053c8",
			blockTimestamp: 1684660070,
			date: "2023-05-21",
			transactionHash:
				"0x659efd2d551cf68d6b03d6fb8d4f2c8832868b24d09de490ded200d153739c5",
			transactionIndex: 21,
		};
		const dai = {
			...block,
			contractAddress: DAI,
			classHash:
				"0x1cb96b938da26c060d5fd807eef8b580c49490926393a5eeb408a89f84b9b46",
			eventPath: [],
			data: [ACCOUNT, MYSWAP, "0x76484e20ed8b58a1", "0x0"],
			decodeStatus: "ok" as const,
			decodeError: null,
		};
		const eth = {
			...block,
			contractAddress: ETH,
			classHash:
				"0xd0e183745e9dae3e4e78a8ffedcce0903fc4900beace4e0abf192d4c202da3",
			eventName: null,
			eventPath: null,
			keys: [TRANSFER],
			decoded: null,
			decodeStatus: "unresolved_proxy" as const,
			decodeError: `selector ${TRANSFER} matches no event in the abi`,
		};
		expect(rows).toEqual([
			{
				...dai,
				eventIndex: 0,
				eventName: "Approval",
				keys: [
					"0x134692b230b9e1ffa39098904722134159652b09c5bc41d88d6698779d228ff",
				],
				decoded: `{"owner":"${ACCOUNT}","spender":"${MYSWAP}","value":"0x76484e20ed8b58a1"}`,
			},
			{
				...dai,
				eventIndex: 1,
				eventName: "Transfer",
				keys: [TRANSFER],
				decoded: `{"sender":"${ACCOUNT}","recipient":"${MYSWAP}","value":"0x76484e20ed8b58a1"}`,
			},
			{
				...eth,
				eventIndex: 2,
				data: [MYSWAP, ACCOUNT, "0x10a12afbc3ef7c", "0x0"],
			},
			{
				...eth,
				eventIndex: 3,
				data: [
					ACCOUNT,
					"0x1176a1bd84444c89232ec27754698e5d2e7e1a7f1539f12027f28b23ec9f3d8",
					"0x15fa091f5446e",
					"0x0",
				],
			},
		]);
	});

	test("an unknown selector on a Cairo 0 class that is not a proxy is unknown_event (synthetic: block 60000 DAI Transfer with key 0x1)", async () => {
		const [transfer] = cairo0Events
			.filter((event) => event.fromAddress.startsWith("0xda11"))
			.slice(1);
		if (transfer === undefined) throw new Error("no DAI Transfer");
		const [row] = await decodeEvents({
			headers: [cairo0Header],
			events: [{ ...transfer, keys: ["0x1"] }],
			registry: cairo0Registry,
			cache: fixtureCache(),
		});
		expect(row).toMatchObject({
			decodeStatus: "unknown_event",
			decodeError: "selector 0x1 matches no event in the abi",
		});
	});
});

describe("rows that cannot be decoded", () => {
	const last = strkEvents.at(-1);
	if (last === undefined) throw new Error("empty fixture");

	test("an unknown selector is unknown_event (synthetic: block 8987786 Transfer with key 0x1)", async () => {
		const event = { ...last, keys: ["0x1", ...last.keys.slice(1)] };
		const [row] = (await decodeStrk([event])) as [unknown];
		expect(row).toMatchObject({
			classHash: strkUpgrade.newClassHash,
			eventName: null,
			decoded: null,
			keys: event.keys,
			data: event.data,
			decodeStatus: "unknown_event",
			decodeError: expect.stringContaining("selector 0x1 matches no event"),
		});
	});

	test("felts that do not fit are decode_error (synthetic: block 8987786 Transfer without its last felt)", async () => {
		const event = { ...last, data: last.data.slice(0, -1) };
		const [row] = (await decodeStrk([event])) as [unknown];
		expect(row).toMatchObject({
			classHash: strkUpgrade.newClassHash,
			decoded: null,
			data: event.data,
			decodeStatus: "decode_error",
			decodeError: expect.stringContaining("data run short"),
		});
	});

	test("a malformed ABI is decode_error", async () => {
		const [row] = (await decodeEvents({
			headers: strkHeaders,
			events: [last],
			registry: strkRegistry(),
			cache: { get: async () => ({ sierra_program: [], abi: "[" }) },
		})) as [unknown];
		expect(row).toMatchObject({
			classHash: strkUpgrade.newClassHash,
			decodeStatus: "decode_error",
		});
	});
});

describe("input that would make a row wrong", () => {
	const [first] = strkEvents;
	if (first === undefined) throw new Error("empty fixture");

	test("an event whose block_hash differs from its header", async () => {
		await expect(decodeStrk([{ ...first, blockHash: "0x1" }])).rejects.toThrow(
			StorageError,
		);
	});

	test("an event without a header", async () => {
		await expect(
			decodeStrk([{ ...first, blockNumber: 8987787 }]),
		).rejects.toThrow("no header for block 8987787");
	});

	test("two events at the same position", async () => {
		await expect(decodeStrk([first, { ...first }])).rejects.toThrow(
			"two events at block 8987784, transaction 0, event 13",
		);
	});

	test("two headers for one block", async () => {
		const [header] = strkHeaders;
		if (header === undefined) throw new Error("empty fixture");
		await expect(
			decodeEvents({
				headers: [header, { ...header, blockHash: "0x1" }],
				events: [first],
				registry: strkRegistry(),
				cache: fixtureCache(),
			}),
		).rejects.toThrow(StorageError);
	});

	test("a contract the registry has not seen", async () => {
		await expect(
			decodeStrk([{ ...first, fromAddress: "0x1234" }]),
		).rejects.toThrow(UnknownClassError);
	});

	test("a contract with no class at its block", async () => {
		await expect(
			decodeEvents({
				headers: strkHeaders,
				events: [first],
				registry: { classHashForEvent: () => undefined },
				cache: fixtureCache(),
			}),
		).rejects.toThrow(`${STRK} has no class at block 8987784`);
	});

	test("an error of the class cache", async () => {
		await expect(
			decodeEvents({
				headers: strkHeaders,
				events: [first],
				registry: strkRegistry(),
				cache: {
					get: async () => {
						throw new Error("rpc down");
					},
				},
			}),
		).rejects.toThrow("rpc down");
	});
});

describe("encodeDecoded", () => {
	test("bigints are hex strings, negative ones signed, and the shape is kept", () => {
		expect(
			encodeDecoded({
				felt: 2n ** 251n + 17n,
				amount: 2n ** 200n,
				signed: -5n,
				zero: 0n,
				flag: true,
				name: "STRK",
				unit: null,
				list: [1n, 255n],
				nested: {
					variant: "Some",
					value: { inner: { variant: "B", value: -(2n ** 127n) } },
				},
			}),
		).toBe(
			'{"felt":"0x800000000000000000000000000000000000000000000000000000000000011","amount":"0x100000000000000000000000000000000000000000000000000","signed":"-0x5","zero":"0x0","flag":true,"name":"STRK","unit":null,"list":["0x1","0xff"],"nested":{"variant":"Some","value":{"inner":{"variant":"B","value":"-0x80000000000000000000000000000000"}}}}',
		);
	});
});
