# @yourtechtribe-labs/koncept-cli

> CLI for [koncepto](https://github.com/yourtechtribe-labs/koncept-mcp) — initialize, verify (with auto-link suggestions), list, link, and impact analysis (`affected`) on `.koncept/` semantic concept graphs.

**Status**: pre-alpha (`v0.2.0-alpha.0`).

## Install

```bash
pnpm add -D @yourtechtribe-labs/koncept-cli@alpha
```

Or run one-off via `npx`:

```bash
npx -y @yourtechtribe-labs/koncept-cli@alpha <command>
```

## Commands

### `koncepto init`

Bootstraps `.koncept/concepts/`, `.koncept/index.json`, and `.koncept/README.md` in the current directory.

```bash
npx koncepto init
```

### `koncepto verify`

Validates every concept YAML against the schema, checks cross-references, and writes the index. Exits non-zero on any issue (parse error, duplicate id, unresolved related concept, missing participant file). On a clean run, also surfaces auto-link suggestions (pairs of concepts that share participants or tags but are not linked via `related_concepts`) — non-blocking; pass `--no-suggestions` to silence.

```bash
npx koncepto verify
npx koncepto verify --no-suggestions
```

### `koncepto list`

Tabular listing of every concept in the registry with id, type, status, and name.

```bash
npx koncepto list
```

### `koncepto link <id> <file> --role=<r> --purpose=<p>`

Adds a participant entry to an existing concept. Idempotent — duplicates are rejected.

```bash
npx koncepto link concept-schema src/lib/foo.ts --role=reader --purpose="parses concepts at startup"
```

Roles: `writer`, `reader`, `tester`, `docs`.

### `koncepto affected [--from <ref>] [--files=a,b,c] [--json]`

Reports which concepts and invariants are touched by a set of changed files. Defaults to `git diff --name-only HEAD`; pass `--from HEAD~3` for a wider range or `--files=path1,path2` to bypass git entirely. Output is grouped by concept, ordered by max severity. Exits `1` when any touched invariant has severity `high` (useful as a pre-commit gate), `0` otherwise, `2` on operational failure.

```bash
npx koncepto affected
npx koncepto affected --from HEAD~5 --json
npx koncepto affected --files=src/auth.ts,src/db.ts
```

#### `--for-task <text|@file>`: only the invariants that apply to the change

A file can take part in a concept whose invariants have nothing to do with the change you are about to make, and an agent that reads an unrelated rule as a constraint may refuse the fix ([#58](https://github.com/yourtechtribe-labs/koncept-mcp/issues/58)). With `--for-task`, the candidates are still found by file; then an LLM judges, one invariant at a time, whether it constrains the described task, quoting the invariant and the task. The CLI checks both quotes are literal substrings (whitespace-normalized): a verdict whose quotes do not check out, an `unsure`, or a `no` is left out, and each is counted apart.

```bash
npx koncepto affected --files=src/shipments.ts --for-task "Archive a refunded order"
npx koncepto affected --for-task @task.md --json   # also lists the dropped ones, counters and token usage
```

What survives is printed as a check to run after the change, not as a rule, because a hook puts this text in front of an agent and, measured in #58, the same invariant listed as a constraint held the fix back:

```
After your change, check that these still hold (they are not a reason to skip the change):
- order-shipments / cancelled-apart: Cancelled orders are listed separately, never merged into the next shipment.
```

When nothing survives, stdout is empty (no heading), so a hook injects nothing; the `N of M invariant(s) apply` count and the other counters go to stderr. `--json` keeps its shape. Verdicts are frozen in an append-only ledger, `.koncept/cache/for-task.jsonl` (ignored by git through its own `.gitignore`), keyed by model + prompt: a re-run with the same task decides nothing again and needs no key. `ANTHROPIC_API_KEY` is only required when a verdict is missing; `--model <id>` picks the judge. Exits `1` when a surviving invariant is `high`, `0` otherwise, `2` on failure. Not combinable with `--require-ack`.

## Companion package

Pair this CLI with [`@yourtechtribe-labs/koncept-mcp-server`](https://www.npmjs.com/package/@yourtechtribe-labs/koncept-mcp-server) to expose your concept graph to AI coding agents (Claude Code, Cursor, etc.) over MCP.

## License

MIT — see [LICENSE](./LICENSE).

## Repository

Source, issues, and full docs at [github.com/yourtechtribe-labs/koncept-mcp](https://github.com/yourtechtribe-labs/koncept-mcp).
