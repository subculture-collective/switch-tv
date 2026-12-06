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
# 0.14.20 has no `transcode` command. Four patches go on top:
#
# - moq-srt-send-time.patch makes the SRT importer place the clock by when the
#   sender sent the stream's frames, from the frame that waited least among the
#   first 0.5 s, not by when SRT's receive latency released the first one
#   (services/ingest/README.md#capture-wall-clock-time).
# - moq-webrtc-keyframe.patch makes the WHIP importer ask the publisher for a
#   keyframe when a video line has gone 1 s without one. A browser keys only when
#   asked, so without it the Stage mix (services/mixer/README.md) would be
#   one MoQ group that every late viewer downloads from the start (spike S7).
# - moq-transcode-old.patch makes the transcoder refuse every group below one the
#   source has aged out, not that one alone. A rung's group keys are timestamps
#   in microseconds, so a live join that reached past the source's oldest group
#   (the recorder's export, #137) cost one fetch and one `fetch failed err=old`
#   warning per microsecond, about 1,500 a second. It logs the refusal at
#   debug level (services/transcode/README.md#aged-out-groups).
# - moq-whip-idle.patch ends a WHIP session once its publisher has sent nothing for
#   5 s. A streamer whose tab closed or whose network dropped sends no DELETE, and
#   str0m's ICE takes about 16 s to notice at best, so without it the directory
#   listed them for about 25 s (#103).
#
# To return to releases once one carries all of this, restore the release
# download in this script from commit 56e54ae with the new versions and sums, and
# rerun `make e2e`.
set -euo pipefail

rev=650aae78153aace7a8d13f2a297ea02b9cdb9ffa
scripts="$(cd "$(dirname "$0")" && pwd)"
patches=("$scripts/moq-srt-send-time.patch" "$scripts/moq-webrtc-keyframe.patch" "$scripts/moq-transcode-old.patch" "$scripts/moq-whip-idle.patch")

tools="$scripts/../.tools"
bin="$tools/bin"
stamp="$tools/moq-rev"
want="$rev $(cat "${patches[@]}" | sha256sum | cut -c1-16)"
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
for patch in "${patches[@]}"; do
  git -C "$src" apply "$patch"
done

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
