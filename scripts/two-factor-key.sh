#!/usr/bin/env bash
# Prints the local development key that controld seals two-factor (TOTP) secrets
# with (TWO_FACTOR_KEY). It is made on first use and kept in .tools, so enrolled
# authenticator apps keep working across restarts.
set -euo pipefail

file="$(cd "$(dirname "$0")/.." && pwd)/.tools/control/two-factor-key"
if [[ ! -s "$file" ]]; then
  mkdir -p "$(dirname "$file")"
  tmp="$(mktemp "$file.XXXXXX")" # readable by the owner only
  od -An -tx1 -N32 /dev/urandom | tr -d ' \n' >"$tmp"
  # ln fails if another script made the file first, and then its secret is used.
  ln "$tmp" "$file" 2>/dev/null || true
  rm -f "$tmp"
fi
cat "$file"
