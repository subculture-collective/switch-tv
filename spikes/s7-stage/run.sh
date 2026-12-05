#!/usr/bin/env bash
# Spike S7 runner. Starts LiveKit and whatever the chosen path needs, all on
# loopback, runs measure.mjs once and stops everything it started.
#
# Usage: run.sh <path> [label]
#   mesh     two guests in a LiveKit room, nothing else
#   whip     + the browser compositor page -> WHIP -> moq import webrtc -> relay -> watch page
#   egress   + LiveKit Egress recording the compositor page -> SRT -> moq import srt -> relay -> watch page
#   gst      + GStreamer (livekitwebrtcsrc, compositor, x264enc) -> WHIP -> moq import webrtc -> relay -> watch page
#   gst-srt  the same GStreamer pipeline, sending SRT instead
#
# Environment: S7_WINDOW seconds to sample (60), S7_CODEC guest codec (vp8),
# S7_JOINS cold viewer joins after the window (0), S7_TRANSCODE=1 to run the
# transcoder and watch its ladder from a 640 px wide viewer, which picks a lower rung,
# S7_SRT_LATENCY ingest SRT latency (120ms), S7_INGEST_MOQ another `moq` binary for
# the ingest (see README.md, Cold joins).
# Ports, from the e2e base 4500: relay 4500, watch page 4510, S7 page 4511, SRT
# ingest 4520, WHIP 4521, LiveKit 4550 (signalling), 4551 (RTC TCP) and 4552 (RTC
# UDP, set in livekit.yaml), Redis 4553.
#
# Needs: scripts/install-moq.sh, `npm ci` in web/ and here, the LiveKit binaries in
# .tools/livekit (see README.md), Docker images for egress and gst.
# Run it in batch.slice: systemd-run --user --scope --slice=batch.slice spikes/s7-stage/run.sh mesh
set -euo pipefail

mode="${1:?usage: run.sh mesh|whip|egress|gst|gst-srt [label]}"
label="${2:-$mode}"
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
base=4500
relay_port=$base web_port=$((base + 10)) page_port=$((base + 11))
srt_port=$((base + 20)) whip_port=$((base + 21))
lk_port=$((base + 50)) redis_port=$((base + 53))
out="$root/.tools/s7"
lk="$root/.tools/livekit/lk/lk"
server="$root/.tools/livekit/server/livekit-server"
vite="$root/web/node_modules/vite/bin/vite.js"
mkdir -p "$out"
export LK_NO_SKILLS_PROMPT=1

# A throwaway API secret per run. It stays in files under .tools/s7, never on a command line.
umask 077
secret="$(openssl rand -hex 24)"
printf 's7dev: %s\n' "$secret" >"$out/keys"
umask 022

set -m
pids=()
containers=()
cleanup() {
  trap - EXIT INT TERM HUP
  for c in "${containers[@]}"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  for pid in "${pids[@]}"; do kill -TERM -- "-$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

wait_for() { # name, command...
  local name="$1"
  shift
  for _ in $(seq 100); do "$@" >/dev/null 2>&1 && return 0; sleep 0.2; done
  echo "s7: $name did not come up" >&2
  exit 1
}

token() { # identity [extra grant JSON]
  "$lk" token create --api-key s7dev --api-secret "$secret" --join --room s7 --identity "$1" \
    --valid-for 1h ${2:+--grant "$2"} --json 2>/dev/null |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).access_token))'
}

# LiveKit. Egress needs it on Redis too.
lk_config=(--config "$here/livekit.yaml")
if [[ $mode == egress ]]; then
  docker run -d --rm --name s7-redis --network host redis:7-alpine \
    redis-server --bind 127.0.0.1 --port "$redis_port" --save "" >/dev/null
  containers+=(s7-redis)
  lk_config+=(--redis-host "127.0.0.1:$redis_port")
fi
LIVEKIT_KEYS="$(cat "$out/keys")" "$server" "${lk_config[@]}" >"$out/livekit.log" 2>&1 &
pids+=("$!")
wait_for livekit curl -fs "http://127.0.0.1:$lk_port/"

# The S7 page.
(cd "$here" && node "$vite" build page --outDir "$out/page-dist" --emptyOutDir --logLevel error)
(cd "$here" && exec node "$vite" preview page --outDir "$out/page-dist" --host 127.0.0.1 --port "$page_port" --strictPort) >"$out/page.log" 2>&1 &
pids+=("$!")
wait_for page curl -fs "http://127.0.0.1:$page_port/"

guest_tokens="$(token guest-a),$(token guest-b)"
args=(--page "http://127.0.0.1:$page_port/" --lk "ws://127.0.0.1:$lk_port" --label "$label"
  --window "${S7_WINDOW:-60}" --codec "${S7_CODEC:-vp8}")

if [[ $mode != mesh ]]; then
  # Relay, ingest and the watch page, as in `make dev` and `make ingest`.
  (unset MOQ_BIN && MOQ_LISTEN="127.0.0.1:$relay_port" MOQ_WEB_HTTP_LISTEN="127.0.0.1:$relay_port" \
    exec "$root/.tools/bin/moq-relay" "$root/dev/relay.toml") >"$out/relay.log" 2>&1 &
  pids+=("$!")
  wait_for relay curl -fs "http://127.0.0.1:$relay_port/certificate.sha256"
  # The ingest script hard-codes the SRT latency; S7_SRT_LATENCY overrides it here.
  sed "s/--latency 120ms/--latency ${S7_SRT_LATENCY:-120ms}/" "$root/services/ingest/ingest.sh" >"$out/ingest.sh"
  chmod +x "$out/ingest.sh"
  (cd "$root" && RELAY_URL="http://127.0.0.1:$relay_port" INGEST_CORS_ORIGIN="http://127.0.0.1:$page_port" \
    MOQ_BIN="${S7_INGEST_MOQ:-$root/.tools/bin/moq}" exec "$out/ingest.sh" "stage.hang:$srt_port:$whip_port") >"$out/ingest.log" 2>&1 &
  pids+=("$!")
  (cd "$root/web" && VITE_RELAY_URL="http://127.0.0.1:$relay_port" node "$vite" build --outDir "$out/web-dist" --emptyOutDir --logLevel error)
  (cd "$root/web" && exec node "$vite" preview --outDir "$out/web-dist" --port "$web_port" --strictPort) >"$out/web.log" 2>&1 &
  pids+=("$!")
  wait_for web curl -fs "http://127.0.0.1:$web_port/"
  broadcast=stage.hang
  if [[ ${S7_TRANSCODE:-0} == 1 ]]; then
    (cd "$root" && RELAY_URL="http://127.0.0.1:$relay_port" MOQ_BIN="$root/.tools/bin/moq" \
      exec services/transcode/transcode.sh stage.hang) >"$out/transcode.log" 2>&1 &
    pids+=("$!")
    broadcast=stage.hang/transcode.hang
    args+=(--viewer-width 640)
  fi
  args+=(--watch "http://127.0.0.1:$web_port/?broadcast=$broadcast" --shot "$out/viewer-$label.png" --joins "${S7_JOINS:-0}")
fi

hidden='{"hidden":true,"canPublish":false}'
case "$mode" in
mesh) ;;
whip)
  args+=(--whip "http://127.0.0.1:$whip_port/stage.hang")
  guest_tokens+=",$(token compositor "$hidden")"
  ;;
egress)
  cat >"$out/egress.yaml" <<EOF
api_key: s7dev
api_secret: $secret
ws_url: ws://127.0.0.1:$lk_port
insecure: true
redis:
  address: 127.0.0.1:$redis_port
log_level: info
EOF
  docker run -d --name s7-egress --network host --cap-add SYS_ADMIN --cpus 6 \
    -e EGRESS_CONFIG_FILE=/cfg/egress.yaml -v "$out/egress.yaml:/cfg/egress.yaml:ro" \
    livekit/egress:v1.15.0 >/dev/null
  containers+=(s7-egress)
  sleep 8
  page="http://127.0.0.1:$page_port/?role=compositor&lk=ws://127.0.0.1:$lk_port&token=$(token egress-compositor "$hidden")"
  node -e 'const [url, srt] = process.argv.slice(1); console.log(JSON.stringify({url, stream_outputs: [{protocol: "SRT", urls: [srt]}],
    advanced: {width: 1280, height: 720, framerate: 30, video_codec: "H264_MAIN", video_bitrate: 4000, key_frame_interval: 1}}))' \
    "$page" "srt://127.0.0.1:$srt_port?streamid=stage.hang" >"$out/egress-request.json"
  "$lk" egress start --url "http://127.0.0.1:$lk_port" --api-key s7dev --api-secret "$secret" \
    --type web "$out/egress-request.json" >"$out/egress-start.log" 2>&1 &
  ;;
gst | gst-srt)
  if [[ $mode == gst ]]; then
    # whipclientsink encodes itself (x264enc, Opus); fed encoded H.264 it dropped every frame.
    sink="whipclientsink name=ws signaller::whip-endpoint=http://127.0.0.1:$whip_port/stage.hang video-caps=video/x-h264"
    video="ws."
    audio="ws."
    venc="identity"
    aenc=""
  else
    sink="mpegtsmux name=mux alignment=7 ! srtsink uri=srt://127.0.0.1:$srt_port?streamid=stage.hang wait-for-connection=false"
    video="mux."
    audio="mux."
    venc="x264enc tune=zerolatency speed-preset=veryfast bitrate=4000 key-int-max=30 ! h264parse config-interval=-1"
    aenc="avenc_aac ! aacparse !"
  fi
  # The LiveKit source gives one decoded pad per guest track, named after the track.
  pipeline="livekitwebrtcsrc name=src signaller::ws-url=ws://127.0.0.1:$lk_port signaller::api-key=s7dev
    signaller::secret-key=$secret signaller::room-name=s7 signaller::identity=gst-compositor
    compositor name=comp background=black sink_0::xpos=0 sink_0::ypos=180 sink_1::xpos=640 sink_1::ypos=180
      ! video/x-raw,width=1280,height=720,framerate=30/1 ! videoconvert ! $venc ! queue ! $video
    audiomixer name=mix ! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2 ! queue ! $aenc $audio
    src. ! queue ! videoconvert ! videoscale ! video/x-raw,width=640,height=360 ! comp.sink_0
    src. ! queue ! videoconvert ! videoscale ! video/x-raw,width=640,height=360 ! comp.sink_1
    src. ! queue ! audioconvert ! audioresample ! mix.
    src. ! queue ! audioconvert ! audioresample ! mix.
    $sink"
  printf '%s\n' "$pipeline" >"$out/gst-pipeline.txt"
  docker run -d --name s7-gst --network host --cpus 6 -e GST_DEBUG=2 \
    -v "$out/gst-pipeline.txt:/pipeline.txt:ro" s7-gst-livekit:0.14.5 \
    sh -c 'set -f; exec gst-launch-1.0 -e $(cat /pipeline.txt)' >/dev/null
  containers+=(s7-gst)
  ;;
*)
  echo "s7: unknown path $mode" >&2
  exit 2
  ;;
esac

for c in s7-egress s7-gst; do
  if docker inspect "$c" >/dev/null 2>&1; then
    args+=(--cgroup "/sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' "$c").scope")
  fi
done
node "$here/measure.mjs" "${args[@]}" --tokens "$guest_tokens" | tee "$out/result-$label.json"
for c in "${containers[@]}"; do docker logs "$c" >"$out/$c.log" 2>&1 || true; done
