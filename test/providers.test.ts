import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfigFromString, type LoadedConfig } from "../src/config.js";
import { SubMcpLifecycle } from "../src/lifecycle.js";
import { ProviderRegistry, NotFoundError, ProviderConfigError } from "../src/providers.js";
import { FakeKube } from "./helpers/fake-kube.js";
import { ProviderTokens } from "../src/provider-tokens.js";

const CATALOG = `
routing:
  logs: [datadog, grafana]
providers:
  grafana:
    name: Grafana
    driver: k8s-pod
    enabled: true
    signals: [metrics, logs, traces]
    k8s:
      image: grafana/mcp-grafana:2.7.0
      port: 8000
      secrets:
        GRAFANA_SERVICE_ACCOUNT_TOKEN: "\${GRAFANA_TOKEN}"
  datadog:
    name: Datadog
    driver: remote-http
    enabled: false
    signals: [logs, metrics]
    remote:
      url: https://mcp.example.com/mcp
      headers:
        DD-API-KEY: "\${DD_API_KEY}"
  signoz:
    name: SigNoz
    driver: k8s-pod
    enabled: false
    signals: [traces]
    k8s:
      image: signoz/signoz-mcp-server:v1.2.0
      port: 8000
`;

let dataDir: string;
let kube: FakeKube;
let invalidated: string[];
let changes: number;

function make(env: Record<string, string> = { GRAFANA_TOKEN: "t0k", DD_API_KEY: "k3y" }, opts: { kube?: boolean; warm?: boolean } = {}) {
  const loaded: LoadedConfig = loadConfigFromString(CATALOG, env);
  loaded.config.kubernetes.warmOnEnable = opts.warm ?? false;
  const lifecycle = opts.kube === false ? null : new SubMcpLifecycle(kube, { namespace: "obs", idleTimeoutMs: 60_000, wakeTimeoutMs: 5_000, pollIntervalMs: 1, sleep: async () => {} });
  const reg = new ProviderRegistry({
    loaded,
    stateFile: path.join(dataDir, "state", "providers.json"),
    lifecycle,
    invalidate: async (id) => { invalidated.push(id); },
    providerTokens: new ProviderTokens(Buffer.from("k".repeat(40))),
  });
  reg.onChange(() => changes++);
  return reg;
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "uomcp-reg-"));
  kube = new FakeKube();
  invalidated = [];
  changes = 0;
});
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

describe("ProviderRegistry", () => {
  test("provisions enabled k8s providers lazily with zero replicas", async () => {
    const reg = make();
    await reg.init();
    assert.equal(kube.deployments.get("submcp-grafana")?.replicas, 0);
    assert.equal((await reg.list()).find((p) => p.id === "grafana")?.status, "asleep");
  });

  test("starts a pod right away when warmOnEnable is set", async () => {
    const reg = make(undefined, { warm: true });
    await reg.init();
    assert.equal(kube.deployments.get("submcp-grafana")?.replicas, 1);
  });

  test("rejects enabling providers that are not in the catalog", async () => {
    const reg = make();
    await assert.rejects(reg.enable("evil"), NotFoundError);
  });

  test("rejects enabling a provider with missing credentials and names the variable", async () => {
    const reg = make({ GRAFANA_TOKEN: "t0k" });
    await assert.rejects(reg.enable("datadog"), (err: unknown) => err instanceof ProviderConfigError && /DD_API_KEY/.test(err.message));
    assert.equal((await reg.list()).find((p) => p.id === "datadog")?.status, "misconfigured");
  });

  test("persists enable/disable across restarts", async () => {
    const reg = make();
    await reg.init();
    await reg.enable("datadog");
    await reg.disable("grafana");
    const again = make();
    await again.init();
    const byId = Object.fromEntries((await again.list()).map((p) => [p.id, p.enabled]));
    assert.deepEqual(byId, { grafana: false, datadog: true, signoz: false });
  });

  test("disable tears down k8s resources, drops the client session and notifies listeners", async () => {
    const reg = make();
    await reg.init();
    const before = changes;
    await reg.disable("grafana");
    assert.equal(kube.deployments.size + kube.services.size + kube.secrets.size, 0);
    assert.deepEqual(invalidated, ["grafana"]);
    assert.ok(changes > before);
  });

  test("lists providers for a signal in routing-preference order, enabled only", async () => {
    const reg = make();
    await reg.init();
    await reg.enable("datadog");
    const logs = await reg.list({ signal: "logs", enabledOnly: true });
    assert.deepEqual(logs.map((p) => p.id), ["datadog", "grafana"]);
    assert.equal(logs[0]!.preferred, true);
    assert.deepEqual((await reg.list({ signal: "traces", enabledOnly: true })).map((p) => p.id), ["grafana"]);
  });

  test("never exposes credential values in listings", async () => {
    const reg = make();
    await reg.init();
    const text = JSON.stringify(await reg.list());
    assert.ok(!text.includes("t0k") && !text.includes("k3y"));
  });

  test("resolves remote providers to their URL and headers", async () => {
    const reg = make();
    await reg.enable("datadog");
    assert.deepEqual(await reg.resolve("datadog", { recheck: false }), { url: "https://mcp.example.com/mcp", headers: { "DD-API-KEY": "k3y" } });
  });

  test("resolves k8s providers by waking their pod", async () => {
    const reg = make();
    await reg.init();
    const ep = await reg.resolve("grafana", { recheck: false });
    assert.equal(ep.url, "http://submcp-grafana.obs.svc.cluster.local:8000/mcp");
    assert.equal(ep.headers.Authorization, `Bearer ${new ProviderTokens(Buffer.from("k".repeat(40))).token("grafana")}`);
    assert.equal(kube.deployments.get("submcp-grafana")?.readyReplicas, 1);
  });

  test("reports k8s providers as unavailable when there is no Kubernetes API", async () => {
    const reg = make(undefined, { kube: false });
    await reg.init();
    assert.equal((await reg.list()).find((p) => p.id === "grafana")?.status, "unavailable");
    await assert.rejects(reg.resolve("grafana", { recheck: false }), /Kubernetes/);
  });

  test("refuses to resolve disabled providers", async () => {
    const reg = make();
    await assert.rejects(reg.resolve("signoz", { recheck: false }), /not enabled/);
  });
});
