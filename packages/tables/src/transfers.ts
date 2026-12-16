import { selector } from "@atalaya/decoder";
import { type DecodeStatus, type EventRow, felt } from "@atalaya/storage";

/** Thrown when the input to a table is invalid, so building it would produce wrong rows. */
export class TableError extends Error {
	override name = "TableError";
}

/**
 * One ERC20 `Transfer`. Mints (`from` is zero), burns (`to` is zero) and transfers of a zero
 * amount are transfers like any other and are kept.
 */
export interface TokenTransfer {
	blockNumber: number;
	blockHash: string;
	/** Unix time in seconds. */
	blockTimestamp: number;
	/** UTC date of the block timestamp, as `YYYY-MM-DD`. */
	date: string;
	transactionHash: string;
	transactionIndex: number;
	eventIndex: number;
	/** The contract that emitted the event. */
	tokenAddress: string;
	/** Canonical felt: `0x` and lowercase hex without leading zeros. */
	from: string;
	/** Canonical felt: `0x` and lowercase hex without leading zeros. */
	to: string;
	/** The `u256` amount in the token's smallest unit, exactly as emitted. */
	amount: bigint;
	/** The token's `decimals()` as given in `TokenTransfersOptions`, or null when not given. */
	decimals: number | null;
	/**
	 * `amount` divided by `10 ** decimals`, exact, as a plain decimal string: no exponent, no
	 * trailing zeros in the fraction and no trailing dot, so `"1.5"`, `"0.000001"`, `"100"` and
	 * `"0"`. Null when `decimals` is null. A string because a `u256` scaled by up to 255 decimals
	 * fits no float, and neither `DECIMAL(38)` nor `HUGEINT` holds 78 digits.
	 */
	amountAdjusted: string | null;
}

/**
 * Why a row that looks like a `Transfer` is not in the table: the row's `DecodeStatus` when it
 * was not decoded, or `not_erc20_transfer` when it was decoded and fails the rule of
 * `tokenTransfers`.
 */
export type ExclusionReason =
	Exclude<DecodeStatus, "ok"> | "not_erc20_transfer";

export interface ExcludedTransfer {
	blockNumber: number;
	transactionHash: string;
	transactionIndex: number;
	eventIndex: number;
	contractAddress: string;
	reason: ExclusionReason;
	/** The row's `decodeError`, or which check a decoded row failed. */
	detail: string | null;
}

export interface TokenTransfersOptions {
	/**
	 * `decimals()` of each token, by contract address, as read with `starknet_call`. Addresses
	 * may be in any felt form; values must fit a `u8`. Tokens left out get null decimals.
	 */
	decimals?: ReadonlyMap<string, number>;
}

export interface TokenTransfers {
	transfers: TokenTransfer[];
	excluded: ExcludedTransfer[];
}

const TRANSFER = selector("Transfer");
const U128 = 2n ** 128n;
const HEX = /^0x[0-9a-f]+$/;

/**
 * The field names an ERC20 `Transfer` declares, in ABI order, each seen on mainnet:
 *
 * - `from, to, value`: OpenZeppelin Cairo 1 components (STRK), Sierra tokens with every
 *   field in data (STRK before its upgrade) and Cairo 1.0 events (LORDS).
 * - `from_, to, value`: StarkGate and OpenZeppelin Cairo 0 tokens (ETH), where `from` is a
 *   reserved word.
 * - `sender, recipient, value`: the Cairo 0 DAI token.
 */
const ERC20_FIELDS = [
	["from", "to", "value"],
	["from_", "to", "value"],
	["sender", "recipient", "value"],
];

function decimalsByToken(decimals: ReadonlyMap<string, number> | undefined) {
	const byToken = new Map<string, number>();
	for (const [address, value] of decimals ?? []) {
		let token: string;
		try {
			token = felt(address);
		} catch {
			throw new TableError(`decimals key ${address} is not a felt`);
		}
		if (!Number.isInteger(value) || value < 0 || value > 255) {
			throw new TableError(
				`decimals of ${token} must be an integer from 0 to 255, got ${value}`,
			);
		}
		const known = byToken.get(token);
		if (known !== undefined && known !== value) {
			throw new TableError(
				`decimals of ${token} are given twice: ${known} and ${value}`,
			);
		}
		byToken.set(token, value);
	}
	return byToken;
}

/**
 * `amount` divided by `10 ** decimals` as an exact decimal string, in the form described on
 * `TokenTransfer.amountAdjusted`.
 */
export function adjustAmount(amount: bigint, decimals: number): string {
	if (amount < 0n) {
		throw new TableError(`amount must not be negative, got ${amount}`);
	}
	if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
		throw new TableError(
			`decimals must be an integer from 0 to 255, got ${decimals}`,
		);
	}
	const scale = 10n ** BigInt(decimals);
	const whole = (amount / scale).toString();
	const fraction = (amount % scale)
		.toString()
		.padStart(decimals, "0")
		.replace(/0+$/, "");
	return fraction === "" ? whole : `${whole}.${fraction}`;
}

/** The leaf name of a decoded event: the last variant of its path, or its name without one. */
const leafName = (row: EventRow) =>
	row.eventPath !== null && row.eventPath.length > 0
		? row.eventPath.at(-1)
		: row.eventName;

const isCandidate = (row: EventRow) =>
	(row.keys[0] !== undefined && BigInt(row.keys[0]) === TRANSFER) ||
	(row.decodeStatus === "ok" && leafName(row) === "Transfer");

/** The from, to and amount of an ERC20 Transfer row, or why the row is not one. */
function readTransfer(
	row: EventRow,
): { from: bigint; to: bigint; amount: bigint } | { detail: string } {
	if (leafName(row) !== "Transfer") {
		return { detail: `event ${leafName(row)} is not Transfer` };
	}
	const decoded: unknown = JSON.parse(row.decoded ?? "null");
	if (typeof decoded !== "object" || decoded === null) {
		return { detail: "decoded fields are not an object" };
	}
	const entries = Object.entries(decoded);
	const names = entries.map(([name]) => name).join(", ");
	if (!ERC20_FIELDS.some((fields) => fields.join(", ") === names)) {
		return { detail: `fields ${names} are not those of an ERC20 Transfer` };
	}
	const values: bigint[] = [];
	for (const [name, value] of entries) {
		if (typeof value !== "string" || !HEX.test(value)) {
			return { detail: `field ${name} is not a non-negative integer` };
		}
		values.push(BigInt(value));
	}
	const [from, to, amount] = values as [bigint, bigint, bigint];

	if (row.data.length < 2) {
		return { detail: "the amount is not in data" };
	}
	const felts = [...row.keys, ...row.data]
		.slice(-4)
		.map((item) => BigInt(item));
	if (felts.length < 4) {
		return { detail: "keys and data hold fewer than four felts" };
	}
	const [fromFelt, toFelt, low, high] = felts as [
		bigint,
		bigint,
		bigint,
		bigint,
	];
	if (low >= U128 || high >= U128 || amount !== low + high * U128) {
		return {
			detail: "value is not the u256 of the last two data felts",
		};
	}
	if (from !== fromFelt || to !== toFelt) {
		return {
			detail: "from and to are not the two felts before the amount",
		};
	}
	return { from, to, amount };
}

/**
 * Builds `tokens.transfers` from decoded event rows: one row per ERC20 `Transfer`, in input
 * order, and every other row that looks like a `Transfer` in `excluded` with the reason.
 *
 * A row looks like a `Transfer` when its first key is `sn_keccak("Transfer")`, or when it decoded
 * and its leaf name is `Transfer`. It is an ERC20 `Transfer` only when all of these hold:
 *
 * 1. Its `decodeStatus` is `ok` and its leaf name is `Transfer`: the last element of
 *    `eventPath`, or `eventName` when the path is empty (Cairo 0 and Cairo 1.0 events). Other
 *    statuses are excluded with that status as the reason, because nothing about the event is
 *    known for certain.
 * 2. Its decoded fields are exactly one of these, in ABI order: `from, to, value`,
 *    `from_, to, value` or `sender, recipient, value` (see `ERC20_FIELDS` for the evidence of
 *    each). An ERC721 `Transfer` names its third field `tokenId` or `token_id`; in Cairo 0 it
 *    is serialized exactly like an ERC20 one (Starknet ID 0x05dbdedc...a9af at block 60000, tx
 *    0x35ae1fd4...19f3), so the declared name is the only thing that tells them apart.
 * 3. The raw felts prove the types the decoded JSON no longer carries: `data` holds at least
 *    two felts, the last two are `low` and `high` below `2 ** 128` with
 *    `value == low + high * 2 ** 128`, and the two felts before them, in keys followed by data,
 *    are `from` and `to`. This rejects a `value` of one felt and an amount serialized in keys,
 *    as the Sierra ERC721 does.
 *
 * Rows that fail 2 or 3 are excluded as `not_erc20_transfer`, with the failed check in
 * `detail`. Decimals come only from `options.decimals`, never from a guess.
 *
 * Known limit: a `Transfer` nested under a variant that is not `#[flat]` has the outer variant's
 * selector as its first key, so when its row did not decode it does not look like a `Transfer`
 * and is left out of `excluded`. The rule also inherits the limit of `decodeEvents` on events
 * emitted through `library_call`: check 3 guards against a wrong `ok`, it does not prove one.
 */
export function tokenTransfers(
	rows: readonly EventRow[],
	options: TokenTransfersOptions = {},
): TokenTransfers {
	const decimals = decimalsByToken(options.decimals);
	const transfers: TokenTransfer[] = [];
	const excluded: ExcludedTransfer[] = [];
	for (const row of rows) {
		if (!isCandidate(row)) continue;
		const exclude = (reason: ExclusionReason, detail: string | null) =>
			excluded.push({
				blockNumber: row.blockNumber,
				transactionHash: row.transactionHash,
				transactionIndex: row.transactionIndex,
				eventIndex: row.eventIndex,
				contractAddress: row.contractAddress,
				reason,
				detail,
			});
		if (row.decodeStatus !== "ok") {
			exclude(row.decodeStatus, row.decodeError);
			continue;
		}
		const transfer = readTransfer(row);
		if ("detail" in transfer) {
			exclude("not_erc20_transfer", transfer.detail);
			continue;
		}
		const tokenDecimals = decimals.get(felt(row.contractAddress)) ?? null;
		transfers.push({
			blockNumber: row.blockNumber,
			blockHash: row.blockHash,
			blockTimestamp: row.blockTimestamp,
			date: row.date,
			transactionHash: row.transactionHash,
			transactionIndex: row.transactionIndex,
			eventIndex: row.eventIndex,
			tokenAddress: row.contractAddress,
			from: `0x${transfer.from.toString(16)}`,
			to: `0x${transfer.to.toString(16)}`,
			amount: transfer.amount,
			decimals: tokenDecimals,
			amountAdjusted:
				tokenDecimals === null
					? null
					: adjustAmount(transfer.amount, tokenDecimals),
		});
	}
	return { transfers, excluded };
}
