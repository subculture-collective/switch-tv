#!/usr/bin/env bash
# Downloads the pinned moq-relay and moq CLI release binaries into .tools/bin and
# checks them against the SHA-256 sums below. Linux x86_64 and aarch64 only.
#
# To upgrade, change a version and copy the new sums from the release's
# SHA256SUMS file on https://github.com/moq-dev/moq/releases.
set -euo pipefail

relay_version=0.17.19
cli_version=0.14.20

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    target=x86_64-unknown-linux-gnu
    relay_sha=4a71a2f7b21a003321ae77534178fae2f363fdeac236d8a77bc05e796b785839
    cli_sha=e4200100c4ddc026042799d8fc319a2779f56455a074fd8a02993b6b0e1c2e2c
    ;;
  Linux-aarch64)
    target=aarch64-unknown-linux-gnu
    relay_sha=614994c728142f26d1e0a9ff989d0eb3df91bb9e9f76d1b5ee96dd90b1b0d6bb
    cli_sha=1ff8dd7d1fe7692bbebcdb84d0859655de96f94fb950e7a6b0e75275425cad97
    ;;
  *)
    echo "install-moq: no pinned binaries for $(uname -s)-$(uname -m); set RELAY_BIN and MOQ_BIN" >&2
    exit 1
    ;;
esac

bin="$(cd "$(dirname "$0")/.." && pwd)/.tools/bin"
mkdir -p "$bin"

# install <release-name> <version> <binary> <sha256>
install_release() {
  local name="$1" version="$2" binary="$3" sha="$4"
  if [[ -x "$bin/$binary" && "$("$bin/$binary" --version)" == "$binary $version" ]]; then
    return
  fi
  local dir="$name-v$version-$target"
  local tmp
  tmp="$(mktemp -d)"
  echo "install-moq: downloading $binary $version"
  curl -fsSL --retry 3 -o "$tmp/release.tar.gz" \
    "https://github.com/moq-dev/moq/releases/download/$name-v$version/$dir.tar.gz"
  echo "$sha  $tmp/release.tar.gz" | sha256sum --check --quiet
  tar -xzf "$tmp/release.tar.gz" -C "$tmp" "$dir/bin/$binary"
  mv "$tmp/$dir/bin/$binary" "$bin/$binary"
  rm -rf "$tmp"
}

install_release moq-relay "$relay_version" moq-relay "$relay_sha"
install_release moq-cli "$cli_version" moq "$cli_sha"
