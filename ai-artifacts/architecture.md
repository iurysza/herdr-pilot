---
description: Source-backed runtime architecture of Herdr Pilot: module boundaries, host key routing, 6-harness adapters, SQLite FTS5 index and detached Plannotator bridge.
---

# Herdr Pilot architecture

Herdr Pilot separates pure logic (`mod/pilot/model.js`), Node CLI/storage workers (`session-index.mjs`, `session-extract.mjs`, `plannotator-bridge.mjs`, `bin/pilot-sessions`) and the GPUI overlay view (`mod/pilot/main.js`). See [CONTEXT.md](./CONTEXT.md) for canonical terms.

## Component boundaries

```mermaid
flowchart TB
  subgraph Overlay["Herdr App GPUI overlay"]
    Main["mod/pilot/main.js<br/>View state machine, fuzzy picker, nextCommand()"]
    Model["mod/pilot/model.js<br/>Pure JS: harnesses, skills, editor & FTS helpers"]
  end

  subgraph Workers["Standalone Node ESM helpers (Node 22.5+)"]
    Index["mod/pilot/session-index.mjs<br/>node:sqlite FTS5 incremental indexer & query"]
    Extract["mod/pilot/session-extract.mjs<br/>6-harness last-assistant-reply extractor"]
    Bridge["mod/pilot/plannotator-bridge.mjs<br/>Detached review/annotate runner -> hc send"]
    Cli["bin/pilot-sessions<br/>Standalone JSON CLI wrapper"]
  end

  DB["~/.cache/pilot/sessions.sqlite<br/>SQLite WAL + FTS5"]

  Main --> Model
  Main -->|"exec node"| Index
  Main -->|"exec node"| Extract
  Main -->|"detached spawn"| Bridge
  Cli --> Index
  Index --> DB
```

`mod/pilot/model.js` imports no `herdr` or `gpui-kit` APIs so `mod/pilot/check-pilot.cjs` runs all 16 checks directly in Node.

## Host key routing

Herdr App's overlay host consumes `Esc` (`overlay.close`) and GPUI consumes `Tab`/`Shift+Tab` (focus traversal) before a view's `on_key_down` handler runs. Pilot handles those keys reliably by routing them through `"mod:pilot"` in `~/.config/herdr-app/keys.json`:

- `"escape": "pilot.back"` pops the current sub-view (Skills, Chats, Session submenu, Plannotator submenu) back to Home, or closes the overlay from Home.
- `"tab": "pilot.tab-next"` and `"shift-tab": "pilot.tab-prev"` cycle the auto-centering skill category strip in Skills or the scope pills (`folder`, `harness`, `all`) in Chats.
- `nextCommand()` in `mod/pilot/main.js` applies a 50 ms debounce to avoid double-stepping if both host command and key event fire.

## Harness detection and adapters

On open, Pilot inspects `focused()` terminal metadata and foreground process arguments via `hc`, then maps the terminal through `detectAgent()` to one of 6 harness adapters (`pi`, `claude`, `codex`, `agy`, `cursor`, `opencode`) or the shell fallback:

- Skill discovery scans project skill directories first and global directories second, deduplicating by skill name and parsing YAML frontmatter (`description`, `metadata.category`) in `parseSkillFrontmatter()`.
- Skill insertion formats the harness-specific trigger (`/skill:<name> `, `/<name> ` or `$<name> `) and sends it to the focused terminal without newline (`Enter`) or with newline (`Cmd+Enter`).
- Resume launches the harness-specific CLI argv (`resumeArgv()`) inside a new tab (`Enter`) or right split (`Shift+Enter`).

## Standalone SQLite FTS5 index

`mod/pilot/session-index.mjs` maintains an incremental full-text index at `~/.cache/pilot/sessions.sqlite` (respecting `$XDG_CACHE_HOME`) using Node 22.5+'s built-in `node:sqlite` (`DatabaseSync`) with zero npm dependencies:

1. **Incremental sync**: tracks `(path, mtime_ms, size)` per transcript file and skips unchanged files on subsequent runs.
2. **Bounded interactive latency**: interactive `list` and `search` measure the 80 ms budget from parse start (after directory discovery) and restrict interactive Pi discovery to the 16 most recent project directories (`recentOnly: true`), returning immediately and spawning a detached `sync --all` backfill when unindexed files remain.
3. **WAL safety**: reading live external SQLite stores (such as Antigravity `conversation_summaries.db`, Codex `state_5.sqlite` or OpenCode `opencode.db`) uses `PRAGMA busy_timeout = 2000; PRAGMA query_only = ON;` instead of `mode=ro` to avoid SQLite error 14 during live WAL checkpoints.
4. **Symlink-safe CLI guards**: `session-index.mjs` and `session-extract.mjs` compare `realpathSync(process.argv[1])` against `realpathSync(fileURLToPath(import.meta.url))` so invoking them through `~/.config/herdr-app/mods/pilot` works identically to direct repo paths.
5. **BM25 snippets**: `buildFtsQuery()` escapes special characters into prefix tokens, queries the FTS5 virtual table and isolates matched text with `«...»` highlight markers.

## Editor routing and detached Plannotator bridge

- **Smart `$EDITOR` dispatch**: `parseEditorCommand()` splits flags and quoted paths from `$EDITOR` / `$VISUAL` (probing `zsh -lc` if unset in the GUI environment). `isTerminalEditor()` opens terminal editors inside Herdr's floating `terminal.peek` overlay and launches GUI editors (VS Code, Cursor, Zed, Sublime Text) directly so `terminal.peek` never hangs on an immediately exiting launcher. If both variables are empty on macOS, Pilot falls back to installed GUI editors, then `nvim`, then `open`.
- **Detached Plannotator bridge**: `plannotator-bridge.mjs` runs `plannotator review --json` or `plannotator annotate-last --stdin --json` detached from the overlay lifecycle. `parsePlannotatorOutput()` distinguishes dismissed, bare approved, annotated and approval-with-notes responses before delivering feedback to the original terminal via `hc send`.

## Failure paths and limits

- Requires Node 22.5+ with `node:sqlite`; older Node binaries fail cleanly when invoking `session-index.mjs` without crashing the Skills or Plannotator paths.
- If `mod:pilot` bindings are missing from `~/.config/herdr-app/keys.json`, `Esc` closes the entire overlay instead of stepping back and `Tab` will not cycle categories or scopes.
- `Ctrl+O` opens a skill file in Herdr Files (`t3-files.open`) when Herdr Inbox is active and is a no-op if `t3-files` is not installed.

## Verification loop

```sh
node mod/pilot/check-pilot.cjs
herdr-app check ~/.config/herdr-app/mods/pilot
./bin/pilot-sessions stats
```
