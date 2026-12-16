import { createClassRegistry, parseStateUpdate } from "@atalaya/registry";
import {
	type BlockHeader,
	type EmittedEvent,
	parseBlockHeader,
	parseEmittedEvents,
} from "../events";

const json = async <T>(path: string) =>
	(await Bun.file(new URL(path, import.meta.url)).json()) as T;

interface AbiFixture {
	classHash: string;
	contractClassVersion: string;
	abi: string;
}

/**
 * Every STRK event of mainnet blocks 8987784 to 8987786 (one `starknet_getEvents` page) and the
 * headers of those blocks. STRK (0x04718f5a...938d) replaced its class in block 8987785, in tx
 * 0x473696c3...2044: txs 0 to 6 emit the old one-key Transfer layout, txs 8 onward the new one.
 */
export const strk = await json<{
	address: string;
	fromBlock: number;
	toBlock: number;
	events: unknown;
	blocks: Record<string, unknown>;
}>("./mainnet-strk-events.json");

/**
 * One ETH (0x049d3657...4dc7) event of mainnet block 2678, tx 0x4c20b6b8...7210, the class hash
 * `starknet_getClassHashAt` returned for ETH at that block and that class, a Cairo 0 proxy. The
 * event is `governor_nominated`, which the proxy declares itself.
 */
export const eth = await json<{
	address: string;
	blockNumber: number;
	transactionHash: string;
	classHash: string;
	events: unknown;
	block: unknown;
	class: unknown;
}>("./mainnet-eth-cairo0.json");

/**
 * The DAI (0xda114221...6eb3) and ETH (0x049d3657...4dc7) events of mainnet block 60000, tx
 * 0x659efd2d...39c5, the header of that block and the class hash `starknet_getClassHashAt`
 * returned for each contract at that block: DAI is a Cairo 0 ERC20 that is not a proxy, ETH the
 * same proxy class as at block 2678.
 */
export const cairo0Block = await json<{
	blockNumber: number;
	transactionHash: string;
	classHashes: Record<string, string>;
	events: unknown;
	block: unknown;
}>("./mainnet-cairo0-60000.json");

interface Cairo0AbiFixture {
	classHash: string;
	abi: unknown[];
}

/**
 * DAI class 0x1cb96b93...9b46 and the StarkGate ERC20 class 0x2760f25d...36a0, the class of the
 * ETH implementation contract, recorded at block 60000.
 */
const { dai, starkgateErc20 } = await json<{
	dai: Cairo0AbiFixture;
	starkgateErc20: Cairo0AbiFixture;
}>("../../../decoder/src/fixtures/cairo0-classes.json");

/**
 * The classes `starknet_getClassHashAt` returned at block 59999 for DAI, ETH and the ETH
 * implementation contract 0x48624e08...42d, ETH's `impl_address` from `starknet_getStorageAt` at
 * 59999, and the state update of block 60000, from the registry tests.
 */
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

/** State updates of mainnet blocks 8987784 to 8987786 and the STRK upgrade, from the registry tests. */
const registryFixture = await json<{
	strkUpgrade: {
		address: string;
		oldClassHash: string;
		newClassHash: string;
		classHashAt: Record<string, string>;
	};
	parentHashes: Record<string, string>;
	stateUpdates: Record<string, unknown>;
}>("../../../registry/src/fixtures/mainnet-state-updates.json");

export const strkUpgrade = registryFixture.strkUpgrade;

/** STRK class 0x4ad3c1dc...e4b, the one before the upgrade, recorded at block 900017. */
const oldStrk = await json<AbiFixture>(
	"../../../decoder/src/fixtures/strk-token-900017.json",
);
/** STRK class 0x2e77ee61...98fc, the one after the upgrade, recorded at block 19559000. */
const newStrk = await json<AbiFixture>(
	"../../../decoder/src/fixtures/strk-token.json",
);

/**
 * The decoder fixtures keep only the ABI of a class, which is all `parseClassAbi` reads; the
 * empty `sierra_program` only marks a class as Sierra and the empty `program` as Cairo 0.
 */
const sierra = ({ abi, contractClassVersion }: AbiFixture) => ({
	sierra_program: [],
	contract_class_version: contractClassVersion,
	abi,
});

const cairo0 = ({ abi }: Cairo0AbiFixture) => ({
	program: "",
	entry_points_by_type: {},
	abi,
});

const classes = new Map<string, unknown>([
	[oldStrk.classHash, sierra(oldStrk)],
	[newStrk.classHash, sierra(newStrk)],
	[eth.classHash, eth.class],
	[dai.classHash, cairo0(dai)],
	[starkgateErc20.classHash, cairo0(starkgateErc20)],
]);

/** A class cache over the recorded classes that counts lookups per class hash. */
export function fixtureCache() {
	const lookups = new Map<string, number>();
	return {
		lookups,
		async get(classHash: string) {
			lookups.set(classHash, (lookups.get(classHash) ?? 0) + 1);
			const contractClass = classes.get(classHash);
			if (contractClass === undefined) {
				throw new Error(`no recorded class ${classHash}`);
			}
			return contractClass;
		},
	};
}

/** A registry that has applied the state updates of 8987784 to 8987786, seeded with STRK. */
export function strkRegistry() {
	const registry = createClassRegistry({ fromBlock: strk.fromBlock });
	registry.seed(
		strkUpgrade.address,
		strkUpgrade.classHashAt["8987783"] as string,
	);
	for (let block = strk.fromBlock; block <= strk.toBlock; block++) {
		registry.apply(
			block,
			parseStateUpdate(registryFixture.stateUpdates[String(block)]),
			registryFixture.parentHashes[String(block)] as string,
		);
	}
	return registry;
}

export const strkEvents: EmittedEvent[] = parseEmittedEvents(strk.events);
export const strkHeaders: BlockHeader[] = Object.values(strk.blocks).map(
	parseBlockHeader,
);
export const ethEvents: EmittedEvent[] = parseEmittedEvents(eth.events);
export const ethHeader: BlockHeader = parseBlockHeader(eth.block);

/**
 * Resolves ETH to the class `starknet_getClassHashAt` returned at block 2678. Its implementation
 * is not recorded, so looking it up fails the test.
 */
export const ethRegistry = {
	classHashForEvent: () => eth.classHash,
	implementationForEvent: (): string | undefined => {
		throw new Error("the ETH implementation at block 2678 is not recorded");
	},
};

export const cairo0Events: EmittedEvent[] = parseEmittedEvents(
	cairo0Block.events,
);
export const cairo0Header: BlockHeader = parseBlockHeader(cairo0Block.block);

/**
 * A registry seeded at block 59999 with DAI, ETH and its implementation contract, that has
 * applied the state update of block 60000.
 */
export function cairo0Registry() {
	const registry = createClassRegistry({ fromBlock: 60000 });
	for (const [address, classHash] of Object.entries(
		block60000.seeds.classHashAt,
	)) {
		registry.seed(address, classHash, block60000.seeds.storageAt[address]);
	}
	registry.apply(
		60000,
		parseStateUpdate(block60000.stateUpdate),
		block60000.parentHash,
	);
	return registry;
}
