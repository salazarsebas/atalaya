import { selector } from "@atalaya/decoder";
import { type DecodeStatus, type EventRow, felt } from "@atalaya/storage";
import { pairReaders, readCreations } from "./dex-pairs";
import {
	adjustAmount,
	decimalsByToken,
	hex,
	integer,
	leafName,
	shape,
} from "./shared";

/**
 * The protocols whose swaps the table reads:
 *
 * - `ekubo`: the Ekubo Core, 0x05dd3d2f...4b4b.
 * - `jediswap_v1`: the pairs of the JediSwap V1 factory, 0x00dad44c...c2fd. Not JediSwap V2.
 * - `10kswap`: the pairs of the 10KSwap factory, 0x01c0a36e...87a2.
 * - `nostra`: the normal and stable pairs of the Nostra factories, 0x0352e14b...f050 and
 *   0x02a93ef8...7527.
 * - `starkdefi`: the volatile and stable pairs of the StarkDefi factory, 0x02721f5a...e08e.
 */
export type DexProtocol =
	"ekubo" | "jediswap_v1" | "10kswap" | "nostra" | "starkdefi";

/** One swap on one pool. A swap routed through several pools is one row per pool. */
export interface DexTrade {
	blockNumber: number;
	blockHash: string;
	/** Unix time in seconds. */
	blockTimestamp: number;
	/** UTC date of the block timestamp, as `YYYY-MM-DD`. */
	date: string;
	transactionHash: string;
	transactionIndex: number;
	eventIndex: number;
	/** The contract that emitted the swap: for `ekubo`, the Core; for the others, the pair. */
	contractAddress: string;
	protocol: DexProtocol;
	/**
	 * The pool, as text. For `ekubo`, which has no contract per pool, its pool key as canonical
	 * felts joined by colons: `token0:token1:fee:tickSpacing:extension`, for example
	 * `0x49d3...4dc7:0x53c9...68a8:0x20c49ba5e353f80000000000000000:0x3e8:0x0`. This is not
	 * Ekubo's hashed pool id. For the others, the pair's address as a canonical felt.
	 */
	pool: string;
	/**
	 * Canonical felt. The address that called swap on the pool, as the swap event names it, which
	 * is usually a router, an aggregator or another contract rather than the account that signed
	 * the transaction. For `ekubo`, the `locker`: the contract holding the Core's lock that called
	 * `swap`, or the contract the lock was forwarded to. For the others, the `sender` of the
	 * pair's `Swap`: the caller of the pair's `swap`.
	 */
	trader: string;
	/** The token the pool received. */
	tokenSold: string;
	/** What the pool received, in the token's smallest unit, pool fee included. */
	amountSold: bigint;
	/** `decimals()` of `tokenSold` as given in `DexTradesOptions`, or null when not given. */
	decimalsSold: number | null;
	/** `amountSold` divided by `10 ** decimalsSold`, as `TokenTransfer.amountAdjusted`. */
	amountSoldAdjusted: string | null;
	/** The token the pool paid out. */
	tokenBought: string;
	/** What the pool paid out, in the token's smallest unit. */
	amountBought: bigint;
	/** `decimals()` of `tokenBought` as given in `DexTradesOptions`, or null when not given. */
	decimalsBought: number | null;
	/** `amountBought` divided by `10 ** decimalsBought`, as `TokenTransfer.amountAdjusted`. */
	amountBoughtAdjusted: string | null;
}

/**
 * Why a swap or pair creation event the table reads is not in it: its `DecodeStatus` when it was
 * not decoded, or
 *
 * - `unknown_class`: the contract runs a class that is not one of the recorded mainnet versions,
 *   so the layout of its event is not known.
 * - `unknown_pool`: a pair class emitted the swap, but no creation event of the protocol's
 *   factories in the input names the contract, so its tokens are not known. The creation may be
 *   missing from the input, or another factory deployed the same class: 0xd018832f...9a53
 *   deployed two pairs of the 10KSwap pair class in blocks 46213 and 46216.
 * - `unexpected_fields`: the decoded fields are not those the event declares.
 * - `inconsistent_event`: the fields contradict how the protocol computes them, for example both
 *   Ekubo deltas have the same sign, a pair swap moves nothing in, or two creations name one pair
 *   with other tokens.
 * - `not_a_trade`: one token or neither moves, so there is no token both sold and bought.
 * - `ambiguous_trade`: a pair swap where both tokens flow in, both flow out, or both do both, so
 *   the event does not say which amounts are the trade. A pair computes what it received as its
 *   balance above its reserves, so this includes tokens sent to it before the swap: in block
 *   23431, tx 0x4ab6ef3a...77a0, a JediSwap pair took 5e13 wei of ETH and 10000 of USDC and paid
 *   out 90940 USDC, while the transfers show the trader sent only the ETH and the USDC was already
 *   in the pair. Netting each token would report 80940 USDC bought where 90940 were paid out, so
 *   no amount is netted and the swap is excluded.
 */
export type DexExclusionReason =
	| Exclude<DecodeStatus, "ok">
	| "unknown_class"
	| "unknown_pool"
	| "unexpected_fields"
	| "inconsistent_event"
	| "not_a_trade"
	| "ambiguous_trade";

export interface ExcludedDexEvent {
	blockNumber: number;
	transactionHash: string;
	transactionIndex: number;
	eventIndex: number;
	contractAddress: string;
	protocol: DexProtocol;
	reason: DexExclusionReason;
	/** The row's `decodeError`, or which check a decoded row failed. */
	detail: string | null;
}

export interface DexTradesOptions {
	/** `decimals()` of each token, by address, as for `tokenTransfers`. */
	decimals?: ReadonlyMap<string, number>;
}

export interface DexTrades {
	trades: DexTrade[];
	excluded: ExcludedDexEvent[];
}

export type Swap = Pick<
	DexTrade,
	| "pool"
	| "trader"
	| "tokenSold"
	| "amountSold"
	| "tokenBought"
	| "amountBought"
>;

/** What a protocol makes of a row it reads: a swap, or why it is excluded. */
export type Reading =
	{ swap: Swap } | { reason: DexExclusionReason; detail: string | null };

export interface Reader {
	protocol: DexProtocol;
	/** Whether the row is one of the protocol's swap events, decoded or not. */
	reads(row: EventRow): boolean;
	/** Reads a row that `reads` accepted and that decoded. */
	read(row: EventRow): Reading;
}

/**
 * Ekubo's `i129`, a `{ mag: u128, sign: bool }` struct (src/types/i129.cairo), as a signed value.
 * `sign` with a zero `mag` is zero, as that file states.
 */
function i129(value: unknown, path: string): bigint | string {
	const fields = shape(value, ["mag", "sign"], path);
	if (typeof fields === "string") return fields;
	const mag = integer(fields.mag, `${path}.mag`);
	if (typeof mag === "string") return mag;
	if (typeof fields.sign !== "boolean") return `${path}.sign is not a bool`;
	return fields.sign ? -mag : mag;
}

/** The Ekubo Core on mainnet, deployed in block 165387. */
const EKUBO_CORE = felt(
	"0x00000005dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b",
);

/**
 * Every class of the Ekubo Core that emitted `Swapped` on mainnet, with the first block it ran
 * in. The list comes from `starknet_getClassHashAt` sampled over the Core's history and bisected
 * to each change, where the class at the block before differs; the Core's `ClassHashReplaced`
 * event in that block names the new class for every change. A class missed this way fails closed
 * as `unknown_class`. Each declares the same `Swapped` fields; `params.skip_ahead`, which is not
 * read, is a `u32` before block 348188 and a `u128` from it.
 *
 * Left out: the class the Core was deployed with in block 165387, 0x1de6097c...7977, which
 * emitted no swap, and the migration class 0x359c9d24...f2cb, which the Core ran only inside tx
 * 0x5447dbd4...1306 of block 935991. Its two `Swapped` events move nothing.
 *
 * By design, the class registry gives no class to any event of a contract in a block where it
 * replaced its class, so every Core event of the Core's upgrade blocks, the first block of each
 * class below and the migration block among them, is excluded as `ambiguous_class`.
 */
const EKUBO_CLASSES = new Set(
	[
		// From block 170237.
		"0x7ed501417cd88d204d175ce7f9a75ce4d67d6fc1ece242846a063a370f47eb5",
		// From block 271544.
		"0xa40dddfbb7b90c901c659a7484b792fde8fe2b46e74327269f829a651d3b4a",
		// From block 348188.
		"0x8e44da7924f4807d4200f8ff9938182e0bd6841dcb62ef397fcfd7fb2ff1e0",
		// From block 386743.
		"0x2e63809f65e4e90ac2d9bb18e2aba62d9d921a2203c4b76a02b738cae1252b9",
		// From block 387142.
		"0x4c8ec3836c7ac443961e9f585ee0886265cb43531a87d2d90402d80b0c46d64",
		// From block 426006.
		"0x24f1332f6679ebd2af9d128ad6b3dd0ad34e877c077dbd9432badaffa791ed5",
		// From block 501677.
		"0x5c791efb657d7e50c71338fba911597aab2f4e6e28252069e32b0ecc3bcc517",
		// From block 502798.
		"0x525c8e57dd5981e6f204a73e0d00f4d877d24fdcda4daec4c52431b699f73c4",
		// From block 505093.
		"0x235c2ba2b4e39334f112ed947edfc4f085e2d1dd93d7632e4533137f5a20fd3",
		// From block 508322.
		"0x75fb9ed9ffeeea7a5f79e08c5f73edbcaf555ba89d1fa29fd59dff0faacd756",
		// From block 528102.
		"0x5a6eb147ea922a41aa8f289c730e30c2bcdd8fb51da0fce62395cddea68eb35",
		// From block 592575.
		"0x66993538fb9a478b2b5f7a0cda6898f4048c13d3ac0deca0b51452cb07a4d8a",
		// From block 609595.
		"0x55aba2d9ef09a504dabbec06a2101cc18eb5b0960517524047c06eae842fa25",
		// From block 629533.
		"0x12f033a0a693baf071de2fdf4103cd6c091778a7d7ac75c5fedc7f69e0fbee",
		// From block 630195.
		"0x3e8d67c8817de7a2185d418e88d321c89772a9722b752c6fe097192114621be",
		// From block 691381.
		"0x30e64ecb769ff832478ed5ce52fc5b81ffc7d32dd36cd9b8937135683339a2c",
		// From block 904749.
		"0x4ebb580a954b912c1e758e9f8f4ea132692e9596479760da0a354ccea35692c",
		// From block 935991.
		"0x27ecc7248234ceab3de3c5c830cca29d56468d801023bc97337134f5c6e871b",
		// From block 996405.
		"0x2a6f52c3635211b907467b53e3a712be41f0115d03f9d5903d448a1cd4f6f5c",
		// From block 5949758.
		"0x577604a2611c851e9cfc4da2ba7f7fc1d44a9327cc734d68b2b271340a6551c",
		// From block 12569387.
		"0x423df19e032f2d9bf9bb5bc1ea96db2b06d4c752c8c130cba7d577eed1de20a",
	].map(felt),
);

const SWAPPED = selector("Swapped");

/**
 * Ekubo's `Swapped`, emitted by `swap` in src/core.cairo of EkuboProtocol/starknet-contracts
 * (cited at 195e0c0d). `delta` is the change in the Core's balances (src/types/delta.cairo):
 * the token with a positive delta is the one the pool received, the one with a negative delta
 * the one it paid out. `swap` sets the delta of the token `params.is_token1` names to
 * `params.amount` minus what is left of it, so it has the sign of `params.amount` and no larger
 * magnitude, and the other delta to a magnitude with the opposite sign. The pool key must have
 * `token0 < token1` and a non-zero `token0` (`check_valid`, src/types/keys.cairo).
 */
const ekubo: Reader = {
	protocol: "ekubo",
	reads: (row) =>
		felt(row.contractAddress) === EKUBO_CORE &&
		(row.decodeStatus === "ok"
			? leafName(row) === "Swapped"
			: row.keys[0] !== undefined && BigInt(row.keys[0]) === SWAPPED),
	read(row) {
		if (!EKUBO_CLASSES.has(felt(row.classHash ?? "0x0"))) {
			return {
				reason: "unknown_class",
				detail: `class ${row.classHash} is not a mainnet version`,
			};
		}
		const fields = readEkubo(JSON.parse(row.decoded ?? "null"));
		if (typeof fields === "string") {
			return { reason: "unexpected_fields", detail: fields };
		}
		const { locker, key, amount, isToken1, delta0, delta1 } = fields;
		if (key.token0 === 0n || key.token0 >= key.token1) {
			return {
				reason: "inconsistent_event",
				detail: "pool key tokens are not sorted and non-zero",
			};
		}
		if (delta0 === 0n || delta1 === 0n) {
			return {
				reason: "not_a_trade",
				detail:
					delta0 === delta1
						? "neither amount moves"
						: `only amount${delta0 === 0n ? 1 : 0} moves`,
			};
		}
		if (delta0 > 0n === delta1 > 0n) {
			return {
				reason: "inconsistent_event",
				detail: "both deltas have the same sign",
			};
		}
		const specified = isToken1 ? delta1 : delta0;
		const abs = (value: bigint) => (value < 0n ? -value : value);
		if (specified > 0n !== amount > 0n || abs(specified) > abs(amount)) {
			return {
				reason: "inconsistent_event",
				detail: "the delta of the specified token is not within params.amount",
			};
		}
		const [sold, bought] = delta0 > 0n ? [0, 1] : [1, 0];
		const tokens = [key.token0, key.token1];
		const deltas = [delta0, delta1];
		return {
			swap: {
				pool: [key.token0, key.token1, key.fee, key.tickSpacing, key.extension]
					.map(hex)
					.join(":"),
				trader: hex(locker),
				tokenSold: hex(tokens[sold] as bigint),
				amountSold: deltas[sold] as bigint,
				tokenBought: hex(tokens[bought] as bigint),
				amountBought: -(deltas[bought] as bigint),
			},
		};
	},
};

/** The fields of a decoded `Swapped` the table reads, or which one is not as declared. */
function readEkubo(decoded: unknown) {
	const top = shape(
		decoded,
		[
			"locker",
			"pool_key",
			"params",
			"delta",
			"sqrt_ratio_after",
			"tick_after",
			"liquidity_after",
		],
		"Swapped",
	);
	if (typeof top === "string") return top;
	const key = shape(
		top.pool_key,
		["token0", "token1", "fee", "tick_spacing", "extension"],
		"pool_key",
	);
	if (typeof key === "string") return key;
	const params = shape(
		top.params,
		["amount", "is_token1", "sqrt_ratio_limit", "skip_ahead"],
		"params",
	);
	if (typeof params === "string") return params;
	const delta = shape(top.delta, ["amount0", "amount1"], "delta");
	if (typeof delta === "string") return delta;
	if (typeof params.is_token1 !== "boolean") {
		return "params.is_token1 is not a bool";
	}
	const values = [
		integer(top.locker, "locker"),
		integer(key.token0, "pool_key.token0"),
		integer(key.token1, "pool_key.token1"),
		integer(key.fee, "pool_key.fee"),
		integer(key.tick_spacing, "pool_key.tick_spacing"),
		integer(key.extension, "pool_key.extension"),
		i129(params.amount, "params.amount"),
		i129(delta.amount0, "delta.amount0"),
		i129(delta.amount1, "delta.amount1"),
	];
	const failed = values.find((value) => typeof value === "string");
	if (failed !== undefined) return failed;
	const [locker, token0, token1, fee, tickSpacing, extension, amount] =
		values as bigint[];
	return {
		locker: locker as bigint,
		key: {
			token0: token0 as bigint,
			token1: token1 as bigint,
			fee: fee as bigint,
			tickSpacing: tickSpacing as bigint,
			extension: extension as bigint,
		},
		amount: amount as bigint,
		isToken1: params.is_token1,
		delta0: values[7] as bigint,
		delta1: values[8] as bigint,
	};
}

/**
 * Builds `dex.trades` from decoded event rows: one row per swap on one pool, in input order, and
 * every swap or pair creation event that is not one in `excluded` with the reason, in input
 * order.
 *
 * Ekubo: whose swaps are the Core's `Swapped` events (see `ekubo` for how a row is read).
 * A row is read when it comes from the Core and its leaf name, or the selector of an undecoded
 * row, is `Swapped`. It becomes a trade only when its status is `ok`, the Core runs one of the
 * recorded classes, its decoded fields are exactly those `Swapped` declares, and exactly one
 * delta is positive and the other negative, consistent with `params`. Events of other contracts
 * named `Swapped` are not read.
 *
 * The Uniswap V2 style pairs of `jediswap_v1`, `10kswap`, `nostra` and `starkdefi` (see
 * `dex-pairs.ts` for the factories and classes of each): a pair is known only from the
 * `PairCreated` or `StablePairCreated` of one of its protocol's factories, whose first three
 * fields give token0, token1 and the pair. A creation row is read when it comes from a factory;
 * it names its pair only when its status is `ok`, the factory runs one of the recorded classes
 * (for JediSwap, the recorded proxy and implementation), its fields are exactly those that class
 * declares, and `0 < token0 < token1` with a non-zero pair; otherwise it is excluded. A row named
 * `Swap` (or with its selector, undecoded) is read:
 *
 * - from a pair a valid creation in the input names, under that creation's protocol: when the
 *   pair's row does not carry one of that protocol's pair classes it is `unknown_class`, and when
 *   two valid creations name the pair with other tokens or protocols, `inconsistent_event`, with
 *   both creations in the detail. A creation repeated with the same values is not a conflict;
 * - from any other contract running one of a protocol's pair classes, as `unknown_pool`.
 *
 * A pair swap is a trade when exactly one token flowed in and the other out: `amount0In` and
 * `amount1Out` alone non-zero sell token0 for token1, `amount1In` and `amount0Out` the reverse.
 * Sold is the amount in, pool fee included, bought the amount out; trader is `sender`. No amount
 * in or none out is `inconsistent_event` (every pair asserts both); one token alone moving is
 * `not_a_trade`; both tokens in, both out, or both is `ambiguous_trade`. Other `Swap` events,
 * from pairs of other factories, JediSwap V2 pools or aggregators, are not read.
 *
 * The input must hold every event of the pairs of whole transactions for the blocks processed,
 * plus the factories' creation events of every pair whose swaps are processed, from any earlier
 * block: pairs are known only from them. Their order in the input does not matter.
 *
 * A multi-hop swap, through a router or an aggregator, is one row per pool it crosses, in event
 * order; rows are never merged across hops or with the aggregator's own events, which are not
 * read: they repeat the pool swaps they route.
 *
 * Every Core event of a block in which the Core replaced its class, each first block listed in
 * `EKUBO_CLASSES`, comes from the registry as `ambiguous_class` and is excluded with that reason:
 * which class emitted it is not known for certain.
 *
 * Decimals come only from `options.decimals`, never from a guess.
 */
export function dexTrades(
	rows: readonly EventRow[],
	options: DexTradesOptions = {},
): DexTrades {
	const decimals = decimalsByToken(options.decimals);
	const adjusted = (token: string, amount: bigint) => {
		const value = decimals.get(token) ?? null;
		return [
			value,
			value === null ? null : adjustAmount(amount, value),
		] as const;
	};
	const { pairs, excluded: creations } = readCreations(rows);
	const readers: readonly Reader[] = [ekubo, ...pairReaders(pairs)];
	const trades: DexTrade[] = [];
	const excluded: ExcludedDexEvent[] = [];
	for (const row of rows) {
		const creation = creations.get(row);
		const reader = readers.find((candidate) => candidate.reads(row));
		let protocol: DexProtocol;
		let reading: Reading;
		if (creation !== undefined) {
			({ protocol } = creation);
			reading = creation;
		} else if (reader !== undefined) {
			protocol = reader.protocol;
			reading =
				row.decodeStatus === "ok"
					? reader.read(row)
					: { reason: row.decodeStatus, detail: row.decodeError };
		} else {
			continue;
		}
		if ("reason" in reading) {
			excluded.push({
				blockNumber: row.blockNumber,
				transactionHash: row.transactionHash,
				transactionIndex: row.transactionIndex,
				eventIndex: row.eventIndex,
				contractAddress: row.contractAddress,
				protocol,
				reason: reading.reason,
				detail: reading.detail,
			});
			continue;
		}
		const { swap } = reading;
		const [decimalsSold, amountSoldAdjusted] = adjusted(
			swap.tokenSold,
			swap.amountSold,
		);
		const [decimalsBought, amountBoughtAdjusted] = adjusted(
			swap.tokenBought,
			swap.amountBought,
		);
		trades.push({
			blockNumber: row.blockNumber,
			blockHash: row.blockHash,
			blockTimestamp: row.blockTimestamp,
			date: row.date,
			transactionHash: row.transactionHash,
			transactionIndex: row.transactionIndex,
			eventIndex: row.eventIndex,
			contractAddress: row.contractAddress,
			protocol,
			...swap,
			decimalsSold,
			amountSoldAdjusted,
			decimalsBought,
			amountBoughtAdjusted,
		});
	}
	return { trades, excluded };
}
