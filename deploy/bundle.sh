#!/usr/bin/env bash
# Builds the bundle for one customer (run by GitHub Actions, .github/workflows/apply.yml). It is signed afterwards, in
# a step of its own that alone holds the signing key (MED-07): nothing installed or built here ever sees the key.
# Contents: the platform release named in the config (git tag v<version>) with its node_modules, its images
# (docker save), and the customer's config and encrypted secrets from the current commit.
# Usage: deploy/bundle.sh customers/<name>.yaml <out dir>     (prints the bundle's path; sign it with deploy/sign-bundle.sh)
set -euo pipefail
config=${1:?config} out=${2:?out dir}
customer=$(basename "$config" .yaml) version=$(yq -r .version "$config")
name=$customer-$version-$(git rev-parse --short HEAD)
work=$(mktemp -d) && trap 'rm -rf "$work"' EXIT
git archive "v$version" | tar -x -C "$work"
rm -rf "$work/customers" && mkdir "$work/customers" && cp "$config" "${config%.yaml}.secrets.yaml.age" "$work/customers/"
(cd "$work" && npm ci --ignore-scripts --no-audit --no-fund >/dev/null)   # MED-07: no install scripts run
docker build -q -t "medhanta/platform:$version" "$work" >/dev/null
# Products kept in their own repo (D-29): image built at the pinned commit, migrations copied to db/<product>.
# A private repo is read with PRODUCT_SOURCE_TOKEN (GitHub Actions secret).
products=""
# smoke: a worker image that is missing a module (the Historian's D-184 / D-185) fails the bundle, not the install.
smoke() {   # <image> <python statement>
  docker run --rm --network none --entrypoint python "$1" -c "$2" >/dev/null || { echo "image smoke test failed: $1" >&2; exit 1; }
}
# serves: the worker starts with its own command and answers /health within 3 minutes (no network).
serves() {   # <image>
  local c ok=""; c=$(docker run -d --network none "$1")
  for _ in $(seq 1 90); do
    docker exec "$c" python -c "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/health', timeout=2)" >/dev/null 2>&1 && { ok=1; break; }
    sleep 2
  done
  docker rm -f "$c" >/dev/null
  [ -n "$ok" ] || { echo "image smoke test failed: $1 does not answer /health" >&2; exit 1; }
}
# A product's worker images, built at its commit from its checked-out repo in <src>:
# ml/Dockerfile (context ml/) as medhanta/<p>-ml (Operations', the Historian's ML worker): it must start and answer /health;
# edge/Dockerfile (repo root as context) as medhanta/<p>-edge (the Historian's collector): its modules must import.
workers() {   # <product> <commit> <src>
  local p=$1 commit=$2 src=$3
  case " $products " in *" medhanta/$p-ml:$commit "*|*" medhanta/$p-edge:$commit "*) return;; esac   # built already
  if [ -f "$src/ml/Dockerfile" ]; then
    docker build -q -t "medhanta/$p-ml:$commit" "$src/ml" >/dev/null
    serves "medhanta/$p-ml:$commit"
    products="$products medhanta/$p-ml:$commit"
  fi
  if [ -f "$src/edge/Dockerfile" ]; then
    docker build -q -f "$src/edge/Dockerfile" -t "medhanta/$p-edge:$commit" "$src" >/dev/null
    smoke "medhanta/$p-edge:$commit" "import edge.collector, edge.modbus, edge.sparkplug, edge.seed, sim.serve"
    products="$products medhanta/$p-edge:$commit"
  fi
}
fetch_src() {   # <repo> <commit> <dir>
  mkdir -p "$3" && git -C "$3" init -q
  auth=() && [ -n "${PRODUCT_SOURCE_TOKEN:-}" ] &&
    auth=(-c "http.extraHeader=Authorization: Basic $(printf 'x-access-token:%s' "$PRODUCT_SOURCE_TOKEN" | base64 -w0)")
  git -C "$3" "${auth[@]}" fetch -q --depth 1 "$1" "$2" && git -C "$3" checkout -q FETCH_HEAD
}
for p in $(yq -r '.licences[]' "$config"); do
  m="$work/apps/$p/manifest.json"
  repo=$(jq -r '.source.repo // empty' "$m") commit=$(jq -r '.source.commit // empty' "$m")
  [ -n "$repo" ] || continue
  src="$work/src/$p" && fetch_src "$repo" "$commit" "$src"
  # Its Dockerfile: ops/Dockerfile, or the manifest's source.dockerfile (a second product from the same repo).
  docker build -q -f "$src/$(jq -r '.source.dockerfile // "ops/Dockerfile"' "$m")" -t "medhanta/$p:$commit" "$src" >/dev/null
  workers "$p" "$commit" "$src"
  # A product that migrates itself (manifest "migrate": {"command": [...]}: TrueBatch Tablets Packing) brings its
  # migrations in its image.
  if [ "$(jq -r 'has("migrate")' "$m")" = false ]; then rm -rf "$work/db/$p" && cp -r "$src/db/migrations" "$work/db/$p"; fi
  rm -rf "$src"
  products="$products medhanta/$p:$commit"
done
# A product that runs another product's workers (manifest "workers_from": the Logbook runs the Historian's ML worker and
# collector when sold alone, Logbook D-101): those images at that product's pin, also when it is not licensed.
for p in $(yq -r '.licences[]' "$config"); do
  q=$(jq -r '.workers_from // empty' "$work/apps/$p/manifest.json"); [ -n "$q" ] || continue
  mq="$work/apps/$q/manifest.json" && src="$work/src/w-$q"
  fetch_src "$(jq -r .source.repo "$mq")" "$(jq -r .source.commit "$mq")" "$src"
  workers "$q" "$(jq -r .source.commit "$mq")" "$src"; rm -rf "$src"
done
rm -rf "$work/src"
others=$(grep -o 'image: [a-z]*:[0-9.]*$' "$work/deploy/compose.yml" | cut -d' ' -f2)   # pinned in compose.yml
for i in $others; do docker pull -q "$i" >/dev/null; done
docker save "medhanta/platform:$version" $products $others | gzip > "$work/images.tar.gz"
mkdir -p "$out" && tar -C "$work" -cf "$out/$name.tar" .
echo "$out/$name.tar"
