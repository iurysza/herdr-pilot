#!/bin/sh
# Vendor herdr-inbox's size scale and shared parts into mod/pilot/shared/, from a committed inbox ref.
#   scripts/vendor-ui.sh [<inbox ref>]   default ref: HEAD of the inbox checkout
#   scripts/vendor-ui.sh --check         fail when the copies differ from the commit in shared/SOURCE
# HERDR_INBOX=/path/to/herdr-inbox names the inbox checkout; default: the inbox folder beside this repo's main checkout.
set -eu
repo=$(cd "$(dirname "$0")/.." && pwd)
dest=$repo/mod/pilot/shared
files="tokens.js parts.js button.js color.js tip.js"

main=$(dirname "$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)")
inbox=${HERDR_INBOX:-$main/../inbox}
if ! git -C "$inbox" rev-parse --git-dir >/dev/null 2>&1; then
  [ "${1:-}" != --check ] || { echo "skip shared/ drift check (herdr-inbox not found; set HERDR_INBOX)"; exit 0; }
  echo "FAIL herdr-inbox not found (set HERDR_INBOX)" >&2; exit 1
fi

if [ "${1:-}" = --check ]; then
  sha=$(cat "$dest/SOURCE")
  git -C "$inbox" cat-file -e "$sha^{commit}" 2>/dev/null || { echo "FAIL shared/SOURCE $sha is not a commit in $inbox" >&2; exit 1; }
  fail=0
  for f in $files; do
    git -C "$inbox" show "$sha:shared/$f" | cmp -s - "$dest/$f" || { echo "FAIL shared/$f differs from herdr-inbox $sha" >&2; fail=1; }
  done
  [ $fail = 0 ] && echo "ok: shared/ matches herdr-inbox $sha"
  exit $fail
fi

sha=$(git -C "$inbox" rev-parse --verify "${1:-HEAD}^{commit}")
mkdir -p "$dest"
for f in $files; do git -C "$inbox" show "$sha:shared/$f" > "$dest/$f"; done
printf '%s\n' "$sha" > "$dest/SOURCE"
echo "vendored herdr-inbox $sha"
