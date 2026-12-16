import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { promoteToL1 } from "./finality";
import {
	cairo0Events,
	cairo0Header,
	cairo0Registry,
	ethEvents,
	ethHeader,
	ethRegistry,
	fixtureCache,
	strkEvents,
	strkHeaders,
	strkRegistry,
} from "./fixtures/mainnet";
import { writeEvents } from "./parquet";
import { documentedQueries } from "./queries";
import { decodeEvents, type EventRow, encodeDecoded, utcDate } from "./rows";
import { datasetFiles } from "./serve";

const readme = await Bun.file(new URL("../README.md", import.meta.url)).text();
const queries = documentedQueries(readme);

function sql(name: string): string {
	const query = queries.get(name);
	if (query === undefined) throw new Error(`README has no query ${name}`);
	return query;
}

const STRK =
	"0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const ETH = "0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
const DAI = "0xda114221cb83fa859dbdb4c44beeaa0bb37c7537ad5ae66fe5e0efd20e6eb3";
const STRK_FILE = `date=2026-04-20/contract_address=${STRK}/8987784-8987786.parquet`;
const DAI_FILE = `date=2023-05-21/contract_address=${DAI}/60000-60000.parquet`;
const ETH_60000_FILE = `date=2023-05-21/contract_address=${ETH}/60000-60000.parquet`;

const cache = fixtureCache();
/** STRK blocks 8987784 to 8987786: 7 ok, 20 ambiguous_class, 4 ok. */
const strkRows = await decodeEvents({
	headers: strkHeaders,
	events: strkEvents,
	registry: strkRegistry(),
	cache,
});
/** ETH block 2678, tx 0x4c20b6b8...7210: one governor_nominated. */
const ethRows = await decodeEvents({
	headers: [ethHeader],
	events: ethEvents,
	registry: ethRegistry,
	cache,
});
/** DAI and ETH of block 60000, tx 0x659efd2d...39c5: Approval and Transfer, two Transfers. */
const cairo0Rows = await decodeEvents({
	headers: [cairo0Header],
	events: cairo0Events,
	registry: cairo0Registry(),
	cache,
});
const mainnetRows = [...ethRows, ...cairo0Rows, ...strkRows];

const SYNTHETIC_TIMESTAMP = 1_700_000_000;

/**
 * A synthetic row, for values no recorded mainnet event holds. `decoded` comes from
 * `encodeDecoded`, so it has the exact form the decoder writes.
 */
function syntheticRow(
	contractAddress: string,
	blockNumber: number,
	eventIndex: number,
	fields: Record<string, bigint>,
	timestamp = SYNTHETIC_TIMESTAMP,
): EventRow {
	return {
		blockNumber,
		blockHash: "0x1",
		blockTimestamp: timestamp,
		date: utcDate(timestamp),
		transactionHash: "0x2",
		transactionIndex: 0,
		eventIndex,
		contractAddress,
		classHash: "0x3",
		implementationClassHash: null,
		eventName: "Synthetic",
		eventPath: [],
		keys: ["0x4"],
		data: [],
		decoded: encodeDecoded(fields),
		decodeStatus: "ok",
		decodeError: null,
	};
}

const I128_MIN = -(2n ** 127n);
const I128_MAX = 2n ** 127n - 1n;
const values = [2n ** 128n - 1n, 2n ** 128n, 2n ** 256n - 1n];
const deltas = [I128_MIN, -1n, 0n, I128_MAX];
const syntheticRows = [
	...values.map((value, index) => syntheticRow("0x1234", 1, index, { value })),
	...deltas.map((delta, index) => syntheticRow("0x5678", 2, index, { delta })),
];

let root: string;
const instances: DuckDBInstance[] = [];

/** A database whose relative paths resolve in `directory`, with the documented view opened. */
async function open(directory: string) {
	const instance = await DuckDBInstance.create(":memory:");
	instances.push(instance);
	const connection = await instance.connect();
	await connection.run(`SET file_search_path = '${directory}'`);
	await connection.run(sql("open"));
	return async (query: string) =>
		(await connection.runAndReadAll(query)).getRowObjectsJson();
}

/**
 * Synthetic rows of STRK and DAI one day after their mainnet rows, and of ETH on the STRK date,
 * so that dropping either the date or the contract filter of a query changes which files it reads.
 */
const neighbourRows = [
	syntheticRow(STRK, 9000000, 0, { value: 1n }, Date.UTC(2026, 3, 21) / 1000),
	syntheticRow(DAI, 60001, 0, { value: 1n }, Date.UTC(2023, 4, 22) / 1000),
	syntheticRow(ETH, 9000000, 1, { value: 1n }, Date.UTC(2026, 3, 20) / 1000),
];
const STRK_NEIGHBOUR_FILE = `date=2026-04-21/contract_address=${STRK}/60001-9000000.parquet`;
const ETH_NEIGHBOUR_FILE = `date=2026-04-20/contract_address=${ETH}/60001-9000000.parquet`;
const DAI_NEIGHBOUR_FILE = `date=2023-05-22/contract_address=${DAI}/60001-9000000.parquet`;

let mainnet: Awaited<ReturnType<typeof open>>;
let synthetic: Awaited<ReturnType<typeof open>>;
let neighbours: Awaited<ReturnType<typeof open>>;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "atalaya-queries-"));
	const data = join(root, "mainnet", "data");
	await writeEvents(data, { fromBlock: 8987784, toBlock: 8987786 }, strkRows);
	await writeEvents(data, { fromBlock: 2678, toBlock: 2678 }, ethRows);
	await writeEvents(data, { fromBlock: 60000, toBlock: 60000 }, cairo0Rows);
	const withNeighbours = join(root, "neighbours", "data");
	await writeEvents(
		withNeighbours,
		{ fromBlock: 8987784, toBlock: 8987786 },
		strkRows,
	);
	await writeEvents(
		withNeighbours,
		{ fromBlock: 2678, toBlock: 2678 },
		ethRows,
	);
	await writeEvents(
		withNeighbours,
		{ fromBlock: 60000, toBlock: 60000 },
		cairo0Rows,
	);
	await writeEvents(
		withNeighbours,
		{ fromBlock: 60001, toBlock: 9000000 },
		neighbourRows,
	);
	await writeEvents(
		join(root, "synthetic", "data"),
		{ fromBlock: 1, toBlock: 2 },
		syntheticRows,
	);
	mainnet = await open(join(root, "mainnet"));
	synthetic = await open(join(root, "synthetic"));
	neighbours = await open(join(root, "neighbours"));
});

afterAll(async () => {
	for (const instance of instances) instance.closeSync();
	await rm(root, { recursive: true, force: true });
});

const position = (row: EventRow) => ({
	block_number: String(row.blockNumber),
	transaction_index: row.transactionIndex,
	event_index: row.eventIndex,
});

const field = (row: EventRow, name: string): string | null =>
	row.decoded === null ? null : (JSON.parse(row.decoded)[name] ?? null);

const valueRows = (rows: EventRow[]) =>
	rows.filter(
		(row) => row.decodeStatus === "ok" && field(row, "value") !== null,
	);

const strkTransfers = strkRows.filter(
	(row) => row.decodeStatus === "ok" && row.eventPath?.at(-1) === "Transfer",
);

test("every sql block of the README is named and tested", () => {
	expect([...queries.keys()]).toEqual([
		"open",
		"status",
		"transfers",
		"values",
		"try-cast",
		"limbs",
		"sums",
		"signed",
		"pruning",
		"finality",
		"browser",
	]);
});

describe("documentedQueries", () => {
	test("refuses an sql block without a name", () => {
		expect(() =>
			documentedQueries(
				"<!-- query: a -->\n```sql\nSELECT 1;\n```\n\n```sql\nSELECT 2;\n```\n",
			),
		).toThrow("1 sql blocks have no <!-- query: name --> line");
	});

	test("refuses a name used twice", () => {
		expect(() =>
			documentedQueries(
				"<!-- query: a -->\n```sql\nSELECT 1;\n```\n<!-- query: a -->\n```sql\nSELECT 2;\n```\n",
			),
		).toThrow("query a is documented twice");
	});
});

describe("open", () => {
	test("pins contract_address to VARCHAR where a plain glob reads BIGINT", async () => {
		expect(
			await synthetic(
				"SELECT DISTINCT contract_address, typeof(contract_address) AS type FROM read_parquet('data/**/*.parquet') ORDER BY ALL",
			),
		).toEqual([
			{ contract_address: "4660", type: "BIGINT" },
			{ contract_address: "22136", type: "BIGINT" },
		]);
		expect(
			await synthetic(
				"SELECT DISTINCT contract_address, typeof(contract_address) AS type, date FROM events ORDER BY ALL",
			),
		).toEqual([
			{ contract_address: "0x1234", type: "VARCHAR", date: "2023-11-14" },
			{ contract_address: "0x5678", type: "VARCHAR", date: "2023-11-14" },
		]);
	});

	test("reads every mainnet row", async () => {
		expect(
			await mainnet(
				"SELECT block_number, transaction_index, event_index, contract_address, decoded FROM events ORDER BY block_number, transaction_index, event_index",
			),
		).toEqual(
			mainnetRows.map((row) => ({
				...position(row),
				contract_address: row.contractAddress,
				decoded: row.decoded,
			})),
		);
	});
});

test("status counts every decode status per contract", async () => {
	expect(await mainnet(sql("status"))).toEqual([
		{ contract_address: STRK, decode_status: "ambiguous_class", events: "20" },
		{ contract_address: STRK, decode_status: "ok", events: "11" },
		{ contract_address: ETH, decode_status: "ok", events: "3" },
		{ contract_address: DAI, decode_status: "ok", events: "2" },
	]);
});

test("transfers extracts the fields and casts the amount of the 11 decoded STRK transfers", async () => {
	expect(strkTransfers).toHaveLength(11);
	expect(await mainnet(sql("transfers"))).toEqual(
		strkTransfers.map((row) => ({
			...position(row),
			sender: field(row, "from"),
			recipient: field(row, "to"),
			amount: BigInt(field(row, "value") ?? "").toString(),
		})),
	);
});

describe("values wider than 128 bits", () => {
	test("values casts every mainnet value, and fails on 2^128 instead of returning a wrong value", async () => {
		expect(await mainnet(sql("values"))).toEqual(
			valueRows(mainnetRows).map((row) => ({
				...position(row),
				value: BigInt(field(row, "value") ?? "").toString(),
			})),
		);
		await expect(synthetic(sql("values"))).rejects.toThrow(
			"Conversion Error: Could not convert string '0x100000000000000000000000000000000' to UINT128",
		);
	});

	test("try-cast shows TRY_CAST dropping the two values above 2^128 - 1", async () => {
		expect(await synthetic(sql("try-cast"))).toEqual([
			{ events: "3", counted: "1" },
		]);
		expect(
			await synthetic(
				"SELECT TRY_CAST(decoded->>'$.value' AS UHUGEINT) AS value FROM events WHERE contract_address = '0x1234' ORDER BY event_index",
			),
		).toEqual([
			{ value: (2n ** 128n - 1n).toString() },
			{ value: null },
			{ value: null },
		]);
		expect(await mainnet(sql("try-cast"))).toEqual([
			{ events: "15", counted: "15" },
		]);
	});

	test("limbs splits every value exactly, up to 2^256 - 1", async () => {
		const limbs = (value: bigint) => ({
			high: (value >> 128n).toString(),
			low: (value & (2n ** 128n - 1n)).toString(),
		});
		expect(await synthetic(sql("limbs"))).toEqual(
			values.map((value, index) => ({
				block_number: "1",
				transaction_index: 0,
				event_index: index,
				...limbs(value),
			})),
		);
		expect(await mainnet(sql("limbs"))).toEqual(
			valueRows(mainnetRows).map((row) => ({
				...position(row),
				...limbs(BigInt(field(row, "value") ?? "")),
			})),
		);
	});
});

test("sums: the UHUGEINT sum rounds to a DOUBLE, the HUGEINT sum is exact", async () => {
	const exact = strkTransfers.reduce(
		(total, row) => total + BigInt(field(row, "value") ?? ""),
		0n,
	);
	expect(exact).toBe(6214180117545665094n);
	expect(await mainnet(sql("sums"))).toEqual([
		{ rounded: 6214180117545665000, exact: "6214180117545665094" },
	]);
	expect(BigInt(6214180117545665000)).toBe(6214180117545664512n);
	expect(
		await mainnet(
			`SELECT typeof(rounded) AS rounded, typeof(exact) AS exact FROM (${sql("sums").replace(/;$/, "")})`,
		),
	).toEqual([{ rounded: "DOUBLE", exact: "HUGEINT" }]);
});

describe("signed", () => {
	test("reads -2^127, -1, 0 and 2^127 - 1 exactly", async () => {
		expect(await synthetic(sql("signed"))).toEqual(
			deltas.map((delta, index) => ({
				block_number: "2",
				transaction_index: 0,
				event_index: index,
				delta: delta.toString(),
			})),
		);
	});

	for (const [delta, error] of [
		[
			I128_MIN - 1n,
			"Conversion Error: Type UINT128 with value 170141183460469231731687303715884105728 can't be cast because the value is out of range for the destination type INT128",
		],
		[
			I128_MAX + 1n,
			"Conversion Error: Could not convert string '0x80000000000000000000000000000000' to INT128",
		],
	] as const) {
		test(`fails on ${delta}, outside i128`, async () => {
			const directory = await mkdtemp(join(root, "signed-"));
			await writeEvents(join(directory, "data"), { fromBlock: 3, toBlock: 3 }, [
				syntheticRow("0x5678", 3, 0, { delta }),
			]);
			const query = await open(directory);
			await expect(query(sql("signed"))).rejects.toThrow(error);
		});
	}
});

/** The plan text of an `EXPLAIN ANALYZE` result. */
const plan = (rows: Record<string, unknown>[]) =>
	rows.map((row) => String(row.explain_value)).join("\n");

test("pruning reads only the DAI file of 2023-05-21, not ETH on that date nor DAI on the next", async () => {
	expect(
		await neighbours(
			"SELECT DISTINCT date, contract_address FROM events ORDER BY ALL",
		),
	).toEqual([
		{ date: "2022-06-13", contract_address: ETH },
		{ date: "2023-05-21", contract_address: ETH },
		{ date: "2023-05-21", contract_address: DAI },
		{ date: "2023-05-22", contract_address: DAI },
		{ date: "2026-04-20", contract_address: STRK },
		{ date: "2026-04-20", contract_address: ETH },
		{ date: "2026-04-21", contract_address: STRK },
	]);
	const text = plan(await neighbours(sql("pruning")));
	expect(text).toContain("Scanning Files: 1/7");
	expect(text).toContain(DAI_FILE);
	expect(text).not.toContain(ETH_60000_FILE);
	expect(text).not.toContain(DAI_NEIGHBOUR_FILE);
});

test("browser reads the STRK rows of 2026-04-20 from a list of files and prunes the other six", async () => {
	const directory = join(root, "neighbours", "data");
	const files = await datasetFiles(directory);
	expect(files).toHaveLength(7);
	expect(files).toContain(STRK_NEIGHBOUR_FILE);
	const instance = await DuckDBInstance.create(":memory:");
	instances.push(instance);
	const query = await instance.connect();
	await query.run(
		`SET VARIABLE files = [${files.map((file) => `'${join(directory, file)}'`).join(", ")}]`,
	);
	expect(
		(await query.runAndReadAll(sql("browser"))).getRowObjectsJson(),
	).toEqual(
		strkRows.map((row) => ({
			...position(row),
			decode_status: row.decodeStatus,
			value: field(row, "value"),
		})),
	);
	const text = plan(
		(
			await query.runAndReadAll(`EXPLAIN ANALYZE ${sql("browser")}`)
		).getRowObjectsJson(),
	);
	expect(text).toContain("Scanning Files: 1/7");
	expect(text).toContain(STRK_FILE);
	expect(text).not.toContain(STRK_NEIGHBOUR_FILE);
	expect(text).not.toContain(ETH_NEIGHBOUR_FILE);
});

test("finality: the query needs finality.json, and follows each promotion", async () => {
	const directory = join(root, "finality");
	const data = join(directory, "data");
	await writeEvents(data, { fromBlock: 8987784, toBlock: 8987786 }, strkRows);
	const query = await open(directory);
	await expect(query(sql("finality"))).rejects.toThrow(
		'No files found that match the pattern "data/finality.json"',
	);
	await promoteToL1(data, 8987785);
	expect(await query(sql("finality"))).toEqual([
		{ block_number: "8987784", events: "7" },
		{ block_number: "8987785", events: "20" },
	]);
	await promoteToL1(data, 8987786);
	expect(await query(sql("finality"))).toEqual([
		{ block_number: "8987784", events: "7" },
		{ block_number: "8987785", events: "20" },
		{ block_number: "8987786", events: "4" },
	]);
});
