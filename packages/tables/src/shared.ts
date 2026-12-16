import { type EventRow, felt } from "@atalaya/storage";

/** Thrown when the input to a table is invalid, so building it would produce wrong rows. */
export class TableError extends Error {
	override name = "TableError";
}

export function decimalsByToken(
	decimals: ReadonlyMap<string, number> | undefined,
) {
	const byToken = new Map<string, number>();
	for (const [address, value] of decimals ?? []) {
		let token: string;
		try {
			token = felt(address);
		} catch {
			throw new TableError(`decimals key ${address} is not a felt`);
		}
		if (!Number.isInteger(value) || value < 0 || value > 255) {
			throw new TableError(
				`decimals of ${token} must be an integer from 0 to 255, got ${value}`,
			);
		}
		const known = byToken.get(token);
		if (known !== undefined && known !== value) {
			throw new TableError(
				`decimals of ${token} are given twice: ${known} and ${value}`,
			);
		}
		byToken.set(token, value);
	}
	return byToken;
}

/**
 * `amount` divided by `10 ** decimals` as an exact decimal string, in the form described on
 * `TokenTransfer.amountAdjusted`.
 */
export function adjustAmount(amount: bigint, decimals: number): string {
	if (amount < 0n) {
		throw new TableError(`amount must not be negative, got ${amount}`);
	}
	if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
		throw new TableError(
			`decimals must be an integer from 0 to 255, got ${decimals}`,
		);
	}
	const scale = 10n ** BigInt(decimals);
	const whole = (amount / scale).toString();
	const fraction = (amount % scale)
		.toString()
		.padStart(decimals, "0")
		.replace(/0+$/, "");
	return fraction === "" ? whole : `${whole}.${fraction}`;
}

/** The leaf name of a decoded event: the last variant of its path, or its name without one. */
export const leafName = (row: EventRow) =>
	row.eventPath !== null && row.eventPath.length > 0
		? row.eventPath.at(-1)
		: row.eventName;
