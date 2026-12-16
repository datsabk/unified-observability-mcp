import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { Principal } from "./auth.js";
import { errorMessage, type Logger } from "./log.js";

/**
 * MCP Streamable HTTP sessions. Each session gets its *own* McpServer instance (an SDK server can
 * only be connected to one transport). Sessions are bound to the principal (token fingerprint)
 * that created them, expire when idle, and are capped in number.
 */

interface Session {
  id: string;
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  principalId: string;
  lastSeen: number;
}

export interface SessionOptions {
  createServer: (principal: Principal) => McpServer;
  maxSessions: number;
  maxSessionsPerPrincipal: number;
  idleTimeoutMs: number;
  log: Logger;
  now?: () => number;
}

function rpcError(res: Response, status: number, code: number, message: string): void {
  if (res.headersSent) return;
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private sweeper?: NodeJS.Timeout;
  private readonly now: () => number;

  constructor(private readonly opts: SessionOptions) {
    this.now = opts.now ?? Date.now;
  }

  public get size(): number {
    return this.sessions.size;
  }

  public async handle(req: Request, res: Response, principal: Principal): Promise<void> {
    const header = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(header) ? header[0] : header;

    if (sessionId) {
      const session = this.sessions.get(sessionId);
      // Unknown session, or a session created by a different token: indistinguishable on purpose.
      if (!session || session.principalId !== principal.id) return rpcError(res, 404, -32001, "Session not found");
      session.lastSeen = this.now();
      await session.transport.handleRequest(req, res, req.body);
      return;
    }

    if (req.method !== "POST" || !isInitializeRequest(req.body)) {
      return rpcError(res, 400, -32000, "Bad Request: missing mcp-session-id header (only an initialize request may start a session)");
    }

    const mine = () => [...this.sessions.values()].filter((s) => s.principalId === principal.id).length;
    if (this.sessions.size >= this.opts.maxSessions || mine() >= this.opts.maxSessionsPerPrincipal) {
      await this.sweep();
      if (this.sessions.size >= this.opts.maxSessions || mine() >= this.opts.maxSessionsPerPrincipal) {
        res.setHeader("Retry-After", "30");
        return rpcError(res, 503, -32000, "Too many active sessions; close unused sessions or retry later");
      }
    }

    const server = this.opts.createServer(principal);
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        this.sessions.set(id, { id, transport, server, principalId: principal.id, lastSeen: this.now() });
        this.opts.log.info("mcp session opened", { session: id, principal: principal.id, active: this.sessions.size });
      },
      onsessionclosed: (id) => {
        this.forget(id);
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) this.forget(transport.sessionId);
    };

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      this.opts.log.error("failed to start mcp session", { error: errorMessage(err) });
      await server.close().catch(() => {});
      rpcError(res, 500, -32603, "Internal error");
    }
  }

  /** Tell every connected client that the tool surface (or the providers behind it) changed. */
  public broadcastToolListChanged(): void {
    for (const s of this.sessions.values()) {
      try {
        if (s.server.isConnected()) s.server.sendToolListChanged();
      } catch {
        /* a broken session must not affect the others */
      }
    }
  }

  public async sweep(): Promise<void> {
    const cutoff = this.now() - this.opts.idleTimeoutMs;
    const idle = [...this.sessions.values()].filter((s) => s.lastSeen < cutoff);
    await Promise.all(idle.map((s) => this.close(s)));
  }

  public start(intervalMs = 60_000): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => void this.sweep(), intervalMs);
    this.sweeper.unref();
  }

  public async closeAll(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
    await Promise.all([...this.sessions.values()].map((s) => this.close(s)));
  }

  private async close(s: Session): Promise<void> {
    this.forget(s.id);
    await s.transport.close().catch(() => {});
    await s.server.close().catch(() => {});
  }

  private forget(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    this.opts.log.info("mcp session closed", { session: id, active: this.sessions.size });
    void s.server.close().catch(() => {});
  }
}
