#!/usr/bin/env bash
# Downloads the pinned MediaMTX release into .tools/bin and checks it against the
# SHA-256 sums below. Linux x86_64 and aarch64 only. services/packager uses it to
# cut LL-HLS (spike S3).
#
# To upgrade, change the version and copy the new sums from checksums.sha256 on
# https://github.com/bluenviron/mediamtx/releases, then rerun `make e2e`.
set -euo pipefail

version=1.22.1

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    arch=amd64
    sha=654fefeaefacec7af6b439ab918cddef24189111a50a6df23ee29aa0c0c31d13
    ;;
  Linux-aarch64)
    arch=arm64
    sha=8e87db9faa4f875a1edbae708cfc817ded30ea24a0a249a7f30ae46015d53bf7
    ;;
  *)
    echo "install-mediamtx: no pinned binary for $(uname -s)-$(uname -m); set MEDIAMTX_BIN" >&2
    exit 1
    ;;
esac

bin="$(cd "$(dirname "$0")/.." && pwd)/.tools/bin"
if [[ -x "$bin/mediamtx" && "$("$bin/mediamtx" --version)" == *"v$version"* ]]; then
  exit 0
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
echo "install-mediamtx: downloading mediamtx $version"
curl -fsSL --retry 3 -o "$tmp/release.tar.gz" \
  "https://github.com/bluenviron/mediamtx/releases/download/v$version/mediamtx_v${version}_linux_$arch.tar.gz"
echo "$sha  $tmp/release.tar.gz" | sha256sum --check --quiet
tar -xzf "$tmp/release.tar.gz" -C "$tmp" mediamtx
mkdir -p "$bin"
mv "$tmp/mediamtx" "$bin/mediamtx"
