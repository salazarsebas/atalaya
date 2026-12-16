import { selector } from "@atalaya/decoder";
import { type DecodeStatus, type EventRow, felt } from "@atalaya/storage";
import { adjustAmount, decimalsByToken, leafName } from "./shared";

/**
 * What a row of the staking table records, one per staker or delegator action:
 *
 * - `stake`: a staker enters with `NewStaker`; the amount is its `self_stake`.
 * - `increase_stake`: the staker's own stake rises outside `stake`; the amount is the rise.
 * - `unstake_intent`: `StakerExitIntent`; the amount is the own stake written off, the
 *   `old_self_stake` of the own balance change emitted right after it.
 * - `unstake`: `DeleteStaker`, the end of `unstake_action`. Its amount is null: no staking event
 *   carries the stake returned, and reading it from the STRK `Transfer` would be a guess.
 * - `enter_pool`: a delegator joins a pool with `NewPoolMember`, outside a switch.
 * - `add_to_pool`: a member's balance in a pool rises outside `enter_pool` and a switch; the
 *   amount is the rise.
 * - `exit_pool_intent`: `PoolMemberExitIntent` with a non-zero amount. The amount is the total
 *   the member asks to take out, as emitted: a new intent replaces the pending one, it does not
 *   add to it (`pool_member_info.unpool_amount = amount`, line 255 of
 *   workspace/apps/staking/contracts/src/pool/pool.cairo at 5c11a568, the V2 deploy commit).
 * - `cancel_exit_pool_intent`: `PoolMemberExitIntent` with amount 0, which clears the pending
 *   intent (`unpool_time` becomes `None`, line 251 of the same file). Its amount is null.
 * - `exit_pool`: `PoolMemberExitAction`; the amount is its `unpool_amount`.
 * - `switch_pool`: `SwitchDelegationPool`, a pending exit moved to `toPool`; the amount moved.
 * - `claim_rewards`: `StakerRewardClaimed` or `PoolMemberRewardClaimed`; always STRK.
 */
export type StakingAction =
	| "stake"
	| "increase_stake"
	| "unstake_intent"
	| "unstake"
	| "enter_pool"
	| "add_to_pool"
	| "exit_pool_intent"
	| "cancel_exit_pool_intent"
	| "exit_pool"
	| "switch_pool"
	| "claim_rewards";

export interface StakingActivity {
	blockNumber: number;
	blockHash: string;
	/** Unix time in seconds. */
	blockTimestamp: number;
	/** UTC date of the block timestamp, as `YYYY-MM-DD`. */
	date: string;
	transactionHash: string;
	transactionIndex: number;
	eventIndex: number;
	/** The staking contract or the pool that emitted the event. */
	contractAddress: string;
	action: StakingAction;
	/** Canonical felt. For a pool action, the staker that owns the pool. */
	staker: string;
	/** The pool of a pool action, null for a staker action. */
	pool: string | null;
	/** The pool member of a pool action, null for a staker action. */
	delegator: string | null;
	/** The pool a `switch_pool` moves to, null for every other action. */
	toPool: string | null;
	/**
	 * STRK for staker actions and every reward claim. For other pool actions, the token of the
	 * pool, from its `NewDelegationPool`.
	 */
	tokenAddress: string;
	/** In the token's smallest unit, exactly as emitted; null for `unstake` and a cancel. */
	amount: bigint | null;
	/** The token's `decimals()` as given in `StakingActivityOptions`, or null when not given. */
	decimals: number | null;
	/** `amount` divided by `10 ** decimals`, as `TokenTransfer.amountAdjusted`; else null. */
	amountAdjusted: string | null;
}

/**
 * Why a row the table reads is not in it: its `DecodeStatus` when it was not decoded, or
 *
 * - `unknown_class`: the staking contract or a pool runs a class that is not one of the
 *   recorded mainnet versions, so its event layouts are not known.
 * - `unknown_pool`: a pool class emitted it, but no `NewDelegationPool` in the input names the
 *   contract, so its staker and token are unknown.
 * - `unexpected_fields`: the decoded fields are not those its version declares.
 * - `inconsistent_event`: it does not agree with the events around it, for example an event
 *   that must be followed by a balance change is not, or a balance falls outside an exit.
 */
export type StakingExclusionReason =
	| Exclude<DecodeStatus, "ok">
	| "unknown_class"
	| "unknown_pool"
	| "unexpected_fields"
	| "inconsistent_event";

export interface ExcludedStakingEvent {
	blockNumber: number;
	transactionHash: string;
	transactionIndex: number;
	eventIndex: number;
	contractAddress: string;
	reason: StakingExclusionReason;
	/** The row's `decodeError`, or which check a decoded row failed. */
	detail: string | null;
}

export interface StakingActivityOptions {
	/** `decimals()` of each token, by address, as for `tokenTransfers`. */
	decimals?: ReadonlyMap<string, number>;
}

export interface StakingActivities {
	activity: StakingActivity[];
	excluded: ExcludedStakingEvent[];
}

/** The mainnet staking contract, deployed in block 926121. */
const STAKING = felt(
	"0x00ca1702e64c81d9a07b86bd2c540188d92a2c73cf5cc0e508d949015e7e84a7",
);

/**
 * STRK, the token of own stake, of every reward and of every pool opened before V2:
 * `STRK_TOKEN_ADDRESS`, line 56 of
 * workspace/apps/staking/contracts/src/constants.cairo at 5c11a568. V0 and V1 took it from their
 * constructor; their stake transactions move this token (block 928863, tx 0x4d002776...a882).
 */
const STRK = felt(
	"0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d",
);

type Version = "v0" | "v1" | "v2";

/**
 * The mainnet classes, from `MainnetClassHashes` in src/flow_test/utils.cairo of
 * starkware-libs/starknet-staking at 7a7add26, with the first block each ran in. Pools moved
 * from V0 to V1 in batches from block 1497520 and were never moved to V2; pools opened from
 * block 2199279 run V2.
 */
const STAKING_CLASSES = new Map<string, Version>([
	// MAINNET_STAKING_CLASS_HASH_V0, from block 926121.
	[
		felt("0x31578ba8535c5be427c03412d596fe17d3cecfc2b4a3040b841c009fe4ac5f5"),
		"v0",
	],
	// MAINNET_STAKING_CLASS_HASH_V1, from block 1497503.
	[
		felt("0x03f85b23fd3c13e55134f583f22f3046d0e2cc2e6a6c61431137cee9d55deaf7"),
		"v1",
	],
	// MAINNET_STAKING_CLASS_HASH_V2, from block 2199279.
	[
		felt("0x05a93367d9e4fd00d9b17575cc52f70f8b48c3926da015cc7e87a3994f1c63a7"),
		"v2",
	],
]);

const POOL_CLASSES = new Map<string, Version>([
	// MAINNET_POOL_CLASS_HASH_V0, from block 928863.
	[
		felt("0x072ddc6cc22fb26453334e9cf1cbb92f12d2946d058e2b2b571c65d0f23d6516"),
		"v0",
	],
	// MAINNET_POOL_CLASS_HASH_V1, from block 1497520.
	[
		felt("0x05f6abc83b23af3af179388e1e2bf93096047ba6d8c480360d3c88f7d175bdef"),
		"v1",
	],
	// MAINNET_POOL_CLASS_HASH_V2, from block 2199520.
	[
		felt("0x069565cd9bd273116d8829ba461298a04bfe09adb0c4ac470e7bb66bcae84ab5"),
		"v2",
	],
]);

type Fields = Partial<Record<Version, readonly string[]>>;
const all = (...names: string[]): Fields => ({
	v0: names,
	v1: names,
	v2: names,
});

/** The fields each read event declares in ABI order, per version, from the mainnet ABIs. */
const STAKING_EVENTS: Record<string, Fields> = {
	NewDelegationPool: {
		v0: ["staker_address", "pool_contract", "commission"],
		v1: ["staker_address", "pool_contract", "commission"],
		v2: ["staker_address", "pool_contract", "token_address", "commission"],
	},
	NewStaker: all(
		"staker_address",
		"reward_address",
		"operational_address",
		"self_stake",
	),
	StakeBalanceChanged: {
		v0: [
			"staker_address",
			"old_self_stake",
			"old_delegated_stake",
			"new_self_stake",
			"new_delegated_stake",
		],
		v1: [
			"staker_address",
			"old_self_stake",
			"old_delegated_stake",
			"new_self_stake",
			"new_delegated_stake",
		],
	},
	StakeOwnBalanceChanged: {
		v2: ["staker_address", "old_self_stake", "new_self_stake"],
	},
	StakerExitIntent: {
		v0: ["staker_address", "exit_timestamp", "amount"],
		v1: ["staker_address", "exit_timestamp", "amount"],
		v2: ["staker_address", "exit_timestamp"],
	},
	DeleteStaker: {
		v0: [
			"staker_address",
			"reward_address",
			"operational_address",
			"pool_contract",
		],
		v1: [
			"staker_address",
			"reward_address",
			"operational_address",
			"pool_contract",
		],
		v2: [
			"staker_address",
			"reward_address",
			"operational_address",
			"pool_contracts",
		],
	},
	StakerRewardClaimed: all("staker_address", "reward_address", "amount"),
};

const POOL_EVENTS: Record<string, Fields> = {
	NewPoolMember: all(
		"pool_member",
		"staker_address",
		"reward_address",
		"amount",
	),
	PoolMemberBalanceChanged: all(
		"pool_member",
		"old_delegated_stake",
		"new_delegated_stake",
	),
	PoolMemberExitIntent: all("pool_member", "exit_timestamp", "amount"),
	PoolMemberExitAction: all("pool_member", "unpool_amount"),
	SwitchDelegationPool: all("pool_member", "new_delegation_pool", "amount"),
	PoolMemberRewardClaimed: all("pool_member", "reward_address", "amount"),
};

/**
 * The fields each event is read for, which must be non-negative integers. `DeleteStaker` is read
 * for its staker only: its pools are an `Option` in V0 and V1 and a list in V2.
 */
const INTEGERS: Record<string, readonly string[]> = {
	NewDelegationPool: ["staker_address", "pool_contract", "token_address"],
	NewStaker: ["staker_address", "self_stake"],
	StakeBalanceChanged: [
		"staker_address",
		"old_self_stake",
		"old_delegated_stake",
		"new_self_stake",
		"new_delegated_stake",
	],
	StakeOwnBalanceChanged: [
		"staker_address",
		"old_self_stake",
		"new_self_stake",
	],
	StakerExitIntent: ["staker_address", "amount"],
	DeleteStaker: ["staker_address"],
	StakerRewardClaimed: ["staker_address", "amount"],
	NewPoolMember: ["pool_member", "staker_address", "amount"],
	PoolMemberBalanceChanged: [
		"pool_member",
		"old_delegated_stake",
		"new_delegated_stake",
	],
	PoolMemberExitIntent: ["pool_member", "amount"],
	PoolMemberExitAction: ["pool_member", "unpool_amount"],
	SwitchDelegationPool: ["pool_member", "new_delegation_pool", "amount"],
	PoolMemberRewardClaimed: ["pool_member", "amount"],
};

/** The balance change each primary event is followed by, at the next event index. */
const PARTNERS: Record<string, readonly string[]> = {
	NewStaker: ["StakeBalanceChanged", "StakeOwnBalanceChanged"],
	StakerExitIntent: ["StakeBalanceChanged", "StakeOwnBalanceChanged"],
	NewPoolMember: ["PoolMemberBalanceChanged"],
	PoolMemberExitIntent: ["PoolMemberBalanceChanged"],
};

const SELECTORS = new Map(
	[...Object.keys(STAKING_EVENTS), ...Object.keys(POOL_EVENTS)].map(
		(name) => [selector(name), name] as const,
	),
);
const HEX = /^0x[0-9a-f]+$/;

interface Pool {
	staker: string;
	token: string;
}

/** A read row whose class, pool and fields check out. */
interface Parsed {
	row: EventRow;
	name: string;
	version: Version;
	/** The contract as a canonical felt. */
	contract: string;
	pool: Pool | null;
	values: Record<string, bigint>;
}

const hex = (value: bigint) => `0x${value.toString(16)}`;
const rowKey = (transactionHash: string, eventIndex: number) =>
	`${felt(transactionHash)}:${eventIndex}`;

/** The name a row is read under: its leaf name when it decoded, else the name of its selector. */
function readName(row: EventRow): string | undefined {
	if (row.decodeStatus === "ok") return leafName(row) ?? undefined;
	const key = row.keys[0];
	return key === undefined ? undefined : SELECTORS.get(BigInt(key));
}

function readValues(
	row: EventRow,
	name: string,
	expected: readonly string[] | undefined,
): Record<string, bigint> | string {
	const decoded: unknown = JSON.parse(row.decoded ?? "null");
	if (typeof decoded !== "object" || decoded === null) {
		return "decoded fields are not an object";
	}
	const entries = Object.entries(decoded);
	const names = entries.map(([name]) => name).join(", ");
	if (expected === undefined || expected.join(", ") !== names) {
		return `fields ${names} are not those of the version`;
	}
	const values: Record<string, bigint> = {};
	for (const [field, value] of entries) {
		if (!INTEGERS[name]?.includes(field)) continue;
		if (typeof value !== "string" || !HEX.test(value)) {
			return `field ${field} is not a non-negative integer`;
		}
		values[field] = BigInt(value);
	}
	return values;
}

/**
 * Builds the staking activity table from decoded event rows of the mainnet staking protocol:
 * one row per staker or delegator action, in input order, and every read row that is not one in
 * `excluded` with the reason.
 *
 * A row is read when its leaf name, or the selector of an undecoded row, is one of the events
 * below, and it comes from the staking contract, from a pool named by a `NewDelegationPool` in
 * the input, or from a contract running a pool class. It is recognized only when its status is
 * `ok`, its contract runs one of the six mainnet classes (`STAKING_CLASSES`, `POOL_CLASSES`), its
 * pool is known, and its decoded fields are exactly those its version declares.
 *
 * Read events: `NewDelegationPool` (names each pool, its staker and its token: STRK for V0 and V1,
 * which have no token key), `NewStaker`, `StakeBalanceChanged` (V0, V1),
 * `StakeOwnBalanceChanged` (V2), `StakerExitIntent`, `DeleteStaker`, `StakerRewardClaimed`,
 * `NewPoolMember`, `PoolMemberBalanceChanged`, `PoolMemberExitIntent`, `PoolMemberExitAction`,
 * `SwitchDelegationPool` and `PoolMemberRewardClaimed`. See `StakingAction` for the mapping.
 *
 * Balance changes carry no action of their own. The protocol emits one right after `NewStaker`,
 * `StakerExitIntent`, `NewPoolMember` and `PoolMemberExitIntent`, at the next event index of the
 * same transaction and contract; that one is consumed by the event before it, which must have
 * it, or it is `inconsistent_event`. When the pair does not agree, both are `inconsistent_event`:
 * an inconsistent pair never yields a row. A switch moves a pending exit into the destination pool
 * before the source pool emits `SwitchDelegationPool`: the destination's balance rise of the same
 * member by the same amount earlier in the transaction, and the `NewPoolMember` before it when
 * the member is new there, are consumed by the switch. A rise of own stake or of a member left
 * over is `increase_stake` or `add_to_pool`. A V0 or V1 `StakeBalanceChanged` that leaves the own
 * stake unchanged is the staking contract's copy of a pool action and is skipped; any other fall
 * is `inconsistent_event`.
 *
 * Deliberately left out: the staking contract's copies of pool actions
 * (`StakeDelegatedBalanceChanged`, `RemoveFromDelegationPoolIntent`,
 * `RemoveFromDelegationPoolAction`, `ChangeDelegationPoolIntent`); protocol reward accounting
 * (`RewardsSuppliedToDelegationPool`, `StakerRewardsUpdated`, `GlobalIndexUpdated`), which is
 * not staker or delegator activity; `DeletePoolMember`, `FinalIndexSet` and `StakerRemoved`,
 * which move nothing the exit or switch rows do not already show; and address, commission,
 * configuration, token and upgrade events.
 *
 * The input must hold every staking and pool event of whole transactions for the blocks
 * processed, plus, for earlier blocks from 926121 on, the staking contract's `NewDelegationPool`
 * rows alone: pools are known only from them.
 * Decimals come only from `options.decimals`, never from a guess.
 */
export function stakingActivity(
	rows: readonly EventRow[],
	options: StakingActivityOptions = {},
): StakingActivities {
	const decimals = decimalsByToken(options.decimals);
	const outcomes = new Map<EventRow, Parsed | ExcludedStakingEvent>();
	const exclude = (
		row: EventRow,
		reason: StakingExclusionReason,
		detail: string | null,
	) =>
		outcomes.set(row, {
			blockNumber: row.blockNumber,
			transactionHash: row.transactionHash,
			transactionIndex: row.transactionIndex,
			eventIndex: row.eventIndex,
			contractAddress: row.contractAddress,
			reason,
			detail,
		});

	const pools = new Map<string, Pool>();
	const read = (row: EventRow, isPool: boolean) => {
		const name = readName(row);
		const events = isPool ? POOL_EVENTS : STAKING_EVENTS;
		if (name === undefined || !Object.hasOwn(events, name)) return;
		if (row.decodeStatus !== "ok") {
			exclude(row, row.decodeStatus, row.decodeError);
			return;
		}
		const classes = isPool ? POOL_CLASSES : STAKING_CLASSES;
		const version = classes.get(felt(row.classHash ?? "0x0"));
		if (version === undefined) {
			exclude(
				row,
				"unknown_class",
				`class ${row.classHash} is not a mainnet version`,
			);
			return;
		}
		const contract = felt(row.contractAddress);
		const pool = isPool ? pools.get(contract) : undefined;
		if (isPool && pool === undefined) {
			exclude(row, "unknown_pool", "no NewDelegationPool names this pool");
			return;
		}
		const values = readValues(row, name, events[name]?.[version]);
		if (typeof values === "string") {
			exclude(row, "unexpected_fields", values);
			return;
		}
		outcomes.set(row, {
			row,
			name,
			version,
			contract,
			pool: pool ?? null,
			values,
		});
	};

	for (const row of rows) {
		if (felt(row.contractAddress) !== STAKING) continue;
		read(row, false);
		const parsed = outcomes.get(row);
		if (parsed === undefined || !("name" in parsed)) continue;
		if (parsed.name !== "NewDelegationPool") continue;
		const address = hex(parsed.values.pool_contract as bigint);
		const pool = {
			staker: hex(parsed.values.staker_address as bigint),
			token:
				parsed.version === "v2"
					? hex(parsed.values.token_address as bigint)
					: STRK,
		};
		const known = pools.get(address);
		if (
			known !== undefined &&
			(known.staker !== pool.staker || known.token !== pool.token)
		) {
			exclude(row, "inconsistent_event", `pool ${address} is opened twice`);
			continue;
		}
		pools.set(address, pool);
	}
	for (const row of rows) {
		const contract = felt(row.contractAddress);
		if (contract === STAKING) continue;
		if (pools.has(contract) || POOL_CLASSES.has(felt(row.classHash ?? "0x0"))) {
			read(row, true);
		}
	}

	const parsedAt = new Map<string, Parsed>();
	const byTransaction = new Map<string, Parsed[]>();
	for (const outcome of outcomes.values()) {
		if (!("name" in outcome)) continue;
		const { transactionHash, eventIndex } = outcome.row;
		parsedAt.set(rowKey(transactionHash, eventIndex), outcome);
		const transaction = byTransaction.get(felt(transactionHash)) ?? [];
		transaction.push(outcome);
		byTransaction.set(felt(transactionHash), transaction);
	}
	/** The event a primary emits right after itself, in its transaction and contract. */
	const next = (parsed: Parsed) => {
		const found = parsedAt.get(
			rowKey(parsed.row.transactionHash, parsed.row.eventIndex + 1),
		);
		return found !== undefined &&
			found.contract === parsed.contract &&
			found.version === parsed.version &&
			PARTNERS[parsed.name]?.includes(found.name)
			? found
			: undefined;
	};
	const consumed = new Set<Parsed>();

	for (const parsed of parsedAt.values()) {
		if (parsed.name !== "SwitchDelegationPool") continue;
		const {
			pool_member: member,
			new_delegation_pool: to,
			amount,
		} = parsed.values;
		let target: Parsed | undefined;
		for (const candidate of byTransaction.get(
			felt(parsed.row.transactionHash),
		) ?? []) {
			const { values, row } = candidate;
			if (
				candidate.name === "PoolMemberBalanceChanged" &&
				!consumed.has(candidate) &&
				row.eventIndex < parsed.row.eventIndex &&
				(target === undefined || row.eventIndex > target.row.eventIndex) &&
				candidate.contract === hex(to as bigint) &&
				values.pool_member === member &&
				(values.new_delegated_stake as bigint) -
					(values.old_delegated_stake as bigint) ===
					amount
			) {
				target = candidate;
			}
		}
		if (target === undefined) continue;
		consumed.add(target);
		const before = parsedAt.get(
			rowKey(target.row.transactionHash, target.row.eventIndex - 1),
		);
		if (
			before?.name === "NewPoolMember" &&
			before.contract === target.contract &&
			before.values.pool_member === member &&
			before.values.amount === amount
		) {
			consumed.add(before);
		}
	}

	type Activity = Pick<StakingActivity, "action" | "amount"> &
		Partial<Pick<StakingActivity, "toPool" | "tokenAddress">>;
	const classify = (parsed: Parsed): Activity | string | null => {
		const { name, values, version } = parsed;
		const own =
			name === "StakeBalanceChanged" || name === "StakeOwnBalanceChanged";
		switch (name) {
			case "NewDelegationPool":
				return null;
			case "NewStaker": {
				const echo = next(parsed);
				if (
					echo === undefined ||
					echo.values.staker_address !== values.staker_address ||
					echo.values.old_self_stake !== 0n ||
					echo.values.new_self_stake !== values.self_stake
				) {
					return "NewStaker is not followed by its own balance change from zero";
				}
				consumed.add(echo);
				return { action: "stake", amount: values.self_stake as bigint };
			}
			case "StakerExitIntent": {
				const echo = next(parsed);
				if (
					echo === undefined ||
					echo.values.staker_address !== values.staker_address ||
					echo.values.new_self_stake !== 0n ||
					(version !== "v2" && echo.values.new_delegated_stake !== 0n)
				) {
					return "StakerExitIntent is not followed by its balance change to zero";
				}
				const old = echo.values.old_self_stake as bigint;
				if (
					version !== "v2" &&
					values.amount !== old + (echo.values.old_delegated_stake as bigint)
				) {
					return "amount is not the old own plus delegated stake";
				}
				consumed.add(echo);
				return { action: "unstake_intent", amount: old };
			}
			case "DeleteStaker":
				return { action: "unstake", amount: null };
			case "StakerRewardClaimed":
				return { action: "claim_rewards", amount: values.amount as bigint };
			case "NewPoolMember":
			case "PoolMemberExitIntent": {
				const echo = next(parsed);
				if (
					echo === undefined ||
					echo.values.pool_member !== values.pool_member
				) {
					return `${name} is not followed by the member's balance change`;
				}
				if (name === "PoolMemberExitIntent") {
					consumed.add(echo);
					return values.amount === 0n
						? { action: "cancel_exit_pool_intent", amount: null }
						: { action: "exit_pool_intent", amount: values.amount as bigint };
				}
				if (
					values.staker_address !== BigInt(parsed.pool?.staker ?? "0x0") ||
					echo.values.old_delegated_stake !== 0n ||
					echo.values.new_delegated_stake !== values.amount
				) {
					return "NewPoolMember does not match its pool's staker or balance change";
				}
				consumed.add(echo);
				return { action: "enter_pool", amount: values.amount as bigint };
			}
			case "PoolMemberExitAction":
				return { action: "exit_pool", amount: values.unpool_amount as bigint };
			case "SwitchDelegationPool":
				return {
					action: "switch_pool",
					amount: values.amount as bigint,
					toPool: hex(values.new_delegation_pool as bigint),
				};
			case "PoolMemberRewardClaimed":
				return {
					action: "claim_rewards",
					amount: values.amount as bigint,
					tokenAddress: STRK,
				};
		}
		const before = values[
			own ? "old_self_stake" : "old_delegated_stake"
		] as bigint;
		const after = values[
			own ? "new_self_stake" : "new_delegated_stake"
		] as bigint;
		if (own && version !== "v2") {
			const delegated =
				values.old_delegated_stake !== values.new_delegated_stake;
			if (before === after && delegated) return null;
			if (delegated) return "own and delegated stake change together";
		}
		if (after <= before) {
			return own
				? "own stake does not rise outside an exit intent"
				: "member balance does not rise outside an exit intent or switch";
		}
		return {
			action: own ? "increase_stake" : "add_to_pool",
			amount: after - before,
		};
	};

	const activities = new Map<Parsed, Activity>();
	for (const pass of [true, false]) {
		for (const parsed of parsedAt.values()) {
			const primary = Object.hasOwn(PARTNERS, parsed.name);
			if (primary !== pass || consumed.has(parsed)) continue;
			const result = classify(parsed);
			if (typeof result === "string") {
				exclude(parsed.row, "inconsistent_event", result);
				const partner = primary ? next(parsed) : undefined;
				if (partner !== undefined && !consumed.has(partner)) {
					consumed.add(partner);
					exclude(
						partner.row,
						"inconsistent_event",
						`follows ${parsed.name} at event ${parsed.row.eventIndex}, which is inconsistent`,
					);
				}
			} else if (result !== null) {
				activities.set(parsed, result);
			}
		}
	}

	const activity: StakingActivity[] = [];
	const excluded: ExcludedStakingEvent[] = [];
	for (const row of rows) {
		const outcome = outcomes.get(row);
		if (outcome === undefined) continue;
		if (!("name" in outcome)) {
			excluded.push(outcome);
			continue;
		}
		const result = activities.get(outcome);
		if (result === undefined) continue;
		const { values, pool } = outcome;
		const tokenAddress = result.tokenAddress ?? pool?.token ?? STRK;
		const tokenDecimals = decimals.get(tokenAddress) ?? null;
		activity.push({
			blockNumber: row.blockNumber,
			blockHash: row.blockHash,
			blockTimestamp: row.blockTimestamp,
			date: row.date,
			transactionHash: row.transactionHash,
			transactionIndex: row.transactionIndex,
			eventIndex: row.eventIndex,
			contractAddress: row.contractAddress,
			action: result.action,
			staker: pool?.staker ?? hex(values.staker_address as bigint),
			pool: pool === null ? null : outcome.contract,
			delegator: pool === null ? null : hex(values.pool_member as bigint),
			toPool: result.toPool ?? null,
			tokenAddress,
			amount: result.amount,
			decimals: tokenDecimals,
			amountAdjusted:
				tokenDecimals === null || result.amount === null
					? null
					: adjustAmount(result.amount, tokenDecimals),
		});
	}
	return { activity, excluded };
}
