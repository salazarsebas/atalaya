import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex } from "@noble/hashes/utils.js";

const MASK_250 = 2n ** 250n - 1n;
const utf8 = new TextEncoder();

/**
 * The Starknet selector of a name: keccak-256 of its UTF-8 bytes truncated to
 * 250 bits (`sn_keccak`). Events use it for the variant or event name in keys.
 */
export function selector(name: string): bigint {
	return BigInt(`0x${bytesToHex(keccak_256(utf8.encode(name)))}`) & MASK_250;
}
