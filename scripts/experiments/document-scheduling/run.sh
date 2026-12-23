#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(git rev-parse --show-toplevel)
base=c1fc7fecec5c7b8f449e0aa9b71412e0370b3116
scratch=$(mktemp -d)
pg=
redis=
cleanup() {
  if [[ -n $pg ]]; then docker rm -f "$pg" >/dev/null || true; fi
  if [[ -n $redis ]]; then docker rm -f "$redis" >/dev/null || true; fi
  rm -rf "$scratch"
}
trap cleanup EXIT
cd "$root"
git archive "$base" package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc apps/iam-backend packages | tar -x -C "$scratch"
cd "$scratch"
pnpm --filter '@iam/backend...' install --prefer-offline --frozen-lockfile --ignore-scripts
cd apps/iam-backend
ln -s "$root/apps/iam-backend/node_modules/pg-boss" node_modules/pg-boss
cp "$here/probe.mjs" .
export TZ=UTC
PGPASSWORD=$(cat /proc/sys/kernel/random/uuid)
export PGPASSWORD
pg=$(docker run -d --rm --cpus=2 --memory=1g -p 127.0.0.1::5432 -e POSTGRES_PASSWORD="$PGPASSWORD" postgres:18.4-alpine)
redis=$(docker run -d --rm --cpus=1 --memory=256m -p 127.0.0.1::6379 redis:8.8.0-alpine)
PGPORT=$(docker port "$pg" 5432/tcp | cut -d: -f2)
REDIS_PORT=$(docker port "$redis" 6379/tcp | cut -d: -f2)
timeout 45 bash -c 'until docker exec "$1" pg_isready -q -h 127.0.0.1 -U postgres; do sleep 0.25; done' _ "$pg"
for mode in bull boss two zero; do
  docker exec "$pg" createdb -U postgres "probe_$mode"
  if [[ $mode == boss ]]; then git apply "$here/projection.patch"; fi
  if [[ $mode == two ]]; then git apply "$here/two-tables.patch"; fi
  if [[ $mode == zero ]]; then git apply "$here/zero-tables.patch"; fi
  timeout 90 bun probe.mjs "$mode" "$PGPORT" "$REDIS_PORT"
done
