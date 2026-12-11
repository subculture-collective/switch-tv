#!/usr/bin/env bash
# Nightly backup of what Zaal cannot rebuild: its database, and /etc/switch-tv with
# every setting and secret. Each is a file of its own, encrypted to the fleet's
# recovery key, kept for 14 nights here and on Almaz. Recordings stay in R2, and
# playback statistics (qoe_events) grow with viewers, so neither is copied.
# Run as root by switch-tv-backup.service. README.md has the restore.
set -euo pipefail
umask 077

here=/mnt/data2/backups/zaal
there=/mnt/impuls/backups/zaal
keep=14
recipient="$(sed -n 's/^Public key: *//p' /usr/local/lib/kvant-deploy-backup/recovery-age.recipient)"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"

# Almaz knows onnwee's SSH key, not root's.
almaz() {
  runuser -u onnwee -- ssh -o BatchMode=yes -o ControlMaster=no -o ControlPath=none almaz "$@"
}

# save <kind> <suffix>: encrypts stdin as today's <kind>, copies it to Almaz, checks
# the copy and drops the oldest.
save() {
  local name="zaal-$1-$stamp.$2.age" dir="$here/$1" sum copy
  mkdir -p "$dir"
  age -r "$recipient" -o "$dir/.$name.partial"
  mv "$dir/.$name.partial" "$dir/$name"
  sum="$(sha256sum <"$dir/$name")"
  copy="$(almaz "umask 077 && mkdir -p $there/$1 && cd $there/$1 && cat >.$name.partial &&
    mv .$name.partial $name && sha256sum <$name" <"$dir/$name")"
  [[ "$copy" == "$sum" ]] || { echo "backup.sh: $name differs on Almaz" >&2; exit 1; }
  (cd "$dir" && ls -1 zaal-"$1"-*.age | head -n "-$keep" | xargs -r rm -f --)
  almaz "cd $there/$1 && ls -1 zaal-$1-*.age | head -n -$keep | xargs -r rm -f --" </dev/null
  echo "backup.sh: $name, $(stat -c %s "$dir/$name") bytes"
}

# /tmp is the unit's own, in memory, so the plain copies never reach a disk.
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

runuser -u postgres -- pg_dump -Fc --exclude-table-data=qoe_events switchtv >"$work/db"
pg_restore --list "$work/db" | grep -c 'TABLE DATA public users ' >/dev/null
save db dump <"$work/db"

tar --zstd -C /etc -cf "$work/config" switch-tv
tar --zstd -tf "$work/config" | grep -c '^switch-tv/control/two-factor-key$' >/dev/null
save config tar.zst <"$work/config"
