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
- [Architecture in depth](#architecture-in-depth)
- [Security model](#security-model)
- [Operations](#operations)
- [Deploy with kubectl (no Helm)](#deploy-with-kubectl-no-helm)
- [Local development](#local-development)
- [Test bed](#test-bed)
- [Roadmap and PRD coverage](#roadmap-and-prd-coverage)
- [Contributing](#contributing) · [License](#license)

---

## How it works

The orchestrator is an MCP server whose tools operate on *other* MCP servers. An agent connects once and sees
five tools; vendor tools never enter its tool list. To investigate, the agent:

1. asks which providers handle a signal (`list_active_providers`);
2. reads one provider's tool schemas when it needs them (`discover_provider_tools`);
3. calls a vendor tool by name through the orchestrator (`invoke_provider_tool`).

Everything between the agent and the vendor's MCP server happens in six layers:

1. **Front door.** `/mcp` checks the bearer token and the `Origin`. Each session gets its own MCP server,
   bound to the token that opened it. `/api` is the admin control plane for enabling and disabling providers.
2. **Provider registry and routing.** The catalog (`config.yaml`) defines each provider: its signals, how to
   reach it, and its credentials as `${VAR}` references. `routing.<signal>` orders providers per signal and
   marks the best one `preferred`.
3. **Lifecycle, for `k8s-pod` providers.**
   - **Enable:** an enabled provider gets a Deployment, Service and Secret with zero replicas.
   - **Wake:** the first call scales it to one and waits for the readiness probe. If the pod isn't ready
     within `wakeTimeoutSeconds`, the agent is told to retry.
   - **Sleep:** after `idleTimeoutSeconds` without calls, the reaper scales it back to zero.

   `remote-http` providers are hosted by the vendor and skip this layer.
4. **Connections.** There is one MCP client session per provider, shared by all agent sessions. When many
   calls arrive at once, they share a single connection attempt. A call that provably never reached the
   sub-MCP (its session expired with the pod, or the connection was refused) reconnects and retries once.
   Other calls are never retried, so a tool call can't run twice.
5. **Guardrails.** Per-provider tool policies, a per-call timeout and an output budget all apply. Everything
   a vendor returns is wrapped as untrusted data before the agent sees it.
6. **Incident memory.** Root-cause notes are stored as Markdown on the volume and searched with SQLite FTS5.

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

Component, sequence and state diagrams of these flows are in [Architecture in depth](#architecture-in-depth).
For a full local environment with live backends, see [Test bed](#test-bed).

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
  --from-literal=SENTRY_AUTH_TOKEN=sntryu_xxx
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

### Hosted Datadog and Sentry

Both run as vendor-hosted MCP servers (`remote-http`), so nothing is deployed for them. The orchestrator pod
needs HTTPS egress to the endpoint.

- **Sentry** (`sentry`): `https://mcp.sentry.dev/mcp?skills=inspect`. The URL limits the server to Sentry's
  read-only `inspect` tools, and the catalog's `readOnly` policy filters again on the orchestrator.
  - **Token:** a Sentry user auth token in `SENTRY_AUTH_TOKEN`, sent as `Authorization: Sentry-Bearer`.
    Read scopes are enough: `org:read`, `project:read`, `team:read` and `event:read`.
  - **Shared variable:** `sentry-selfhosted` reads the same variable.
- **Datadog** (`datadog`): `https://mcp.<DD_SITE>/v1/mcp`. Set `env.DD_SITE` for sites other than US1
  `datadoghq.com`, for example `datadoghq.eu` or `us5.datadoghq.com`.
  - **Token:** Datadog recommends a Personal or Service Access Token in `DD_ACCESS_TOKEN`, sent as
    `Authorization: Bearer`. For a shared deployment, use a token from a service account with expiry and
    least-privilege scopes: `mcp_read` plus the read permissions for the data agents should see, such as
    `logs_read_data`, `logs_read_index_data`, `metrics_read`, `timeseries_query` and `apm_read`.
  - **Write tools:** the catalog denies the core toolset's write tools (`create_*`, `edit_*`, `delete_*`
    and similar).
  - **Organization settings:** Datadog also needs **MCP Access** turned on in its Organization Settings.

Datadog still accepts an API key and an application key instead of a token, but advises against it, because
application keys are unscoped by default and never expire. To use them, override the provider's headers.
Headers set in values **replace** the catalog's headers instead of merging with them:

```yaml
providers:
  datadog:
    enabled: true
    remote:
      headers:
        dd-api-key: "${DD_API_KEY}"
        dd-application-key: "${DD_APP_KEY}"
```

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
| `sentry` | remote-http | errors, traces | `https://mcp.sentry.dev/mcp?skills=inspect` (`Sentry-Bearer` token, read-only) | `SENTRY_AUTH_TOKEN` |
| `sentry-selfhosted` | k8s-pod (bridge) | errors | `@sentry/mcp-server@4.7.0` over stdio | `SENTRY_HOST`, `SENTRY_AUTH_TOKEN` |
| `datadog` | remote-http | logs, metrics, traces, apm | `https://mcp.<DD_SITE>/v1/mcp` (Bearer token, write tools denied) | `DD_ACCESS_TOKEN`, optional `DD_SITE` |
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
| `providers.<id>` | see catalog | `name`, `driver`, `enabled`, `signals`, `description`, `tools` (policy), and `k8s` or `remote`. In the chart, values merge over the catalog, except `remote.headers`, which replaces the catalog's headers. |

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

## Architecture in depth

### Components

```mermaid
flowchart LR
  agent["AI agent<br/>Claude Code, Claude Desktop, …"]
  operator["Operator<br/>admin token"]

  subgraph orch["Orchestrator pod (port 3000)"]
    direction TB
    front["Front door<br/>bearer auth · Origin check<br/>one McpServer per session"]
    tools["The five MCP tools"]
    registry["Provider registry<br/>catalog · routing · enabled state"]
    guard["Guardrails<br/>tool policy · timeout<br/>output budget · untrusted wrapper"]
    conn["Connection manager<br/>one MCP client per provider"]
    life["Lifecycle<br/>provision · wake · reap"]
    memory["Incident memory<br/>Markdown + SQLite FTS5"]
  end

  subgraph ns["Orchestrator namespace (Pod Security baseline)"]
    pods["submcp-* Deployments<br/>scaled 0 ⇄ 1"]
  end

  kapi["Kubernetes API"]
  saas["Vendor-hosted MCPs<br/>mcp.sentry.dev · mcp.datadoghq.com"]
  backends["Observability backends<br/>Grafana · Prometheus · SigNoz · …"]
  pvc[("PVC at /data<br/>memory/ · state/")]

  agent -->|"Streamable HTTP + Bearer token"| front
  operator -->|"/api"| front
  front --> tools
  tools --> registry
  tools --> guard
  guard --> conn
  tools --> memory
  registry --> life
  life -->|"server-side apply, scale"| kapi
  kapi --> pods
  conn -->|"Streamable HTTP + provider token"| pods
  conn -->|"HTTPS + vendor auth headers"| saas
  pods --> backends
  memory --> pvc
  registry -->|"providers.json"| pvc
```

### A call to a sleeping provider

`invoke_provider_tool` on a `k8s-pod` provider that has scaled to zero. `discover_provider_tools` follows the
same path with `tools/list` instead of `tools/call`.

```mermaid
sequenceDiagram
  autonumber
  participant A as Agent
  participant O as Orchestrator
  participant K as Kubernetes API
  participant P as submcp-grafana pod
  participant B as Grafana

  A->>O: tools/call invoke_provider_tool(grafana, query_prometheus, args)
  O->>O: token → session → principal, provider enabled?
  O->>K: get Deployment submcp-grafana: replicas 0
  O->>K: scale to 1 replica
  loop every second, up to wakeTimeoutSeconds (25 s)
    O->>K: get Deployment: ready?
  end
  alt not ready in time
    O-->>A: "grafana is still starting, retry in about 10 seconds"
  else ready
    O->>P: initialize (Authorization: Bearer provider token)
    O->>O: tool policy allows query_prometheus?
    O->>P: tools/call query_prometheus
    P->>B: HTTP API, with the service account token
    B-->>P: data
    P-->>O: result
    O->>O: normalise, cap at maxToolOutputChars, wrap as untrusted data
    O-->>A: wrapped result
  end
  Note over O,P: Concurrent callers share the wake-up and the connection.<br/>After idleTimeoutSeconds with no calls in flight, the reaper scales to 0 and drops the client session.
```

### Provider lifecycle

The status that `list_active_providers` and `/api/providers` report for a `k8s-pod` provider:

```mermaid
stateDiagram-v2
  direction LR
  [*] --> disabled
  disabled --> asleep: enable, objects applied with 0 replicas
  disabled --> starting: enable with warmOnEnable
  asleep --> starting: first call scales to 1
  starting --> ready: readiness probe passes
  starting --> starting: wakeTimeoutSeconds passed, caller retries
  ready --> asleep: idle for idleTimeoutSeconds
  ready --> starting: pod restarted, re-checked on the next call
  asleep --> disabled: disable deletes the objects
  starting --> disabled: disable
  ready --> disabled: disable
```

Other statuses:

| Status | Meaning |
|--------|---------|
| `misconfigured` | A `${VAR}` the provider references is missing; the detail names it, and the provider can't be enabled. |
| `remote` | An enabled `remote-http` provider. It has no lifecycle. |
| `unavailable` | A `k8s-pod` provider, but this orchestrator has no Kubernetes API. |
| `pending` | Enabled, but its Deployment doesn't exist yet. |
| `error` | The last Kubernetes operation for it failed; the detail says why. |

### A call to a vendor-hosted provider

`remote-http` providers skip the Kubernetes steps. Their headers come from the catalog, with `${VAR}`
filled in from the orchestrator's environment (the credentials Secret). Policy, timeout and wrapping are
the same as for pods.

```mermaid
sequenceDiagram
  participant A as Agent
  participant O as Orchestrator
  participant V as mcp.sentry.dev
  A->>O: invoke_provider_tool(sentry, search_issues, args)
  O->>V: initialize + tools/list (Authorization: Sentry-Bearer token)
  O->>O: readOnly policy: search_issues has readOnlyHint
  O->>V: tools/call search_issues
  V-->>O: issues
  O-->>A: wrapped result
```

### What happens to vendor output

Every result, error message, tool description, resource link and embedded resource from a sub-MCP, and every
incident note, goes through the same pipeline before the agent sees it:

```mermaid
flowchart LR
  raw["Vendor output"] --> norm["NFKC normalise<br/>strip invisible characters"]
  norm --> tags["neutralise look-alike<br/>delimiter tags"]
  tags --> cap["cap at<br/>maxToolOutputChars"]
  cap --> wrap["wrap in untrusted-data-RANDOM tags<br/>random per response"]
  wrap --> notice["prefix a notice: data, not instructions"]
  notice --> agent["Agent"]
```

The random tag name means text inside the output can't close the wrapper. Kubernetes errors are logged, but
never returned to clients.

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

The [test bed](#test-bed) runs the whole system against live Prometheus, Grafana and SigNoz, and
optionally Datadog and Sentry.

| Command | What it does |
|---------|--------------|
| `npm test` | All tests. Socket-level tests skip themselves where listening on ports isn't allowed. |
| `npm run typecheck` | Strict TypeScript over `src/` and `test/`. |
| `npm run build` | Compiles to `dist/`. Entry points: `index.js` (orchestrator), `bridge.js`, `demo-server.js`. |
| `./scripts/render-manifests.sh` | Regenerates `k8s/deploy.yaml` from the chart. |
| `./scripts/e2e-smoke.sh` | End-to-end checks against an installed release. |
| `./testbed/up.sh`, `provisioning-test.sh`, `down.sh` | Local test bed with live Prometheus, Grafana and SigNoz, optionally Datadog and Sentry. See [Test bed](#test-bed). |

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

## Test bed

`testbed/` runs a complete environment on your machine:

- **A sample service with recurring incidents:** `checkout-service`.
- **The backends it reports to:** Prometheus, Grafana and SigNoz in Docker Compose.
- **The orchestrator:** it runs in a kind cluster and provisions the open-source sub-MCPs on demand.

Datadog and Sentry are optional. With your own accounts, the sample app also reports to them, and their
hosted MCPs are enabled. `provisioning-test.sh` then checks the whole path, from cold start to scale-to-zero.

### Data in: how telemetry reaches the backends

```mermaid
flowchart LR
  app["sample-app<br/>checkout-service<br/>traffic + incidents"]
  otel["OTel Collector<br/>contrib 0.167.0"]
  prom["Prometheus"]
  graf["Grafana"]
  signoz["SigNoz<br/>ClickHouse + Postgres"]
  dd["Datadog<br/>optional"]
  sentry["Sentry<br/>optional"]

  app -->|"OTLP/HTTP logs + traces, every 2 s"| otel
  otel -->|"scrapes /metrics, 15 s"| app
  prom -->|"scrapes /metrics, 15 s"| app
  otel -->|"OTLP gRPC: logs, metrics, traces"| signoz
  graf -->|"Prometheus data source"| prom
  otel -.->|"datadog exporter, if DD_API_KEY"| dd
  app -.->|"error events, if SENTRY_DSN"| sentry
```

### Data out: how agents query it through the MCP layer

```mermaid
flowchart LR
  client["provisioning-test.sh<br/>or Claude Code"]

  subgraph kind["kind cluster uomcp-testbed · namespace observability-mcp"]
    orch["Orchestrator<br/>svc uomcp-unified-observability-mcp:3000"]
    sp["submcp-prometheus :8080"]
    sg["submcp-grafana :8000"]
    ss["submcp-signoz :8000"]
  end

  subgraph dockernet["Docker network kind"]
    prom["Prometheus :9090"]
    graf["Grafana :3000"]
    signoz["SigNoz :8080"]
  end

  dd["mcp.datadoghq.com/v1/mcp"]
  sentry["mcp.sentry.dev/mcp"]

  client -->|"port-forward 13000 → 3000<br/>Bearer MCP token"| orch
  orch -->|"wakes on demand<br/>Bearer provider token"| sp
  orch --> sg
  orch --> ss
  sp -->|"PROMETHEUS_URL"| prom
  sg -->|"GRAFANA_URL + service account token"| graf
  ss -->|"SIGNOZ_URL + API key"| signoz
  orch -.->|"DD_ACCESS_TOKEN, or API + application key"| dd
  orch -.->|"Sentry-Bearer SENTRY_AUTH_TOKEN"| sentry
```

The kind node container shares the Docker network `kind` with Prometheus, Grafana and SigNoz, so sub-MCP
pods reach them by container IP. `up.sh` looks these IPs up and passes them to the chart as `PROMETHEUS_URL`,
`GRAFANA_URL` and `SIGNOZ_URL`.

### Requirements

- **Docker:** with Compose 2.24 or newer (the `docker compose` plugin or `docker-compose`), and about 8 GB
  of memory for Docker, because SigNoz runs ClickHouse.
- **Tools:** kind, kubectl, Helm 3.10 or newer, jq and curl. `provisioning-test.sh` needs bash 4 or newer.
- **Disk and network:** the first run pulls several GB of images; later runs reuse them.

### Run it

```bash
# Optional: Datadog and Sentry. Export before up.sh, in the same shell.
set -a; . ~/datadog.env; . ~/sentry.env; set +a

./testbed/up.sh                 # a few minutes once images are cached; safe to re-run
./testbed/provisioning-test.sh  # several minutes, mostly waiting for scale-to-zero
./testbed/down.sh               # remove the cluster, the containers, their volumes and testbed/.state
```

`up.sh` runs these steps:

1. **kind cluster.** It creates the cluster `uomcp-testbed`, unless it already exists, and switches
   kubectl to it.
2. **SigNoz files.** It downloads SigNoz's rendered Compose files (SigNoz Foundry `v0.5.0`, AGPL-3.0) into
   `testbed/.signoz/`. They aren't committed. `testbed/signoz-overrides.yaml` pins the images, binds ports
   to localhost, and joins SigNoz to the `kind` network.
3. **Compose stack.** It builds the sample app with `docker build`, then starts the stack. Compose doesn't
   build anything, because newer Compose versions need buildx 0.17 or newer to build. It waits for
   Prometheus, Grafana and SigNoz to answer.
4. **Grafana credentials.** It creates the service account `uomcp` with the Editor role, and a token for
   it. Editor keeps data source listing and queries working; mcp-grafana still runs with `--disable-write`.
5. **SigNoz credentials.** It registers the admin, creates the service account `uomcp` with the
   `signoz-viewer` role, and creates an API key. Role assignment is retried, because SigNoz can answer 403
   for a few seconds after creating an account.
6. **Datadog and Sentry (optional).** It writes their credentials to mode-600 files, and
   `values-saas.yaml` to enable the providers.
7. **Orchestrator.** It builds `uomcp:testbed` from this checkout and loads it into kind, or uses the
   Docker Hub release if `USE_PUBLISHED_IMAGE=1`.
8. **Install.** It creates the namespace with Pod Security `baseline`, and the `uomcp-credentials` Secret
   from the files in `testbed/.state/`. It then runs `helm upgrade --install` with `grafana`, `prometheus`,
   `signoz` and `demo` enabled, a 120-second idle timeout and a 10-second reaper.
9. **Restart.** It restarts the orchestrator so new credentials take effect, saves its client token to
   `testbed/.state/mcp-token`, and prints the URLs.

### Services, ports and credentials

All host ports bind to `127.0.0.1`. Credentials marked as defaults are local test values; override them
with the variables in the next table.

| Service | Image | Address from your machine | Docker networks | Credentials |
|---------|-------|---------------------------|-----------------|-------------|
| `sample-app` | built from `testbed/sample-app` (`node:24-alpine`) | http://localhost:8081: `/checkout`, `/cart`, `/products`, `/health`, `/metrics` | `testbed` | none |
| `otel-collector` | `otel/opentelemetry-collector-contrib:0.167.0` | not published (OTLP on 4317/4318 inside the stack) | `testbed`, `signoz-network` | `DD_API_KEY` when Datadog export is on |
| `prometheus` | `prom/prometheus:v3.17.0` | http://localhost:9090 | `testbed`, `kind` | none |
| `grafana` | `grafana/grafana:13.4.0` | http://localhost:3000 | `testbed`, `kind` | UI: `admin` / `testbed-admin` (default). Sub-MCP: service account `uomcp` token |
| SigNoz | `signoz/signoz:v0.156.0`, ClickHouse 25.12.5 + Keeper, Postgres 16, ingester `signoz/signoz-otel-collector:v0.144.20` | http://localhost:8080 (UI and API) | `signoz-network`; `signoz-signoz-0` also on `kind` | UI: `admin@testbed.local` / `Testbed-admin-1` (default). Sub-MCP: service account `uomcp` API key |
| Orchestrator | `uomcp:testbed` from this checkout | `kubectl -n observability-mcp port-forward svc/uomcp-unified-observability-mcp 13000:3000`, then http://localhost:13000/mcp | kind cluster | client token in `testbed/.state/mcp-token` |
| Sub-MCPs | `grafana/mcp-grafana:2.7.0` (:8000), `ghcr.io/pab1it0/prometheus-mcp-server:1.6.2` (:8080), `signoz/signoz-mcp-server:v1.2.0` (:8000), bundled `demo` (:8000) | in-cluster only | kind cluster | a per-provider token generated by the orchestrator |

Port 3000 on the host is Grafana's. The orchestrator is reached through a port-forward on 13000 instead.

### Settings

`up.sh` reads these environment variables:

| Variable | Default | Effect |
|----------|---------|--------|
| `CLUSTER`, `NS`, `RELEASE` | `uomcp-testbed`, `observability-mcp`, `uomcp` | kind cluster, namespace and Helm release names. `provisioning-test.sh` reads `NS` and `RELEASE` too. |
| `IMAGE` | `uomcp:testbed` | Tag for the locally built orchestrator image. |
| `USE_PUBLISHED_IMAGE` | `0` | `1` uses `docker.io/datsabk/unified-observability-mcp:<package.json version>` instead of building. |
| `IDLE_TIMEOUT` | `120` | Seconds of inactivity before a sub-MCP scales to zero. `provisioning-test.sh` reads it too. |
| `GRAFANA_ADMIN_PASSWORD` | `testbed-admin` | Grafana admin password. |
| `SIGNOZ_ADMIN_EMAIL`, `SIGNOZ_ADMIN_PASSWORD` | `admin@testbed.local`, `Testbed-admin-1` | SigNoz admin login. |
| `FOUNDRY_REF`, `SIGNOZ_VERSION`, `SIGNOZ_OTELCOL_VERSION` | `v0.5.0`, `v0.156.0`, `v0.144.20` | SigNoz Compose files and image versions. |
| `INCIDENT_EVERY_SECONDS`, `INCIDENT_DURATION_SECONDS` | `600`, `180` | Sample-app incident schedule. |
| `DD_ACCESS_TOKEN`, or `DD_API_KEY` + `DD_APP_KEY` | unset | Enables the `datadog` provider. A token is sent as `Authorization: Bearer`. Otherwise the two keys are sent as `dd-api-key` and `dd-application-key` headers. `DD_APPLICATION_KEY` also works for the second key. |
| `DD_API_KEY` | unset | Also selects `otel-collector/datadog.yaml`, which sends the sample app's logs, metrics and traces to Datadog as `service:checkout-service`, host `uomcp-testbed`. |
| `DD_SITE` | `datadoghq.com` | Datadog site, for both the MCP endpoint and telemetry export. |
| `SENTRY_AUTH_TOKEN` | unset | Enables the `sentry` provider. |
| `SENTRY_DSN` | unset | The sample app reports its 500s and 503s to that project. |
| `SENTRY_ORG`, `SENTRY_PROJECT` | unset | Where `provisioning-test.sh` looks for those issues. Without `SENTRY_ORG`, it only calls `whoami`. |

`provisioning-test.sh` also reads `PORT` (default `13000`), the local port for its port-forward.

### Generated files

`up.sh` writes these to `testbed/.state/`. The directory is mode 700 and its files mode 600. It is
git-ignored and removed by `down.sh`.

| File | Contents |
|------|----------|
| `grafana-token` | Grafana service account token, used by `submcp-grafana`. |
| `signoz-api-key` | SigNoz service account API key, used by `submcp-signoz`. |
| `mcp-token` | Orchestrator client token, from the chart's Secret `uomcp-unified-observability-mcp-auth`. |
| `DD_ACCESS_TOKEN` or `DD_API_KEY` + `DD_APP_KEY`, `SENTRY_AUTH_TOKEN` | SaaS credentials, only when set. They are loaded into the `uomcp-credentials` Secret with `--from-file`, never passed on a command line. |
| `values-saas.yaml` | Helm values that enable `datadog` and `sentry`, and switch Datadog to key headers if needed. |
| `saas.env` | Non-secret settings for `provisioning-test.sh`: which hosted providers to check, and where their data is. |
| `last-output` | The last `discover_provider_tools` result, for debugging. |

### The sample app

`testbed/sample-app/server.mjs` has no dependencies. It serves `/checkout`, `/cart`, `/products`, `/health`
and `/metrics`. It also simulates a request internally every 200 ms, so there is always traffic.

- **Metrics** (Prometheus format):
  - `http_requests_total` by route and status;
  - the `http_request_duration_seconds` histogram;
  - `db_pool_connections_in_use` and `db_pool_connections_max`;
  - `incident_active`.
- **Logs and traces:** one log record and one server span per request, sent as OTLP/HTTP JSON every 2
  seconds. Logs and spans share trace IDs.
- **Incidents:** the last `INCIDENT_DURATION_SECONDS` of every `INCIDENT_EVERY_SECONDS` window, so 7 minutes
  after start by default.
  - **Symptoms:** the DB pool is full, `/checkout` takes 0.5–2 s, and 35% of its requests return 503 with
    `db pool exhausted: …` errors.
  - **Background errors:** at all times, about 1% of requests return 500 with a `TypeError`.
- **Sentry, if `SENTRY_DSN` is set:**
  - **What's sent:** the 500s and 503s, as `TypeError` and `DbPoolExhaustedError` events. Each carries the
    same trace ID as its span, so it can be followed into SigNoz or Datadog.
  - **Limits:** at most one event per type per `SENTRY_MIN_INTERVAL_SECONDS` (60), and `SENTRY_MAX_EVENTS`
    (200) per run, to stay inside a free plan's quota.
- **Self-test:** `node testbed/sample-app/server.mjs --selftest` simulates traffic and prints the metrics,
  record counts and queued Sentry events, without opening sockets or sending anything.

### What provisioning-test.sh checks

```mermaid
sequenceDiagram
  participant T as provisioning-test.sh
  participant O as Orchestrator
  participant K as Kubernetes
  participant S as submcp pods
  participant V as Datadog and Sentry

  T->>O: port-forward 13000, initialize with the MCP token
  T->>O: list_active_providers: all asleep
  loop prometheus, grafana, signoz
    T->>O: discover_provider_tools, retried while "still starting"
    O->>K: scale submcp-ID 0 → 1, wait for readiness
    O->>S: tools/list
    T->>O: invoke_provider_tool with a real read tool
    O->>S: tools/call, returns live data from the backend
  end
  opt Datadog or Sentry enabled
    T->>O: discover_provider_tools: no write tools visible
    T->>O: search_datadog_logs or search_issues
    O->>V: tools/call over HTTPS
  end
  T->>K: probe pod calls submcp-grafana without the provider token
  T->>K: wait until all three are scaled to 0
  T->>O: discover_provider_tools again, timing the warm wake
  T->>T: print the summary table
```

| Check | Passes when |
|-------|-------------|
| Cold start | The first `discover_provider_tools` wakes the pod and returns a wrapped tool list. The time includes the image pull on a new cluster. |
| Live data | `execute_query` (PromQL rate by route) finds `/checkout`, `list_datasources` finds `Prometheus`, and `signoz_list_services` finds `checkout-service`. It retries for up to 2 minutes while data is ingested. |
| Hosted providers | Datadog and Sentry connect, show no write tools, and return the sample app's data: `search_datadog_logs` finds `checkout-service`, and `search_issues` finds `TypeError` or `DbPoolExhaustedError`. For Datadog, the arguments are built from the tool's own schema, which is printed if the call fails. |
| Provider token | A pod without the token gets 401 or 403 from `submcp-grafana`, or can't reach it if the CNI enforces NetworkPolicy. |
| Scale to zero | All three Deployments reach 0 replicas within `IDLE_TIMEOUT` plus 3 minutes. |
| Warm wake | Each provider starts again from zero, with the image already on the node. |

It ends with a table of cold-start time, warm-wake time, tool count and read result per provider. It exits
non-zero if any check failed. A tool error is never counted as data.

### Use the test bed from Claude Code

```bash
kubectl -n observability-mcp port-forward svc/uomcp-unified-observability-mcp 13000:3000 &
claude mcp add --transport http uomcp-testbed http://localhost:13000/mcp \
  --header "Authorization: Bearer $(cat testbed/.state/mcp-token)"
```

Then, during an incident window, ask: *"checkout-service is returning 503s. Find the cause."*

### Troubleshooting

| Symptom | Cause and fix |
|---------|---------------|
| `compose build requires buildx 0.17.0 or later` | An old `docker-buildx` plugin. `up.sh` no longer builds through Compose, so the test bed is unaffected. To fix it for other projects, check `~/.docker/cli-plugins/docker-buildx`, which overrides plugins installed elsewhere. |
| `Bind for 127.0.0.1:3000 failed: port is already allocated` | Another container publishes that port: find it with `docker ps --filter publish=3000` and stop it. On macOS, `lsof` shows the Docker VM's port forwarder (such as `vesseld` or `com.docker.backend`) holding the port. Don't kill it. |
| SigNoz never becomes ready | Usually too little memory for ClickHouse. Check `docker logs signoz-telemetrystore-clickhouse-0-0` and give Docker about 8 GB. |
| A provider stays "still starting" | `kubectl -n observability-mcp get pods` and `kubectl -n observability-mcp describe deploy submcp-<id>`: usually an image pull or a failing readiness probe. |
| `provisioning-test.sh`: `mcp-token not found` | `up.sh` didn't finish. Re-run it; it resumes safely. |
| Datadog returns 401 or 403 | Check the token or keys and `DD_SITE`, and that **MCP Access** is on in Datadog's Organization Settings. |
| `search_datadog_logs` finds nothing | `DD_API_KEY` wasn't set when `up.sh` ran, so the collector isn't exporting to Datadog. Re-run `up.sh` with it exported. New logs also take a minute to be indexed. |
| `search_issues` finds nothing | `SENTRY_DSN` wasn't set when `up.sh` ran. The first `TypeError` reaches Sentry within about a minute of the app starting. |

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
