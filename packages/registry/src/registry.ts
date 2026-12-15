import { toFelt } from "@atalaya/decoder";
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

type ClassChangeKind = "seeded" | "deployed" | "replaced";

interface ClassChange {
	blockNumber: number;
	classHash: bigint;
	kind: ClassChangeKind;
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
	 * at `fromBlock - 1`. Only allowed before the first `apply`.
	 */
	seed(address: string, classHash: string): void;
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
}

const hex = (value: bigint) => `0x${value.toString(16)}`;

/** Index of the last change at or before `blockNumber`, or -1. */
function lastChangeAt(changes: ClassChange[], blockNumber: number): number {
	let low = 0;
	let high = changes.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if ((changes[middle] as ClassChange).blockNumber <= blockNumber) {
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
 * proxy class.
 */
export function createClassRegistry(
	options: { fromBlock?: number } = {},
): ClassRegistry {
	const fromBlock = options.fromBlock ?? 0;
	if (!Number.isSafeInteger(fromBlock) || fromBlock < 0) {
		throw new RegistryError(`invalid fromBlock ${fromBlock}`);
	}
	const history = new Map<bigint, ClassChange[]>();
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

	return {
		get head() {
			return head;
		},

		seed(address, classHash) {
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
			history.set(key, [
				{
					blockNumber: fromBlock,
					classHash: toFelt(classHash),
					kind: "seeded",
				},
			]);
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
			const pending = new Map<bigint, ClassChange[]>();
			const changesOf = (address: bigint) =>
				pending.get(address) ?? history.get(address) ?? [];
			const record = (address: bigint, change: ClassChange) =>
				pending.set(address, [...changesOf(address), change]);

			for (const { address, classHash } of update.deployedContracts) {
				if (changesOf(address).length > 0) {
					throw new RegistryError(
						`block ${blockNumber} deploys ${hex(address)}, which already exists`,
					);
				}
				record(address, { blockNumber, classHash, kind: "deployed" });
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
				record(address, { blockNumber, classHash, kind: "replaced" });
			}

			for (const [address, changes] of pending) {
				history.set(address, changes);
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
			return change === undefined ? undefined : hex(change.classHash);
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
				previous.classHash !== change.classHash
			) {
				throw new AmbiguousClassError(
					hex(key),
					blockNumber,
					hex(previous.classHash),
					hex(change.classHash),
				);
			}
			return hex(change.classHash);
		},
	};
}
