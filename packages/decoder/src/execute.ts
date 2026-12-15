import {
	type Abi,
	type AbiFunction,
	isCairo0Class,
	parseClassAbi,
	UnsupportedClassError,
} from "./abi";
import type { AbiType } from "./abi-type";
import { DecodeError, toFelt } from "./felt";
import { selector } from "./selector";
import { type DecodedStruct, decodeValue, FeltReader } from "./serde";

/**
 * How an account serializes its calls in `__execute__` calldata. `legacy` is
 * the Cairo 0 `(call_array_len, call_array, calldata_len, calldata)`, where
 * each call array entry is `(to, selector, data_offset, data_len)` into the
 * shared calldata. `current` is the Cairo 1 `Array<Call>`, where each call is
 * `(to, selector, calldata_len, calldata...)`.
 */
export type ExecuteLayout = "legacy" | "current";

/** One call of a multicall, as the account dispatches it. */
export interface RawCall {
	to: bigint;
	selector: bigint;
	calldata: bigint[];
}

export interface DecodedCall extends RawCall {
	/** ABI name of the called function, or null when the target ABI is unavailable. */
	function: string | null;
	/** Decoded arguments keyed by input name, or null when the target ABI is unavailable. */
	inputs: DecodedStruct | null;
}

/** Thrown when a call selector matches no function of the target ABI. */
export class UnknownFunctionError extends DecodeError {
	override name = "UnknownFunctionError";

	constructor(readonly selector: bigint) {
		super(`selector 0x${selector.toString(16)} matches no function in the abi`);
	}
}

const U32_LIMIT = 2n ** 32n;
const ADDRESS_LIMIT = 2n ** 251n;

/**
 * The `__execute__` layout of an account class, as returned by
 * `starknet_getClassAt` for the sender at the block of the transaction. Cairo
 * 0 classes use the legacy layout; their ABI is not checked because most of
 * them are proxies. Sierra classes must declare `__execute__` with a single
 * `Array<Call>` or `Span<Call>` input, `Call` being a struct of a
 * `ContractAddress`, a `felt252` and an `Array<felt252>` or `Span<felt252>`.
 * Throws `DecodeError` for any other account.
 */
export function executeLayout(accountClass: unknown): ExecuteLayout {
	if (isCairo0Class(accountClass)) return "legacy";
	const abi = parseClassAbi(accountClass);
	const execute = abi.functions.get("__execute__");
	if (execute === undefined || execute.kind !== "function") {
		throw new DecodeError("account class has no __execute__ function");
	}
	const [input] = execute.inputs;
	if (
		execute.inputs.length !== 1 ||
		input?.type.kind !== "array" ||
		!isCall(abi, input.type.element)
	) {
		throw new DecodeError(
			"account __execute__ does not take a single Array<Call> or Span<Call>",
		);
	}
	return "current";
}

function isCall(abi: Abi, type: AbiType): boolean {
	if (type.kind !== "struct") return false;
	const members = abi.structs.get(type.name)?.members.map((m) => m.type);
	if (members?.length !== 3) return false;
	const [to, selector, calldata] = members;
	return (
		isPrimitive(to, "contract_address") &&
		isPrimitive(selector, "felt252") &&
		calldata?.kind === "array" &&
		isPrimitive(calldata.element, "felt252")
	);
}

function isPrimitive(type: AbiType | undefined, name: string): boolean {
	return type?.kind === "primitive" && type.name === name;
}

/**
 * Splits the calldata of an account `__execute__` into its calls. The layout
 * is never guessed: take it from the account class with `executeLayout`.
 * Throws `DecodeError` when the felts do not fit the layout exactly.
 */
export function splitExecuteCalldata(
	calldata: readonly (string | bigint)[],
	layout: ExecuteLayout,
): RawCall[] {
	const reader = new FeltReader(calldata.map(toFelt), "calldata");
	const calls =
		layout === "legacy" ? splitLegacy(reader) : splitCurrent(reader);
	reader.expectEnd();
	return calls;
}

function splitCurrent(reader: FeltReader): RawCall[] {
	return Array.from({ length: readLength(reader, "call count") }, () => {
		const to = reader.next();
		if (to >= ADDRESS_LIMIT) {
			throw new DecodeError(
				`call target ${to} does not fit in contract_address`,
			);
		}
		const selector = reader.next();
		const length = readLength(reader, "call calldata length");
		return {
			to,
			selector,
			calldata: Array.from({ length }, () => reader.next()),
		};
	});
}

function splitLegacy(reader: FeltReader): RawCall[] {
	const entries = Array.from(
		{ length: readLength(reader, "call_array_len") },
		() => ({
			to: reader.next(),
			selector: reader.next(),
			offset: reader.next(),
			length: reader.next(),
		}),
	);
	const total = readLength(reader, "calldata_len");
	const data = Array.from({ length: total }, () => reader.next());
	return entries.map(({ to, selector, offset, length }, index) => {
		if (offset + length > BigInt(total)) {
			throw new DecodeError(
				`call ${index} reads calldata [${offset}, ${offset + length}) past calldata_len ${total}`,
			);
		}
		return {
			to,
			selector,
			calldata: data.slice(Number(offset), Number(offset + length)),
		};
	});
}

function readLength(reader: FeltReader, what: string): number {
	const length = reader.next();
	if (length >= U32_LIMIT || length > BigInt(reader.remaining)) {
		throw new DecodeError(
			`${what} ${length} exceeds the ${reader.remaining} felts left`,
		);
	}
	return Number(length);
}

const functionIndexes = new WeakMap<Abi, Map<bigint, AbiFunction>>();

function functionBySelector(abi: Abi, key: bigint): AbiFunction | undefined {
	let index = functionIndexes.get(abi);
	if (index === undefined) {
		index = new Map(
			[...abi.functions.values()]
				.filter((fn) => fn.kind === "function")
				.map((fn) => [selector(fn.name), fn]),
		);
		functionIndexes.set(abi, index);
	}
	return index.get(key);
}

/**
 * Decodes the arguments of one call with the ABI of the target class at that
 * block. With a null ABI the call is returned with its raw felts. Throws
 * `UnknownFunctionError` when the selector matches no external or view
 * function and `DecodeError` when the felts do not fit its inputs exactly.
 */
export function decodeCall(abi: Abi | null, call: RawCall): DecodedCall {
	if (abi === null) return { ...call, function: null, inputs: null };
	const fn = functionBySelector(abi, call.selector);
	if (fn === undefined) throw new UnknownFunctionError(call.selector);
	const reader = new FeltReader(call.calldata, "calldata");
	const inputs = Object.fromEntries(
		fn.inputs.map((param) => [
			param.name,
			withContext(`${fn.name} input ${param.name}`, () =>
				decodeValue(abi, param.type, reader),
			),
		]),
	);
	withContext(fn.name, () => reader.expectEnd());
	return { ...call, function: fn.name, inputs };
}

function withContext<T>(context: string, decode: () => T): T {
	try {
		return decode();
	} catch (error) {
		if (error instanceof DecodeError) {
			throw new DecodeError(`${context}: ${error.message}`);
		}
		throw error;
	}
}

/**
 * Splits an account `__execute__` calldata and decodes every call. `abiOf`
 * returns the ABI of a target at the block of the transaction; when it returns
 * null or throws `UnsupportedClassError` (a Cairo 0 target), that call keeps
 * its raw felts and the others are still decoded. Any other error propagates.
 */
export function decodeExecute(
	calldata: readonly (string | bigint)[],
	layout: ExecuteLayout,
	abiOf: (to: bigint) => Abi | null,
): DecodedCall[] {
	return splitExecuteCalldata(calldata, layout).map((call) =>
		decodeCall(targetAbi(abiOf, call.to), call),
	);
}

function targetAbi(abiOf: (to: bigint) => Abi | null, to: bigint): Abi | null {
	try {
		return abiOf(to);
	} catch (error) {
		if (error instanceof UnsupportedClassError) return null;
		throw error;
	}
}
