#!/usr/bin/env bash
# A second install on the same server (customer config "instance: <name>", e.g. a demo plant next to the demo): this
# sets the instance's Compose project and folders (deploy/config.ts instancePaths), so nobody types them by hand and
# nothing reaches the main install. apply.ts refuses an instance's config without exactly these settings.
# Usage: deploy/instance.sh <name> apply <bundle.tar>           first apply and upgrades (signed bundle, as apply.sh)
#        deploy/instance.sh <name> backup base|copy|check      deploy/backup.sh for the instance (cron lines: README)
#        deploy/instance.sh <name> compose <args>              docker compose on the instance (ps, logs, exec ...)
#        deploy/instance.sh <name> clock init|show|set|advance  its simulated clock (deploy/sim-clock.sh)
# A short command for it: printf '#!/bin/sh\nexec /opt/medhanta/current/deploy/instance.sh plant "$@"\n' > /usr/local/sbin/medhanta-plant
# The instance's own release (/opt/medhanta-<name>/current) runs each command once it exists; before the first apply,
# the release this script is in.
set -euo pipefail
name=${1:?usage: deploy/instance.sh <name> apply|backup|compose|clock ...} cmd=${2:?usage: deploy/instance.sh <name> apply|backup|compose|clock ...}
shift 2
[[ "$name" =~ ^[a-z][a-z0-9]*$ ]] || { echo "instance: \"$name\" is not an instance name (lower case letters and digits)" >&2; exit 2; }
export COMPOSE_PROJECT_NAME=medhanta-$name MEDHANTA_STATE=/var/lib/medhanta-$name/state MEDHANTA_ARCHIVE=/var/lib/medhanta-$name/archive
export MEDHANTA_HOME=/opt/medhanta-$name MEDHANTA_CLOCK=/var/lib/medhanta-$name/clock
rel=$MEDHANTA_HOME/current
[ -d "$rel/deploy" ] || rel=$(cd "$(dirname "$0")/.." && pwd)
case "$cmd" in
  apply) exec "$rel/deploy/apply.sh" "$@" ;;
  backup) exec "$rel/deploy/backup.sh" "$@" ;;
  compose) cd "$rel/deploy" && exec docker compose "$@" ;;   # deploy/.env (written by apply) names the instance's files
  clock) exec "$rel/deploy/sim-clock.sh" "$@" ;;
  *) echo "instance: unknown command \"$cmd\" (apply, backup, compose, clock)" >&2; exit 2 ;;
esac
