import type { Abi, AbiEvent, AbiEventField, AbiParam } from "./abi";
import { DecodeError, toFelt } from "./felt";
import { selector } from "./selector";
import {
	type DecodedStruct,
	type DecodedValue,
	decodeValue,
	FeltReader,
} from "./serde";

/** An emitted event as returned by the RPC. Only `keys` and `data` are read. */
export interface RawEvent {
	readonly keys: readonly (string | bigint)[];
	readonly data: readonly (string | bigint)[];
}

export interface DecodedEvent {
	/** ABI name of the decoded event: a struct event, the enum that owns a key variant, or a Cairo 1.0 event. */
	name: string;
	/** Variant names from the root event down to the decoded one, flat variants included. Empty for Cairo 1.0 events. */
	path: string[];
	fields: DecodedStruct;
}

/** Thrown when a selector in `keys` matches no event of the ABI. */
export class UnknownEventError extends DecodeError {
	override name = "UnknownEventError";

	constructor(
		readonly selector: bigint,
		scope: string,
	) {
		super(`selector 0x${selector.toString(16)} matches no event in ${scope}`);
	}
}

type Selection =
	| {
			kind: "variant";
			/** The enum event that declares `field`. */
			owner: string;
			path: string[];
			field: AbiEventField;
	  }
	| { kind: "ambiguous"; paths: string[][] };

/** Selector lookups for one ABI, built on first use. */
class EventTable {
	private readonly enums = new Map<string, Map<bigint, Selection>>();
	private root: string | null | undefined;
	private legacy: Map<bigint, AbiEvent> | undefined;
	private ambiguous: Map<bigint, [string, number]> | undefined;

	constructor(private readonly abi: Abi) {}

	/** The contract's root event, or null when the ABI uses Cairo 1.0 events. */
	rootEvent(): string | null {
		if (this.root !== undefined) return this.root;
		const events = [...this.abi.events.values()];
		if (
			this.abi.ambiguousEvents.size > 0 ||
			events.some((event) => event.kind === "legacy")
		) {
			this.root = null;
			return null;
		}
		const referenced = new Set(
			events.flatMap((event) =>
				fieldsOf(event).flatMap((field) =>
					field.kind === "nested" || field.kind === "flat" ? [field.event] : [],
				),
			),
		);
		const roots = events.filter((event) => !referenced.has(event.name));
		const [root] = roots;
		if (roots.length !== 1 || root === undefined || root.kind !== "enum") {
			throw new DecodeError(
				`abi must have exactly one root enum event, found ${roots.map((event) => event.name).join(", ") || "none"}`,
			);
		}
		this.root = root.name;
		return root.name;
	}

	legacyEvent(key: bigint): AbiEvent | undefined {
		if (this.legacy === undefined) {
			this.legacy = new Map(
				[...this.abi.events.values()].map((event) => [
					selector(event.name),
					event,
				]),
			);
		}
		return this.legacy.get(key);
	}

	/** The ABI's name for a Cairo 0 selector it declares more than once, with the number of declarations. */
	ambiguousEvent(key: bigint): [string, number] | undefined {
		if (this.ambiguous === undefined) {
			this.ambiguous = new Map(
				[...this.abi.ambiguousEvents].map((entry) => [
					selector(entry[0]),
					entry,
				]),
			);
		}
		return this.ambiguous.get(key);
	}

	select(enumName: string, key: bigint): Selection | undefined {
		return this.index(enumName, new Set()).get(key);
	}

	private index(
		enumName: string,
		visiting: Set<string>,
	): Map<bigint, Selection> {
		const cached = this.enums.get(enumName);
		if (cached !== undefined) return cached;
		if (visiting.has(enumName)) {
			throw new DecodeError(`event ${enumName} contains itself`);
		}
		visiting.add(enumName);
		const event = this.abi.events.get(enumName);
		if (event?.kind !== "enum") {
			throw new DecodeError(`${enumName} is not an enum event`);
		}
		const index = new Map<bigint, Selection>();
		const add = (key: bigint, selection: Selection) => {
			const existing = index.get(key);
			index.set(
				key,
				existing === undefined
					? selection
					: {
							kind: "ambiguous",
							paths: [...paths(existing), ...paths(selection)],
						},
			);
		};
		for (const variant of event.variants) {
			if (variant.kind !== "flat") {
				add(selector(variant.name), {
					kind: "variant",
					owner: enumName,
					path: [variant.name],
					field: variant,
				});
				continue;
			}
			for (const [key, inner] of this.index(variant.event, visiting)) {
				add(
					key,
					inner.kind === "variant"
						? { ...inner, path: [variant.name, ...inner.path] }
						: {
								kind: "ambiguous",
								paths: inner.paths.map((path) => [variant.name, ...path]),
							},
				);
			}
		}
		visiting.delete(enumName);
		this.enums.set(enumName, index);
		return index;
	}
}

const tables = new WeakMap<Abi, EventTable>();

/**
 * Decodes an emitted event with the ABI of the class that emitted it. Handles
 * Cairo 1.0 events (`keys` is the event selector, every input in `data`) and
 * the derive-based layout of later versions, where each non-flat enum variant
 * adds its selector to `keys`, `#[key]` members follow in `keys` and the rest
 * go to `data`. Throws `UnknownEventError` when a selector matches nothing and
 * `DecodeError` when the felts do not fit the event exactly.
 */
export function decodeEvent(abi: Abi, event: RawEvent): DecodedEvent {
	let table = tables.get(abi);
	if (table === undefined) {
		table = new EventTable(abi);
		tables.set(abi, table);
	}
	const keys = new FeltReader(event.keys.map(toFelt), "keys");
	const data = new FeltReader(event.data.map(toFelt), "data");
	const decoder = new EventDecoder(abi, table, keys, data);
	const root = table.rootEvent();
	const decoded =
		root === null ? decoder.legacy() : decoder.enumEvent(root, []);
	keys.expectEnd();
	data.expectEnd();
	return decoded;
}

class EventDecoder {
	constructor(
		private readonly abi: Abi,
		private readonly table: EventTable,
		private readonly keys: FeltReader,
		private readonly data: FeltReader,
	) {}

	legacy(): DecodedEvent {
		const key = this.keys.next();
		const ambiguous = this.table.ambiguousEvent(key);
		if (ambiguous !== undefined) {
			const [name, count] = ambiguous;
			throw new DecodeError(
				`event ${name} is declared ${count} times in the abi, so its fields are ambiguous`,
			);
		}
		const event = this.table.legacyEvent(key);
		if (event?.kind !== "legacy") throw new UnknownEventError(key, "the abi");
		return {
			name: event.name,
			path: [],
			fields: this.params(event.name, event.inputs),
		};
	}

	enumEvent(name: string, path: string[]): DecodedEvent {
		const key = this.keys.next();
		const selection = this.table.select(name, key);
		if (selection === undefined) throw new UnknownEventError(key, name);
		if (selection.kind === "ambiguous") {
			throw new DecodeError(
				`selector 0x${key.toString(16)} is ambiguous in ${name}: ${selection.paths.map((p) => p.join(".")).join(", ")}`,
			);
		}
		const { owner, field } = selection;
		const fullPath = [...path, ...selection.path];
		switch (field.kind) {
			case "nested":
			case "flat":
				return this.event(field.event, fullPath);
			case "key":
			case "data":
				return {
					name: owner,
					path: fullPath,
					fields: Object.fromEntries([
						[field.name, this.field(owner, field.name, field)],
					]),
				};
		}
	}

	private event(name: string, path: string[]): DecodedEvent {
		const event = this.abi.events.get(name);
		switch (event?.kind) {
			case "enum":
				return this.enumEvent(name, path);
			case "struct":
				return {
					name,
					path,
					fields: Object.fromEntries(
						event.members.map((member) => {
							if ("event" in member) {
								throw new DecodeError(
									`struct event ${name} has ${member.kind} member ${member.name}, which Cairo does not emit`,
								);
							}
							return [member.name, this.field(name, member.name, member)];
						}),
					),
				};
			default:
				throw new DecodeError(`${name} is not a struct or enum event`);
		}
	}

	private params(event: string, params: AbiParam[]): DecodedStruct {
		return Object.fromEntries(
			params.map((param) => [
				param.name,
				this.decode(event, param.name, () =>
					decodeValue(this.abi, param.type, this.data),
				),
			]),
		);
	}

	private field(
		event: string,
		name: string,
		field: Extract<AbiEventField, { kind: "key" | "data" }>,
	): DecodedValue {
		const reader = field.kind === "key" ? this.keys : this.data;
		return this.decode(event, name, () =>
			decodeValue(this.abi, field.type, reader),
		);
	}

	private decode(
		event: string,
		name: string,
		decode: () => DecodedValue,
	): DecodedValue {
		try {
			return decode();
		} catch (error) {
			if (error instanceof DecodeError) {
				throw new DecodeError(`${event} field ${name}: ${error.message}`);
			}
			throw error;
		}
	}
}

function fieldsOf(event: AbiEvent): AbiEventField[] {
	switch (event.kind) {
		case "struct":
			return event.members;
		case "enum":
			return event.variants;
		case "legacy":
			return [];
	}
}

function paths(selection: Selection): string[][] {
	return selection.kind === "variant" ? [selection.path] : selection.paths;
}
