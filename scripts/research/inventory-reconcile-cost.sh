#!/usr/bin/env bash
# Research harness for issue #2098: cost of reconcileBalances on a synthetic ledger.
# Starts ONE throwaway postgres:18.7 container, runs the TS measurement against it,
# and removes only that container on exit. Run under the local CI wrapper, e.g.
#   ci-lokal --kunci k2098 -- scripts/research/inventory-reconcile-cost.sh 100000 2000 5
# Args: ROWS KEYS_PER_LOCATION LOCATIONS
set -euo pipefail
ROWS="${1:-10000}"; KEYS="${2:-1000}"; LOCS="${3:-5}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="awcms-research-2098-$$"
PORT="$(( 20000 + RANDOM % 20000 ))"
LABEL=()
if [ -n "${CI_LOKAL_RUN_ID:-}" ]; then LABEL=(--label "ci-lokal.run=${CI_LOKAL_RUN_ID}"); fi
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run -d --name "$NAME" --cpus=2 "${LABEL[@]}" \
  -e POSTGRES_USER=awcms -e POSTGRES_PASSWORD=research_pw -e POSTGRES_DB=awcms \
  -p "127.0.0.1:${PORT}:5432" \
  postgres:18.7@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328 >/dev/null
for _ in $(seq 1 40); do
  docker exec "$NAME" pg_isready -U awcms -d awcms -h 127.0.0.1 >/dev/null 2>&1 && break
  sleep 0.5
done
sleep 1
# Passed as arguments, not environment: these are throwaway research
# parameters, not deployment configuration.
bun "$HERE/inventory-reconcile-cost.ts" \
  "postgres://awcms:research_pw@127.0.0.1:${PORT}/awcms" \
  "postgres://awcms_app:research_app_pw@127.0.0.1:${PORT}/awcms" \
  "$ROWS" "$KEYS" "$LOCS"
