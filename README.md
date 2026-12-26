<p align="center">
  <img src="./assets/banner.png" alt="Herdr Pilot dark header banner with compass icon" width="100%">
</p>

<h1 align="center">Herdr Pilot</h1>

<p align="center">Native GPUI chord palette, categorized skill picker, cross-harness session search and Plannotator launcher for Herdr App.</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-8b5cf6" alt="MIT licence"></a>
  <a href="https://herdr.dev"><img src="https://img.shields.io/badge/Herdr%20App-GPUI%20mod-a78bfa" alt="Herdr App GPUI mod"></a>
  <img src="https://img.shields.io/badge/Node-22.5%2B%20node%3Asqlite-7c3aed" alt="Node 22.5 or newer">
  <img src="https://img.shields.io/badge/agents-6%20harnesses-6d28d9" alt="Supports 6 coding agents">
</p>

Herdr Pilot is a standalone [Herdr App](https://herdr.dev) overlay (`Cmd+Shift+K`) and session-search CLI (`bin/pilot-sessions`). It detects the focused coding agent terminal and adapts skill directories, skill syntax, session commands, resume commands and last-response extraction across Pi, Antigravity CLI, Claude Code, Codex, Cursor, OpenCode and plain shells.

## Why this exists

Every coding agent uses its own skill syntax (`/skill:`, `/`, `$`), its own session store format and its own resume flags. Pilot puts one fast keyboard-first palette in front of all 6 harnesses, backed by a zero-dependency SQLite FTS5 index so you can search thousands of past chats in milliseconds and resume any of them with one key.

## How it works

```mermaid
flowchart LR
  Key["Cmd+Shift+K"] --> Palette["Pilot GPUI overlay<br/>mod/pilot/main.js"]
  Palette -->|"k"| Skills["Fuzzy skill picker<br/>insert, send, $EDITOR, Files"]
  Palette -->|"c / s s"| Index["SQLite FTS5 index<br/>~/.cache/pilot/sessions.sqlite"]
  Palette -->|"r / a / p"| Bridge["Detached Plannotator bridge<br/>hc send feedback"]
  Palette -->|"y / w"| Extract["session-extract.mjs<br/>copy or save last reply"]
```

- Single-key chords work straight from the home menu, alongside arrow keys, `Ctrl+H/J/K/L`, `Ctrl+N/P` and Vim `h/j/k/l` where no chord claims the key. `Esc` steps back one screen and closes from home.
- **Skills** (`k`) fuzzy-searches project and global skill folders with rendered Markdown previews and an auto-centering category bar (`Tab` / `Shift+Tab`). `Enter` opens the scrollable full-width detail view (`j`/`k` scrolls, `Esc` steps back). From both the list and the detail view, `Shift+Enter` (and `Enter` in detail view) prepends the skill trigger to the start of the focused terminal's input field (keeping any draft text intact and returning the cursor to the end without touching your clipboard), `Cmd+Enter` prepends the skill trigger and submits it together with any existing draft, `Ctrl+E` (or `e` in detail view) opens `$EDITOR` (terminal editors inside a Herdr floating overlay, GUI editors like VS Code, Cursor or Zed directly), and `Ctrl+O` opens in Herdr Files.
- **Chats** (`c`) runs BM25 full-text search across all 6 harnesses from `~/.cache/pilot/sessions.sqlite` (using Node's built-in `node:sqlite`, no external packages or background daemon). `Tab` / `Shift+Tab` cycles scope (folder, harness, all chats), `Enter` resumes in a new tab and `Shift+Enter` splits right.
- **Tag agent** (`t`) lists every open agent as Herdr's sidebar names it, sub-agents and remote machines included, and inserts `@<name> - <address>` at the cursor without touching the draft. Claude Code, Codex, Antigravity, Cursor and OpenCode also get the `hc` commands inline; Pi and shells get the bare tag.
- **Plannotator** (`r`, `a`, `p`) spawns a detached bridge (`plannotator-bridge.mjs`) so closing the Herdr overlay never interrupts a browser review or annotation session. Returned feedback posts back to the focused terminal via `hc send`.

## Supported harnesses

| Harness | Skill syntax | Resume command | Session commands |
| --- | --- | --- | --- |
| Pi | `/skill:<name> ` | `pi --session <file\|id>` | `/new`, `/compact`, `/quit` |
| Claude Code | `/<name> ` | `claude --resume <id>` | `/clear`, `/compact`, `/exit` |
| Codex | `$<name> ` | `codex resume <id>` | `/new`, `/compact`, `/exit` |
| Antigravity CLI (`agy`) | `/<name> ` | `agy --resume <id>` | `/new`, `/compact`, `/exit` |
| Cursor | `/<name> ` | `agent --resume <id>` | `/new`, `/compact`, `/exit` |
| OpenCode | `/<name> ` | `opencode -s <id>` | `/new`, `/compact`, `/exit` |
| Shell (fallback) | `/<name> ` | Searches and resumes all 6 harnesses | None |

## Shortcuts and chords

| Key | Action | Details |
| --- | --- | --- |
| `Cmd+Shift+K` | Open Pilot | Opens the overlay for the focused terminal |
| `k` | Skills | Fuzzy search with `Tab` / `Shift+Tab` categories and Markdown preview. `Enter` opens scrollable detail view, `Shift+Enter` prepends skill into input (keeping draft), `Cmd+Enter` prepends and sends with draft, `Ctrl+E` `$EDITOR`, `Ctrl+O` Herdr Files |
| `c` | Chats | Full-text BM25 search with highlighted snippets, `Tab` / `Shift+Tab` scope cycling, `Enter` resume in new tab, `Shift+Enter` split right |
| `t` | Tag agent | Search every open Herdr agent by name, ID, title, project, branch or parent. `Enter` inserts its tag at the cursor, `Cmd+Enter` inserts and submits |
| `r` | Review | Launches `plannotator review --json` for the focused workspace |
| `a` | Annotate last | Extracts the latest assistant reply and runs `plannotator annotate-last --stdin --json` |
| `p` | Plannotator submenu | Diff modes (`r` default, `u` uncommitted, `c` last commit, `b` branch, `m` merge-base), plus `i` Inbox and `a` Archive |
| `y` | Copy last response | Copies the latest assistant reply to the clipboard |
| `w` | Save last response | Writes the reply to `ai-artifacts/chat/<timestamp>-<agent>.md` and opens it in Herdr Files |
| `s` | Session submenu | `s` Resume session, `n` New session, `c` Compaction submenu and `q` Exit agent |
| `s` `c` | Compaction submenu | `c` Compact now (`Shift+C` adds focus instructions in Pi), `h` Handoff (`Shift+H` uses the other placement), `p` Prepare summary and `s` Status (Pi only), `o` Compaction settings, `d` Handoff settings |
| `Esc` | Back / Close | Steps back one view; closes Pilot from the home menu |

### Compaction and handoff settings

The settings view edits the same files as `/compact-model settings` and `/handoff settings` in Pi: `~/.pi/agent/pi-compaction-model.json` and `~/.pi/agent/pi-handoff.json`. It never writes `settings.json`. Pilot's own handoff uses the placement, git state and working files settings. The other handoff settings apply to `/handoff` in Pi.

**Summary prompt** offers Pi's default, six presets, your own text or a file. A preset is saved by id as `promptPreset`, and Pi looks up the text, so `mod/pilot/compaction-presets.json` must match the presets in `pi-extensions`. To change a preset, select it and then choose **Edit custom prompt…**, which starts from its text.

## Standalone CLI

`bin/pilot-sessions` exposes the incremental SQLite FTS5 index to any shell or agent as JSON. It runs the native Go binary when one is built and falls back to the Node indexer (Node 22.5+) otherwise.

### Native binary (recommended)

```sh
scripts/build-native.sh                                    # -> bin/pilot-sessions-native (git-ignored)
scripts/build-native.sh ~/.local/bin/pilot-sessions-native # or install where Pilot looks first
```

Needs Go and a C toolchain (CGO, `-tags sqlite_fts5`). The launcher and the Pilot overlay look for the binary in this order: `$PILOT_SESSIONS_BIN` (launcher only), `~/.local/bin/pilot-sessions-native`, `~/.cache/pilot/pilot-sessions`, `bin/pilot-sessions-native`. Same DB, same JSON, same daemon protocol as Node. See [`cmd/pilot-sessions/README.md`](cmd/pilot-sessions/README.md).

```sh
./bin/pilot-sessions sync                                  # incrementally index all 6 harnesses
./bin/pilot-sessions search "plannotator"                  # BM25 search with «highlighted» snippets
./bin/pilot-sessions search --query "overlay" --agent pi   # filter by harness (--cwd also supported)
./bin/pilot-sessions list --agent agy --limit 20           # list recent sessions
./bin/pilot-sessions skill-counts                          # skill activation counts per harness
./bin/pilot-sessions stats                                 # counts per harness and database size
```

Each `list` and `search` call runs an 80 ms incremental sync (up to 30 recent changes) and spawns a detached background backfill if older transcripts remain unindexed. Pass `--no-sync` to skip syncing or `--db <path>` to target another database file.

## Install

Requires Herdr App and Node 22.5 or newer (for built-in `node:sqlite`).

Clone this repository and symlink `mod/pilot` into `~/.config/herdr-app/mods/pilot`:

```sh
git clone https://github.com/iurysza/herdr-pilot
mkdir -p ~/.config/herdr-app/mods
ln -s "$(pwd)/herdr-pilot/mod/pilot" ~/.config/herdr-app/mods/pilot
```

Add `"cmd-shift-k": "mod.open:pilot"` under `"global"` (and `"layout:herdr-t3"` if you use Herdr Inbox) in `~/.config/herdr-app/keys.json`, plus the `mod:pilot` bindings required for `Esc` back navigation and `Tab` cycling:

```json
"mod:pilot": {
  "escape": "pilot.back",
  "tab": "pilot.tab-next",
  "shift-tab": "pilot.tab-prev",
  "cmd-w": "overlay.close",
  "cmd-shift-w": "overlay.close"
}
```

## Architecture

Start with the [Herdr Pilot knowledge base](./ai-artifacts/_index.md). It maps the [domain language](./ai-artifacts/CONTEXT.md) and [runtime architecture](./ai-artifacts/architecture.md), covering the host key routing for `Esc`/`Tab`, the 6-harness adapters, the standalone FTS5 index, the detached Plannotator bridge and smart `$EDITOR` dispatch.

## Checks

Run the pure Node unit suite and validate the mod with Herdr App:

```sh
node mod/pilot/check-pilot.cjs
node mod/pilot/check-scale.cjs
scripts/vendor-ui.sh --check
herdr-app check ~/.config/herdr-app/mods/pilot
```

Text sizes, corners and the small repeated pieces come from Herdr Inbox, copied into `mod/pilot/shared/`. Do not edit the copies: change them in Herdr Inbox, commit, then run `scripts/vendor-ui.sh <inbox ref>`. `check-scale.cjs` fails a literal text size or corner off that scale.

## Licence

[MIT](./LICENSE)
