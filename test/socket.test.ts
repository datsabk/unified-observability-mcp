/**
 * End-to-end tests over real sockets with the real Streamable HTTP client/server transports.
 * They are skipped automatically where the environment forbids listening on a port (some
 * developer sandboxes); CI always runs them.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { loadConfigFromString } from "../src/config.js";
import { buildOrchestrator, type Orchestrator } from "../src/server.js";
import { createBridgeApp, type Bridge } from "../src/bridge-app.js";
import { silentLogger } from "../src/log.js";

const TOKEN = "s".repeat(40);

async function canListen(): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(0, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

function listen(handler: http.RequestListener, port = 0): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
const portOf = (s: http.Server) => (s.address() as net.AddressInfo).port;
const closeServer = (s: http.Server) => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); });

/** A stateful sub-MCP server; restarting it loses all sessions, like a pod being rescheduled. */
function subMcpApp(generation: number) {
  const app = express();
  app.use(express.json());
  const transports = new Map<string, StreamableHTTPServerTransport>();
  app.all("/mcp", async (req, res) => {
    const sid = req.headers["mcp-session-id"] as string | undefined;
    if (sid) {
      const t = transports.get(sid);
      if (!t) return void res.status(404).json({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
      return void (await t.handleRequest(req, res, req.body));
    }
    if (!isInitializeRequest(req.body)) return void res.status(400).end();
    const server = new McpServer({ name: "real-sub", version: "1.0.0" });
    server.tool("ping", "ping", { n: z.number() }, async ({ n }) => ({ content: [{ type: "text", text: `pong ${n} from generation ${generation}` }] }));
    const t: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), onsessioninitialized: (id) => void transports.set(id, t) });
    await server.connect(t);
    await t.handleRequest(req, res, req.body);
  });
  return app;
}

async function connectClient(url: string, token?: string): Promise<Client> {
  const client = new Client({ name: "socket-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}));
  return client;
}

const textOf = (r: unknown) => ((r as { content: Array<{ type: string; text: string }> }).content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");

const listenable = await canListen();
const reason = listenable ? false : "listening on sockets is not permitted in this environment";

describe("over real sockets", { skip: reason }, () => {
  let dataDir: string;
  let sub: http.Server;
  let subPort: number;
  let orch: Orchestrator;
  let orchServer: http.Server;
  let orchUrl: string;
  let bridge: Bridge;
  let bridgeServer: http.Server;

  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "uomcp-sock-"));
    sub = await listen(subMcpApp(1));
    subPort = portOf(sub);
    const yaml = `
dataDir: ${dataDir}
providers:
  real:
    name: Real
    driver: remote-http
    enabled: true
    signals: [metrics]
    remote:
      url: http://127.0.0.1:${subPort}/mcp
      allowInsecureHttp: true
`;
    orch = await buildOrchestrator({ loaded: loadConfigFromString(yaml, {}), tokens: { mcp: [TOKEN], admin: [] }, kube: null, log: silentLogger });
    orchServer = await listen(orch.app);
    await orch.start();
    orchUrl = `http://127.0.0.1:${portOf(orchServer)}/mcp`;

    const fixture = fileURLToPath(new URL("./fixtures/stdio-echo-server.mjs", import.meta.url));
    bridge = createBridgeApp({ command: process.execPath, args: [fixture], maxSessions: 5, log: silentLogger });
    bridgeServer = await listen(bridge.app);
  });

  after(async () => {
    await orch?.shutdown();
    await bridge?.closeAll();
    for (const s of [orchServer, sub, bridgeServer]) if (s) await closeServer(s);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test("rejects SDK clients without a token", async () => {
    await assert.rejects(connectClient(orchUrl));
  });

  test("serves concurrent SDK clients and proxies tool calls", async () => {
    const [a, b] = await Promise.all([connectClient(orchUrl, TOKEN), connectClient(orchUrl, TOKEN)]);
    const [ra, rb] = await Promise.all([
      a.callTool({ name: "invoke_provider_tool", arguments: { provider_id: "real", tool_name: "ping", arguments: { n: 1 } } }),
      b.callTool({ name: "invoke_provider_tool", arguments: { provider_id: "real", tool_name: "ping", arguments: { n: 2 } } }),
    ]);
    assert.match(textOf(ra), /pong 1 from generation 1/);
    assert.match(textOf(rb), /pong 2 from generation 1/);
    await Promise.all([a.close(), b.close()]);
  });

  test("recovers transparently when the sub-MCP restarts and forgets its sessions", async () => {
    const c = await connectClient(orchUrl, TOKEN);
    const call = (n: number) => c.callTool({ name: "invoke_provider_tool", arguments: { provider_id: "real", tool_name: "ping", arguments: { n } } });
    assert.match(textOf(await call(1)), /generation 1/);
    await closeServer(sub);
    sub = await listen(subMcpApp(2), subPort);
    const after = await call(2);
    assert.notEqual((after as { isError?: boolean }).isError, true, textOf(after));
    assert.match(textOf(after), /pong 2 from generation 2/);
    await c.close();
  });

  test("bridges a stdio MCP server over real HTTP", async () => {
    const c = await connectClient(`http://127.0.0.1:${portOf(bridgeServer)}/mcp`);
    assert.equal(textOf(await c.callTool({ name: "echo", arguments: { text: "wire" } })), "echo: wire");
    await c.close();
  });
});
