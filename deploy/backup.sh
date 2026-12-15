#!/usr/bin/env bash
# PL-11 backups, run by cron on the customer server (lines in README "Backups"):
#   deploy/backup.sh base   nightly: one consistent base backup of the whole server (all databases)
#   deploy/backup.sh copy   every 5 minutes: copy new WAL files and base backups off the server
#   deploy/backup.sh check  at every apply: the off-server remote is reachable (writes and deletes nothing)
#   deploy/backup.sh point <name>       before every apply (D-223): a named restore point in the WAL, then a WAL switch so
#                                       the segment holding it is archived at once; prints its LSN for the release record
#   deploy/backup.sh base-if-old [hours] before every apply: a base backup only when the latest is older (default 24 h)
# PostgreSQL archives every WAL file into $ARCHIVE/wal itself (archive_command in deploy/compose.yml), so with the
# latest base backup and the WAL after it the server can be restored to any point in time (deploy/restore.sh).
# Off-server: "rclone copy --immutable" to the remote in the customer config (default Google Drive) adds files and
# never deletes or changes a copied one, so backups are secure from alteration and inadvertent erasure (211.68(b)).
# Encrypted: with BACKUP_CRYPT_PASSWORD set (secrets file, backup_crypt) the copy goes through an rclone "crypt" remote
# on top of that remote: file contents and names are encrypted here before they leave the server, and the key stays
# with the customer (docs/backup-encryption.md). Without it the copy is refused unless the customer config says
# backup.allow_unencrypted: true (BACKUP_ALLOW_UNENCRYPTED=yes).
set -euo pipefail
cd "$(dirname "$0")/.."
# Settings written by apply.ts; a value already set by the caller wins.
state=${MEDHANTA_STATE:-/var/lib/medhanta/state}
if [ -f "$state/backup.env" ]; then
  while IFS='=' read -r k v; do v=${v#\'}; [ -n "${!k:-}" ] || export "$k=${v%\'}"; done < "$state/backup.env"
fi
ARCHIVE=${ARCHIVE:-${MEDHANTA_ARCHIVE:-/var/lib/medhanta/archive}}   # archive folder on the host (an instance's own: backup.env)
DB_ARCHIVE=${DB_ARCHIVE:-/archive}                  # the same folder as the database container sees it
IN_DB=${IN_DB-docker compose -f deploy/compose.yml exec -T db}  # runs a command next to the database

# Where the copy goes: the crypt remote over BACKUP_REMOTE when a key is set. The password reaches rclone through
# its environment only (rclone obscure reads it from stdin), never on a command line.
remote_in_use() {
  if [ -n "${BACKUP_CRYPT_PASSWORD:-}" ]; then
    RCLONE_CONFIG_OFFSITECRYPT_TYPE=crypt
    RCLONE_CONFIG_OFFSITECRYPT_REMOTE=${BACKUP_REMOTE:?BACKUP_REMOTE is not set}
    RCLONE_CONFIG_OFFSITECRYPT_PASSWORD=$(printf %s "$BACKUP_CRYPT_PASSWORD" | rclone obscure -)
    if [ -n "${BACKUP_CRYPT_SALT:-}" ]; then RCLONE_CONFIG_OFFSITECRYPT_PASSWORD2=$(printf %s "$BACKUP_CRYPT_SALT" | rclone obscure -); export RCLONE_CONFIG_OFFSITECRYPT_PASSWORD2; fi
    export RCLONE_CONFIG_OFFSITECRYPT_TYPE RCLONE_CONFIG_OFFSITECRYPT_REMOTE RCLONE_CONFIG_OFFSITECRYPT_PASSWORD
    REMOTE=offsitecrypt:
  elif [ "${BACKUP_ALLOW_UNENCRYPTED:-}" = yes ]; then
    REMOTE=${BACKUP_REMOTE:?BACKUP_REMOTE is not set}
    echo "backup: WARNING the off-server copy is NOT encrypted (backup.allow_unencrypted)" >&2
  else
    return 1
  fi
}

case "${1:-}" in
  base)
    stamp=$(date -u +%Y%m%dT%H%M%SZ)       # written under a dot name, renamed when complete (never copied half-done)
    # MED-02: SHA256SUMS lists every file of the base backup (deploy/restore.sh checks it), written before the rename.
    $IN_DB sh -c "pg_basebackup -U postgres -D '$DB_ARCHIVE/base/.$stamp' -F tar -z -X none --checkpoint=fast &&
      cd '$DB_ARCHIVE/base/.$stamp' && files=\$(ls) && sha256sum \$files > SHA256SUMS && cd / &&
      mv '$DB_ARCHIVE/base/.$stamp' '$DB_ARCHIVE/base/$stamp'"
    echo "backup: base backup $stamp" ;;
  point)
    # D-223: a release needs no full base backup when one is under a day old: the archived WAL plus this named point
    # restore the server to the moment before the release (deploy/restore.sh <base> name:<point> <folder>).
    name=${2:?usage: deploy/backup.sh point <name>}
    [[ "$name" =~ ^[A-Za-z0-9._:-]+$ ]] || { echo "backup: \"$name\" is not a restore point name (letters, digits, . _ : -)" >&2; exit 2; }
    lsn=$($IN_DB psql -X -q -At -v ON_ERROR_STOP=1 -U postgres -d postgres -c "select pg_create_restore_point('$name')")
    wal=$($IN_DB psql -X -q -At -v ON_ERROR_STOP=1 -U postgres -d postgres -c "select pg_walfile_name(pg_switch_wal())")
    echo "backup: restore point $name at $lsn (WAL $wal)" ;;
  base-if-old)
    hours=${2:-24}
    latest=$(ls -1 "$ARCHIVE/base" 2>/dev/null | grep -E '^[0-9]{8}T[0-9]{6}Z$' | sort | tail -1 || true)
    if [ -n "$latest" ]; then
      at=$(date -u -d "$(sed -E 's/^(....)(..)(..)T(..)(..)(..)Z$/\1-\2-\3 \4:\5:\6 UTC/' <<<"$latest")" +%s)
      if [ $(( $(date -u +%s) - at )) -lt $(( hours * 3600 )) ]; then echo "backup: base backup $latest is under $hours h old, kept"; exit 0; fi
    fi
    exec deploy/backup.sh base ;;
  copy)
    remote_in_use || { echo "backup: copy REFUSED: no encryption key (secrets backup_crypt) and backup.allow_unencrypted is not set" >&2; exit 3; }
    mkdir -p "$ARCHIVE/wal" "$ARCHIVE/base"     # a new server has no base backup yet
    exec 9>"$ARCHIVE/.copy.lock"; flock -n 9 || { echo "backup: a copy is still running"; exit 0; }
    status=0
    rclone copy --immutable --exclude '.*' --exclude '.*/**' --exclude '*.tmp' "$ARCHIVE" "$REMOTE" || status=$?
    # Keep one week locally so the disk never fills (a full disk stops archiving); delete only files the remote has,
    # even when the copy reported a problem.
    remote=$(rclone lsf -R --files-only "$REMOTE")
    find "$ARCHIVE/wal" "$ARCHIVE/base" -type f -mtime +7 | while read -r f; do
      grep -qxF "${f#"$ARCHIVE"/}" <<<"$remote" && rm -f "$f"
    done
    find "$ARCHIVE/base" -mindepth 1 -type d -empty -delete
    [ "$status" = 0 ] || { echo "backup: copy to the off-server remote FAILED (exit $status)" >&2; exit "$status"; }
    echo "backup: archive copied to $BACKUP_REMOTE${BACKUP_CRYPT_PASSWORD:+ (encrypted)}" ;;
  check)
    remote_in_use || { echo "backup: WARNING no encryption key (secrets backup_crypt): 'copy' will be refused until it is set or backup.allow_unencrypted is true" >&2; REMOTE=${BACKUP_REMOTE:?BACKUP_REMOTE is not set}; }
    rclone lsf --max-depth 1 "${BACKUP_REMOTE:?BACKUP_REMOTE is not set}" >/dev/null 2>&1 || rclone mkdir "$BACKUP_REMOTE"
    echo "backup: $BACKUP_REMOTE reachable" ;;
  *) echo "usage: deploy/backup.sh base|base-if-old [hours]|point <name>|copy|check" >&2; exit 2 ;;
esac
