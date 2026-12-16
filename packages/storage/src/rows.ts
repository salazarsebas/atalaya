import {
	type Abi,
	type DecodedValue,
	DecodeError,
	decodeEvent,
	hasDefaultEntryPoint,
	parseClassAbi,
	UnknownEventError,
} from "@atalaya/decoder";
import {
	AmbiguousClassError,
	type ClassCache,
	type ClassRegistry,
	type ProxyLayout,
	proxyLayout,
} from "@atalaya/registry";
import { type BlockHeader, type EmittedEvent, StorageError } from "./events";

/**
 * Why a row has no decoded value, or `ok` when it has one:
 *
 * - `ambiguous_class`: the contract replaced its class in this block, so either class could have
 *   emitted the event, and `class_hash` is null. Or the contract is a Cairo 0 proxy whose
 *   implementation changed in this block, and `class_hash` is the proxy class. This includes the
 *   deploy block of every proxy, by design: the merged state diff hides intermediate writes, and
 *   Braavos writes its implementation twice in its deploy transaction (block 59990, tx
 *   0x38fdaafd...dd5), so implementation events of Argent and Braavos accounts in their deploy
 *   block are never decoded.
 * - `unresolved_proxy`: no event of the class matches the selector, the class is a Cairo 0 proxy
 *   (it has a raw `__default__` entry point), and the implementation it forwards to cannot be
 *   used: its layout is not a known proxy family, its implementation slot is zero, or the
 *   implementation is itself a proxy, which is not followed. `decode_error` says which.
 * - `unknown_event`: no event of the class, or of the implementation of a proxy, matches the
 *   selector.
 * - `decode_error`: the felts do not fit the matched event, or a class ABI or proxy program is
 *   malformed.
 */
export type DecodeStatus =
	| "ok"
	| "ambiguous_class"
	| "unresolved_proxy"
	| "unknown_event"
	| "decode_error";

/** One emitted event as it is stored: the raw felts always, the decoded value when it is known. */
export interface EventRow {
	blockNumber: number;
	blockHash: string;
	/** Unix time in seconds. */
	blockTimestamp: number;
	/** UTC date of the block timestamp, as `YYYY-MM-DD`. */
	date: string;
	transactionHash: string;
	transactionIndex: number;
	eventIndex: number;
	contractAddress: string;
	/** The class of the contract at this block, as `starknet_getClassHashAt` returns it. */
	classHash: string | null;
	/**
	 * The implementation class of a Cairo 0 proxy, set only on rows decoded, or failed to decode,
	 * with its ABI.
	 */
	implementationClassHash: string | null;
	eventName: string | null;
	eventPath: string[] | null;
	keys: string[];
	data: string[];
	/** The decoded fields as JSON text, see `encodeDecoded`. */
	decoded: string | null;
	decodeStatus: DecodeStatus;
	decodeError: string | null;
}

export interface DecodeEventsOptions {
	/** Headers of every block the events come from. */
	headers: readonly BlockHeader[];
	events: readonly EmittedEvent[];
	/** Must have applied the state updates of every block the events come from. */
	registry: Pick<ClassRegistry, "classHashForEvent" | "implementationForEvent">;
	cache: Pick<ClassCache, "get">;
}

type ClassAbi = { abi: Abi } | { status: "decode_error"; error: string };

interface Classes {
	abiOf(classHash: string): Promise<ClassAbi>;
	/** The proxy layout of a Cairo 0 class; rejects with `DecodeError` on a malformed program. */
	layoutOf(classHash: string): Promise<ProxyLayout | undefined>;
}

/**
 * Encodes decoded fields as JSON text. Bigints become hex strings, `"0x…"`, or `"-0x…"` when
 * negative (only signed integers and `BoundedInt` can be). DuckDB casts the non-negative ones to
 * `HUGEINT` or `UHUGEINT` when they fit; it cannot cast the negative form directly. Enums are
 * `{ "variant", "value" }`, structs are objects, `()` is null.
 */
export function encodeDecoded(value: DecodedValue): string {
	return JSON.stringify(value, (_key, item: unknown) =>
		typeof item === "bigint"
			? item < 0n
				? `-0x${(-item).toString(16)}`
				: `0x${item.toString(16)}`
			: item,
	);
}

/** UTC date of a unix timestamp in seconds, as `YYYY-MM-DD`. */
export function utcDate(timestamp: number): string {
	return new Date(timestamp * 1000).toISOString().slice(0, 10);
}

/**
 * Turns the events of closed blocks into rows, ordered by block, transaction and event index.
 * Every event becomes a row with its raw felts. The decoded value is filled only when the class
 * that emitted it is known for certain and its ABI decodes the felts exactly; otherwise the row
 * carries a `DecodeStatus` and the reason, and nothing is guessed.
 *
 * Throws, and returns nothing, on input that would make a row wrong rather than undecoded: an
 * event with no header or whose `block_hash` differs from its header, two events with the same
 * position, an `UnknownClassError` from the registry, a contract with no class at its block,
 * and any error of the class cache.
 *
 * An event of a Cairo 0 proxy that its own class does not declare is decoded with the
 * implementation class the registry resolves for that block (see `implementationForEvent`).
 *
 * Known limit: an event emitted by code running through `library_call` carries the calling
 * contract's address, but its ABI belongs to the library class. Outside the proxy resolution
 * above, decoding it with the contract's class gives `unknown_event`, or `decode_error` when its
 * selector matches an event of another layout. An implementation event whose name the proxy also
 * declares decodes with the proxy's layout. Only the exact felt count and the type bounds stand
 * between such an event and a wrong `ok`; that is a guard, not a proof. Telling these apart needs
 * traces, like the ambiguous block.
 */
export async function decodeEvents(
	options: DecodeEventsOptions,
): Promise<EventRow[]> {
	const { registry, cache } = options;
	const headers = new Map<number, BlockHeader>();
	for (const header of options.headers) {
		const known = headers.get(header.blockNumber);
		if (known !== undefined && known.blockHash !== header.blockHash) {
			throw new StorageError(
				`block ${header.blockNumber} has two headers: ${known.blockHash} and ${header.blockHash}`,
			);
		}
		headers.set(header.blockNumber, header);
	}

	const contractClasses = new Map<string, Promise<unknown>>();
	const classOf = (classHash: string) => {
		let pending = contractClasses.get(classHash);
		if (pending === undefined) {
			pending = cache.get(classHash);
			contractClasses.set(classHash, pending);
		}
		return pending;
	};
	const abis = new Map<string, Promise<ClassAbi>>();
	const layouts = new Map<string, Promise<ProxyLayout | undefined>>();
	const classes: Classes = {
		abiOf(classHash) {
			let pending = abis.get(classHash);
			if (pending === undefined) {
				pending = classOf(classHash).then((contractClass): ClassAbi => {
					try {
						return { abi: parseClassAbi(contractClass) };
					} catch (error) {
						if (error instanceof DecodeError) {
							return { status: "decode_error", error: error.message };
						}
						throw error;
					}
				});
				abis.set(classHash, pending);
			}
			return pending;
		},
		layoutOf(classHash) {
			let pending = layouts.get(classHash);
			if (pending === undefined) {
				pending = classOf(classHash).then(proxyLayout);
				pending.catch(() => layouts.delete(classHash));
				layouts.set(classHash, pending);
			}
			return pending;
		},
	};

	const positions = new Set<string>();
	const rows: EventRow[] = [];
	for (const event of options.events) {
		const header = headers.get(event.blockNumber);
		if (header === undefined) {
			throw new StorageError(`no header for block ${event.blockNumber}`);
		}
		if (header.blockHash !== event.blockHash) {
			throw new StorageError(
				`event of block ${event.blockNumber} has block_hash ${event.blockHash}, but its header has ${header.blockHash}`,
			);
		}
		const position = `${event.blockNumber}:${event.transactionIndex}:${event.eventIndex}`;
		if (positions.has(position)) {
			throw new StorageError(
				`two events at block ${event.blockNumber}, transaction ${event.transactionIndex}, event ${event.eventIndex}`,
			);
		}
		positions.add(position);

		const row: EventRow = {
			blockNumber: event.blockNumber,
			blockHash: event.blockHash,
			blockTimestamp: header.timestamp,
			date: utcDate(header.timestamp),
			transactionHash: event.transactionHash,
			transactionIndex: event.transactionIndex,
			eventIndex: event.eventIndex,
			contractAddress: event.fromAddress,
			classHash: null,
			implementationClassHash: null,
			eventName: null,
			eventPath: null,
			keys: event.keys,
			data: event.data,
			decoded: null,
			decodeStatus: "ok",
			decodeError: null,
		};
		rows.push(await decodeRow(row, event, registry, classes));
	}
	return rows.sort(
		(a, b) =>
			a.blockNumber - b.blockNumber ||
			a.transactionIndex - b.transactionIndex ||
			a.eventIndex - b.eventIndex,
	);
}

async function decodeRow(
	row: EventRow,
	event: EmittedEvent,
	registry: DecodeEventsOptions["registry"],
	classes: Classes,
): Promise<EventRow> {
	let classHash: string | undefined;
	try {
		classHash = registry.classHashForEvent(
			event.fromAddress,
			event.blockNumber,
		);
	} catch (error) {
		if (error instanceof AmbiguousClassError) {
			return {
				...row,
				decodeStatus: "ambiguous_class",
				decodeError: error.message,
			};
		}
		throw error;
	}
	if (classHash === undefined) {
		throw new StorageError(
			`${event.fromAddress} has no class at block ${event.blockNumber}`,
		);
	}
	const classAbi = await classes.abiOf(classHash);
	if (!("abi" in classAbi)) {
		return {
			...row,
			classHash,
			decodeStatus: classAbi.status,
			decodeError: classAbi.error,
		};
	}
	const decoded = decodeWith(classAbi.abi, event);
	if (
		!(decoded.error instanceof UnknownEventError) ||
		!hasDefaultEntryPoint(classAbi.abi)
	) {
		return { ...row, classHash, ...decoded.fields };
	}
	return decodeThroughProxy(
		{ ...row, classHash },
		event,
		classHash,
		registry,
		classes,
	);
}

/** Decodes an event that a Cairo 0 proxy class does not declare with its implementation. */
async function decodeThroughProxy(
	row: EventRow,
	event: EmittedEvent,
	classHash: string,
	registry: DecodeEventsOptions["registry"],
	classes: Classes,
): Promise<EventRow> {
	const unresolved = (reason: string): EventRow => ({
		...row,
		decodeStatus: "unresolved_proxy",
		decodeError: reason,
	});
	let layout: ProxyLayout | undefined;
	try {
		layout = await classes.layoutOf(classHash);
	} catch (error) {
		if (!(error instanceof DecodeError)) throw error;
		return { ...row, decodeStatus: "decode_error", decodeError: error.message };
	}
	if (layout === undefined) {
		return unresolved(
			`proxy class ${classHash} is not of a known proxy family`,
		);
	}
	let implementation: string | undefined;
	try {
		implementation = registry.implementationForEvent(
			event.fromAddress,
			event.blockNumber,
			layout,
		);
	} catch (error) {
		if (error instanceof AmbiguousClassError) {
			return {
				...row,
				decodeStatus: "ambiguous_class",
				decodeError: error.message,
			};
		}
		throw error;
	}
	if (implementation === undefined) {
		return unresolved(
			`proxy ${event.fromAddress} has no implementation in ${layout.storageVar} at block ${event.blockNumber}`,
		);
	}
	const resolved = { ...row, implementationClassHash: implementation };
	const implementationAbi = await classes.abiOf(implementation);
	if (!("abi" in implementationAbi)) {
		return {
			...resolved,
			decodeStatus: implementationAbi.status,
			decodeError: implementationAbi.error,
		};
	}
	const decoded = decodeWith(implementationAbi.abi, event);
	if (
		decoded.error instanceof UnknownEventError &&
		hasDefaultEntryPoint(implementationAbi.abi)
	) {
		return {
			...unresolved(
				`implementation ${implementation} is itself a proxy, which is not followed`,
			),
			implementationClassHash: implementation,
		};
	}
	return { ...resolved, ...decoded.fields };
}

/** The decoded fields of an event, or its status and the `DecodeError` that stopped it. */
function decodeWith(
	abi: Abi,
	event: EmittedEvent,
): {
	fields: Pick<
		EventRow,
		"eventName" | "eventPath" | "decoded" | "decodeStatus" | "decodeError"
	>;
	error?: DecodeError;
} {
	try {
		const decoded = decodeEvent(abi, event);
		return {
			fields: {
				eventName: decoded.name,
				eventPath: decoded.path,
				decoded: encodeDecoded(decoded.fields),
				decodeStatus: "ok",
				decodeError: null,
			},
		};
	} catch (error) {
		if (!(error instanceof DecodeError)) throw error;
		return {
			fields: {
				eventName: null,
				eventPath: null,
				decoded: null,
				decodeStatus:
					error instanceof UnknownEventError ? "unknown_event" : "decode_error",
				decodeError: error.message,
			},
			error,
		};
	}
}
