# Atalaya

Query Starknet with SQL, already decoded.

Starknet contracts publish their ABI on-chain as part of their Sierra class. That means every event and every call can be decoded automatically, without anyone uploading or verifying an ABI by hand. Atalaya builds on that: it reads the class of each contract at each block, decodes events and calls into typed tables, and lets you query them with plain SQL.

> Atalaya is in early development. Nothing here is production ready yet. Follow the [roadmap](ROADMAP.md) to see where things stand.

## Why

Raw Starknet data is hard to work with directly:

- Every value is a `felt252`. A `u256` arrives as two felts, strings may be short strings or `ByteArray`, and the layout of event keys changed in Cairo 2.3.
- Contracts can swap their class with `replace_class`, so the same address can emit differently shaped events over time.
- Every account is a contract, which makes "who did what" less obvious than it looks.

Atalaya handles those details once, in the open, so analysts and builders can spend their time on questions instead of on parsing.

## What it will include

- **Decoder**: turns raw events and calldata into typed rows using the on-chain ABI of the class active at that block.
- **Class registry**: tracks which class every contract used at every point in its history.
- **Curated tables**: community-maintained models such as token transfers, DEX trades and staking activity.
- **Query layer**: SQL over Parquet, runnable in the browser with DuckDB-WASM or on a server.

## Repository layout

| Path                | What lives there                                                                    |
| ------------------- | ----------------------------------------------------------------------------------- |
| `packages/decoder`  | Cairo type decoding: felts, integers, strings, events, calls                        |
| `packages/registry` | Class registry: the class of every contract at every block, and a local class cache |
| `packages/storage`  | Decoded events written to Parquet, partitioned by date and contract                 |
| `packages/tables`   | Curated tables built from decoded events, starting with `tokens.transfers`          |

More packages will land as the roadmap moves forward.

To query the Parquet output with DuckDB, locally or in the browser with DuckDB-WASM, see [packages/storage/README.md](packages/storage/README.md).

## Development

Atalaya uses [Bun](https://bun.sh).

```sh
bun install
bun test
bun run check
```

## Contributing

Contributions are welcome, from fixing a typo to adding a curated table. Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## License

[Apache-2.0](LICENSE)
