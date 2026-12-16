import { gunzipSync } from "node:zlib";
import { DecodeError, selector } from "@atalaya/decoder";

/**
 * The storage variables that known Cairo 0 proxy families keep their implementation in, keyed by
 * name. A storage variable without arguments lives at `sn_keccak(name)`.
 *
 * - `class_hash`: StarkGate proxy (starkware-libs/starkgate-contracts,
 *   `upgradability_proxy/proxy_impl.cairo`), a class hash.
 * - `impl_address`: the StarkGate proxy before `library_call` (ETH, class 0xd0e18374...da3), a
 *   contract address. Its source is not public; the name comes from the compiled class.
 * - `Proxy_implementation_hash`: OpenZeppelin Cairo 0 proxy from v0.2.0, a class hash.
 * - `Proxy_implementation_address`: OpenZeppelin v0.1.0, a contract address, and Braavos, which
 *   keeps the name but stores a class hash.
 * - `_implementation`: Argent, a contract address up to v0.2.0 and a class hash from v0.2.3.
 *
 * The name alone does not tell an address from a class hash: the forwarding syscall does.
 */
export const PROXY_SLOTS: ReadonlyMap<string, bigint> = new Map(
	[
		"class_hash",
		"impl_address",
		"Proxy_implementation_hash",
		"Proxy_implementation_address",
		"_implementation",
	].map((name) => [name, selector(name)]),
);

const SLOT_KEYS = new Set(PROXY_SLOTS.values());

/** True when `key` is the storage key of a known proxy implementation slot. */
export function isProxySlot(key: bigint): boolean {
	return SLOT_KEYS.has(key);
}

/**
 * Where a Cairo 0 proxy keeps its implementation and what the stored felt is: a class hash when it
 * forwards with `library_call`, a contract address when it forwards with `delegate_call`.
 */
export interface ProxyLayout {
	storageVar: string;
	slot: bigint;
	target: "class_hash" | "contract_address";
}

const SYSCALLS = "starkware.starknet.common.syscalls";

function program(contractClass: unknown): Record<string, unknown> {
	const encoded = (contractClass as { program?: unknown }).program;
	if (typeof encoded !== "string") {
		throw new DecodeError("Cairo 0 class has no program");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(
			gunzipSync(Buffer.from(encoded, "base64")).toString("utf8"),
		);
	} catch {
		throw new DecodeError("Cairo 0 program is not base64 gzip JSON");
	}
	const identifiers = (parsed as { identifiers?: unknown } | null)?.identifiers;
	if (typeof identifiers !== "object" || identifiers === null) {
		throw new DecodeError("Cairo 0 program has no identifiers");
	}
	return identifiers as Record<string, unknown>;
}

const kindOf = (identifier: unknown) =>
	(identifier as { type?: unknown } | null)?.type;

/**
 * Reads the proxy layout of a Cairo 0 class (`starknet_getClass` result, with its base64 gzip
 * program) from the compiled program:
 *
 * - exactly one known implementation storage variable (see `PROXY_SLOTS`) must be declared,
 *   matched by name under any module path, and only once;
 * - exactly one of `delegate_call` and `library_call` must be imported into the main module,
 *   the one that defines `__default__`.
 *
 * Returns undefined when either does not hold, so the class is not a proxy of a known family and
 * nothing is guessed. Throws `DecodeError` when the program cannot be read.
 */
export function proxyLayout(contractClass: unknown): ProxyLayout | undefined {
	const identifiers = program(contractClass);
	const vars: string[] = [];
	const syscalls = new Set<string>();
	for (const [name, identifier] of Object.entries(identifiers)) {
		if (name.endsWith(".addr") && kindOf(identifier) === "function") {
			const storageVar = name.slice(0, -".addr".length).split(".").at(-1);
			if (storageVar !== undefined && PROXY_SLOTS.has(storageVar)) {
				vars.push(storageVar);
			}
		}
		if (name.startsWith("__main__.") && kindOf(identifier) === "alias") {
			const destination = (identifier as { destination?: unknown }).destination;
			if (
				destination === `${SYSCALLS}.library_call` ||
				destination === `${SYSCALLS}.delegate_call`
			) {
				syscalls.add(destination);
			}
		}
	}
	const [storageVar] = vars;
	const [syscall] = syscalls;
	if (vars.length !== 1 || syscalls.size !== 1 || storageVar === undefined) {
		return undefined;
	}
	return {
		storageVar,
		slot: PROXY_SLOTS.get(storageVar) as bigint,
		target:
			syscall === `${SYSCALLS}.library_call`
				? "class_hash"
				: "contract_address",
	};
}
