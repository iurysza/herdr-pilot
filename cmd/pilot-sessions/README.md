# pilot-sessions (Go)

Native query engine for the Pilot session index. It reads the v4 SQLite DB that
`mod/pilot/session-index.mjs` writes and prints the same JSON. Slice 1 covers
queries and tags only; `sync`, the warm daemon and ledger ingestion stay in Node
until Slice 2.

Build: `scripts/build-native.sh [out]` (CGO, `-tags sqlite_fts5`, `mattn/go-sqlite3`).

Commands: `search`, `read` (`context`), `list`, `facets`, `skill-counts`, `stats`, `tag`.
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
`sessionKey`. Terminal-keyed rows are only logged here. Slice 2 resolves them
during `sync` (`proj close` runs `pilot-sessions sync --terminal <t>`). Live
label names for Slice 2 harvest: `pi.session.id` and `claude.session`.
