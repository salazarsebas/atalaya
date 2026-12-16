import { parseCairo0Abi } from "./abi-cairo0";
import { type AbiType, parseTypeName } from "./abi-type";
import { DecodeError } from "./felt";

export interface AbiParam {
	name: string;
	type: AbiType;
}

/**
 * `inputs` is null for a Cairo 0 `@raw_input` entry point and `outputs` for a
 * `@raw_output` one: their felts are passed through unencoded, so there is
 * nothing to decode. Sierra functions always declare both.
 */
export type AbiFunction =
	| {
			kind: "function" | "l1_handler";
			name: string;
			inputs: AbiParam[] | null;
			outputs: AbiType[] | null;
			stateMutability: "external" | "view";
			/** The interface that declares the function, or null for a top-level entry. */
			interface: string | null;
	  }
	| {
			kind: "constructor";
			name: string;
			inputs: AbiParam[] | null;
			interface: null;
	  };

export type AbiEventField =
	| { name: string; kind: "key" | "data"; type: AbiType }
	/** `event` is the name of another entry in `Abi.events`. A flat field always points to an enum event. */
	| { name: string; kind: "nested" | "flat"; event: string };

export type AbiEvent =
	| { kind: "struct"; name: string; members: AbiEventField[] }
	| { kind: "enum"; name: string; variants: AbiEventField[] }
	/**
	 * Cairo 0, 1.0 and 1.1 event: a name and its inputs, without field kinds. The
	 * selector of the name is the only key and every input goes to data.
	 */
	| { kind: "legacy"; name: string; inputs: AbiParam[] };

export interface AbiStruct {
	name: string;
	members: AbiParam[];
}

export interface AbiEnum {
	name: string;
	variants: AbiParam[];
}

export interface AbiInterface {
	name: string;
	/** Names of the functions it declares, each one an entry in `Abi.functions`. */
	functions: string[];
}

export interface AbiImpl {
	name: string;
	interfaceName: string;
}

/** A parsed Sierra or Cairo 0 ABI. Every map keeps the order in which entries appear in the ABI. */
export interface Abi {
	/** Functions, L1 handlers and the constructor, including those declared inside interfaces, keyed by name. */
	functions: ReadonlyMap<string, AbiFunction>;
	events: ReadonlyMap<string, AbiEvent>;
	/**
	 * Cairo 0 only: event names the ABI declares more than once, with the number
	 * of declarations. These names are absent from `events`. A Cairo 0 event is
	 * keyed by the selector of its name alone, so the declarations share one
	 * selector and nothing in an emitted event tells which one it follows. Always
	 * empty for a Sierra ABI, which rejects a repeated event name.
	 */
	ambiguousEvents: ReadonlyMap<string, number>;
	structs: ReadonlyMap<string, AbiStruct>;
	enums: ReadonlyMap<string, AbiEnum>;
	interfaces: ReadonlyMap<string, AbiInterface>;
	impls: ReadonlyMap<string, AbiImpl>;
}

/**
 * Parses the ABI of a class returned by `starknet_getClass` or
 * `starknet_getClassAt`: a Sierra class, whose `abi` is a JSON string, or a
 * Cairo 0 class, whose `abi` is an array (see `parseCairo0Abi`). A Cairo 0
 * class may have no `abi` at all, which is a `DecodeError`.
 */
export function parseClassAbi(contractClass: unknown): Abi {
	const cls = asObject(contractClass, "contract class");
	if (isCairo0Class(cls)) {
		if (cls.abi === undefined || cls.abi === null) {
			throw new DecodeError("Cairo 0 class has no abi");
		}
		return parseCairo0Abi(asArray(cls.abi, "Cairo 0 class abi"));
	}
	if (!("sierra_program" in cls)) {
		throw new DecodeError("contract class has no sierra_program");
	}
	return parseAbi(asString(cls.abi, "contract class abi"));
}

/** True for a Cairo 0 (deprecated) class: it carries a `program` and no `sierra_program`. */
export function isCairo0Class(contractClass: unknown): boolean {
	return (
		typeof contractClass === "object" &&
		contractClass !== null &&
		"program" in contractClass &&
		!("sierra_program" in contractClass)
	);
}

/**
 * True when the ABI declares a Cairo 0 `__default__` entry point with raw
 * input, which forwards every selector the class does not declare to another
 * class, as proxies do. Calls and events of such a contract may belong to that
 * other class, the implementation, which the class registry resolves per block.
 */
export function hasDefaultEntryPoint(abi: Abi): boolean {
	const fallback = abi.functions.get("__default__");
	return fallback?.kind === "function" && fallback.inputs === null;
}

/** Parses a Sierra ABI, either as the JSON string stored in the class or as the decoded array. */
export function parseAbi(abi: string | readonly unknown[]): Abi {
	let entries: unknown = abi;
	if (typeof abi === "string") {
		if (abi === "") return new AbiBuilder([]).build();
		try {
			entries = JSON.parse(abi);
		} catch {
			throw new DecodeError("abi is not valid JSON");
		}
	}
	return new AbiBuilder(asArray(entries, "abi")).build();
}

export type Entry = Record<string, unknown>;

const ENTRY_TYPES = new Set([
	"function",
	"l1_handler",
	"constructor",
	"event",
	"struct",
	"enum",
	"interface",
	"impl",
]);

class AbiBuilder {
	private readonly functions = new Map<string, AbiFunction>();
	private readonly events = new Map<string, AbiEvent>();
	private readonly structs = new Map<string, AbiStruct>();
	private readonly enums = new Map<string, AbiEnum>();
	private readonly interfaces = new Map<string, AbiInterface>();
	private readonly impls = new Map<string, AbiImpl>();
	private readonly typeKinds = new Map<string, "struct" | "enum">();
	private readonly eventEntries = new Map<string, Entry>();

	constructor(private readonly entries: readonly unknown[]) {}

	build(): Abi {
		const items = this.entries.map((item) => asObject(item, "abi entry"));
		for (const item of items) this.declare(item);
		for (const item of items) this.define(item);
		this.checkReferences();
		return {
			functions: this.functions,
			events: this.events,
			ambiguousEvents: new Map(),
			structs: this.structs,
			enums: this.enums,
			interfaces: this.interfaces,
			impls: this.impls,
		};
	}

	/** First pass: registers type and event names so definitions can reference each other in any order. */
	private declare(item: Entry): void {
		const type = entryType(item);
		if (!ENTRY_TYPES.has(type)) {
			throw new DecodeError(`unknown abi entry type ${type}`);
		}
		if (type !== "struct" && type !== "enum" && type !== "event") return;
		const name = entryName(item);
		if (type === "event") {
			if (this.eventEntries.has(name)) duplicate("event", name);
			this.eventEntries.set(name, item);
			return;
		}
		if (this.typeKinds.has(name)) duplicate("type", name);
		this.typeKinds.set(name, type);
	}

	private define(item: Entry): void {
		const type = entryType(item);
		const name = entryName(item);
		switch (type) {
			case "function":
			case "l1_handler":
			case "constructor":
				this.addFunction(item, null);
				return;
			case "struct":
				this.structs.set(name, {
					name,
					members: this.params(item.members, `struct ${name} members`),
				});
				return;
			case "enum":
				this.enums.set(name, {
					name,
					variants: this.params(item.variants, `enum ${name} variants`),
				});
				return;
			case "event":
				this.events.set(name, this.event(item, name));
				return;
			case "interface":
				this.addInterface(item, name);
				return;
			case "impl":
				if (this.impls.has(name)) duplicate("impl", name);
				this.impls.set(name, {
					name,
					interfaceName: asString(
						item.interface_name,
						`impl ${name} interface_name`,
					),
				});
				return;
		}
	}

	private addInterface(item: Entry, name: string): void {
		if (this.interfaces.has(name)) duplicate("interface", name);
		const functions: string[] = [];
		for (const raw of asArray(item.items, `interface ${name} items`)) {
			const inner = asObject(raw, `interface ${name} item`);
			const type = entryType(inner);
			if (type !== "function" && type !== "l1_handler") {
				throw new DecodeError(
					`interface ${name} contains a ${type} entry, expected functions only`,
				);
			}
			functions.push(this.addFunction(inner, name));
		}
		this.interfaces.set(name, { name, functions });
	}

	private addFunction(item: Entry, iface: string | null): string {
		const type = entryType(item);
		const name = entryName(item);
		if (this.functions.has(name)) duplicate("function", name);
		const inputs = this.params(item.inputs, `${type} ${name} inputs`);
		if (type === "constructor") {
			this.functions.set(name, {
				kind: "constructor",
				name,
				inputs,
				interface: null,
			});
			return name;
		}
		const outputs = asArray(item.outputs, `${type} ${name} outputs`).map(
			(output) =>
				this.type(
					asObject(output, `${type} ${name} output`).type,
					`${type} ${name} output`,
				),
		);
		const stateMutability = item.state_mutability;
		if (stateMutability !== "external" && stateMutability !== "view") {
			throw new DecodeError(
				`${type} ${name} has invalid state_mutability ${JSON.stringify(stateMutability)}`,
			);
		}
		this.functions.set(name, {
			kind: type === "l1_handler" ? "l1_handler" : "function",
			name,
			inputs,
			outputs,
			stateMutability,
			interface: iface,
		});
		return name;
	}

	private event(item: Entry, name: string): AbiEvent {
		if ("inputs" in item && !("kind" in item)) {
			return {
				kind: "legacy",
				name,
				inputs: this.params(item.inputs, `event ${name} inputs`),
			};
		}
		switch (item.kind) {
			case "struct":
				return {
					kind: "struct",
					name,
					members: this.eventFields(item.members, `event ${name} members`),
				};
			case "enum":
				return {
					kind: "enum",
					name,
					variants: this.eventFields(item.variants, `event ${name} variants`),
				};
			default:
				throw new DecodeError(
					`event ${name} has invalid kind ${JSON.stringify(item.kind)}`,
				);
		}
	}

	private eventFields(value: unknown, context: string): AbiEventField[] {
		return asArray(value, context).map((raw) => {
			const field = asObject(raw, context);
			const name = asString(field.name, `${context} name`);
			const typeName = asString(field.type, `${context} ${name} type`);
			const kind = field.kind;
			switch (kind) {
				case "key":
				case "data":
					return {
						name,
						kind,
						type: this.type(typeName, `${context} ${name}`),
					};
				case "nested":
				case "flat": {
					const target = this.eventEntries.get(typeName);
					if (target === undefined) {
						throw new DecodeError(
							`${context} ${name} references unknown event ${typeName}`,
						);
					}
					if (kind === "flat" && target.kind !== "enum") {
						throw new DecodeError(
							`${context} ${name} is flat but ${typeName} is not an enum event`,
						);
					}
					return { name, kind, event: typeName };
				}
				default:
					throw new DecodeError(
						`${context} ${name} has invalid kind ${JSON.stringify(kind)}`,
					);
			}
		});
	}

	private params(value: unknown, context: string): AbiParam[] {
		return asArray(value, context).map((raw) => {
			const param = asObject(raw, context);
			const name = asString(param.name, `${context} name`);
			return { name, type: this.type(param.type, `${context} ${name}`) };
		});
	}

	private type(value: unknown, context: string): AbiType {
		return parseTypeName(
			asString(value, `${context} type`),
			(name) => this.typeKinds.get(name) ?? null,
		);
	}

	private checkReferences(): void {
		for (const impl of this.impls.values()) {
			if (!this.interfaces.has(impl.interfaceName)) {
				throw new DecodeError(
					`impl ${impl.name} references unknown interface ${impl.interfaceName}`,
				);
			}
		}
		const kinds = new Set([...this.events.values()].map((e) => e.kind));
		if (kinds.has("legacy") && kinds.size > 1) {
			throw new DecodeError("abi mixes Cairo 1.0 events with later events");
		}
	}
}

function entryType(item: Entry): string {
	return asString(item.type, "abi entry type");
}

function entryName(item: Entry): string {
	return asString(item.name, `${entryType(item)} name`);
}

export function duplicate(what: string, name: string): never {
	throw new DecodeError(`duplicate ${what} ${name}`);
}

export function asObject(value: unknown, context: string): Entry {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new DecodeError(`${context} must be an object`);
	}
	return value as Entry;
}

export function asArray(value: unknown, context: string): readonly unknown[] {
	if (!Array.isArray(value)) {
		throw new DecodeError(`${context} must be an array`);
	}
	return value;
}

export function asString(value: unknown, context: string): string {
	if (typeof value !== "string") {
		throw new DecodeError(`${context} must be a string`);
	}
	return value;
}
