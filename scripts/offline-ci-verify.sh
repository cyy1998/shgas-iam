#!/bin/sh
set -eu

deps_hash="$(node scripts/deps-hash-12.mjs)"
base="${REGISTRY}/${IMAGE_NAMESPACE}/shgas-iam-build:${deps_hash}"
# The internal HTTP registry needs --insecure for manifest inspection.
docker manifest inspect --insecure "$base" >/dev/null
docker run --rm --network=none \
  -u "$(id -u):$(id -g)" -e HOME=/tmp -e CI=true \
  -v "$PWD:/src" -w /src "$base" \
  sh -ec 'pnpm install --offline --frozen-lockfile && pnpm check && pnpm test:unit && pnpm build'

if [ -n "${GITHUB_ENV:-}" ]; then
  printf 'BUILD_BASE=%s\n' "$base" >> "$GITHUB_ENV"
fi
