import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createBridgeApp, type Bridge } from "../src/bridge-app.js";
import { silentLogger } from "../src/log.js";
import { http, initialize, rpc, callTool, textOf } from "./helpers/mcp-http.js";

const fixture = fileURLToPath(new URL("./fixtures/stdio-echo-server.mjs", import.meta.url));
let bridge: Bridge;

before(() => {
  bridge = createBridgeApp({
    command: process.execPath,
    args: [fixture],
    env: { ...process.env, BRIDGE_TEST_SECRET: "from-env" },
    maxSessions: 10,
    log: silentLogger,
  });
});
after(() => bridge.closeAll());

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFor = async (cond: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 25)); return cond(); };

describe("stdio-to-HTTP bridge", () => {
  test("exposes a stdio MCP server over Streamable HTTP", async () => {
    const { status, session } = await initialize(bridge.app);
    assert.equal(status, 200);
    const tools = await rpc(bridge.app, undefined, session, "tools/list");
    assert.deepEqual(tools.message.result.tools.map((t: { name: string }) => t.name).sort(), ["echo", "whoami"]);
    assert.equal(textOf(await callTool(bridge.app, "", session!, "echo", { text: "hi" })), "echo: hi");
  });

  test("passes the container environment (credentials) to the child process", async () => {
    const { session } = await initialize(bridge.app);
    const who = JSON.parse(textOf(await callTool(bridge.app, "", session!, "whoami")));
    assert.equal(who.secret, "from-env");
  });

  test("runs one child per session and kills it when the session ends", async () => {
    const a = await initialize(bridge.app);
    const b = await initialize(bridge.app);
    const pa = JSON.parse(textOf(await callTool(bridge.app, "", a.session!, "whoami"))).pid;
    const pb = JSON.parse(textOf(await callTool(bridge.app, "", b.session!, "whoami"))).pid;
    assert.notEqual(pa, pb);
    assert.equal((await http(bridge.app, { method: "DELETE", url: "/mcp", session: a.session })).status, 200);
    assert.ok(await waitFor(() => !alive(pa)), "child process should exit after DELETE");
    assert.ok(alive(pb));
  });

  test("rejects unknown sessions and non-initialize requests without a session", async () => {
    assert.equal((await rpc(bridge.app, undefined, "nope", "tools/list")).status, 404);
    assert.equal((await rpc(bridge.app, undefined, undefined, "tools/list")).status, 400);
  });

  test("serves a health endpoint for readiness probes", async () => {
    assert.equal((await http(bridge.app, { method: "GET", url: "/healthz" })).status, 200);
  });
});

describe("bundled demo server", () => {
  test("serves echo and sample_logs over stdio", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", fileURLToPath(new URL("../src/demo-server.ts", import.meta.url))] }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["echo", "sample_logs"]);
    const res = (await client.callTool({ name: "sample_logs", arguments: { service: "cart" } })) as { content: Array<{ text: string }> };
    assert.match(res.content[0]!.text, /service=cart/);
    await client.close();
  });
});

describe("bridge authentication", () => {
  const TOKEN = "t".repeat(43);
  let secured: Bridge;
  before(() => {
    secured = createBridgeApp({ command: process.execPath, args: [fixture], maxSessions: 5, authToken: TOKEN, log: silentLogger });
  });
  after(() => secured.closeAll());

  test("rejects callers without the provider token", async () => {
    assert.equal((await initialize(secured.app)).status, 401);
    assert.equal((await initialize(secured.app, "w".repeat(43))).status, 401);
  });

  test("accepts the provider token", async () => {
    const { status, session } = await initialize(secured.app, TOKEN);
    assert.equal(status, 200);
    assert.equal(textOf(await callTool(secured.app, TOKEN, session!, "echo", { text: "ok" })), "echo: ok");
  });

  test("keeps /healthz open for probes", async () => {
    assert.equal((await http(secured.app, { method: "GET", url: "/healthz" })).status, 200);
  });
});
