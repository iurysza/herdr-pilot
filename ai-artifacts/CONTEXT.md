---
description: Defines the canonical domain language for Herdr Pilot's chords, harness adapters, FTS5 session index and editor routing.
---

# Herdr Pilot context

Herdr Pilot unifies actions across 6 different coding agent CLIs while staying decoupled from any single agent runtime. These terms carry one consistent meaning across [architecture.md](./architecture.md), `mod/pilot/` and `bin/pilot-sessions`.

## Model

```mermaid
flowchart LR
  Terminal["Focused terminal"] -->|"detects"| Harness["Harness adapter"]
  Chord["Chord palette"] -->|"adapts via"| Harness
  Chord -->|"queries"| Index["SQLite FTS5 index"]
  Chord -->|"spawns"| Bridge["Detached bridge"]
  Bridge -->|"hc send"| Terminal
```

## Language

**Harness adapter**:
The per-agent configuration in `mod/pilot/model.js` describing skill syntax (`/skill:`, `/`, `$`), skill discovery paths, session slash commands and resume CLI argv for one coding agent (`pi`, `claude`, `codex`, `agy`, `cursor`, `opencode`) or the shell fallback.
_Avoid_: driver, backend, plugin

**Handoff**:
Starting a fresh agent session that continues the focused one, in the same or another harness, from a redacted transcript artifact plus a capped launch prompt. Opens in a split or a new tab.
_Avoid_: fork, clone, resume (resume reopens the same session)

**Agent tag**:
The text that points a prompt at another open Herdr agent: `@<sidebar name> - <address> `, plus inline `hc` commands on harnesses other than Pi and the shell. `pi-extensions` parses the same format, so change both together.
_Avoid_: mention, link

**Chord**:
A single-key shortcut in the Pilot overlay (`k`, `c`, `m`, `t`, `r`, `a`, `p`, `y`, `w`, `s`) that triggers an action or enters a sub-view without conflicting with reserved navigation keys (`h`, `j`, `l`).
_Avoid_: macro, hotkey

**Host key route**:
A binding in `~/.config/herdr-app/keys.json` under `"mod:pilot"` (`escape -> pilot.back`, `tab -> pilot.tab-next`, `shift-tab -> pilot.tab-prev`) that intercepts keys the Herdr host or GPUI focus system would otherwise swallow before `on_key_down` sees them.
_Avoid_: key hack, override

**Incremental sync budget**:
The bounded interactive work window (80 ms, up to 30 changed transcripts) that `session-index.mjs` spends syncing recent files on `list` or `search` before returning results and spawning a detached `sync --all` backfill.
_Avoid_: debounce, throttle

**Detached bridge**:
The out-of-process worker (`mod/pilot/plannotator-bridge.mjs`) spawned with stdio detached so closing the Herdr Pilot overlay never kills an open Plannotator browser session before feedback returns via `hc send`.
_Avoid_: daemon, sidecar

**Editor route**:
The split in `mod/pilot/model.js` (`isTerminalEditor()`) that opens terminal editors (`nvim`, `vim`, `hx`, `nano`, etc.) inside a Herdr floating `terminal.peek` overlay and launches GUI editors (VS Code, Cursor, Zed, Sublime Text) directly as desktop processes.
_Avoid_: launcher
