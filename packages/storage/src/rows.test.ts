import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import {
	createClassRegistry,
	PROXY_SLOTS,
	UnknownClassError,
} from "@atalaya/registry";
import { StorageError } from "./events";
import {
	cairo0Block,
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
const ETH = "0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
/** The StarkGate proxy class of ETH, which stores its implementation as an address. */
const ETH_PROXY_CLASS =
	"0xd0e183745e9dae3e4e78a8ffedcce0903fc4900beace4e0abf192d4c202da3";
/** The ETH implementation contract and its class at block 60000. */
const ETH_IMPLEMENTATION =
	"0x48624e084dc68d82076582219c7ed8cb0910c01746cca3cd72a28ecfe07e42d";
const STARKGATE_ERC20 =
	"0x2760f25d5a4fb2bdde5f561fd0b44a3dee78c28903577d37d669939d97036a0";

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
			implementationClassHash: null,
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
				implementationClassHash: null,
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
				implementationClassHash: null,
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

	test("DAI rows are ok and ETH Transfer rows decode with the class of the ETH implementation contract (block 60000, tx 0x659efd2d...39c5)", async () => {
		const registry = cairo0Registry();
		for (const [address, classHash] of Object.entries(
			cairo0Block.classHashes,
		)) {
			expect(registry.classHashAt(address, 60000)).toBe(classHash);
		}
		const rows = await decodeEvents({
			headers: [cairo0Header],
			events: cairo0Events,
			registry,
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
		const SEQUENCER =
			"0x1176a1bd84444c89232ec27754698e5d2e7e1a7f1539f12027f28b23ec9f3d8";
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
			implementationClassHash: null,
			eventPath: [],
			data: [ACCOUNT, MYSWAP, "0x76484e20ed8b58a1", "0x0"],
			decodeStatus: "ok" as const,
			decodeError: null,
		};
		const eth = {
			...block,
			contractAddress: ETH,
			classHash: ETH_PROXY_CLASS,
			implementationClassHash: STARKGATE_ERC20,
			eventName: "Transfer",
			eventPath: [],
			keys: [TRANSFER],
			decodeStatus: "ok" as const,
			decodeError: null,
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
				decoded: `{"from_":"${MYSWAP}","to":"${ACCOUNT}","value":"0x10a12afbc3ef7c"}`,
			},
			{
				...eth,
				eventIndex: 3,
				data: [ACCOUNT, SEQUENCER, "0x15fa091f5446e", "0x0"],
				decoded: `{"from_":"${ACCOUNT}","to":"${SEQUENCER}","value":"0x15fa091f5446e"}`,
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
			registry: cairo0Registry(),
			cache: fixtureCache(),
		});
		expect(row).toMatchObject({
			decodeStatus: "unknown_event",
			decodeError: "selector 0x1 matches no event in the abi",
		});
	});
});

describe("ETH Transfer rows of block 60000 through the proxy (synthetic registries and classes)", () => {
	const IMPL_ADDRESS = `0x${(PROXY_SLOTS.get("impl_address") as bigint).toString(16)}`;
	const transfers = cairo0Events.filter((event) => event.fromAddress === ETH);

	/**
	 * A registry from block 60000 with ETH seeded with `implAddress`, the implementation contract
	 * seeded with `implementationClass`, and block 60000 writing `written` to ETH's slot if given.
	 */
	function registry(
		implAddress: string,
		implementationClass = STARKGATE_ERC20,
		written?: string,
	) {
		const registry = createClassRegistry({ fromBlock: 60000 });
		registry.seed(ETH, ETH_PROXY_CLASS, { [IMPL_ADDRESS]: implAddress });
		registry.seed(ETH_IMPLEMENTATION, implementationClass);
		registry.apply(
			60000,
			{
				blockHash: 1n,
				oldRoot: 0n,
				newRoot: 1n,
				deployedContracts: [],
				replacedClasses: [],
				proxySlotWrites:
					written === undefined
						? []
						: [
								{
									address: BigInt(ETH),
									key: BigInt(IMPL_ADDRESS),
									value: BigInt(written),
								},
							],
			},
			"0x0",
		);
		return registry;
	}

	const decode = (
		options: Pick<Parameters<typeof decodeEvents>[0], "registry"> &
			Partial<Pick<Parameters<typeof decodeEvents>[0], "cache">>,
	) =>
		decodeEvents({
			headers: [cairo0Header],
			events: transfers,
			cache: fixtureCache(),
			...options,
		});

	/** A cache whose ETH proxy class has `program` instead of the recorded one. */
	function withProxyProgram(program: string) {
		const cache = fixtureCache();
		return {
			async get(classHash: string) {
				const contractClass = await cache.get(classHash);
				return classHash === ETH_PROXY_CLASS
					? { ...(contractClass as object), program }
					: contractClass;
			},
		};
	}

	test("the recorded slot value decodes both rows as Transfer", async () => {
		const rows = await decode({ registry: registry(ETH_IMPLEMENTATION) });
		expect(
			rows.map((row) => [row.eventName, row.implementationClassHash]),
		).toEqual([
			["Transfer", STARKGATE_ERC20],
			["Transfer", STARKGATE_ERC20],
		]);
	});

	test("an implementation written in the block is ambiguous_class, with the proxy class kept", async () => {
		const rows = await decode({
			registry: registry("0x1", STARKGATE_ERC20, ETH_IMPLEMENTATION),
		});
		for (const row of rows) {
			expect(row).toMatchObject({
				classHash: ETH_PROXY_CLASS,
				implementationClassHash: null,
				decoded: null,
				decodeStatus: "ambiguous_class",
				decodeError: `implementation of ${ETH} changed in block 60000: 0x1 before the change, ${ETH_IMPLEMENTATION} after`,
			});
		}
	});

	test("a zero slot is unresolved_proxy", async () => {
		const [row] = await decode({ registry: registry("0x0") });
		expect(row).toMatchObject({
			classHash: ETH_PROXY_CLASS,
			implementationClassHash: null,
			decodeStatus: "unresolved_proxy",
			decodeError: `proxy ${ETH} has no implementation in impl_address at block 60000`,
		});
	});

	test("an implementation that is itself a proxy is not followed", async () => {
		const [row] = await decode({
			registry: registry(ETH_IMPLEMENTATION, ETH_PROXY_CLASS),
		});
		expect(row).toMatchObject({
			classHash: ETH_PROXY_CLASS,
			implementationClassHash: ETH_PROXY_CLASS,
			decoded: null,
			decodeStatus: "unresolved_proxy",
			decodeError: `implementation ${ETH_PROXY_CLASS} is itself a proxy, which is not followed`,
		});
	});

	test("a proxy of no known family is unresolved_proxy", async () => {
		const program = gzipSync(
			Buffer.from(JSON.stringify({ identifiers: {} })),
		).toString("base64");
		const [row] = await decode({
			registry: registry(ETH_IMPLEMENTATION),
			cache: withProxyProgram(program),
		});
		expect(row).toMatchObject({
			classHash: ETH_PROXY_CLASS,
			implementationClassHash: null,
			decodeStatus: "unresolved_proxy",
			decodeError: `proxy class ${ETH_PROXY_CLASS} is not of a known proxy family`,
		});
	});

	test("a proxy program that cannot be read is decode_error on every row, not cached as unknown", async () => {
		const rows = await decode({
			registry: registry(ETH_IMPLEMENTATION),
			cache: withProxyProgram("not gzip"),
		});
		expect(rows.map((row) => [row.decodeStatus, row.decodeError])).toEqual([
			["decode_error", "Cairo 0 program is not base64 gzip JSON"],
			["decode_error", "Cairo 0 program is not base64 gzip JSON"],
		]);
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
				registry: {
					classHashForEvent: () => undefined,
					implementationForEvent: () => undefined,
				},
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
