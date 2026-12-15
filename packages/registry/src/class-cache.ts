import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getClass, type RpcClient, RpcError, toFelt } from "@atalaya/decoder";

const FORMAT_VERSION = 1;

export interface ClassCacheOptions {
	/** Where entries are stored. Created on the first write if missing. */
	directory: string;
	client: RpcClient;
}

export interface ClassCache {
	/**
	 * Returns the class with this hash as `starknet_getClass` returned it, Sierra or Cairo 0. A hit
	 * reads it from disk; a miss, or an entry that fails its integrity check, fetches it once and
	 * stores it. Concurrent calls for the same hash share one lookup.
	 *
	 * A miss fetches at `"latest"`: a class hash fixes the class content and a declared class is
	 * never removed, so `latest` serves every class, even on nodes that prune old blocks.
	 *
	 * Rejects on an RPC error, on a result that is not an object, on a read error other than a
	 * missing entry, and on a failed write after a successful fetch. Nothing is stored when it rejects.
	 */
	get(classHash: string): Promise<unknown>;
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/**
 * Parses an entry: a JSON header line with the class hash and the SHA-256 of the body, then the
 * body. Returns undefined for anything that fails a check, so the class is refetched.
 */
function parseEntry(text: string, key: string): { value: unknown } | undefined {
	const newline = text.indexOf("\n");
	if (newline === -1) return undefined;
	const body = text.slice(newline + 1);
	let header: unknown;
	try {
		header = JSON.parse(text.slice(0, newline));
	} catch {
		return undefined;
	}
	if (typeof header !== "object" || header === null) return undefined;
	const {
		version,
		classHash,
		sha256: checksum,
	} = header as Record<string, unknown>;
	if (
		version !== FORMAT_VERSION ||
		classHash !== key ||
		checksum !== sha256(body)
	) {
		return undefined;
	}
	try {
		return { value: JSON.parse(body) };
	} catch {
		return undefined;
	}
}

/**
 * A cache of contract classes on disk, keyed by class hash, in front of `starknet_getClass`.
 * Entries are written to a temporary file and renamed, and verified on every read, so a crash or
 * a damaged file leads to a refetch rather than a wrong class.
 */
export function createClassCache(options: ClassCacheOptions): ClassCache {
	const { directory, client } = options;
	const inFlight = new Map<string, Promise<unknown>>();

	async function read(path: string, key: string) {
		let text: string;
		try {
			text = await readFile(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		return parseEntry(text, key);
	}

	async function write(path: string, key: string, value: unknown) {
		const body = JSON.stringify(value);
		const header = JSON.stringify({
			version: FORMAT_VERSION,
			classHash: key,
			sha256: sha256(body),
		});
		await mkdir(directory, { recursive: true });
		const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, `${header}\n${body}`);
			await rename(temporary, path);
		} catch (error) {
			await rm(temporary, { force: true });
			throw error;
		}
	}

	async function load(key: string): Promise<unknown> {
		const path = join(directory, `${key}.json`);
		const entry = await read(path, key);
		if (entry !== undefined) return entry.value;
		const value = await getClass(client, key, "latest");
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			throw new RpcError(`starknet_getClass returned no class for ${key}`);
		}
		await write(path, key, value);
		return value;
	}

	return {
		async get(classHash) {
			const key = `0x${toFelt(classHash).toString(16)}`;
			let pending = inFlight.get(key);
			if (pending === undefined) {
				pending = load(key).finally(() => inFlight.delete(key));
				inFlight.set(key, pending);
			}
			return pending;
		},
	};
}
