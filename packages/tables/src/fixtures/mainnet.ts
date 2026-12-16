import { createClassRegistry, parseStateUpdate } from "@atalaya/registry";
import {
	type BlockHeader,
	decodeEvents,
	type EmittedEvent,
	type EventRow,
	parseBlockHeader,
	parseEmittedEvents,
} from "@atalaya/storage";
import {
	cairo0Events,
	cairo0Header,
	fixtureCache,
	strkEvents,
	strkHeaders,
	strkRegistry,
} from "../../../storage/src/fixtures/mainnet";

const json = async <T>(path: string) =>
	(await Bun.file(new URL(path, import.meta.url)).json()) as T;

interface SierraFixture {
	address: string;
	blockNumber: number;
	transactionHash: string;
	classHash: string;
	contractClassVersion: string;
	abi: string;
	events: unknown;
	block: unknown;
}

/**
 * Recorded mainnet data, see `source` in the file:
 *
 * - `identityCairo0`: Starknet ID identity (0x05dbdedc...a9af), a Cairo 0 OpenZeppelin proxy at
 *   block 60000 whose implementation class 0x3788106a...1b55 is a Cairo 0 ERC721, and its events
 *   in tx 0x35ae1fd4...19f3: an `Approval` and a `Transfer`.
 * - `identitySierra`: the same contract after its upgrade to a Sierra ERC721, class
 *   0x66e6c4b3...e08f, and its `Transfer` in block 1000055, tx 0x64abc8ab...4ab8.
 * - `lords`: LORDS (0x0124aeb4...3b49), a Sierra class with Cairo 1.0 events, class
 *   0x9f9205f5...546, and its `Transfer` in block 1000011, tx 0x1915a19c...1641.
 * - `decimals`: `decimals()` of STRK, ETH, DAI and LORDS at the blocks of their events.
 */
export const tokens = await json<{
	identityCairo0: {
		address: string;
		blockNumber: number;
		transactionHash: string;
		classHash: string;
		implementationSlot: string;
		implementationClassHash: string;
		proxyClass: unknown;
		implementationAbi: unknown[];
		events: unknown;
	};
	identitySierra: SierraFixture;
	lords: SierraFixture;
	decimals: { address: string; blockNumber: number; decimals: number }[];
}>("./mainnet-tokens.json");

/** The seeds at block 59999 and the state update of block 60000, from the registry tests. */
const block60000 = (
	await json<{
		block60000: {
			seeds: {
				classHashAt: Record<string, string>;
				storageAt: Record<string, Record<string, string>>;
			};
			parentHash: string;
			stateUpdate: unknown;
		};
	}>("../../../registry/src/fixtures/mainnet-proxies.json")
).block60000;

const { identityCairo0, identitySierra, lords } = tokens;

const classes = new Map<string, unknown>([
	[identityCairo0.classHash, identityCairo0.proxyClass],
	[
		identityCairo0.implementationClassHash,
		{
			program: "",
			entry_points_by_type: {},
			abi: identityCairo0.implementationAbi,
		},
	],
	...[identitySierra, lords].map(
		({ classHash, contractClassVersion, abi }) =>
			[
				classHash,
				{
					sierra_program: [],
					contract_class_version: contractClassVersion,
					abi,
				},
			] as const,
	),
]);

/** The class cache of the storage fixtures, plus the classes recorded here. */
function cache() {
	const storage = fixtureCache();
	return {
		async get(classHash: string) {
			return classes.get(classHash) ?? storage.get(classHash);
		},
	};
}

export const identityCairo0Events: EmittedEvent[] = parseEmittedEvents(
	identityCairo0.events,
);

/**
 * Rows of the DAI, ETH and Starknet ID events of block 60000, decoded with a registry seeded at
 * block 59999 with every one of those contracts that has applied the state update of block
 * 60000, which writes no implementation slot of ETH or Starknet ID. The recorded Starknet ID
 * implementation can be replaced with `identityImplementation`.
 */
export async function block60000Rows(
	identityImplementation = identityCairo0.implementationClassHash,
): Promise<EventRow[]> {
	const registry = createClassRegistry({ fromBlock: 60000 });
	for (const [address, classHash] of Object.entries(
		block60000.seeds.classHashAt,
	)) {
		registry.seed(address, classHash, block60000.seeds.storageAt[address]);
	}
	registry.seed(identityCairo0.address, identityCairo0.classHash, {
		[identityCairo0.implementationSlot]: identityImplementation,
	});
	registry.apply(
		60000,
		parseStateUpdate(block60000.stateUpdate),
		block60000.parentHash,
	);
	return decodeEvents({
		headers: [cairo0Header],
		events: [...cairo0Events, ...identityCairo0Events],
		registry,
		cache: cache(),
	});
}

/** Rows of every STRK event of blocks 8987784 to 8987786. */
export function strkRows(): Promise<EventRow[]> {
	return decodeEvents({
		headers: strkHeaders,
		events: strkEvents,
		registry: strkRegistry(),
		cache: cache(),
	});
}

/**
 * Rows of the events of a recorded Sierra contract. `starknet_getClassHashAt` returned the same
 * class at the block and the one before, so the contract did not replace its class in the block.
 */
function sierraRows(fixture: SierraFixture): Promise<EventRow[]> {
	const header: BlockHeader = parseBlockHeader(fixture.block);
	return decodeEvents({
		headers: [header],
		events: parseEmittedEvents(fixture.events),
		registry: {
			classHashForEvent: () => fixture.classHash,
			implementationForEvent: () => {
				throw new Error(`${fixture.address} is not a proxy`);
			},
		},
		cache: cache(),
	});
}

export const identitySierraRows = () => sierraRows(identitySierra);
export const lordsRows = () => sierraRows(lords);

/**
 * Recorded mainnet staking data, see `source` and `methods` in the file: transactions of the
 * staking contract and its pools, each labelled with the actions it was picked for, the
 * `NewDelegationPool` of every pool they touch, the six staking and pool classes, and
 * `decimals()` of STRK and the BTC tokens.
 */
export const staking = await json<{
	stakingContract: string;
	classAt: { address: string; blockNumber: number; classHash: string }[];
	classes: Record<string, { contract_class_version: string; abi: string }>;
	blocks: unknown[];
	decimals: { address: string; blockNumber: number; decimals: number }[];
	transactions: {
		labels: string[];
		blockNumber: number;
		transactionHash: string;
		events: unknown[];
	}[];
}>("./mainnet-staking.json");

/** Rows of every recorded staking transaction, in block and event order. */
export function stakingRows(): Promise<EventRow[]> {
	const classAt = new Map(
		staking.classAt.map((entry) => [
			`${BigInt(entry.address)}@${entry.blockNumber}`,
			entry.classHash,
		]),
	);
	return decodeEvents({
		headers: staking.blocks.map(parseBlockHeader),
		events: staking.transactions.flatMap((transaction) =>
			parseEmittedEvents({ events: transaction.events }),
		),
		registry: {
			classHashForEvent: (address, blockNumber) =>
				classAt.get(`${BigInt(address)}@${blockNumber}`),
			implementationForEvent: (address) => {
				throw new Error(`${address} is not a proxy`);
			},
		},
		cache: {
			async get(classHash: string) {
				const recorded = staking.classes[classHash];
				if (recorded === undefined) throw new Error(`no class ${classHash}`);
				return {
					sierra_program: [],
					contract_class_version: recorded.contract_class_version,
					abi: recorded.abi,
				};
			},
		},
	});
}

/**
 * Recorded mainnet Ekubo data, see `source` and `methods` in the file: one swap transaction for
 * every class of the Ekubo Core that emitted `Swapped`, and transactions picked for a case, each
 * labelled, with its Core events and the ERC20 `Transfer`s to or from the Core.
 */
export const dex = await json<{
	core: string;
	classAt: { address: string; blockNumber: number; classHash: string }[];
	classes: Record<string, { contract_class_version: string; abi: string }>;
	blocks: unknown[];
	decimals: { address: string; blockNumber: number; decimals: number }[];
	transactions: {
		labels: string[];
		blockNumber: number;
		transactionHash: string;
		events: unknown[];
		transfers: {
			from_address: string;
			keys: string[];
			data: string[];
		}[];
	}[];
	migrationStateUpdate: {
		seed: { address: string; blockNumber: number; classHash: string };
		parentHash: string;
		stateUpdate: unknown;
	};
}>("./mainnet-dex.json");

const dexCache = {
	async get(classHash: string) {
		const recorded = dex.classes[classHash];
		if (recorded === undefined) throw new Error(`no class ${classHash}`);
		return {
			sierra_program: [],
			contract_class_version: recorded.contract_class_version,
			abi: recorded.abi,
		};
	},
};

/**
 * Rows of every recorded Core event, in block and event order, decoded with the class `classAt`
 * pins for each block. This stub stands in for the registry, which gives no class to the events of
 * a block in which the Core replaced its class; see `dexMigrationRows`.
 */
export function dexRows(): Promise<EventRow[]> {
	const classAt = new Map(
		dex.classAt.map((entry) => [
			`${BigInt(entry.address)}@${entry.blockNumber}`,
			entry.classHash,
		]),
	);
	return decodeEvents({
		headers: dex.blocks.map(parseBlockHeader),
		events: dex.transactions.flatMap((transaction) =>
			parseEmittedEvents({ events: transaction.events }),
		),
		registry: {
			classHashForEvent: (address, blockNumber) =>
				classAt.get(`${BigInt(address)}@${blockNumber}`),
			implementationForEvent: (address) => {
				throw new Error(`${address} is not a proxy`);
			},
		},
		cache: dexCache,
	});
}

/**
 * Rows of the recorded migration transaction of block 935991, decoded through the class registry:
 * seeded with the Core's class at block 935990 and applied the constructed state update of block
 * 935991, which holds the Core's recorded `replaced_classes` entry.
 */
export function dexMigrationRows(): Promise<EventRow[]> {
	const { seed, parentHash, stateUpdate } = dex.migrationStateUpdate;
	const registry = createClassRegistry({ fromBlock: seed.blockNumber + 1 });
	registry.seed(seed.address, seed.classHash);
	registry.apply(
		seed.blockNumber + 1,
		parseStateUpdate(stateUpdate),
		parentHash,
	);
	const migration = dex.transactions.find((item) =>
		item.labels.includes("migration"),
	);
	if (migration === undefined) throw new Error("no migration transaction");
	return decodeEvents({
		headers: dex.blocks.map(parseBlockHeader),
		events: parseEmittedEvents({ events: migration.events }),
		registry,
		cache: dexCache,
	});
}

/**
 * Recorded mainnet data of the Uniswap V2 style pairs, see `source` and `methods` in the file:
 * swap transactions of JediSwap V1, 10KSwap, Nostra and StarkDefi pairs, each labelled, with the
 * events of their pairs, the ERC20 `Transfer`s to or from them, and the factory events of the
 * transactions that created them.
 */
export const dexPairs = await json<{
	factories: Record<string, string>;
	classAt: { address: string; blockNumber: number; classHash: string }[];
	implementationAt: {
		address: string;
		blockNumber: number;
		implementation: string;
	}[];
	classes: Record<string, Record<string, unknown>>;
	blocks: unknown[];
	decimals: { address: string; blockNumber: number; decimals: number }[];
	creations: {
		blockNumber: number;
		transactionHash: string;
		events: unknown[];
	}[];
	transactions: {
		labels: string[];
		blockNumber: number;
		transactionHash: string;
		events: unknown[];
		transfers: { from_address: string; keys: string[]; data: string[] }[];
	}[];
	jediRegistry: {
		seed: {
			address: string;
			blockNumber: number;
			classHash: string;
			implementationSlot: string;
			implementation: string;
		};
		parentHash: string;
		stateUpdate: unknown;
	};
}>("./mainnet-dex-pairs.json");

/** Sierra classes as the RPC serves them, with an empty program; Cairo 0 classes as recorded. */
const dexPairsCache = {
	async get(classHash: string) {
		const recorded = dexPairs.classes[`0x${BigInt(classHash).toString(16)}`];
		if (recorded === undefined) throw new Error(`no class ${classHash}`);
		return "contract_class_version" in recorded
			? { sierra_program: [], ...recorded }
			: recorded;
	},
};

const atBlock = <T>(
	entries: ({ address: string; blockNumber: number } & T)[],
) =>
	new Map(
		entries.map((entry) => [
			`${BigInt(entry.address)}@${entry.blockNumber}`,
			entry,
		]),
	);

/**
 * Rows of every recorded creation and pair event, creations first, decoded with the class
 * `classAt` pins for each contract and block and, for the Cairo 0 proxies of JediSwap, the
 * implementation `implementationAt` pins. Like the registry, this stub returns the proxy class
 * for the event and the implementation for `implementationForEvent`, so `decodeEvents` finds the
 * proxy's layout in its program and decodes with the implementation.
 */
export function dexPairRows(): Promise<EventRow[]> {
	const classAt = atBlock(dexPairs.classAt);
	const implementationAt = atBlock(dexPairs.implementationAt);
	return decodeEvents({
		headers: dexPairs.blocks.map(parseBlockHeader),
		events: [...dexPairs.creations, ...dexPairs.transactions].flatMap(
			(transaction) => parseEmittedEvents({ events: transaction.events }),
		),
		registry: {
			classHashForEvent: (address, blockNumber) =>
				classAt.get(`${BigInt(address)}@${blockNumber}`)?.classHash,
			implementationForEvent: (address, blockNumber) =>
				implementationAt.get(`${BigInt(address)}@${blockNumber}`)
					?.implementation,
		},
		cache: dexPairsCache,
	});
}

/**
 * Rows of the recorded JediSwap transaction labelled `single`, decoded through the class
 * registry: seeded at block 19574571 with the pair's proxy class and implementation slot, and
 * applied the constructed state update of block 19574572, so the implementation comes from the
 * slot as in the pipeline.
 */
export function dexPairRegistryRows(): Promise<EventRow[]> {
	const { seed, parentHash, stateUpdate } = dexPairs.jediRegistry;
	const registry = createClassRegistry({ fromBlock: seed.blockNumber + 1 });
	registry.seed(seed.address, seed.classHash, {
		[seed.implementationSlot]: seed.implementation,
	});
	registry.apply(
		seed.blockNumber + 1,
		parseStateUpdate(stateUpdate),
		parentHash,
	);
	const single = dexPairs.transactions.find(
		(item) =>
			item.labels.includes("jediswap_v1") && item.labels.includes("single"),
	);
	if (single === undefined) throw new Error("no single JediSwap transaction");
	return decodeEvents({
		headers: dexPairs.blocks.map(parseBlockHeader),
		events: parseEmittedEvents({ events: single.events }),
		registry,
		cache: dexPairsCache,
	});
}
