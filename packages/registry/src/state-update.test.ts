import { describe, expect, test } from "bun:test";
import { createRpcClient, RpcError } from "@atalaya/decoder";
import { isProxySlot, PROXY_SLOTS } from "./proxy";
import { getStateUpdate, parseStateUpdate } from "./state-update";

/** Mainnet block 8987785, where the STRK token replaced its class. */
const fixture = (await Bun.file(
	new URL("./fixtures/mainnet-state-updates.json", import.meta.url),
).json()) as { stateUpdates: Record<string, Record<string, unknown>> };
const upgrade = fixture.stateUpdates["8987785"] as Record<string, unknown>;

/** Mainnet block 2823, where ETH moved its impl_address in tx 0x46e6ec66...7a1. */
const { ethUpgrade } = (await Bun.file(
	new URL("./fixtures/mainnet-proxies.json", import.meta.url),
).json()) as {
	ethUpgrade: {
		stateUpdate: Record<string, unknown>;
		after: { implAddress: string };
	};
};

describe("parseStateUpdate", () => {
	test("keeps the bindings and roots of a mainnet update", () => {
		const update = parseStateUpdate(upgrade);
		expect(update.blockHash).toBe(BigInt(upgrade.block_hash as string));
		expect(update.oldRoot).toBe(BigInt(upgrade.old_root as string));
		expect(update.newRoot).toBe(BigInt(upgrade.new_root as string));
		expect(update.deployedContracts).toEqual([]);
		expect(update.replacedClasses).toEqual([
			{
				address:
					0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938dn,
				classHash:
					0x2e77ee61d4df3d988ee1f42ea5442e913862cc82c2584d212ecda76666498fcn,
			},
		]);
	});

	test("keeps only the writes to proxy implementation slots (block 2823)", () => {
		const { stateUpdate } = ethUpgrade;
		const writes = parseStateUpdate(stateUpdate).proxySlotWrites;
		const ETH =
			0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7n;
		expect(writes.filter((write) => write.address === ETH)).toEqual([
			{
				address: ETH,
				key: PROXY_SLOTS.get("impl_address") as bigint,
				value: BigInt(ethUpgrade.after.implAddress),
			},
		]);
		expect(writes.every((write) => isProxySlot(write.key))).toBe(true);
		const diff = stateUpdate.state_diff as {
			storage_diffs: { storage_entries: unknown[] }[];
		};
		const entries = diff.storage_diffs.flatMap((d) => d.storage_entries);
		expect(writes.length).toBeGreaterThan(0);
		expect(writes.length).toBeLessThan(entries.length);
	});

	test("ignores declarations, which bind no address", () => {
		const diff = upgrade.state_diff as Record<string, unknown>;
		const update = parseStateUpdate({
			...upgrade,
			state_diff: {
				...diff,
				declared_classes: [{ class_hash: "0xa", compiled_class_hash: "0xb" }],
				deprecated_declared_classes: ["0xc"],
			},
		});
		expect(update.deployedContracts).toEqual([]);
		expect(update.replacedClasses).toHaveLength(1);
	});

	test("rejects a pre-confirmed update, which has no block hash", () => {
		const { block_hash: _, new_root: __, ...preConfirmed } = upgrade;
		expect(() => parseStateUpdate(preConfirmed)).toThrow(
			"state update has no block_hash",
		);
	});

	test("rejects malformed updates", () => {
		const diff = upgrade.state_diff as Record<string, unknown>;
		const cases: [unknown, string][] = [
			[null, "state update is not an object"],
			[{ ...upgrade, state_diff: undefined }, "state update has no state_diff"],
			[
				{ ...upgrade, state_diff: { ...diff, replaced_classes: undefined } },
				"state update has no replaced_classes list",
			],
			[
				{ ...upgrade, state_diff: { ...diff, deployed_contracts: [1] } },
				"state update has a malformed deployed_contracts entry",
			],
			[
				{
					...upgrade,
					state_diff: { ...diff, deployed_contracts: [{ class_hash: "0x1" }] },
				},
				"state update has no address",
			],
			[
				{ ...upgrade, state_diff: { ...diff, storage_diffs: undefined } },
				"state update has no storage_diffs list",
			],
			[
				{
					...upgrade,
					state_diff: { ...diff, storage_diffs: [{ address: "0x1" }] },
				},
				"state update has no storage_entries list",
			],
			[
				{
					...upgrade,
					state_diff: {
						...diff,
						storage_diffs: [
							{ address: "0x1", storage_entries: [{ key: "0x1" }] },
						],
					},
				},
				"state update has no value",
			],
		];
		for (const [input, message] of cases) {
			expect(() => parseStateUpdate(input)).toThrow(message);
			expect(() => parseStateUpdate(input)).toThrow(RpcError);
		}
	});
});

describe("getStateUpdate", () => {
	test("requests a block by number and parses the result", async () => {
		const requests: unknown[] = [];
		const client = createRpcClient("http://rpc.test", {
			fetch: async (_url, init) => {
				const body = JSON.parse(String(init.body)) as { id: number };
				requests.push(body);
				return new Response(
					JSON.stringify({ jsonrpc: "2.0", id: body.id, result: upgrade }),
				);
			},
		});
		const update = await getStateUpdate(client, 8987785);
		expect(requests[0]).toMatchObject({
			method: "starknet_getStateUpdate",
			params: [{ block_number: 8987785 }],
		});
		expect(update.replacedClasses).toHaveLength(1);
	});
});
