# Contributing

Thanks for your interest in improving the Unified Observability MCP. This guide covers how to set up the
project, make a change and get it merged.

## Before you start

- **Bugs and feature requests:** open a [GitHub issue](https://github.com/datsabk/unified-observability-mcp/issues).
  For a bug, include:
  - the version (`/api/providers` responses and the startup log show it);
  - your MCP client;
  - the provider driver involved;
  - the relevant JSON log lines. Logs redact credentials, but check them before posting.
- **Security vulnerabilities:** don't open a public issue. Contact the maintainer privately through the GitHub
  profile [datsabk](https://github.com/datsabk), or use GitHub's private vulnerability reporting if it is
  enabled on the repository.
- **Larger changes:** open an issue first to agree on the approach. This applies to new drivers, auth changes,
  chart structure and Phase 2 features. See the [roadmap](README.md#roadmap-and-prd-coverage).

## Development setup

1. Fork, clone and add the upstream remote:
   ```bash
   git clone https://github.com/<you>/unified-observability-mcp.git
   cd unified-observability-mcp
   git remote add upstream https://github.com/datsabk/unified-observability-mcp.git
   ```
2. Install dependencies. You need Node.js 22 or 24, plus a C/C++ toolchain in case `better-sqlite3` compiles from
   source. Install scripts are allowed only for the packages in `allowScripts` in `package.json`:
   ```bash
   npm install
   ```
3. Run the orchestrator locally (details in [Local development](README.md#local-development)):
   ```bash
   export MCP_AUTH_TOKENS=$(npm run -s token)
   npm run dev
   ```
4. For `k8s-pod` providers, use a local kind cluster:
   ```bash
   docker build -t uomcp:dev . && kind load docker-image uomcp:dev
   helm install uomcp charts/unified-observability-mcp -n observability-mcp --create-namespace \
     --set image.repository=uomcp --set image.tag=dev --set image.pullPolicy=Never --set providers.demo.enabled=true
   ./scripts/e2e-smoke.sh
   ```
   For provider, catalog or lifecycle changes, also run `./testbed/up.sh` and
   `./testbed/provisioning-test.sh`, which test against live Prometheus, Grafana and SigNoz (and Datadog and
   Sentry if you export their credentials). See [Test bed](README.md#test-bed).

## Making a change

1. Branch off `main`, and prefix the branch name with `feat/`, `fix/`, `docs/` or `chore/`:
   ```bash
   git fetch upstream && git checkout -b fix/short-description upstream/main
   ```
2. **Write a failing test first**, then the fix. Tests use the built-in `node:test` runner:

   | Path | What it holds |
   |------|---------------|
   | `test/*.test.ts` | Unit and HTTP-level tests. HTTP requests are injected with `light-my-request`, so no sockets are needed. |
   | `test/helpers/fake-kube.ts` | An in-memory Kubernetes API for lifecycle and registry tests. |
   | `test/helpers/mcp-http.ts` | MCP JSON-RPC helpers. |
   | `test/socket.test.ts` | Real-socket tests. They skip themselves where listening isn't permitted. |

3. Before pushing, run:
   ```bash
   npm run typecheck && npm test && npm run build
   ./scripts/render-manifests.sh            # if you touched the chart
   diff config.yaml charts/unified-observability-mcp/files/catalog.yaml   # must be identical
   ```
4. Keep each pull request focused on one change. Commit subjects should be imperative and specific, for example
   `Fix stale sub-MCP client after scale-to-zero`.
5. Update `README.md` when you change behaviour, configuration, environment variables, ports, RBAC or Kubernetes
   resources. Keep documentation in `README.md` and this file rather than adding new Markdown files.

## Design rules

- **Fail closed.** Missing auth configuration, unknown config keys and unknown providers are errors, never
  silent defaults.
- **Treat sub-MCP output as untrusted.** Anything returned by a vendor tool, including error text and tool
  descriptions, goes through `src/untrusted.ts` before reaching the model.
- **Never log or return credentials.** Log errors as messages only, not raw objects, which may carry request
  bodies. Fields with sensitive names are redacted by `src/log.ts`, but don't rely on that.
- **Least privilege in Kubernetes.** The orchestrator's Role is limited to `submcp-<id>` names. Anything that
  needs a new verb or resource needs a strong reason in the PR.
- **Provider definitions come from the catalog.** The runtime API may only enable or disable them.

## Adding an observability provider

New vendors should need only a declarative entry in `config.yaml`, copied to
`charts/unified-observability-mcp/files/catalog.yaml`. The routing code shouldn't change.

**`k8s-pod` providers**

- Required fields: `image` (pin a tag or digest), `port`, `mcpPath`. Optional: `command`, `args`, `env`,
  `secrets`, `readinessPath`, `resources`, `runAsNonRoot`, `runAsUser`, `readOnlyRootFilesystem`.
- The image must serve MCP over Streamable HTTP. A stdio-only server must run behind the bridge.
- If the server validates the `Host` header, allow-list `$(UOMCP_SERVICE_HOST)`.

**`remote-http` providers**

- `url` must be `https`. Auth goes in `headers`.

**Every provider**

- Reference credentials only as `${ENV_VAR}` placeholders. Never commit tokens, URLs containing tokens, or
  internal hostnames.
- Prefer read-only modes and tokens, such as `--disable-write` for Grafana.
- List `signals` accurately. Agents use them to pick a backend.
- Add the provider to the routing table and to the README catalog table, with a source link for the image and
  flags.

## Pull requests

- Open the PR against `datsabk/unified-observability-mcp:main`, and describe what changed, why, and how you
  tested it.
- Include in the PR what you ran: `npm run typecheck && npm test && npm run build`, `npm audit --omit=dev`,
  `helm lint charts/unified-observability-mcp`, `node scripts/check-manifests.mjs`, and, for lifecycle, RBAC or
  chart changes, `./scripts/e2e-smoke.sh` against a kind cluster.
- Link the issue it resolves (e.g. `Fixes #12`). History may be squashed on merge.

## Releases (maintainers)

1. Bump `version` in `package.json` and both `version` and `appVersion` in
   `charts/unified-observability-mcp/Chart.yaml`.
2. Update the default orchestrator image tag in `config.yaml` and `charts/unified-observability-mcp/files/catalog.yaml`,
   then re-run `scripts/render-manifests.sh`.
3. Merge, then push the tag `v<version>`. The [release workflow](.github/workflows/release.yml) runs the tests,
   then publishes:
   - the multi-arch image to `docker.io/datsabk/unified-observability-mcp` (tags `<version>`, `<major>.<minor>`
     and `latest`), with SBOM and provenance;
   - the chart to `oci://registry-1.docker.io/datsabk/unified-observability-mcp`;
   - the Docker Hub overview (README up to "Configuration reference") and a GitHub release.

   It needs the repository secrets `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`, a Docker Hub access token with
   read/write/delete scope. To republish an existing tag, run the workflow manually with that tag.

## License of contributions

This project is licensed under the [GNU General Public License v3.0](LICENSE) (`GPL-3.0-only`). By submitting a
contribution, you agree that it is licensed under the same terms.
