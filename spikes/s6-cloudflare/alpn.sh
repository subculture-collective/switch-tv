#!/usr/bin/env bash
# Spike S6: offers Cloudflare's MoQ hosts one ALPN at a time over QUIC and records
# which they accept. `yes` is reliable. `no` covers both a refusal and no answer in
# three tries.
set -uo pipefail
for name in draft-14 draft-16 draft-18 relay draft-18-interop moq-ng; do
  host="$name.cloudflare.mediaoverquic.com"
  printf '%-17s' "$name"
  for alpn in moq-00 moqt-16 moqt-18 moqt-22 moqt-23 moql moq-lite-06 h3; do
    result=no
    for _ in 1 2 3; do
      reply="$( (sleep 2) | timeout 6 openssl s_client -quic -alpn "$alpn" -connect "$host:443" \
        -servername "$host" 2>&1 | tr -d '\0')"
      if grep -q "ALPN protocol: $alpn" <<<"$reply"; then
        result=yes
        break
      fi
    done
    printf ' %s=%s' "$alpn" "$result"
  done
  echo
done
