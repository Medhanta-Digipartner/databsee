#!/usr/bin/env bash
# PL-11 restore test (run by test/backup.test.ts): a throwaway PostgreSQL archiving WAL as deploy/compose.yml does,
# all 10 databases from init.sh, a base backup by deploy/backup.sh, writes before and after a chosen moment, the
# server lost, then deploy/restore.sh to that moment. Every database must hold exactly the rows written up to it.
# D-223: the same once more to a named restore point (deploy/backup.sh point, as every release records one), and
# base-if-old keeps a base backup that is under a day old.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
bin=$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)
work=$(mktemp -d)
stop() { "$bin/pg_ctl" -D "$1" stop -m "$2" >/dev/null 2>&1 || true; }
trap 'stop "$work/live" immediate; stop "$work/restored" immediate; stop "$work/restored2" immediate; rm -rf "$work"' EXIT
export PGHOST=$work PGPORT=${PL11_PORT:-55499} PGUSER=postgres ARCHIVE=$work/archive DB_ARCHIVE=$work/archive IN_DB=
unset PGPASSWORD PGDATABASE
start() { "$bin/pg_ctl" -D "$work/$1" -w -l "$work/$1.log" -o "-p $PGPORT -k $work -c listen_addresses=''" start >/dev/null; }
sql() { psql -X -q -At -v ON_ERROR_STOP=1 -d "$1" -c "$2"; }
dbs="master_data identity logbook materials deviations protocols qms operations recruitment truebatch"

"$bin/initdb" -D "$work/live" -U postgres -A trust >/dev/null
mkdir -p "$ARCHIVE/wal" "$ARCHIVE/base"
printf "wal_level = replica\narchive_mode = on\narchive_command = 'test ! -f %s/wal/%%f && cp %%p %s/wal/%%f.tmp && mv %s/wal/%%f.tmp %s/wal/%%f'\n" "$ARCHIVE" "$ARCHIVE" "$ARCHIVE" "$ARCHIVE" >> "$work/live/postgresql.conf"
start live
"$root/db/server/init.sh" ${dbs#master_data identity } >/dev/null
for d in $dbs; do sql "$d" "create table pl11 (v text); insert into pl11 values ('1 before backup')"; done
"$root/deploy/backup.sh" base >/dev/null
[[ "$("$root/deploy/backup.sh" base-if-old 24)" == *"under 24 h old, kept"* ]] || { echo "D-223: base-if-old took a new base backup" >&2; exit 1; }
for d in $dbs; do sql "$d" "insert into pl11 values ('2 after backup')"; done
target=$(sql postgres "select now()")
"$root/deploy/backup.sh" point rel-test-1.0.1 | grep -q '^backup: restore point rel-test-1.0.1 at ' || { echo "D-223: no restore point" >&2; exit 1; }
for d in $dbs; do sql "$d" "insert into pl11 values ('3 after target')"; done
sql postgres "select pg_switch_wal()" >/dev/null
stop "$work/live" fast                      # the server is lost; its archive survives

base=$(ls -d "$ARCHIVE"/base/* | tail -1)
# MED-02: a base backup that does not match its SHA256SUMS, or has none, is refused.
cp -r "$base" "$work/changed" && printf x >> "$work/changed/base.tar.gz"
"$root/deploy/restore.sh" "$work/changed" "$target" "$work/refused" 2>/dev/null && { echo "MED-02: a changed base backup was restored" >&2; exit 1; }
rm "$work/changed/SHA256SUMS"
"$root/deploy/restore.sh" "$work/changed" "$target" "$work/refused" 2>/dev/null && { echo "MED-02: a base backup without SHA256SUMS was restored" >&2; exit 1; }
"$root/deploy/restore.sh" "$base" "$target" "$work/restored" >/dev/null
start restored
check() {
  for _ in $(seq 60); do [ "$(sql postgres 'select pg_is_in_recovery()')" = f ] && break; sleep 0.5; done
  for d in $dbs; do
    got=$(sql "$d" "select string_agg(v, ',' order by v) from pl11")
    [ "$got" = "1 before backup,2 after backup" ] || { echo "PL-11 restore ($1) failed in $d: $got" >&2; exit 1; }
  done
}
check "time $target"
stop "$work/restored" fast
"$root/deploy/restore.sh" "$base" name:rel-test-1.0.1 "$work/restored2" >/dev/null
grep -qx "recovery_target_name = 'rel-test-1.0.1'" "$work/restored2/postgresql.auto.conf"
"$bin/pg_ctl" -D "$work/restored2" -w -l "$work/restored2.log" -o "-p $PGPORT -k $work -c listen_addresses=''" start >/dev/null
check "restore point rel-test-1.0.1"
stop "$work/restored2" fast
echo "PL-11 restore check passed: 10 databases restored to $target and to restore point rel-test-1.0.1, SHA256SUMS checked"
