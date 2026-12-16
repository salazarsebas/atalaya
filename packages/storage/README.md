# @atalaya/storage

Turns emitted events into rows (`decodeEvents`) and writes them to hive-partitioned Parquet (`writeEvents`):

```
<directory>/date=YYYY-MM-DD/contract_address=0x…/<fromBlock>-<toBlock>.parquet
```

Every row keeps its raw `keys` and `data` felts. `decoded` holds the decoded fields as JSON text when `decode_status` is `ok`, and is null otherwise.

## Querying the dataset with DuckDB

The queries below are tested against DuckDB 2.0.1, the version `@duckdb/node-api` pins in this package. The tests run every block of this section exactly as written, against a dataset written from recorded mainnet events, so a block that stops working fails the build.

### Open the dataset

Run DuckDB from the directory that holds the dataset as `data/` (the directory passed to `writeEvents`), and create a view:

<!-- query: open -->
```sql
CREATE VIEW events AS
SELECT * FROM read_parquet(
	'data/**/*.parquet',
	hive_partitioning = true,
	hive_types = {'date': DATE, 'contract_address': VARCHAR}
);
```

Always pass `hive_types`. DuckDB reads the partition values from the directory names and guesses their type, and the guess wins over the column stored in the file. In a dataset whose contract addresses all fit in 63 bits, such as `0x1234`, a plain `read_parquet('data/**/*.parquet')` reads `contract_address` as `BIGINT` and returns `4660`.

### Look at `decode_status` first

<!-- query: status -->
```sql
SELECT contract_address, decode_status, count(*) AS events
FROM events
GROUP BY ALL
ORDER BY contract_address, decode_status;
```

Only `ok` rows have a `decoded` value. Any query that reads `decoded` covers the `ok` rows only, so count the other statuses before reading a total as complete. On the recorded mainnet data, 20 of the 31 STRK events are `ambiguous_class`: STRK replaced its class in block 8987785, and the events of that block are kept raw rather than guessed.

### Extract decoded fields

`decoded->>'$.field'` returns a field as text. Integers are hex strings, `"0x…"`, so cast them to read them as numbers:

<!-- query: transfers -->
```sql
SELECT
	block_number,
	transaction_index,
	event_index,
	decoded->>'$.from' AS sender,
	decoded->>'$.to' AS recipient,
	(decoded->>'$.value')::UHUGEINT AS amount
FROM events
WHERE contract_address = '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d'
	AND date = DATE '2026-04-20'
	AND decode_status = 'ok'
	AND event_path[-1] = 'Transfer'
ORDER BY block_number, transaction_index, event_index;
```

Field and event names come from the ABI of the class that emitted the event, so they change with the class:

- STRK's `event_name` is `src::strk::erc20_lockable::ERC20Lockable::Transfer` before its upgrade in block 8987785 and `openzeppelin_token::erc20::erc20::ERC20Component::Transfer` after, with `event_path` `['Transfer']` and `['ERC20Event', 'Transfer']`.
- Cairo 0 events have an empty `event_path` and a plain `event_name`, such as `Transfer`.
- An ERC20 `Transfer` names its sender `from`, `from_` (StarkGate ETH) or `sender` (Cairo 0 DAI).

For ERC20 transfers across tokens and classes, use `tokenTransfers` in `@atalaya/tables`, which applies those rules and gives exact amounts and decimals.

### Integers wider than 128 bits

`UHUGEINT` holds integers up to 2^128 - 1, but a `u256` goes up to 2^256 - 1 and a `felt252` up to about 2^251. This query casts every decoded `value`:

<!-- query: values -->
```sql
SELECT
	block_number,
	transaction_index,
	event_index,
	(decoded->>'$.value')::UHUGEINT AS value
FROM events
WHERE decode_status = 'ok' AND decoded->>'$.value' IS NOT NULL
ORDER BY block_number, transaction_index, event_index;
```

On a dataset holding a larger value, the cast fails, and the whole query fails with it:

```
Conversion Error: Could not convert string '0x100000000000000000000000000000000' to UINT128
```

That failure is the safe outcome. Never use `TRY_CAST` here: it turns every value that does not fit into `NULL`, and `sum`, `count` and comparisons skip it without a word. This query shows how many values `TRY_CAST` would drop:

<!-- query: try-cast -->
```sql
SELECT
	count(*) AS events,
	count(TRY_CAST(decoded->>'$.value' AS UHUGEINT)) AS counted
FROM events
WHERE decode_status = 'ok' AND decoded->>'$.value' IS NOT NULL;
```

To read any `u256` or `felt252` exactly, split it into its high and low 128 bits, the same two halves a `u256` has on chain. The value is `high * 2^128 + low`:

<!-- query: limbs -->
```sql
SELECT
	block_number,
	transaction_index,
	event_index,
	('0x' || left(lpad(substr(decoded->>'$.value', 3), 64, '0'), 32))::UHUGEINT AS high,
	('0x' || right(lpad(substr(decoded->>'$.value', 3), 64, '0'), 32))::UHUGEINT AS low
FROM events
WHERE decode_status = 'ok' AND decoded->>'$.value' IS NOT NULL
ORDER BY block_number, transaction_index, event_index;
```

`lpad` cuts a string longer than 64 hex digits, so use this pattern only on `u256` and `felt252` fields, which never have more.

### Sums

`sum` over `UHUGEINT` returns a `DOUBLE`, which rounds. `sum` over `HUGEINT` is exact and fails when the total passes 2^127 - 1, and the cast to `HUGEINT` fails for any value above it:

<!-- query: sums -->
```sql
SELECT
	sum((decoded->>'$.value')::UHUGEINT) AS rounded,
	sum((decoded->>'$.value')::UHUGEINT::HUGEINT) AS exact
FROM events
WHERE contract_address = '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d'
	AND decode_status = 'ok'
	AND event_path[-1] = 'Transfer';
```

Use the `exact` form: it either returns the exact total or fails. Summing the `high` and `low` halves separately is exact too, but the total of a `u256` sum does not fit any DuckDB integer, so turning the two partial sums back into one number has to happen outside SQL. For exact token totals, use `tokenTransfers` in `@atalaya/tables`, whose amounts are `bigint`.

### Signed integers

Negative values of signed integers (`i8` to `i128`) are stored as `"-0x…"`, which DuckDB does not cast. This pattern reads the whole `i128` range exactly, here for a field named `delta`:

<!-- query: signed -->
```sql
SELECT
	block_number,
	transaction_index,
	event_index,
	CASE
		WHEN starts_with(decoded->>'$.delta', '-')
			THEN -1 - (substr(decoded->>'$.delta', 2)::UHUGEINT - 1)::HUGEINT
		ELSE (decoded->>'$.delta')::HUGEINT
	END AS delta
FROM events
WHERE decode_status = 'ok' AND decoded->>'$.delta' IS NOT NULL
ORDER BY block_number, transaction_index, event_index;
```

It subtracts from -1 so that -2^127 does not overflow, and it fails on any value outside the `i128` range rather than returning a wrong one.

### Partition pruning

A filter on `date` and `contract_address` is applied to the directory names, so DuckDB opens only the files of the matching partitions. `EXPLAIN ANALYZE` shows it:

<!-- query: pruning -->
```sql
EXPLAIN ANALYZE
SELECT count(*) AS events
FROM events
WHERE date = DATE '2023-05-21'
	AND contract_address = '0xda114221cb83fa859dbdb4c44beeaa0bb37c7537ad5ae66fe5e0efd20e6eb3';
```

The plan reads `Scanning Files: 1/N`, where N is the number of files in the dataset, and lists the single file it read: neither the ETH file of the same date nor a DAI file of another date is opened.

## Finality and reorgs

Only closed blocks are stored. A block reaches the dataset as `ACCEPTED_ON_L2`, finalized by the Starknet consensus, and becomes `ACCEPTED_ON_L1` once the state on L1 reaches its height. `PRE_CONFIRMED` data is never stored: it is the block the proposer is still building, it has no block hash to chain or rewind it by, and its content can change until the block closes. `parseBlockHeader` and `parseEmittedEvents` reject it.

An `ACCEPTED_ON_L2` block can still be replaced by a reorg; an `ACCEPTED_ON_L1` block cannot. Because L1 acceptance covers every block up to a height, one number records the finality of every stored block: `promoteToL1(directory, block)` writes it to `data/finality.json` as `{"accepted_on_l1": block}`. Every stored block up to it is `ACCEPTED_ON_L1`, every later one is `ACCEPTED_ON_L2`. Promotion rewrites no Parquet file, and it never moves back. Pass the block of the `l1_accepted` tag, and the same height to `finalize` of the class registry: each one refuses to rewind below its own record.

The queries above read every stored block, `ACCEPTED_ON_L2` included. To keep only the rows of `ACCEPTED_ON_L1` blocks, filter on the recorded block:

<!-- query: finality -->
```sql
SELECT block_number, count(*) AS events
FROM events
WHERE block_number <= (SELECT accepted_on_l1 FROM read_json('data/finality.json'))
GROUP BY block_number
ORDER BY block_number;
```

The file exists only after the first `promoteToL1`; before it, no block is known to be final and this query fails with `No files found that match the pattern "data/finality.json"`. Run `promoteToL1` first.

After a reorg, `rewindEvents(directory, ancestor)` removes the rows of every block after the common ancestor from every partition, including partitions the blocks of the new chain do not touch, and then the new blocks are written with `writeEvents`. A file whose range straddles the ancestor is rewritten as `<fromBlock>-<ancestor>.parquet`. If a rewind fails between writing that file and deleting the old one, both are in place and queries count the rows they share twice until `rewindEvents` runs again; `writeEvents` refuses to write into such a partition meanwhile. `rewindEvents` refuses an ancestor below `accepted_on_l1`.

The browser example below reads the Parquet files only, not `finality.json`.

## Querying the dataset in the browser

[`examples/browser.html`](examples/browser.html) runs DuckDB-WASM in the browser, reads the Parquet files over HTTP and prints the result rows, the pruning line of the plan and any error on the page. Serve it together with a dataset:

```sh
bun packages/storage/src/serve.ts <directory> [port]
```

The server listens on `127.0.0.1` only (port 8000 by default) and serves the page, the sorted list of Parquet files as `/files.json`, the `browser` query below as `/query.sql`, and each listed file under `/data/` with range requests. Any other path is a 404.

The page loads code from jsDelivr: `@duckdb/duckdb-wasm` 1.32.0 and `apache-arrow` 17.0.0, both pinned in its import map. The dependencies that jsDelivr bundles into the `apache-arrow` build are resolved by the CDN and are not pinned.

HTTP has no directory listing, so the page sets the variable `files` to the URLs of `/files.json` and runs:

<!-- query: browser -->
```sql
SELECT
	block_number,
	transaction_index,
	event_index,
	decode_status,
	decoded->>'$.value' AS value
FROM read_parquet(
	getvariable('files'),
	hive_partitioning = true,
	hive_types = {'date': DATE, 'contract_address': VARCHAR}
)
WHERE date = DATE '2026-04-20'
	AND contract_address = '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d'
ORDER BY block_number, transaction_index, event_index;
```

DuckDB-WASM 1.32.0 embeds DuckDB 1.4.3, which cannot cast hex strings to `HUGEINT` or `UHUGEINT` and fails with a conversion error, so the browser query keeps `value` as hex text. The casts above need DuckDB 2.0.
