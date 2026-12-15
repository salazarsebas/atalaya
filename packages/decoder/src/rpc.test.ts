import { describe, expect, test } from "bun:test";
import { parseClassAbi } from "./abi";
import { createRpcClient, getClass, getClassAt, RpcError } from "./rpc";

const RPC_URL = "http://rpc.test";

/** A fetch stub that records requests and answers each one with `reply(request)`. */
function stubFetch(reply: (request: { id: number }) => Response) {
	const requests: { url: string; body: Record<string, unknown> }[] = [];
	const fetch = async (url: string, init: RequestInit) => {
		const body = JSON.parse(String(init.body)) as Record<string, unknown>;
		requests.push({ url, body });
		return reply(body as { id: number });
	};
	return { fetch, requests };
}

function json(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), { status });
}

describe("createRpcClient", () => {
	test("sends a JSON-RPC 2.0 request and returns the result", async () => {
		const { fetch, requests } = stubFetch(({ id }) =>
			json({ jsonrpc: "2.0", id, result: 42 }),
		);
		const client = createRpcClient(RPC_URL, { fetch });
		expect(await client.request("starknet_blockNumber", [])).toBe(42);
		expect(await client.request("starknet_blockNumber", [])).toBe(42);
		expect(requests).toEqual([
			{
				url: RPC_URL,
				body: {
					jsonrpc: "2.0",
					id: 1,
					method: "starknet_blockNumber",
					params: [],
				},
			},
			{
				url: RPC_URL,
				body: {
					jsonrpc: "2.0",
					id: 2,
					method: "starknet_blockNumber",
					params: [],
				},
			},
		]);
	});

	test("throws the node error with its code and data", async () => {
		const { fetch } = stubFetch(({ id }) =>
			json({
				jsonrpc: "2.0",
				id,
				error: { code: 28, message: "Class hash not found", data: "x" },
			}),
		);
		const promise = createRpcClient(RPC_URL, { fetch }).request(
			"starknet_getClass",
			[],
		);
		await expect(promise).rejects.toThrow(
			"starknet_getClass failed: Class hash not found",
		);
		await promise.catch((error: unknown) => {
			expect(error).toBeInstanceOf(RpcError);
			expect((error as RpcError).code).toBe(28);
			expect((error as RpcError).data).toBe("x");
		});
	});

	test("rejects HTTP errors", async () => {
		const { fetch } = stubFetch(() => new Response("busy", { status: 503 }));
		await expect(
			createRpcClient(RPC_URL, { fetch }).request("m", []),
		).rejects.toThrow("m failed with HTTP 503");
	});

	test("rejects bodies that are not JSON-RPC responses", async () => {
		const cases: [(id: number) => Response, string][] = [
			[() => new Response("not json"), "m returned a body that is not JSON"],
			[() => json([1]), "m returned a response that is not an object"],
			[
				(id) => json({ id, result: 1 }),
				"m returned a response without jsonrpc 2.0",
			],
			[
				(id) => json({ jsonrpc: "2.0", id: id + 1, result: 1 }),
				"m returned id 2, expected 1",
			],
			[
				(id) => json({ jsonrpc: "2.0", id }),
				"m returned neither result nor error",
			],
		];
		for (const [reply, message] of cases) {
			const { fetch } = stubFetch(({ id }) => reply(id));
			const promise = createRpcClient(RPC_URL, { fetch }).request("m", []);
			await expect(promise).rejects.toThrow(message);
			await expect(promise).rejects.toBeInstanceOf(RpcError);
		}
	});

	test("does not retry", async () => {
		const { fetch, requests } = stubFetch(
			() => new Response("", { status: 500 }),
		);
		await expect(
			createRpcClient(RPC_URL, { fetch }).request("m", []),
		).rejects.toThrow(RpcError);
		expect(requests).toHaveLength(1);
	});
});

describe("class methods", () => {
	test("getClass sends the block id before the class hash", async () => {
		const { fetch, requests } = stubFetch(({ id }) =>
			json({ jsonrpc: "2.0", id, result: {} }),
		);
		const client = createRpcClient(RPC_URL, { fetch });
		await getClass(client, "0x1");
		await getClass(client, "0x1", { block_hash: "0x2" });
		expect(requests.map((request) => request.body.params)).toEqual([
			["latest", "0x1"],
			[{ block_hash: "0x2" }, "0x1"],
		]);
		expect(requests[0]?.body.method).toBe("starknet_getClass");
	});

	test("getClassAt returns a class that parseClassAbi accepts", async () => {
		const strk = (await Bun.file(
			new URL("./fixtures/strk-token.json", import.meta.url),
		).json()) as {
			source: { address: string; blockNumber: number };
			contractClassVersion: string;
			abi: string;
		};
		const { fetch, requests } = stubFetch(({ id }) =>
			json({
				jsonrpc: "2.0",
				id,
				result: {
					sierra_program: [],
					contract_class_version: strk.contractClassVersion,
					entry_points_by_type: {},
					abi: strk.abi,
				},
			}),
		);
		const cls = await getClassAt(
			createRpcClient(RPC_URL, { fetch }),
			strk.source.address,
			{ block_number: strk.source.blockNumber },
		);
		expect(requests[0]?.body).toMatchObject({
			method: "starknet_getClassAt",
			params: [{ block_number: 19559000 }, strk.source.address],
		});
		expect(parseClassAbi(cls).functions.has("transfer")).toBe(true);
	});
});
