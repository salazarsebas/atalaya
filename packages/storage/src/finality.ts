import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StorageError } from "./events";

const FINALITY = "finality.json";

export function checkBlockNumber(blockNumber: number) {
	if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) {
		throw new StorageError(`invalid block number ${blockNumber}`);
	}
}

/**
 * The highest block of the dataset in `directory` that is `ACCEPTED_ON_L1`, from
 * `directory/finality.json`, or undefined when the file does not exist: then no block is known to
 * be final.
 *
 * L1 acceptance is a prefix of the chain: a block is `ACCEPTED_ON_L1` once the state on L1 reaches
 * its height. So every stored block up to this one is `ACCEPTED_ON_L1`, and every stored block
 * after it is `ACCEPTED_ON_L2` and can still be removed by a reorg (see `rewindEvents`).
 */
export async function acceptedOnL1(
	directory: string,
): Promise<number | undefined> {
	let text: string;
	try {
		text = await readFile(join(directory, FINALITY), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const value = (JSON.parse(text) as { accepted_on_l1?: unknown })
		?.accepted_on_l1;
	if (!Number.isSafeInteger(value) || (value as number) < 0) {
		throw new StorageError(`${FINALITY} has no valid accepted_on_l1`);
	}
	return value as number;
}

/**
 * Records that the blocks up to `blockNumber` are `ACCEPTED_ON_L1`, the block of the
 * `l1_accepted` tag, in `directory/finality.json` as `{"accepted_on_l1": blockNumber}`. No
 * Parquet file is rewritten. Pass the same height to `finalize` of the class registry.
 *
 * L1 finality never moves back, so a lower block than the recorded one is refused; the same block
 * changes nothing. The file is written under a temporary name and renamed into place, so a reader
 * sees the old value or the new one.
 */
export async function promoteToL1(
	directory: string,
	blockNumber: number,
): Promise<void> {
	checkBlockNumber(blockNumber);
	const current = await acceptedOnL1(directory);
	if (current !== undefined && blockNumber < current) {
		throw new StorageError(
			`cannot lower accepted_on_l1 from block ${current} to block ${blockNumber}`,
		);
	}
	if (current === blockNumber) return;
	await mkdir(directory, { recursive: true });
	const temporary = join(directory, `.${FINALITY}.${randomUUID()}.tmp`);
	try {
		await writeFile(
			temporary,
			`${JSON.stringify({ accepted_on_l1: blockNumber })}\n`,
		);
		await rename(temporary, join(directory, FINALITY));
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
}
