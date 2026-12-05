#!/usr/bin/env bash
# The ingest gateway: `moq import` listeners (spike S3) that accept SRT, WHIP and
# RTMP from streamers and publish each stream to the relay as a MoQ broadcast,
# behind ingestd (control/cmd/ingestd), which lets a streamer through only with a
# stream key for that broadcast. A listener bridges one broadcast, so every
# stream gets its own process for each protocol on its own ports. Stops all of
# them when any one exits or on Ctrl-C. Streamer settings and limits:
# services/ingest/README.md.
#
# Usage: ingest.sh [broadcast:srt-port:whip-port[:rtmp-port] ...]
#        default live.hang:4481:4482:4479
# The SRT port is UDP. The WHIP port is TCP for HTTP and UDP for media. The RTMP
# port is TCP; a stream without one takes no RTMP.
#
# Environment (all optional):
#   RELAY_URL           relay to publish to            default http://127.0.0.1:4480
#   INGEST_BIND         IPv4 address to listen on      default 127.0.0.1
#   INGEST_BACKEND      loopback address the moq listeners bind, on the same
#                       ports, behind ingestd           default 127.0.0.2
#   INGEST_AUTH_URL     controld's internal API, which checks stream keys
#                                                       default http://127.0.0.1:4485
#   INGEST_AUTH         set to off to accept streams without a key (local tests only)
#   INGEST_CORS_ORIGIN  browser origin allowed to publish over WHIP (OBS needs none)
#   INGEST_METRICS_ADDR address that serves ingestd's Prometheus metrics at
#                       /metrics, such as 127.0.0.1:9103  default none
#   RELAY_SIGNING_KEY   the relay's signing key; each listener then publishes
#                       with a token for its own broadcast only (deploy/relay)
#   RELAY_PUBLISH_TTL   lifetime of those tokens        default 720h
#   MOQ_BIN             moq CLI binary                 default .tools/bin/moq
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
relay_url="${RELAY_URL:-http://127.0.0.1:4480}"
bind="${INGEST_BIND:-127.0.0.1}"
backend="${INGEST_BACKEND:-127.0.0.2}"
auth="${INGEST_AUTH_URL:-http://127.0.0.1:4485}"
[[ "${INGEST_AUTH:-}" == off ]] && auth=off
moq="${MOQ_BIN:-$root/.tools/bin/moq}"
# moq refuses to start with an unknown MOQ_* variable in its environment.
unset MOQ_BIN
signing_key="${RELAY_SIGNING_KEY:-}"
publish_ttl="${RELAY_PUBLISH_TTL:-720h}"
cors=()
if [[ -n "${INGEST_CORS_ORIGIN:-}" ]]; then
  cors=(-cors-origin "$INGEST_CORS_ORIGIN")
fi
metrics=()
if [[ -n "${INGEST_METRICS_ADDR:-}" ]]; then
  metrics=(-metrics "$INGEST_METRICS_ADDR")
fi

streams=("$@")
((${#streams[@]})) || streams=(live.hang:4481:4482:4479)
for stream in "${streams[@]}"; do
  [[ "$stream" =~ ^[^:]+\.hang:[0-9]+:[0-9]+(:[0-9]+)?$ ]] || {
    echo "ingest: want <name>.hang:<srt-port>:<whip-port>[:<rtmp-port>], got '$stream'" >&2
    exit 2
  }
done

# Named by port, so several instances can build at once.
IFS=: read -r _ first_port _ <<<"${streams[0]}"
ingestd="$root/.tools/bin/ingestd-$first_port"
mkdir -p "$root/.tools/bin"
(cd "$root/control" && go build -o "$ingestd" ./cmd/ingestd)

listening() { (exec 3<>"/dev/tcp/$1/$2") 2>/dev/null; }

# Job control puts each listener in its own process group, as in scripts/dev.sh.
set -m
pids=()
cleanup() {
  trap - EXIT INT TERM HUP
  for pid in "${pids[@]}"; do
    kill -TERM -- "-$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

# The listeners take the ports' other halves: ingestd has the public address, the
# listeners have the same ports on the backend address, and WHIP media (UDP) goes
# straight to its listener on the public address.
# `--linger 0s` retracts a broadcast as soon as its stream ends. By default the
# importer keeps it announced for 30 s, and the directory would show it as live.
for stream in "${streams[@]}"; do
  IFS=: read -r name srt_port whip_port rtmp_port <<<"$stream"

  # A token in the environment stays out of the process list. The CLI keeps one
  # token for its whole run, so it lasts RELAY_PUBLISH_TTL (README.md).
  token=()
  if [[ -n "$signing_key" ]]; then
    signed="$("$moq" auth sign --key "$signing_key" --publish "$name" --ttl "$publish_ttl")"
    token=("MOQ_CONNECT_TOKEN=$signed")
  fi

  env "${token[@]}" "$moq" --connect "$relay_url" --broadcast "$name" \
    import --linger 0s srt --listen "$backend:$srt_port" --latency 120ms &
  pids+=("$!")

  # moq-cli 0.14.20 called this `import rtc`.
  env "${token[@]}" "$moq" --connect "$relay_url" --broadcast "$name" \
    import --linger 0s webrtc --listen "$backend:$whip_port" --udp-bind "$bind:$whip_port" &
  pids+=("$!")

  if [[ -n "$rtmp_port" ]]; then
    env "${token[@]}" "$moq" --connect "$relay_url" --broadcast "$name" \
      import --linger 0s rtmp --listen "$backend:$rtmp_port" &
    pids+=("$!")
  fi
done

# Opens the public ports only once the listeners are up.
for stream in "${streams[@]}"; do
  IFS=: read -r name srt_port whip_port rtmp_port <<<"$stream"
  for port in "$whip_port" $rtmp_port; do
    for _ in $(seq 100); do
      listening "$backend" "$port" && break
      sleep 0.1
    done
    listening "$backend" "$port" || {
      echo "ingest: the $name listener on port $port did not start" >&2
      exit 1
    }
  done
done

"$ingestd" -auth "$auth" -bind "$bind" -backend "$backend" "${cors[@]}" "${metrics[@]}" "${streams[@]}" &
pids+=("$!")

key="<stream key>"
[[ "$auth" == off ]] && key="any"
for stream in "${streams[@]}"; do
  IFS=: read -r name srt_port whip_port rtmp_port <<<"$stream"
  echo "ingest: $name  SRT srt://$bind:$srt_port?streamid=$key  WHIP http://$bind:$whip_port/$name (bearer token: $key)"
  if [[ -n "$rtmp_port" ]]; then
    echo "ingest: $name  RTMP rtmp://$bind:$rtmp_port/live (stream key: $key)"
  fi
done

wait -n || true
echo "ingest: a listener exited; stopping the rest" >&2
exit 1
