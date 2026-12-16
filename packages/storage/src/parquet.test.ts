import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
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
import { DuckDBInstance } from "@duckdb/node-api";
import { type BlockHeader, StorageError } from "./events";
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
import { rewindEvents, writeEvents } from "./parquet";
import { decodeEvents, type EventRow, utcDate } from "./rows";

const STRK =
	"0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const ETH = "0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
const ETH_PROXY_CLASS =
	"0xd0e183745e9dae3e4e78a8ffedcce0903fc4900beace4e0abf192d4c202da3";
const STARKGATE_ERC20 =
	"0x2760f25d5a4fb2bdde5f561fd0b44a3dee78c28903577d37d669939d97036a0";
const DAI = "0xda114221cb83fa859dbdb4c44beeaa0bb37c7537ad5ae66fe5e0efd20e6eb3";
const DAI_CLASS =
	"0x1cb96b938da26c060d5fd807eef8b580c49490926393a5eeb408a89f84b9b46";
const STRK_RANGE = { fromBlock: 8987784, toBlock: 8987786 };
const STRK_FILE = `date=2026-04-20/contract_address=${STRK}/8987784-8987786.parquet`;
const ETH_FILE = `date=2022-06-13/contract_address=${ETH}/2678-2678.parquet`;

/** STRK rows of blocks 8987784 to 8987786: 7 ok, 20 ambiguous_class, 4 ok. */
const strkRows = await decodeEvents({
	headers: strkHeaders,
	events: strkEvents,
	registry: strkRegistry(),
	cache: fixtureCache(),
});
/** The ETH row of block 2678, ok: governor_nominated, declared by the ETH proxy itself. */
const ethRows = await decodeEvents({
	headers: [ethHeader],
	events: ethEvents,
	registry: ethRegistry,
	cache: fixtureCache(),
});

const duckdb = await DuckDBInstance.create(":memory:");
const connection = await duckdb.connect();
await connection.run("SET TimeZone = 'UTC'");

afterAll(() => {
	connection.closeSync();
	duckdb.closeSync();
});

async function query(sql: string) {
	return (await connection.runAndReadAll(sql)).getRowObjectsJson();
}

let directory: string;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "atalaya-storage-"));
});

afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

const glob = () => `read_parquet('${directory}/**/*.parquet')`;

async function files() {
	const entries = await readdir(directory, { recursive: true });
	return entries.filter((entry) => /\.(parquet|tmp)$/.test(entry)).sort();
}

async function writeFixtures() {
	await writeEvents(directory, STRK_RANGE, strkRows);
	await writeEvents(directory, { fromBlock: 2678, toBlock: 2678 }, ethRows);
}

/** A row as DuckDB returns it, in the column order of the dataset. */
const expected = (row: EventRow) => ({
	block_number: String(row.blockNumber),
	block_hash: row.blockHash,
	block_timestamp: new Date(row.blockTimestamp * 1000)
		.toISOString()
		.replace("T", " ")
		.replace(".000Z", "+00"),
	date: row.date,
	transaction_hash: row.transactionHash,
	transaction_index: row.transactionIndex,
	event_index: row.eventIndex,
	contract_address: row.contractAddress,
	class_hash: row.classHash,
	implementation_class_hash: row.implementationClassHash,
	event_name: row.eventName,
	event_path: row.eventPath,
	keys: row.keys,
	data: row.data,
	decoded: row.decoded,
	decode_status: row.decodeStatus,
	decode_error: row.decodeError,
});

describe("writeEvents", () => {
	test("writes one file per UTC date and contract", async () => {
		expect(await writeEvents(directory, STRK_RANGE, strkRows)).toEqual([
			join(directory, STRK_FILE),
		]);
		await writeEvents(directory, { fromBlock: 2678, toBlock: 2678 }, ethRows);
		expect(await files()).toEqual([ETH_FILE, STRK_FILE]);
	});

	test("a plain read_parquet glob gives the schema, with addresses as VARCHAR", async () => {
		await writeFixtures();
		const schema = await query(`DESCRIBE SELECT * FROM ${glob()}`);
		expect(
			schema.map(({ column_name, column_type }) => [column_name, column_type]),
		).toEqual([
			["block_number", "BIGINT"],
			["block_hash", "VARCHAR"],
			["block_timestamp", "TIMESTAMP WITH TIME ZONE"],
			["date", "DATE"],
			["transaction_hash", "VARCHAR"],
			["transaction_index", "INTEGER"],
			["event_index", "INTEGER"],
			["contract_address", "VARCHAR"],
			["class_hash", "VARCHAR"],
			["implementation_class_hash", "VARCHAR"],
			["event_name", "VARCHAR"],
			["event_path", "VARCHAR[]"],
			["keys", "VARCHAR[]"],
			["data", "VARCHAR[]"],
			["decoded", "JSON"],
			["decode_status", "VARCHAR"],
			["decode_error", "VARCHAR"],
		]);
	});

	test("reads back every row exactly with SQL", async () => {
		await writeFixtures();
		const rows = await query(
			`SELECT * FROM ${glob()} ORDER BY block_number, transaction_index, event_index`,
		);
		expect(rows).toEqual([...ethRows, ...strkRows].map(expected));
		expect(rows[1]).toEqual({
			block_number: "8987784",
			block_hash:
				"0x6307714ce0cc81818828c867681f3c1f5c6d331ea3b0b9414693500b31f5883",
			block_timestamp: "2026-04-20 16:37:56+00",
			date: "2026-04-20",
			transaction_hash:
				"0x66a0fdc016e1e1cffdbdd0a92ef2dcc1b6a2ea2f78cb594e454179cef0f3330",
			transaction_index: 0,
			event_index: 13,
			contract_address: STRK,
			class_hash:
				"0x4ad3c1dc8413453db314497945b6903e1c766495a1e60492d44da9c2a986e4b",
			implementation_class_hash: null,
			event_name: "src::strk::erc20_lockable::ERC20Lockable::Transfer",
			event_path: ["Transfer"],
			keys: [
				"0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9",
			],
			data: [
				"0x3948411581286e31be9b1786f2c3cf0085b906e1b55a2bf52ec4c1ff99ace10",
				"0x1176a1bd84444c89232ec27754698e5d2e7e1a7f1539f12027f28b23ec9f3d8",
				"0xab5fcfc1ff0b580",
				"0x0",
			],
			decoded:
				'{"from":"0x3948411581286e31be9b1786f2c3cf0085b906e1b55a2bf52ec4c1ff99ace10","to":"0x1176a1bd84444c89232ec27754698e5d2e7e1a7f1539f12027f28b23ec9f3d8","value":"0xab5fcfc1ff0b580"}',
			decode_status: "ok",
			decode_error: null,
		});
	});

	test("answers questions in SQL: status per block and decoded values", async () => {
		await writeFixtures();
		expect(
			await query(
				`SELECT block_number, decode_status, count(*) AS events
				FROM ${glob()} GROUP BY ALL ORDER BY block_number`,
			),
		).toEqual([
			{ block_number: "2678", decode_status: "ok", events: "1" },
			{ block_number: "8987784", decode_status: "ok", events: "7" },
			{
				block_number: "8987785",
				decode_status: "ambiguous_class",
				events: "20",
			},
			{ block_number: "8987786", decode_status: "ok", events: "4" },
		]);
		expect(
			await query(
				`SELECT (decoded->>'$.value')::UHUGEINT::VARCHAR AS value
				FROM ${glob()} WHERE block_number = 8987786
				ORDER BY transaction_index, event_index`,
			),
		).toEqual([
			{ value: "104364326223771168" },
			{ value: "1466649244725677376" },
			{ value: "166171504502199542" },
			{ value: "104364326223771168" },
		]);
	});

	test("keeps the implementation class of rows decoded through a proxy (block 60000, tx 0x659efd2d...39c5)", async () => {
		const rows = await decodeEvents({
			headers: [cairo0Header],
			events: cairo0Events,
			registry: cairo0Registry(),
			cache: fixtureCache(),
		});
		await writeEvents(directory, { fromBlock: 60000, toBlock: 60000 }, rows);
		expect(
			await query(
				`SELECT contract_address, class_hash, implementation_class_hash, event_name
				FROM ${glob()} ORDER BY event_index`,
			),
		).toEqual([
			{
				contract_address: DAI,
				class_hash: DAI_CLASS,
				implementation_class_hash: null,
				event_name: "Approval",
			},
			{
				contract_address: DAI,
				class_hash: DAI_CLASS,
				implementation_class_hash: null,
				event_name: "Transfer",
			},
			{
				contract_address: ETH,
				class_hash: ETH_PROXY_CLASS,
				implementation_class_hash: STARKGATE_ERC20,
				event_name: "Transfer",
			},
			{
				contract_address: ETH,
				class_hash: ETH_PROXY_CLASS,
				implementation_class_hash: STARKGATE_ERC20,
				event_name: "Transfer",
			},
		]);
	});

	test("rows are stored in block, transaction and event order", async () => {
		await writeEvents(directory, STRK_RANGE, [...strkRows].reverse());
		const rows = await query(
			`SELECT block_number, transaction_index, event_index
			FROM read_parquet('${join(directory, STRK_FILE)}')`,
		);
		expect(rows).toEqual(
			strkRows.map((row) => ({
				block_number: String(row.blockNumber),
				transaction_index: row.transactionIndex,
				event_index: row.eventIndex,
			})),
		);
	});
});

describe("writing a range again", () => {
	test("replaces its files instead of duplicating rows", async () => {
		await writeFixtures();
		await writeFixtures();
		expect(await files()).toEqual([ETH_FILE, STRK_FILE]);
		expect(await query(`SELECT count(*) AS rows FROM ${glob()}`)).toEqual([
			{ rows: "32" },
		]);
	});

	test("refuses an overlapping range and writes nothing", async () => {
		await writeFixtures();
		const later = strkRows.filter((row) => row.blockNumber >= 8987785);
		await expect(
			writeEvents(directory, { fromBlock: 8987785, toBlock: 8987790 }, later),
		).rejects.toThrow(
			`blocks 8987785..8987790 overlap files of another range: ${STRK_FILE}`,
		);
		expect(await files()).toEqual([ETH_FILE, STRK_FILE]);
		expect(await query(`SELECT count(*) AS rows FROM ${glob()}`)).toEqual([
			{ rows: "32" },
		]);
	});

	test("a range next to an existing one is not an overlap", async () => {
		await writeEvents(
			directory,
			{ fromBlock: 8987784, toBlock: 8987785 },
			strkRows.filter((row) => row.blockNumber <= 8987785),
		);
		await writeEvents(
			directory,
			{ fromBlock: 8987786, toBlock: 8987786 },
			strkRows.filter((row) => row.blockNumber === 8987786),
		);
		expect(await query(`SELECT count(*) AS rows FROM ${glob()}`)).toEqual([
			{ rows: "31" },
		]);
	});

	test("ranges sharing one boundary block overlap, at either end", async () => {
		const middle = strkRows.filter((row) => row.blockNumber === 8987785);
		await writeEvents(
			directory,
			{ fromBlock: 8987785, toBlock: 8987785 },
			middle,
		);
		const existing = `date=2026-04-20/contract_address=${STRK}/8987785-8987785.parquet`;
		for (const range of [
			{ fromBlock: 8987785, toBlock: 8987786 },
			{ fromBlock: 8987784, toBlock: 8987785 },
		]) {
			await expect(
				writeEvents(
					directory,
					range,
					strkRows.filter(
						(row) =>
							row.blockNumber >= range.fromBlock &&
							row.blockNumber <= range.toBlock,
					),
				),
			).rejects.toThrow(`overlap files of another range: ${existing}`);
			expect(await files()).toEqual([existing]);
		}
		expect(await query(`SELECT count(*) AS rows FROM ${glob()}`)).toEqual([
			{ rows: "20" },
		]);
	});

	test("replaces only the partitions the new rows touch (synthetic second contract 0x1234)", async () => {
		const other = strkRows.map((row) => ({
			...row,
			contractAddress: "0x1234",
		}));
		await writeEvents(directory, STRK_RANGE, [...strkRows, ...other]);
		await writeEvents(directory, STRK_RANGE, strkRows.slice(0, 1));
		expect(
			await query(
				`SELECT contract_address, count(*) AS rows FROM ${glob()} GROUP BY ALL ORDER BY ALL`,
			),
		).toEqual([
			{ contract_address: "0x1234", rows: "31" },
			{ contract_address: STRK, rows: "1" },
		]);
	});
});

test("writes to a directory whose path contains an apostrophe", async () => {
	const quoted = join(directory, "it's data");
	expect(await writeEvents(quoted, STRK_RANGE, strkRows)).toEqual([
		join(quoted, STRK_FILE),
	]);
	const path = `${quoted.replaceAll("'", "''")}/**/*.parquet`;
	expect(
		await query(`SELECT count(*) AS rows FROM read_parquet('${path}')`),
	).toEqual([{ rows: "31" }]);
});

describe("rows that do not belong in the write", () => {
	const [row] = strkRows;
	if (row === undefined) throw new Error("empty fixture");

	test("a row outside the range", async () => {
		await expect(
			writeEvents(directory, { fromBlock: 8987785, toBlock: 8987786 }, [row]),
		).rejects.toThrow(
			"row of block 8987784 is outside the range 8987785..8987786",
		);
	});

	test("a row whose date is not the UTC date of its timestamp", async () => {
		await expect(
			writeEvents(directory, STRK_RANGE, [{ ...row, date: "2026-04-21" }]),
		).rejects.toThrow(StorageError);
	});

	test("a contract address that is not a canonical felt", async () => {
		await expect(
			writeEvents(directory, STRK_RANGE, [
				{ ...row, contractAddress: `0x0${STRK.slice(2)}` },
			]),
		).rejects.toThrow("is not a canonical felt");
	});

	test("an invalid range", async () => {
		await expect(
			writeEvents(directory, { fromBlock: 2, toBlock: 1 }, []),
		).rejects.toThrow("invalid block range 2..1");
	});
});

describe("rewindEvents", () => {
	const flat = () =>
		`read_parquet('${directory}/**/*.parquet', hive_partitioning = false)`;
	const partition = (date: string, address: string) =>
		`date=${date}/contract_address=${address}`;
	const STRK_PARTITION = partition("2026-04-20", STRK);
	const hashOf = (index: number) =>
		(strkHeaders[index] as BlockHeader).blockHash;
	const OTHER_PARTITION = partition("2026-04-20", "0x1234");
	const LATER_PARTITION = partition("2026-04-21", "0x5678");

	/** STRK rows of 8987785 and 8987786 copied to a synthetic contract 0x1234. */
	const other = strkRows
		.filter((row) => row.blockNumber >= 8987785)
		.map((row) => ({ ...row, contractAddress: "0x1234" }));
	/**
	 * A synthetic row of contract 0x5678 in block 8987786 on the next UTC date, so that its
	 * partition holds only a reorged block and no block of the new chain touches it.
	 */
	const laterTimestamp = Date.UTC(2026, 3, 21) / 1000;
	const later: EventRow = {
		...(strkRows.at(-1) as EventRow),
		contractAddress: "0x5678",
		blockTimestamp: laterTimestamp,
		date: utcDate(laterTimestamp),
	};
	const dataset = [...strkRows, ...other, later];
	const blocks = (from: number) =>
		dataset.filter((row) => row.blockNumber >= from);
	/** The rows of the new chain from block `from`: the same events in blocks of another hash. */
	const replacement = (from: number) =>
		strkRows
			.filter((row) => row.blockNumber >= from)
			.map((row) => ({ ...row, blockHash: `0xbeef${row.blockNumber}` }));

	async function counts() {
		return query(
			`SELECT contract_address, block_number, block_hash, count(*) AS rows FROM ${flat()} GROUP BY ALL ORDER BY ALL`,
		);
	}

	async function schema(path: string) {
		return query(
			`DESCRIBE SELECT * FROM read_parquet('${join(directory, path)}', hive_partitioning = false)`,
		);
	}

	test("a reorg of one block removes its rows from every partition, and the new block can be written", async () => {
		await writeEvents(directory, STRK_RANGE, dataset);
		const before = await schema(`${STRK_PARTITION}/8987784-8987786.parquet`);
		expect(await rewindEvents(directory, 8987785)).toEqual({
			removed: [
				`${OTHER_PARTITION}/8987784-8987786.parquet`,
				`${STRK_PARTITION}/8987784-8987786.parquet`,
				`${LATER_PARTITION}/8987784-8987786.parquet`,
			].map((path) => join(directory, path)),
			written: [
				`${OTHER_PARTITION}/8987784-8987785.parquet`,
				`${STRK_PARTITION}/8987784-8987785.parquet`,
			].map((path) => join(directory, path)),
		});
		expect(await files()).toEqual([
			`${OTHER_PARTITION}/8987784-8987785.parquet`,
			`${STRK_PARTITION}/8987784-8987785.parquet`,
		]);
		expect(await schema(`${STRK_PARTITION}/8987784-8987785.parquet`)).toEqual(
			before,
		);
		expect(await schema(`${OTHER_PARTITION}/8987784-8987785.parquet`)).toEqual(
			before,
		);
		expect(
			await query(
				`SELECT * FROM ${flat()} WHERE contract_address = '${STRK}' ORDER BY block_number, transaction_index, event_index`,
			),
		).toEqual(
			strkRows.filter((row) => row.blockNumber <= 8987785).map(expected),
		);
		expect(
			await query(
				`SELECT * FROM ${flat()} WHERE contract_address = '0x1234' ORDER BY block_number, transaction_index, event_index`,
			),
		).toEqual(other.filter((row) => row.blockNumber <= 8987785).map(expected));

		await writeEvents(
			directory,
			{ fromBlock: 8987786, toBlock: 8987786 },
			replacement(8987786),
		);
		expect(await counts()).toEqual([
			{
				contract_address: "0x1234",
				block_number: "8987785",
				block_hash: hashOf(1),
				rows: "20",
			},
			{
				contract_address: STRK,
				block_number: "8987784",
				block_hash: hashOf(0),
				rows: "7",
			},
			{
				contract_address: STRK,
				block_number: "8987785",
				block_hash: hashOf(1),
				rows: "20",
			},
			{
				contract_address: STRK,
				block_number: "8987786",
				block_hash: "0xbeef8987786",
				rows: "4",
			},
		]);
	});

	test("a reorg of several blocks removes files of other ranges, and a straddling file with no row left", async () => {
		await writeEvents(
			directory,
			{ fromBlock: 8987784, toBlock: 8987785 },
			dataset.filter((row) => row.blockNumber <= 8987785),
		);
		await writeEvents(
			directory,
			{ fromBlock: 8987786, toBlock: 8987786 },
			blocks(8987786),
		);
		expect(await rewindEvents(directory, 8987784)).toEqual({
			removed: [
				`${OTHER_PARTITION}/8987784-8987785.parquet`,
				`${OTHER_PARTITION}/8987786-8987786.parquet`,
				`${STRK_PARTITION}/8987784-8987785.parquet`,
				`${STRK_PARTITION}/8987786-8987786.parquet`,
				`${LATER_PARTITION}/8987786-8987786.parquet`,
			].map((path) => join(directory, path)),
			written: [join(directory, `${STRK_PARTITION}/8987784-8987784.parquet`)],
		});
		expect(await files()).toEqual([
			`${STRK_PARTITION}/8987784-8987784.parquet`,
		]);
		await writeEvents(
			directory,
			{ fromBlock: 8987785, toBlock: 8987786 },
			replacement(8987785),
		);
		expect(
			await query(
				`SELECT block_number, block_hash, count(*) AS rows FROM ${flat()} GROUP BY ALL ORDER BY ALL`,
			),
		).toEqual([
			{
				block_number: "8987784",
				block_hash: hashOf(0),
				rows: "7",
			},
			{ block_number: "8987785", block_hash: "0xbeef8987785", rows: "20" },
			{ block_number: "8987786", block_hash: "0xbeef8987786", rows: "4" },
		]);
	});

	test("changes nothing when no stored block is after the block", async () => {
		const empty = { removed: [], written: [] };
		expect(await rewindEvents(directory, 8987786)).toEqual(empty);
		expect(await rewindEvents(join(directory, "missing"), 0)).toEqual(empty);
		await writeEvents(directory, STRK_RANGE, dataset);
		expect(await rewindEvents(directory, 8987786)).toEqual(empty);
		expect(await rewindEvents(directory, 9000000)).toEqual(empty);
		expect(await files()).toEqual([
			`${OTHER_PARTITION}/8987784-8987786.parquet`,
			`${STRK_PARTITION}/8987784-8987786.parquet`,
			`${LATER_PARTITION}/8987784-8987786.parquet`,
		]);
	});

	/** The files and rows after a rewind to 8987785 that nothing interrupted. */
	async function rewound() {
		return {
			files: await files(),
			rows: await query(
				`SELECT * FROM ${flat()} ORDER BY contract_address, block_number, transaction_index, event_index`,
			),
		};
	}

	test("a failed rewrite keeps the old file, and a rerun converges whether both files or only a temporary file were left", async () => {
		await writeEvents(directory, STRK_RANGE, dataset);
		await rewindEvents(directory, 8987785);
		const clean = await rewound();
		const truncated = join(
			directory,
			`${STRK_PARTITION}/8987784-8987785.parquet`,
		);
		const saved = await readFile(truncated);

		await rm(directory, { recursive: true });
		await writeEvents(directory, STRK_RANGE, dataset);
		await mkdir(join(truncated, "blocked"), { recursive: true });
		await expect(rewindEvents(directory, 8987785)).rejects.toThrow();
		expect(await files()).toContain(
			`${STRK_PARTITION}/8987784-8987786.parquet`,
		);
		expect(
			await query(
				`SELECT count(*) AS rows FROM ${flat()} WHERE contract_address = '${STRK}'`,
			),
		).toEqual([{ rows: "31" }]);
		await rm(truncated, { recursive: true });

		await rm(directory, { recursive: true });
		await writeEvents(directory, STRK_RANGE, dataset);
		await writeFile(truncated, saved);
		expect(
			await query(
				`SELECT count(*) AS rows FROM ${flat()} WHERE contract_address = '${STRK}'`,
			),
		).toEqual([{ rows: "58" }]);
		await rewindEvents(directory, 8987785);
		expect(await rewound()).toEqual(clean);

		await rm(directory, { recursive: true });
		await writeEvents(directory, STRK_RANGE, dataset);
		await writeFile(
			join(directory, STRK_PARTITION, ".8987784-8987785.parquet.1.tmp"),
			"partial",
		);
		await rewindEvents(directory, 8987785);
		expect(await rewound()).toEqual(clean);
	});

	test("refuses a block below accepted_on_l1, or not a non-negative integer, before touching any file", async () => {
		await writeEvents(directory, STRK_RANGE, dataset);
		const temporary = join(directory, STRK_PARTITION, ".stale.tmp");
		await writeFile(temporary, "partial");
		const stored = await files();
		for (const block of [-1, 1.5, Number.NaN]) {
			await expect(rewindEvents(directory, block)).rejects.toThrow(
				new StorageError(`invalid block number ${block}`),
			);
		}
		await promoteToL1(directory, 8987785);
		await expect(rewindEvents(directory, 8987784)).rejects.toThrow(
			new StorageError(
				"cannot rewind to block 8987784: blocks up to 8987785 are ACCEPTED_ON_L1",
			),
		);
		expect(await files()).toEqual(stored);
		await rewindEvents(directory, 8987785);
		expect(await files()).toEqual([
			`${OTHER_PARTITION}/8987784-8987785.parquet`,
			`${STRK_PARTITION}/8987784-8987785.parquet`,
		]);
	});
});
