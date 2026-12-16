# Unified Observability MCP Orchestrator

A cloud-native, open-source Model Context Protocol (MCP) server that unifies multiple observability backends (Datadog, Grafana/Mimir/Loki/Tempo, SigNoz, Prometheus, Sentry, etc.) behind a single Streamable HTTP endpoint.

## Key Features
- **Dual-Driver Architecture:**
  - `k8s-pod`: Dynamically provisions Kubernetes `Secret`, `Deployment`, and `Service` manifests for OSS/self-hosted sub-MCPs, wakes them from 0 replicas on demand, and scales idle pods back to 0.
  - `remote-http`: Connects directly to vendor-hosted SaaS MCP endpoints with injected auth headers.
- **Context-Window Safe Meta-Tools:** Exposes `list_active_providers`, `discover_provider_tools`, and `invoke_provider_tool` so your AI agent only loads schemas it needs.
- **Persistent Incident Memory:** Stores Markdown post-mortems and indexes them in SQLite FTS5 on a Persistent Volume (`/data/memory`) via `search_incident_memory` and `save_incident_note`.
- **Control Plane REST API:** Ready for a web UI via `/api/providers`, `/api/providers/:id/enable`, and `/api/providers/:id/disable`.

## Quickstart

### Local Development
```bash
npm install
npm run dev
```

### Build & Deploy to Kubernetes
```bash
docker build -t ghcr.io/your-org/unified-observability-mcp:0.1.0 .
kubectl apply -f k8s/deploy.yaml
```

### Connect Claude Code / Desktop
```bash
kubectl port-forward -n observability-mcp svc/unified-observability-mcp 3000:3000
claude mcp add --transport http unified-observability http://localhost:3000/mcp
```
