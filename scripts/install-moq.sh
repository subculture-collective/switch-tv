#!/usr/bin/env bash
# Builds the pinned moq-dev revision's `moq` CLI and `moq-relay` into .tools/bin.
# One build serves ingest, the test publisher, the relay and the transcoder, so
# they all run the same revision.
#
# Needs git, Rust through rustup (the checkout's rust-toolchain.toml picks the
# compiler), a C/C++ compiler and libclang. The first build takes 10 minutes or
# more; later runs only check the stamp in .tools/moq-rev.
#
# Why a commit and not a release: releases up to moq-cli 0.14.20 and moq-relay
# 0.17.19 publish ingested frames on another timeline than the catalog clock, and
# 0.14.20 has no `transcode` command. The patch makes the SRT importer place the
# clock by when the sender sent the stream's frames, from the frame that waited
# least among the first 0.5 s, not by when SRT's receive latency released the
# first one (services/ingest/README.md#capture-wall-clock-time). To return to
# releases once one carries both, restore the release download in this script
# from commit 56e54ae with the new versions and sums, and rerun `make e2e`.
set -euo pipefail

rev=650aae78153aace7a8d13f2a297ea02b9cdb9ffa
scripts="$(cd "$(dirname "$0")" && pwd)"
patch="$scripts/moq-srt-send-time.patch"

tools="$scripts/../.tools"
bin="$tools/bin"
stamp="$tools/moq-rev"
want="$rev $(sha256sum <"$patch" | cut -c1-16)"
if [[ -x "$bin/moq" && -x "$bin/moq-relay" && "$(cat "$stamp" 2>/dev/null)" == "$want" ]]; then
  exit 0
fi

src="$tools/src/moq"
if [[ "$(git -C "$src" rev-parse HEAD 2>/dev/null)" != "$rev" ]]; then
  echo "install-moq: fetching moq-dev ${rev:0:7}"
  rm -rf "$src"
  git init --quiet "$src"
  git -C "$src" fetch --quiet --depth 1 https://github.com/moq-dev/moq.git "$rev"
  git -C "$src" -c advice.detachedHead=false checkout --quiet FETCH_HEAD
fi
# Keeps target/, so a changed patch rebuilds only what it touches.
git -C "$src" checkout --quiet -- .
git -C "$src" apply "$patch"

echo "install-moq: building moq and moq-relay (10 minutes or more the first time)"
# `transcode` and the OpenH264 software encoder are for services/transcode; the
# default features add the VA-API and NVIDIA hardware encoders.
(
  cd "$src"
  cargo build --release --locked -p moq-relay -p moq-cli \
    --features moq-cli/transcode,moq-cli/openh264
)
mkdir -p "$bin"
install -m 755 "$src/target/release/moq" "$src/target/release/moq-relay" "$bin/"
echo "$want" >"$stamp"
