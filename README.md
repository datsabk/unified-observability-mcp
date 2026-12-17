# Unified Observability MCP

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)

A Kubernetes-native [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server that puts many
observability backends behind **one authenticated Streamable HTTP endpoint**. Supported backends include
Grafana (Mimir/Loki/Tempo), SigNoz, Prometheus, Sentry and Datadog. It works with any MCP client, such as
Claude Code or Claude Desktop.

Connecting an AI agent straight to 5–10 vendor MCP servers floods its context window with hundreds of
tool schemas, spreads credentials around, and keeps idle pods running. This orchestrator avoids that:

- **Five tools, no matter how many backends.** The agent asks which providers handle a signal, discovers one
  provider's tools on demand, and invokes them through the orchestrator.
- **Sub-MCPs that start on first use and scale to zero.** Self-hosted vendor MCP servers run as hardened
  pods that the orchestrator creates, wakes on the first call and scales to zero after 30 idle minutes.
  SaaS vendors are reached through their hosted MCP endpoints.
- **Incident memory.** Root-cause notes are kept as Markdown on a persistent volume and indexed with SQLite
  FTS5, so later investigations start from what was already learned.
- **Secure by default.**
  - Bearer-token auth with separate client and admin scopes.
  - A namespace-scoped Role limited to the orchestrator's own objects, which can't read Secrets.
  - NetworkPolicies, and non-root, read-only containers.
  - Vendor output wrapped as untrusted data to blunt prompt injection.

> **Status:** `v0.2.0`, Phase 1 (open-source core) of the PRD. The control UI and telemetry wastage detection
> (Phase 2) are not built yet. See [Roadmap](#roadmap-and-prd-coverage).

---

## Contents

- [How it works](#how-it-works)
- [Quick start (Helm)](#quick-start-helm)
- [Enable your observability backends](#enable-your-observability-backends)
- [Provider catalog](#provider-catalog)
- [Configuration reference](#configuration-reference)
- [Security model](#security-model)
- [Operations](#operations)
- [Deploy with kubectl (no Helm)](#deploy-with-kubectl-no-helm)
- [Local development](#local-development)
- [Roadmap and PRD coverage](#roadmap-and-prd-coverage)
- [Contributing](#contributing) · [License](#license)

---

## How it works

```text
 ┌───────────────────┐  Streamable HTTP + "Authorization: Bearer <token>"
 │ Claude / AI agent │ ─────────────────────────────────────────────────┐
 └───────────────────┘                                                  ▼
 ┌──────────────────────────── Orchestrator (1 pod, port 3000) ─────────────────────────────┐
 │  /mcp   one McpServer per session, bound to the token that created it                    │
 │         list_active_providers · discover_provider_tools · invoke_provider_tool           │
 │         search_incident_memory · save_incident_note                                      │
 │  /api   admin token: list / enable / disable providers (state persisted to /data/state)  │
 │                                                                                          │
 │  Provider registry ── signal routing ── connection manager ── untrusted-output wrapper   │
 │         │                                   │                                            │
 │         │ Kubernetes API (server-side apply,│ Streamable HTTP                            │
 │         │ submcp-<id> objects only)         │                                            │
 └─────────┼───────────────────────────────────┼────────────────────────────┬───────────────┘
           ▼                                   ▼                            ▼
 ┌──────────────────────────────┐  ┌───────────────────────────┐  ┌───────────────────────────┐
 │ k8s-pod sub-MCPs (namespace) │  │ remote-http (vendor SaaS) │  │ PVC mounted at /data      │
 │ submcp-<id> Deployment 0⇄1   │  │ e.g. mcp.sentry.dev       │  │ memory/*.md + FTS5 index  │
 │ submcp-<id> Service, Secret  │  │ auth headers from Secrets │  │ state/providers.json      │
 │ stdio servers via bridge     │  └───────────────────────────┘  └───────────────────────────┘
 └──────────────────────────────┘
```

### A typical investigation

```text
agent → search_incident_memory("checkout 5xx db pool")      → past notes, ranked by relevance
agent → list_active_providers(signal="logs")                → [grafana (preferred, asleep), datadog]
agent → discover_provider_tools("grafana")
          orchestrator: Deployment submcp-grafana replicas 0 → 1, wait for readiness probe
          → if not ready within wakeTimeoutSeconds (25s): "still starting, retry in ~10s"
          → tool list (wrapped as untrusted data)
agent → invoke_provider_tool("grafana", "query_loki_logs", {...}) → log lines wrapped in <untrusted-data>
agent → save_incident_note({...root cause...})               → /data/memory/inc-<time>-<rand>-checkout.md

idle reaper (every 60s): a k8s-pod provider with no calls for 30 min and none in flight → replicas 0,
its client session is dropped; the next call wakes it again transparently.
```

### MCP tools

| Tool | What it does |
|------|--------------|
| `list_active_providers` | Enabled providers, their signals and live status (`asleep`, `starting`, `ready`, `remote`, …). Optional `signal` filter returns them in routing-preference order, with the best one marked `preferred`. |
| `discover_provider_tools` | Tool names and input schemas for one provider (starts its pod if needed). |
| `invoke_provider_tool` | Calls one provider tool, subject to the provider's [tool policy](#restrict-what-agents-can-call). Output is wrapped in untrusted-data tags with a random name per response, and capped at `maxToolOutputChars`. |
| `search_incident_memory` | bm25-ranked search over past incident notes, with an optional `service` filter. |
| `save_incident_note` | Saves a structured root-cause note (Markdown with YAML frontmatter). |

---

## Quick start (Helm)

Requirements: Kubernetes 1.27+, Helm 3.10+, and a default StorageClass. NetworkPolicy enforcement depends on
your CNI. The image ([`datsabk/unified-observability-mcp`](https://hub.docker.com/r/datsabk/unified-observability-mcp),
linux/amd64 and linux/arm64) and the chart are published on Docker Hub.

```bash
# 1. Install, with the bundled demo provider enabled (it needs no credentials)
helm install uomcp oci://registry-1.docker.io/datsabk/unified-observability-mcp --version 0.2.0 \
  --namespace observability-mcp --create-namespace \
  --set providers.demo.enabled=true

# 2. Read the generated client token (it is kept across upgrades)
export MCP_TOKEN=$(kubectl -n observability-mcp get secret uomcp-unified-observability-mcp-auth \
  -o jsonpath='{.data.mcp-tokens}' | base64 -d | head -n1)

# 3. Reach the endpoint and connect Claude Code
kubectl -n observability-mcp port-forward svc/uomcp-unified-observability-mcp 3000:3000
claude mcp add --transport http unified-observability http://localhost:3000/mcp \
  --header "Authorization: Bearer $MCP_TOKEN"
```

Then ask Claude something like *"use the demo provider to fetch sample logs for the cart service"*. The first
call starts the `submcp-demo` pod (watch it with `kubectl -n observability-mcp get deploy -w`). Thirty idle
minutes later the pod scales back to zero.

To install from a clone instead, use `charts/unified-observability-mcp` as the chart. To run your own build,
`docker build -t <registry>/unified-observability-mcp:0.2.0 .`, push it, and add
`--set image.repository=<registry>/unified-observability-mcp`. For kind, use `kind load docker-image` instead of pushing.

`helm test uomcp -n observability-mcp` checks that the orchestrator is ready. `./scripts/e2e-smoke.sh` runs
the full end-to-end check against the release. It needs the demo provider enabled; for a faster scale-to-zero
check, install with `--set config.kubernetes.idleTimeoutSeconds=60 --set config.kubernetes.reaperIntervalSeconds=5`.

---

## Enable your observability backends

Put credentials in a Secret whose keys are the variable names used in the [catalog](#provider-catalog). Put
non-secret settings in `env`, and turn providers on:

```bash
kubectl -n observability-mcp create secret generic uomcp-credentials \
  --from-literal=GRAFANA_SERVICE_ACCOUNT_TOKEN=glsa_xxx \
  --from-literal=SENTRY_ACCESS_TOKEN=sntryu_xxx
```

```yaml
# values.yaml
credentials:
  existingSecret: uomcp-credentials
env:
  GRAFANA_URL: http://grafana.monitoring.svc:80
  PROMETHEUS_URL: http://prometheus-server.monitoring.svc:80
providers:
  grafana:    { enabled: true }
  prometheus: { enabled: true }
  sentry:     { enabled: true }
config:
  routing:
    logs: [grafana]
    metrics: [prometheus, grafana]
```

```bash
helm upgrade uomcp oci://registry-1.docker.io/datsabk/unified-observability-mcp --version 0.2.0 \
  -n observability-mcp --reuse-values -f values.yaml
```

A provider whose `${VAR}` is missing is reported as `misconfigured`, with the variable name, in
`list_active_providers` and `/api/providers`. The server still starts.

Use **read-only** credentials for every backend: for example a Grafana service account with the Viewer role,
or a Sentry token with read scopes.

### Add a provider that isn't in the catalog

New vendors need only a declarative entry. The routing code doesn't change:

```yaml
providers:
  my-vendor:
    name: My Vendor
    driver: remote-http            # or k8s-pod with a k8s: block (image, port, mcpPath, args, env, secrets…)
    enabled: true
    signals: [logs, traces]
    remote:
      url: https://mcp.my-vendor.example/mcp
      headers:
        Authorization: "Bearer ${MY_VENDOR_TOKEN}"
```

For `k8s-pod` providers, the chart's Role allows exactly `submcp-<id>` objects for the ids in your values.
So add new ones with `helm upgrade`, not only through the API.

### Restrict what agents can call

By default, every tool a provider offers can be discovered and called by any client token. Narrow that per
provider. The policy is enforced in both `discover_provider_tools` and `invoke_provider_tool`:

```yaml
providers:
  signoz:
    tools:
      readOnly: true                # only tools the server annotates with readOnlyHint: true
  sentry:
    tools:
      allow: ["search_*", "get_*", "find_*"]   # "*" wildcards
      deny: ["*_delete", "update_*"]
```

`readOnly` relies on the vendor server annotating its tools. If a provider shows no tools with `readOnly: true`,
its server doesn't annotate them; use `allow` with explicit names instead. Read-only vendor credentials are
still the strongest control.

### stdio-only MCP servers

Servers that only speak stdio run behind the bundled bridge, which is in the same image:

```yaml
k8s:
  image: "${UOMCP_SELF_IMAGE}"               # the orchestrator image
  command: [node, dist/bridge.js]
  args: [--port, "8000", --, npx, -y, "@vendor/mcp-server@1.2.3"]
  port: 8000
  readinessPath: /healthz
  runAsNonRoot: true
  runAsUser: 1000
  env: { HOME: /tmp, npm_config_cache: /tmp/.npm }
```

Each HTTP session gets its own child process, which is killed when the session ends. `npx` downloads the
package on every cold start. For faster, offline starts, build an image `FROM` this one with the package
pre-installed.

---

## Provider catalog

These defaults live in [`config.yaml`](config.yaml), and the chart bundles an identical copy. All are disabled
until you enable them.

| id | driver | signals | image / endpoint | required variables |
|----|--------|---------|------------------|--------------------|
| `grafana` | k8s-pod | metrics, logs, traces, dashboards, alerts | `grafana/mcp-grafana:2.7.0` (`--disable-write`) | `GRAFANA_URL`, `GRAFANA_SERVICE_ACCOUNT_TOKEN` |
| `signoz` | k8s-pod | logs, metrics, traces, alerts | `signoz/signoz-mcp-server:v1.2.0` | `SIGNOZ_URL`, `SIGNOZ_API_KEY` |
| `prometheus` | k8s-pod | metrics | `ghcr.io/pab1it0/prometheus-mcp-server:1.6.2` | `PROMETHEUS_URL` |
| `sentry` | remote-http | errors, traces | `https://mcp.sentry.dev/mcp` (`Sentry-Bearer` token) | `SENTRY_ACCESS_TOKEN` |
| `sentry-selfhosted` | k8s-pod (bridge) | errors | `@sentry/mcp-server@4.7.0` over stdio | `SENTRY_HOST`, `SENTRY_AUTH_TOKEN` |
| `datadog` | remote-http | logs, metrics, traces, apm | **unverified** — confirm URL and headers in Datadog's docs | `DD_API_TOKEN` |
| `demo` | k8s-pod (bridge) | demo, logs | bundled demo server | — |

Sub-MCP pods get:

- **Readiness:** a TCP readiness probe, or HTTP when `readinessPath` is set.
- **Hardening:** no ServiceAccount token, `allowPrivilegeEscalation: false`, all capabilities dropped,
  `RuntimeDefault` seccomp.
- **Resources:** requests of 50m CPU / 128Mi, limits of 500m / 512Mi (both overridable).
- **`UOMCP_SERVICE_HOST`:** an env var holding their own service host. Servers that check the `Host` header
  (like mcp-grafana) can allow-list it with `--allowed-hosts=$(UOMCP_SERVICE_HOST)`.
- **`UOMCP_PROVIDER_TOKEN`:** a token unique to the provider, from its own Secret. The orchestrator sends it as
  `Authorization: Bearer` on every call. The bundled bridge enforces it, and Grafana enforces it through
  `MCP_GRAFANA_SERVER_TOKEN: "$(UOMCP_PROVIDER_TOKEN)"`. Other vendor servers that support caller auth can
  reference it the same way. Tokens are derived from `UOMCP_PROVIDER_TOKEN_KEY`. If that key isn't set, a random
  key is used, and sub-MCP pods restart with new tokens whenever the orchestrator restarts.
- **Egress limits:** a NetworkPolicy (`networkPolicy.subMcpEgress`) allows DNS, in-cluster pods and the
  internet, but blocks link-local addresses such as the cloud metadata endpoint `169.254.169.254`.

---

## Configuration reference

`config.yaml` is validated strictly at startup, and unknown keys are errors. String values may use
`${VAR}`, `${VAR:-default}` or `$${literal}`. Substitution happens *after* YAML parsing, so secret values can
never change the config's structure.

| Key | Default | Meaning |
|-----|---------|---------|
| `server.host` / `server.port` | `0.0.0.0` / `3000` | Listen address. The `HOST` and `PORT` env vars override them. |
| `server.allowedOrigins` | `[]` | Browser `Origin`s allowed on `/mcp`. Any other `Origin` gets `403`, which protects against DNS rebinding. |
| `server.maxSessions` | `100` | Concurrent MCP sessions. Above this, requests get `503` with `Retry-After`. |
| `server.maxSessionsPerPrincipal` | `20` | Concurrent sessions per token, so one client can't lock out the rest. |
| `server.sessionIdleTimeoutSeconds` | `3600` | Idle MCP sessions are closed after this. |
| `server.maxRequestBodyBytes` | `1048576` | Body limit for `/mcp`. |
| `auth.mode` | `bearer` | `none` is only accepted when `server.host` is loopback. |
| `dataDir` | `./data` | Incident memory and provider state. The `DATA_DIR` env var overrides it; the chart uses `/data`. |
| `kubernetes.idleTimeoutSeconds` | `1800` | Scale-to-zero delay. |
| `kubernetes.wakeTimeoutSeconds` | `25` | How long a call waits for a pod before returning a retry hint. |
| `kubernetes.reaperIntervalSeconds` | `60` | How often idle providers are checked. |
| `kubernetes.warmOnEnable` | `false` | Start pods when a provider is enabled instead of on first use. |
| `toolCallTimeoutSeconds` | `120` | Per-request timeout for sub-MCP calls. It resets on progress notifications. |
| `maxToolOutputChars` | `100000` | Output budget per tool result, to protect the context window. |
| `memory.maxNotes` | `10000` | Total incident notes. Beyond this, saving fails until notes are pruned. |
| `memory.maxSavesPerPrincipalPerHour` | `60` | Rate limit on `save_incident_note` per token. |
| `routing.<signal>` | see file | Preferred providers per signal. |
| `providers.<id>` | see catalog | `name`, `driver`, `enabled`, `signals`, `description`, `tools` (policy), and `k8s` or `remote`. |

| Environment variable | Purpose |
|----------------------|---------|
| `CONFIG_PATH` | Config file path. Defaults to `./config.yaml`; the chart uses `/etc/uomcp/config/config.yaml`. |
| `MCP_AUTH_TOKENS` / `MCP_AUTH_TOKENS_FILE` | Client tokens, comma- or newline-separated, at least 32 characters each. |
| `MCP_ADMIN_TOKENS` / `MCP_ADMIN_TOKENS_FILE` | Admin tokens, for the control API. They also work as client tokens. |
| `LOG_LEVEL` | `debug`, `info`, `warn` or `error`. Logs are JSON lines with secrets redacted. |
| `POD_NAMESPACE` | Namespace for sub-MCPs when running in-cluster. Set by the chart. |
| `UOMCP_SELF_IMAGE` | The orchestrator's own image, used by bridge-based providers. Set by the chart. |
| `UOMCP_PROVIDER_TOKEN_KEY` / `_FILE` | Key (at least 32 characters) for deriving per-provider sub-MCP tokens. The chart generates one and keeps it. |
| `KUBECONFIG` | Outside a cluster, the kubeconfig to use for `k8s-pod` providers. |

### Control plane API (admin token)

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" http://localhost:3000/api/providers
curl -H "Authorization: Bearer $ADMIN_TOKEN" http://localhost:3000/api/providers/grafana
curl -H "Authorization: Bearer $ADMIN_TOKEN" -X POST http://localhost:3000/api/providers/grafana/enable
curl -H "Authorization: Bearer $ADMIN_TOKEN" -X POST http://localhost:3000/api/providers/grafana/disable
```

- **What it can change:** providers can only be enabled or disabled. Their definitions come from the catalog,
  and a request body is rejected with `400`.
- **Persistence:** changes are saved to `/data/state/providers.json` and survive restarts.
- **Disabling:** deletes the provider's Deployment, Service and Secret, and every connected MCP client receives
  `notifications/tools/list_changed`.
- **Errors:** `404` for an unknown provider, `409` when it is misconfigured (the response names the missing
  variables), `502` for Kubernetes API errors.

`GET /healthz` (liveness) and `GET /readyz` (readiness) need no token.

---

## Security model

| Concern | Control |
|---------|---------|
| Who can use the MCP endpoint | Static bearer tokens of at least 32 characters, compared as SHA-256 digests in constant time. Client tokens can use `/mcp`; admin tokens can also use `/api`. The server refuses to start without tokens unless it is bound to loopback with `auth.mode: none`. |
| Session hijacking | Sessions are bound to the token fingerprint that created them. Using another token, or an unknown id, gives `404`. |
| Browser attacks / DNS rebinding | `Origin` allow-list, and no CORS. |
| What the orchestrator can do in Kubernetes | A namespace-scoped Role with `resourceNames` limited to `submcp-<id>`. Deployments and Services: get/create/patch/delete. Secrets: create/patch/delete, never read. All are scoped by name, and there is no pods access. Patching those Deployments still means controlling their pod template. So install into a **dedicated namespace** that enforces Pod Security `baseline` (`kubectl label namespace observability-mcp pod-security.kubernetes.io/enforce=baseline`); the chart warns at install when it doesn't. That stops even a compromised orchestrator from starting privileged or hostPath pods. |
| Sub-MCP pods | No ServiceAccount token, no privilege escalation, all capabilities dropped, seccomp `RuntimeDefault`. Network access: ingress only from the orchestrator; egress blocks link-local addresses, including cloud metadata. Each pod requires its own provider token: the bridge and Grafana enforce it, so callers that get past the NetworkPolicy are still rejected. |
| What agents can call | Per-provider tool policies (`tools.readOnly` / `allow` / `deny`). `invoke_provider_tool` is annotated `destructiveHint: true` so clients ask before calling it. |
| Abuse by one client | Per-token session cap, a rate limit on saving notes, a total note cap, and capped tool-list pagination. Notes record the token fingerprint that wrote them. |
| Orchestrator pod | Runs as UID 1000, read-only root filesystem, all capabilities dropped, seccomp, single replica with the `Recreate` strategy. |
| Credentials | Supplied through Kubernetes Secrets as env vars and copied into each provider's own Secret. Never written to config files, `/api` responses, or logs; log fields with sensitive-looking names are redacted. |
| Prompt injection from logs and errors | Every sub-MCP output and every incident note is wrapped in delimiters, with a notice. That covers results, resource links, embedded resources, tool descriptions and error text. The tag name is random per response, so injected text can't close it. Payloads are NFKC-normalised, invisible characters are stripped, and look-alike tags are neutralised. Output is size-capped, and Kubernetes errors are never returned to clients. Grafana runs with `--disable-write`. Use read-only vendor tokens. |
| Supply chain | Lockfile with `npm ci`, install scripts allowed only for `better-sqlite3` and `esbuild`, pinned vendor image tags, and `npm audit --omit=dev` clean at release time. |

Not covered yet:

- TLS termination. Use an Ingress with TLS, or port-forward.
- OAuth 2.1 for MCP clients. Tokens are static.
- Per-user audit trails beyond token fingerprints in the logs and notes.
- Vendor sub-MCP images (Grafana, SigNoz, Prometheus) may run as root. Their UIDs aren't verified, so
  `runAsNonRoot` is left off. Set `runAsNonRoot: true` and `runAsUser` per provider once you've checked the image.
- Vendor images are pinned by tag, not digest. `sentry-selfhosted` fetches its npm package at every cold
  start; build an image with it pre-installed for production.

To report a vulnerability, see [CONTRIBUTING.md](CONTRIBUTING.md#before-you-start).

---

## Operations

- **Cold starts.** The first call to a sleeping provider waits up to `wakeTimeoutSeconds` for its readiness
  probe. If the pod still isn't ready (for example, an image pull), the call returns *"still starting, retry
  in ~10s"* instead of hanging. Pre-pull images, or set `warmOnEnable`, if you need faster first calls.
- **Scale-to-zero.** A provider scales to zero after `idleTimeoutSeconds` with no calls. It is never scaled
  down while a call is in flight. Its client session is dropped and recreated on the next call.
- **Footprint.** Measured with Node 24 and every sub-MCP at zero: about 121 MB RSS idle and about 128 MB with
  20 open MCP sessions. The chart requests 160Mi and limits memory to 256Mi.
- **Data.** `/data/memory/*.md` are human-readable notes with YAML frontmatter. You can edit or delete them;
  the search index is rebuilt from them on every start. Back up the PVC. It is annotated
  `helm.sh/resource-policy: keep`, so it survives `helm uninstall`.
- **Single replica.** SQLite on a ReadWriteOnce volume means one writer. Deployments use `Recreate`.
- **Logs.** JSON lines on stdout, at the level set by `logLevel` / `LOG_LEVEL`.
- **Troubleshooting:**
  - `kubectl -n observability-mcp logs deploy/uomcp-unified-observability-mcp`.
  - `GET /api/providers` shows each provider's status and the reason it's misconfigured or failing.
  - Sub-MCP pods are named `submcp-<id>`.

---

## Deploy with kubectl (no Helm)

[`k8s/deploy.yaml`](k8s/deploy.yaml) is generated from the chart by `scripts/render-manifests.sh`. It creates
the `observability-mcp` namespace (Pod Security `baseline`), the RBAC, the PVC, the NetworkPolicies, and the
orchestrator.

```bash
kubectl apply -f k8s/deploy.yaml   # creates the namespace first
kubectl -n observability-mcp create secret generic uomcp-auth \
  --from-literal=mcp-tokens="$(openssl rand -base64 36)" \
  --from-literal=admin-tokens="$(openssl rand -base64 36)" \
  --from-literal=provider-token-key="$(openssl rand -base64 36)"
kubectl -n observability-mcp create secret generic uomcp-credentials \
  --from-literal=GRAFANA_SERVICE_ACCOUNT_TOKEN=glsa_xxx        # only what your providers need
kubectl -n observability-mcp rollout restart deploy/uomcp
```

Change providers by editing the `uomcp-config` ConfigMap (same schema as `config.yaml`), then restart the
Deployment. The Role only allows the `submcp-<id>` names it lists, so regenerate it with
`scripts/render-manifests.sh` when you add `k8s-pod` providers.

---

## Local development

Requirements: Node.js 22 or 24, npm, and a C/C++ toolchain (`python3`, `make`, `g++`, or the Xcode Command Line
Tools) in case `better-sqlite3` has to compile.

```bash
npm install
export MCP_AUTH_TOKENS=$(npm run -s token)   # random 43-character token
npm run dev                                  # config.yaml, data in ./data, listens on :3000
claude mcp add --transport http uomcp-dev http://localhost:3000/mcp --header "Authorization: Bearer $MCP_AUTH_TOKENS"
```

Notes:

- **Without tokens:** create a git-ignored `config.local.yaml` with `auth: { mode: none }` and
  `server: { host: 127.0.0.1 }`, then run `CONFIG_PATH=./config.local.yaml npm run dev`.
- **`remote-http` providers** work locally.
- **`k8s-pod` providers** need the orchestrator inside the cluster, because sub-MCP URLs are
  `*.svc.cluster.local`. Use kind:
  ```bash
  docker build -t uomcp:dev . && kind load docker-image uomcp:dev
  helm install uomcp charts/unified-observability-mcp -n observability-mcp --create-namespace \
    --set image.repository=uomcp --set image.tag=dev --set image.pullPolicy=Never --set providers.demo.enabled=true
  ./scripts/e2e-smoke.sh
  ```

### Test bed: Prometheus, Grafana and SigNoz on kind

`testbed/` brings up a complete local environment for exercising on-demand provisioning of the
open-source sub-MCPs against live data:

```text
 sample app (checkout-service) ──OTLP logs/traces──► OTel Collector ──► SigNoz (ClickHouse, Postgres)
   │  /metrics ◄── scraped by Prometheus and the collector          ▲
   ▼                                                                 │ SIGNOZ_URL + API key
 Prometheus ◄── Grafana (Prometheus data source)                    │
   ▲                ▲                                                │
   │PROMETHEUS_URL  │GRAFANA_URL + service account token             │
 kind cluster: orchestrator ──wakes on demand──► submcp-prometheus, submcp-grafana, submcp-signoz
```

The sample app generates its own traffic. Every 10 minutes it runs a 3-minute incident: the DB pool
is exhausted, `/checkout` slows down and returns 503s, and matching error logs appear. That gives
agents something to investigate.

Requirements: Docker with Compose 2.24 or newer (plugin or `docker-compose`), kind, kubectl, Helm, jq,
curl, and about 8 GB of memory for Docker, because SigNoz runs ClickHouse.

```bash
./testbed/up.sh                 # kind cluster, Compose stack, credentials, orchestrator (built from this checkout)
./testbed/provisioning-test.sh  # cold start, a real read call per provider, scale to zero, warm wake
./testbed/down.sh               # remove everything, including volumes
```

What `up.sh` does:

- **Cluster and backends:** creates the kind cluster `uomcp-testbed`, then starts the Compose stack. It
  attaches Prometheus, Grafana and SigNoz to kind's Docker network, so sub-MCP pods can reach them.
- **SigNoz files:** downloads SigNoz's rendered Compose files (SigNoz Foundry `v0.5.0`, AGPL-3.0) into
  `testbed/.signoz/`. They aren't committed here. `testbed/signoz-overrides.yaml` pins the images and
  binds ports to localhost.
- **Credentials:** creates a Grafana service account token and a SigNoz admin plus a viewer-role API key,
  stored in `testbed/.state/`. It then installs the chart with the `grafana`, `prometheus`, `signoz`
  and `demo` providers enabled and a 120-second idle timeout. Set `USE_PUBLISHED_IMAGE=1` to use the
  Docker Hub release instead of a local build.
- **UIs:** Grafana at http://localhost:3000 (`admin` / `testbed-admin`), Prometheus at :9090, SigNoz at
  :8080 (`admin@testbed.local` / `Testbed-admin-1`), and the sample app at :8081. These are local-only
  test credentials; override them with `GRAFANA_ADMIN_PASSWORD`, `SIGNOZ_ADMIN_EMAIL` and
  `SIGNOZ_ADMIN_PASSWORD`.

`provisioning-test.sh` checks, for each provider:

- it starts asleep;
- the first `discover_provider_tools` wakes its pod, with the cold start (including the image pull) timed;
- a real read tool returns live data: `execute_query`, `list_datasources` or `signoz_list_services`;
- a pod without the provider token can't use the Grafana sub-MCP;
- all three scale to zero, and wake again warm.

It ends with a timing table.

| Command | What it does |
|---------|--------------|
| `npm test` | All tests. Socket-level tests skip themselves where listening on ports isn't allowed. |
| `npm run typecheck` | Strict TypeScript over `src/` and `test/`. |
| `npm run build` | Compiles to `dist/`. Entry points: `index.js` (orchestrator), `bridge.js`, `demo-server.js`. |
| `./scripts/render-manifests.sh` | Regenerates `k8s/deploy.yaml` from the chart. |
| `./scripts/e2e-smoke.sh` | End-to-end checks against an installed release. |
| `./testbed/up.sh`, `provisioning-test.sh`, `down.sh` | Local test bed with live Prometheus, Grafana and SigNoz (see above). |

### Code map

| Path | Responsibility |
|------|----------------|
| `src/index.ts` | Process entry: loads config, starts the HTTP server, handles graceful shutdown. |
| `src/server.ts` | Wires the components together (`buildOrchestrator`). |
| `src/app.ts` | Express app: health checks, auth, Origin check, `/mcp`, `/api`, error mapping. |
| `src/sessions.ts` | Per-session `McpServer`, token binding, idle expiry, `list_changed` broadcast. |
| `src/tools.ts` | The five MCP tools. |
| `src/providers.ts` | Catalog plus runtime state, enable/disable, persistence, signal routing, status. |
| `src/connections.ts` | Sub-MCP client sessions: one shared connect per provider, invalidation, safe retry. |
| `src/lifecycle.ts`, `src/kube.ts` | Sub-MCP manifests, wake-up and readiness, scale-to-zero reaper, Kubernetes API. |
| `src/memory.ts` | Markdown + SQLite FTS5 incident memory. |
| `src/untrusted.ts` | Delimiting and size-capping of untrusted output. |
| `src/config.ts`, `src/auth.ts`, `src/log.ts` | Config schema and substitution, bearer auth, redacting logger. |
| `src/bridge.ts`, `src/bridge-app.ts`, `src/demo-server.ts` | stdio-to-HTTP bridge and the demo MCP server. |
| `charts/unified-observability-mcp` | Helm chart. `files/catalog.yaml` must equal `config.yaml`. |
| `test/` | `node:test` suites, fakes (`helpers/`) and fixtures. |

---

## Roadmap and PRD coverage

| PRD item | Status |
|----------|--------|
| FR-101 Dual-driver routing (`k8s-pod`, `remote-http`) | ✅ |
| FR-102 Dynamic pod lifecycle and scale-to-zero (default 30m) | ✅ Lazy provisioning, readiness-gated wake-up, retry hint |
| FR-103 Context-safe meta-tools and `tools/list_changed` | ✅ Sent to every session |
| FR-104 Persistent incident memory (Markdown + FTS5 on a PVC) | ✅ |
| FR-105 stdio-to-HTTP bridge | ✅ `uomcp-bridge` in the same image |
| FR-106 Control plane REST API | ✅ Admin-authenticated and persisted |
| NFR RBAC, credentials, footprint, declarative extensibility | ✅ See [Security model](#security-model) and [Operations](#operations) |
| Helm chart and published image | ✅ Docker Hub (image and OCI chart); ArtifactHub listing not set up yet |
| Phase 2: control UI, signal-to-vendor matrix UI, wastage CronJob, OTel remediation snippets, runbook browser | ❌ Not started |
| Phase 3: remediation PRs, alert-triggered RCA, multi-cluster | ❌ Not started |

The PRD's goal of "fewer than 5 meta-tools" conflicts with its own FR-103 (3 tools) plus FR-104 (2 tools).
This project exposes those five named tools.

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Copyright (C) 2026 Abhishek Kothari

This program is free software: you can redistribute it and/or modify it under the terms of the GNU General
Public License as published by the Free Software Foundation, version 3.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the
implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE) for the full
text (SPDX: `GPL-3.0-only`).
