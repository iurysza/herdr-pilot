---
description: Start here to understand Herdr Pilot's domain language, chord state machine, standalone FTS5 session index and detached Plannotator bridge.
---

# Herdr Pilot knowledge base

Herdr Pilot provides one keyboard-first GPUI overlay and standalone session-search CLI across 6 coding agent harnesses. Start with the [domain language](./CONTEXT.md) when terms such as *Harness adapter*, *Host key route*, *Incremental sync budget* or *Detached bridge* need exact definitions.

Use the [runtime architecture](./architecture.md) to trace how `mod/pilot/main.js` interacts with `model.js`, `session-index.mjs`, `session-extract.mjs`, `plannotator-bridge.mjs` and `bin/pilot-sessions`.

## Suggested routes

If you are adding a chord, submenu or keyboard shortcut, read [Host key routing](./architecture.md#host-key-routing) before editing `mod/pilot/main.js` or `keys.json`.

If you are changing session search, indexing speed or harness transcript discovery, read [Standalone SQLite FTS5 index](./architecture.md#standalone-sqlite-fts5-index) and inspect `mod/pilot/session-index.mjs` and `bin/pilot-sessions`.

If you are changing how Skills opens `$EDITOR` or how Plannotator sends feedback back to an agent, check [Editor routing and detached Plannotator bridge](./architecture.md#editor-routing-and-detached-plannotator-bridge).
