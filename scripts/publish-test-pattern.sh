#!/usr/bin/env bash
# Test publisher (from spike S1): a 720p30 test pattern with the wall-clock time
# burned in, encoded for low latency (x264 zerolatency, 1 s GOP, no B-frames)
# and published to a MoQ relay.
#
# Usage: publish-test-pattern.sh [relay-url] [broadcast]
#        (defaults http://127.0.0.1:4480 and test.hang)
# Needs: ffmpeg, and the `moq` CLI (scripts/install-moq.sh, or set MOQ_BIN).
set -euo pipefail

relay="${1:-http://127.0.0.1:4480}"
broadcast="${2:-test.hang}"
moq="${MOQ_BIN:-$(cd "$(dirname "$0")/.." && pwd)/.tools/bin/moq}"
# moq refuses to start with an unknown MOQ_* variable in its environment.
unset MOQ_BIN

# The overlay prints the wall-clock Unix time at which each frame is drawn,
# just before encoding: the filter sets pts to RTCTIME (microseconds), draws it,
# then restores a regular 30 fps timeline for the encoder.
#
# Two settings keep the stream's timestamps on the wall clock, which the
# catalog clock relies on (services/ingest/README.md):
# - ffmpeg 7.1 reads `-readrate_initial_burst 0` as unset and sends the first
#   0.5 s at once, leaving every later timestamp 0.5 s ahead; 0.001 avoids that.
# - The importer holds each frame until the next program clock reference;
#   `-pcr_period 20` keeps that wait short.
ffmpeg -nostdin -hide_banner -loglevel warning -re -readrate_initial_burst 0.001 \
  -f lavfi -i "testsrc2=size=1280x720:rate=30" \
  -f lavfi -i "sine=frequency=440:sample_rate=48000" \
  -vf "settb=1/1000000,setpts=RTCTIME,drawtext=text='%{pts\:flt}':fontsize=64:fontcolor=white:box=1:boxcolor=black@0.8:x=40:y=40,settb=1/30,setpts=N" -r 30 \
  -c:v libx264 -preset ultrafast -tune zerolatency -g 30 -keyint_min 30 -bf 0 -b:v 3M \
  -c:a aac -b:a 128k \
  -f mpegts -pes_payload_size 0 -muxdelay 0 -pcr_period 20 - \
  | "$moq" --connect "$relay" --broadcast "$broadcast" import ts
