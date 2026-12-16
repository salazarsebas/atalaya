import { selector } from "@atalaya/decoder";
import { type EventRow, felt } from "@atalaya/storage";
import type { DexExclusionReason, DexProtocol, Reader, Reading } from "./dex";
import { hex, integer, leafName, shape } from "./shared";

type PairProtocol = Exclude<DexProtocol, "ekubo">;

/**
 * A Uniswap V2 style protocol: factories that create pairs, and the pair classes whose `Swap`
 * the table reads.
 *
 * - `factories`: for each factory address, its recorded classes and, for each, the creation
 *   events it declares with their fields in declared order. The first three fields are always
 *   token0, token1 and the pair.
 * - `pairs`: each recorded pair class with its `Swap` fields in declared order: the caller of
 *   `swap`, amount0 in, amount1 in, amount0 out, amount1 out and the recipient.
 * - `proxies`: for a protocol whose contracts are Cairo 0 proxies, the proxy class of the pairs
 *   and of the factory. The classes above are then implementation classes: a row must carry the
 *   proxy class as `classHash` and one of them as `implementationClassHash`.
 */
interface PairSpec {
	protocol: PairProtocol;
	factories: ReadonlyMap<
		string,
		ReadonlyMap<string, Readonly<Record<string, readonly string[]>>>
	>;
	pairs: ReadonlyMap<string, readonly string[]>;
	proxies?: { pair: string; factory: string };
}

const fields = (entries: [string, readonly string[]][]) =>
	new Map(entries.map(([classHash, names]) => [felt(classHash), names]));
const factory = (
	entries: [string, Readonly<Record<string, readonly string[]>>][],
) => new Map(entries.map(([classHash, events]) => [felt(classHash), events]));

const CAMEL_SWAP = [
	"sender",
	"amount0In",
	"amount1In",
	"amount0Out",
	"amount1Out",
	"to",
] as const;
const SNAKE_SWAP = [
	"sender",
	"amount_0_in",
	"amount_1_in",
	"amount_0_out",
	"amount_1_out",
	"to",
] as const;

/**
 * Every class below was found by sampling `starknet_getClassHashAt` (and for JediSwap the
 * `Proxy_implementation_hash` slot, with `starknet_getStorageAt`) ten times over the life of
 * every pair and factory, from the block after its creation to block 19584376, and bisecting
 * each change to the block where the value at the block before differs. A class kept is one in
 * which a `Swap` or a creation event was emitted on mainnet. A class missed this way fails closed
 * as `unknown_class`. As for Ekubo, the registry gives no class to the events of a contract in a
 * block where it replaced its class, so they are excluded as `ambiguous_class`.
 */
const SPECS: readonly PairSpec[] = [
	/**
	 * JediSwap V1 (jediswaplabs/JediSwap, cited at 15fa9f2): `Factory.cairo` and `Pair.cairo`
	 * behind the OpenZeppelin proxies `FactoryProxy.cairo` and `PairProxy.cairo`. Every one of
	 * the 1051 pairs ran implementation 0x2b39bc3f...0d3b from its creation (block 10766 for the
	 * first) to block 19584376; the factory, implementation 0x2580632f...941a from block 5984.
	 */
	{
		protocol: "jediswap_v1",
		factories: new Map([
			[
				felt(
					"0x00dad44c139a476c7a17fc8141e6db680e9abc9f56fe249a105094c44382c2fd",
				),
				factory([
					[
						"0x2580632f25bbee45da5a1a1ef49d03a984f78dde4019069aa9f25aac06f941a",
						{ PairCreated: ["token0", "token1", "pair", "total_pairs"] },
					],
				]),
			],
		]),
		pairs: fields([
			[
				"0x2b39bc3f4c1fd5bef8b7d21504c44e0da59cf27b350551b13d913da52e40d3b",
				CAMEL_SWAP,
			],
		]),
		proxies: {
			pair: felt(
				"0x7b5cd6a6949cc1730f89d795f2442f6ab431ea6c9a5be00685d50f97433c5eb",
			),
			factory: felt(
				"0x26fe8ea36ec7703569cfe4693b05102940bf122647c4dbf0abc0bb919ce27bd",
			),
		},
	},
	/**
	 * 10KSwap (10k-swap/10k_swap-contracts, cited at c47f2e1): `l0k_factory.cairo` and
	 * `l0k_pair.cairo`, whose README names this factory and pair class. The factory ran class
	 * 0x55373ed0...2df3 from block 5058 and all 15 of its pairs class 0x231adde4...e06f.
	 */
	{
		protocol: "10kswap",
		factories: new Map([
			[
				felt(
					"0x01c0a36e26a8f822e0d81f20a5a562b16a8f8a3dfd99801367dd2aea8f1a87a2",
				),
				factory([
					[
						"0x55373ed0e387ba6117b7bf65fa4a67af582f8de4e2a20cc75669d26ddb2df3",
						{ PairCreated: ["token0", "token1", "pair", "index"] },
					],
				]),
			],
		]),
		pairs: fields([
			[
				"0x231adde42526bad434ca2eb983efdd64472638702f87f97e6e3c084f264e06f",
				CAMEL_SWAP,
			],
		]),
	},
	/**
	 * Nostra pools, whose source is not public: the fields come from the recorded ABIs
	 * (`nostra_pools::factory::Factory`, `PairComponent::Swap`, and `Pair::Swap` in the first
	 * class), and the meaning of the amounts from the ERC20 transfers of the recorded swaps, which
	 * the tests check for every class. Two factories, each creating normal pairs with
	 * `PairCreated` and stable pairs with `StablePairCreated`, tokens in keys and the rest in data.
	 *
	 * Old factory: class 0x43c2ac73...619d from block 514745, 0x72ccf820...6971 from block
	 * 535498. Left out: 0x5752998e...060a, which it ran from block 534585 and which created no
	 * pair. New factory: 0x43f9cd53...c8f from block 611473, 0x64de9531...ab6 from block 623841.
	 *
	 * Pairs: 0x652ad70e...0934 from block 514756, 0x4f984948...aec from block 535502;
	 * stable pairs 0x54262acd...7470 from block 535520, 0x7d932bad...a022 from block 570154,
	 * 0x2e4fbe1c...0b from block 621748. Left out: 0x7d94545a...2b54, which two pairs ran in
	 * blocks 555977 to 556661 without a `Swap`.
	 */
	{
		protocol: "nostra",
		factories: new Map([
			[
				felt(
					"0x0352e14b9bdc0138e48b55d45914b059f0388284c77a23a97776e6197852f050",
				),
				factory([
					[
						"0x43c2ac7389631e4a13534eadcc04d7930c2aee62f3c13aee49b406f0b48619d",
						{ PairCreated: ["token_0", "token_1", "pair", "total_pairs"] },
					],
					[
						"0x72ccf820489b6a1ec30cfd68d045ef24929373284921bf199c00dbb6baf6971",
						{
							PairCreated: ["token_0", "token_1", "pair", "total_pairs"],
							StablePairCreated: ["token_0", "token_1", "pair", "total_pairs"],
						},
					],
				]),
			],
			[
				felt(
					"0x02a93ef8c7679a5f9b1fcf7286a6e1cadf2e9192be4bcb5cb2d1b39062697527",
				),
				factory(
					[
						"0x43f9cd5319a0f7c3d4c5c50f6dab440915e34ae9b906b871b576f1320b8fc8f",
						"0x64de9531932fbfb3959d0ebccf9b513ec3f2231e4f83383968af1babe603ab6",
					].map((classHash) => [
						classHash,
						{
							PairCreated: ["token_0", "token_1", "pair"],
							StablePairCreated: ["token_0", "token_1", "pair"],
						},
					]),
				),
			],
		]),
		pairs: fields(
			[
				"0x652ad70e5978e84fb886ebe5a0a85f2352281b67488b42fb4f085fe98110934",
				"0x4f9849485e35f4a1c57d69b297feda94e743151f788202a6d731173babf4aec",
				"0x54262acdda5a51fb77b3d7a3e977cfe056f34faf5e75e793afea58026aa7470",
				"0x7d932bada070262a966bf3bdbd41fecf4d69d9c00c03e674d92d69b2dc7a022",
				"0x2e4fbe1c458eb6ec7a5b15d78674bb6fbfd5872aca0fe920d462bd6fb8ed0b",
			].map((classHash) => [classHash, SNAKE_SWAP]),
		),
	},
	/**
	 * StarkDefi (Starkdefi/StarkDefi, cited at 32b67bf): `factory.cairo` and `Pair.cairo`, one
	 * pair class for volatile and stable pairs. `Swap` has `sender` and `to` in keys. The factory
	 * ran class 0x6c77d54b...ec8 from block 437134. Pairs: 0xaef408ec...f9 from block 437277,
	 * 0x30ca5759...e9f from block 654084, 0x1617d595...274 from block 1478971, 0x63c46ccd...05c
	 * from block 8094369 and 0x4a56a2e3...2b1 from block 8096853.
	 */
	{
		protocol: "starkdefi",
		factories: new Map([
			[
				felt(
					"0x02721f5ab785ae5e13b276ca9d41e859b7b150440a288a7826ba5e27dd05e08e",
				),
				factory([
					[
						"0x6c77d54bfca18537162f6a2c67db81783c6c414edb68a1117b56b1e48b9ec8",
						{
							PairCreated: ["tokenA", "tokenB", "pair", "pair_count", "stable"],
						},
					],
				]),
			],
		]),
		pairs: fields(
			[
				"0xaef408ec73c83edbc42d00af164ae8073404aa665b9895041c705c871809f9",
				"0x30ca57592ec02e083d3fefd0245b2c10ca15a3d7f1c88e6675db051f94c2e9f",
				"0x1617d595a01803c0e31ead2b2afaa2557d244082ac21e42485e97753e8b3274",
				"0x63c46ccdc3f160cc701e34179c6066949d6465693b7464ed4e643262513c05c",
				"0x4a56a2e38b5d525a6d441e8d40d8546f6599442f1f8b8e466e45063592872b1",
			].map((classHash) => [classHash, CAMEL_SWAP]),
		),
	},
];

const SWAPS = new Map([[selector("Swap"), "Swap"]]);
const CREATIONS = new Map(
	["PairCreated", "StablePairCreated"].map((name) => [selector(name), name]),
);

/** The event name of a row: its leaf name, or for an undecoded row the name of its selector. */
function nameOf(row: EventRow, names: ReadonlyMap<bigint, string>) {
	if (row.decodeStatus === "ok") return leafName(row);
	const key = row.keys[0];
	return key === undefined ? undefined : names.get(BigInt(key));
}

/**
 * The class whose layout a row was decoded with, or why it is not one the spec allows: for a
 * protocol of Cairo 0 proxies, the implementation class of a row carrying `proxy`.
 */
function classOf(
	row: EventRow,
	allowed: ReadonlyMap<string, unknown>,
	proxy: string | undefined,
): string | { detail: string } {
	const classHash = felt(row.classHash ?? "0x0");
	if (proxy === undefined) {
		return allowed.has(classHash) && row.implementationClassHash === null
			? classHash
			: { detail: `class ${row.classHash} is not a mainnet version` };
	}
	const implementation = felt(row.implementationClassHash ?? "0x0");
	return classHash === proxy && allowed.has(implementation)
		? implementation
		: {
				detail: `proxy class ${row.classHash} with implementation ${row.implementationClassHash} is not a mainnet version`,
			};
}

interface Pair {
	protocol: PairProtocol;
	token0: bigint;
	token1: bigint;
	/** Where its creation is, as `transactionHash:eventIndex`. */
	createdAt: string;
	/** Set when another creation in the input names the pair with other tokens or protocol. */
	conflict?: string;
}

type Exclusion = { reason: DexExclusionReason; detail: string | null };
const exclude = (
	reason: DexExclusionReason,
	detail: string | null,
): Exclusion => ({ reason, detail });

/** A creation row read with `spec`: the pair it names, or why it is excluded. */
function readCreation(
	row: EventRow,
	spec: PairSpec,
	classes: ReadonlyMap<string, Readonly<Record<string, readonly string[]>>>,
	name: string,
): Exclusion | { pair: bigint; token0: bigint; token1: bigint } {
	if (row.decodeStatus !== "ok") {
		return exclude(row.decodeStatus, row.decodeError);
	}
	const classHash = classOf(row, classes, spec.proxies?.factory);
	if (typeof classHash !== "string") {
		return exclude("unknown_class", classHash.detail);
	}
	const names = classes.get(classHash)?.[name];
	if (names === undefined) {
		return exclude(
			"unexpected_fields",
			`class ${classHash} declares no ${name}`,
		);
	}
	const decoded = shape(JSON.parse(row.decoded ?? "null"), names, name);
	if (typeof decoded === "string") return exclude("unexpected_fields", decoded);
	const values = names
		.slice(0, 3)
		.map((field) => integer(decoded[field], `${name}.${field}`));
	const failed = values.find((value) => typeof value === "string");
	if (failed !== undefined) return exclude("unexpected_fields", failed);
	const [token0, token1, pair] = values as [bigint, bigint, bigint];
	if (token0 === 0n || token0 >= token1 || pair === 0n) {
		return exclude(
			"inconsistent_event",
			`${name} tokens are not sorted and non-zero, or its pair is zero`,
		);
	}
	return { pair, token0, token1 };
}

/**
 * Reads the creation events of every factory in `rows`: the pairs they name, and for each
 * creation row that is not one, why. Input order does not matter.
 */
export function readCreations(rows: readonly EventRow[]) {
	const pairs = new Map<string, Pair>();
	const excluded = new Map<EventRow, Exclusion & { protocol: DexProtocol }>();
	for (const row of rows) {
		const contract = felt(row.contractAddress);
		const spec = SPECS.find((item) => item.factories.has(contract));
		const classes = spec?.factories.get(contract);
		const name = nameOf(row, CREATIONS);
		if (spec === undefined || classes === undefined) continue;
		if (name !== "PairCreated" && name !== "StablePairCreated") continue;
		const reading = readCreation(row, spec, classes, name);
		if ("reason" in reading) {
			excluded.set(row, { ...reading, protocol: spec.protocol });
			continue;
		}
		const address = hex(reading.pair);
		const createdAt = `${felt(row.transactionHash)}:${row.eventIndex}`;
		const known = pairs.get(address);
		if (known === undefined) {
			pairs.set(address, {
				protocol: spec.protocol,
				token0: reading.token0,
				token1: reading.token1,
				createdAt,
			});
		} else if (
			known.protocol !== spec.protocol ||
			known.token0 !== reading.token0 ||
			known.token1 !== reading.token1
		) {
			known.conflict ??= `pair ${address} is created by ${known.createdAt} and by ${createdAt} with other tokens or protocol`;
		}
	}
	return { pairs, excluded };
}

/**
 * What a `Swap` says: `In` is what the pair received of a token, `Out` what it paid out, as each
 * pair's `swap` computes them (`balance - (reserve - out)` for `In`, after the `Out` transfers).
 */
function readAmounts(
	sender: bigint,
	[in0, in1, out0, out1]: readonly bigint[],
	token0: bigint,
	token1: bigint,
	pool: string,
): Reading {
	const flows = (amount: bigint | undefined) => (amount ?? 0n) > 0n;
	const [i0, i1, o0, o1] = [in0, in1, out0, out1].map(flows);
	if (!i0 && !i1) {
		return exclude("inconsistent_event", "no amount flows in");
	}
	if (!o0 && !o1) {
		return exclude("inconsistent_event", "no amount flows out");
	}
	if (!i1 && !o1) return exclude("not_a_trade", "only token0 moves");
	if (!i0 && !o0) return exclude("not_a_trade", "only token1 moves");
	const sold = i0 && o1 && !i1 && !o0 ? 0 : i1 && o0 && !i0 && !o1 ? 1 : null;
	if (sold === null) {
		return exclude(
			"ambiguous_trade",
			i0 && i1 && o0 && o1
				? "both tokens flow in and out"
				: i0 && i1
					? "both tokens flow in"
					: "both tokens flow out",
		);
	}
	const tokens = [token0, token1];
	return {
		swap: {
			pool,
			trader: hex(sender),
			tokenSold: hex(tokens[sold] as bigint),
			amountSold: (sold === 0 ? in0 : in1) as bigint,
			tokenBought: hex(tokens[1 - sold] as bigint),
			amountBought: (sold === 0 ? out1 : out0) as bigint,
		},
	};
}

/** The reader of `spec`'s `Swap` events, given the pairs the input's creations name. */
function pairReader(spec: PairSpec, pairs: ReadonlyMap<string, Pair>): Reader {
	const proxy = spec.proxies?.pair;
	return {
		protocol: spec.protocol,
		reads(row) {
			if (nameOf(row, SWAPS) !== "Swap") return false;
			const named = pairs.get(felt(row.contractAddress));
			if (named !== undefined) return named.protocol === spec.protocol;
			return typeof classOf(row, spec.pairs, proxy) === "string";
		},
		read(row) {
			const classHash = classOf(row, spec.pairs, proxy);
			if (typeof classHash !== "string") {
				return exclude("unknown_class", classHash.detail);
			}
			const pool = felt(row.contractAddress);
			const pair = pairs.get(pool);
			if (pair === undefined) {
				return exclude(
					"unknown_pool",
					`no creation of a ${spec.protocol} factory in the input names this pair`,
				);
			}
			if (pair.conflict !== undefined) {
				return exclude("inconsistent_event", pair.conflict);
			}
			const names = spec.pairs.get(classHash) as readonly string[];
			const decoded = shape(JSON.parse(row.decoded ?? "null"), names, "Swap");
			if (typeof decoded === "string") {
				return exclude("unexpected_fields", decoded);
			}
			const values = names.map((field) => integer(decoded[field], field));
			const failed = values.find((value) => typeof value === "string");
			if (failed !== undefined) return exclude("unexpected_fields", failed);
			const [sender, ...amounts] = values as bigint[];
			return readAmounts(
				sender as bigint,
				amounts.slice(0, 4),
				pair.token0,
				pair.token1,
				pool,
			);
		},
	};
}

/** The readers of every pair protocol, given the pairs `readCreations` found. */
export const pairReaders = (pairs: ReadonlyMap<string, Pair>) =>
	SPECS.map((spec) => pairReader(spec, pairs));
