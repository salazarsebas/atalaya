import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	DuckDBDateValue,
	DuckDBInstance,
	DuckDBTimestampTZValue,
	LIST,
	VARCHAR,
} from "@duckdb/node-api";
import { felt, StorageError } from "./events";
import { type EventRow, utcDate } from "./rows";

/** An inclusive range of block numbers. */
export interface BlockRange {
	fromBlock: number;
	toBlock: number;
}

const FILE_NAME = /^(\d+)-(\d+)\.parquet$/;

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
 * file for the range but gets no rows now keeps its old file. Each file is written under a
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
