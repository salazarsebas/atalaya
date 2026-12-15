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
 * `starknet_getClassHashAt` returned for ETH at that block and that class, a Cairo 0 proxy.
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

/** State updates of mainnet blocks 8987784 to 8987786 and the STRK upgrade, from the registry tests. */
const registryFixture = await json<{
	strkUpgrade: {
		address: string;
		oldClassHash: string;
		newClassHash: string;
		classHashAt: Record<string, string>;
	};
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
 * The decoder fixtures keep only the ABI of a class, which is all `parseClassAbi` reads from a
 * Sierra class; the empty `sierra_program` only marks it as Sierra.
 */
const sierra = ({ abi, contractClassVersion }: AbiFixture) => ({
	sierra_program: [],
	contract_class_version: contractClassVersion,
	abi,
});

const classes = new Map<string, unknown>([
	[oldStrk.classHash, sierra(oldStrk)],
	[newStrk.classHash, sierra(newStrk)],
	[eth.classHash, eth.class],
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

/** Resolves ETH to the class `starknet_getClassHashAt` returned at block 2678. */
export const ethRegistry = {
	classHashForEvent: () => eth.classHash,
};
