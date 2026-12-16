import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StorageError } from "./events";
import { acceptedOnL1, promoteToL1 } from "./finality";
import {
	fixtureCache,
	strkEvents,
	strkHeaders,
	strkRegistry,
} from "./fixtures/mainnet";
import { writeEvents } from "./parquet";
import { decodeEvents } from "./rows";

let directory: string;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "atalaya-finality-"));
});

afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

const finality = () => join(directory, "finality.json");

describe("acceptedOnL1", () => {
	test("is undefined when nothing was promoted", async () => {
		expect(await acceptedOnL1(directory)).toBeUndefined();
		expect(await acceptedOnL1(join(directory, "missing"))).toBeUndefined();
	});

	test("rejects a file without a valid block", async () => {
		for (const text of [
			"{}",
			'{"accepted_on_l1": -1}',
			'{"accepted_on_l1": "5"}',
		]) {
			await writeFile(finality(), text);
			await expect(acceptedOnL1(directory)).rejects.toThrow(
				new StorageError("finality.json has no valid accepted_on_l1"),
			);
		}
	});
});

describe("promoteToL1", () => {
	test("records the block, and moves it forward only", async () => {
		await promoteToL1(directory, 8987785);
		expect(await acceptedOnL1(directory)).toBe(8987785);
		expect(await readFile(finality(), "utf8")).toBe(
			'{"accepted_on_l1":8987785}\n',
		);
		await promoteToL1(directory, 8987785);
		await promoteToL1(directory, 8987786);
		expect(await acceptedOnL1(directory)).toBe(8987786);
		await expect(promoteToL1(directory, 8987785)).rejects.toThrow(
			new StorageError(
				"cannot lower accepted_on_l1 from block 8987786 to block 8987785",
			),
		);
		expect(await acceptedOnL1(directory)).toBe(8987786);
		expect(await readdir(directory)).toEqual(["finality.json"]);
	});

	test("refuses a block that is not a non-negative integer", async () => {
		for (const block of [-1, 1.5, Number.NaN]) {
			await expect(promoteToL1(directory, block)).rejects.toThrow(
				new StorageError(`invalid block number ${block}`),
			);
		}
		expect(await acceptedOnL1(directory)).toBeUndefined();
	});

	test("rewrites no Parquet file", async () => {
		const rows = await decodeEvents({
			headers: strkHeaders,
			events: strkEvents,
			registry: strkRegistry(),
			cache: fixtureCache(),
		});
		const [path] = await writeEvents(
			directory,
			{ fromBlock: 8987784, toBlock: 8987786 },
			rows,
		);
		if (path === undefined) throw new Error("nothing written");
		const before = await stat(path);
		await promoteToL1(directory, 8987786);
		const after = await stat(path);
		expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
	});
});
