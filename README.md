# herdr-leader

Native GPUI chord palette, categorized skill picker, and Plannotator launcher for [Herdr App](https://herdr.dev) that works over any coding agent harness.

## Supported harnesses

Detects the focused terminal automatically and adapts skill directories, skill syntax, session commands, and last-response extraction for:

- **Pi** (`/skill:<name> `)
- **Claude Code** (`/<name> `)
- **Codex** (`$<name> `)
- **Antigravity CLI (`agy`)** (`/<name> `)
- **Cursor** (`/<name> `)
- **OpenCode** (`/<name> `)
- **Shell** fallback

## Shortcut & chords (`Cmd+Shift+K`)

Use Vim keys (`h`/`j`/`k`/`l`) or arrows to navigate menus (`h` back/close, `l` enter/run), or press a chord letter directly:

| Key | Action |
| --- | --- |
| `f` | **Skills** — split-pane fuzzy picker with auto-centering category bar (including Writing & voice), live `SKILL.md` preview, `Enter` inserts, `Cmd+Enter` sends, `Shift+Enter` opens in `$EDITOR` (Herdr floating overlay for terminal editors, direct launch for VS Code / Cursor / Zed), `Ctrl+O` opens in Herdr Files |
| `c` | **Chats** — standalone incremental SQLite FTS5 search (`~/.cache/herdr-leader/sessions.sqlite`) across all 6 harnesses (Pi, Antigravity, Codex, OpenCode, Claude Code, Cursor) with highlighted match snippets and one-key `Enter` resume |
| `r` | **Plannotator Review** — opens browser diff review for the focused workspace and sends returned feedback straight back to the agent |
| `a` | **Plannotator Annotate last** — extracts the latest assistant message from any of the 6 harnesses, opens `plannotator annotate-last --stdin`, and sends annotations back to the agent |
| `p` | **Plannotator…** — diff modes (`u` uncommitted, `c` last commit, `b` branch, `m` merge-base), `i` Inbox, `a` Archive |
| `y` | **Copy last response** — copies latest assistant reply to clipboard |
| `w` | **Save last response** — writes latest assistant reply to `ai-artifacts/chat/` and opens it in Files |
| `s` | **Session…** — **Resume session** (`s` — searchable GPUI picker across Antigravity, Pi, Claude Code, Codex, OpenCode, Cursor; `Enter` opens a new tab, `Shift+Enter` splits right, `Tab` toggles folder/all workspaces), New (`n`), Compact (`c`), Exit (`q`) |

## Install

```sh
ln -s ~/dev/personal/tools/herdr-leader/mod/leader ~/.config/herdr-app/mods/leader
```

Add `"cmd-shift-k": "mod.open:leader"` to `~/.config/herdr-app/keys.json` under `"global"` (and `"mod:leader": { "escape": "leader.back", "cmd-w": "overlay.close", "cmd-shift-w": "overlay.close" }` so `Esc` steps back through submenus before closing).

## Standalone CLI

`bin/herdr-sessions` exposes the same incremental FTS5 index from any terminal or agent (`--json` output by default):

```sh
./bin/herdr-sessions sync                 # incrementally index all 6 harnesses
./bin/herdr-sessions search "plannotator" # BM25 full-text search with «highlighted» snippets
./bin/herdr-sessions list --agent agy     # recent sessions
./bin/herdr-sessions stats                # counts per harness & DB size
```

## Checks

```sh
node mod/leader/check-leader.cjs
herdr-app check ~/.config/herdr-app/mods/leader
```
