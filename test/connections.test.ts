import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SubMcpConnections } from "../src/connections.js";
import { ProviderStartingError } from "../src/lifecycle.js";

/** Each connect() simulates reaching a fresh sub-MCP pod with its own session. */
function fakeSubMcp() {
  const state = { connects: 0, resolves: [] as boolean[], servers: [] as McpServer[] };
  const factory = async () => {
    state.connects++;
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = new McpServer({ name: "fake", version: "1.0.0" });
    server.tool("echo", "echo", { text: z.string() }, async ({ text }) => ({ content: [{ type: "text", text }] }));
    await server.connect(serverSide);
    state.servers.push(server);
    return clientSide;
  };
  return { state, factory };
}

let sub: ReturnType<typeof fakeSubMcp>;
let suspects: string[];
let conns: SubMcpConnections;

beforeEach(() => {
  sub = fakeSubMcp();
  suspects = [];
  conns = new SubMcpConnections({
    resolve: async (_id, { recheck }) => { sub.state.resolves.push(recheck); return { url: "http://fake/mcp", headers: {} }; },
    transportFactory: sub.factory,
    onSuspect: (id) => suspects.push(id),
  });
});

const echo = (c: import("@modelcontextprotocol/sdk/client/index.js").Client, text = "hi") =>
  c.callTool({ name: "echo", arguments: { text } });

describe("SubMcpConnections", () => {
  test("reuses one client per provider", async () => {
    await conns.withClient("grafana", (c) => echo(c));
    await conns.withClient("grafana", (c) => echo(c));
    assert.equal(sub.state.connects, 1);
  });

  test("shares a single connection attempt between concurrent callers", async () => {
    await Promise.all(Array.from({ length: 5 }, () => conns.withClient("grafana", (c) => echo(c))));
    assert.equal(sub.state.connects, 1);
  });

  test("reconnects and retries once when the sub-MCP session is gone (pod restarted or scaled to zero)", async () => {
    await conns.withClient("grafana", (c) => echo(c));
    await sub.state.servers[0]!.close(); // the pod went away
    const res = (await conns.withClient("grafana", (c) => echo(c, "again"))) as { content: Array<{ text: string }> };
    assert.equal(res.content[0]!.text, "again");
    assert.equal(sub.state.connects, 2);
    assert.deepEqual(suspects, ["grafana"]);
    assert.equal(sub.state.resolves.at(-1), true, "reconnect must re-check the provider endpoint");
  });

  test("invalidate() forces a new session on the next call", async () => {
    await conns.withClient("grafana", (c) => echo(c));
    await conns.invalidate("grafana");
    await conns.withClient("grafana", (c) => echo(c));
    assert.equal(sub.state.connects, 2);
  });

  test("does not retry protocol errors returned by a healthy sub-MCP", async () => {
    await assert.rejects(conns.withClient("grafana", (c) => c.listResources()), /Method not found/i);
    assert.equal(sub.state.connects, 1);
    assert.deepEqual(suspects, []);
  });

  test("propagates provider start-up errors from the resolver", async () => {
    const c2 = new SubMcpConnections({
      resolve: async () => { throw new ProviderStartingError("grafana", 10); },
      transportFactory: sub.factory,
    });
    await assert.rejects(c2.withClient("grafana", (c) => echo(c)), ProviderStartingError);
  });
});
