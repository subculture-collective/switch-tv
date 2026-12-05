#!/usr/bin/env bash
# Prints the local development API secret for LiveKit, which deploy/stage/dev.sh
# gives the server and controld signs join tokens with. It is made on first use
# and kept in .tools.
set -euo pipefail

file="$(cd "$(dirname "$0")/.." && pwd)/.tools/stage/api-secret"
if [[ ! -s "$file" ]]; then
  mkdir -p "$(dirname "$file")"
  tmp="$(mktemp "$file.XXXXXX")" # readable by the owner only
  od -An -tx1 -N32 /dev/urandom | tr -d ' \n' >"$tmp"
  # ln fails if another script made the file first, and then its secret is used.
  ln "$tmp" "$file" 2>/dev/null || true
  rm -f "$tmp"
fi
cat "$file"
