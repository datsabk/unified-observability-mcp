#!/usr/bin/env node
import http from "node:http";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger, errorMessage, type Level } from "./log.js";
import { buildOrchestrator, VERSION } from "./server.js";

const log = createLogger((process.env.LOG_LEVEL as Level | undefined) ?? "info");

async function main(): Promise<void> {
  const configPath = process.env.CONFIG_PATH ?? "./config.yaml";
  const loaded = loadConfig(configPath);
  const { host, port } = loaded.config.server;

  const orchestrator = await buildOrchestrator({ loaded, log });
  const server = http.createServer(orchestrator.app);
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 65_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  log.info("listening", { version: VERSION, address: `${host}:${port}`, endpoint: "/mcp", config: configPath, auth: loaded.config.auth.mode });
  await orchestrator.start();

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info("shutting down", { signal });
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    server.close();
    server.closeIdleConnections();
    orchestrator
      .shutdown()
      .catch((err) => log.error("error during shutdown", { error: errorMessage(err) }))
      .finally(() => process.exit(0));
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

process.on("unhandledRejection", (err) => log.error("unhandled promise rejection", { error: errorMessage(err) }));

main().catch((err) => {
  log.error(err instanceof ConfigError ? "invalid configuration" : "failed to start", { error: errorMessage(err) });
  process.exit(1);
});
