import { describe, expect, test } from "bun:test";
import { parseAbi } from "./abi";
import { parseCairo0Abi } from "./abi-cairo0";
import { decodeEvent, type RawEvent, UnknownEventError } from "./event";
import { DecodeError, FIELD_PRIME } from "./felt";
import { selector } from "./selector";

interface ClassFixture {
	source: { address: string; blockNumber: number; method: string };
	classHash: string;
	contractClassVersion: string;
	abi: string;
}

interface EmittedEvent extends RawEvent {
	from_address: string;
	block_number: number;
	transaction_hash: string;
	keys: string[];
	data: string[];
}

const fixture = async <T>(name: string) =>
	(await Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).json()) as T;

/**
 * Mainnet events recorded once with `starknet_getEvents`, exactly as the RPC
 * returned them, each with its contract, block number and transaction hash.
 */
const events = await fixture<{
	strkTransfer: EmittedEvent;
	strkApproval: EmittedEvent;
	legacyTransfer: EmittedEvent;
	nestedUpgraded: EmittedEvent;
	daiApproval: EmittedEvent;
	daiTransfer: EmittedEvent;
	argentExecuted: EmittedEvent;
	jediswapSwap: EmittedEvent;
	jediswapTransfer: EmittedEvent;
}>("mainnet-events.json");

/** STRK token, class 0x2e77ee61...98fc, recorded at block 19559000. */
const strk = parseAbi((await fixture<ClassFixture>("strk-token.json")).abi);
/** Cairo 1.0 ERC20 at 0x06182278...1b11, class 0x6551d5af...9577, recorded at block 95000. */
const legacy = parseAbi((await fixture<ClassFixture>("legacy-erc20.json")).abi);
/** Dojo contract at 0x023fcd09...b282, class 0x3681e482...5526, recorded at block 1500491. */
const dojo = parseAbi((await fixture<ClassFixture>("dojo-actions.json")).abi);

/** Cairo 0 class ABIs recorded at block 60000, each with its address and class hash. */
const cairo0 = await fixture<
	Record<"dai" | "argentAccount", { abi: unknown[] }>
>("cairo0-classes.json");
/** DAI 0xda114221...6eb3, class 0x1cb96b93...9b46, a Cairo 0 ERC20 that is not a proxy. */
const dai = parseCairo0Abi(cairo0.dai.abi);
/** Argent account implementation, class 0x33434ad8...abe2, behind the proxy 0x055e85e0...c860. */
const argent = parseCairo0Abi(cairo0.argentAccount.abi);
/** JediSwap V1 pair 0x04d0390b...db6a, implementation class 0x2b39bc3f...0d3b, which declares Transfer and Approval twice. */
const jediswapPair = parseCairo0Abi(
	(await fixture<{ abi: unknown[] }>("jediswap-v1-pair.json")).abi,
);

const ERC20 = "openzeppelin_token::erc20::erc20::ERC20Component";

describe("mainnet events", () => {
	test("STRK Transfer through a flat component (block 19559000, tx 0x6625fc79...a806)", () => {
		expect(decodeEvent(strk, events.strkTransfer)).toEqual({
			name: `${ERC20}::Transfer`,
			path: ["ERC20Event", "Transfer"],
			fields: {
				from: 0x1e806da524dde39ab2cbca7e2dc78bee051582eea5c32a1b7bfe9396e395841n,
				to: 0x1176a1bd84444c89232ec27754698e5d2e7e1a7f1539f12027f28b23ec9f3d8n,
				value: 0x4af2d02cabe700n,
			},
		});
	});

	test("STRK Approval through a flat component (block 19559016, tx 0xa6ae777b...cf4)", () => {
		expect(decodeEvent(strk, events.strkApproval)).toEqual({
			name: `${ERC20}::Approval`,
			path: ["ERC20Event", "Approval"],
			fields: {
				owner:
					0x7bc234bd86f342b91242d3dc1989585c882cdcce26ff5f9f7c9b76a86607986n,
				spender:
					0x35862329c72138bcdcf910dedd8280a3da5a73d42f3df0ca35c05285a5e57bdn,
				value: 0x8291a0b210fa17080000n,
			},
		});
	});

	test("Dojo Upgraded through a nested component, two selectors in keys (block 1500491, tx 0x66ac0ef1...8495)", () => {
		const event = events.nestedUpgraded;
		expect(event.keys.map(BigInt)).toEqual([
			selector("UpgradeableEvent"),
			selector("Upgraded"),
		]);
		expect(decodeEvent(dojo, event)).toEqual({
			name: "dojo::contract::components::upgradeable::upgradeable_cpt::Upgraded",
			path: ["UpgradeableEvent", "Upgraded"],
			fields: {
				class_hash:
					0x3681e48229c3209f4f21f61351267f38cbac7a53cd66f718eba3ac938175526n,
			},
		});
	});

	test("Cairo 1.0 Transfer with every input in data (block 95000, tx 0x5456f192...3475)", () => {
		expect(decodeEvent(legacy, events.legacyTransfer)).toEqual({
			name: "Transfer",
			path: [],
			fields: {
				from: 0n,
				to: 0x632a7b97d4440a7ec21733bbc0b71cbce040687fb960d66e9f2a2883001a335n,
				value: 0x21e19e0c9bab2400000n,
			},
		});
	});

	test("Cairo 0 DAI Approval and Transfer, Uint256 as u256 (block 60000, tx 0x659efd2d...39c5)", () => {
		const fields = {
			owner: 0x6647e4014f073df9869e288f8a958a094564275f2ab48d2e7c8554990891fd2n,
			spender:
				0x10884171baf1914edc28d7afb619b40a4051cfae78a094a55d230f19e944a28n,
			value: 0x76484e20ed8b58a1n,
		};
		expect(decodeEvent(dai, events.daiApproval)).toEqual({
			name: "Approval",
			path: [],
			fields,
		});
		expect(decodeEvent(dai, events.daiTransfer)).toEqual({
			name: "Transfer",
			path: [],
			fields: {
				sender: fields.owner,
				recipient: fields.spender,
				value: fields.value,
			},
		});
	});

	test("Cairo 0 Argent transaction_executed, response_len and response as one array (block 60000, tx 0x35fe1d2a...fd55)", () => {
		expect(decodeEvent(argent, events.argentExecuted)).toEqual({
			name: "transaction_executed",
			path: [],
			fields: {
				hash: 0x35fe1d2a28cc6c9c0fd393021cb593dee903c721e7cd4f475631441bcb6fd55n,
				response: [1n, 0x18cbbba4f82a23n, 0n],
			},
		});
	});

	test("Cairo 0 JediSwap V1 pair Swap, declared once in a class that repeats other names (block 19589730, tx 0x6f76c495...b041, event 5)", () => {
		const account =
			0x3c34c0ba7711888d6a2f96012e74e94dac01dcdce750775085b95870abffb43n;
		expect(decodeEvent(jediswapPair, events.jediswapSwap)).toEqual({
			name: "Swap",
			path: [],
			fields: {
				sender: account,
				amount0In: 0n,
				amount1In: 0x32c9805n,
				amount0Out: 0x89ef18918e9351n,
				amount1Out: 0n,
				to: account,
			},
		});
	});

	test("Cairo 0 JediSwap V1 pair Transfer, declared twice, does not decode (block 19506358, tx 0x2142ffbd...1483, event 3)", () => {
		let thrown: unknown;
		try {
			decodeEvent(jediswapPair, events.jediswapTransfer);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(DecodeError);
		expect(thrown).not.toBeInstanceOf(UnknownEventError);
		expect((thrown as DecodeError).message).toBe(
			"event Transfer is declared 2 times in the abi, so its fields are ambiguous",
		);
	});

	test("a Cairo 0 abi whose only event is declared twice is still a Cairo 0 abi (synthetic: the block 19506358 Transfer)", () => {
		const transfer = { type: "event", name: "Transfer", keys: [], data: [] };
		const abi = parseCairo0Abi([transfer, transfer]);
		expect(() => decodeEvent(abi, events.jediswapTransfer)).toThrow(
			"event Transfer is declared 2 times in the abi, so its fields are ambiguous",
		);
	});

	test("a Cairo 0 event with a key beyond its selector does not decode (synthetic: block 60000 DAI Transfer plus a key)", () => {
		const event = {
			...events.daiTransfer,
			keys: [...events.daiTransfer.keys, "0x1"],
		};
		expect(() => decodeEvent(dai, event)).toThrow("1 keys left over");
	});

	test("accepts an RPC emitted event object as is", () => {
		const emitted: EmittedEvent = {
			from_address: events.strkTransfer.from_address,
			block_number: events.strkTransfer.block_number,
			transaction_hash: events.strkTransfer.transaction_hash,
			keys: [...events.strkTransfer.keys],
			data: [...events.strkTransfer.data],
		};
		expect(decodeEvent(strk, emitted).name).toBe(`${ERC20}::Transfer`);
	});
});

describe("fail closed on mainnet layouts", () => {
	const transfer = events.strkTransfer;

	test("rejects leftover data", () => {
		expect(() =>
			decodeEvent(strk, { ...transfer, data: [...transfer.data, "0x1"] }),
		).toThrow("1 data left over");
	});

	test("rejects leftover keys", () => {
		expect(() =>
			decodeEvent(strk, { ...transfer, keys: [...transfer.keys, "0x1"] }),
		).toThrow("1 keys left over");
	});

	test("rejects keys that run short", () => {
		expect(() =>
			decodeEvent(strk, { ...transfer, keys: transfer.keys.slice(0, 2) }),
		).toThrow(`${ERC20}::Transfer field to: keys run short at index 2`);
	});

	test("rejects data that runs short", () => {
		expect(() =>
			decodeEvent(strk, { ...transfer, data: transfer.data.slice(0, 1) }),
		).toThrow(`${ERC20}::Transfer field value: data run short at index 1`);
	});

	test("rejects an event without keys", () => {
		expect(() => decodeEvent(strk, { keys: [], data: [] })).toThrow(
			"keys run short at index 0",
		);
	});

	test("rejects an unknown selector with UnknownEventError", () => {
		const unknown = {
			...transfer,
			keys: ["0x1234", ...transfer.keys.slice(1)],
		};
		expect(() => decodeEvent(strk, unknown)).toThrow(UnknownEventError);
		try {
			decodeEvent(strk, unknown);
		} catch (error) {
			expect((error as UnknownEventError).selector).toBe(0x1234n);
		}
	});

	test("rejects a Cairo 1.0 event with more than one key", () => {
		const event = events.legacyTransfer;
		expect(() =>
			decodeEvent(legacy, { ...event, keys: [...event.keys, "0x0"] }),
		).toThrow("1 keys left over");
	});

	test("rejects a Cairo 1.0 event with an unknown selector", () => {
		expect(() =>
			decodeEvent(legacy, { keys: [selector("Mint")], data: [] }),
		).toThrow(UnknownEventError);
	});

	test("rejects an unknown selector inside a nested component", () => {
		const event = events.nestedUpgraded;
		expect(() =>
			decodeEvent(dojo, { ...event, keys: [event.keys[0] ?? "", "0x5"] }),
		).toThrow(UnknownEventError);
	});

	test("rejects felts outside the field", () => {
		expect(() =>
			decodeEvent(strk, { ...transfer, data: ["0x1", FIELD_PRIME] }),
		).toThrow(DecodeError);
	});
});

type Entry = Record<string, unknown>;

const member = (name: string, type: string, kind = "data") => ({
	name,
	type,
	kind,
});
const structEvent = (name: string, members: Entry[]): Entry => ({
	type: "event",
	name,
	kind: "struct",
	members,
});
const enumEvent = (name: string, variants: Entry[]): Entry => ({
	type: "event",
	name,
	kind: "enum",
	variants,
});
const abiOf = (...entries: Entry[]) => parseAbi(entries);

const OPTION_U32 = "core::option::Option::<core::integer::u32>";

describe("every type kind", () => {
	const abi = abiOf(
		{
			type: "struct",
			name: "t::Point",
			members: [
				{ name: "x", type: "core::integer::u8" },
				{ name: "y", type: "core::integer::i8" },
			],
		},
		{
			type: "enum",
			name: OPTION_U32,
			variants: [
				{ name: "Some", type: "core::integer::u32" },
				{ name: "None", type: "()" },
			],
		},
		{
			type: "enum",
			name: "t::Color",
			variants: [
				{ name: "Red", type: "()" },
				{
					name: "Rgb",
					type: "(core::integer::u8, core::integer::u8, core::integer::u8)",
				},
			],
		},
		structEvent("t::Everything", [
			member("id", "core::felt252", "key"),
			member("who", "core::starknet::contract_address::ContractAddress", "key"),
			member("flag", "core::bool"),
			member("neg", "core::integer::i32"),
			member("big", "core::integer::u256"),
			member("list", "core::array::Span::<core::integer::u16>"),
			member("pair", "[core::integer::u8; 2]"),
			member("tuple", "(core::felt252, core::bool)"),
			member("nothing", "()"),
			member("point", "t::Point"),
			member("some", OPTION_U32),
			member("none", OPTION_U32),
			member("color", "t::Color"),
			member("bounded", "core::internal::bounded_int::BoundedInt::<-10, 10>"),
			member("nonzero", "core::zeroable::NonZero::<core::integer::u64>"),
			member("text", "core::byte_array::ByteArray"),
			member("eth", "core::starknet::eth_address::EthAddress"),
			member("word", "core::bytes_31::bytes31"),
			member("hash", "core::starknet::class_hash::ClassHash"),
		]),
		enumEvent("t::Event", [member("Everything", "t::Everything", "nested")]),
	);
	const keys = [selector("Everything"), 0x99n, 0xabcn];
	const data = [
		...[1n, FIELD_PRIME - 5n, 5n, 1n],
		...[2n, 7n, 9n],
		...[3n, 4n],
		...[0xfn, 0n],
		...[200n, FIELD_PRIME - 1n],
		...[0n, 42n],
		...[1n],
		...[1n, 1n, 2n, 3n],
		...[FIELD_PRIME - 3n, 7n],
		...[0n, 0x6869n, 2n],
		...[2n ** 160n - 1n, 2n ** 248n - 1n, 0x1234n],
	];

	test("decodes each kind with its Serde layout", () => {
		expect(decodeEvent(abi, { keys, data })).toEqual({
			name: "t::Everything",
			path: ["Everything"],
			fields: {
				id: 0x99n,
				who: 0xabcn,
				flag: true,
				neg: -5n,
				big: (1n << 128n) + 5n,
				list: [7n, 9n],
				pair: [3n, 4n],
				tuple: [0xfn, false],
				nothing: null,
				point: { x: 200n, y: -1n },
				some: { variant: "Some", value: 42n },
				none: { variant: "None", value: null },
				color: { variant: "Rgb", value: [1n, 2n, 3n] },
				bounded: -3n,
				nonzero: 7n,
				text: "hi",
				eth: 2n ** 160n - 1n,
				word: 2n ** 248n - 1n,
				hash: 0x1234n,
			},
		});
	});

	const withData = (index: number, ...felts: bigint[]) => {
		const copy = [...data];
		copy.splice(index, 1, ...felts);
		return { keys, data: copy };
	};

	test.each([
		["bool other than 0 or 1", withData(0, 2n), "field flag: expected 0 or 1"],
		[
			"array longer than the data left",
			withData(4, 1000n),
			"field list: array length 1000 exceeds",
		],
		["u8 overflow", withData(11, 256n), "field point: value 256 does not fit"],
		[
			"enum index past the variants",
			withData(16, 2n),
			"t::Color has no variant 2",
		],
		[
			"BoundedInt out of range",
			withData(20, 11n),
			"field bounded: value 11 is outside BoundedInt<-10, 10>",
		],
		["NonZero zero", withData(21, 0n), "field nonzero: NonZero value is zero"],
		[
			"EthAddress over 160 bits",
			withData(25, 2n ** 160n),
			"does not fit in eth_address",
		],
		[
			"bytes31 over 248 bits",
			withData(26, 2n ** 248n),
			"does not fit in bytes31",
		],
	])("rejects %s", (_, event, message) => {
		expect(() => decodeEvent(abi, event)).toThrow(message);
	});

	test("rejects a ContractAddress of 2^251 or more", () => {
		expect(() =>
			decodeEvent(abi, { keys: [keys[0] ?? 0n, 0x99n, 2n ** 251n], data }),
		).toThrow("field who: value");
	});
});

describe("enum event layouts", () => {
	const ping = structEvent("t::Ping", [
		member("id", "core::integer::u8", "key"),
	]);
	const pong = structEvent("t::Pong", [member("id", "core::integer::u8")]);

	test("nests an enum inside an enum with one selector per level", () => {
		const abi = abiOf(
			ping,
			enumEvent("t::Inner", [member("Ping", "t::Ping", "nested")]),
			enumEvent("t::Event", [member("Inner", "t::Inner", "nested")]),
		);
		expect(
			decodeEvent(abi, {
				keys: [selector("Inner"), selector("Ping"), 5n],
				data: [],
			}),
		).toEqual({ name: "t::Ping", path: ["Inner", "Ping"], fields: { id: 5n } });
	});

	test("decodes a key variant into the keys after its selector", () => {
		const abi = abiOf(
			enumEvent("t::Event", [member("Flag", "core::felt252", "key")]),
		);
		expect(
			decodeEvent(abi, { keys: [selector("Flag"), 9n], data: [] }),
		).toEqual({ name: "t::Event", path: ["Flag"], fields: { Flag: 9n } });
	});

	test("fails only on a selector that two flat components share", () => {
		const abi = abiOf(
			ping,
			pong,
			enumEvent("t::A", [member("Ping", "t::Ping", "nested")]),
			enumEvent("t::B", [
				member("Ping", "t::Ping", "nested"),
				member("Pong", "t::Pong", "nested"),
			]),
			enumEvent("t::Event", [
				member("CompA", "t::A", "flat"),
				member("CompB", "t::B", "flat"),
			]),
		);
		expect(() =>
			decodeEvent(abi, { keys: [selector("Ping"), 1n], data: [] }),
		).toThrow(
			`selector 0x${selector("Ping").toString(16)} is ambiguous in t::Event: CompA.Ping, CompB.Ping`,
		);
		expect(decodeEvent(abi, { keys: [selector("Pong")], data: [2n] })).toEqual({
			name: "t::Pong",
			path: ["CompB", "Pong"],
			fields: { id: 2n },
		});
	});

	test("rejects an ABI with more than one root event", () => {
		const abi = abiOf(enumEvent("t::Event", []), enumEvent("t::Other", []));
		expect(() => decodeEvent(abi, { keys: [1n], data: [] })).toThrow(
			"abi must have exactly one root enum event, found t::Event, t::Other",
		);
	});

	test("rejects an ABI without events", () => {
		expect(() => decodeEvent(abiOf(), { keys: [1n], data: [] })).toThrow(
			"found none",
		);
	});

	test("rejects an ABI whose events contain themselves", () => {
		const abi = abiOf(
			enumEvent("t::A", [member("Loop", "t::B", "flat")]),
			enumEvent("t::B", [member("Loop", "t::A", "flat")]),
			enumEvent("t::Event", [member("Start", "t::A", "flat")]),
		);
		expect(() => decodeEvent(abi, { keys: [1n], data: [] })).toThrow(
			"contains itself",
		);
	});
});

describe("prototype safety", () => {
	const abi = abiOf(
		{
			type: "struct",
			name: "t::Evil",
			members: [
				{ name: "__proto__", type: "core::felt252" },
				{ name: "constructor", type: "core::felt252" },
			],
		},
		structEvent("t::Hit", [
			member("__proto__", "t::Evil"),
			member("constructor", "core::felt252"),
		]),
		enumEvent("t::Event", [
			member("Hit", "t::Hit", "nested"),
			member("__proto__", "core::felt252", "key"),
		]),
	);
	const before = Object.getOwnPropertyNames(Object.prototype);

	const expectOwn = (value: object, key: string, expected: unknown) => {
		expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
		expect(Object.getOwnPropertyDescriptor(value, key)).toEqual({
			value: expected,
			writable: true,
			enumerable: true,
			configurable: true,
		});
	};

	test("keeps __proto__ and constructor members as own data properties", () => {
		const { fields } = decodeEvent(abi, {
			keys: [selector("Hit")],
			data: [1n, 2n, 3n],
		});
		expect(Object.keys(fields)).toEqual(["__proto__", "constructor"]);
		expectOwn(fields, "constructor", 3n);
		const inner = Object.getOwnPropertyDescriptor(fields, "__proto__")
			?.value as object;
		expectOwn(fields, "__proto__", inner);
		expectOwn(inner, "__proto__", 1n);
		expectOwn(inner, "constructor", 2n);
		expect(Object.keys(inner)).toEqual(["__proto__", "constructor"]);
	});

	test("keeps a __proto__ key variant as an own data property", () => {
		const { fields } = decodeEvent(abi, {
			keys: [selector("__proto__"), 4n],
			data: [],
		});
		expectOwn(fields, "__proto__", 4n);
	});

	test("leaves Object.prototype untouched", () => {
		decodeEvent(abi, { keys: [selector("Hit")], data: [1n, 2n, 3n] });
		decodeEvent(abi, { keys: [selector("__proto__"), 4n], data: [] });
		expect(Object.getOwnPropertyNames(Object.prototype)).toEqual(before);
		expect(({} as Record<string, unknown>).constructor).toBe(Object);
	});
});
