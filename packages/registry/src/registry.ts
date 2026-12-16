import { toFelt } from "@atalaya/decoder";
import { isProxySlot, type ProxyLayout } from "./proxy";
import type { StateUpdate } from "./state-update";

/** Thrown when applied state updates contradict the chain or each other. */
export class RegistryError extends Error {
	override name = "RegistryError";
}

/**
 * Thrown when a block does not extend the applied chain: its parent hash differs from the hash of
 * the head, or its `old_root` from the head's `new_root`. The chain was reorganized, so the
 * registry has to `rewind` to the common ancestor (see `findCommonAncestor`) before the block of
 * the new chain can be applied.
 */
export class ReorgError extends RegistryError {
	override name = "ReorgError";

	constructor(
		readonly blockNumber: number,
		message: string,
	) {
		super(message);
	}
}

/** Thrown when a lookup falls outside what the registry has seen, so the answer would be a guess. */
export class UnknownClassError extends RegistryError {
	override name = "UnknownClassError";
}

/**
 * Thrown when a contract's class was replaced in the block of an event. State diffs are per
 * block, so events from transactions before the `replace_class` (and from earlier in the same
 * transaction) came from `before`, and later ones from `after`. The `class_hash` of each call in
 * `starknet_traceBlockTransactions` tells them apart.
 */
export class AmbiguousClassError extends RegistryError {
	override name = "AmbiguousClassError";

	constructor(
		readonly address: string,
		readonly blockNumber: number,
		readonly before: string,
		readonly after: string,
	) {
		super(
			`class of ${address} was replaced in block ${blockNumber}: ${before} before the replace, ${after} after`,
		);
	}
}

/**
 * Thrown when the implementation slot of a Cairo 0 proxy changed in the block of an event, so
 * events of that block may come from either implementation. Like a class replacement, it is
 * never resolved by guessing.
 */
export class AmbiguousImplementationError extends AmbiguousClassError {
	override name = "AmbiguousImplementationError";

	constructor(
		address: string,
		blockNumber: number,
		before: string,
		after: string,
	) {
		super(address, blockNumber, before, after);
		this.message = `implementation of ${address} changed in block ${blockNumber}: ${before} before the change, ${after} after`;
	}
}

type ChangeKind = "seeded" | "deployed" | "replaced";

/** A class hash bound to an address, or a value written to a proxy implementation slot. */
interface Change {
	blockNumber: number;
	value: bigint;
	kind: ChangeKind;
}

export interface RegistryHead {
	blockNumber: number;
	blockHash: string;
	newRoot: string;
}

/** An applied block that a reorg can still remove, and what it changed. */
interface BlockRecord {
	head: RegistryHead;
	hash: bigint;
	root: bigint;
	addresses: bigint[];
	slots: [bigint, bigint][];
}

export interface ClassRegistry {
	/** The last applied block, or undefined while no block is applied. */
	readonly head: RegistryHead | undefined;
	/** The block passed to the last `finalize`, or undefined before the first one. */
	readonly finalized: number | undefined;
	/**
	 * Records the class of a contract deployed before `fromBlock`, read with `starknet_getClassHashAt`
	 * at `fromBlock - 1`, and the values of its proxy implementation slots (`PROXY_SLOTS`) read with
	 * `starknet_getStorageAt` at `fromBlock - 1`, keyed by storage key. A slot that is not seeded
	 * cannot be resolved until the block after its first write. Only allowed while no block is
	 * applied: before the first `apply`, or after a `rewind` to `fromBlock - 1`.
	 */
	seed(
		address: string,
		classHash: string,
		proxySlots?: Readonly<Record<string, string>>,
	): void;
	/**
	 * Applies the state update of block `blockNumber`, whose header has `parent_hash`
	 * `parentHash` (a state update has none). Blocks must be applied in order from `fromBlock`.
	 * Throws `ReorgError` when the block does not extend the head: `parentHash` must equal the
	 * hash of the head and `old_root` its `new_root`. Both are checked, because a state root does
	 * not commit to the block: two blocks with the same state diff, or with empty ones, chain their
	 * roots alike. The first block applied is checked against nothing. Nothing changes if it throws.
	 */
	apply(blockNumber: number, update: StateUpdate, parentHash: string): void;
	/**
	 * The hash and roots of applied block `blockNumber`, as long as a reorg can still remove it:
	 * from the last `finalize` (or `fromBlock`) to the head. Undefined outside that window.
	 */
	block(blockNumber: number): RegistryHead | undefined;
	/**
	 * Marks the blocks up to `blockNumber` as `ACCEPTED_ON_L1`, which no reorg removes, and forgets
	 * the records of the blocks before it. Pass the block of the `l1_accepted` tag, the same height
	 * given to `promoteToL1` in `@atalaya/storage`. `blockNumber` must be applied and must not be
	 * below a previous `finalize`.
	 */
	finalize(blockNumber: number): void;
	/**
	 * Undoes every block after `blockNumber`, the common ancestor of a reorg: class changes and
	 * proxy slot writes of those blocks are dropped, and the head becomes block `blockNumber`.
	 * Seeds are kept, so after a rewind to `fromBlock - 1` the registry is the fresh registry of the
	 * same seeds, and `apply` then behaves as on that fresh registry. Refuses a block below the last
	 * `finalize` (or below `fromBlock - 1`) or above the head, with nothing changed.
	 */
	rewind(blockNumber: number): void;
	/**
	 * The class of `address` at the end of block `blockNumber`, as `starknet_getClassHashAt` returns
	 * it, or undefined if the contract is not deployed by then.
	 */
	classHashAt(address: string, blockNumber: number): string | undefined;
	/**
	 * The class that emitted an event of `address` in block `blockNumber`. Throws
	 * `AmbiguousClassError` if the class was replaced by another one in that block.
	 */
	classHashForEvent(address: string, blockNumber: number): string | undefined;
	/**
	 * The implementation class of the Cairo 0 proxy at `address` at the end of block `blockNumber`,
	 * as its getter would return it (resolved to the class of that contract for a proxy that
	 * stores an address), or undefined when the slot is zero or the contract is not deployed.
	 */
	implementationAt(
		address: string,
		blockNumber: number,
		layout: ProxyLayout,
	): string | undefined;
	/**
	 * The implementation class that emitted an event of the proxy at `address` in block
	 * `blockNumber`, or undefined when the slot is zero or the contract is not deployed. For a
	 * proxy that stores an address, the class of that contract comes from `classHashForEvent`.
	 *
	 * Throws `AmbiguousImplementationError` if the slot changed to another value in that block,
	 * like `classHashForEvent` for a class replacement. A contract deployed in that block starts
	 * from zero, so the implementation write of its constructor makes its deploy block ambiguous
	 * too: deploy-block implementation events of Argent and Braavos accounts are ambiguous by
	 * design. The merged state diff hides intermediate writes, and Braavos writes the slot twice
	 * in its deploy transaction (two `Upgraded` events in block 59990, tx 0x38fdaafd...dd5).
	 */
	implementationForEvent(
		address: string,
		blockNumber: number,
		layout: ProxyLayout,
	): string | undefined;
}

const hex = (value: bigint) => `0x${value.toString(16)}`;

/** Index of the last change at or before `blockNumber`, or -1. */
function lastChangeAt(changes: Change[], blockNumber: number): number {
	let low = 0;
	let high = changes.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if ((changes[middle] as Change).blockNumber <= blockNumber) {
			low = middle + 1;
		} else {
			high = middle;
		}
	}
	return low - 1;
}

/**
 * Tracks the class hash of every contract across blocks from the `deployed_contracts` and
 * `replaced_classes` of state updates. In memory only.
 *
 * A contract deployed and replaced in the same block appears once in the merged state diff, so
 * only its final class is visible. Proxies that keep their implementation in storage report the
 * proxy class; their implementation comes from `implementationAt` and `implementationForEvent`,
 * which follow the writes of state diffs to `PROXY_SLOTS`. A slot that changes and changes back
 * within one block is likewise invisible.
 */
export function createClassRegistry(
	options: { fromBlock?: number } = {},
): ClassRegistry {
	const fromBlock = options.fromBlock ?? 0;
	if (!Number.isSafeInteger(fromBlock) || fromBlock < 0) {
		throw new RegistryError(`invalid fromBlock ${fromBlock}`);
	}
	const history = new Map<bigint, Change[]>();
	const slots = new Map<bigint, Map<bigint, Change[]>>();
	/** The applied blocks from the last `finalize` (or `fromBlock`) to the head, in order. */
	let blocks: BlockRecord[] = [];
	let finalized: number | undefined;
	const top = () => blocks.at(-1);

	function changesAt(address: bigint, blockNumber: number) {
		const last = top()?.head.blockNumber ?? fromBlock - 1;
		if (blockNumber < fromBlock || blockNumber > last) {
			throw new UnknownClassError(
				`block ${blockNumber} is outside the applied range ${fromBlock}..${last}`,
			);
		}
		const changes = history.get(address);
		if (changes === undefined && fromBlock > 0) {
			throw new UnknownClassError(
				`${hex(address)} was not seeded and not deployed since block ${fromBlock}`,
			);
		}
		return {
			changes: changes ?? [],
			index: lastChangeAt(changes ?? [], blockNumber),
		};
	}

	/**
	 * The value of a proxy slot at the end of `blockNumber`, and, when it was written in that block,
	 * the value the write replaced (`changed` is true). Undefined when the contract is not deployed
	 * by then. A contract deployed since `fromBlock` starts from zero.
	 */
	function slotAt(address: bigint, slot: bigint, blockNumber: number) {
		const { changes, index } = changesAt(address, blockNumber);
		if (index === -1) return undefined;
		const writes = slots.get(address)?.get(slot) ?? [];
		const knownFromStart =
			changes[0]?.kind !== "seeded" || writes[0]?.kind === "seeded";
		const at = lastChangeAt(writes, blockNumber);
		const write = writes[at];
		if (write === undefined && !knownFromStart) {
			throw new UnknownClassError(
				`slot ${hex(slot)} of ${hex(address)} was not seeded and not written by block ${blockNumber}`,
			);
		}
		const value = write?.value ?? 0n;
		if (write?.kind !== "replaced" || write.blockNumber !== blockNumber) {
			return { value, changed: false };
		}
		const before = writes[at - 1];
		if (before === undefined && !knownFromStart) {
			return { value, changed: true, previous: undefined };
		}
		return { value, changed: true, previous: before?.value ?? 0n };
	}

	const registry: ClassRegistry = {
		get head() {
			return top()?.head;
		},

		get finalized() {
			return finalized;
		},

		seed(address, classHash, proxySlots = {}) {
			if (blocks.length > 0) {
				throw new RegistryError(
					"seed is only allowed while no block is applied",
				);
			}
			if (fromBlock === 0) {
				throw new RegistryError("nothing to seed before block 0");
			}
			const key = toFelt(address);
			if (history.has(key)) {
				throw new RegistryError(`${hex(key)} is already seeded`);
			}
			const seeded = new Map<bigint, Change[]>();
			for (const [slot, value] of Object.entries(proxySlots)) {
				const slotKey = toFelt(slot);
				if (!isProxySlot(slotKey)) {
					throw new RegistryError(
						`${hex(slotKey)} is not a proxy implementation slot`,
					);
				}
				if (seeded.has(slotKey)) {
					throw new RegistryError(`slot ${hex(slotKey)} is seeded twice`);
				}
				seeded.set(slotKey, [
					{ blockNumber: fromBlock, value: toFelt(value), kind: "seeded" },
				]);
			}
			history.set(key, [
				{
					blockNumber: fromBlock,
					value: toFelt(classHash),
					kind: "seeded",
				},
			]);
			if (seeded.size > 0) slots.set(key, seeded);
		},

		apply(blockNumber, update, parentHash) {
			const previous = top();
			const expected = (previous?.head.blockNumber ?? fromBlock - 1) + 1;
			if (blockNumber !== expected) {
				throw new RegistryError(
					`expected block ${expected}, got block ${blockNumber}`,
				);
			}
			const parent = toFelt(parentHash);
			if (previous !== undefined && parent !== previous.hash) {
				throw new ReorgError(
					blockNumber,
					`block ${blockNumber} has parent_hash ${hex(parent)}, but block ${blockNumber - 1} has hash ${hex(previous.hash)}`,
				);
			}
			if (previous !== undefined && update.oldRoot !== previous.root) {
				throw new ReorgError(
					blockNumber,
					`block ${blockNumber} has old_root ${hex(update.oldRoot)}, but block ${blockNumber - 1} has new_root ${hex(previous.root)}`,
				);
			}
			const pending = new Map<bigint, Change[]>();
			const changesOf = (address: bigint) =>
				pending.get(address) ?? history.get(address) ?? [];
			const record = (address: bigint, change: Change) =>
				pending.set(address, [...changesOf(address), change]);

			for (const { address, classHash } of update.deployedContracts) {
				if (changesOf(address).length > 0) {
					throw new RegistryError(
						`block ${blockNumber} deploys ${hex(address)}, which already exists`,
					);
				}
				record(address, { blockNumber, value: classHash, kind: "deployed" });
			}
			for (const { address, classHash } of update.replacedClasses) {
				const changes = changesOf(address);
				if (changes.length === 0) {
					throw new UnknownClassError(
						`block ${blockNumber} replaces the class of ${hex(address)}, which was not seeded or deployed`,
					);
				}
				if (
					changes.at(-1)?.kind === "replaced" &&
					changes.at(-1)?.blockNumber === blockNumber
				) {
					throw new RegistryError(
						`block ${blockNumber} replaces the class of ${hex(address)} twice`,
					);
				}
				record(address, { blockNumber, value: classHash, kind: "replaced" });
			}

			const pendingSlots = new Map<bigint, Map<bigint, Change[]>>();
			for (const { address, key, value } of update.proxySlotWrites) {
				const written =
					pendingSlots.get(address) ?? new Map(slots.get(address) ?? []);
				const writes = written.get(key) ?? [];
				const last = writes.at(-1);
				if (last?.kind === "replaced" && last.blockNumber === blockNumber) {
					throw new RegistryError(
						`block ${blockNumber} writes slot ${hex(key)} of ${hex(address)} twice`,
					);
				}
				written.set(key, [...writes, { blockNumber, value, kind: "replaced" }]);
				pendingSlots.set(address, written);
			}

			for (const [address, changes] of pending) {
				history.set(address, changes);
			}
			for (const [address, written] of pendingSlots) {
				slots.set(address, written);
			}
			blocks.push({
				head: {
					blockNumber,
					blockHash: hex(update.blockHash),
					newRoot: hex(update.newRoot),
				},
				hash: update.blockHash,
				root: update.newRoot,
				addresses: [...pending.keys()],
				slots: update.proxySlotWrites.map(({ address, key }) => [address, key]),
			});
		},

		block(blockNumber) {
			const first = blocks[0]?.head.blockNumber ?? 0;
			return blocks[blockNumber - first]?.head;
		},

		finalize(blockNumber) {
			const last = top()?.head.blockNumber;
			if (
				!Number.isSafeInteger(blockNumber) ||
				last === undefined ||
				blockNumber < fromBlock ||
				blockNumber > last
			) {
				throw new RegistryError(
					`cannot finalize block ${blockNumber}: it is not applied`,
				);
			}
			if (finalized !== undefined && blockNumber < finalized) {
				throw new RegistryError(
					`cannot finalize block ${blockNumber}: block ${finalized} is already finalized`,
				);
			}
			blocks = blocks.filter(({ head }) => head.blockNumber >= blockNumber);
			finalized = blockNumber;
		},

		rewind(blockNumber) {
			const lowest = finalized ?? fromBlock - 1;
			const last = top()?.head.blockNumber ?? fromBlock - 1;
			if (
				!Number.isSafeInteger(blockNumber) ||
				blockNumber < lowest ||
				blockNumber > last
			) {
				throw new RegistryError(
					`cannot rewind to block ${blockNumber}: only blocks ${lowest}..${last} can be rewound to`,
				);
			}
			const removed = blocks.filter(
				({ head }) => head.blockNumber > blockNumber,
			);
			blocks = blocks.slice(0, blocks.length - removed.length);
			const kept = (change: Change) =>
				change.kind === "seeded" || change.blockNumber <= blockNumber;
			for (const address of new Set(removed.flatMap((b) => b.addresses))) {
				const changes = (history.get(address) ?? []).filter(kept);
				if (changes.length > 0) {
					history.set(address, changes);
				} else {
					history.delete(address);
				}
			}
			for (const [address, key] of removed.flatMap((b) => b.slots)) {
				const written = slots.get(address);
				if (written === undefined) continue;
				const writes = (written.get(key) ?? []).filter(kept);
				const rewound = new Map(written);
				if (writes.length > 0) {
					rewound.set(key, writes);
				} else {
					rewound.delete(key);
				}
				if (rewound.size > 0) {
					slots.set(address, rewound);
				} else {
					slots.delete(address);
				}
			}
		},

		classHashAt(address, blockNumber) {
			const { changes, index } = changesAt(toFelt(address), blockNumber);
			const change = changes[index];
			return change === undefined ? undefined : hex(change.value);
		},

		classHashForEvent(address, blockNumber) {
			const key = toFelt(address);
			const { changes, index } = changesAt(key, blockNumber);
			const change = changes[index];
			if (change === undefined) {
				return undefined;
			}
			const previous = changes[index - 1];
			if (
				change.kind === "replaced" &&
				change.blockNumber === blockNumber &&
				previous !== undefined &&
				previous.value !== change.value
			) {
				throw new AmbiguousClassError(
					hex(key),
					blockNumber,
					hex(previous.value),
					hex(change.value),
				);
			}
			return hex(change.value);
		},

		implementationAt(address, blockNumber, layout) {
			const slot = slotAt(toFelt(address), layout.slot, blockNumber);
			if (slot === undefined || slot.value === 0n) return undefined;
			return layout.target === "class_hash"
				? hex(slot.value)
				: registry.classHashAt(hex(slot.value), blockNumber);
		},

		implementationForEvent(address, blockNumber, layout) {
			const key = toFelt(address);
			const slot = slotAt(key, layout.slot, blockNumber);
			if (slot === undefined) return undefined;
			if (slot.changed) {
				if (slot.previous === undefined) {
					throw new UnknownClassError(
						`slot ${hex(layout.slot)} of ${hex(key)} was not seeded, so its value before block ${blockNumber} is unknown`,
					);
				}
				if (slot.previous !== slot.value) {
					throw new AmbiguousImplementationError(
						hex(key),
						blockNumber,
						hex(slot.previous),
						hex(slot.value),
					);
				}
			}
			if (slot.value === 0n) return undefined;
			return layout.target === "class_hash"
				? hex(slot.value)
				: registry.classHashForEvent(hex(slot.value), blockNumber);
		},
	};
	return registry;
}

/**
 * The common ancestor of the applied chain and the chain a node serves now: the highest applied
 * block whose hash `hashOf` returns, from the head down. `hashOf` gives the hash of a block on the
 * node's chain, or undefined when the node has no block at that height (its chain is shorter).
 *
 * Throws `ReorgError` when no block of the window `block` keeps matches: the reorg would reach
 * below the last `finalize`, which `ACCEPTED_ON_L1` rules out, or below the first applied block,
 * whose seeds were read from a chain that no longer exists.
 */
export async function findCommonAncestor(
	registry: Pick<ClassRegistry, "head" | "block">,
	hashOf: (blockNumber: number) => Promise<string | undefined>,
): Promise<number> {
	const head = registry.head;
	if (head === undefined) {
		throw new RegistryError("no block is applied");
	}
	let blockNumber = head.blockNumber;
	for (
		let applied = registry.block(blockNumber);
		applied !== undefined;
		applied = registry.block(--blockNumber)
	) {
		const hash = await hashOf(blockNumber);
		if (hash !== undefined && toFelt(hash) === toFelt(applied.blockHash)) {
			return blockNumber;
		}
	}
	throw new ReorgError(
		blockNumber + 1,
		`no applied block from ${blockNumber + 1} to ${head.blockNumber} is on the chain`,
	);
}
