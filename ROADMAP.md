# Roadmap

Each milestone maps to a set of GitHub issues. Dates are intentionally left out until the work is scoped.

## Milestone 1: decoder foundations

- [ ] Cairo primitive decoding: `felt252`, integers up to `u256`, `bool`, `ContractAddress`, short strings and `ByteArray`
- [ ] Parse Sierra ABIs fetched with `starknet_getClass`
- [ ] Decode events, including the pre and post Cairo 2.3 key layouts and nested enums and structs
- [ ] Decode transaction calldata through `__execute__` multicalls

## Milestone 2: class registry

- [ ] Track `class_hash` per contract address across blocks, including `replace_class` upgrades
- [ ] Cache classes locally so decoding never refetches the same class twice

## Milestone 3: storage and queries

- [ ] Write decoded events to partitioned Parquet
- [ ] Query the output with DuckDB, locally and in the browser
- [ ] Handle reorgs and block finality (`PRE_CONFIRMED`, `ACCEPTED_ON_L2`, `ACCEPTED_ON_L1`)

## Milestone 4: first curated tables

- [ ] `tokens.transfers` for ERC20 tokens
- [ ] STRK and BTC staking activity
- [ ] DEX trades
