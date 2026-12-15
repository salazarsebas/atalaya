import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRpcClient, DecodeError, RpcError } from "@atalaya/decoder";
import { createClassCache } from "./class-cache";

/**
 * The STRK token class, read with `starknet_getClassAt` on contract
 * 0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d at mainnet block 19559000.
 */
const strkClass = (await Bun.file(
	new URL("../../decoder/src/fixtures/strk-token.json", import.meta.url),
).json()) as { classHash: string };
const STRK = strkClass.classHash;
const STRK_PADDED = `0x0${STRK.slice(2)}`;

/** Shape only: the keys of a Cairo 0 `starknet_getClass` result, with placeholder content. */
const CAIRO_0 = "0xabc";
const cairo0Class = {
	program: "H4sIAAAAAAAA/w==",
	entry_points_by_type: { CONSTRUCTOR: [], EXTERNAL: [], L1_HANDLER: [] },
	abi: [{ type: "function", name: "transfer", inputs: [], outputs: [] }],
};

const classes: Record<string, unknown> = {
	[STRK]: strkClass,
	[CAIRO_0]: cairo0Class,
};

type Reply = (classHash: string) => unknown;

/** A fetch stub for `starknet_getClass` that records the params of each request. */
function stubRpc(reply: Reply = (hash) => classes[hash]) {
	const requests: unknown[][] = [];
	const fetch = async (_url: string, init: RequestInit) => {
		const body = JSON.parse(String(init.body)) as {
			id: number;
			params: unknown[];
		};
		requests.push(body.params);
		const result = reply(body.params[1] as string);
		const message =
			result instanceof RpcError
				? { error: { code: 28, message: result.message } }
				: { result };
		return new Response(
			JSON.stringify({ jsonrpc: "2.0", id: body.id, ...message }),
		);
	};
	return { client: createRpcClient("http://rpc.test", { fetch }), requests };
}

let directory: string;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "atalaya-class-cache-"));
});

afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

const entryPath = (hash: string) => join(directory, `${hash}.json`);

describe("createClassCache", () => {
	test("a miss fetches once at latest and a hit makes no request", async () => {
		const { client, requests } = stubRpc();
		const cache = createClassCache({ directory, client });
		expect(await cache.get(STRK)).toEqual(strkClass);
		expect(await cache.get(STRK)).toEqual(strkClass);
		expect(requests).toEqual([["latest", STRK]]);
		expect(await readdir(directory)).toEqual([`${STRK}.json`]);
	});

	test("padded and unpadded hashes share one entry", async () => {
		const { client, requests } = stubRpc();
		const cache = createClassCache({ directory, client });
		expect(await cache.get(STRK_PADDED)).toEqual(strkClass);
		expect(await cache.get(STRK.toUpperCase().replace("0X", "0x"))).toEqual(
			strkClass,
		);
		expect(requests).toEqual([["latest", STRK]]);
		expect(await readdir(directory)).toEqual([`${STRK}.json`]);
	});

	test("entries survive a restart", async () => {
		const first = stubRpc();
		await createClassCache({ directory, client: first.client }).get(STRK);
		const second = stubRpc();
		const restarted = createClassCache({ directory, client: second.client });
		expect(await restarted.get(STRK)).toEqual(strkClass);
		expect(second.requests).toEqual([]);
	});

	test("stores Sierra and Cairo 0 classes as returned", async () => {
		await createClassCache({ directory, client: stubRpc().client }).get(
			CAIRO_0,
		);
		const { client, requests } = stubRpc();
		const cache = createClassCache({ directory, client });
		expect(await cache.get(CAIRO_0)).toEqual(cairo0Class);
		expect(requests).toEqual([]);
	});

	test("creates a missing nested directory", async () => {
		const nested = join(directory, "a", "b");
		const cache = createClassCache({
			directory: nested,
			client: stubRpc().client,
		});
		await cache.get(STRK);
		expect(await readdir(nested)).toEqual([`${STRK}.json`]);
	});

	test("concurrent misses for one hash share one request", async () => {
		const { client, requests } = stubRpc();
		const cache = createClassCache({ directory, client });
		const [a, b] = await Promise.all([cache.get(STRK), cache.get(STRK_PADDED)]);
		expect(a).toEqual(strkClass);
		expect(b).toEqual(strkClass);
		expect(requests).toHaveLength(1);
	});

	describe("corrupt entries are refetched and rewritten", () => {
		const corruptions: [string, (entry: string) => string][] = [
			["a truncated body", (entry) => entry.slice(0, entry.length - 100)],
			[
				"a changed digit that still parses",
				(entry) => entry.replace('"0.1.0"', '"0.1.1"'),
			],
			["an empty file", () => ""],
			["garbage instead of a header", (entry) => `garbage\n${entry}`],
			["no header line", (entry) => entry.slice(entry.indexOf("\n") + 1)],
			[
				"an unknown format version",
				(entry) => entry.replace('"version":1', '"version":2'),
			],
		];

		for (const [name, corrupt] of corruptions) {
			test(name, async () => {
				await createClassCache({ directory, client: stubRpc().client }).get(
					STRK,
				);
				const entry = await readFile(entryPath(STRK), "utf8");
				const damaged = corrupt(entry);
				expect(damaged).not.toBe(entry);
				await writeFile(entryPath(STRK), damaged);

				const { client, requests } = stubRpc();
				const cache = createClassCache({ directory, client });
				expect(await cache.get(STRK)).toEqual(strkClass);
				expect(requests).toEqual([["latest", STRK]]);
				expect(await readFile(entryPath(STRK), "utf8")).toBe(entry);

				const after = stubRpc();
				await createClassCache({ directory, client: after.client }).get(STRK);
				expect(after.requests).toEqual([]);
			});
		}

		test("a checksummed body that is not JSON", async () => {
			const body = "{";
			const sha256 = new Bun.CryptoHasher("sha256").update(body).digest("hex");
			await writeFile(
				entryPath(STRK),
				`${JSON.stringify({ version: 1, classHash: STRK, sha256 })}\n${body}`,
			);
			const { client, requests } = stubRpc();
			const cache = createClassCache({ directory, client });
			expect(await cache.get(STRK)).toEqual(strkClass);
			expect(requests).toEqual([["latest", STRK]]);
		});

		test("an entry stored under another class hash", async () => {
			await createClassCache({ directory, client: stubRpc().client }).get(
				CAIRO_0,
			);
			await writeFile(
				entryPath(STRK),
				await readFile(entryPath(CAIRO_0), "utf8"),
			);
			const { client, requests } = stubRpc();
			const cache = createClassCache({ directory, client });
			expect(await cache.get(STRK)).toEqual(strkClass);
			expect(requests).toEqual([["latest", STRK]]);
		});
	});

	test("an RPC error rejects, stores nothing and is not cached", async () => {
		let fail = true;
		const { client, requests } = stubRpc((hash) =>
			fail ? new RpcError("Class hash not found") : classes[hash],
		);
		const cache = createClassCache({ directory, client });
		await expect(cache.get(STRK)).rejects.toThrow(
			"starknet_getClass failed: Class hash not found",
		);
		expect(await readdir(directory)).toEqual([]);
		fail = false;
		expect(await cache.get(STRK)).toEqual(strkClass);
		expect(requests).toHaveLength(2);
	});

	for (const [name, result] of [
		["null", null],
		["an array", []],
	] as const) {
		test(`rejects ${name} as a class`, async () => {
			const { client } = stubRpc(() => result);
			const cache = createClassCache({ directory, client });
			const promise = cache.get(STRK);
			await expect(promise).rejects.toBeInstanceOf(RpcError);
			await expect(promise).rejects.toThrow(
				`starknet_getClass returned no class for ${STRK}`,
			);
			expect(await readdir(directory)).toEqual([]);
		});
	}

	test("rejects an invalid hash without a request", async () => {
		const { client, requests } = stubRpc();
		const cache = createClassCache({ directory, client });
		await expect(cache.get("0xnot-a-felt")).rejects.toBeInstanceOf(DecodeError);
		expect(requests).toEqual([]);
	});

	test("throws read errors other than a missing entry", async () => {
		await mkdir(entryPath(STRK));
		const { client, requests } = stubRpc();
		const cache = createClassCache({ directory, client });
		await expect(cache.get(STRK)).rejects.toMatchObject({ code: "EISDIR" });
		expect(requests).toEqual([]);
	});

	test("a failed rename rejects and removes the temporary file", async () => {
		const { client } = stubRpc((hash) => {
			mkdirSync(join(entryPath(hash), "occupied"), {
				recursive: true,
			});
			return classes[hash];
		});
		const cache = createClassCache({ directory, client });
		await expect(cache.get(STRK)).rejects.toThrow();
		expect(await readdir(directory)).toEqual([`${STRK}.json`]);
	});
});
