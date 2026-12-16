import { type RpcClient, RpcError, toFelt } from "@atalaya/decoder";
import { isProxySlot } from "./proxy";

/** An address bound to a class in one block, from `deployed_contracts` or `replaced_classes`. */
export interface ClassBinding {
	address: bigint;
	classHash: bigint;
}

/** The value of a storage key of an address at the end of one block. */
export interface StorageWrite {
	address: bigint;
	key: bigint;
	value: bigint;
}

/**
 * The parts of a closed block's `starknet_getStateUpdate` result that bind addresses to classes,
 * directly or through a Cairo 0 proxy.
 *
 * `declared_classes` and `deprecated_declared_classes` are not kept: declaring a class binds it to
 * no address. `migrated_compiled_classes` and `nonces` do not change any address's class hash
 * either. Of `storage_diffs`, only the writes to the implementation slots of known proxy families
 * (`PROXY_SLOTS`) are kept, for every address: which contracts are proxies is only known from
 * their class.
 */
export interface StateUpdate {
	blockHash: bigint;
	oldRoot: bigint;
	newRoot: bigint;
	deployedContracts: ClassBinding[];
	replacedClasses: ClassBinding[];
	proxySlotWrites: StorageWrite[];
}

function field(object: Record<string, unknown>, key: string): bigint {
	const value = object[key];
	if (typeof value !== "string") {
		throw new RpcError(`state update has no ${key}`);
	}
	return toFelt(value);
}

function entries(value: unknown, what: string): Record<string, unknown>[] {
	if (!Array.isArray(value)) {
		throw new RpcError(`state update has no ${what} list`);
	}
	return value.map((entry: unknown) => {
		if (typeof entry !== "object" || entry === null) {
			throw new RpcError(`state update has a malformed ${what} entry`);
		}
		return entry as Record<string, unknown>;
	});
}

function bindings(
	diff: Record<string, unknown>,
	key: string,
	addressKey: string,
): ClassBinding[] {
	return entries(diff[key], key).map((binding) => ({
		address: field(binding, addressKey),
		classHash: field(binding, "class_hash"),
	}));
}

function proxySlotWrites(diff: Record<string, unknown>): StorageWrite[] {
	return entries(diff.storage_diffs, "storage_diffs").flatMap((contract) => {
		const address = field(contract, "address");
		return entries(contract.storage_entries, "storage_entries")
			.map((entry) => ({
				address,
				key: field(entry, "key"),
				value: field(entry, "value"),
			}))
			.filter((write) => isProxySlot(write.key));
	});
}

/**
 * Validates a `starknet_getStateUpdate` result. A pre-confirmed update has no `block_hash` or
 * `new_root` and is rejected: only closed blocks can be applied to a registry.
 */
export function parseStateUpdate(result: unknown): StateUpdate {
	if (typeof result !== "object" || result === null) {
		throw new RpcError("state update is not an object");
	}
	const update = result as Record<string, unknown>;
	const diff = update.state_diff;
	if (typeof diff !== "object" || diff === null) {
		throw new RpcError("state update has no state_diff");
	}
	const stateDiff = diff as Record<string, unknown>;
	return {
		blockHash: field(update, "block_hash"),
		oldRoot: field(update, "old_root"),
		newRoot: field(update, "new_root"),
		deployedContracts: bindings(stateDiff, "deployed_contracts", "address"),
		replacedClasses: bindings(
			stateDiff,
			"replaced_classes",
			"contract_address",
		),
		proxySlotWrites: proxySlotWrites(stateDiff),
	};
}

/** Fetches and validates the state update of a closed block. */
export async function getStateUpdate(
	client: RpcClient,
	blockNumber: number,
): Promise<StateUpdate> {
	return parseStateUpdate(
		await client.request("starknet_getStateUpdate", [
			{ block_number: blockNumber },
		]),
	);
}
