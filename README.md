# Unified Observability MCP Orchestrator

A Kubernetes-native [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server that puts many
observability backends behind one Streamable HTTP endpoint. Supported backends include Datadog,
Grafana (Mimir/Loki/Tempo), SigNoz, Prometheus and Sentry.

Connecting an AI agent such as Claude straight to 5–10 vendor MCP servers floods its context window with
hundreds of overlapping tool schemas. This orchestrator avoids that:

- **Small, fixed tool surface.** The agent sees five tools: three meta-tools for discovering and calling
  vendor tools, plus two incident-memory tools. Vendor tool schemas are only loaded when the agent asks for them.
- **Sub-MCPs on demand.** Self-hosted vendor MCP servers run as Kubernetes Deployments that the orchestrator
  creates, wakes from 0 replicas on the next tool call, and scales back to 0 when idle.
- **Memory across incidents.** Root-cause notes are saved as Markdown on a PersistentVolume, indexed
  with SQLite FTS5, and searchable by future investigations.

> **Status:** early Phase 1 prototype (`v0.1.0`). It is not production-ready. Read
> [Known limitations](#known-limitations) before deploying it anywhere shared.

---

## Contents

- [Architecture](#architecture)
- [MCP tools](#mcp-tools)
- [Configuration](#configuration)
- [Local development](#local-development)
- [Build](#build)
- [Deploy to Kubernetes](#deploy-to-kubernetes)
- [Control plane REST API](#control-plane-rest-api)
- [Roadmap status](#roadmap-status)
- [Known limitations](#known-limitations)
- [Contributing](#contributing)
- [License](#license)

---

## Architecture

```text
 ┌──────────────────────┐   Streamable HTTP (POST/GET/DELETE /mcp)
 │ Claude / AI agent    │ ◄──────────────────────────────────────────┐
 └──────────────────────┘                                            │
                                                                     ▼
 ┌─────────────────────────── Unified MCP Orchestrator (Node.js, :3000) ───────────────────────────┐
 │                                                                                                  │
 │  MCP meta-tools                  Control REST API               Incident memory                  │
 │  • list_active_providers         • GET  /api/providers          • search_incident_memory          │
 │  • discover_provider_tools       • POST /api/providers/:id/     • save_incident_note              │
 │  • invoke_provider_tool                 enable | disable          (Markdown + SQLite FTS5)        │
 │            │                                                              │                      │
 │            ▼                                                              │                      │
 │  Sub-MCP client cache (one MCP client per provider)                       │                      │
 └────────────┬───────────────────────────────────┬──────────────────────────┼──────────────────────┘
              │ driver: k8s-pod                   │ driver: remote-http      │ read / write
              ▼                                   ▼                          ▼
 ┌───────────────────────────────┐   ┌──────────────────────────┐   ┌──────────────────────────────┐
 │ Sub-MCP fleet (same namespace)│   │ Vendor-hosted MCP (SaaS) │   │ PVC mounted at /data/memory  │
 │ submcp-<id> Secret            │   │ e.g. Datadog, with auth  │   │ • inc-<ts>-<service>.md      │
 │ submcp-<id> Deployment (0⇄1)  │   │ headers from config      │   │ • memory_index.sqlite (FTS5) │
 │ submcp-<id> ClusterIP Service │   └──────────────────────────┘   └──────────────────────────────┘
 └───────────────────────────────┘
```

### What happens on a tool call

```text
agent ──list_active_providers──────────────► orchestrator: returns enabled providers + their signals
agent ──discover_provider_tools(grafana)───► orchestrator
                                               ├─ k8s-pod: read Deployment submcp-grafana
                                               │     replicas == 0 → patch scale to 1
                                               │     poll readyReplicas every 1.5s (45s timeout)
                                               ├─ open (or reuse cached) MCP client to
                                               │     http://submcp-grafana.<ns>.svc.cluster.local:<port><mcpPath>
                                               └─ tools/list on the sub-MCP → returned to agent
agent ──invoke_provider_tool(grafana, …)───► orchestrator ─ tools/call on the sub-MCP → result returned as-is

idle reaper (every 60s): any k8s-pod provider idle > idleTimeoutSeconds (default 1800s) → scale to 0
```

### Code map

| Path | Responsibility |
|------|----------------|
| `src/index.ts` | Loads `config.yaml` (with `${ENV_VAR}` substitution); starts the Express app with `/healthz`, the REST API and the MCP Streamable HTTP session handling. |
| `src/orchestrator.ts` | Registers the five MCP tools, enables and disables providers, and caches the client connection to each sub-MCP. |
| `src/k8s-lifecycle.ts` | Creates or replaces each provider's Secret, Deployment and Service; wakes providers from zero; runs the idle scale-to-zero reaper. |
| `src/memory.ts` | Incident memory: Markdown files with YAML frontmatter, plus an SQLite FTS5 index. |
| `src/types.ts` | Types for the config file and incident notes. |
| `config.yaml` | The provider catalog. Copied into the image at `/app/config.yaml`. |
| `k8s/deploy.yaml` | Namespace, ServiceAccount, Role and RoleBinding, PVC, orchestrator Deployment and Service. |
| `Dockerfile` | Two-stage `node:22-slim` build. |

---

## MCP tools

| Tool | Purpose |
|------|---------|
| `list_active_providers` | Lists the enabled providers with their driver and signals (`logs`, `metrics`, `traces`, …). |
| `discover_provider_tools` | `provider_id` → the provider's tool list and input schemas. Wakes its pod if it is scaled to zero. |
| `invoke_provider_tool` | `provider_id`, `tool_name`, `arguments` → forwards the call to that sub-MCP. |
| `search_incident_memory` | `query`, optional `service` → up to 5 matching incident notes. |
| `save_incident_note` | `service`, `title`, `symptoms`, `root_cause`, `resolution`, `tags[]` → writes a Markdown note and indexes it. |

---

## Configuration

The orchestrator reads its config from `CONFIG_PATH` (default `./config.yaml`). Every `${VAR}` placeholder is
replaced with that environment variable's value at startup. A variable that isn't set becomes an empty string.

```yaml
namespace: observability-mcp   # namespace where sub-MCP Deployments/Services/Secrets are created
idleTimeoutSeconds: 1800       # scale k8s-pod sub-MCPs to 0 after this much inactivity
memoryDir: /data/memory        # incident memory directory (PVC mount in-cluster)

providers:
  grafana:                     # provider id (used in tool calls and resource names: submcp-grafana)
    name: Grafana (Mimir / Loki / Tempo)
    driver: k8s-pod            # k8s-pod | remote-http
    enabled: true
    signals: ["metrics", "logs", "traces", "dashboards"]
    k8s:
      image: "grafana/mcp-grafana:latest"
      port: 8000
      mcpPath: "/mcp"          # Streamable HTTP path exposed by the sub-MCP
      args: ["--transport", "streamable-http", "--address", "0.0.0.0:8000"]
      env:                     # plain env vars on the sub-MCP container
        GRAFANA_URL: "${GRAFANA_URL}"
      secrets:                 # written to Secret submcp-<id>-secret, injected via secretKeyRef
        GRAFANA_SERVICE_ACCOUNT_TOKEN: "${GRAFANA_TOKEN}"

  datadog:
    name: Datadog
    driver: remote-http
    enabled: true
    signals: ["logs", "metrics", "traces", "apm"]
    remote:
      url: "https://mcp.datadoghq.com"
      headers:
        Authorization: "Bearer ${DD_API_TOKEN}"
```

To add a vendor, add a declarative entry under `providers`. A `k8s-pod` provider's image must serve MCP over
**Streamable HTTP**, because stdio-only servers are not bridged yet. Pin image tags rather than using `:latest`.

### Environment variables

| Variable | Used by | Default / notes |
|----------|---------|-----------------|
| `CONFIG_PATH` | orchestrator | `./config.yaml`, which resolves to `/app/config.yaml` in the image. `k8s/deploy.yaml` sets it explicitly. |
| `PORT` | orchestrator | `3000` |
| `KUBECONFIG` | Kubernetes client | Inside a pod, the in-cluster ServiceAccount is used. Outside the cluster, `~/.kube/config` (or `KUBECONFIG`) is used. |
| `DD_API_TOKEN` | `datadog` provider | Datadog auth header |
| `GRAFANA_URL`, `GRAFANA_TOKEN` | `grafana` provider | Grafana URL and service-account token |
| `SIGNOZ_URL`, `SIGNOZ_API_KEY` | `signoz` provider | disabled by default |
| `PROMETHEUS_URL` | `prometheus` provider | disabled by default |

---

## Local development

**Prerequisites:**

- Node.js 22. This matches the Dockerfile.
- npm.
- A C/C++ toolchain (`python3`, `make` and `g++`, or the Xcode Command Line Tools). `better-sqlite3` needs it to
  compile from source when no prebuilt binary matches your platform.
- Optional: a `kubectl` context, for exercising `k8s-pod` providers.

```bash
npm install

# The default config writes memory to /data/memory, which usually doesn't exist on a laptop (on macOS
# the orchestrator exits with ENOENT). k8s-pod providers are only reachable from inside the cluster
# (*.svc.cluster.local), so turn them off locally.
cp config.yaml config.local.yaml          # git-ignored
#   edit config.local.yaml:
#     memoryDir: ./data/memory            # git-ignored
#     providers.grafana.enabled: false

export DD_API_TOKEN=...                   # only for the providers you leave enabled
CONFIG_PATH=./config.local.yaml npm run dev
# → Unified Observability MCP Orchestrator listening on :3000/mcp
```

Check that it is running and connect Claude Code:

```bash
curl http://localhost:3000/healthz        # {"status":"ok"}
claude mcp add --transport http unified-observability http://localhost:3000/mcp
```

---

## Build

```bash
npm run build        # tsc → dist/
npm start            # node dist/index.js

docker build -t <registry>/unified-observability-mcp:0.1.0 .
docker push <registry>/unified-observability-mcp:0.1.0
```

`config.yaml` is copied into the image at build time, so catalog changes need a rebuild. Alternatively, mount a
ConfigMap over `/app/config.yaml`.

---

## Deploy to Kubernetes

1. **Point the manifest at your image.** In `k8s/deploy.yaml`, replace the placeholder
   `ghcr.io/your-org/unified-observability-mcp:0.1.0`. Also adjust `GRAFANA_URL`, which defaults to
   `http://grafana.monitoring.svc.cluster.local`.
2. **Apply the manifests:**
   ```bash
   kubectl apply -f k8s/deploy.yaml
   ```
3. **Provide credentials.** Secret refs are `optional: true`, so the pod starts without them. Restart it after
   creating the Secret:
   ```bash
   kubectl -n observability-mcp create secret generic orchestrator-provider-creds \
     --from-literal=DD_API_TOKEN=... \
     --from-literal=GRAFANA_TOKEN=...
   kubectl -n observability-mcp rollout restart deployment/unified-observability-mcp
   ```
4. **Connect your agent:**
   ```bash
   kubectl port-forward -n observability-mcp svc/unified-observability-mcp 3000:3000
   claude mcp add --transport http unified-observability http://localhost:3000/mcp
   ```

### Resources

| Created by | Resource | Details |
|------------|----------|---------|
| `k8s/deploy.yaml` | Namespace `observability-mcp` | |
| | ServiceAccount `unified-mcp-orchestrator` | |
| | Role `submcp-lifecycle-manager` and RoleBinding | Namespace-scoped. Covers `deployments`, `deployments/scale`, `services` and `secrets`. |
| | PVC `mcp-incident-memory-pvc` | 5Gi, `ReadWriteOnce`, mounted at `/data/memory` |
| | Deployment and Service `unified-observability-mcp` | 1 replica; ClusterIP on port 3000 |
| Orchestrator at runtime, per `k8s-pod` provider | Secret `submcp-<id>-secret` | From `k8s.secrets` |
| | Deployment `submcp-<id>` | Requests 50m CPU / 128Mi memory; limits 500m / 512Mi |
| | ClusterIP Service `submcp-<id>` | On `k8s.port` |

---

## Control plane REST API

These endpoints change providers at runtime without a restart. The changes are held **in memory only**, so they
are lost when the orchestrator restarts.

```bash
curl http://localhost:3000/api/providers
curl -X POST http://localhost:3000/api/providers/signoz/enable  -H 'Content-Type: application/json' -d '{}'
curl -X POST http://localhost:3000/api/providers/signoz/disable
```

`enable` accepts an optional JSON body, which is shallow-merged over the provider's config. Disabling a `k8s-pod`
provider deletes its Deployment, Service and Secret.

---

## Roadmap status

| Area | Feature | Status |
|------|---------|--------|
| Phase 1 core | Dual-driver routing (`k8s-pod` and `remote-http`) | ✅ Implemented |
| | Dynamic pod lifecycle and scale-to-zero (default 30 min) | ⚠️ Implemented. Wake-up is fragile; see limitations. |
| | Context-window-safe meta-tools and `tools/list_changed` | ✅ Implemented |
| | Persistent incident memory (Markdown + SQLite FTS5 on a PVC) | ⚠️ Implemented. Search has gaps; see limitations. |
| | Stdio-to-HTTP bridge for stdio-only vendors (e.g. Sentry) | ❌ Not started |
| | Control plane REST API | ⚠️ Implemented. Unauthenticated, and changes aren't persisted. |
| | Helm chart / ArtifactHub | ❌ Not started (raw manifests only) |
| Phase 2 | Orchestration console UI | ❌ Not started |
| | Continuous telemetry wastage detection (CronJob) | ❌ Not started |
| | Telemetry optimization dashboard and OTel Collector snippets | ❌ Not started |
| | Incident memory and runbook browser UI | ❌ Not started |
| Phase 3 | Autonomous remediation PRs, alert-triggered RCA, multi-cluster | ❌ Not started |

---

## Known limitations

- **One MCP client session at a time.** All sessions share a single `McpServer` instance. With the MCP SDK
  version currently resolved (1.32.x), a second session's `connect()` throws `Already connected to a transport`.
- **No authentication** on `/mcp` or `/api/*`. Anyone who can reach the Service can query every backend with
  the orchestrator's credentials, or register a provider that runs any container image. Only expose it through
  `kubectl port-forward` or an authenticating proxy.
- **Wake-up from zero is fragile.**
  - The cached sub-MCP client isn't reset when a pod is scaled down, so later calls reuse a stale session.
  - Sub-MCP pods have no readiness probe.
  - Calls that arrive while a pod is still starting don't wait for it.
- **Memory search** fails on hyphenated terms (e.g. `db-pool`) and on the words `AND`, `OR` and `NOT`.
  Results aren't ranked by relevance. Two notes saved in the same millisecond collide and one is lost.
- **Tool output is returned verbatim.** Sub-MCP results aren't wrapped in delimiters, so a defence against prompt
  injection from log payloads is still to do.
- **No lockfile, tests or CI yet.**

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
