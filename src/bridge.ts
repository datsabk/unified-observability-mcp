#!/usr/bin/env node
import http from "node:http";
import { parseArgs } from "node:util";
import { createBridgeApp } from "./bridge-app.js";
import { createLogger, errorMessage, type Level } from "./log.js";

const USAGE = `Usage: uomcp-bridge [--host 0.0.0.0] [--port 8000] [--max-sessions 20] [--idle-timeout 1800] -- <command> [args...]

Exposes a stdio-only MCP server over Streamable HTTP at /mcp (health check at /healthz).
Example: uomcp-bridge --port 8000 -- npx -y @sentry/mcp-server@4.7.0`;

const log = createLogger((process.env.LOG_LEVEL as Level | undefined) ?? "info");

function main(): void {
  const sep = process.argv.indexOf("--");
  if (sep === -1 || sep === process.argv.length - 1) {
    console.error(USAGE);
    process.exit(2);
  }
  const { values } = parseArgs({
    args: process.argv.slice(2, sep),
    options: {
      host: { type: "string", default: process.env.HOST ?? "0.0.0.0" },
      port: { type: "string", default: process.env.PORT ?? "8000" },
      "max-sessions": { type: "string", default: "20" },
      "idle-timeout": { type: "string", default: "1800" },
    },
  });
  const [command, ...args] = process.argv.slice(sep + 1);

  const bridge = createBridgeApp({
    command: command!,
    args,
    maxSessions: Number(values["max-sessions"]),
    idleTimeoutMs: Number(values["idle-timeout"]) * 1000,
    authToken: process.env.UOMCP_PROVIDER_TOKEN || undefined,
    log,
  });
  const server = http.createServer(bridge.app);
  server.listen(Number(values.port), values.host, () => {
    log.info("bridge listening", { address: `${values.host}:${values.port}`, endpoint: "/mcp", command, auth: process.env.UOMCP_PROVIDER_TOKEN ? "provider-token" : "none" });
  });

  const stop = () => {
    server.close();
    void bridge.closeAll().finally(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

try {
  main();
} catch (err) {
  log.error("failed to start bridge", { error: errorMessage(err) });
  process.exit(1);
}
