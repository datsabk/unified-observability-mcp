# Contributing

Thanks for your interest in improving the Unified Observability MCP Orchestrator. This guide covers how to set
up the project, make a change and get it merged.

## Before you start

- **Bugs and feature requests:** open a [GitHub issue](https://github.com/datsabk/unified-observability-mcp/issues).
  For a bug, include the orchestrator version, your MCP client (e.g. Claude Code, Claude Desktop), the provider
  driver involved (`k8s-pod` / `remote-http`) and the relevant log lines, with credentials removed.
- **Security vulnerabilities:** don't open a public issue. Contact the maintainer privately through the GitHub
  profile [datsabk](https://github.com/datsabk).
- **Larger changes:** open an issue first to agree on the approach. This applies to new drivers, auth, the Helm
  chart and Phase 2 features. The roadmap and known gaps are listed in the
  [README](README.md#roadmap-status).

## Development setup

1. Fork the repository and clone your fork:
   ```bash
   git clone https://github.com/<you>/unified-observability-mcp.git
   cd unified-observability-mcp
   git remote add upstream https://github.com/datsabk/unified-observability-mcp.git
   ```
2. Install dependencies. You need Node.js 22, plus a C/C++ toolchain in case `better-sqlite3` builds from source:
   ```bash
   npm install
   ```
3. Run locally with a git-ignored config. See [Local development](README.md#local-development) for why
   `memoryDir` and the `k8s-pod` providers must be changed:
   ```bash
   cp config.yaml config.local.yaml   # set memoryDir: ./data/memory, disable k8s-pod providers
   CONFIG_PATH=./config.local.yaml npm run dev
   ```
4. To work on `k8s-pod` providers, run the orchestrator inside a cluster, for example kind, k3d or minikube.
   Sub-MCP URLs are cluster-internal (`*.svc.cluster.local`):
   ```bash
   docker build -t unified-observability-mcp:dev .
   kind load docker-image unified-observability-mcp:dev     # or the equivalent for your cluster
   # set the image in k8s/deploy.yaml to unified-observability-mcp:dev, then:
   kubectl apply -f k8s/deploy.yaml
   ```

## Making a change

1. Sync with upstream and branch off `main`:
   ```bash
   git fetch upstream && git checkout -b fix/short-description upstream/main
   ```
   Prefix branch names with `feat/`, `fix/`, `docs/` or `chore/`.
2. Keep each pull request focused on one change. Commit subjects should be imperative and specific, for example
   `Fix stale sub-MCP client after scale-to-zero`.
3. Make sure the project compiles under strict TypeScript:
   ```bash
   npm run build
   ```
   There is no automated test suite or linter yet. Describe in your PR how you verified the change, such as the
   commands you ran and the MCP calls you made. Adding tests (unit tests for `src/memory.ts`, integration tests
   against a kind cluster) is very welcome.
4. Update `README.md` when you change behaviour, configuration, environment variables, ports or Kubernetes
   resources. Keep documentation in `README.md` and this file rather than adding new Markdown files.

## Adding an observability provider

New vendors should need only a declarative entry in `config.yaml`, with no changes to the routing code:

- `driver: k8s-pod` needs `image`, `port`, `mcpPath`, and optionally `args`, `env` and `secrets`. The image must
  serve MCP over Streamable HTTP. Pin a specific tag or digest, not `:latest`.
- `driver: remote-http` needs `url`, and `headers` for auth.
- Reference credentials as `${ENV_VAR}` placeholders only. Never commit real tokens, URLs containing tokens, or
  internal hostnames.
- Prefer read-only API tokens for vendor backends.
- List the provider's `signals` (`logs`, `metrics`, `traces`, `errors`, …) accurately. Agents use them to pick
  a backend.

## Pull requests

- Open the PR against `datsabk/unified-observability-mcp:main`, and describe what changed, why, and how you
  tested it.
- Link the issue it resolves (e.g. `Fixes #12`).
- A maintainer will review it. Please respond to feedback with follow-up commits; history may be squashed on merge.

## License of contributions

This project is licensed under the [GNU General Public License v3.0](LICENSE) (`GPL-3.0-only`). By submitting a
contribution, you agree that it is licensed under the same terms.
