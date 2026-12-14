#!/usr/bin/env bash
# Golden parity: run each case through Node session-index.mjs and the Go
# binary on the same fixture DB, diff JSON with volatile fields removed.
# Usage: scripts/golden/compare.sh <go-binary> [fixtureDir]
set -uo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
bin="$1"; fx="${2:-$(mktemp -d)}"
[ -f "$fx/sessions.sqlite" ] || "$(mise which node 2>/dev/null || command -v node)" "$root/scripts/golden/build-fixture.mjs" "$fx" >/dev/null
node_bin="$(command -v node)"; node_bin="$(mise which node 2>/dev/null || echo "$node_bin")"
db="$fx/sessions.sqlite"; export HOME="$fx/home" XDG_CACHE_HOME="$fx/cache"
norm='del(.. | .ms?) | (.. | objects | select(has("score"))) |= (.score |= (. * 1000 | round))'
pass=0; fail=0
while IFS= read -r line; do
  [ -z "$line" ] && continue; [[ "$line" == \#* ]] && continue
  eval "set -- $line"
  n_out=$("$node_bin" "$root/mod/pilot/session-index.mjs" "$@" --db "$db" --no-sync --no-daemon --direct 2>/dev/null); n_rc=$?
  g_out=$("$bin" "$@" --db "$db" --no-sync --no-daemon --direct 2>/dev/null); g_rc=$?
  if [ "$1" = "stats" ]; then n_j=$(echo "$n_out" | jq -S "$norm"); g_j=$(echo "$g_out" | jq -S "$norm")
  else n_j=$(echo "$n_out" | jq -S -c "$norm" 2>/dev/null || echo "$n_out"); g_j=$(echo "$g_out" | jq -S -c "$norm" 2>/dev/null || echo "$g_out"); fi
  if [ "$n_j" == "$g_j" ] && [ $n_rc == $g_rc ]; then pass=$((pass+1))
  else fail=$((fail+1)); echo "FAIL ($n_rc vs $g_rc): $line"; diff <(echo "$n_j" | jq . 2>/dev/null || echo "$n_j") <(echo "$g_j" | jq . 2>/dev/null || echo "$g_j") | head -30; fi
done < "$root/scripts/golden/cases.txt"
echo "golden parity: $pass passed, $fail failed"
[ $fail -eq 0 ]
