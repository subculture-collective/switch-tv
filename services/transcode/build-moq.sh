#!/usr/bin/env bash
# Builds the `moq` CLI that runs the transcoder into .tools/transcode.
#
# The pinned release binary (scripts/install-moq.sh) cannot do it: moq-cli
# 0.14.20 is built without the opt-in `transcode` feature, and building that tag
# with it does not help on Kvant, where its VA-API encoder fails on the AMD GPU
# ("vaapi emitted no usable parameter sets"). So this builds the moq-dev commit
# spike S3 ran there, for the transcoder only. It speaks moq-lite-06 to the
# pinned relay. Drop this once a pinned release can transcode.
#
# Needs: git, rustup, a C/C++ compiler and libclang (for the VA-API bindings).
# A clean build takes several minutes. Linux only.
set -euo pipefail

rev=650aae78153aace7a8d13f2a297ea02b9cdb9ffa

root="$(cd "$(dirname "$0")/../.." && pwd)"
out="$root/.tools/transcode"

if [[ -x "$out/bin/moq" && -f "$out/rev" && "$(<"$out/rev")" == "$rev" ]]; then
  exit 0
fi

echo "build-moq: building moq at ${rev:0:7} with transcode"
# Run from services/ so rustup picks the toolchain pinned there.
cd "$root/services"
# `vaapi` and `nvidia` are default features; OpenH264 is the software fallback.
CARGO_TARGET_DIR="$out/target" cargo install --locked --force --root "$out" \
  --git https://github.com/moq-dev/moq --rev "$rev" \
  --features transcode,openh264 moq-cli
rm -rf "$out/target"
echo "$rev" >"$out/rev"
