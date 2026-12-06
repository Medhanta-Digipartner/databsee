#!/usr/bin/env bash
# The clock of an install with "simulation_clock: true" (deploy/compose.simulation.yml). Its folder $MEDHANTA_CLOCK
# (deploy/instance.sh sets it, e.g. /var/lib/medhanta-plant/clock) is mounted read-only at /sim-clock in every service:
#   offset            one line: a sign and whole seconds, simulated time minus real time (e.g. -108000000, +0). Written
#                     only here (or by the plant simulator, the same way): temp file in the folder + rename.
#   libfaketime.so.1  for PostgreSQL and the Debian-based workers, from the Debian package of the postgres image (init)
#   sim-clock.cjs     the Node Date shim, copied from the release by every apply
# Usage: deploy/sim-clock.sh init                  make the folder and fetch libfaketime (once; prints its sha256)
#        deploy/sim-clock.sh show                  the offset and the simulated time (UTC and IST)
#        deploy/sim-clock.sh set "<time>" [--back] simulated time = <time> (GNU date, e.g. "2023-06-30 09:00 +05:30")
#        deploy/sim-clock.sh advance <n>[s|m|h|d]  move the simulated time forward
# The clock only moves forward: "set" to an earlier time than now is refused unless --back is given (a fresh install).
set -euo pipefail
umask 022   # P-11: the services read the folder as their own users; whatever the caller's umask (write() sets 0644 too)
dir=${MEDHANTA_CLOCK:?MEDHANTA_CLOCK is not set (use deploy/instance.sh <name> clock ...)}
file=$dir/offset
image=${SIM_CLOCK_IMAGE:-postgres:17.11}   # the database image (Debian): its libfaketime suits it and the Debian workers

offset() { local t; t=$(tr -d '[:space:]' < "$file"); [[ "$t" =~ ^[+-][0-9]+$ ]] || { echo "sim-clock: $file is not <sign><seconds>" >&2; exit 1; }; echo "$((t))"; }
write() {   # $1 = offset in seconds
  local tmp; tmp=$(mktemp "$dir/.offset.XXXXXX")
  printf '%+d\n' "$1" > "$tmp" && chmod 644 "$tmp" && mv -f "$tmp" "$file"
  # P-11: an offset the services cannot read made libfaketime run on the real clock: check what was written.
  [ "$(stat -c %a "$file")" = 644 ] || { echo "sim-clock: $file is not mode 644 after writing" >&2; exit 1; }
}
show() {
  local off sim; off=$(offset); sim=$(( $(date +%s) + off ))
  echo "offset $off s; simulated $(date -u -d "@$sim" '+%Y-%m-%d %H:%M:%S UTC') = $(TZ=Asia/Kolkata date -d "@$sim" '+%Y-%m-%d %H:%M:%S IST')"
}

case "${1:-}" in
  init)
    mkdir -p "$dir" && chmod 755 "$dir"
    docker run --rm -v "$dir:/out" --entrypoint bash "$image" -c 'set -e
      apt-get update -qq && apt-get install -y -qq --no-install-recommends libfaketime >/dev/null
      cp "/usr/lib/$(uname -m)-linux-gnu/faketime/libfaketime.so.1" /out/.libfaketime.so.1.new'
    chmod 644 "$dir/.libfaketime.so.1.new" && mv -f "$dir/.libfaketime.so.1.new" "$dir/libfaketime.so.1"
    echo "sim-clock: $dir/libfaketime.so.1 sha256 $(sha256sum "$dir/libfaketime.so.1" | cut -d' ' -f1)"
    [ -f "$file" ] || echo "sim-clock: no offset yet: deploy/sim-clock.sh set \"<time>\" before the first apply" ;;
  show) show ;;
  set)
    want=$(date -d "${2:?usage: sim-clock.sh set \"<time>\" [--back]}" +%s) now=$(date +%s)
    if [ -f "$file" ] && [ "${3:-}" != --back ] && [ "$want" -lt $(( now + $(offset) )) ]; then
      echo "sim-clock: refused: $2 is before the simulated now (the clock only moves forward; --back for a fresh install)" >&2; exit 1
    fi
    [ -d "$dir" ] || { echo "sim-clock: no folder $dir: run init first" >&2; exit 1; }
    write $(( want - now )) && show ;;
  advance)
    n=${2:?usage: sim-clock.sh advance <n>[s|m|h|d]}
    [[ "$n" =~ ^([0-9]+)([smhd]?)$ ]] || { echo "sim-clock: advance takes e.g. 90s, 15m, 6h or 2d" >&2; exit 2; }
    count=${BASH_REMATCH[1]} unit=${BASH_REMATCH[2]}
    case "$unit" in m) k=60 ;; h) k=3600 ;; d) k=86400 ;; *) k=1 ;; esac
    write $(( $(offset) + 10#$count * k )) && show ;;
  *) echo "usage: deploy/sim-clock.sh init|show|set \"<time>\" [--back]|advance <n>[s|m|h|d]" >&2; exit 2 ;;
esac
