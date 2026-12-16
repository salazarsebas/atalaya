import { describe, expect, test } from "bun:test";
import { PROXY_SLOTS, type ProxyLayout, proxyLayout } from "./proxy";
import {
	AmbiguousClassError,
	AmbiguousImplementationError,
	type ClassRegistry,
	createClassRegistry,
	findCommonAncestor,
	RegistryError,
	ReorgError,
	UnknownClassError,
} from "./registry";
import { parseStateUpdate, type StateUpdate } from "./state-update";

/**
 * Mainnet state updates of blocks 0 and 8987784 to 8987786. In block 8987785 the STRK token
 * replaced its class in tx 0x473696c3...2044 (index 7 of 19): txs 0 to 6 emitted Transfer events
 * from the old class and txs 8 to 18 from the new one.
 */
const fixture = (await Bun.file(
	new URL("./fixtures/mainnet-state-updates.json", import.meta.url),
).json()) as {
	strkUpgrade: {
		address: string;
		upgradeBlock: number;
		oldClassHash: string;
		newClassHash: string;
		classHashAt: Record<string, string>;
	};
	parentHashes: Record<string, string>;
	stateUpdates: Record<string, unknown>;
};
const strk = fixture.strkUpgrade;
const mainnet = (block: number) =>
	parseStateUpdate(fixture.stateUpdates[String(block)]);
const parentHash = (block: number) =>
	fixture.parentHashes[String(block)] as string;

/** The parent hash of the synthetic block `block`: the hash `update` gives block `block - 1`. */
const parent = (block: number) => `0x${(999 + block).toString(16)}`;

/** Synthetic updates whose roots chain from `block` to `block + 1`, with hash `1000 + block`. */
function update(
	block: number,
	diff: {
		deployed?: [bigint, bigint][];
		replaced?: [bigint, bigint][];
		/** `[address, key, value]` writes to proxy implementation slots. */
		slots?: [bigint, bigint, bigint][];
	} = {},
): StateUpdate {
	const binding = ([address, classHash]: [bigint, bigint]) => ({
		address,
		classHash,
	});
	return {
		blockHash: BigInt(1000 + block),
		oldRoot: BigInt(block),
		newRoot: BigInt(block + 1),
		deployedContracts: (diff.deployed ?? []).map(binding),
		replacedClasses: (diff.replaced ?? []).map(binding),
		proxySlotWrites: (diff.slots ?? []).map(([address, key, value]) => ({
			address,
			key,
			value,
		})),
	};
}

describe("STRK replace_class upgrade (block 8987785, tx 0x473696c3...2044)", () => {
	/** Seeded with the class getClassHashAt returned at block 8987783. */
	function replay() {
		const registry = createClassRegistry({ fromBlock: 8987784 });
		registry.seed(strk.address, strk.classHashAt["8987783"] as string);
		for (const block of [8987784, 8987785, 8987786]) {
			registry.apply(block, mainnet(block), parentHash(block));
		}
		return registry;
	}

	test("classHashAt matches getClassHashAt at every recorded block", () => {
		const registry = replay();
		for (const block of [8987784, 8987785, 8987786]) {
			expect(registry.classHashAt(strk.address, block)).toBe(
				strk.classHashAt[String(block)] as string,
			);
		}
	});

	test("events in the upgrade block are ambiguous", () => {
		const registry = replay();
		expect(registry.classHashForEvent(strk.address, 8987784)).toBe(
			strk.oldClassHash,
		);
		expect(() =>
			registry.classHashForEvent(strk.address, strk.upgradeBlock),
		).toThrow(AmbiguousClassError);
		try {
			registry.classHashForEvent(strk.address, strk.upgradeBlock);
		} catch (error) {
			expect(error).toMatchObject({
				address: strk.address.replace("0x0", "0x"),
				blockNumber: 8987785,
				before: strk.oldClassHash,
				after: strk.newClassHash,
			});
		}
		expect(registry.classHashForEvent(strk.address, 8987786)).toBe(
			strk.newClassHash,
		);
	});

	test("head follows the last applied block", () => {
		const head = replay().head;
		const last = fixture.stateUpdates["8987786"] as {
			block_hash: string;
			new_root: string;
		};
		expect(head).toEqual({
			blockNumber: 8987786,
			blockHash: last.block_hash,
			newRoot: last.new_root,
		});
	});

	test("rejects state updates whose roots do not chain", () => {
		const registry = createClassRegistry({ fromBlock: 8987784 });
		registry.seed(strk.address, strk.oldClassHash);
		registry.apply(8987784, mainnet(8987784), parentHash(8987784));
		expect(() =>
			registry.apply(
				8987785,
				{ ...mainnet(8987785), oldRoot: 1n },
				parentHash(8987785),
			),
		).toThrow(
			new ReorgError(
				8987785,
				"block 8987785 has old_root 0x1, but block 8987784 has new_root 0x67c32c3a05f6d1e7d39b28e1bfecc333c871b970e469f79df0a56c7514fc79b",
			),
		);
	});

	test("rejects a block whose roots chain but whose parent hash is not the head, and changes nothing", () => {
		const registry = createClassRegistry({ fromBlock: 8987784 });
		registry.seed(strk.address, strk.oldClassHash);
		registry.apply(8987784, mainnet(8987784), parentHash(8987784));
		expect(() => registry.apply(8987785, mainnet(8987785), "0x1234")).toThrow(
			new ReorgError(
				8987785,
				`block 8987785 has parent_hash 0x1234, but block 8987784 has hash ${parentHash(8987785)}`,
			),
		);
		expect(registry.head?.blockNumber).toBe(8987784);
		registry.apply(8987785, mainnet(8987785), parentHash(8987785));
		expect(registry.head?.blockNumber).toBe(8987785);
	});
});

describe("genesis", () => {
	test("deployments in block 0 resolve from block 0", () => {
		const registry = createClassRegistry();
		const genesis = mainnet(0);
		registry.apply(0, genesis, parentHash(0));
		expect(genesis.deployedContracts).toHaveLength(5);
		for (const { address, classHash } of genesis.deployedContracts) {
			expect(registry.classHashForEvent(`0x${address.toString(16)}`, 0)).toBe(
				`0x${classHash.toString(16)}`,
			);
		}
		expect(registry.classHashAt("0x1234", 0)).toBeUndefined();
	});

	test("nothing can be seeded before block 0", () => {
		expect(() => createClassRegistry().seed("0x1", "0xa")).toThrow(
			RegistryError,
		);
	});
});

describe("lookups", () => {
	test("each class applies from the end of its block", () => {
		const registry = createClassRegistry();
		registry.apply(0, update(0, { deployed: [[1n, 0xan]] }), parent(0));
		registry.apply(1, update(1), parent(1));
		registry.apply(2, update(2, { replaced: [[1n, 0xbn]] }), parent(2));
		registry.apply(3, update(3), parent(3));
		registry.apply(4, update(4, { replaced: [[1n, 0xcn]] }), parent(4));
		registry.apply(5, update(5), parent(5));
		expect(
			[0, 1, 2, 3, 4, 5].map((b) => registry.classHashAt("0x1", b)),
		).toEqual(["0xa", "0xa", "0xb", "0xb", "0xc", "0xc"]);
		expect(registry.classHashForEvent("0x1", 1)).toBe("0xa");
		expect(registry.classHashForEvent("0x1", 3)).toBe("0xb");
		expect(() => registry.classHashForEvent("0x1", 2)).toThrow(
			AmbiguousClassError,
		);
		expect(() => registry.classHashForEvent("0x1", 4)).toThrow(
			AmbiguousClassError,
		);
	});

	test("a contract deployed later is not deployed before its block", () => {
		const registry = createClassRegistry();
		registry.apply(0, update(0), parent(0));
		registry.apply(1, update(1, { deployed: [[1n, 0xan]] }), parent(1));
		expect(registry.classHashAt("0x1", 0)).toBeUndefined();
		expect(registry.classHashForEvent("0x1", 0)).toBeUndefined();
		expect(registry.classHashForEvent("0x1", 1)).toBe("0xa");
	});

	test("a replace with the same class is not ambiguous", () => {
		const registry = createClassRegistry();
		registry.apply(0, update(0, { deployed: [[1n, 0xan]] }), parent(0));
		registry.apply(1, update(1, { replaced: [[1n, 0xan]] }), parent(1));
		expect(registry.classHashForEvent("0x1", 1)).toBe("0xa");
	});

	test("a deploy and a replace in the same block are ambiguous", () => {
		const registry = createClassRegistry();
		registry.apply(
			0,
			update(0, { deployed: [[1n, 0xan]], replaced: [[1n, 0xbn]] }),
			parent(0),
		);
		expect(registry.classHashAt("0x1", 0)).toBe("0xb");
		expect(() => registry.classHashForEvent("0x1", 0)).toThrow(
			AmbiguousClassError,
		);
	});

	test("addresses and class hashes are normalized", () => {
		const registry = createClassRegistry({ fromBlock: 7 });
		registry.seed("0x000abc", "0x00ff");
		registry.apply(7, update(7), parent(7));
		expect(registry.classHashAt("0xabc", 7)).toBe("0xff");
		expect(registry.classHashAt("2748", 7)).toBe("0xff");
	});

	test("blocks outside the applied range are unknown", () => {
		const registry = createClassRegistry({ fromBlock: 10 });
		registry.seed("0x1", "0xa");
		expect(() => registry.classHashAt("0x1", 10)).toThrow(UnknownClassError);
		registry.apply(10, update(10), parent(10));
		expect(registry.classHashAt("0x1", 10)).toBe("0xa");
		expect(() => registry.classHashAt("0x1", 9)).toThrow(UnknownClassError);
		expect(() => registry.classHashAt("0x1", 11)).toThrow(UnknownClassError);
	});

	test("an address neither seeded nor deployed is unknown after a mid-chain start", () => {
		const registry = createClassRegistry({ fromBlock: 10 });
		registry.apply(10, update(10), parent(10));
		expect(() => registry.classHashAt("0x1", 10)).toThrow(UnknownClassError);
		expect(() => registry.classHashForEvent("0x1", 10)).toThrow(
			UnknownClassError,
		);
	});
});

describe("apply", () => {
	test("requires contiguous blocks from fromBlock", () => {
		const registry = createClassRegistry({ fromBlock: 5 });
		expect(() => registry.apply(6, update(6), parent(6))).toThrow(
			"expected block 5, got block 6",
		);
		registry.apply(5, update(5), parent(5));
		expect(() => registry.apply(7, update(7), parent(7))).toThrow(
			"expected block 6, got block 7",
		);
		expect(() => registry.apply(5, update(5), parent(5))).toThrow(
			"expected block 6, got block 5",
		);
	});

	test("rejects a deploy to an existing address, including a seeded one", () => {
		const registry = createClassRegistry({ fromBlock: 1 });
		registry.seed("0x1", "0xa");
		expect(() =>
			registry.apply(1, update(1, { deployed: [[1n, 0xbn]] }), parent(1)),
		).toThrow("block 1 deploys 0x1, which already exists");
		registry.apply(1, update(1, { deployed: [[2n, 0xbn]] }), parent(1));
		expect(() =>
			registry.apply(2, update(2, { deployed: [[2n, 0xcn]] }), parent(2)),
		).toThrow(RegistryError);
		expect(() =>
			registry.apply(
				2,
				update(2, {
					deployed: [
						[3n, 0xcn],
						[3n, 0xdn],
					],
				}),
				parent(2),
			),
		).toThrow("block 2 deploys 0x3, which already exists");
	});

	test("replaces the class of a seeded contract", () => {
		const registry = createClassRegistry({ fromBlock: 1 });
		registry.seed("0x1", "0xa");
		registry.apply(1, update(1, { replaced: [[1n, 0xbn]] }), parent(1));
		expect(registry.classHashAt("0x1", 1)).toBe("0xb");
	});

	test("rejects a replace of an unknown contract or twice in one block", () => {
		const registry = createClassRegistry();
		expect(() =>
			registry.apply(0, update(0, { replaced: [[1n, 0xan]] }), parent(0)),
		).toThrow(UnknownClassError);
		registry.apply(0, update(0, { deployed: [[1n, 0xan]] }), parent(0));
		expect(() =>
			registry.apply(
				1,
				update(1, {
					replaced: [
						[1n, 0xbn],
						[1n, 0xcn],
					],
				}),
				parent(1),
			),
		).toThrow("block 1 replaces the class of 0x1 twice");
	});

	test("changes nothing when it throws", () => {
		const registry = createClassRegistry();
		registry.apply(0, update(0, { deployed: [[1n, 0xan]] }), parent(0));
		expect(() =>
			registry.apply(
				1,
				update(1, { deployed: [[2n, 0xbn]], replaced: [[3n, 0xcn]] }),
				parent(1),
			),
		).toThrow(UnknownClassError);
		expect(registry.head?.blockNumber).toBe(0);
		registry.apply(1, update(1), parent(1));
		expect(registry.classHashAt("0x2", 1)).toBeUndefined();
	});

	test("seed is only allowed while no block is applied", () => {
		const registry = createClassRegistry({ fromBlock: 1 });
		registry.seed("0x1", "0xa");
		expect(() => registry.seed("0x01", "0xb")).toThrow("already seeded");
		registry.apply(1, update(1), parent(1));
		expect(() => registry.seed("0x2", "0xb")).toThrow(
			"seed is only allowed while no block is applied",
		);
	});

	test("rejects an invalid fromBlock", () => {
		expect(() => createClassRegistry({ fromBlock: -1 })).toThrow(RegistryError);
		expect(() => createClassRegistry({ fromBlock: 1.5 })).toThrow(
			RegistryError,
		);
	});
});

/** Proxy classes and state updates recorded on mainnet, see the source note in the fixture. */
const proxies = (await Bun.file(
	new URL("./fixtures/mainnet-proxies.json", import.meta.url),
).json()) as {
	families: Record<string, { address: string; class: unknown }>;
	ethUpgrade: {
		address: string;
		blockNumber: number;
		before: { classHash: string; implAddress: string };
		after: { implAddress: string };
		implementationContract: {
			address: string;
			classHashAt: Record<string, string>;
		};
		parentHash: string;
		stateUpdate: unknown;
	};
	block60000: {
		parentHash: string;
		seeds: {
			classHashAt: Record<string, string>;
			storageAt: Record<string, Record<string, string>>;
		};
		deployedArgent: { address: string; classHash: string; storage: string };
		stateUpdate: unknown;
	};
};

function layoutOf(family: string): ProxyLayout {
	const layout = proxyLayout(proxies.families[family]?.class);
	if (layout === undefined) throw new Error(`no layout for ${family}`);
	return layout;
}

const IMPL_ADDRESS = PROXY_SLOTS.get("impl_address") as bigint;
const CLASS_HASH = PROXY_SLOTS.get("class_hash") as bigint;
const byHash: ProxyLayout = {
	storageVar: "class_hash",
	slot: CLASS_HASH,
	target: "class_hash",
};
const byAddress: ProxyLayout = {
	storageVar: "impl_address",
	slot: IMPL_ADDRESS,
	target: "contract_address",
};

describe("ETH implementation upgrade (block 2823, tx 0x46e6ec66...7a1)", () => {
	const eth = proxies.ethUpgrade;
	const impl = eth.implementationContract;
	function replay() {
		const registry = createClassRegistry({ fromBlock: 2823 });
		registry.seed(eth.address, eth.before.classHash, {
			[`0x${IMPL_ADDRESS.toString(16)}`]: eth.before.implAddress,
		});
		registry.seed(impl.address, impl.classHashAt["2822"] as string);
		registry.apply(2823, parseStateUpdate(eth.stateUpdate), eth.parentHash);
		return registry;
	}

	test("the state diff moves impl_address to the new implementation contract, whose class is the implementation at the end of the block", () => {
		const layout = layoutOf("starkgateLegacy");
		expect(layout).toEqual(byAddress);
		expect(replay().implementationAt(eth.address, 2823, layout)).toBe(
			impl.classHashAt["2823"],
		);
		expect(BigInt(eth.after.implAddress)).toBe(BigInt(impl.address));
	});

	test("events of the upgrade block are ambiguous", () => {
		const registry = replay();
		expect(() =>
			registry.implementationForEvent(eth.address, 2823, byAddress),
		).toThrow(
			new AmbiguousImplementationError(
				"0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7",
				2823,
				eth.before.implAddress,
				impl.address,
			),
		);
	});
});

describe("block 60000 (tx 0x659efd2d...39c5)", () => {
	const block = proxies.block60000;
	const ETH =
		"0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
	function replay() {
		const registry = createClassRegistry({ fromBlock: 60000 });
		for (const [address, classHash] of Object.entries(
			block.seeds.classHashAt,
		)) {
			registry.seed(address, classHash, block.seeds.storageAt[address]);
		}
		registry.apply(
			60000,
			parseStateUpdate(block.stateUpdate),
			block.parentHash,
		);
		return registry;
	}

	test("ETH resolves to the class of the contract in impl_address", () => {
		expect(
			replay().implementationForEvent(ETH, 60000, layoutOf("starkgateLegacy")),
		).toBe("0x2760f25d5a4fb2bdde5f561fd0b44a3dee78c28903577d37d669939d97036a0");
	});

	test("an Argent account deployed in the block has its implementation at the end of it, and its events there are ambiguous", () => {
		const registry = replay();
		const argent = block.deployedArgent;
		const layout = layoutOf("argent");
		expect(registry.classHashAt(argent.address, 60000)).toBe(argent.classHash);
		expect(registry.implementationAt(argent.address, 60000, layout)).toBe(
			argent.storage,
		);
		expect(() =>
			registry.implementationForEvent(argent.address, 60000, layout),
		).toThrow(AmbiguousImplementationError);
	});
});

describe("proxy implementations", () => {
	test("each value applies from the end of its block, and a change is ambiguous in its block, the deploy block included", () => {
		const registry = createClassRegistry();
		registry.apply(
			0,
			update(0, { deployed: [[1n, 0xfn]], slots: [[1n, CLASS_HASH, 0xan]] }),
			parent(0),
		);
		registry.apply(1, update(1), parent(1));
		registry.apply(
			2,
			update(2, { slots: [[1n, CLASS_HASH, 0xbn]] }),
			parent(2),
		);
		registry.apply(3, update(3), parent(3));
		expect(
			[0, 1, 2, 3].map((b) => registry.implementationAt("0x1", b, byHash)),
		).toEqual(["0xa", "0xa", "0xb", "0xb"]);
		expect(registry.implementationForEvent("0x1", 1, byHash)).toBe("0xa");
		expect(registry.implementationForEvent("0x1", 3, byHash)).toBe("0xb");
		expect(() => registry.implementationForEvent("0x1", 0, byHash)).toThrow(
			"implementation of 0x1 changed in block 0: 0x0 before the change, 0xa after",
		);
		expect(() => registry.implementationForEvent("0x1", 2, byHash)).toThrow(
			new AmbiguousImplementationError("0x1", 2, "0xa", "0xb"),
		);
	});

	test("a rewrite of the same value is not ambiguous", () => {
		const registry = createClassRegistry();
		registry.apply(
			0,
			update(0, { deployed: [[1n, 0xfn]], slots: [[1n, CLASS_HASH, 0xan]] }),
			parent(0),
		);
		registry.apply(
			1,
			update(1, { slots: [[1n, CLASS_HASH, 0xan]] }),
			parent(1),
		);
		expect(registry.implementationForEvent("0x1", 1, byHash)).toBe("0xa");
	});

	test("a zero slot, another family's slot or a contract not deployed yet has no implementation", () => {
		const registry = createClassRegistry();
		registry.apply(
			0,
			update(0, {
				deployed: [
					[1n, 0xfn],
					[2n, 0xfn],
				],
				slots: [[2n, IMPL_ADDRESS, 0xan]],
			}),
			parent(0),
		);
		registry.apply(1, update(1, { deployed: [[3n, 0xfn]] }), parent(1));
		expect(registry.implementationForEvent("0x1", 1, byHash)).toBeUndefined();
		expect(registry.implementationForEvent("0x2", 1, byHash)).toBeUndefined();
		expect(registry.implementationAt("0x3", 0, byHash)).toBeUndefined();
	});

	test("a proxy that stores an address resolves through the class of that contract, ambiguous when it is replaced", () => {
		const registry = createClassRegistry();
		registry.apply(
			0,
			update(0, {
				deployed: [
					[1n, 0xfn],
					[2n, 0xcn],
				],
				slots: [[1n, IMPL_ADDRESS, 2n]],
			}),
			parent(0),
		);
		registry.apply(1, update(1), parent(1));
		registry.apply(2, update(2, { replaced: [[2n, 0xdn]] }), parent(2));
		expect(registry.implementationForEvent("0x1", 1, byAddress)).toBe("0xc");
		expect(registry.implementationAt("0x1", 2, byAddress)).toBe("0xd");
		const error = (() => {
			try {
				registry.implementationForEvent("0x1", 2, byAddress);
			} catch (thrown) {
				return thrown;
			}
		})();
		expect(error).toBeInstanceOf(AmbiguousClassError);
		expect(error).not.toBeInstanceOf(AmbiguousImplementationError);
	});

	test("keys and values are normalized, in state diffs and in seeds", () => {
		const padded = `0x00${CLASS_HASH.toString(16).toUpperCase()}`;
		const parsed = parseStateUpdate({
			block_hash: "0x1",
			old_root: "0x0",
			new_root: "0x6",
			state_diff: {
				storage_diffs: [
					{
						address: "0x0001",
						storage_entries: [{ key: padded, value: "0x000B" }],
					},
				],
				deployed_contracts: [],
				replaced_classes: [],
			},
		});
		const registry = createClassRegistry({ fromBlock: 5 });
		registry.seed("0x01", "0xf", { [padded]: "0x000A" });
		registry.apply(5, parsed, "0x0");
		registry.apply(6, update(6), "0x1");
		expect(registry.implementationAt("0x1", 6, byHash)).toBe("0xb");
		expect(() => registry.implementationForEvent("0x1", 5, byHash)).toThrow(
			new AmbiguousImplementationError("0x1", 5, "0xa", "0xb"),
		);
	});

	test("a seeded contract whose slot was not seeded is unknown until the block after its first write", () => {
		const registry = createClassRegistry({ fromBlock: 10 });
		registry.seed("0x1", "0xf");
		registry.apply(10, update(10), parent(10));
		registry.apply(
			11,
			update(11, { slots: [[1n, CLASS_HASH, 0xan]] }),
			parent(11),
		);
		registry.apply(12, update(12), parent(12));
		expect(() => registry.implementationAt("0x1", 10, byHash)).toThrow(
			UnknownClassError,
		);
		expect(() => registry.implementationForEvent("0x1", 11, byHash)).toThrow(
			UnknownClassError,
		);
		expect(registry.implementationAt("0x1", 11, byHash)).toBe("0xa");
		expect(registry.implementationForEvent("0x1", 12, byHash)).toBe("0xa");
	});

	test("seed accepts only distinct proxy slots", () => {
		const registry = createClassRegistry({ fromBlock: 10 });
		expect(() => registry.seed("0x1", "0xf", { "0x1": "0xa" })).toThrow(
			"0x1 is not a proxy implementation slot",
		);
		const key = CLASS_HASH.toString(16);
		expect(() =>
			registry.seed("0x1", "0xf", {
				[`0x${key}`]: "0xa",
				[`0x0${key}`]: "0xa",
			}),
		).toThrow(RegistryError);
		registry.seed("0x1", "0xf");
		registry.apply(10, update(10), parent(10));
		expect(() => registry.implementationAt("0x1", 10, byHash)).toThrow(
			UnknownClassError,
		);
	});

	test("apply rejects two writes to one slot and changes nothing when it throws", () => {
		const registry = createClassRegistry();
		registry.apply(0, update(0, { deployed: [[1n, 0xfn]] }), parent(0));
		expect(() =>
			registry.apply(
				1,
				update(1, {
					slots: [
						[1n, CLASS_HASH, 0xan],
						[1n, CLASS_HASH, 0xbn],
					],
				}),
				parent(1),
			),
		).toThrow("block 1 writes slot");
		registry.apply(1, update(1), parent(1));
		expect(registry.implementationAt("0x1", 1, byHash)).toBeUndefined();
	});
});

describe("reorgs", () => {
	/** A block of another chain at the height `block`: the same roots as `update`, hash `2000 + block`. */
	function fork(block: number, diff: Parameters<typeof update>[1] = {}) {
		return { ...update(block, diff), blockHash: BigInt(2000 + block) };
	}
	const forkParent = (block: number) => `0x${(1999 + block).toString(16)}`;

	type Step = [number, StateUpdate, string];

	/**
	 * Chain A from block 10 over two seeded contracts: 0x1 (class 0xf, `class_hash` slot 0xa) and
	 * 0x2 (class 0xe, no slot seeded). It deploys, replaces classes and writes proxy slots.
	 */
	const chainA: Step[] = [
		[10, update(10, { deployed: [[3n, 0xcn]] }), parent(10)],
		[
			11,
			update(11, { replaced: [[1n, 0xbn]], slots: [[1n, CLASS_HASH, 0xaan]] }),
			parent(11),
		],
		[
			12,
			update(12, {
				deployed: [[4n, 0xdn]],
				replaced: [[2n, 0xeen]],
				slots: [
					[4n, IMPL_ADDRESS, 3n],
					[2n, CLASS_HASH, 0xe1n],
				],
			}),
			parent(12),
		],
		[
			13,
			update(13, {
				replaced: [[3n, 0xccn]],
				slots: [[1n, CLASS_HASH, 0xabn]],
			}),
			parent(13),
		],
	];

	function seeded() {
		const registry = createClassRegistry({ fromBlock: 10 });
		registry.seed("0x1", "0xf", { [`0x${CLASS_HASH.toString(16)}`]: "0xa" });
		registry.seed("0x2", "0xe");
		return registry;
	}

	function replay(steps: Step[], registry = seeded()) {
		for (const [block, stateUpdate, parentHash] of steps) {
			registry.apply(block, stateUpdate, parentHash);
		}
		return registry;
	}

	const outcome = (lookup: () => unknown) => {
		try {
			return { value: lookup() };
		} catch (error) {
			return { error: `${(error as Error).name}: ${(error as Error).message}` };
		}
	};

	const constructed = ["0x1", "0x2", "0x3", "0x4", "0x5", "0x6"];

	/** Every lookup of the registry over `addresses` and the blocks `from` to `from + 5`. */
	function lookups(registry: ClassRegistry, addresses = constructed, from = 9) {
		const result: Record<string, unknown> = {
			head: registry.head,
			finalized: registry.finalized,
		};
		for (let block = from; block <= from + 5; block++) {
			result[`block ${block}`] = registry.block(block);
			for (const key of addresses) {
				result[`${key} at ${block}`] = [
					outcome(() => registry.classHashAt(key, block)),
					outcome(() => registry.classHashForEvent(key, block)),
					outcome(() => registry.implementationAt(key, block, byHash)),
					outcome(() => registry.implementationForEvent(key, block, byHash)),
					outcome(() => registry.implementationAt(key, block, byAddress)),
					outcome(() => registry.implementationForEvent(key, block, byAddress)),
				];
			}
		}
		return result;
	}

	test("the constructed chain exercises deploys, replaces and slot writes", () => {
		const registry = replay(chainA);
		expect(registry.classHashForEvent("0x1", 13)).toBe("0xb");
		expect(registry.implementationAt("0x1", 13, byHash)).toBe("0xab");
		expect(registry.implementationAt("0x2", 13, byHash)).toBe("0xe1");
		expect(registry.implementationAt("0x4", 13, byAddress)).toBe("0xcc");
	});

	test("a reorg of one block: rewind and apply behave as on a fresh registry", () => {
		const replacement: Step = [
			13,
			fork(13, { replaced: [[3n, 0xddn]], slots: [[1n, CLASS_HASH, 0xbcn]] }),
			parent(13),
		];
		const registry = replay(chainA);
		registry.rewind(12);
		expect(registry.head).toEqual(registry.block(12));
		expect(lookups(registry)).toEqual(lookups(replay(chainA.slice(0, 3))));
		replay([replacement], registry);
		expect(lookups(registry)).toEqual(
			lookups(replay([...chainA.slice(0, 3), replacement])),
		);
		expect(registry.implementationAt("0x1", 13, byHash)).toBe("0xbc");
		expect(registry.classHashAt("0x3", 13)).toBe("0xdd");
	});

	test("a reorg of several blocks: rewind and apply behave as on a fresh registry", () => {
		const replacement: Step[] = [
			[
				11,
				fork(11, {
					deployed: [[5n, 0x55n]],
					slots: [[1n, CLASS_HASH, 0xban]],
				}),
				parent(11),
			],
			[12, fork(12, { replaced: [[1n, 0xbbn]] }), forkParent(12)],
			[13, fork(13), forkParent(13)],
		];
		const registry = replay(chainA);
		registry.rewind(10);
		expect(registry.head).toEqual({
			blockNumber: 10,
			blockHash: "0x3f2",
			newRoot: "0xb",
		});
		expect(lookups(registry)).toEqual(lookups(replay(chainA.slice(0, 1))));
		replay(replacement, registry);
		const fresh = replay([chainA[0] as Step, ...replacement]);
		expect(lookups(registry)).toEqual(lookups(fresh));
		expect(() => registry.classHashAt("0x4", 13)).toThrow(UnknownClassError);
		expect(() => registry.implementationAt("0x2", 13, byHash)).toThrow(
			UnknownClassError,
		);
		expect(registry.implementationAt("0x1", 13, byHash)).toBe("0xba");
		expect(() => registry.classHashForEvent("0x1", 12)).toThrow(
			new AmbiguousClassError("0x1", 12, "0xf", "0xbb"),
		);
	});

	test("a rewind to fromBlock - 1 keeps the seeds and allows seeding again", () => {
		const registry = replay(chainA);
		registry.rewind(9);
		expect(registry.head).toBeUndefined();
		const fresh = seeded();
		expect(lookups(registry)).toEqual(lookups(fresh));
		registry.seed("0x6", "0x66");
		fresh.seed("0x6", "0x66");
		replay(chainA, registry);
		replay(chainA, fresh);
		expect(lookups(registry)).toEqual(lookups(fresh));
		expect(registry.implementationAt("0x1", 10, byHash)).toBe("0xa");
	});

	test("rewinding to the head changes nothing", () => {
		const registry = replay(chainA);
		registry.rewind(13);
		expect(lookups(registry)).toEqual(lookups(replay(chainA)));
	});

	test("rewind refuses a block above the head, below fromBlock - 1 or not an integer, with nothing changed", () => {
		const registry = replay(chainA);
		for (const block of [14, 8, 11.5]) {
			expect(() => registry.rewind(block)).toThrow(
				`cannot rewind to block ${block}: only blocks 9..13 can be rewound to`,
			);
		}
		expect(lookups(registry)).toEqual(lookups(replay(chainA)));
	});

	test("finalize forgets the blocks before it and bounds rewind", () => {
		const registry = replay(chainA);
		registry.finalize(11);
		expect(registry.finalized).toBe(11);
		expect(registry.block(10)).toBeUndefined();
		expect(registry.block(11)).toEqual({
			blockNumber: 11,
			blockHash: "0x3f3",
			newRoot: "0xc",
		});
		expect(() => registry.rewind(10)).toThrow(
			"cannot rewind to block 10: only blocks 11..13 can be rewound to",
		);
		expect(registry.head?.blockNumber).toBe(13);
		registry.rewind(11);
		expect(registry.head?.blockNumber).toBe(11);
		expect(registry.implementationAt("0x1", 11, byHash)).toBe("0xaa");
		expect(() => registry.classHashAt("0x4", 11)).toThrow(UnknownClassError);
		expect(registry.classHashAt("0x3", 10)).toBe("0xc");
	});

	test("finalize refuses a block that is not applied or below the last finalize", () => {
		const registry = seeded();
		expect(() => registry.finalize(10)).toThrow(
			"cannot finalize block 10: it is not applied",
		);
		replay(chainA, registry);
		for (const block of [9, 14, 12.5]) {
			expect(() => registry.finalize(block)).toThrow(
				`cannot finalize block ${block}: it is not applied`,
			);
		}
		registry.finalize(12);
		registry.finalize(12);
		expect(() => registry.finalize(11)).toThrow(
			"cannot finalize block 11: block 12 is already finalized",
		);
		expect(registry.finalized).toBe(12);
	});

	describe("findCommonAncestor", () => {
		const hashes = (chain: Record<number, string>) => async (block: number) =>
			chain[block];
		const chainAHashes = { 10: "0x3f2", 11: "0x3f3", 12: "0x3f4", 13: "0x3f5" };

		test("returns the head when nothing was reorganized", async () => {
			expect(
				await findCommonAncestor(replay(chainA), hashes(chainAHashes)),
			).toBe(13);
		});

		test("finds the ancestor of a reorg of one and of several blocks", async () => {
			const registry = replay(chainA);
			expect(
				await findCommonAncestor(
					registry,
					hashes({ ...chainAHashes, 13: "0x7d5", 14: "0x7d6" }),
				),
			).toBe(12);
			expect(
				await findCommonAncestor(
					registry,
					hashes({ ...chainAHashes, 11: "0x7d3", 12: "0x7d4", 13: "0x7d5" }),
				),
			).toBe(10);
		});

		test("a chain shorter than the head has no block at the missing heights", async () => {
			expect(
				await findCommonAncestor(
					replay(chainA),
					hashes({ 10: "0x3f2", 11: "0x03f3" }),
				),
			).toBe(11);
		});

		test("refuses a reorg below the last finalize or the first applied block", async () => {
			const registry = replay(chainA);
			await expect(findCommonAncestor(registry, hashes({}))).rejects.toThrow(
				new ReorgError(10, "no applied block from 10 to 13 is on the chain"),
			);
			registry.finalize(12);
			await expect(
				findCommonAncestor(
					registry,
					hashes({ ...chainAHashes, 12: "0x7d4", 13: "0x7d5" }),
				),
			).rejects.toThrow("no applied block from 12 to 13 is on the chain");
			await expect(
				findCommonAncestor(seeded(), hashes(chainAHashes)),
			).rejects.toThrow("no block is applied");
		});
	});

	describe("STRK blocks 8987784 to 8987786, with constructed orphaned blocks", () => {
		const real: Step[] = [8987784, 8987785, 8987786].map((block) => [
			block,
			mainnet(block),
			parentHash(block),
		]);
		const realHashes = Object.fromEntries(
			[8987784, 8987785, 8987786].map((block) => [
				block,
				fixture.stateUpdates[String(block)] as { block_hash: string },
			]),
		);
		const hashOf = async (block: number) => realHashes[block]?.block_hash;

		/** An orphaned block at `block` with an empty state diff, chained to the previous step. */
		function orphan(block: number, previous: Step): Step {
			return [
				block,
				{
					...update(block),
					blockHash: BigInt(0xdead00 + block),
					oldRoot: previous[1].newRoot,
					newRoot: BigInt(0xbeef00 + block),
				},
				`0x${previous[1].blockHash.toString(16)}`,
			];
		}

		const strkLookups = (registry: ClassRegistry) =>
			lookups(registry, [strk.address, "0x1"], 8987782);

		function strkRegistry(steps: Step[]) {
			const registry = createClassRegistry({ fromBlock: 8987784 });
			registry.seed(strk.address, strk.classHashAt["8987783"] as string);
			return replay(steps, registry);
		}

		test("a reorg of one block", async () => {
			const steps = real.slice(0, 2);
			const registry = strkRegistry([
				...steps,
				orphan(8987786, steps[1] as Step),
			]);
			const [block, stateUpdate, parent] = real[2] as Step;
			expect(() => registry.apply(block + 1, stateUpdate, parent)).toThrow(
				ReorgError,
			);
			const ancestor = await findCommonAncestor(registry, hashOf);
			expect(ancestor).toBe(8987785);
			registry.rewind(ancestor);
			registry.apply(block, stateUpdate, parent);
			expect(strkLookups(registry)).toEqual(strkLookups(strkRegistry(real)));
			expect(registry.head?.blockHash).toBe(realHashes[8987786]?.block_hash);
		});

		test("a reorg of several blocks that removes the class replacement, then brings it back", async () => {
			const first = real[0] as Step;
			const orphan85 = orphan(8987785, first);
			const registry = strkRegistry([
				first,
				orphan85,
				orphan(8987786, orphan85),
			]);
			expect(registry.classHashForEvent(strk.address, 8987785)).toBe(
				strk.oldClassHash,
			);
			const ancestor = await findCommonAncestor(registry, hashOf);
			expect(ancestor).toBe(8987784);
			registry.rewind(ancestor);
			replay(real.slice(1), registry);
			expect(() => registry.classHashForEvent(strk.address, 8987785)).toThrow(
				AmbiguousClassError,
			);
			expect(registry.classHashAt(strk.address, 8987786)).toBe(
				strk.newClassHash,
			);
			expect(strkLookups(registry)).toEqual(strkLookups(strkRegistry(real)));
		});
	});
});
