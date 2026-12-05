#!/usr/bin/env bash
# Test publisher for spike S1 part 3: scripts/publish-test-pattern.sh plus a
# machine-readable copy of the wall clock, drawn as a row of 32 blocks (40x40 px
# each) along the bottom of the frame. Bits 0-23 are the Unix time in
# milliseconds mod 2^24 (about 4.7 h), least significant bit on the left. Bits
# 24-31 are the XOR of the three value bytes and 0xA5, so a black, white or
# half-painted canvas never decodes. The human-readable text stays, for checking
# the decoder by eye.
#
# Usage: publish-barcode.sh <relay-url> <broadcast>   (MOQ_BIN as for the original)
set -euo pipefail

relay="$1"
broadcast="$2"
moq="${MOQ_BIN:?set MOQ_BIN}"
# The pinned moq refuses to start with an unknown MOQ_* variable set.
unset MOQ_BIN

# geq runs on a 32x2 image, one pixel per bit, which is then scaled up. T is the
# frame's pts in seconds, which setpts=RTCTIME makes the wall clock.
v='mod(floor(T*1000),16777216)'
bit() { echo "mod(floor($v/pow(2,$1)),2)"; }
check="mod($(bit '(X-24)')+$(bit '(X-16)')+$(bit '(X-8)')+mod(floor(165/pow(2,X-24)),2),2)"
lum="255*if(lt(X,24),$(bit X),$check)"

graph="[0:v]settb=1/1000000,setpts=RTCTIME,split[a][b]"
graph+=";[b]crop=32:2:0:0,format=gray,geq=lum='$lum',scale=1280:40:flags=neighbor[code]"
graph+=";[a]drawtext=text='%{pts\:flt}':fontsize=64:fontcolor=white:box=1:boxcolor=black@0.8:x=40:y=40[text]"
graph+=";[text][code]overlay=0:680,settb=1/30,setpts=N[out]"

ffmpeg -nostdin -hide_banner -loglevel warning -re -readrate_initial_burst 0 \
  -f lavfi -i "testsrc2=size=1280x720:rate=30" \
  -f lavfi -i "sine=frequency=440:sample_rate=48000" \
  -filter_complex "$graph" -map "[out]" -map 1:a -r 30 \
  -c:v libx264 -preset ultrafast -tune zerolatency -g 30 -keyint_min 30 -bf 0 -b:v 3M \
  -c:a aac -b:a 128k \
  -f mpegts -pes_payload_size 0 -muxdelay 0 - \
  | "$moq" --connect "$relay" --broadcast "$broadcast" import ts
