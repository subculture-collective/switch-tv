#!/usr/bin/env bash
# Spike S1 publisher: a 720p30 test pattern with the wall-clock time burned in,
# encoded for low latency (x264 zerolatency, 1 s GOP, no B-frames) and published
# to a MoQ relay as broadcast "s1.hang".
#
# Usage: publish.sh [relay-url]   (default http://localhost:4443)
# Needs: ffmpeg, and the `moq` CLI from moq-dev/moq (set MOQ_BIN to override).
set -euo pipefail

relay="${1:-http://localhost:4443}"
moq="${MOQ_BIN:-/home/shared/Work/Switch/moq/target/release/moq}"

# The overlay prints the wall-clock Unix time at which each frame is drawn,
# just before encoding: the filter sets pts to RTCTIME (microseconds), draws it,
# then restores a regular 30 fps timeline for the encoder. Deriving the time
# from pts plus a start offset does not work: -re bursts the first 0.5 s
# faster than real time, so the overlay would run ahead of the clock.
ffmpeg -hide_banner -loglevel warning -re -readrate_initial_burst 0 \
  -f lavfi -i "testsrc2=size=1280x720:rate=30" \
  -f lavfi -i "sine=frequency=440:sample_rate=48000" \
  -vf "settb=1/1000000,setpts=RTCTIME,drawtext=text='%{pts\:flt}':fontsize=64:fontcolor=white:box=1:boxcolor=black@0.8:x=40:y=40,settb=1/30,setpts=N" -r 30 \
  -c:v libx264 -preset ultrafast -tune zerolatency -g 30 -keyint_min 30 -bf 0 -b:v 3M \
  -c:a aac -b:a 128k \
  -f mpegts -pes_payload_size 0 -muxdelay 0 - \
  | "$moq" --connect "$relay" --broadcast s1.hang import ts
