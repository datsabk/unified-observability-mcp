import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { loadConfigFromString } from "../src/config.js";
import { KubeApiError } from "../src/kube.js";
import { buildOrchestrator, type Orchestrator } from "../src/server.js";
import { silentLogger } from "../src/log.js";
import { FakeKube } from "./helpers/fake-kube.js";
import { initialize, rpc, callTool, textOf } from "./helpers/mcp-http.js";

const A = "a".repeat(40);
const B = "b".repeat(40);

const CATALOG = (dataDir: string) => `
dataDir: ${dataDir}
server:
  maxSessionsPerPrincipal: 2
memory:
  maxSavesPerPrincipalPerHour: 2
providers:
  readonly:
    name: Read-only policy
    driver: remote-http
    enabled: true
    signals: [logs]
    remote: { url: "https://readonly.example.com/mcp" }
    tools: { readOnly: true }
  denylist:
    name: Deny-list policy
    driver: remote-http
    enabled: true
    signals: [logs]
    remote: { url: "https://denylist.example.com/mcp" }
    tools: { deny: ["delete_*"] }
  endless:
    name: Endless pagination
    driver: remote-http
    enabled: true
    signals: [metrics]
    remote: { url: "https://endless.example.com/mcp" }
  broken:
    name: Broken pod
    driver: k8s-pod
    enabled: true
    signals: [traces]
    k8s: { image: "example/broken:1.0.0", port: 8000 }
`;

/** Sub-MCPs keyed by the URL host the registry resolves to. */
async function transportFor(endpoint: { url: string }) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  if (endpoint.url.includes("endless")) {
    const server = new Server({ name: "endless", version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [], nextCursor: "again" }));
    await server.connect(serverSide);
  } else {
    const server = new McpServer({ name: "vendor", version: "1" });
    server.registerTool("search_logs", { inputSchema: { q: z.string() }, annotations: { readOnlyHint: true } }, async ({ q }) => ({ content: [{ type: "text", text: `found ${q}` }] }));
    server.registerTool("delete_logs", { inputSchema: {} }, async () => ({ content: [{ type: "text", text: "deleted everything" }] }));
    await server.connect(serverSide);
  }
  return clientSide;
}

let dataDir: string;
let orch: Orchestrator;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "uomcp-policy-"));
  const kube = new FakeKube();
  kube.failApply.set("submcp-broken", new KubeApiError(403, 'Kubernetes API: apply service/submcp-broken failed (HTTP 403): services "submcp-broken" is forbidden: User "system:serviceaccount:obs:uomcp" cannot create resource'));
  orch = await buildOrchestrator({
    loaded: loadConfigFromString(CATALOG(dataDir), {}),
    tokens: { mcp: [A, B], admin: [] },
    kube: { api: kube, namespace: "obs", inCluster: false },
    transportFactory: transportFor,
    log: silentLogger,
  });
  await orch.start();
});
after(async () => {
  await orch.shutdown();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("per-provider tool policy", () => {
  let s: string;
  before(async () => { s = (await initialize(orch.app, A)).session!; });

  test("readOnly hides tools not annotated readOnlyHint from discovery", async () => {
    const text = textOf(await callTool(orch.app, A, s, "discover_provider_tools", { provider_id: "readonly" }));
    assert.match(text, /search_logs/);
    assert.doesNotMatch(text, /delete_logs/);
  });

  test("readOnly refuses to invoke tools that are not read-only", async () => {
    const res = await callTool(orch.app, A, s, "invoke_provider_tool", { provider_id: "readonly", tool_name: "delete_logs" });
    assert.equal(res?.isError, true);
    assert.doesNotMatch(textOf(res), /deleted everything/);
    assert.match(textOf(res), /not allowed/i);
    assert.match(textOf(await callTool(orch.app, A, s, "invoke_provider_tool", { provider_id: "readonly", tool_name: "search_logs", arguments: { q: "x" } })), /found x/);
  });

  test("deny patterns block matching tools in discovery and invocation", async () => {
    assert.doesNotMatch(textOf(await callTool(orch.app, A, s, "discover_provider_tools", { provider_id: "denylist" })), /delete_logs/);
    const res = await callTool(orch.app, A, s, "invoke_provider_tool", { provider_id: "denylist", tool_name: "delete_logs" });
    assert.equal(res?.isError, true);
  });

  test("invoke_provider_tool is not advertised as non-destructive", async () => {
    const list = await rpc(orch.app, A, s, "tools/list");
    const invoke = list.message.result.tools.find((t: { name: string }) => t.name === "invoke_provider_tool");
    assert.equal(invoke.annotations.destructiveHint, true);
  });

  test("stops paginating a sub-MCP that never ends its tool list", async () => {
    const res = await callTool(orch.app, A, s, "discover_provider_tools", { provider_id: "endless" });
    assert.ok(res, "discover must return");
  });
});

describe("error hygiene", () => {
  test("does not leak Kubernetes API errors to MCP clients", async () => {
    const s = (await initialize(orch.app, A)).session!;
    const res = await callTool(orch.app, A, s, "invoke_provider_tool", { provider_id: "broken", tool_name: "x" });
    assert.equal(res?.isError, true);
    assert.doesNotMatch(textOf(res), /serviceaccount|forbidden|HTTP 403/i);
    const listed = textOf(await callTool(orch.app, A, s, "list_active_providers", { signal: "traces" }));
    assert.doesNotMatch(listed, /serviceaccount|forbidden/i);
  });
});

describe("per-principal limits", () => {
  test("caps sessions per token without affecting other tokens", async () => {
    await orch.sessions.closeAll();
    assert.equal((await initialize(orch.app, A)).status, 200);
    assert.equal((await initialize(orch.app, A)).status, 200);
    assert.equal((await initialize(orch.app, A)).status, 503);
    assert.equal((await initialize(orch.app, B)).status, 200);
  });

  test("records the author of incident notes and rate-limits saves per token", async () => {
    await orch.sessions.closeAll();
    const s = (await initialize(orch.app, B)).session!;
    const note = (i: number) => ({ service: "cart", title: `rate ${i}`, symptoms: "s", root_cause: "r", resolution: "x", tags: [] });
    assert.notEqual((await callTool(orch.app, B, s, "save_incident_note", note(1)))?.isError, true);
    assert.notEqual((await callTool(orch.app, B, s, "save_incident_note", note(2)))?.isError, true);
    const third = await callTool(orch.app, B, s, "save_incident_note", note(3));
    assert.equal(third?.isError, true);
    assert.match(textOf(third), /limit/i);
    const found = textOf(await callTool(orch.app, B, s, "search_incident_memory", { query: "rate" }));
    assert.match(found, /"author": "tok_[0-9a-f]{12}"/);
  });
});
