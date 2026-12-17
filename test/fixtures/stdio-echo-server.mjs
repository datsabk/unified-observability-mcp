// Minimal stdio-only MCP server used to test the stdio-to-HTTP bridge.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "stdio-echo", version: "1.0.0" });
server.tool("echo", "Echo text back", { text: z.string() }, async ({ text }) => ({ content: [{ type: "text", text: `echo: ${text}` }] }));
server.tool("whoami", "Report pid and a test env var", {}, async () => ({
  content: [{ type: "text", text: JSON.stringify({ pid: process.pid, secret: process.env.BRIDGE_TEST_SECRET ?? null }) }],
}));
await server.connect(new StdioServerTransport());
