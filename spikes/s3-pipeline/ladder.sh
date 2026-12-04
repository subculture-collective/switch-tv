#!/usr/bin/env bash
# Run K concurrent 1080p -> 720p/480p/360p ladders and print each one's speed.
# A ladder keeps up with live when its speed is >= 1.0x.
# Usage: ladder.sh <x264|vaapi|nvenc> <K> [source]
set -euo pipefail
enc=$1; k=$2; src=${3:-$(dirname "$0")/src1080.mp4}

case $enc in
  x264)
    args=(-i "$src" -filter_complex "[0:v]split=3[a][b][c];[a]scale=-2:720[o1];[b]scale=-2:480[o2];[c]scale=-2:360[o3]"
      -map "[o1]" -c:v libx264 -preset veryfast -tune zerolatency -g 30 -bf 0 -b:v 3500k -f null -
      -map "[o2]" -c:v libx264 -preset veryfast -tune zerolatency -g 30 -bf 0 -b:v 1500k -f null -
      -map "[o3]" -c:v libx264 -preset veryfast -tune zerolatency -g 30 -bf 0 -b:v 800k -f null -) ;;
  vaapi)
    args=(-hwaccel vaapi -hwaccel_device /dev/dri/renderD128 -hwaccel_output_format vaapi -i "$src"
      -filter_complex "[0:v]split=3[a][b][c];[a]scale_vaapi=-2:720[o1];[b]scale_vaapi=-2:480[o2];[c]scale_vaapi=-2:360[o3]"
      -map "[o1]" -c:v h264_vaapi -g 30 -bf 0 -b:v 3500k -f null -
      -map "[o2]" -c:v h264_vaapi -g 30 -bf 0 -b:v 1500k -f null -
      -map "[o3]" -c:v h264_vaapi -g 30 -bf 0 -b:v 800k -f null -) ;;
  nvenc)
    args=(-hwaccel cuda -hwaccel_output_format cuda -i "$src"
      -filter_complex "[0:v]split=3[a][b][c];[a]scale_cuda=-2:720[o1];[b]scale_cuda=-2:480[o2];[c]scale_cuda=-2:360[o3]"
      -map "[o1]" -c:v h264_nvenc -preset p4 -tune ll -g 30 -bf 0 -b:v 3500k -f null -
      -map "[o2]" -c:v h264_nvenc -preset p4 -tune ll -g 30 -bf 0 -b:v 1500k -f null -
      -map "[o3]" -c:v h264_nvenc -preset p4 -tune ll -g 30 -bf 0 -b:v 800k -f null -) ;;
  *) echo "unknown encoder $enc" >&2; exit 2 ;;
esac

tmp=$(mktemp -d)
for i in $(seq 1 "$k"); do
  ffmpeg -hide_banner -nostats -benchmark -y "${args[@]}" > "$tmp/$i.log" 2>&1 &
done
wait
for i in $(seq 1 "$k"); do
  # ffmpeg prints rtime (wall seconds); the clip is 30 s long.
  rt=$(grep -o 'rtime=[0-9.]*' "$tmp/$i.log" | tail -1 | cut -d= -f2 || true)
  if [ -z "$rt" ]; then echo "ladder $i failed:"; tail -3 "$tmp/$i.log"; continue; fi
  awk -v rt="$rt" -v i="$i" 'BEGIN{printf "ladder %d speed %.2fx\n", i, 30/rt}'
done
rm -rf "$tmp"
