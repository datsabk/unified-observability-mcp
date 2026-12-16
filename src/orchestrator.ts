import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { OrchestratorConfig, ProviderConfig } from "./types.js";
import { K8sSubMcpManager } from "./k8s-lifecycle.js";
import { IncidentMemoryStore } from "./memory.js";

export class UnifiedObservabilityOrchestrator {
  public mcpServer: McpServer;
  private config: OrchestratorConfig;
  private k8sManager: K8sSubMcpManager;
  private memoryStore: IncidentMemoryStore;
  private clients = new Map<string, Client>();

  constructor(config: OrchestratorConfig) {
    this.config = config;
    this.k8sManager = new K8sSubMcpManager(config.namespace, config.idleTimeoutSeconds);
    this.memoryStore = new IncidentMemoryStore(config.memoryDir);

    this.mcpServer = new McpServer(
      { name: "unified-observability-mcp", version: "0.1.0" },
      { capabilities: { tools: { listChanged: true } } }
    );

    this.registerCoreTools();
  }

  public async initialize(): Promise<void> {
    for (const [id, provider] of Object.entries(this.config.providers)) {
      if (provider.enabled) {
        try {
          await this.enableProvider(id, provider);
        } catch (err) {
          console.error(`[Init] Failed to initialize provider ${id}:`, err);
        }
      }
    }
    this.k8sManager.startIdleReaper(() => this.config.providers);
  }

  public async enableProvider(providerId: string, updatedConfig?: Partial<ProviderConfig>) {
    const provider = { ...this.config.providers[providerId], ...updatedConfig, enabled: true };
    if (!provider.name) throw new Error(`Unknown provider: ${providerId}`);
    this.config.providers[providerId] = provider;

    if (provider.driver === "k8s-pod") {
      await this.k8sManager.provisionProvider(providerId, provider);
    }

    const existingClient = this.clients.get(providerId);
    if (existingClient) {
      await existingClient.close().catch(() => {});
      this.clients.delete(providerId);
    }

    await this.mcpServer.server.sendToolListChanged().catch(() => {});
  }

  public async disableProvider(providerId: string) {
    const provider = this.config.providers[providerId];
    if (!provider) throw new Error(`Unknown provider: ${providerId}`);
    provider.enabled = false;

    const existingClient = this.clients.get(providerId);
    if (existingClient) {
      await existingClient.close().catch(() => {});
      this.clients.delete(providerId);
    }

    if (provider.driver === "k8s-pod") {
      await this.k8sManager.teardownProvider(providerId);
    }

    await this.mcpServer.server.sendToolListChanged().catch(() => {});
  }

  public getProvidersState() {
    return Object.entries(this.config.providers).map(([id, p]) => ({
      id,
      name: p.name,
      driver: p.driver,
      enabled: p.enabled,
      signals: p.signals,
    }));
  }

  private async getSubMcpClient(providerId: string): Promise<Client> {
    const provider = this.config.providers[providerId];
    if (!provider || !provider.enabled) {
      throw new Error(`Provider '${providerId}' is not enabled.`);
    }

    let endpointUrl: string;
    let headers: Record<string, string> = {};

    if (provider.driver === "k8s-pod") {
      endpointUrl = await this.k8sManager.ensureAwake(providerId, provider);
    } else if (provider.driver === "remote-http" && provider.remote) {
      endpointUrl = provider.remote.url;
      headers = provider.remote.headers || {};
    } else {
      throw new Error(`Invalid driver configuration for provider '${providerId}'`);
    }

    let client = this.clients.get(providerId);
    if (client) return client;

    client = new Client({ name: "unified-mcp-router", version: "0.1.0" }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(endpointUrl), {
      requestInit: { headers },
    });

    await client.connect(transport);
    this.clients.set(providerId, client);
    return client;
  }

  private registerCoreTools() {
    this.mcpServer.tool(
      "list_active_providers",
      "List all configured observability backends (e.g., Datadog, Grafana, SigNoz, Prometheus) and which telemetry signals (logs, metrics, traces, errors) each handles.",
      {},
      async () => {
        const active = this.getProvidersState().filter((p) => p.enabled);
        return {
          content: [{ type: "text", text: JSON.stringify(active, null, 2) }],
        };
      }
    );

    this.mcpServer.tool(
      "discover_provider_tools",
      "Inspect the available tools and input schemas for a specific enabled observability provider (wakes up its K8s pod automatically if scaled down).",
      {
        provider_id: z.string().describe("The provider ID from list_active_providers (e.g., 'datadog', 'grafana', 'signoz')"),
      },
      async ({ provider_id }) => {
        const client = await this.getSubMcpClient(provider_id);
        const { tools } = await client.listTools();
        return {
          content: [{ type: "text", text: JSON.stringify(tools, null, 2) }],
        };
      }
    );

    this.mcpServer.tool(
      "invoke_provider_tool",
      "Execute a specific tool on an enabled observability sub-MCP server.",
      {
        provider_id: z.string().describe("Target observability provider ID"),
        tool_name: z.string().describe("Exact tool name discovered via discover_provider_tools"),
        arguments: z.record(z.any()).optional().describe("Arguments matching the target tool's inputSchema"),
      },
      async ({ provider_id, tool_name, arguments: toolArgs }) => {
        const client = await this.getSubMcpClient(provider_id);
        const result = await client.callTool({
          name: tool_name,
          arguments: toolArgs || {},
        });
        return result as any;
      }
    );

    this.mcpServer.tool(
      "search_incident_memory",
      "Search historical incident root-cause notes, known failure patterns, and runbooks stored on persistent memory. Always call this first when investigating an incident.",
      {
        query: z.string().describe("Keywords describing symptoms, error messages, or failure modes"),
        service: z.string().optional().describe("Optional microservice or component name filter"),
      },
      async ({ query, service }) => {
        const notes = this.memoryStore.searchNotes(query, service);
        return {
          content: [
            {
              type: "text",
              text: notes.length
                ? JSON.stringify(notes, null, 2)
                : "No matching historical incident notes found.",
            },
          ],
        };
      }
    );

    this.mcpServer.tool(
      "save_incident_note",
      "Persist a structured root-cause analysis (RCA) note to long-term storage after completing an investigation so future incidents can be resolved faster.",
      {
        service: z.string().describe("Affected service or component"),
        title: z.string().describe("Short descriptive title of the incident"),
        symptoms: z.string().describe("Observed alerts, metrics spikes, or log signatures"),
        root_cause: z.string().describe("Confirmed underlying root cause"),
        resolution: z.string().describe("Steps taken to mitigate and prevent recurrence"),
        tags: z.array(z.string()).default([]).describe("Relevant tags (e.g., ['oom', 'kafka', 'db-pool'])"),
      },
      async ({ service, title, symptoms, root_cause, resolution, tags }) => {
        const saved = this.memoryStore.saveNote({
          service,
          title,
          symptoms,
          rootCause: root_cause,
          resolution,
          tags,
        });
        return {
          content: [
            {
              type: "text",
              text: `Saved incident note '${saved.id}' to persistent memory.`,
            },
          ],
        };
      }
    );
  }
}
