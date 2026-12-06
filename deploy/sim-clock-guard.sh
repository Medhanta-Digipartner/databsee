#!/bin/sh
# P-11: fail closed on a simulated install (deploy/compose.simulation.yml). libfaketime, which moves the clock of
# PostgreSQL and the Debian workers, quietly runs on the REAL clock when it cannot read its offset file (missing, or not
# readable by the service's user) or is not preloaded at all; the plant then got real-time stamps. This check runs
# before such a service starts (entrypoint: it refuses to start) and as its health check (health not ok), and says why.
# apply.ts copies it into the clock folder, mounted read-only at /sim-clock.
# Usage: sim-clock-guard.sh <command> [args...]   check, then run the command (exec); "true" to check only
# Plain POSIX sh with builtins only: it runs in the postgres image and every worker image.
dir=${SIM_CLOCK_DIR:-/sim-clock}
fail() {
  echo "sim-clock: refused: $1. This install runs on a simulated clock and must never fall back to the real time: fix the clock folder (deploy/instance.sh <name> clock show; the offset must be readable, mode 0644)." >&2
  exit 1
}
[ "${MEDHANTA_SIMULATED:-}" = 1 ] || fail "MEDHANTA_SIMULATED=1 is not set"
[ -f "$dir/offset" ] || fail "no offset file $dir/offset"
[ -r "$dir/offset" ] || fail "cannot read $dir/offset"
t=
IFS= read -r t < "$dir/offset" || [ -n "$t" ] || fail "$dir/offset is empty"
t=${t%"$(printf '\r')"}
case $t in
  [+-]*) case ${t#?} in ''|*[!0-9]*) fail "$dir/offset is not <sign><seconds> (e.g. -108000000)" ;; esac ;;
  *) fail "$dir/offset is not <sign><seconds> (e.g. -108000000)" ;;
esac
if [ -n "${LD_PRELOAD:-}" ]; then
  [ -r "$LD_PRELOAD" ] || fail "cannot read $LD_PRELOAD (the clock library)"
  [ "${FAKETIME_TIMESTAMP_FILE:-}" = "$dir/offset" ] || fail "FAKETIME_TIMESTAMP_FILE is not $dir/offset"
fi
[ $# -gt 0 ] || exit 0
exec "$@"
