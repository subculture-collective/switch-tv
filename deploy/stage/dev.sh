#!/usr/bin/env bash
# Runs a local LiveKit server for Stage rooms on 127.0.0.1 only, with the
# development API key `devkey` and the secret from scripts/stage-secret.sh,
# which `make control` hands to controld too.
#
# Environment (all optional):
#   STAGE_PORT  signalling (TCP); WebRTC media uses the next port (UDP)
#                                                       default 4473
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
port="${STAGE_PORT:-4473}"
dir="$root/.tools/stage"
mkdir -p "$dir"

# LiveKit reads its keys from a file that only the owner may read. A default ACL
# on the directory would outweigh the umask, so the mode is set before writing.
keys="$dir/keys-$port.yaml"
install -m 600 /dev/null "$keys"
printf 'devkey: %s\n' "$("$root/scripts/stage-secret.sh")" >"$keys"

# As spikes/s7-stage/livekit.yaml: without the interface and address filters
# LiveKit opens its UDP port on every interface and offers every address. WebRTC
# over TCP is off, since its port would listen on every address.
exec "$root/.tools/bin/livekit-server" --key-file "$keys" --config-body "
port: $port
bind_addresses: [127.0.0.1]
rtc:
  tcp_port: 0
  udp_port: $((port + 1))
  node_ip: 127.0.0.1
  use_external_ip: false
  enable_loopback_candidate: true
  interfaces:
    includes: [lo]
  ips:
    includes: [127.0.0.1/32]
logging:
  level: warn
"
