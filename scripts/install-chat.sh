#!/usr/bin/env bash
# Downloads the pinned nats-server and Centrifugo release binaries into
# .tools/bin and checks them against the SHA-256 sums below. Linux x86_64 and
# aarch64 only.
#
# To upgrade, change a version and copy the new sums from the release's
# checksum file: SHA256SUMS on https://github.com/nats-io/nats-server/releases,
# centrifugo_<version>_checksums.txt on
# https://github.com/centrifugal/centrifugo/releases.
set -euo pipefail

nats_version=2.15.3
centrifugo_version=6.10.4

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    arch=amd64
    nats_sha=32e18c1e78d7ef4f86e483070eef3abb2647c3d4d67e29668077c7ad81da0797
    centrifugo_sha=99cbf3107d6288726802936d13c7f4aa348a70456fcd3c9223d75c5bffe39d47
    ;;
  Linux-aarch64)
    arch=arm64
    nats_sha=4a2088b3ec7103bf79d6484f55e80ab5d10204811d9ae6f7a33e8544d98dd45d
    centrifugo_sha=4c78ccb5e099b8725ccb456539917056f1abc77c399bc29b8b1ddcabe5c3ecd0
    ;;
  *)
    echo "install-chat: no pinned binaries for $(uname -s)-$(uname -m); set NATS_SERVER_BIN and CENTRIFUGO_BIN" >&2
    exit 1
    ;;
esac

bin="$(cd "$(dirname "$0")/.." && pwd)/.tools/bin"
mkdir -p "$bin"

# install_release <binary> <version> <version-flag> <url> <sha256> <path-in-archive>
install_release() {
  local binary="$1" version="$2" flag="$3" url="$4" sha="$5" member="$6"
  if [[ -x "$bin/$binary" && "$("$bin/$binary" "$flag")" == *"v$version"* ]]; then
    return
  fi
  local tmp
  tmp="$(mktemp -d)"
  echo "install-chat: downloading $binary $version"
  curl -fsSL --retry 3 -o "$tmp/release.tar.gz" "$url"
  echo "$sha  $tmp/release.tar.gz" | sha256sum --check --quiet
  tar -xzf "$tmp/release.tar.gz" -C "$tmp" "$member"
  mv "$tmp/$member" "$bin/$binary"
  rm -rf "$tmp"
}

nats_dir="nats-server-v$nats_version-linux-$arch"
install_release nats-server "$nats_version" --version \
  "https://github.com/nats-io/nats-server/releases/download/v$nats_version/$nats_dir.tar.gz" \
  "$nats_sha" "$nats_dir/nats-server"
install_release centrifugo "$centrifugo_version" version \
  "https://github.com/centrifugal/centrifugo/releases/download/v$centrifugo_version/centrifugo_${centrifugo_version}_linux_$arch.tar.gz" \
  "$centrifugo_sha" centrifugo
