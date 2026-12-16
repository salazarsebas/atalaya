import { describe, expect, test } from "bun:test";
import { PROXY_SLOTS, type ProxyLayout, proxyLayout } from "./proxy";
import {
	AmbiguousClassError,
	AmbiguousImplementationError,
	createClassRegistry,
	RegistryError,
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
	stateUpdates: Record<string, unknown>;
};
const strk = fixture.strkUpgrade;
const mainnet = (block: number) =>
	parseStateUpdate(fixture.stateUpdates[String(block)]);

/** Synthetic updates whose roots chain from `block` to `block + 1`. */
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
			registry.apply(block, mainnet(block));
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
		registry.apply(8987784, mainnet(8987784));
		expect(() =>
			registry.apply(8987785, { ...mainnet(8987785), oldRoot: 1n }),
		).toThrow("block 8987785 has old_root 0x1");
	});
});

describe("genesis", () => {
	test("deployments in block 0 resolve from block 0", () => {
		const registry = createClassRegistry();
		const genesis = mainnet(0);
		registry.apply(0, genesis);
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
		registry.apply(0, update(0, { deployed: [[1n, 0xan]] }));
		registry.apply(1, update(1));
		registry.apply(2, update(2, { replaced: [[1n, 0xbn]] }));
		registry.apply(3, update(3));
		registry.apply(4, update(4, { replaced: [[1n, 0xcn]] }));
		registry.apply(5, update(5));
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
		registry.apply(0, update(0));
		registry.apply(1, update(1, { deployed: [[1n, 0xan]] }));
		expect(registry.classHashAt("0x1", 0)).toBeUndefined();
		expect(registry.classHashForEvent("0x1", 0)).toBeUndefined();
		expect(registry.classHashForEvent("0x1", 1)).toBe("0xa");
	});

	test("a replace with the same class is not ambiguous", () => {
		const registry = createClassRegistry();
		registry.apply(0, update(0, { deployed: [[1n, 0xan]] }));
		registry.apply(1, update(1, { replaced: [[1n, 0xan]] }));
		expect(registry.classHashForEvent("0x1", 1)).toBe("0xa");
	});

	test("a deploy and a replace in the same block are ambiguous", () => {
		const registry = createClassRegistry();
		registry.apply(
			0,
			update(0, { deployed: [[1n, 0xan]], replaced: [[1n, 0xbn]] }),
		);
		expect(registry.classHashAt("0x1", 0)).toBe("0xb");
		expect(() => registry.classHashForEvent("0x1", 0)).toThrow(
			AmbiguousClassError,
		);
	});

	test("addresses and class hashes are normalized", () => {
		const registry = createClassRegistry({ fromBlock: 7 });
		registry.seed("0x000abc", "0x00ff");
		registry.apply(7, update(7));
		expect(registry.classHashAt("0xabc", 7)).toBe("0xff");
		expect(registry.classHashAt("2748", 7)).toBe("0xff");
	});

	test("blocks outside the applied range are unknown", () => {
		const registry = createClassRegistry({ fromBlock: 10 });
		registry.seed("0x1", "0xa");
		expect(() => registry.classHashAt("0x1", 10)).toThrow(UnknownClassError);
		registry.apply(10, update(10));
		expect(registry.classHashAt("0x1", 10)).toBe("0xa");
		expect(() => registry.classHashAt("0x1", 9)).toThrow(UnknownClassError);
		expect(() => registry.classHashAt("0x1", 11)).toThrow(UnknownClassError);
	});

	test("an address neither seeded nor deployed is unknown after a mid-chain start", () => {
		const registry = createClassRegistry({ fromBlock: 10 });
		registry.apply(10, update(10));
		expect(() => registry.classHashAt("0x1", 10)).toThrow(UnknownClassError);
		expect(() => registry.classHashForEvent("0x1", 10)).toThrow(
			UnknownClassError,
		);
	});
});

describe("apply", () => {
	test("requires contiguous blocks from fromBlock", () => {
		const registry = createClassRegistry({ fromBlock: 5 });
		expect(() => registry.apply(6, update(6))).toThrow(
			"expected block 5, got block 6",
		);
		registry.apply(5, update(5));
		expect(() => registry.apply(7, update(7))).toThrow(
			"expected block 6, got block 7",
		);
		expect(() => registry.apply(5, update(5))).toThrow(
			"expected block 6, got block 5",
		);
	});

	test("rejects a deploy to an existing address, including a seeded one", () => {
		const registry = createClassRegistry({ fromBlock: 1 });
		registry.seed("0x1", "0xa");
		expect(() =>
			registry.apply(1, update(1, { deployed: [[1n, 0xbn]] })),
		).toThrow("block 1 deploys 0x1, which already exists");
		registry.apply(1, update(1, { deployed: [[2n, 0xbn]] }));
		expect(() =>
			registry.apply(2, update(2, { deployed: [[2n, 0xcn]] })),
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
			),
		).toThrow("block 2 deploys 0x3, which already exists");
	});

	test("replaces the class of a seeded contract", () => {
		const registry = createClassRegistry({ fromBlock: 1 });
		registry.seed("0x1", "0xa");
		registry.apply(1, update(1, { replaced: [[1n, 0xbn]] }));
		expect(registry.classHashAt("0x1", 1)).toBe("0xb");
	});

	test("rejects a replace of an unknown contract or twice in one block", () => {
		const registry = createClassRegistry();
		expect(() =>
			registry.apply(0, update(0, { replaced: [[1n, 0xan]] })),
		).toThrow(UnknownClassError);
		registry.apply(0, update(0, { deployed: [[1n, 0xan]] }));
		expect(() =>
			registry.apply(
				1,
				update(1, {
					replaced: [
						[1n, 0xbn],
						[1n, 0xcn],
					],
				}),
			),
		).toThrow("block 1 replaces the class of 0x1 twice");
	});

	test("changes nothing when it throws", () => {
		const registry = createClassRegistry();
		registry.apply(0, update(0, { deployed: [[1n, 0xan]] }));
		expect(() =>
			registry.apply(
				1,
				update(1, { deployed: [[2n, 0xbn]], replaced: [[3n, 0xcn]] }),
			),
		).toThrow(UnknownClassError);
		expect(registry.head?.blockNumber).toBe(0);
		registry.apply(1, update(1));
		expect(registry.classHashAt("0x2", 1)).toBeUndefined();
	});

	test("seed is only allowed before the first apply", () => {
		const registry = createClassRegistry({ fromBlock: 1 });
		registry.seed("0x1", "0xa");
		expect(() => registry.seed("0x01", "0xb")).toThrow("already seeded");
		registry.apply(1, update(1));
		expect(() => registry.seed("0x2", "0xb")).toThrow(
			"seed is only allowed before the first apply",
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
		stateUpdate: unknown;
	};
	block60000: {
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
		registry.apply(2823, parseStateUpdate(eth.stateUpdate));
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
		registry.apply(60000, parseStateUpdate(block.stateUpdate));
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
		);
		registry.apply(1, update(1));
		registry.apply(2, update(2, { slots: [[1n, CLASS_HASH, 0xbn]] }));
		registry.apply(3, update(3));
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
		);
		registry.apply(1, update(1, { slots: [[1n, CLASS_HASH, 0xan]] }));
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
		);
		registry.apply(1, update(1, { deployed: [[3n, 0xfn]] }));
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
		);
		registry.apply(1, update(1));
		registry.apply(2, update(2, { replaced: [[2n, 0xdn]] }));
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
		registry.apply(5, parsed);
		registry.apply(6, update(6));
		expect(registry.implementationAt("0x1", 6, byHash)).toBe("0xb");
		expect(() => registry.implementationForEvent("0x1", 5, byHash)).toThrow(
			new AmbiguousImplementationError("0x1", 5, "0xa", "0xb"),
		);
	});

	test("a seeded contract whose slot was not seeded is unknown until the block after its first write", () => {
		const registry = createClassRegistry({ fromBlock: 10 });
		registry.seed("0x1", "0xf");
		registry.apply(10, update(10));
		registry.apply(11, update(11, { slots: [[1n, CLASS_HASH, 0xan]] }));
		registry.apply(12, update(12));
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
		registry.apply(10, update(10));
		expect(() => registry.implementationAt("0x1", 10, byHash)).toThrow(
			UnknownClassError,
		);
	});

	test("apply rejects two writes to one slot and changes nothing when it throws", () => {
		const registry = createClassRegistry();
		registry.apply(0, update(0, { deployed: [[1n, 0xfn]] }));
		expect(() =>
			registry.apply(
				1,
				update(1, {
					slots: [
						[1n, CLASS_HASH, 0xan],
						[1n, CLASS_HASH, 0xbn],
					],
				}),
			),
		).toThrow("block 1 writes slot");
		registry.apply(1, update(1));
		expect(registry.implementationAt("0x1", 1, byHash)).toBeUndefined();
	});
});
