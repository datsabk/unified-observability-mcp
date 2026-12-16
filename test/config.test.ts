import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { loadConfigFromString } from "../src/config.js";

const minimal = (providers: string, extra = "") => `
${extra}
providers:
${providers}
`;

const grafana = `
  grafana:
    name: Grafana
    driver: k8s-pod
    enabled: true
    signals: [metrics, logs]
    k8s:
      image: grafana/mcp-grafana:2.7.0
      port: 8000
      env:
        GRAFANA_URL: "\${GRAFANA_URL}"
      secrets:
        GRAFANA_SERVICE_ACCOUNT_TOKEN: "\${GRAFANA_TOKEN}"
`;

describe("loadConfigFromString", () => {
  test("substitutes env vars after parsing, so YAML metacharacters in values cannot inject config", () => {
    const evil = 'abc"\n      injected: true\n#';
    const { config } = loadConfigFromString(minimal(grafana), { GRAFANA_URL: "http://g:3000", GRAFANA_TOKEN: evil });
    const k8s = config.providers.grafana!.k8s!;
    assert.equal(k8s.secrets.GRAFANA_SERVICE_ACCOUNT_TOKEN, evil);
    assert.deepEqual(Object.keys(k8s.secrets), ["GRAFANA_SERVICE_ACCOUNT_TOKEN"]);
  });

  test("reports missing env vars per provider instead of silently using empty strings", () => {
    const { config, providerIssues } = loadConfigFromString(minimal(grafana), { GRAFANA_URL: "http://g:3000" });
    assert.ok(config.providers.grafana);
    assert.match(providerIssues.get("grafana")!.join(" "), /GRAFANA_TOKEN/);
  });

  test("supports ${VAR:-default} and $${VAR} escapes", () => {
    const yaml = minimal(`
  sentry:
    name: Sentry
    driver: remote-http
    signals: [errors]
    remote:
      url: "\${SENTRY_URL:-https://mcp.sentry.dev/mcp}"
      headers:
        X-Literal: "$\${NOT_A_VAR}"
`);
    const { config, providerIssues } = loadConfigFromString(yaml, {});
    assert.equal(config.providers.sentry!.remote!.url, "https://mcp.sentry.dev/mcp");
    assert.equal(config.providers.sentry!.remote!.headers["X-Literal"], "${NOT_A_VAR}");
    assert.equal(providerIssues.size, 0);
  });

  test("rejects unknown keys with the offending path", () => {
    assert.throws(() => loadConfigFromString(minimal(grafana, "memoryDir: /data/memory"), {}), /memoryDir/);
  });

  test("rejects provider ids that are not DNS-label safe", () => {
    assert.throws(() => loadConfigFromString(minimal(grafana.replace("grafana:", "Grafana_Prod:")), {}), /provider id/i);
  });

  test("requires the driver-specific block", () => {
    assert.throws(
      () => loadConfigFromString(minimal(`
  p:
    name: P
    driver: k8s-pod
    signals: [metrics]
`), {}),
      /k8s/,
    );
  });

  test("requires https for remote-http unless explicitly allowed", () => {
    const remote = (extra: string) => minimal(`
  dd:
    name: DD
    driver: remote-http
    signals: [logs]
    remote:
      url: "http://mcp.example.com/mcp"${extra}
`);
    assert.throws(() => loadConfigFromString(remote(""), {}), /https/);
    assert.doesNotThrow(() => loadConfigFromString(remote("\n      allowInsecureHttp: true"), {}));
  });

  test("rejects routing entries that reference unknown providers", () => {
    assert.throws(() => loadConfigFromString(minimal(grafana, "routing:\n  logs: [nope]"), {}), /nope/);
  });

  test("applies secure defaults", () => {
    const { config } = loadConfigFromString(minimal(grafana), {});
    assert.equal(config.auth.mode, "bearer");
    assert.equal(config.kubernetes.idleTimeoutSeconds, 1800);
    assert.equal(config.providers.grafana!.k8s!.mcpPath, "/mcp");
    assert.equal(config.server.maxSessions, 100);
  });

  test("defaults nested sections even when they are omitted or empty", () => {
    for (const extra of ["", "server: {}\nauth: {}\nkubernetes: {}"]) {
      const { config } = loadConfigFromString(minimal(grafana, extra), {});
      assert.equal(config.auth.mode, "bearer");
      assert.equal(config.server.port, 3000);
      assert.equal(config.kubernetes.wakeTimeoutSeconds, 25);
    }
  });

  test("lets PORT, HOST and DATA_DIR env vars override the file", () => {
    const { config } = loadConfigFromString(minimal(grafana), { PORT: "8123", HOST: "127.0.0.1", DATA_DIR: "/tmp/x" });
    assert.equal(config.server.port, 8123);
    assert.equal(config.server.host, "127.0.0.1");
    assert.equal(config.dataDir, "/tmp/x");
  });

  test("refuses auth.mode none unless bound to loopback", () => {
    assert.throws(() => loadConfigFromString(minimal(grafana, "auth:\n  mode: none"), {}), /loopback/);
    assert.doesNotThrow(() => loadConfigFromString(minimal(grafana, "auth:\n  mode: none\nserver:\n  host: 127.0.0.1"), {}));
  });
});
