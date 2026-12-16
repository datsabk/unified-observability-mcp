import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

/**
 * One MCP client session per sub-MCP provider, shared by all orchestrator sessions.
 *
 * - Concurrent callers share a single connection attempt.
 * - A client is dropped as soon as its transport closes, when the provider is scaled to zero
 *   (see `invalidate`), or after a connection-level failure.
 * - Calls that fail *before reaching* the sub-MCP (unknown session after a pod restart,
 *   connection refused, not connected) are retried once on a fresh session. Other failures are
 *   never retried, because the sub-MCP may already have executed the call.
 */

export interface Endpoint {
  url: string;
  headers: Record<string, string>;
}

export interface ConnectionsOptions {
  /** Resolve (and if needed wake) the provider endpoint. `recheck` asks for a fresh health check. */
  resolve: (providerId: string, opts: { recheck: boolean }) => Promise<Endpoint>;
  /** Override for tests. Defaults to Streamable HTTP. */
  transportFactory?: (endpoint: Endpoint) => Transport | Promise<Transport>;
  /** Called when a provider looks unhealthy, so its lifecycle can re-check it. */
  onSuspect?: (providerId: string) => void;
  clientName?: string;
  clientVersion?: string;
}

const NOT_DELIVERED_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

/** True when the request certainly did not reach a live sub-MCP session, so a retry is safe. */
export function isNotDelivered(err: unknown): boolean {
  if (err instanceof StreamableHTTPError) return err.code === 404;
  const e = err as { message?: string; cause?: { code?: string } } | undefined;
  if (e?.message === "Not connected") return true;
  const code = e?.cause?.code ?? (err as { code?: unknown })?.code;
  return typeof code === "string" && NOT_DELIVERED_CODES.has(code);
}

/** True when the connection is probably broken and should not be reused. */
function isConnectionFailure(err: unknown): boolean {
  if (isNotDelivered(err)) return true;
  if (err instanceof StreamableHTTPError) return err.code !== undefined && (err.code >= 500 || err.code === 400);
  const e = err as { code?: unknown; message?: string; cause?: { code?: string } } | undefined;
  return e?.code === -32000 || e?.message === "fetch failed" || e?.cause?.code === "ECONNRESET" || e?.cause?.code === "UND_ERR_SOCKET";
}

export class SubMcpConnections {
  private readonly clients = new Map<string, Client>();
  private readonly connecting = new Map<string, Promise<Client>>();
  /** Providers whose session closed unexpectedly: the next connect re-checks their health. */
  private readonly suspect = new Set<string>();
  private readonly dropping = new WeakSet<Client>();

  constructor(private readonly opts: ConnectionsOptions) {}

  public async withClient<T>(providerId: string, fn: (client: Client) => Promise<T>): Promise<T> {
    const client = await this.get(providerId, false);
    try {
      return await fn(client);
    } catch (err) {
      if (!isConnectionFailure(err)) throw err;
      await this.drop(providerId, client);
      this.opts.onSuspect?.(providerId);
      if (!isNotDelivered(err)) throw err;
      const fresh = await this.get(providerId, true);
      return await fn(fresh);
    }
  }

  /** Drop the cached session for a provider (e.g. after scale-to-zero or a config change). */
  public async invalidate(providerId: string): Promise<void> {
    const client = this.clients.get(providerId);
    if (client) await this.drop(providerId, client);
  }

  public async closeAll(): Promise<void> {
    await Promise.all([...this.clients.entries()].map(([id, c]) => this.drop(id, c)));
  }

  private async get(providerId: string, recheck: boolean): Promise<Client> {
    const existing = this.clients.get(providerId);
    if (existing && !recheck) return existing;
    let pending = this.connecting.get(providerId);
    if (!pending) {
      pending = this.connect(providerId, recheck).finally(() => this.connecting.delete(providerId));
      this.connecting.set(providerId, pending);
    }
    return pending;
  }

  private async connect(providerId: string, recheck: boolean): Promise<Client> {
    const endpoint = await this.opts.resolve(providerId, { recheck: recheck || this.suspect.has(providerId) });
    this.suspect.delete(providerId);
    const transport = this.opts.transportFactory
      ? await this.opts.transportFactory(endpoint)
      : new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers: endpoint.headers } });
    const client = new Client({ name: this.opts.clientName ?? "unified-observability-mcp", version: this.opts.clientVersion ?? "0.0.0" }, { capabilities: {} });
    client.onclose = () => {
      if (this.clients.get(providerId) === client) this.clients.delete(providerId);
      if (!this.dropping.has(client)) {
        // Closed by the other side (pod restarted, scaled down, network): re-check before reconnecting.
        this.suspect.add(providerId);
        this.opts.onSuspect?.(providerId);
      }
    };
    await client.connect(transport);
    this.clients.set(providerId, client);
    return client;
  }

  private async drop(providerId: string, client: Client): Promise<void> {
    this.dropping.add(client);
    if (this.clients.get(providerId) === client) this.clients.delete(providerId);
    await client.close().catch(() => {});
  }
}
