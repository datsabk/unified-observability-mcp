import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { ProviderTokens, loadProviderTokenKey } from "../src/provider-tokens.js";
import { buildManifests } from "../src/lifecycle.js";
import type { K8sSpec } from "../src/config.js";

const KEY = "k".repeat(40);
const spec: K8sSpec = {
  image: "example/mcp:1.0.0", imagePullPolicy: "IfNotPresent", args: [], port: 8000, mcpPath: "/mcp",
  env: { SERVER_TOKEN: "$(UOMCP_PROVIDER_TOKEN)" }, secrets: {}, runAsNonRoot: false, readOnlyRootFilesystem: false,
};

describe("ProviderTokens", () => {
  test("derives a stable, provider-specific token from the key", () => {
    const a = new ProviderTokens(Buffer.from(KEY));
    const b = new ProviderTokens(Buffer.from(KEY));
    assert.equal(a.token("grafana"), b.token("grafana"));
    assert.notEqual(a.token("grafana"), a.token("signoz"));
    assert.ok(a.token("grafana").length >= 40);
    assert.ok(!a.token("grafana").includes(KEY));
  });

  test("loads the key from env or file and reports whether it is persistent", () => {
    assert.equal(loadProviderTokenKey({ UOMCP_PROVIDER_TOKEN_KEY: KEY }).persistent, true);
    const random = loadProviderTokenKey({});
    assert.equal(random.persistent, false);
    assert.ok(random.key.length >= 32);
    assert.throws(() => loadProviderTokenKey({ UOMCP_PROVIDER_TOKEN_KEY: "short" }), /32/);
  });
});

describe("buildManifests with a provider token", () => {
  const token = new ProviderTokens(Buffer.from(KEY)).token("p");
  const { deployment, secret } = buildManifests("p", spec, "obs", 1, token);
  const container = deployment.spec!.template.spec!.containers[0]!;

  test("stores the token in the provider Secret even without other secrets", () => {
    assert.equal(secret?.stringData?.UOMCP_PROVIDER_TOKEN, token);
  });

  test("injects it as the first env var so $(UOMCP_PROVIDER_TOKEN) expands in later env and args", () => {
    assert.equal(container.env?.[0]?.name, "UOMCP_PROVIDER_TOKEN");
    assert.equal(container.env?.[0]?.valueFrom?.secretKeyRef?.key, "UOMCP_PROVIDER_TOKEN");
  });

  test("rolls pods when the token changes, without exposing it", () => {
    const hash = deployment.spec!.template.metadata!.annotations!["uomcp.io/provider-token-hash"]!;
    assert.match(hash, /^[0-9a-f]{16}$/);
    assert.ok(!JSON.stringify(deployment).includes(token), "the token itself must only be in the Secret");
    const other = buildManifests("p", spec, "obs", 1, "x".repeat(43)).deployment.spec!.template.metadata!.annotations!["uomcp.io/provider-token-hash"];
    assert.notEqual(other, hash);
  });
});
