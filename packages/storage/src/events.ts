import { RpcError, toFelt } from "@atalaya/decoder";

/** Thrown when the input to the storage layer is inconsistent, so writing it would store a wrong row. */
export class StorageError extends Error {
	override name = "StorageError";
}

/** The finality of a closed block. A `PRE_CONFIRMED` block is never stored. */
export type BlockStatus = "ACCEPTED_ON_L2" | "ACCEPTED_ON_L1";

/**
 * The header fields of a closed block: those every event row carries, the parent hash that
 * `apply` of the class registry checks, and its finality.
 */
export interface BlockHeader {
	blockNumber: number;
	blockHash: string;
	parentHash: string;
	/** Unix time in seconds. */
	timestamp: number;
	status: BlockStatus;
}

/** An event of a closed block, from a `starknet_getEvents` page. Felts are canonical lowercase hex. */
export interface EmittedEvent {
	fromAddress: string;
	keys: string[];
	data: string[];
	blockNumber: number;
	blockHash: string;
	transactionHash: string;
	transactionIndex: number;
	/** Index of the event within its transaction. */
	eventIndex: number;
}

/** A felt as `0x` and lowercase hex without leading zeros, the form the RPC returns. */
export function felt(value: string): string {
	return `0x${toFelt(value).toString(16)}`;
}

function asObject(value: unknown, what: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new RpcError(`${what} is not an object`);
	}
	return value as Record<string, unknown>;
}

function feltField(object: Record<string, unknown>, key: string, what: string) {
	const value = object[key];
	if (typeof value !== "string") {
		throw new RpcError(`${what} has no ${key}`);
	}
	return felt(value);
}

function indexField(
	object: Record<string, unknown>,
	key: string,
	what: string,
) {
	const value = object[key];
	if (!Number.isSafeInteger(value) || (value as number) < 0) {
		throw new RpcError(`${what} has no valid ${key}`);
	}
	return value as number;
}

function feltList(object: Record<string, unknown>, key: string, what: string) {
	const value = object[key];
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new RpcError(`${what} has no ${key} list`);
	}
	return (value as string[]).map(felt);
}

/**
 * Reads the header of a block result, such as `starknet_getBlockWithTxHashes` returns. A
 * `PRE_CONFIRMED` block is rejected: it is the block the proposer is still building, with no
 * `block_hash`, `parent_hash` or `new_root`, so it cannot be chained or rewound, and only closed
 * blocks are written.
 */
export function parseBlockHeader(result: unknown): BlockHeader {
	const block = asObject(result, "block");
	const status = block.status;
	if (status !== "ACCEPTED_ON_L2" && status !== "ACCEPTED_ON_L1") {
		throw new RpcError(
			`block has status ${String(status)}, not ACCEPTED_ON_L2 or ACCEPTED_ON_L1`,
		);
	}
	return {
		blockNumber: indexField(block, "block_number", "block"),
		blockHash: feltField(block, "block_hash", "block"),
		parentHash: feltField(block, "parent_hash", "block"),
		timestamp: indexField(block, "timestamp", "block"),
		status,
	};
}

/**
 * Validates one `starknet_getEvents` page. An event of a pre-confirmed block has no `block_hash`
 * or `block_number` and is rejected.
 */
export function parseEmittedEvents(result: unknown): EmittedEvent[] {
	const page = asObject(result, "events page");
	if (!Array.isArray(page.events)) {
		throw new RpcError("events page has no events list");
	}
	return page.events.map((entry: unknown) => {
		const event = asObject(entry, "event");
		return {
			fromAddress: feltField(event, "from_address", "event"),
			keys: feltList(event, "keys", "event"),
			data: feltList(event, "data", "event"),
			blockNumber: indexField(event, "block_number", "event"),
			blockHash: feltField(event, "block_hash", "event"),
			transactionHash: feltField(event, "transaction_hash", "event"),
			transactionIndex: indexField(event, "transaction_index", "event"),
			eventIndex: indexField(event, "event_index", "event"),
		};
	});
}
