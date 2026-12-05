#!/usr/bin/env bash
# Downloads the pinned Garage release into .tools/bin and checks it against the
# SHA-256 sums below. Linux x86_64 and aarch64 only. The recorder's integration
# test (services/recorder/record.e2e.mjs) runs it as a local S3-compatible store.
#
# To upgrade, change the version, download both binaries from
# https://garagehq.deuxfleurs.fr/download/, record their sha256sum here, then
# rerun `make e2e-record`. Garage publishes no sums of its own.
set -euo pipefail

version=2.5.0

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    target=x86_64-unknown-linux-musl
    sha=2ff667286217cd73ebcb1c03af993822365000441dfe31a80cb64c5189a9dea8
    ;;
  Linux-aarch64)
    target=aarch64-unknown-linux-musl
    sha=69b6040cef428b993500c17dd0d0c1240acf2f3f667b9b05ceba4b9660db4e8c
    ;;
  *)
    echo "install-garage: no pinned binary for $(uname -s)-$(uname -m); set GARAGE_BIN" >&2
    exit 1
    ;;
esac

bin="$(cd "$(dirname "$0")/.." && pwd)/.tools/bin"
if [[ -x "$bin/garage" && "$("$bin/garage" --version)" == *"v$version "* ]]; then
  exit 0
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
echo "install-garage: downloading garage $version"
curl -fsSL --retry 3 -o "$tmp/garage" \
  "https://garagehq.deuxfleurs.fr/_releases/v$version/$target/garage"
echo "$sha  $tmp/garage" | sha256sum --check --quiet
chmod +x "$tmp/garage"
mkdir -p "$bin"
mv "$tmp/garage" "$bin/garage"
