#!/usr/bin/env bash
# Builds the native pilot-sessions binary (FTS5 via mattn/go-sqlite3, CGO).
set -euo pipefail
cd "$(dirname "$0")/.."
out="${1:-bin/pilot-sessions-native}"
CGO_ENABLED=1 go build -trimpath -tags sqlite_fts5 -ldflags="-s -w" -o "$out" ./cmd/pilot-sessions
echo "$out"
