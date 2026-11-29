# herdr-pilot (Pilot)

Native GPUI chord palette, categorized skill picker, standalone cross-harness session search, and Plannotator launcher for [Herdr App](https://herdr.dev) that works over any coding agent harness.

## Supported harnesses

Detects the focused terminal automatically and adapts skill directories, skill syntax, session commands, resume commands, and last-response extraction for:

- **Pi** (`/skill:<name> `)
- **Claude Code** (`/<name> `)
- **Codex** (`$<name> `)
- **Antigravity CLI (`agy`)** (`/<name> `)
- **Cursor** (`/<name> `)
- **OpenCode** (`/<name> `)
- **Shell** fallback

## Shortcut & chords (`Cmd+Shift+K`)

Press a chord letter directly (or navigate with `Ctrl+H/J/K/L`, arrow keys, and Vim `h/j/k/l` where no chord claims the key):

| Key | Action |
| --- | --- |
| `k` | **Skills** — split-pane fuzzy picker with auto-centering category bar (`Tab` / `Shift+Tab`), live `SKILL.md` preview, `Enter` inserts, `Cmd+Enter` sends, `Shift+Enter` opens in `$EDITOR` (Herdr floating overlay for terminal editors, direct launch for VS Code / Cursor / Zed), `Ctrl+O` opens in Herdr Files |
| `c` | **Chats** — standalone incremental SQLite FTS5 search (`~/.cache/pilot/sessions.sqlite`) across all 6 harnesses with highlighted match snippets and one-key `Enter` resume |
| `r` | **Plannotator Review** — opens browser diff review for the focused workspace and sends returned feedback straight back to the agent |
| `a` | **Plannotator Annotate last** — extracts the latest assistant message from any of the 6 harnesses, opens `plannotator annotate-last --stdin`, and sends annotations back to the agent |
| `p` | **Plannotator…** — diff modes (`u` uncommitted, `c` last commit, `b` branch, `m` merge-base), `i` Inbox, `a` Archive |
| `y` | **Copy last response** — copies latest assistant reply to clipboard |
| `w` | **Save last response** — writes latest assistant reply to `ai-artifacts/chat/` and opens it in Files |
| `s` | **Session…** — **Resume session** (`s` — searchable GPUI picker across all 6 harnesses; `Enter` opens a new tab, `Shift+Enter` splits right, `Tab` cycles scope), New (`n`), Compact (`c`), Exit (`q`) |

## Install

```sh
ln -s ~/dev/personal/tools/herdr-pilot/mod/pilot ~/.config/herdr-app/mods/pilot
```

Add `"cmd-shift-k": "mod.open:pilot"` to `~/.config/herdr-app/keys.json` under `"global"` (and `"layout:herdr-t3"` if used), plus:

```json
"mod:pilot": {
  "escape": "pilot.back",
  "tab": "pilot.tab-next",
  "shift-tab": "pilot.tab-prev",
  "cmd-w": "overlay.close",
  "cmd-shift-w": "overlay.close"
}
```

## Standalone CLI

`bin/pilot-sessions` exposes the incremental FTS5 index from any terminal or agent (JSON output):

```sh
./bin/pilot-sessions sync                 # incrementally index all 6 harnesses
./bin/pilot-sessions search "plannotator" # BM25 full-text search with «highlighted» snippets
./bin/pilot-sessions list --agent agy     # recent sessions
./bin/pilot-sessions stats                # counts per harness & DB size
```

## Checks

```sh
node mod/pilot/check-pilot.cjs
herdr-app check ~/.config/herdr-app/mods/pilot
```
