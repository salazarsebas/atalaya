import { describe, expect, test } from "bun:test";
import { RpcError } from "@atalaya/decoder";
import { parseBlockHeader, parseEmittedEvents } from "./events";
import { strk } from "./fixtures/mainnet";

const page = strk.events as { events: Record<string, unknown>[] };
const [first] = page.events;
if (first === undefined) throw new Error("empty fixture");

describe("parseEmittedEvents", () => {
	test("reads a mainnet page (STRK, blocks 8987784 to 8987786)", () => {
		const events = parseEmittedEvents(strk.events);
		expect(events).toHaveLength(31);
		expect(events[0]).toEqual({
			fromAddress:
				"0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d",
			keys: [
				"0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9",
			],
			data: [
				"0x3948411581286e31be9b1786f2c3cf0085b906e1b55a2bf52ec4c1ff99ace10",
				"0x1176a1bd84444c89232ec27754698e5d2e7e1a7f1539f12027f28b23ec9f3d8",
				"0xab5fcfc1ff0b580",
				"0x0",
			],
			blockNumber: 8987784,
			blockHash:
				"0x6307714ce0cc81818828c867681f3c1f5c6d331ea3b0b9414693500b31f5883",
			transactionHash:
				"0x66a0fdc016e1e1cffdbdd0a92ef2dcc1b6a2ea2f78cb594e454179cef0f3330",
			transactionIndex: 0,
			eventIndex: 13,
		});
	});

	test("normalizes felts to lowercase hex without leading zeros", () => {
		const [event] = parseEmittedEvents({
			events: [
				{
					...first,
					from_address:
						"0x04718F5A0FC34CC1AF16A1CDEE98FFB20C31F5CD61D6AB07201858F4287C938D",
					keys: [
						"0x0099cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9",
					],
					data: ["0x000"],
					block_hash:
						"0x06307714CE0CC81818828C867681F3C1F5C6D331EA3B0B9414693500B31F5883",
					transaction_hash:
						"0x00066a0fdc016e1e1cffdbdd0a92ef2dcc1b6a2ea2f78cb594e454179cef0f3330",
				},
			],
		});
		expect(event).toMatchObject({
			fromAddress:
				"0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d",
			keys: [
				"0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9",
			],
			data: ["0x0"],
			blockHash:
				"0x6307714ce0cc81818828c867681f3c1f5c6d331ea3b0b9414693500b31f5883",
			transactionHash:
				"0x66a0fdc016e1e1cffdbdd0a92ef2dcc1b6a2ea2f78cb594e454179cef0f3330",
		});
	});

	test("rejects an event of a pre-confirmed block", () => {
		const { block_hash: _hash, block_number: _number, ...pending } = first;
		expect(() => parseEmittedEvents({ events: [pending] })).toThrow(RpcError);
		const { block_hash: _onlyHash, ...withoutHash } = first;
		expect(() => parseEmittedEvents({ events: [withoutHash] })).toThrow(
			"event has no block_hash",
		);
	});

	test("rejects an event without its position in the block", () => {
		const { event_index: _index, ...partial } = first;
		expect(() => parseEmittedEvents({ events: [partial] })).toThrow(
			"event has no valid event_index",
		);
		expect(() =>
			parseEmittedEvents({ events: [{ ...first, transaction_index: -1 }] }),
		).toThrow(RpcError);
	});

	test("rejects a page without an events list", () => {
		expect(() => parseEmittedEvents({})).toThrow(RpcError);
	});
});

describe("parseBlockHeader", () => {
	test("reads a mainnet block (8987785)", () => {
		expect(parseBlockHeader(strk.blocks["8987785"])).toEqual({
			blockNumber: 8987785,
			blockHash:
				"0x6a5a59a7550fe4fe5b5b0b17eb8091f4a3ceda283f61a8327b771ec235c1f51",
			parentHash:
				"0x6307714ce0cc81818828c867681f3c1f5c6d331ea3b0b9414693500b31f5883",
			timestamp: 1776703078,
			status: "ACCEPTED_ON_L1",
		});
	});

	test("reads an ACCEPTED_ON_L2 block", () => {
		expect(
			parseBlockHeader({
				...(strk.blocks["8987785"] as object),
				status: "ACCEPTED_ON_L2",
			}).status,
		).toBe("ACCEPTED_ON_L2");
	});

	test("rejects a pre-confirmed block", () => {
		const {
			block_hash: _hash,
			parent_hash: _parent,
			new_root: _root,
			...header
		} = strk.blocks["8987785"] as Record<string, unknown>;
		const preConfirmed = { ...header, status: "PRE_CONFIRMED" };
		expect(() => parseBlockHeader(preConfirmed)).toThrow(
			"block has status PRE_CONFIRMED, not ACCEPTED_ON_L2 or ACCEPTED_ON_L1",
		);
		expect(() =>
			parseBlockHeader({ ...preConfirmed, status: "ACCEPTED_ON_L2" }),
		).toThrow("block has no block_hash");
	});

	test("rejects a block without a parent_hash or a status", () => {
		const { parent_hash: _parent, ...noParent } = strk.blocks[
			"8987785"
		] as Record<string, unknown>;
		expect(() => parseBlockHeader(noParent)).toThrow(
			"block has no parent_hash",
		);
		const { status: _status, ...noStatus } = strk.blocks["8987785"] as Record<
			string,
			unknown
		>;
		expect(() => parseBlockHeader(noStatus)).toThrow(
			"block has status undefined",
		);
	});
});
