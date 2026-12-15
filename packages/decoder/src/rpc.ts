/** Error returned by a JSON-RPC node, or a response that is not valid JSON-RPC. */
export class RpcError extends Error {
	override name = "RpcError";

	constructor(
		message: string,
		readonly code: number | null = null,
		readonly data: unknown = undefined,
	) {
		super(message);
	}
}

/** The seam between Starknet methods and the transport, so callers and tests can inject their own. */
export interface RpcClient {
	request(method: string, params: unknown[]): Promise<unknown>;
}

export type BlockId =
	"latest" | { block_number: number } | { block_hash: string };

export interface RpcClientOptions {
	fetch?: (input: string, init: RequestInit) => Promise<Response>;
}

/** A minimal JSON-RPC 2.0 client over HTTP. It does not retry. */
export function createRpcClient(
	url: string,
	options: RpcClientOptions = {},
): RpcClient {
	const fetchFn = options.fetch ?? fetch;
	let nextId = 0;
	return {
		async request(method, params) {
			const id = ++nextId;
			const response = await fetchFn(url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
			});
			if (!response.ok) {
				throw new RpcError(`${method} failed with HTTP ${response.status}`);
			}
			let body: unknown;
			try {
				body = await response.json();
			} catch {
				throw new RpcError(`${method} returned a body that is not JSON`);
			}
			if (typeof body !== "object" || body === null || Array.isArray(body)) {
				throw new RpcError(
					`${method} returned a response that is not an object`,
				);
			}
			const message = body as Record<string, unknown>;
			if (message.jsonrpc !== "2.0") {
				throw new RpcError(`${method} returned a response without jsonrpc 2.0`);
			}
			if (message.id !== id) {
				throw new RpcError(
					`${method} returned id ${JSON.stringify(message.id)}, expected ${id}`,
				);
			}
			if ("error" in message) {
				const error = message.error as Record<string, unknown> | null;
				throw new RpcError(
					`${method} failed: ${String(error?.message ?? "unknown error")}`,
					typeof error?.code === "number" ? error.code : null,
					error?.data,
				);
			}
			if (!("result" in message)) {
				throw new RpcError(`${method} returned neither result nor error`);
			}
			return message.result;
		},
	};
}

/** Fetches a class by hash. Parse its ABI with `parseClassAbi`. */
export function getClass(
	client: RpcClient,
	classHash: string,
	blockId: BlockId = "latest",
): Promise<unknown> {
	return client.request("starknet_getClass", [blockId, classHash]);
}

/** Fetches the class of a contract as it was at `blockId`. Parse its ABI with `parseClassAbi`. */
export function getClassAt(
	client: RpcClient,
	contractAddress: string,
	blockId: BlockId = "latest",
): Promise<unknown> {
	return client.request("starknet_getClassAt", [blockId, contractAddress]);
}
