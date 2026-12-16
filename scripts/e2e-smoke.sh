#!/usr/bin/env bash
# End-to-end smoke test against a real cluster (used by CI on kind).
# Prerequisite: the chart is installed with the demo provider enabled, e.g.
#   helm install uomcp charts/unified-observability-mcp -n observability-mcp --create-namespace \
#     --set providers.demo.enabled=true \
#     --set config.kubernetes.idleTimeoutSeconds=60 --set config.kubernetes.reaperIntervalSeconds=5
set -euo pipefail

NS=${NS:-observability-mcp}
RELEASE=${RELEASE:-uomcp}
FULLNAME=${FULLNAME:-${RELEASE}-unified-observability-mcp}
PORT=${PORT:-13000}
URL="http://127.0.0.1:${PORT}/mcp"
PF_PID=""

log() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() {
  printf '\033[31mFAIL: %s\033[0m\n' "$*" >&2
  [ -n "${GITHUB_ACTIONS:-}" ] && printf '::error title=e2e smoke::%s\n' "$(printf '%s' "$*" | head -c 3000 | sed -e 's/%/%25/g' | awk 'BEGIN{ORS="%0A"} {print}')"
  exit 1
}

port_forward() {
  [ -n "$PF_PID" ] && kill "$PF_PID" 2>/dev/null || true
  kubectl -n "$NS" port-forward "svc/${FULLNAME}" "${PORT}:3000" >/tmp/uomcp-pf.log 2>&1 &
  PF_PID=$!
  for _ in $(seq 1 30); do curl -fsS "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1 && return 0; sleep 1; done
  cat /tmp/uomcp-pf.log; fail "port-forward did not become ready"
}
trap '[ -n "$PF_PID" ] && kill "$PF_PID" 2>/dev/null || true' EXIT

secret_key() { kubectl -n "$NS" get secret "${FULLNAME}-auth" -o "jsonpath={.data.$1}" | base64 -d | head -n1; }
MCP_TOKEN=$(secret_key mcp-tokens)
ADMIN_TOKEN=$(secret_key admin-tokens)
[ ${#MCP_TOKEN} -ge 32 ] || fail "generated MCP token missing or too short"

# POST a JSON-RPC message; prints the JSON-RPC response (from SSE or JSON body).
SID=""
rpc() {
  local body
  body=$(jq -nc --arg m "$1" --argjson p "${2:-{\}}" '{jsonrpc:"2.0",id:1,method:$m,params:$p}')
  curl -sS -X POST "$URL" \
    -H "Authorization: Bearer ${TOKEN:-$MCP_TOKEN}" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' -H 'mcp-protocol-version: 2025-06-18' \
    ${SID:+-H "mcp-session-id: $SID"} -d "$body" | sed -n 's/^data: //p' | head -n1
}
tool() { rpc tools/call "$(jq -nc --arg n "$1" --argjson a "${2:-{\}}" '{name:$n,arguments:$a}')"; }
tool_text() { tool "$@" | jq -r '[.result.content[]? | select(.type=="text") | .text] | join("\n")'; }

# Retry a tool call while the provider reports it is still starting.
tool_text_retry() {
  local out
  for _ in $(seq 1 30); do
    out=$(tool_text "$@")
    if ! grep -qi "still starting" <<<"$out"; then printf '%s' "$out"; return 0; fi
    echo "  provider starting, retrying..." >&2; sleep 5
  done
  printf '%s' "$out"; return 1
}

initialize() {
  local headers
  headers=$(mktemp)
  curl -sS -D "$headers" -o /dev/null -X POST "$URL" \
    -H "Authorization: Bearer $MCP_TOKEN" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"e2e","version":"1"}}}'
  SID=$(awk -F': ' 'tolower($1)=="mcp-session-id"{print $2}' "$headers" | tr -d '\r')
  [ -n "$SID" ] || fail "initialize returned no session id"
  curl -sS -o /dev/null -X POST "$URL" -H "Authorization: Bearer $MCP_TOKEN" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' -H "mcp-session-id: $SID" -H 'mcp-protocol-version: 2025-06-18' \
    -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
}

replicas() { kubectl -n "$NS" get deploy submcp-demo -o jsonpath='{.spec.replicas}/{.status.readyReplicas}' 2>/dev/null || echo "absent"; }

port_forward

log "unauthenticated requests are rejected"
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL" -H 'Content-Type: application/json' -d '{}')
[ "$code" = 401 ] || fail "expected 401 without token, got $code"

log "initialize an MCP session"
initialize
echo "session: $SID"
tools=$(rpc tools/list | jq -r '[.result.tools[].name] | sort | join(",")')
[ "$tools" = "discover_provider_tools,invoke_provider_tool,list_active_providers,save_incident_note,search_incident_memory" ] || fail "unexpected tools: $tools"

log "demo provider is provisioned lazily (0 replicas)"
status=$(tool_text list_active_providers '{"signal":"demo"}' | jq -r '.providers[0].status')
echo "status: $status, deployment: $(replicas)"
[ "$status" = asleep ] || fail "expected demo to be asleep, got $status"

log "discover tools (wakes the pod)"
out=$(tool_text_retry discover_provider_tools '{"provider_id":"demo"}') || fail "demo did not wake: $out"
grep -q sample_logs <<<"$out" || fail "sample_logs not discovered: $out"
echo "deployment: $(replicas)"

log "invoke a tool; output is wrapped as untrusted data"
out=$(tool_text_retry invoke_provider_tool '{"provider_id":"demo","tool_name":"sample_logs","arguments":{"service":"cart"}}')
grep -q '<untrusted-data source="provider:demo"' <<<"$out" || fail "output not wrapped: $out"
grep -q 'db pool exhausted' <<<"$out" || fail "unexpected output: $out"

log "incident memory round trip"
grep -q "Saved incident note" <<<"$(tool_text save_incident_note '{"service":"cart","title":"db-pool exhausted on cart","symptoms":"p99 latency","root_cause":"connection leak","resolution":"close conns","tags":["db-pool"]}')" || fail "save failed"
grep -q "db-pool exhausted on cart" <<<"$(tool_text search_incident_memory '{"query":"db-pool"}')" || fail "search failed"

log "control API requires the admin token"
code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/api/providers" -H "Authorization: Bearer $MCP_TOKEN")
[ "$code" = 403 ] || fail "expected 403 for client token on /api, got $code"
curl -fsS "http://127.0.0.1:${PORT}/api/providers" -H "Authorization: Bearer $ADMIN_TOKEN" | jq -e '.providers[] | select(.id=="demo" and .status=="ready")' >/dev/null || fail "demo not ready in /api/providers"
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:${PORT}/api/providers/demo/enable" -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' -d '{"k8s":{"image":"evil"}}')
[ "$code" = 400 ] || fail "provider definitions in the body must be rejected, got $code"

log "RBAC: the orchestrator cannot read Secrets or touch other Deployments"
SA="system:serviceaccount:${NS}:${FULLNAME}"
[ "$(kubectl auth can-i get secrets -n "$NS" --as "$SA")" = no ] || fail "orchestrator can read secrets"
[ "$(kubectl auth can-i patch deployments/${FULLNAME} -n "$NS" --as "$SA")" = no ] || fail "orchestrator can patch arbitrary deployments"
[ "$(kubectl auth can-i patch deployments/submcp-demo -n "$NS" --as "$SA")" = yes ] || fail "orchestrator cannot manage submcp-demo"
[ "$(kubectl auth can-i create pods -n "$NS" --as "$SA")" = no ] || fail "orchestrator can create pods"
[ "$(kubectl auth can-i create deployments -n "$NS" --as "$SA")" = no ] || fail "orchestrator can create arbitrary deployments"

log "sub-MCP pods are hardened"
kubectl -n "$NS" get deploy submcp-demo -o json | jq -e '.spec.template.spec.automountServiceAccountToken == false and .spec.template.spec.containers[0].securityContext.allowPrivilegeEscalation == false' >/dev/null || fail "sub-MCP pod not hardened"

log "idle sub-MCP scales to zero (idleTimeoutSeconds=60)"
for _ in $(seq 1 40); do [ "$(replicas)" = "0/" ] && break; sleep 5; done
echo "deployment: $(replicas)"
[ "$(replicas)" = "0/" ] || fail "demo did not scale to zero"

log "next call wakes it again (stale session is replaced transparently)"
out=$(tool_text_retry invoke_provider_tool '{"provider_id":"demo","tool_name":"echo","arguments":{"text":"back again"}}') || fail "wake after scale-to-zero failed: $out"
grep -q "back again" <<<"$out" || fail "unexpected output after wake: $out"

log "state and memory survive an orchestrator restart"
kubectl -n "$NS" rollout restart "deploy/${FULLNAME}"
kubectl -n "$NS" rollout status "deploy/${FULLNAME}" --timeout=180s
port_forward
initialize
grep -q "db-pool exhausted on cart" <<<"$(tool_text search_incident_memory '{"query":"db-pool"}')" || fail "memory lost after restart"

log "all smoke checks passed"
