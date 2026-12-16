import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cairo0Events,
	cairo0Header,
	cairo0Registry,
	ethEvents,
	ethHeader,
	ethRegistry,
	fixtureCache,
} from "./fixtures/mainnet";
import { writeEvents } from "./parquet";
import { documentedQueries } from "./queries";
import { decodeEvents } from "./rows";
import { browserQuery, datasetFiles, serveDataset } from "./serve";

const ETH = "0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
const DAI = "0xda114221cb83fa859dbdb4c44beeaa0bb37c7537ad5ae66fe5e0efd20e6eb3";
const FILES = [
	`date=2022-06-13/contract_address=${ETH}/2678-2678.parquet`,
	`date=2023-05-21/contract_address=${ETH}/60000-60000.parquet`,
	`date=2023-05-21/contract_address=${DAI}/60000-60000.parquet`,
];

let directory: string;
let server: ReturnType<typeof serveDataset>;

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "atalaya-serve-"));
	const cache = fixtureCache();
	/** Block 60000, tx 0x659efd2d...39c5, written first so the files are not created in order. */
	await writeEvents(
		directory,
		{ fromBlock: 60000, toBlock: 60000 },
		await decodeEvents({
			headers: [cairo0Header],
			events: cairo0Events,
			registry: cairo0Registry(),
			cache,
		}),
	);
	/** Block 2678, tx 0x4c20b6b8...7210. */
	await writeEvents(
		directory,
		{ fromBlock: 2678, toBlock: 2678 },
		await decodeEvents({
			headers: [ethHeader],
			events: ethEvents,
			registry: ethRegistry,
			cache,
		}),
	);
	await writeFile(join(directory, "notes.txt"), "not a dataset file");
	server = serveDataset(directory);
});

afterAll(async () => {
	await server.stop(true);
	await rm(directory, { recursive: true, force: true });
});

const url = (path: string) => new URL(path, server.url);

/** The status line of a request sent as raw bytes, so no client normalizes its path first. */
function rawStatus(path: string): Promise<number> {
	return new Promise((resolve, reject) => {
		const socket = connect(Number(server.port), "127.0.0.1", () => {
			socket.write(
				`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
			);
		});
		let response = "";
		socket.on("data", (chunk) => {
			response += chunk.toString("latin1");
		});
		socket.on("end", () => {
			const status = /^HTTP\/1\.1 (\d{3})/.exec(response);
			if (status?.[1] === undefined) reject(new Error(response));
			else resolve(Number(status[1]));
		});
		socket.on("error", reject);
	});
}

test("datasetFiles lists the Parquet files in string order", async () => {
	expect(await datasetFiles(directory)).toEqual(FILES);
});

test("listens on 127.0.0.1 only", () => {
	expect(server.hostname).toBe("127.0.0.1");
});

test("serves the page as html", async () => {
	const response = await fetch(url("/"));
	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
	expect(await response.text()).toBe(
		await Bun.file(new URL("../examples/browser.html", import.meta.url)).text(),
	);
});

test("serves the file list as json", async () => {
	const response = await fetch(url("/files.json"));
	expect(response.headers.get("content-type")).toBe("application/json");
	expect(await response.json()).toEqual(FILES);
});

test("serves the browser query of the README as sql", async () => {
	const readme = await Bun.file(
		new URL("../README.md", import.meta.url),
	).text();
	const query = documentedQueries(readme).get("browser");
	expect(query).toContain("getvariable('files')");
	expect(await browserQuery()).toBe(query as string);
	const response = await fetch(url("/query.sql"));
	expect(response.headers.get("content-type")).toBe(
		"application/sql; charset=utf-8",
	);
	expect(await response.text()).toBe(query as string);
});

test("serves a listed file with range requests", async () => {
	const [file] = FILES;
	const bytes = new Uint8Array(
		await Bun.file(join(directory, file as string)).arrayBuffer(),
	);
	const whole = await fetch(url(`/data/${file}`));
	expect(whole.status).toBe(200);
	expect(whole.headers.get("content-type")).toBe(
		"application/vnd.apache.parquet",
	);
	expect(new Uint8Array(await whole.arrayBuffer())).toEqual(bytes);
	const part = await fetch(url(`/data/${file}`), {
		headers: { Range: "bytes=4-11" },
	});
	expect(part.status).toBe(206);
	expect(part.headers.get("content-range")).toBe(`bytes 4-11/${bytes.length}`);
	expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.slice(4, 12));
});

describe("refuses every path that is not a listed file", () => {
	const absolute = () => join(directory, FILES[0] as string);
	for (const [name, path] of [
		["a file of the directory that is not Parquet", () => "/data/notes.txt"],
		["dot segments", () => "/data/../../package.json"],
		["encoded dot segments", () => "/data/%2e%2e/%2e%2e/package.json"],
		["an encoded slash", () => "/data/..%2F..%2Fpackage.json"],
		[
			"an encoded absolute path",
			() => `/data/${encodeURIComponent("/etc/hosts")}`,
		],
		["an absolute path", () => `/data/${absolute()}`],
		[
			"an encoded absolute path into the dataset",
			() => `/data/${encodeURIComponent(absolute())}`,
		],
		["a malformed escape", () => "/data/%E0%A4%A"],
		["an unknown route", () => "/README.md"],
	] as const) {
		test(name, async () => {
			expect(await rawStatus(path())).toBe(404);
		});
	}
});
