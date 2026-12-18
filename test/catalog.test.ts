import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { loadConfigFromString } from "../src/config.js";
import { allowedByPolicy } from "../src/tools.js";

// The provider catalog shipped in config.yaml, and its copy bundled in the Helm chart.
const catalog = fs.readFileSync(new URL("../config.yaml", import.meta.url), "utf-8");
const chartCatalog = fs.readFileSync(new URL("../charts/unified-observability-mcp/files/catalog.yaml", import.meta.url), "utf-8");
const load = (env: Record<string, string> = {}) => loadConfigFromString(catalog, env, "config.yaml");

describe("shipped provider catalog", () => {
  test("the chart bundles an identical copy of config.yaml", () => {
    assert.equal(chartCatalog, catalog);
  });

  test("datadog: endpoint follows DD_SITE (mcp.<site>/v1/mcp), defaulting to US1", () => {
    assert.equal(load().config.providers.datadog!.remote!.url, "https://mcp.datadoghq.com/v1/mcp");
    assert.equal(load({ DD_SITE: "datadoghq.eu" }).config.providers.datadog!.remote!.url, "https://mcp.datadoghq.eu/v1/mcp");
  });

  test("datadog: authenticates with a personal or service access token as a Bearer header", () => {
    const { config, providerIssues } = load({ DD_ACCESS_TOKEN: "ddpat_x" });
    assert.deepEqual(config.providers.datadog!.remote!.headers, { Authorization: "Bearer ddpat_x" });
    assert.equal(providerIssues.has("datadog"), false);
    assert.match(load().providerIssues.get("datadog")!.join(" "), /DD_ACCESS_TOKEN/);
  });

  test("datadog: write tools of the core toolset are denied, read tools allowed", () => {
    const policy = load().config.providers.datadog!.tools;
    for (const name of ["create_datadog_notebook", "edit_datadog_notebook", "delete_datadog_notebook", "append_datadog_notebook",
      "replace_datadog_notebook_section", "update_datadog_notebook_widget", "recover_datadog_notebook", "create_datadog_monitor"]) {
      assert.equal(allowedByPolicy(policy, { name }), false, name);
    }
    for (const name of ["search_datadog_logs", "get_datadog_metric", "search_datadog_spans", "get_datadog_trace", "analyze_datadog_logs"]) {
      assert.equal(allowedByPolicy(policy, { name }), true, name);
    }
  });

  test("sentry: hosted MCP limited to the read-only 'inspect' skill, with a Sentry-Bearer user token", () => {
    const { config, providerIssues } = load({ SENTRY_AUTH_TOKEN: "sntryu_x" });
    const sentry = config.providers.sentry!;
    assert.equal(sentry.remote!.url, "https://mcp.sentry.dev/mcp?skills=inspect");
    assert.deepEqual(sentry.remote!.headers, { Authorization: "Sentry-Bearer sntryu_x" });
    assert.equal(sentry.tools.readOnly, true);
    assert.equal(providerIssues.has("sentry"), false);
  });

  test("sentry and sentry-selfhosted read the same SENTRY_AUTH_TOKEN variable", () => {
    const issues = load().providerIssues;
    assert.match(issues.get("sentry")!.join(" "), /SENTRY_AUTH_TOKEN/);
    assert.match(issues.get("sentry-selfhosted")!.join(" "), /SENTRY_AUTH_TOKEN/);
  });
});
