#!/usr/bin/env bash
# Bring up the local test bed:
#   1. a kind cluster (the orchestrator provisions sub-MCP pods there on demand);
#   2. Docker Compose: sample app -> OTel Collector -> SigNoz, plus Prometheus and Grafana;
#   3. read-only credentials for Grafana (service account token) and SigNoz (service account API key);
#   4. the orchestrator, built from this checkout, installed with Helm, with the grafana,
#      prometheus, signoz and demo providers enabled;
#   5. optionally the hosted Datadog and Sentry MCPs, with the sample app's telemetry sent there too.
#      Export their variables first, for example: set -a; . ~/datadog.env; . ~/sentry.env; set +a
#        Datadog: DD_SITE (default datadoghq.com), and DD_ACCESS_TOKEN (personal or service access
#                 token) or DD_API_KEY + DD_APP_KEY. DD_API_KEY also sends the app's telemetry to Datadog.
#        Sentry:  SENTRY_AUTH_TOKEN (user auth token), SENTRY_DSN (the app's errors go to that project),
#                 and SENTRY_ORG + SENTRY_PROJECT (used by provisioning-test.sh to find those errors).
# Re-running it is safe. Needs: docker with Compose 2.24+ (plugin or docker-compose), kind, kubectl, helm, jq, curl.
set -euo pipefail

TB="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$TB/.." && pwd)"
CLUSTER="${CLUSTER:-uomcp-testbed}"
NS="${NS:-observability-mcp}"
RELEASE="${RELEASE:-uomcp}"
IMAGE="${IMAGE:-uomcp:testbed}"           # set USE_PUBLISHED_IMAGE=1 to use the Docker Hub release instead
FOUNDRY_REF="${FOUNDRY_REF:-v0.5.0}"      # SigNoz Foundry release whose rendered compose files are used
GRAFANA_ADMIN_PASSWORD="${GRAFANA_ADMIN_PASSWORD:-testbed-admin}"
SIGNOZ_ADMIN_EMAIL="${SIGNOZ_ADMIN_EMAIL:-admin@testbed.local}"
SIGNOZ_ADMIN_PASSWORD="${SIGNOZ_ADMIN_PASSWORD:-Testbed-admin-1}"
IDLE_TIMEOUT="${IDLE_TIMEOUT:-120}"       # short, so scale-to-zero can be observed
STATE="$TB/.state"
export GRAFANA_ADMIN_PASSWORD

# Optional SaaS providers (see the header). Compose reads DD_*, SENTRY_DSN and OTEL_COLLECTOR_OVERLAY.
export DD_SITE="${DD_SITE:-datadoghq.com}" DD_API_KEY="${DD_API_KEY:-}" SENTRY_DSN="${SENTRY_DSN:-}"
DD_APP_KEY="${DD_APP_KEY:-${DD_APPLICATION_KEY:-}}"
if [ -n "$DD_API_KEY" ]; then export OTEL_COLLECTOR_OVERLAY=datadog.yaml; else export OTEL_COLLECTOR_OVERLAY=local.yaml; fi
if [ -n "${DD_ACCESS_TOKEN:-}" ]; then DATADOG_AUTH=token
elif [ -n "$DD_API_KEY" ] && [ -n "$DD_APP_KEY" ]; then DATADOG_AUTH=keys
else DATADOG_AUTH=""; fi

log() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
die() { printf '\033[31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

for cmd in docker kind kubectl helm jq curl; do command -v "$cmd" >/dev/null || die "$cmd is required"; done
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
read -ra COMPOSE <<<"$(compose_cmd)" || true
[ ${#COMPOSE[@]} -gt 0 ] || die "Docker Compose 2.24 or newer is required (docker compose or docker-compose)"
mkdir -p "$STATE" && chmod 700 "$STATE"

wait_http() { # url [timeout-seconds]
  local url=$1 timeout=${2:-300} start=$SECONDS
  until curl -fsS -o /dev/null "$url" 2>/dev/null; do
    (( SECONDS - start > timeout )) && die "timed out waiting for $url"
    sleep 3
  done
}

log "kind cluster $CLUSTER"
if ! grep -qx "$CLUSTER" <<<"$(kind get clusters 2>/dev/null)"; then
  kind create cluster --name "$CLUSTER" --wait 120s
fi
kubectl config use-context "kind-$CLUSTER" >/dev/null

log "SigNoz compose files (Foundry $FOUNDRY_REF)"
base="https://raw.githubusercontent.com/SigNoz/foundry/$FOUNDRY_REF/docs/examples/docker/compose/pours/deployment"
for f in compose.yaml ingester/ingester.yaml ingester/opamp.yaml telemetrykeeper/clickhousekeeper/keeper-0.yaml \
         telemetrystore/clickhouse/config-0-0.yaml telemetrystore/clickhouse/functions.yaml; do
  mkdir -p "$TB/.signoz/$(dirname "$f")"
  curl -fsSL "$base/$f" -o "$TB/.signoz/$f"
done

log "Docker Compose: sample app, OTel Collector, Prometheus, Grafana, SigNoz"
# Build the sample app with docker build, not Compose: Compose 2.40+ hands builds to buildx bake, which
# needs buildx 0.17 or newer, while docker build works with any buildx or the classic builder.
docker build -t uomcp-testbed/sample-app:dev "$TB/sample-app"
"${COMPOSE[@]}" -f "$TB/compose.yaml" up -d
wait_http "http://127.0.0.1:9090/-/ready"
wait_http "http://127.0.0.1:3000/api/health"
wait_http "http://127.0.0.1:8080/api/v1/health" 600

log "Grafana service account token"
GF=http://127.0.0.1:3000
gf() { curl -fsS -u "admin:$GRAFANA_ADMIN_PASSWORD" -H 'Content-Type: application/json' "$@"; }
sa_id=$(gf "$GF/api/serviceaccounts/search?query=uomcp" | jq -r '.serviceAccounts[] | select(.name=="uomcp") | .id' | head -n1)
if [ -z "$sa_id" ]; then
  # Editor keeps datasource listing and queries working; mcp-grafana still runs with --disable-write.
  sa_id=$(gf -X POST "$GF/api/serviceaccounts" -d '{"name":"uomcp","role":"Editor"}' | jq -r .id)
fi
gf -X POST "$GF/api/serviceaccounts/$sa_id/tokens" -d "{\"name\":\"uomcp-$(date +%s)\"}" | jq -r .key > "$STATE/grafana-token"

log "SigNoz admin and API key"
SZ=http://127.0.0.1:8080
if [ "$(curl -fsS "$SZ/api/v1/version" | jq -r .setupCompleted)" != "true" ]; then
  curl -fsS -H 'Content-Type: application/json' -X POST "$SZ/api/v1/register" \
    -d "$(jq -nc --arg e "$SIGNOZ_ADMIN_EMAIL" --arg p "$SIGNOZ_ADMIN_PASSWORD" '{name:"admin",orgId:"",orgName:"testbed",email:$e,password:$p}')" >/dev/null
fi
org_id=$(curl -fsS -G "$SZ/api/v2/sessions/context" --data-urlencode "email=$SIGNOZ_ADMIN_EMAIL" --data-urlencode "ref=$SZ" | jq -r '.data.orgs[0].id')
access=$(curl -fsS -H 'Content-Type: application/json' -X POST "$SZ/api/v2/sessions/email_password" \
  -d "$(jq -nc --arg e "$SIGNOZ_ADMIN_EMAIL" --arg p "$SIGNOZ_ADMIN_PASSWORD" --arg o "$org_id" '{email:$e,password:$p,orgId:$o}')" | jq -r .data.accessToken)
sz() { curl -fsS -H "Authorization: Bearer $access" -H 'Content-Type: application/json' "$@"; }
# Like sz, with retries: right after a service account is created, SigNoz's authorization store can
# answer 403 for a few seconds.
sz_retry() {
  local out code
  for _ in $(seq 1 15); do
    out=$(curl -sS -w $'\n%{http_code}' -H "Authorization: Bearer $access" -H 'Content-Type: application/json' "$@") || out=$'\n000'
    code=${out##*$'\n'}
    case $code in 2??) printf '%s' "${out%$'\n'*}"; return 0 ;; esac
    sleep 2
  done
  echo "SigNoz request failed with HTTP $code: ${out%$'\n'*}" >&2
  return 1
}
sa=$(sz "$SZ/api/v1/service_accounts" | jq -r '.data.serviceAccounts[]? | select(.name=="uomcp") | .id' | head -n1)
[ -n "$sa" ] || sa=$(sz -X POST "$SZ/api/v1/service_accounts" -d '{"name":"uomcp"}' | jq -r .data.id)
role=$(sz "$SZ/api/v1/roles" | jq -r '.data[] | select(.name=="signoz-viewer") | .id')
[ -n "$sa" ] && [ -n "$role" ] || die "SigNoz service account or signoz-viewer role not found"
# Assigning is idempotent, so do it on every run: a run interrupted after creating the account still
# ends up with a viewer-role account.
sz_retry -X POST "$SZ/api/v1/service_account_roles" -d "$(jq -nc --arg s "$sa" --arg r "$role" '{serviceAccountId:$s,roleId:$r}')" >/dev/null
sz_retry -X POST "$SZ/api/v1/service_accounts/$sa/keys" -d "{\"name\":\"uomcp-$(date +%s)\",\"expiresAt\":0}" | jq -r .data.key > "$STATE/signoz-api-key"
grep -qv '^null$' "$STATE/signoz-api-key" || die "SigNoz did not return an API key"
chmod 600 "$STATE"/*

log "Datadog and Sentry (optional)"
saas_secret=()
# Each secret goes to a mode-600 file and into the Secret with --from-file, never onto a command line.
put_secret() {
  (umask 077 && printf '%s' "${!1}" > "$STATE/$1" && chmod 600 "$STATE/$1")
  saas_secret+=(--from-file="$1=$STATE/$1")
}
case "$DATADOG_AUTH" in
  token) put_secret DD_ACCESS_TOKEN ;;
  keys) put_secret DD_API_KEY; put_secret DD_APP_KEY ;;
esac
if [ -n "${SENTRY_AUTH_TOKEN:-}" ]; then put_secret SENTRY_AUTH_TOKEN; fi
{
  printf 'env:\n  DD_SITE: "%s"\nproviders:\n' "$DD_SITE"
  printf '  datadog:\n    enabled: %s\n' "$([ -n "$DATADOG_AUTH" ] && echo true || echo false)"
  if [ "$DATADOG_AUTH" = keys ]; then
    # Datadog's API and application key headers replace the catalog's Bearer header (see the README).
    # shellcheck disable=SC2016 # ${...} is expanded by the orchestrator, not by this shell
    printf '    remote:\n      headers:\n        dd-api-key: "${DD_API_KEY}"\n        dd-application-key: "${DD_APP_KEY}"\n'
  fi
  printf '  sentry:\n    enabled: %s\n' "$([ -n "${SENTRY_AUTH_TOKEN:-}" ] && echo true || echo false)"
} > "$STATE/values-saas.yaml"
# Read by provisioning-test.sh: which providers to check, and where their data should be.
{
  printf 'DATADOG_ENABLED=%q DATADOG_INGEST=%q\n' "$([ -n "$DATADOG_AUTH" ] && echo 1 || echo 0)" "$([ -n "$DD_API_KEY" ] && echo 1 || echo 0)"
  printf 'SENTRY_ENABLED=%q SENTRY_INGEST=%q SENTRY_ORG=%q SENTRY_PROJECT=%q\n' "$([ -n "${SENTRY_AUTH_TOKEN:-}" ] && echo 1 || echo 0)" \
    "$([ -n "$SENTRY_DSN" ] && echo 1 || echo 0)" "${SENTRY_ORG:-}" "${SENTRY_PROJECT:-}"
} > "$STATE/saas.env"
echo "datadog: ${DATADOG_AUTH:-off} (telemetry export: $([ -n "$DD_API_KEY" ] && echo "on, site $DD_SITE" || echo off))"
echo "sentry:  $([ -n "${SENTRY_AUTH_TOKEN:-}" ] && echo on || echo off) (error reporting: $([ -n "$SENTRY_DSN" ] && echo on || echo off))"

log "Backend addresses on the kind network"
ip_of() { docker inspect -f '{{with index .NetworkSettings.Networks "kind"}}{{.IPAddress}}{{end}}' "$1"; }
PROM_IP=$(ip_of "$("${COMPOSE[@]}" -f "$TB/compose.yaml" ps -q prometheus)")
GRAFANA_IP=$(ip_of "$("${COMPOSE[@]}" -f "$TB/compose.yaml" ps -q grafana)")
SIGNOZ_IP=$(ip_of signoz-signoz-0)
for v in PROM_IP GRAFANA_IP SIGNOZ_IP; do [ -n "${!v}" ] || die "$v not found on the kind network"; done
echo "prometheus=$PROM_IP grafana=$GRAFANA_IP signoz=$SIGNOZ_IP"

log "Orchestrator image"
if [ "${USE_PUBLISHED_IMAGE:-0}" = 1 ]; then
  IMAGE="docker.io/datsabk/unified-observability-mcp:$(jq -r .version "$ROOT/package.json")"
  pull_policy=IfNotPresent
else
  docker build -t "$IMAGE" "$ROOT"
  kind load docker-image "$IMAGE" --name "$CLUSTER"
  pull_policy=Never
fi

log "Install the orchestrator"
kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl label namespace "$NS" pod-security.kubernetes.io/enforce=baseline --overwrite >/dev/null
kubectl -n "$NS" create secret generic uomcp-credentials \
  --from-file=GRAFANA_SERVICE_ACCOUNT_TOKEN="$STATE/grafana-token" \
  --from-file=SIGNOZ_API_KEY="$STATE/signoz-api-key" \
  ${saas_secret[@]+"${saas_secret[@]}"} \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
helm upgrade --install "$RELEASE" "$ROOT/charts/unified-observability-mcp" -n "$NS" -f "$STATE/values-saas.yaml" \
  --set image.repository="${IMAGE%:*}" --set image.tag="${IMAGE##*:}" --set image.pullPolicy="$pull_policy" \
  --set credentials.existingSecret=uomcp-credentials \
  --set env.GRAFANA_URL="http://$GRAFANA_IP:3000" \
  --set env.PROMETHEUS_URL="http://$PROM_IP:9090" \
  --set env.SIGNOZ_URL="http://$SIGNOZ_IP:8080" \
  --set providers.grafana.enabled=true --set providers.prometheus.enabled=true \
  --set providers.signoz.enabled=true --set providers.demo.enabled=true \
  --set config.kubernetes.idleTimeoutSeconds="$IDLE_TIMEOUT" --set config.kubernetes.reaperIntervalSeconds=10 \
  --wait --timeout 5m
# Credentials are read at start-up: restart so a re-run picks up the new tokens.
kubectl -n "$NS" rollout restart "deploy/$RELEASE-unified-observability-mcp" >/dev/null
kubectl -n "$NS" rollout status "deploy/$RELEASE-unified-observability-mcp" --timeout=180s

kubectl -n "$NS" get secret "$RELEASE-unified-observability-mcp-auth" -o jsonpath='{.data.mcp-tokens}' | base64 -d | head -n1 > "$STATE/mcp-token"
chmod 600 "$STATE/mcp-token"

cat <<EOF

Test bed is up.
  Grafana     http://localhost:3000   (admin / \$GRAFANA_ADMIN_PASSWORD)
  Prometheus  http://localhost:9090
  SigNoz      http://localhost:8080   ($SIGNOZ_ADMIN_EMAIL / \$SIGNOZ_ADMIN_PASSWORD)
  Sample app  http://localhost:8081/checkout   (incident every \${INCIDENT_EVERY_SECONDS:-600}s)

Test on-demand provisioning:   $TB/provisioning-test.sh
Connect Claude Code:
  kubectl -n $NS port-forward svc/$RELEASE-unified-observability-mcp 3000:3000   # Grafana uses 3000 on the host: pick another port, e.g. 13000:3000
  claude mcp add --transport http uomcp-testbed http://localhost:13000/mcp --header "Authorization: Bearer \$(cat $STATE/mcp-token)"
Tear down:                     $TB/down.sh
EOF
