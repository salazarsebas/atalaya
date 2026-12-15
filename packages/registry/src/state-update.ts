import { type RpcClient, RpcError, toFelt } from "@atalaya/decoder";

/** An address bound to a class in one block, from `deployed_contracts` or `replaced_classes`. */
export interface ClassBinding {
	address: bigint;
	classHash: bigint;
}

/**
 * The parts of a closed block's `starknet_getStateUpdate` result that bind addresses to classes.
 *
 * `declared_classes` and `deprecated_declared_classes` are not kept: declaring a class binds it to
 * no address. `migrated_compiled_classes`, `storage_diffs` and `nonces` do not change any address's
 * class hash either.
 */
export interface StateUpdate {
	blockHash: bigint;
	oldRoot: bigint;
	newRoot: bigint;
	deployedContracts: ClassBinding[];
	replacedClasses: ClassBinding[];
}

function field(object: Record<string, unknown>, key: string): bigint {
	const value = object[key];
	if (typeof value !== "string") {
		throw new RpcError(`state update has no ${key}`);
	}
	return toFelt(value);
}

function bindings(
	diff: Record<string, unknown>,
	key: string,
	addressKey: string,
): ClassBinding[] {
	const list = diff[key];
	if (!Array.isArray(list)) {
		throw new RpcError(`state update has no ${key} list`);
	}
	return list.map((entry: unknown) => {
		if (typeof entry !== "object" || entry === null) {
			throw new RpcError(`state update has a malformed ${key} entry`);
		}
		const binding = entry as Record<string, unknown>;
		return {
			address: field(binding, addressKey),
			classHash: field(binding, "class_hash"),
		};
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
