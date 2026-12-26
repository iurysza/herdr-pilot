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
    Handoff["mod/pilot/handoff.mjs<br/>Transcript -> redacted artifact + launch argv"]
    Cli["bin/pilot-sessions<br/>Standalone JSON CLI wrapper"]
  end

  DB["~/.cache/pilot/sessions.sqlite<br/>SQLite WAL + FTS5"]

  Main --> Model
  Main -->|"exec node"| Index
  Main -->|"exec node"| Extract
  Main -->|"detached spawn"| Bridge
  Main -->|"exec node"| Handoff
  Handoff --> Extract
  Cli --> Index
  Index --> DB
```

`mod/pilot/model.js` imports no `herdr` or `gpui-kit` APIs so `mod/pilot/check-pilot.cjs` runs its checks directly in Node.

## Host key routing

Two layers intercept `Tab`, `Shift+Tab` and `Esc` before a view's `on_key_down` handler runs: `gpui-base`'s `Input` binds `tab`, `shift-tab` and `escape` inside context `"Input"`, and Herdr's overlay host wraps the mod with `"mod:pilot"`. Pilot handles both cleanly:

- `init()` calls `cx.bind_keys()` with `PilotSearch > Input` (higher specificity than `"Input"`) and `PilotSearch`, dispatching `pilot_tab_next`, `pilot_tab_prev` and `pilot_back` to `.on_action(...)` handlers on the Skills and Chats containers.
- `"mod:pilot"` in `~/.config/herdr-app/keys.json` routes `"escape": "pilot.back"`, `"tab": "pilot.tab-next"` and `"shift-tab": "pilot.tab-prev"` for overlay-level fallback when focus is outside an input.
- `goBack()` and `stepTab()` apply a 50 ms debounce so matching both layers never double-steps.

## Harness detection and adapters

On open, Pilot inspects `focused()` terminal metadata and foreground process arguments via `hc`, then maps the terminal through `detectAgent()` to one of 6 harness adapters (`pi`, `claude`, `codex`, `agy`, `cursor`, `opencode`) or the shell fallback:

- Skill discovery scans project skill directories first and global directories second, deduplicating by skill name and parsing YAML frontmatter (`description`, `metadata.category`) in `parseSkillFrontmatter()`.
- Skill insertion formats the harness-specific trigger (`/skill:<name> `, `/<name> ` or `$<name> `) and delivers it through the auto-compiled C helper (`terminal-send.c` over size-matched `hc attach`) with `--prepend` (`Ctrl+A` before paste): `Enter` opens the detail view from the list, `Shift+Enter` (and `Enter` in detail view) inserts without submitting (`--no-submit --prepend --cursor-end`, preserving any draft and returning the cursor to the end without touching the clipboard), `Cmd+Enter` prepends and submits (`--submit --prepend`, sending `<skill> <existing draft>` as one prompt), and `Ctrl+E` opens `$EDITOR`.
- Resume launches the harness-specific CLI argv (`resumeArgv()`) inside a new tab (`Enter`) or right split (`Shift+Enter`).

## Skills and usage stats

Pilot does not call a harness skill API. It reads skill files and local transcripts directly from disk:

- **Skill discovery (`session-extract.mjs`)**: scans the active harness's project skill directories first, then its global directories, deduplicating by skill name so project skills override global ones. Each `SKILL.md` is parsed locally by `parseSkillFrontmatter()` (`name`, `description`, `metadata.category`, `disable-model-invocation`).
  - **Pi**: `<cwd>/.pi/skills`, `<cwd>/.agents/skills`, `~/.pi/agent/skills`, `~/.agents/skills`
  - **Antigravity**: `<cwd>/.agents/skills`, `~/.gemini/config/skills`, `~/.agents/skills`
  - **Claude Code**: `<cwd>/.claude/skills`, `<cwd>/.agents/skills`, `~/.claude/skills`, `~/.agents/skills`
  - **Codex**: `<cwd>/.agents/skills`, `~/.codex/skills`, `~/.agents/skills`
  - **Cursor**: `<cwd>/.cursor/skills`, `<cwd>/.agents/skills`, `~/.cursor/skills`, `~/.agents/skills`
  - **OpenCode**: `<cwd>/.opencode/skills`, `<cwd>/.agents/skills`, `~/.config/opencode/skills`, `~/.agents/skills`
- **User only vs Agent + user**: skills with `disable-model-invocation: true` in YAML frontmatter show as `User only`; all others show as `Agent + user`.
- **Activation counts (`skill_uses`, schema v3)**: stored alongside the FTS5 session index in `~/.cache/pilot/sessions.sqlite` with primary key `(session_key, skill_name)`. Counts reflect **unique sessions** where a skill was activated, not raw turn count.
  - **User invocations**: explicit prompt triggers (`/skill:<name>`, `<skill name="...">`, `<command-name>/name</command-name>`, `$skill`, or leading `/<name>` slash commands).
  - **Agent invocations**: tool calls loading a skill (`skill` tool, file-read tools targeting `<skill>/SKILL.md`, or shell reads of `SKILL.md`) in sessions without a matching user trigger.
  - **Last used**: latest session `updated_at` timestamp for that skill (per harness and overall).
  - **Limits**: transcripts over 512 KB are read via head (32 KB) + tail (480 KB), so mid-session activations in very large logs may be missed, and hidden system-prompt injections that leave no transcript trace are not counted.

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

## Session handoff

`Session → Handoff` (`s o` opens in a split, `s ⇧O` in a new tab) starts a fresh session that continues the focused one, in the same or a different harness. The view has an optional goal input and six target chips (Tab cycles, default is the current harness). Enter uses the chosen placement; ⇧Enter uses the other one.

`handoff.mjs prepare --terminal <t> --target <h> --goal <g> --cwd <dir>` does the work outside the overlay:

1. Resolves the transcript with `resolveTerminalSession()` from `session-extract.mjs` (local only; remote terminals are refused).
2. Tail-reads up to 8 MB (OpenCode through `sqlite3 -readonly`) and calls `normalizeTurns()` in `model.js`, which keeps user and assistant text, drops tool output and harness boilerplate, and records files the tools touched.
3. Redacts secrets with `redact()` (Pi's key/value regex plus common token shapes) and reads `git status --porcelain`.
4. Writes the full artifact to `~/.cache/pilot/handoffs/<time>-<from>-to-<to>.md` (mode 600).
5. Builds a prompt of at most 12 KB (`HANDOFF_PROMPT_CAP`): goal, git state, working files, the artifact path and the newest turns that fit.
6. Returns `handoffArgv()`, which pre-sets folder trust: `pi --approve`, Codex `-c projects."<dir>".trust_level="trusted"`, `agy --settings {"trustedWorkspaces":[dir]} -i`, Cursor `agent --trust`, OpenCode `--prompt`. For Claude it writes `hasTrustDialogAccepted` into `~/.claude.json` (temp file and rename) before launch.

`main.js` then runs `terminal.open` (split right) or `tab.new` with that argv, as Resume does.

## Failure paths and limits

- Requires Node 22.5+ with `node:sqlite`; older Node binaries fail cleanly when invoking `session-index.mjs` without crashing the Skills or Plannotator paths.
- If `mod:pilot` bindings are missing from `~/.config/herdr-app/keys.json`, `Esc` closes the entire overlay instead of stepping back and `Tab` will not cycle categories or scopes.
- Handoff is disabled for shells and remote terminals. A transcript with no user and assistant text fails with an inline error in the Handoff view.
- `Ctrl+O` opens a skill file in Herdr Files (`t3-files.open`) when Herdr Inbox is active and is a no-op if `t3-files` is not installed.

## Verification loop

```sh
node mod/pilot/check-pilot.cjs
node mod/pilot/check-scale.cjs
scripts/vendor-ui.sh --check
herdr-app check ~/.config/herdr-app/mods/pilot
./bin/pilot-sessions stats
```
