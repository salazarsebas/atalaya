import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	DuckDBDateValue,
	DuckDBInstance,
	DuckDBTimestampTZValue,
	LIST,
	VARCHAR,
} from "@duckdb/node-api";
import { felt, StorageError } from "./events";
import { acceptedOnL1, checkBlockNumber } from "./finality";
import { type EventRow, utcDate } from "./rows";

/** An inclusive range of block numbers. */
export interface BlockRange {
	fromBlock: number;
	toBlock: number;
}

const FILE_NAME = /^(\d+)-(\d+)\.parquet$/;
const TEMPORARY = /^\..*\.tmp$/;

const TABLE = `CREATE TABLE events (
	block_number BIGINT NOT NULL,
	block_hash VARCHAR NOT NULL,
	block_timestamp TIMESTAMPTZ NOT NULL,
	date DATE NOT NULL,
	transaction_hash VARCHAR NOT NULL,
	transaction_index INTEGER NOT NULL,
	event_index INTEGER NOT NULL,
	contract_address VARCHAR NOT NULL,
	class_hash VARCHAR,
	implementation_class_hash VARCHAR,
	event_name VARCHAR,
	event_path VARCHAR[],
	keys VARCHAR[] NOT NULL,
	data VARCHAR[] NOT NULL,
	decoded JSON,
	decode_status VARCHAR NOT NULL,
	decode_error VARCHAR
)`;

const SECONDS_PER_DAY = 86_400;

const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;

async function existingFiles(directory: string): Promise<string[]> {
	try {
		return await readdir(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/**
 * Writes the rows of the blocks `range.fromBlock` to `range.toBlock` as Parquet, one file per
 * UTC date and contract:
 *
 * `directory/date=YYYY-MM-DD/contract_address=0x…/<fromBlock>-<toBlock>.parquet`
 *
 * Files are hive partitioned and also keep `date` and `contract_address` as columns. DuckDB reads
 * the dataset with `read_parquet('directory/**\/*.parquet')`. It infers the type of a partition
 * from its directory names, and the inferred type wins over the column in the file, so a dataset
 * whose every contract address fits in 63 bits reads `contract_address` as `BIGINT`. Pass
 * `hive_partitioning = true, hive_types = {'date': DATE, 'contract_address': VARCHAR}` to pin
 * both, as the queries in the package README do.
 *
 * Writing a range again replaces its files, so rows are never duplicated, and the write is
 * refused with nothing written when a partition it touches holds a file of a different range that
 * overlaps it. Only the partitions that the new rows touch are replaced: a partition that held a
 * file for the range but gets no rows now keeps its old file. After a reorg, call `rewindEvents`
 * with the common ancestor first, which removes the rows of the reorged blocks from every
 * partition, and then write the blocks of the new chain. Each file is written under a
 * temporary name that the `*.parquet` glob skips and renamed into place, so a reader never sees
 * a partial file; a failure between two partitions leaves the range partly rewritten, and writing
 * it again completes it. One writer per directory at a time.
 *
 * Returns the paths written, in partition order.
 */
export async function writeEvents(
	directory: string,
	range: BlockRange,
	rows: readonly EventRow[],
): Promise<string[]> {
	const { fromBlock, toBlock } = range;
	if (
		!Number.isSafeInteger(fromBlock) ||
		!Number.isSafeInteger(toBlock) ||
		fromBlock < 0 ||
		toBlock < fromBlock
	) {
		throw new StorageError(`invalid block range ${fromBlock}..${toBlock}`);
	}
	const partitions = new Map<string, { date: string; address: string }>();
	for (const row of rows) {
		if (row.blockNumber < fromBlock || row.blockNumber > toBlock) {
			throw new StorageError(
				`row of block ${row.blockNumber} is outside the range ${fromBlock}..${toBlock}`,
			);
		}
		if (row.date !== utcDate(row.blockTimestamp)) {
			throw new StorageError(
				`row of block ${row.blockNumber} has date ${row.date}, but its timestamp falls on ${utcDate(row.blockTimestamp)}`,
			);
		}
		if (felt(row.contractAddress) !== row.contractAddress) {
			throw new StorageError(
				`contract address ${row.contractAddress} is not a canonical felt`,
			);
		}
		const path = join(
			`date=${row.date}`,
			`contract_address=${row.contractAddress}`,
		);
		partitions.set(path, { date: row.date, address: row.contractAddress });
	}

	const name = `${fromBlock}-${toBlock}.parquet`;
	const conflicts: string[] = [];
	for (const path of partitions.keys()) {
		for (const file of await existingFiles(join(directory, path))) {
			const match = FILE_NAME.exec(file);
			if (match === null || file === name) continue;
			if (Number(match[1]) <= toBlock && Number(match[2]) >= fromBlock) {
				conflicts.push(join(path, file));
			}
		}
	}
	if (conflicts.length > 0) {
		throw new StorageError(
			`blocks ${fromBlock}..${toBlock} overlap files of another range: ${conflicts.join(", ")}`,
		);
	}

	const instance = await DuckDBInstance.create(":memory:");
	const connection = await instance.connect();
	try {
		await connection.run(TABLE);
		const appender = await connection.createAppender("events");
		const strings = LIST(VARCHAR);
		const optional = (value: string | null) =>
			value === null ? appender.appendNull() : appender.appendVarchar(value);
		for (const row of rows) {
			appender.appendBigInt(BigInt(row.blockNumber));
			appender.appendVarchar(row.blockHash);
			appender.appendTimestampTZ(
				new DuckDBTimestampTZValue(BigInt(row.blockTimestamp) * 1_000_000n),
			);
			appender.appendDate(
				new DuckDBDateValue(Math.floor(row.blockTimestamp / SECONDS_PER_DAY)),
			);
			appender.appendVarchar(row.transactionHash);
			appender.appendInteger(row.transactionIndex);
			appender.appendInteger(row.eventIndex);
			appender.appendVarchar(row.contractAddress);
			optional(row.classHash);
			optional(row.implementationClassHash);
			optional(row.eventName);
			if (row.eventPath === null) {
				appender.appendNull();
			} else {
				appender.appendList(row.eventPath, strings);
			}
			appender.appendList(row.keys, strings);
			appender.appendList(row.data, strings);
			optional(row.decoded);
			appender.appendVarchar(row.decodeStatus);
			optional(row.decodeError);
			appender.endRow();
		}
		appender.closeSync();

		const written: string[] = [];
		for (const [path, { date, address }] of partitions) {
			const target = join(directory, path);
			await mkdir(target, { recursive: true });
			const final = join(target, name);
			const temporary = join(target, `.${name}.${randomUUID()}.tmp`);
			try {
				await connection.run(
					`COPY (
						SELECT * FROM events
						WHERE date = ${quote(date)} AND contract_address = ${quote(address)}
						ORDER BY block_number, transaction_index, event_index
					) TO ${quote(temporary)} (FORMAT parquet)`,
				);
				await rename(temporary, final);
			} catch (error) {
				await rm(temporary, { force: true });
				throw error;
			}
			written.push(final);
		}
		return written;
	} finally {
		connection.closeSync();
		instance.closeSync();
	}
}

async function sortedEntries(directory: string): Promise<Dirent[]> {
	try {
		const entries = await readdir(directory, { withFileTypes: true });
		return entries.sort((a, b) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/** The partition directories under `directory`, in path order. */
async function partitionsOf(directory: string): Promise<string[]> {
	const partitions: string[] = [];
	for (const date of await sortedEntries(directory)) {
		if (!date.isDirectory() || !date.name.startsWith("date=")) continue;
		for (const contract of await sortedEntries(join(directory, date.name))) {
			if (!contract.isDirectory()) continue;
			if (!contract.name.startsWith("contract_address=")) continue;
			partitions.push(join(directory, date.name, contract.name));
		}
	}
	return partitions;
}

/** The paths `rewindEvents` deleted and wrote, each in path order. */
export interface Rewind {
	removed: string[];
	written: string[];
}

/**
 * Removes the rows of every block after `blockNumber`, the common ancestor of a reorg, from every
 * partition of the dataset in `directory`, including partitions the blocks of the new chain do
 * not touch. Then the new blocks can be written from `blockNumber + 1` with `writeEvents`.
 *
 * A file whose range starts after `blockNumber` is deleted. A file whose range straddles it,
 * `<from>-<to>.parquet` with `from <= blockNumber < to`, is rewritten with only its rows up to
 * `blockNumber` as `<from>-<blockNumber>.parquet`, the range it now covers, so the new blocks do
 * not overlap it; it is deleted when no row is left. The new file is written under a temporary
 * name and renamed into place before the old file is deleted. If the rewind fails in between,
 * both files are in place and a query counts the rows of the new file twice until `rewindEvents`
 * runs again, and `writeEvents` refuses the overlap meanwhile. Running it again converges to the
 * same files, whatever a failure left: it also deletes the temporary files of interrupted writes.
 *
 * Refuses, before touching any file, a `blockNumber` that is not a non-negative integer or that
 * is below the `accepted_on_l1` block (see `acceptedOnL1`): a reorg never removes an
 * `ACCEPTED_ON_L1` block. Changes nothing when no stored block is after `blockNumber`. One writer
 * per directory at a time.
 */
export async function rewindEvents(
	directory: string,
	blockNumber: number,
): Promise<Rewind> {
	checkBlockNumber(blockNumber);
	const final = await acceptedOnL1(directory);
	if (final !== undefined && blockNumber < final) {
		throw new StorageError(
			`cannot rewind to block ${blockNumber}: blocks up to ${final} are ACCEPTED_ON_L1`,
		);
	}
	const stale: string[] = [];
	const after: string[] = [];
	const straddling: { path: string; from: number }[] = [];
	for (const partition of await partitionsOf(directory)) {
		for (const entry of await sortedEntries(partition)) {
			if (!entry.isFile()) continue;
			const path = join(partition, entry.name);
			if (TEMPORARY.test(entry.name)) {
				stale.push(path);
				continue;
			}
			const match = FILE_NAME.exec(entry.name);
			if (match === null || Number(match[2]) <= blockNumber) continue;
			if (Number(match[1]) > blockNumber) {
				after.push(path);
			} else {
				straddling.push({ path, from: Number(match[1]) });
			}
		}
	}

	const removed: string[] = [];
	const written: string[] = [];
	for (const path of [...stale, ...after]) {
		await rm(path, { force: true });
		removed.push(path);
	}
	if (straddling.length > 0) {
		const instance = await DuckDBInstance.create(":memory:");
		const connection = await instance.connect();
		try {
			for (const { path, from } of straddling) {
				const kept = `SELECT * FROM read_parquet(${quote(path)}, hive_partitioning = false)
					WHERE block_number <= ${blockNumber}`;
				const count = (
					await connection.runAndReadAll(`SELECT count(*) FROM (${kept})`)
				).getRows()[0]?.[0];
				if (count !== 0n) {
					const partition = dirname(path);
					const name = `${from}-${blockNumber}.parquet`;
					const target = join(partition, name);
					const temporary = join(partition, `.${name}.${randomUUID()}.tmp`);
					try {
						await connection.run(
							`COPY (${kept} ORDER BY block_number, transaction_index, event_index)
							TO ${quote(temporary)} (FORMAT parquet)`,
						);
						await rename(temporary, target);
					} catch (error) {
						await rm(temporary, { force: true });
						throw error;
					}
					written.push(target);
				}
				await rm(path);
				removed.push(path);
			}
		} finally {
			connection.closeSync();
			instance.closeSync();
		}
	}
	const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
	return { removed: removed.sort(order), written: written.sort(order) };
}
