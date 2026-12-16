import { describe, expect, test } from "bun:test";
import type { EventRow } from "@atalaya/storage";
import { staking, stakingRows } from "./fixtures/mainnet";
import { TableError } from "./shared";
import { type StakingActivity, stakingActivity } from "./staking";

const STRK =
	"0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const WBTC =
	"0x3fe2b97c1fd336e750087d68b9b867997fd64a2661ff3ca5a7c771641e8e7ac";
const TBTC =
	"0x4daa17763b286d1e59b97c283c0b8c949994c361e426a28f743c67bdfe9a32f";
/** Opened a WBTC pool and a tBTC pool, among others (block 2199683 onward). */
const BTC_STAKER =
	"0x72543946080646d1aac08bb4ba6f6531b2b29ce41ebfe72b8a6506500d5220e";
const WBTC_POOL =
	"0x1b192e624a13b3911dad66c5ea32959af2f8a31f9bc101c88737b589cb81341";
const TBTC_POOL =
	"0x2bc5231711e091a3557a413e9cbd03674baef78969eda54e9bb1ab2f9a3b0fe";

/** `decimals()` of STRK and the BTC tokens, as `starknet_call` returned it at block 2600000. */
const decimals = new Map(
	staking.decimals.map((entry) => [entry.address, entry.decimals]),
);

const rows = await stakingRows();

const same = (a: string, b: string) => BigInt(a) === BigInt(b);
/** The recorded transaction picked for `label`, such as `v0 stake`. */
function transaction(label: string) {
	const found = staking.transactions.find((item) =>
		item.labels.includes(label),
	);
	if (found === undefined) throw new Error(`no transaction ${label}`);
	return found.transactionHash;
}
const rowsOf = (hash: string) =>
	rows.filter((row) => same(row.transactionHash, hash));
/** Every recorded `NewDelegationPool` row, which the input contract requires. */
const pools = rows.filter(
	(row) => row.eventPath?.at(-1) === "NewDelegationPool",
);
/** The rows of a transaction with the pools, as the table is meant to be called. */
const input = (hash: string) => [...pools, ...rowsOf(hash)];
function find(hash: string, name: string, nth = 0) {
	const found = rowsOf(hash).filter((row) => row.eventPath?.at(-1) === name)[
		nth
	];
	if (found === undefined) throw new Error(`no ${name} in ${hash}`);
	return found;
}
/** A recorded row with decoded fields replaced, for the synthetic cases. */
function patch(row: EventRow, fields: Record<string, string>): EventRow {
	return {
		...row,
		decoded: JSON.stringify({ ...JSON.parse(row.decoded ?? "{}"), ...fields }),
	};
}
const hex = (value: bigint) => `0x${value.toString(16)}`;
const summary = (activity: StakingActivity[]) =>
	activity.map((item) =>
		[item.action, item.amountAdjusted, item.tokenAddress.slice(0, 6)].join(" "),
	);

describe("mainnet transactions of every version", () => {
	const { activity, excluded } = stakingActivity(rows, { decimals });

	test("nothing recorded is excluded", () => {
		expect(excluded).toEqual([]);
	});

	/**
	 * Each transaction, with the actions read from it in order. Staking V0 runs from block
	 * 926121, V1 from 1497503 and V2 from 2199279. Pools run the V0 class until block 1497520,
	 * V1 after it, and V2 when opened from block 2199279; `btc8` is a WBTC pool (8 decimals),
	 * `btc18` a tBTC pool (18 decimals).
	 */
	const expected: [string, string[]][] = [
		["v0 stake", ["stake 21000 0x4718"]],
		["v0 enter", ["enter_pool 9 0x4718"]],
		["v0 add", ["add_to_pool 1000 0x4718"]],
		["v0 exit_intent", ["exit_pool_intent 1 0x4718"]],
		["v0 staker_claim", ["claim_rewards 5.694096836433498846 0x4718"]],
		["v0 increase", ["increase_stake 100 0x4718"]],
		["v0 pool_claim", ["claim_rewards 2.445165970191594216 0x4718"]],
		["v0 switch", ["exit_pool_intent 1.5 0x4718", "switch_pool 1.5 0x4718"]],
		["v0 cancel", ["cancel_exit_pool_intent  0x4718"]],
		["v0 exit", ["exit_pool 5440 0x4718", "claim_rewards 0 0x4718"]],
		["v0 unstake_intent", ["unstake_intent 20099 0x4718"]],
		["v0 unstake", ["claim_rewards 0 0x4718", "unstake  0x4718"]],
		["v1 add", ["add_to_pool 0.025 0x4718"]],
		["v1 exit_intent", ["exit_pool_intent 0.0001 0x4718"]],
		["v1 exit", ["exit_pool 2 0x4718"]],
		["v1 pool_claim", ["claim_rewards 0.132310258222154082 0x4718"]],
		["v1 enter", ["enter_pool 1 0x4718"]],
		["v1 cancel", ["cancel_exit_pool_intent  0x4718"]],
		[
			"v1 switch",
			["exit_pool_intent 12607.16 0x4718", "switch_pool 12607.16 0x4718"],
		],
		["v1 staker_claim", ["claim_rewards 126.052164151652668683 0x4718"]],
		["v1 unstake_intent", ["unstake_intent 20000 0x4718"]],
		["v1 stake", ["stake 20000 0x4718"]],
		["v1 unstake", ["claim_rewards 0 0x4718", "unstake  0x4718"]],
		["v1 increase", ["increase_stake 119 0x4718"]],
		["v2 add", ["add_to_pool 1 0x4718"]],
		["v2 pool_claim", ["claim_rewards 258.27340988870244154 0x4718"]],
		["v2 staker_claim", ["claim_rewards 30.680243885939728858 0x4718"]],
		[
			"v2 exit",
			[
				"exit_pool 4206.902657419657471593 0x4718",
				"claim_rewards 35.34084386174660539 0x4718",
			],
		],
		["v2 exit_intent", ["exit_pool_intent 1130 0x4718"]],
		["v2 enter", ["enter_pool 555 0x4718"]],
		[
			"v2 switch_strk",
			["exit_pool_intent 0.5 0x4718", "switch_pool 0.5 0x4718"],
		],
		["v2 unstake_intent", ["unstake_intent 23800 0x4718"]],
		["v2 cancel", ["cancel_exit_pool_intent  0x4718"]],
		["v2 stake", ["stake 20000 0x4718"]],
		["v2 increase", ["increase_stake 28 0x4718"]],
		[
			"v2 unstake",
			["claim_rewards 0.995922523269868512 0x4718", "unstake  0x4718"],
		],
		["btc8 enter", ["enter_pool 0.00001 0x3fe2"]],
		["btc8 add", ["add_to_pool 0.000001 0x3fe2"]],
		[
			"btc8 switch",
			["exit_pool_intent 0.000005 0x3fe2", "switch_pool 0.000005 0x3fe2"],
		],
		["btc8 exit", ["claim_rewards 0 0x4718", "exit_pool 0.00001 0x3fe2"]],
		["btc8 cancel", ["cancel_exit_pool_intent  0x3fe2"]],
		["btc18 enter", ["enter_pool 0.0000001 0x4daa"]],
		["btc18 add", ["add_to_pool 0.000001 0x4daa"]],
		[
			"btc18 switch",
			["exit_pool_intent 0.000000075 0x4daa", "switch_pool 0.000000075 0x4daa"],
		],
		["btc18 exit", ["exit_pool 0.000022 0x4daa", "claim_rewards 0 0x4718"]],
	];
	for (const [label, actions] of expected) {
		test(`${label} (tx ${transaction(label).slice(0, 10)})`, () => {
			const hash = transaction(label);
			expect(
				summary(activity.filter((item) => same(item.transactionHash, hash))),
			).toEqual(actions);
		});
	}

	test("BTC pool reward claims pay STRK, one row per member (blocks 2564624, 2564656)", () => {
		for (const label of ["btc8 pool_claim", "btc18 pool_claim"]) {
			const claims = activity.filter((item) =>
				same(item.transactionHash, transaction(label)),
			);
			expect(claims).toHaveLength(25);
			for (const claim of claims) {
				expect(claim.action).toBe("claim_rewards");
				expect(claim.tokenAddress).toBe(STRK);
				expect(claim.pool).not.toBeNull();
			}
		}
	});
});

describe("rows", () => {
	test("stake: one row, the balance change after NewStaker is not an increase (V0, block 928863)", () => {
		const hash = transaction("v0 stake");
		const stake = find(hash, "NewStaker");
		expect(find(hash, "StakeBalanceChanged").eventIndex).toBe(
			stake.eventIndex + 1,
		);
		const { activity } = stakingActivity(input(hash), { decimals });
		expect(activity).toEqual([
			{
				blockNumber: 928863,
				blockHash: stake.blockHash,
				blockTimestamp: stake.blockTimestamp,
				date: stake.date,
				transactionHash: stake.transactionHash,
				transactionIndex: stake.transactionIndex,
				eventIndex: stake.eventIndex,
				contractAddress: stake.contractAddress,
				action: "stake",
				staker:
					"0x68b5f8e8eb23a42ad290800f229f09b1bcc8d43537dd27a127769ffa13b59f1",
				pool: null,
				delegator: null,
				toPool: null,
				tokenAddress: STRK,
				amount: 21000n * 10n ** 18n,
				decimals: 18,
				amountAdjusted: "21000",
			},
		]);
	});

	test("an 8 decimal BTC pool takes its token from its NewDelegationPool (block 2201170)", () => {
		const hash = transaction("btc8 enter");
		const member = find(hash, "NewPoolMember");
		const opened = pools.filter((row) =>
			row.keys.some((key) => same(key, BTC_STAKER)),
		);
		expect(
			new Set(opened.map((row) => BigInt(row.keys[3] ?? "0x0"))).size,
		).toBeGreaterThan(2);
		const { activity } = stakingActivity(input(hash), { decimals });
		expect(activity).toEqual([
			expect.objectContaining({
				eventIndex: member.eventIndex,
				action: "enter_pool",
				staker: BTC_STAKER,
				pool: WBTC_POOL,
				delegator: hex(BigInt(member.keys[1] ?? "0x0")),
				tokenAddress: WBTC,
				amount: 1000n,
				decimals: 8,
				amountAdjusted: "0.00001",
			}),
		]);
	});

	test("an 18 decimal BTC pool of the same staker (block 2201224)", () => {
		const { activity } = stakingActivity(input(transaction("btc18 enter")), {
			decimals,
		});
		expect(activity).toEqual([
			expect.objectContaining({
				action: "enter_pool",
				staker: BTC_STAKER,
				pool: TBTC_POOL,
				tokenAddress: TBTC,
				amount: 10n ** 11n,
				decimals: 18,
				amountAdjusted: "0.0000001",
			}),
		]);
	});

	test("unstake has a null amount (V2, block 2540211)", () => {
		const { activity } = stakingActivity(input(transaction("v2 unstake")), {
			decimals,
		});
		expect(activity.at(-1)).toEqual(
			expect.objectContaining({
				action: "unstake",
				amount: null,
				decimals: 18,
				amountAdjusted: null,
			}),
		);
	});

	test("an exit intent of zero is a cancel with a null amount (V2, block 2223459)", () => {
		const hash = transaction("v2 cancel");
		expect(
			JSON.parse(find(hash, "PoolMemberExitIntent").decoded ?? "{}").amount,
		).toBe("0x0");
		const { activity } = stakingActivity(input(hash), { decimals });
		expect(activity).toEqual([
			expect.objectContaining({
				action: "cancel_exit_pool_intent",
				amount: null,
				amountAdjusted: null,
			}),
		]);
	});

	test("a switch names the destination pool and consumes its rows (V2, block 2202133)", () => {
		const hash = transaction("v2 switch_strk");
		const switched = find(hash, "SwitchDelegationPool");
		const destination = JSON.parse(switched.decoded ?? "{}")
			.new_delegation_pool as string;
		expect(
			rowsOf(hash).some(
				(row) =>
					same(row.contractAddress, destination) &&
					row.eventPath?.at(-1) === "PoolMemberBalanceChanged",
			),
		).toBe(true);
		const { activity } = stakingActivity(input(hash), { decimals });
		expect(activity.at(-1)).toEqual(
			expect.objectContaining({
				action: "switch_pool",
				pool: hex(BigInt(switched.contractAddress)),
				toPool: destination,
			}),
		);
	});

	test("decimals left out give null decimals, never a default", () => {
		const { activity } = stakingActivity(input(transaction("btc8 enter")));
		expect(activity[0]).toEqual(
			expect.objectContaining({
				amount: 1000n,
				decimals: null,
				amountAdjusted: null,
			}),
		);
	});

	test("invalid decimals throw", () => {
		expect(() =>
			stakingActivity([], { decimals: new Map([[WBTC, 256]]) }),
		).toThrow(TableError);
	});
});

describe("pairing", () => {
	const hash = transaction("v2 stake");
	const stake = find(hash, "NewStaker");
	const echo = find(hash, "StakeOwnBalanceChanged");

	test("the balance change must be at the next index of the same transaction", () => {
		const elsewhere = {
			...echo,
			transactionHash: transaction("v2 increase"),
		};
		const { activity, excluded } = stakingActivity([stake, elsewhere]);
		expect(excluded).toEqual([
			expect.objectContaining({
				eventIndex: stake.eventIndex,
				reason: "inconsistent_event",
			}),
		]);
		expect(activity.map((item) => item.action)).toEqual(["increase_stake"]);
	});

	test("an event two indexes later does not pair", () => {
		const later = { ...echo, eventIndex: echo.eventIndex + 1 };
		const { excluded } = stakingActivity([stake, later]);
		expect(excluded.map((item) => item.reason)).toEqual(["inconsistent_event"]);
	});

	test("another event at the next index does not pair", () => {
		const claim = find(transaction("v2 staker_claim"), "StakerRewardClaimed");
		const other = {
			...claim,
			transactionHash: stake.transactionHash,
			eventIndex: echo.eventIndex,
		};
		const { activity, excluded } = stakingActivity([stake, other]);
		expect(excluded.map((item) => item.reason)).toEqual(["inconsistent_event"]);
		expect(activity.map((item) => item.action)).toEqual(["claim_rewards"]);
	});

	test("the V0 and V1 exit intent amount must be the old own plus delegated stake", () => {
		const intentHash = transaction("v0 unstake_intent");
		const intent = find(intentHash, "StakerExitIntent");
		const amount = BigInt(JSON.parse(intent.decoded ?? "{}").amount);
		const changed = rowsOf(intentHash).map((row) =>
			row === intent ? patch(row, { amount: hex(amount + 1n) }) : row,
		);
		expect(stakingActivity(changed).excluded).toEqual([
			expect.objectContaining({
				eventIndex: intent.eventIndex,
				reason: "inconsistent_event",
				detail: "amount is not the old own plus delegated stake",
			}),
			expect.objectContaining({
				eventIndex: intent.eventIndex + 1,
				reason: "inconsistent_event",
			}),
		]);
	});

	test("a switch consumes only the destination rise of its own amount (V2, block 2202133)", () => {
		const switchHash = transaction("v2 switch_strk");
		const switched = find(switchHash, "SwitchDelegationPool");
		const destination = JSON.parse(switched.decoded ?? "{}")
			.new_delegation_pool as string;
		const rise = rowsOf(switchHash).find(
			(row) =>
				same(row.contractAddress, destination) &&
				row.eventPath?.at(-1) === "PoolMemberBalanceChanged",
		);
		if (rise === undefined) throw new Error("no destination rise");
		const after = BigInt(JSON.parse(rise.decoded ?? "{}").new_delegated_stake);
		const changed = input(switchHash).map((row) =>
			row === rise ? patch(row, { new_delegated_stake: hex(after + 1n) }) : row,
		);
		const { activity } = stakingActivity(changed);
		expect(activity.filter((item) => item.action === "add_to_pool")).toEqual([
			expect.objectContaining({ eventIndex: rise.eventIndex }),
		]);
	});

	test("own stake falling outside an exit intent is inconsistent", () => {
		const increase = find(transaction("v2 increase"), "StakeOwnBalanceChanged");
		const { old_self_stake, new_self_stake } = JSON.parse(
			increase.decoded ?? "{}",
		);
		const fall = patch(increase, {
			old_self_stake: new_self_stake,
			new_self_stake: old_self_stake,
		});
		expect(stakingActivity([fall]).excluded).toEqual([
			expect.objectContaining({ reason: "inconsistent_event" }),
		]);
	});

	/** Both rows of a pair whose primary was tampered with, and no activity from them. */
	function bothExcluded(
		label: string,
		primaryName: string,
		fields: Record<string, string>,
	) {
		const pairHash = transaction(label);
		const primary = find(pairHash, primaryName);
		const changed = input(pairHash).map((row) =>
			row === primary ? patch(row, fields) : row,
		);
		const { activity, excluded } = stakingActivity(changed);
		expect(activity).toEqual([]);
		expect(excluded).toEqual([
			expect.objectContaining({
				eventIndex: primary.eventIndex,
				reason: "inconsistent_event",
			}),
			expect.objectContaining({
				eventIndex: primary.eventIndex + 1,
				reason: "inconsistent_event",
				detail: `follows ${primaryName} at event ${primary.eventIndex}, which is inconsistent`,
			}),
		]);
	}

	test("NewStaker with another self_stake excludes its balance change too, no increase (V2)", () => {
		bothExcluded("v2 stake", "NewStaker", { self_stake: "0x1" });
	});

	test("NewPoolMember naming another staker excludes its balance change too, no add (WBTC)", () => {
		bothExcluded("btc8 enter", "NewPoolMember", { staker_address: "0x1" });
	});

	test("NewPoolMember with another amount excludes its balance change too, no add (WBTC)", () => {
		bothExcluded("btc8 enter", "NewPoolMember", { amount: "0x1" });
	});

	test("a balance change at the next index from another contract does not pair", () => {
		const enterHash = transaction("btc8 enter");
		const member = find(enterHash, "NewPoolMember");
		const rise = find(enterHash, "PoolMemberBalanceChanged");
		expect(rise.eventIndex).toBe(member.eventIndex + 1);
		const changed = input(enterHash).map((row) =>
			row === rise ? { ...row, contractAddress: TBTC_POOL } : row,
		);
		const { activity, excluded } = stakingActivity(changed);
		expect(excluded).toEqual([
			expect.objectContaining({
				eventIndex: member.eventIndex,
				reason: "inconsistent_event",
				detail: "NewPoolMember is not followed by the member's balance change",
			}),
		]);
		expect(activity).toEqual([
			expect.objectContaining({
				eventIndex: rise.eventIndex,
				action: "add_to_pool",
				pool: TBTC_POOL,
			}),
		]);
	});
});

describe("exclusions", () => {
	const hash = transaction("btc8 add");

	test("a class outside the six mainnet versions is unknown_class", () => {
		const unknown = (row: EventRow) => ({ ...row, classHash: "0x1234" });
		const pool = input(hash).map((row) =>
			same(row.contractAddress, WBTC_POOL) ? unknown(row) : row,
		);
		const rise = find(hash, "PoolMemberBalanceChanged");
		expect(stakingActivity(pool).activity).toEqual([]);
		expect(stakingActivity(pool).excluded).toEqual([
			expect.objectContaining({
				eventIndex: rise.eventIndex,
				reason: "unknown_class",
			}),
		]);
		const increase = find(transaction("v2 increase"), "StakeOwnBalanceChanged");
		expect(stakingActivity([unknown(increase)]).excluded).toEqual([
			expect.objectContaining({ reason: "unknown_class" }),
		]);
	});

	test("a pool with no NewDelegationPool in the input is unknown_pool", () => {
		const { activity, excluded } = stakingActivity(rowsOf(hash));
		expect(activity).toEqual([]);
		expect(excluded).toEqual([
			expect.objectContaining({
				contractAddress: WBTC_POOL,
				reason: "unknown_pool",
			}),
		]);
	});

	test("fields of another version are unexpected_fields", () => {
		const increase = find(transaction("v2 increase"), "StakeOwnBalanceChanged");
		const extra = patch(increase, { old_delegated_stake: "0x0" });
		expect(stakingActivity([extra]).excluded).toEqual([
			expect.objectContaining({ reason: "unexpected_fields" }),
		]);
	});

	test("a row that did not decode keeps its status", () => {
		const increase = find(transaction("v2 increase"), "StakeOwnBalanceChanged");
		const failed: EventRow = {
			...increase,
			decoded: null,
			eventName: null,
			eventPath: null,
			decodeStatus: "decode_error",
			decodeError: "too few felts",
		};
		expect(stakingActivity([failed]).excluded).toEqual([
			expect.objectContaining({
				reason: "decode_error",
				detail: "too few felts",
			}),
		]);
	});

	test("a pool opened twice with another token is inconsistent", () => {
		const opened = pools.find((row) =>
			row.keys.some((key) => same(key, WBTC_POOL)),
		);
		if (opened === undefined) throw new Error("no WBTC pool");
		const again = { ...patch(opened, { token_address: TBTC }), eventIndex: 99 };
		const { excluded } = stakingActivity([opened, again]);
		expect(excluded).toEqual([
			expect.objectContaining({ eventIndex: 99, reason: "inconsistent_event" }),
		]);
	});
});
