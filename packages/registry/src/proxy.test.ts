import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { DecodeError } from "@atalaya/decoder";
import { PROXY_SLOTS, proxyLayout } from "./proxy";

/**
 * One proxy of each known family at mainnet block 60000: its class, the storage var that holds
 * the implementation, `starknet_getStorageAt` of that slot and the result of the proxy's own
 * getter. See the source note in the fixture.
 */
const { families } = (await Bun.file(
	new URL("./fixtures/mainnet-proxies.json", import.meta.url),
).json()) as {
	families: Record<
		string,
		{
			address: string;
			classHash: string;
			storageVar: string;
			slot: string;
			storage: string;
			getterResult: string;
			class: unknown;
		}
	>;
};

/** A Cairo 0 class whose program has only these identifiers. */
function syntheticClass(identifiers: Record<string, unknown>) {
	const program = JSON.stringify({ identifiers });
	return {
		program: gzipSync(Buffer.from(program)).toString("base64"),
		entry_points_by_type: {},
		abi: [],
	};
}
const storageVar = (path: string) => ({
	[`${path}.addr`]: { type: "function" },
});
const imported = (name: string, module = "__main__") => ({
	[`${module}.${name}`]: {
		type: "alias",
		destination: `starkware.starknet.common.syscalls.${name}`,
	},
});

describe("proxyLayout on mainnet proxies (block 60000)", () => {
	const expected = {
		starkgate: ["class_hash", "class_hash"],
		starkgateLegacy: ["impl_address", "contract_address"],
		openzeppelin: ["Proxy_implementation_hash", "class_hash"],
		argent: ["_implementation", "class_hash"],
		braavos: ["Proxy_implementation_address", "class_hash"],
	} as const;

	for (const [family, [name, target]] of Object.entries(expected)) {
		test(`${family}: ${name} holds a ${target}, the value its getter returns`, () => {
			const recorded = families[family];
			if (recorded === undefined) throw new Error(`no ${family} fixture`);
			const slot = PROXY_SLOTS.get(name) as bigint;
			expect(proxyLayout(recorded.class)).toEqual({
				storageVar: name,
				slot,
				target,
			});
			expect(recorded.storageVar).toBe(name);
			expect(BigInt(recorded.slot)).toBe(slot);
			expect(BigInt(recorded.storage)).toBe(BigInt(recorded.getterResult));
		});
	}
});

describe("proxyLayout", () => {
	const main = imported("library_call");

	test("matches a storage var by name under any module path", () => {
		expect(
			proxyLayout(
				syntheticClass({
					...storageVar("some.module.Proxy_implementation_hash"),
					...main,
				}),
			),
		).toEqual({
			storageVar: "Proxy_implementation_hash",
			slot: PROXY_SLOTS.get("Proxy_implementation_hash") as bigint,
			target: "class_hash",
		});
	});

	test("is undefined without a known storage var, or with a name that only ends like one", () => {
		expect(proxyLayout(syntheticClass({ ...main }))).toBeUndefined();
		expect(
			proxyLayout(
				syntheticClass({ ...storageVar("a.my_class_hash"), ...main }),
			),
		).toBeUndefined();
	});

	test("is undefined when two known storage vars are declared", () => {
		expect(
			proxyLayout(
				syntheticClass({
					...storageVar("a.class_hash"),
					...storageVar("a._implementation"),
					...main,
				}),
			),
		).toBeUndefined();
	});

	test("is undefined when the same storage var is declared under two module paths", () => {
		expect(
			proxyLayout(
				syntheticClass({
					...storageVar("a._implementation"),
					...storageVar("b._implementation"),
					...main,
				}),
			),
		).toBeUndefined();
	});

	test("is undefined when the main module imports both forwarding syscalls", () => {
		expect(
			proxyLayout(
				syntheticClass({
					...storageVar("a.class_hash"),
					...main,
					...imported("delegate_call"),
				}),
			),
		).toBeUndefined();
	});

	test("reads the syscall from the main module only", () => {
		expect(
			proxyLayout(
				syntheticClass({
					...storageVar("a.class_hash"),
					...imported("library_call", "a.library"),
				}),
			),
		).toBeUndefined();
		expect(
			proxyLayout(
				syntheticClass({
					...storageVar("a.impl_address"),
					...imported("library_call", "a.library"),
					...imported("delegate_call"),
				}),
			),
		).toMatchObject({ target: "contract_address" });
	});

	test("rejects a class whose program cannot be read", () => {
		expect(() => proxyLayout({ abi: [] })).toThrow(DecodeError);
		expect(() => proxyLayout({ program: "not gzip" })).toThrow(
			"Cairo 0 program is not base64 gzip JSON",
		);
		expect(() =>
			proxyLayout({
				program: gzipSync(Buffer.from("{}")).toString("base64"),
			}),
		).toThrow("Cairo 0 program has no identifiers");
	});
});
