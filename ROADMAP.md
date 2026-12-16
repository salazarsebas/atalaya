# Roadmap

Each milestone maps to a set of GitHub issues. Dates are intentionally left out until the work is scoped.

## Milestone 1: decoder foundations

- [x] Cairo primitive decoding: `felt252`, integers up to `u256`, `bool`, `ContractAddress`, short strings and `ByteArray`
- [x] Parse Sierra ABIs fetched with `starknet_getClass`
- [x] Decode events, including the pre and post Cairo 2.3 key layouts and nested enums and structs
- [x] Decode transaction calldata through `__execute__` multicalls

## Milestone 2: class registry

- [x] Track `class_hash` per contract address across blocks, including `replace_class` upgrades
- [x] Cache classes locally so decoding never refetches the same class twice
- [x] Parse Cairo 0 (deprecated) class ABIs: `felt`, `x_len` plus `x: T*` arrays, structs and `Uint256`, raw `__default__` entry points, and decode their events and calls
- [x] Resolve the implementation class of Cairo 0 proxies (StarkGate, OpenZeppelin, Argent, Braavos) at each block from their storage, and decode their events and calls with it

## Milestone 3: storage and queries

- [x] Write decoded events to partitioned Parquet
- [ ] Query the output with DuckDB, locally and in the browser
- [ ] Handle reorgs and block finality (`PRE_CONFIRMED`, `ACCEPTED_ON_L2`, `ACCEPTED_ON_L1`)

## Milestone 4: first curated tables

- [x] `tokens.transfers` for ERC20 tokens
- [ ] STRK and BTC staking activity
- [ ] DEX trades
