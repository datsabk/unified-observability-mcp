#!/usr/bin/env bash
# Exercise on-demand provisioning of the open-source sub-MCPs (Prometheus, Grafana, SigNoz) through
# the unified MCP, against the live test bed started by testbed/up.sh. For each provider it measures
# the cold start, calls a real read tool, then waits for scale-to-zero and times a warm wake.
set -euo pipefail

TB="$(cd "$(dirname "$0")" && pwd)"
NS="${NS:-observability-mcp}"
RELEASE="${RELEASE:-uomcp}"
FULLNAME="$RELEASE-unified-observability-mcp"
PORT="${PORT:-13000}"
URL="http://127.0.0.1:$PORT/mcp"
IDLE_TIMEOUT="${IDLE_TIMEOUT:-120}"
TOKEN="$(cat "$TB/.state/mcp-token")"
PF_PID=""
SID=""
FAILURES=0
declare -A COLD WARM TOOLS RESULT

log() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
ok() { printf '  \033[32mOK\033[0m %s\n' "$*"; }
bad() { printf '  \033[31mFAIL\033[0m %s\n' "$*"; FAILURES=$((FAILURES + 1)); }

cleanup() { [ -n "$PF_PID" ] && kill "$PF_PID" 2>/dev/null || true; }
trap cleanup EXIT
kubectl -n "$NS" port-forward "svc/$FULLNAME" "$PORT:3000" >/dev/null 2>&1 &
PF_PID=$!
for _ in $(seq 1 30); do curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && break; sleep 1; done

hdrs=(-H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H 'mcp-protocol-version: 2025-06-18')
init() {
  local h; h=$(mktemp)
  curl -sS -D "$h" -o /dev/null -X POST "$URL" "${hdrs[@]}" \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"testbed","version":"1"}}}'
  SID=$(awk -F': ' 'tolower($1)=="mcp-session-id"{print $2}' "$h" | tr -d '\r')
  [ -n "$SID" ] || { echo "initialize failed" >&2; exit 1; }
  curl -sS -o /dev/null -X POST "$URL" "${hdrs[@]}" -H "mcp-session-id: $SID" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
}
# tool <name> <json-args>: prints the text content of the result
tool() {
  curl -sS -m 300 -X POST "$URL" "${hdrs[@]}" -H "mcp-session-id: $SID" \
    -d "$(jq -nc --arg n "$1" --argjson a "${2:-{\}}" '{jsonrpc:"2.0",id:2,method:"tools/call",params:{name:$n,arguments:$a}}')" \
    | sed -n 's/^data: //p' | head -n1 | jq -r '[.result.content[]? | select(.type=="text") | .text] | join("\n")'
}
# Call a tool until the provider has started (first wake includes the image pull). Prints seconds taken.
until_started() {
  local start=$SECONDS out
  while :; do
    out=$(tool "$@")
    grep -qi "still starting" <<<"$out" || break
    (( SECONDS - start > 600 )) && { echo "timeout"; return 1; }
    sleep 3
  done
  printf '%s' "$out" > "$TB/.state/last-output"
  echo $((SECONDS - start))
}
replicas() { kubectl -n "$NS" get deploy "submcp-$1" -o jsonpath='{.spec.replicas}/{.status.readyReplicas}' 2>/dev/null || echo absent; }

init

log "Providers before first use (provisioned lazily, scaled to zero)"
tool list_active_providers '{}' | jq -r '.providers[] | "  \(.id)\t\(.status)\t\(.replicas.desired // "-")/\(.replicas.ready // "-")"'

declare -A CALL=(
  [prometheus]='execute_query|{"query":"sum by (route) (rate(http_requests_total[5m]))"}|/checkout'
  [grafana]='list_datasources|{}|Prometheus'
  [signoz]='signoz_list_services|{}|checkout-service'
)

for p in prometheus grafana signoz; do
  log "$p: cold start"
  echo "  deployment before: $(replicas "$p")"
  if ! COLD[$p]=$(until_started discover_provider_tools "$(jq -nc --arg p "$p" '{provider_id:$p}')"); then
    bad "$p did not start within 10 minutes"; continue
  fi
  out=$(cat "$TB/.state/last-output")
  if grep -qE '<untrusted-data-[0-9a-f]{16} ' <<<"$out"; then
    TOOLS[$p]=$(sed -n '/^\[/,/^\]/p' <<<"$out" | jq 'length' 2>/dev/null || echo "?")
    ok "started in ${COLD[$p]}s, ${TOOLS[$p]} tools, deployment now $(replicas "$p")"
  else
    bad "$p discovery failed: $(head -c 400 <<<"$out")"; continue
  fi

  IFS='|' read -r name args expect <<<"${CALL[$p]}"
  result=""
  for _ in 1 2 3 4 5 6; do # SigNoz needs a minute or two of ingested data
    result=$(tool invoke_provider_tool "$(jq -nc --arg p "$p" --arg t "$name" --argjson a "$args" '{provider_id:$p,tool_name:$t,arguments:$a}')")
    grep -q -- "$expect" <<<"$result" && break
    sleep 20
  done
  if grep -q -- "$expect" <<<"$result"; then
    RESULT[$p]="ok"; ok "$name returned live data (found \"$expect\")"
  else
    RESULT[$p]="no data"; bad "$name did not return \"$expect\": $(head -c 600 <<<"$result")"
  fi
done

log "Sub-MCPs reject callers without their provider token"
code=$(kubectl -n "$NS" run "uomcp-probe-$RANDOM" --rm -i --restart=Never --quiet --image=curlimages/curl:8.17.0 \
  --overrides='{"spec":{"securityContext":{"runAsNonRoot":true,"runAsUser":100,"seccompProfile":{"type":"RuntimeDefault"}},"containers":[{"name":"probe","image":"curlimages/curl:8.17.0","args":["-s","-o","/dev/null","-w","%{http_code}","-m","5","-X","POST","-H","Content-Type: application/json","-H","Accept: application/json, text/event-stream","-d","{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"clientInfo\":{\"name\":\"probe\",\"version\":\"1\"}}}","http://submcp-grafana:8000/mcp"],"securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}}}]}}' 2>/dev/null || true)
case "$code" in
  401|403) ok "grafana sub-MCP answered $code to a caller without the token" ;;
  000|"") ok "grafana sub-MCP unreachable from another pod (NetworkPolicy enforced)" ;;
  *) bad "grafana sub-MCP answered $code to an unauthenticated caller" ;;
esac

log "Scale to zero after ${IDLE_TIMEOUT}s idle"
deadline=$((SECONDS + IDLE_TIMEOUT + 180))
while (( SECONDS < deadline )); do
  states=$(for p in prometheus grafana signoz; do replicas "$p"; done | tr '\n' ' ')
  [[ "$states" =~ ^(0/[[:space:]]*){3}$ ]] && break
  sleep 10
done
for p in prometheus grafana signoz; do
  [[ "$(replicas "$p")" == 0/* ]] && ok "$p scaled to zero" || bad "$p still at $(replicas "$p")"
done

log "Warm wake (image already on the node)"
init # the previous session may have expired while waiting
for p in prometheus grafana signoz; do
  if WARM[$p]=$(until_started discover_provider_tools "$(jq -nc --arg p "$p" '{provider_id:$p}')"); then
    ok "$p woke in ${WARM[$p]}s"
  else
    bad "$p did not wake again"
  fi
done

log "Summary"
printf '  %-11s %-12s %-10s %-7s %s\n' provider "cold start" "warm wake" tools "read call"
for p in prometheus grafana signoz; do
  printf '  %-11s %-12s %-10s %-7s %s\n' "$p" "${COLD[$p]:-?}s" "${WARM[$p]:-?}s" "${TOOLS[$p]:-?}" "${RESULT[$p]:-?}"
done
[ "$FAILURES" -eq 0 ] && echo "all checks passed" || { echo "$FAILURES check(s) failed"; exit 1; }
