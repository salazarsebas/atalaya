import {
	type Abi,
	type AbiFunction,
	hasDefaultEntryPoint,
	isCairo0Class,
	parseClassAbi,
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
	/**
	 * ABI name of the called function, or null when the target ABI is unavailable or the target
	 * is a Cairo 0 proxy that forwards the selector to an implementation whose ABI is not given.
	 */
	function: string | null;
	/**
	 * Decoded arguments keyed by input name, or null when `function` is null or the function
	 * takes its calldata raw (Cairo 0 `@raw_input`).
	 */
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
 * `starknet_getClassAt` for the sender at the block of the transaction.
 *
 * A Cairo 0 class is `legacy` when it declares `__execute__(call_array_len,
 * call_array: CallArray*, calldata_len, calldata: felt*)`, `CallArray` being
 * four felts. A Cairo 0 class without `__execute__` but with a raw
 * `__default__` is an account proxy: its layout is the one of
 * `implementationClass`, the class it forwards to at that block, when given.
 * Without it the proxy is assumed `legacy`, as Cairo 0 accounts are: this
 * function is only meant for transaction senders.
 *
 * A Sierra class is `current` when it declares `__execute__` with a single
 * `Array<Call>` or `Span<Call>` input, `Call` being a struct of a
 * `ContractAddress`, a `felt252` and an `Array<felt252>` or `Span<felt252>`.
 *
 * Throws `DecodeError` for any other account.
 */
export function executeLayout(
	accountClass: unknown,
	implementationClass?: unknown,
): ExecuteLayout {
	const cairo0 = isCairo0Class(accountClass);
	const abi = parseClassAbi(accountClass);
	const execute = abi.functions.get("__execute__");
	if (cairo0 && execute === undefined && hasDefaultEntryPoint(abi)) {
		return implementationClass === undefined
			? "legacy"
			: executeLayout(implementationClass);
	}
	if (execute === undefined || execute.kind !== "function") {
		throw new DecodeError("account class has no __execute__ function");
	}
	const inputs = execute.inputs ?? [];
	if (cairo0) {
		const [callArray, calldata] = inputs;
		if (
			inputs.length !== 2 ||
			callArray?.type.kind !== "array" ||
			!isCallArray(abi, callArray.type.element) ||
			calldata?.type.kind !== "array" ||
			!isPrimitive(calldata.type.element, "felt252")
		) {
			throw new DecodeError(
				"Cairo 0 account __execute__ does not take (call_array: CallArray*, calldata: felt*)",
			);
		}
		return "legacy";
	}
	const [input] = inputs;
	if (
		inputs.length !== 1 ||
		input?.type.kind !== "array" ||
		!isCall(abi, input.type.element)
	) {
		throw new DecodeError(
			"account __execute__ does not take a single Array<Call> or Span<Call>",
		);
	}
	return "current";
}

/** A Cairo 0 call array entry: `(to, selector, data_offset, data_len)`, four felts. */
function isCallArray(abi: Abi, type: AbiType): boolean {
	if (type.kind !== "struct") return false;
	const members = abi.structs.get(type.name)?.members;
	return (
		members?.length === 4 &&
		members.every((member) => isPrimitive(member.type, "felt252"))
	);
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
 * block. When the selector matches no function of a Cairo 0 proxy (see
 * `hasDefaultEntryPoint`), the call is decoded with `implementation`, the ABI
 * of the class the proxy forwards to at that block, and kept with its raw
 * felts when that is null or not given. An implementation that is itself a
 * proxy is not followed further. The call is also returned raw when the ABI is
 * null and, with its function name, when the function takes raw input.
 * Throws `UnknownFunctionError` when the selector matches no external or view
 * function of any other ABI and `DecodeError` when the felts do not fit its
 * inputs exactly.
 */
export function decodeCall(
	abi: Abi | null,
	call: RawCall,
	implementation: Abi | null = null,
): DecodedCall {
	if (abi === null) return { ...call, function: null, inputs: null };
	const fn = functionBySelector(abi, call.selector);
	if (fn === undefined) {
		if (hasDefaultEntryPoint(abi)) {
			return decodeCall(implementation, call);
		}
		throw new UnknownFunctionError(call.selector);
	}
	if (fn.inputs === null) return { ...call, function: fn.name, inputs: null };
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
 * Splits an account `__execute__` calldata and decodes every call with
 * `decodeCall`. `abiOf` returns the ABI of a target at the block of the
 * transaction; when it returns null, that call keeps its raw felts and the
 * others are still decoded. `implementationOf` returns the ABI of the class a
 * Cairo 0 proxy target forwards to at that block, and is only called for a
 * selector the proxy does not declare. Errors of `abiOf`, `implementationOf`
 * and `decodeCall` propagate.
 */
export function decodeExecute(
	calldata: readonly (string | bigint)[],
	layout: ExecuteLayout,
	abiOf: (to: bigint) => Abi | null,
	implementationOf: (to: bigint) => Abi | null = () => null,
): DecodedCall[] {
	return splitExecuteCalldata(calldata, layout).map((call) => {
		const abi = abiOf(call.to);
		return decodeCall(
			abi,
			call,
			abi !== null &&
				hasDefaultEntryPoint(abi) &&
				functionBySelector(abi, call.selector) === undefined
				? implementationOf(call.to)
				: null,
		);
	});
}
