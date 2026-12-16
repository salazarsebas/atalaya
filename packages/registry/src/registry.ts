import { toFelt } from "@atalaya/decoder";
import { isProxySlot, type ProxyLayout } from "./proxy";
import type { StateUpdate } from "./state-update";

/** Thrown when applied state updates contradict the chain or each other. */
export class RegistryError extends Error {
	override name = "RegistryError";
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

export interface ClassRegistry {
	/** The last applied block, or undefined before the first `apply`. */
	readonly head: RegistryHead | undefined;
	/**
	 * Records the class of a contract deployed before `fromBlock`, read with `starknet_getClassHashAt`
	 * at `fromBlock - 1`, and the values of its proxy implementation slots (`PROXY_SLOTS`) read with
	 * `starknet_getStorageAt` at `fromBlock - 1`, keyed by storage key. A slot that is not seeded
	 * cannot be resolved until the block after its first write. Only allowed before the first `apply`.
	 */
	seed(
		address: string,
		classHash: string,
		proxySlots?: Readonly<Record<string, string>>,
	): void;
	/**
	 * Applies the state update of block `blockNumber`. Blocks must be applied in order from
	 * `fromBlock`, and each `old_root` must equal the previous `new_root`. Nothing changes if it throws.
	 */
	apply(blockNumber: number, update: StateUpdate): void;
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
	let head: RegistryHead | undefined;
	let headRoot: bigint | undefined;

	function changesAt(address: bigint, blockNumber: number) {
		const last = head?.blockNumber ?? fromBlock - 1;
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
			return head;
		},

		seed(address, classHash, proxySlots = {}) {
			if (head !== undefined) {
				throw new RegistryError("seed is only allowed before the first apply");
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

		apply(blockNumber, update) {
			const expected = (head?.blockNumber ?? fromBlock - 1) + 1;
			if (blockNumber !== expected) {
				throw new RegistryError(
					`expected block ${expected}, got block ${blockNumber}`,
				);
			}
			if (headRoot !== undefined && update.oldRoot !== headRoot) {
				throw new RegistryError(
					`block ${blockNumber} has old_root ${hex(update.oldRoot)}, but block ${blockNumber - 1} has new_root ${hex(headRoot)}`,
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
			head = {
				blockNumber,
				blockHash: hex(update.blockHash),
				newRoot: hex(update.newRoot),
			};
			headRoot = update.newRoot;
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
