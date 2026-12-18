# pilot-sessions (Go)

Native query and indexing engine for the Pilot session index. It reads and
writes the v4 SQLite DB shared with `mod/pilot/session-index.mjs` and prints
the same JSON. Slice 1 covers queries and tags; Slice 2 adds streaming
6-harness extractors, parallel `sync`, tag ledger ingestion and live `hc` label
harvest. Slice 3 adds the warm loopback TCP daemon (`serve`). Slice 4 makes it
the default: `bin/pilot-sessions` and the Pilot overlay prefer the native binary
and fall back to `mod/pilot/session-index.mjs` when none is installed.

Build: `scripts/build-native.sh [out]` (CGO, `-tags sqlite_fts5`, `mattn/go-sqlite3`,
`-trimpath -ldflags="-s -w"`). Default output `bin/pilot-sessions-native` is git-ignored.

Benchmark (warm daemon, Go vs Node, on a DB copy):
`node scripts/bench-sessions.mjs --engine go|node --db /tmp/copy.sqlite [--watch]`.
In-process query bench: `PILOT_BENCH_DB=/tmp/copy.sqlite go test -tags sqlite_fts5 -run x -bench SearchRealDB ./internal/query/`.

Commands: `search`, `read` (`context`), `list`, `facets`, `skill-counts`, `stats`, `tag`, `sync`, `inspect-session`.
Exit codes: `0` ok, `1` runtime error or session not found, `2` usage or invalid request.

## Parity with Node

`scripts/golden/compare.sh <bin>` builds a fixture with the real Node indexer
and diffs every case in `scripts/golden/cases.txt` (`ms` dropped, `score`
rounded). `go test ./cmd/...` runs it. Highlight offsets are UTF-16 code units,
like JS.

Known divergence: a non-numeric `read` window flag (`--limit abc`) returns
`INVALID_REQUEST` with exit 2. Node fails with `datatype mismatch` and exit 1.

## Tags

Table (additive to schema v4, no version bump):

```sql
session_tags(session_key TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
             k TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY(session_key, k, v))
idx_session_tags_kv ON session_tags(k, v, session_key)
```

Filters: repeatable `--tag k=v` and inline `tag:k=v` (or `tag:"k=v"`). All
tag filters must match (AND). They apply to `search`, `list` and `facets`.

Result shape: `tags` is always `Record<string, string[]>`. Values are sorted
and distinct. The key is left out when a session has no tags, so untagged
output is identical to Node. It appears on search sessions, grouped message
hits, list sessions and `read.session`. `facets.tags` is
`[{k, v, count}]`, top 50, and it respects the active filters. `stats.taggedSessions`
appears when any tags exist. `parsedQuery.filters.tags` (`[{k, v}]`) appears only when the
query has `tag:` operators.

### Ledger

Path: `$XDG_STATE_HOME/session-tags/tags.jsonl` (default
`~/.local/state/session-tags/tags.jsonl`), overridable with `--tags-file`.
Append-only, one JSON object per line. Each row adds tags and never removes them.

```json
{"ts":"2026-12-14T12:00:00.123Z","agent":"pi","id":"<uuid>","cwd":"/abs","tags":{"project":"agent-infra"}}
{"ts":"2026-12-14T12:00:00.123Z","terminal":"ws/t5","created_ms":1797255081460,"cwd":"/abs","tags":{"role":["lead","worker"]}}
```

- Identity: either `agent`+`id` or `terminal`+`created_ms`, never both.
- `ts`: read as RFC3339 or epoch ms, written as RFC3339 UTC with milliseconds.
- Tag values: a string or an array of strings. A single value is written as a string.
- Session lookup is by `(agent, id)`. Do not build the key yourself: Pi keys are `pi:<file path>`.

```sh
pilot-sessions tag --agent pi --id <uuid> [--cwd /abs] --tag k=v [--tag k=v ...]
pilot-sessions tag --terminal ws/t5 --created-ms <ms> [--cwd /abs] --tag k=v
```

`tag` appends the row first. When the session is already indexed it also writes
the pairs into `session_tags` and returns `applied: true` with the
`sessionKey`. Terminal-keyed rows are resolved during `sync` via live `hc`
labels or unambiguous `(cwd, created_at)` fallback.

### Sync & `hc` label harvest

```sh
pilot-sessions sync [--agent all|pi|claude|codex|cursor|agy|opencode]
  [--path <file>] [--terminal <t>] [--recent-only] [--budget-ms <ms>]
  [--max-to-index <n>] [--rebuild] [--db <path>] [--tags-file <path>] [--no-hc]
```

- Parallel discovery + bounded worker-pool extraction + single-writer 25-session chunked transactions (`PRAGMA shrink_memory` after full backfill).
- Ingests `tags.jsonl` (session-keyed via `(agent, id)` and terminal-keyed via live `hc` or unambiguous `(cwd, created_at)` window) and harvests non-internal `hc` labels (skipping `herdr.*`, `where`, and `*.session*` pointer keys).
- `sync --terminal <t>` performs a fast targeted sync for one terminal (`hc get <t> --json`, indexes its transcript if dirty/missing, harvests its labels and matching ledger rows) designed for `proj close` right before `hc rm`.

### Inspect Session (Project Control Room adapter)

```sh
pilot-sessions-native inspect-session --id <sessionId> --project <slug> --harness <name> --json \
  [--limit <n>] [--max-bytes <n>] [--max-turn-bytes <n>] [--db <path>]
```

- Read-only bounded dialogue extraction and validated resume metadata (`{ok, messages:[{role,text}], truncated, canResume, resumeArgv?, cwd?}`).
- Fails closed on missing/unsupported harness, unknown or ambiguous `(harness, id)`, missing `session_tags` `project=<slug>`, cross-project mismatch, or multiple conflicting `project` tags. Never trusts `sessions.project` or `cwd` alone.
- Excludes non-dialogue roles, strips reasoning/tool markup blocks, redacts secrets/tokens/keys, and bounds returned UTF-8 bytes.
- Never executes anything; `resumeArgv` is built only from the hardcoded harness allowlist with validated session IDs and existing regular file paths.
