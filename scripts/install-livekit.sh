#!/usr/bin/env bash
# Downloads the pinned LiveKit server release into .tools/bin and checks it against
# the SHA-256 sums below. Linux x86_64 and aarch64 only. The Stage tier runs it
# (spike S7, deploy/stage).
#
# To upgrade, change the version and copy the new sums from checksums.txt on
# https://github.com/livekit/livekit/releases, then rerun `make e2e`.
set -euo pipefail

version=1.13.11

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    arch=amd64
    sha=1e9ee90ca301e1842b2887fc77cb122759756a9c8aeb4334ee91de3325ec43fb
    ;;
  Linux-aarch64)
    arch=arm64
    sha=2af6ce091d6b3c79d1677f8ff1bbb91a8007f40b2325c059b52d38383c0830b6
    ;;
  *)
    echo "install-livekit: no pinned binary for $(uname -s)-$(uname -m)" >&2
    exit 1
    ;;
esac

bin="$(cd "$(dirname "$0")/.." && pwd)/.tools/bin"
if [[ -x "$bin/livekit-server" && "$("$bin/livekit-server" --version)" == *" $version"* ]]; then
  exit 0
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
echo "install-livekit: downloading livekit-server $version"
curl -fsSL --retry 3 -o "$tmp/release.tar.gz" \
  "https://github.com/livekit/livekit/releases/download/v$version/livekit_${version}_linux_$arch.tar.gz"
echo "$sha  $tmp/release.tar.gz" | sha256sum --check --quiet
tar -xzf "$tmp/release.tar.gz" -C "$tmp" livekit-server
mkdir -p "$bin"
mv "$tmp/livekit-server" "$bin/livekit-server"
