# Contributing to Atalaya

Thanks for taking the time to help.

## Before you start

- Look for an open issue first. If none exists for what you want to do, open one so we can agree on the approach before you write code.
- Issues labeled `good first issue` are scoped for a first contribution.

## Setup

```sh
bun install
bun test
bun run check
```

`bun run check` runs the linter, the formatter check and the type checker. CI runs the same commands.

## Branches and commits

- Branch names follow `type/short-description`, for example `feat/bytearray-decoding` or `fix/u256-overflow`.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org): one line, lowercase, no trailing period. Example: `feat: decode bytearray values`.

## Pull requests

- Keep them small and focused on one change.
- Add tests for any decoding logic. Real mainnet examples (with the block number and transaction hash in the test name or a comment) are the most useful.
- Link the issue the pull request closes.

## Code of conduct

Be respectful and assume good intent. Harassment or personal attacks are not tolerated, and maintainers may remove comments or contributors that cross that line.
