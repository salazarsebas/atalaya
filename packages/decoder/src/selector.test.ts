import { describe, expect, test } from "bun:test";
import { selector } from "./selector";

describe("selector", () => {
	test("matches the selectors Starknet emits", () => {
		expect(selector("Transfer")).toBe(
			0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9n,
		);
		expect(selector("Approval")).toBe(
			0x134692b230b9e1ffa39098904722134159652b09c5bc41d88d6698779d228ffn,
		);
		expect(selector("__execute__")).toBe(
			0x15d40a3d6ca2ac30f4031e42be28da9b056fef9bb7357ac5e85627ee876e5adn,
		);
	});

	test("truncates keccak-256 to 250 bits", () => {
		// keccak-256("") is 0xc5d2...a470; clearing the top 6 bits gives 0x01d2...a470.
		expect(selector("")).toBe(
			0x1d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470n,
		);
		for (const name of ["Transfer", "Upgraded", "x", "ünïcode"]) {
			expect(selector(name) < 2n ** 250n).toBe(true);
		}
	});
});
