import { readdir } from "node:fs/promises";
import { join, sep } from "node:path";
import { documentedQueries } from "./queries";

const PAGE = new URL("../examples/browser.html", import.meta.url);
const README = new URL("../README.md", import.meta.url);
const PARQUET = /\.parquet$/;

/** The `*.parquet` files under `directory`, as relative paths with `/`, in string order. */
export async function datasetFiles(directory: string): Promise<string[]> {
	const entries = await readdir(directory, { recursive: true });
	return entries
		.filter((entry) => PARQUET.test(entry))
		.map((entry) => entry.split(sep).join("/"))
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The `browser` query of the storage README, the SQL the example page runs. */
export async function browserQuery(): Promise<string> {
	const query = documentedQueries(await Bun.file(README).text()).get("browser");
	if (query === undefined) throw new Error("README has no browser query");
	return query;
}

const text = (body: string, type: string) =>
	new Response(body, { headers: { "Content-Type": type } });

/**
 * Serves the DuckDB-WASM example page and the dataset in `directory` on `127.0.0.1` only:
 *
 * - `/`: the page, `examples/browser.html`;
 * - `/files.json`: the Parquet files, as `datasetFiles` lists them;
 * - `/query.sql`: the `browser` query of the README;
 * - `/data/<file>`: a file of that list, with range requests. Any other path is a 404.
 */
export function serveDataset(directory: string, port = 0) {
	return Bun.serve({
		hostname: "127.0.0.1",
		port,
		async fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname === "/") {
				return new Response(Bun.file(PAGE), {
					headers: { "Content-Type": "text/html; charset=utf-8" },
				});
			}
			if (pathname === "/files.json") {
				return text(
					JSON.stringify(await datasetFiles(directory)),
					"application/json",
				);
			}
			if (pathname === "/query.sql") {
				return text(await browserQuery(), "application/sql; charset=utf-8");
			}
			if (pathname.startsWith("/data/")) {
				let file: string;
				try {
					file = decodeURIComponent(pathname.slice("/data/".length));
				} catch {
					return new Response("not found", { status: 404 });
				}
				if ((await datasetFiles(directory)).includes(file)) {
					return new Response(Bun.file(join(directory, file)), {
						headers: { "Content-Type": "application/vnd.apache.parquet" },
					});
				}
			}
			return new Response("not found", { status: 404 });
		},
	});
}

if (import.meta.main) {
	const [directory, port] = process.argv.slice(2);
	if (directory === undefined) {
		console.error(
			"usage: bun packages/storage/src/serve.ts <dataset directory> [port]",
		);
		process.exit(1);
	}
	const server = serveDataset(
		directory,
		port === undefined ? 8000 : Number(port),
	);
	console.log(`serving ${directory} at ${server.url}`);
}
