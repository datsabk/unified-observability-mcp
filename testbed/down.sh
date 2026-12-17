#!/usr/bin/env bash
# Tear down the test bed: the kind cluster, the Compose stack and its volumes, and generated state.
set -euo pipefail
TB="$(cd "$(dirname "$0")" && pwd)"
CLUSTER="${CLUSTER:-uomcp-testbed}"
# Docker Compose 2.24+ is needed (include, !override, !reset); use whichever binary is new enough.
compose_cmd() {
  local c v major minor
  for c in "docker compose" "docker-compose"; do
    # shellcheck disable=SC2086 # $c is intentionally split into command and subcommand
    v=$($c version --short 2>/dev/null) || continue
    v=${v#v}; major=${v%%.*}; minor=${v#*.}; minor=${minor%%.*}
    if (( major > 2 || (major == 2 && minor >= 24) )); then echo "$c"; return 0; fi
  done
  return 1
}

if [ -f "$TB/.signoz/compose.yaml" ]; then
  read -ra COMPOSE <<<"$(compose_cmd)" || true
  [ ${#COMPOSE[@]} -gt 0 ] && "${COMPOSE[@]}" -f "$TB/compose.yaml" down -v --remove-orphans
fi
kind delete cluster --name "$CLUSTER" 2>/dev/null || true
rm -rf "$TB/.state" "$TB/.signoz"
echo "test bed removed"
