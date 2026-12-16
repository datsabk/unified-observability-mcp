import fs from "node:fs";
import express from "express";
import yaml from "js-yaml";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { OrchestratorConfig } from "./types.js";
import { UnifiedObservabilityOrchestrator } from "./orchestrator.js";

function loadConfig(configPath: string): OrchestratorConfig {
  const raw = fs.readFileSync(configPath, "utf-8");
  const interpolated = raw.replace(/\$\{([A-Z0-9_]+)\}/g, (_, key) => process.env[key] || "");
  return yaml.load(interpolated) as OrchestratorConfig;
}

async function main() {
  const configPath = process.env.CONFIG_PATH || "./config.yaml";
  const config = loadConfig(configPath);

  const orchestrator = new UnifiedObservabilityOrchestrator(config);
  await orchestrator.initialize();

  const app = express();
  app.use(express.json());

  app.get("/healthz", (_req, res) => res.json({ status: "ok" }));

  app.get("/api/providers", (_req, res) => {
    res.json({ providers: orchestrator.getProvidersState() });
  });

  app.post("/api/providers/:id/enable", async (req, res) => {
    try {
      await orchestrator.enableProvider(req.params.id, req.body);
      res.json({ status: "enabled", provider: req.params.id });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/providers/:id/disable", async (req, res) => {
    try {
      await orchestrator.disableProvider(req.params.id);
      res.json({ status: "disabled", provider: req.params.id });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  const transports = new Map<string, StreamableHTTPServerTransport>();

  app.post("/mcp", async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    let transport: StreamableHTTPServerTransport;

    if (sessionId && transports.has(sessionId)) {
      transport = transports.get(sessionId)!;
    } else {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          transports.set(id, transport);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) transports.delete(transport.sessionId);
      };
      await orchestrator.mcpServer.connect(transport);
    }

    await transport.handleRequest(req, res, req.body);
  });

  app.get("/mcp", async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const transport = sessionId ? transports.get(sessionId) : undefined;
    if (!transport) {
      res.status(400).send("Invalid or missing mcp-session-id");
      return;
    }
    await transport.handleRequest(req, res);
  });

  app.delete("/mcp", async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const transport = sessionId ? transports.get(sessionId) : undefined;
    if (transport) {
      await transport.close();
      transports.delete(sessionId!);
    }
    res.status(200).end();
  });

  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => {
    console.log(`Unified Observability MCP Orchestrator listening on :${port}/mcp`);
  });
}

main().catch((err) => {
  console.error("Fatal error starting orchestrator:", err);
  process.exit(1);
});
