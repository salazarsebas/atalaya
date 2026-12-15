import { describe, expect, test } from "bun:test";
import {
	AmbiguousClassError,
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
	diff: { deployed?: [bigint, bigint][]; replaced?: [bigint, bigint][] } = {},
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
