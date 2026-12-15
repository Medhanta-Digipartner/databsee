#!/usr/bin/env bash
# Applies a customer config on its server. The same script for online sites (GitHub Actions copies the bundle over
# SSH and runs it) and offline sites (the bundle is carried in).
# Usage: /opt/medhanta/current/deploy/apply.sh <customer>-<version>-<commit>.tar   (signature next to it, .tar.sig)
#        MEDHANTA_UNSIGNED=1 deploy/apply.sh customers/<name>.yaml                   (development only)
# Bundle: the signature is checked first (deploy/verify-bundle.sh), then the release is unpacked to
# /opt/medhanta/releases/, its images loaded, its config applied, and /opt/medhanta/current points to it.
# Fast lane (D-223, docs/fast-lane.md): a bundle with lane.json changes one product only; see deploy/lane.ts.
# Config: decrypt the secrets (age, D-12), then deploy/apply.ts (databases, migrations with data checks, permissions, logins,
# links, containers, health and backup checks, rollback to the previous config on failure).
# Needs: Docker Compose, Node 22, age, rclone, the server's age key and /etc/medhanta/allowed_signers (README).
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
export MEDHANTA_STATE=${MEDHANTA_STATE:-/var/lib/medhanta/state}
mkdir -p "$MEDHANTA_STATE" && chmod 700 "$MEDHANTA_STATE"
export MEDHANTA_HOME=${MEDHANTA_HOME:-/opt/medhanta}   # an instance has its own (deploy/instance.sh); apply.ts checks it
home=$MEDHANTA_HOME
if [ -z "${MEDHANTA_LOCKED:-}" ]; then   # one apply at a time on a server
  exec 8>"$MEDHANTA_STATE/apply.lock"; flock -n 8 || { echo "apply: another apply is running" >&2; exit 1; }
  export MEDHANTA_LOCKED=1
fi

if [[ "${1:?usage: apply.sh <bundle.tar> | customers/<name>.yaml}" == *.tar ]]; then
  # Work on a root-only copy, so the file cannot be swapped between the check and the unpacking.
  tmp=$(mktemp -d "$MEDHANTA_STATE/bundle.XXXXXX") && trap 'rm -rf "$tmp"' EXIT
  name=$(basename "$1" .tar) customer=${name%%-*}
  cp "$1" "$tmp/$name.tar" && cp "$1.sig" "$tmp/$name.tar.sig"
  "$here/deploy/verify-bundle.sh" "$tmp/$name.tar"
  if [ -f "$MEDHANTA_STATE/applied.yaml" ] && ! grep -qx "customer: $customer" "$MEDHANTA_STATE/applied.yaml"; then
    echo "apply: bundle is for customer $customer, this server runs another customer" >&2; exit 1
  fi
  dest=$home/releases/$name && mkdir -p "$home/releases"
  mkdir -p "$tmp/release" && tar -xf "$tmp/$name.tar" -C "$tmp/release"
  unset MEDHANTA_LANE   # only a lane.json inside the signed bundle makes a fast-lane apply (D-223)
  if [ -f "$tmp/release/lane.json" ]; then
    # D-223 fast lane: no platform image in the bundle (same tree as the version the server runs, apart from one pin);
    # "static": the product's new image is its old one with the bundle's web files laid on it. apply.ts checks the rest.
    version=${name#*-} && version=${version%-*}
    eval "$("$tmp/release/node_modules/.bin/tsx" "$tmp/release/deploy/lane.ts" --shell "$tmp/release/lane.json")"
    docker image inspect "medhanta/platform:$lane_base" >/dev/null 2>&1 ||
      { echo "apply: fast lane from $lane_base, but this server has no platform image $lane_base: apply the full bundle" >&2; exit 1; }
    docker tag "medhanta/platform:$lane_base" "medhanta/platform:$version"
    if [ "$lane_kind" = static ]; then
      docker image inspect "medhanta/$lane_product:$lane_from" >/dev/null 2>&1 ||
        { echo "apply: no image medhanta/$lane_product:$lane_from to lay the web files on: apply the full bundle" >&2; exit 1; }
      user=$(docker image inspect -f '{{.Config.User}}' "medhanta/$lane_product:$lane_from")
      { echo "FROM medhanta/$lane_product:$lane_from"; echo "USER root"; echo "COPY . $lane_webroot/"
        [ "$lane_nrm" = 0 ] || echo "RUN $lane_rm"; [ -z "$user" ] || echo "USER $user"; } > "$tmp/Dockerfile.static"
      docker build -q --pull=false -t "medhanta/$lane_product:$lane_to" -f "$tmp/Dockerfile.static" "$tmp/release/static" >/dev/null
      echo "apply: static lane: medhanta/$lane_product:$lane_to = $lane_from + the bundle's files in $lane_webroot"
    fi
    export MEDHANTA_LANE=$dest/lane.json
  fi
  [ ! -f "$tmp/release/images.tar.gz" ] || docker load -i "$tmp/release/images.tar.gz"
  rm -rf "$dest.old" && { [ ! -e "$dest" ] || mv "$dest" "$dest.old"; } && mv "$tmp/release" "$dest" && rm -rf "$dest.old"
  MEDHANTA_FROM_BUNDLE=1 "$dest/deploy/apply.sh" "$dest/customers/$customer.yaml"
  ln -sfn "$dest" "$home/current"
  exit 0
fi

# A config is applied only from a verified bundle; MEDHANTA_UNSIGNED=1 is for development (sudo drops both variables,
# so the deploy user cannot skip the signature).
[ -n "${MEDHANTA_FROM_BUNDLE:-}${MEDHANTA_UNSIGNED:-}" ] || { echo "apply: give a signed bundle, not a config file" >&2; exit 1; }
config=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
cd "$here"
secrets=$MEDHANTA_STATE/secrets.yaml
trap 'rm -f "$secrets"' EXIT
age -d -i "${AGE_KEY_FILE:-/etc/medhanta/age.key}" -o "$secrets" "${config%.yaml}.secrets.yaml.age"
# PGPORT: the config's db_port unless given here (apply.ts, D-18).
export PGHOST=${PGHOST:-127.0.0.1} PGUSER=${PGUSER:-postgres}
node_modules/.bin/tsx deploy/apply.ts "$config" "$secrets"
