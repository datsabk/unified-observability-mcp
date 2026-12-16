import { randomUUID } from "node:crypto";
import express, { type Express, type Request, type Response } from "express";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  isInitializeRequest,
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js";
import { errorMessage, type Logger } from "./log.js";

/**
 * stdio-to-Streamable-HTTP bridge (FR-105). Wraps an MCP server that only speaks stdio (e.g.
 * `npx @sentry/mcp-server`) so it can run as a k8s-pod sub-MCP with the same HTTP interface as
 * every other provider. Each HTTP session gets its own child process; messages are pumped
 * verbatim in both directions, progress notifications are routed back to the request that asked
 * for them, and the child is killed when the session ends.
 *
 * The bridge has no authentication of its own: it is meant to be reachable only by the
 * orchestrator (ClusterIP Service + NetworkPolicy).
 */

export interface BridgeOptions {
  command: string;
  args: string[];
  /** Environment for child processes (defaults to this process's environment). */
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  maxSessions: number;
  idleTimeoutMs?: number;
  log: Logger;
}

export interface Bridge {
  app: Express;
  readonly size: number;
  closeAll(): Promise<void>;
}

interface BridgeSession {
  http: StreamableHTTPServerTransport;
  child: StdioClientTransport;
  lastSeen: number;
}

type ProgressToken = string | number;

function rpcError(res: Response, status: number, message: string): void {
  if (!res.headersSent) res.status(status).json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });
}

export function createBridgeApp(opts: BridgeOptions): Bridge {
  const sessions = new Map<string, BridgeSession>();
  const env = Object.fromEntries(Object.entries(opts.env ?? process.env).filter((e): e is [string, string] => typeof e[1] === "string"));
  const app = express();
  app.disable("x-powered-by");

  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok", sessions: sessions.size });
  });

  app.all("/mcp", express.json({ limit: "4mb" }), async (req: Request, res: Response) => {
    const header = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(header) ? header[0] : header;
    if (sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return rpcError(res, 404, "Session not found");
      s.lastSeen = Date.now();
      await s.http.handleRequest(req, res, req.body);
      return;
    }
    if (req.method !== "POST" || !isInitializeRequest(req.body)) return rpcError(res, 400, "Bad Request: missing mcp-session-id header");
    if (sessions.size >= opts.maxSessions) {
      res.setHeader("Retry-After", "30");
      return rpcError(res, 503, "Too many active sessions");
    }

    const child = new StdioClientTransport({ command: opts.command, args: opts.args, env, cwd: opts.cwd, stderr: "inherit" });
    const progress = new Map<ProgressToken, string | number>();
    let closed = false;
    const http: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { http, child, lastSeen: Date.now() });
        opts.log.info("bridge session opened", { session: id, pid: child.pid, active: sessions.size });
      },
    });

    const shutdown = () => {
      if (closed) return;
      closed = true;
      if (http.sessionId) sessions.delete(http.sessionId);
      void child.close().catch(() => {});
      void http.close().catch(() => {});
      opts.log.info("bridge session closed", { session: http.sessionId, active: sessions.size });
    };

    http.onmessage = (msg: JSONRPCMessage) => {
      if (isJSONRPCRequest(msg)) {
        const token = (msg.params as { _meta?: { progressToken?: ProgressToken } } | undefined)?._meta?.progressToken;
        if (token !== undefined) progress.set(token, msg.id);
      }
      child.send(msg).catch((err) => opts.log.warn("failed to forward message to stdio server", { error: errorMessage(err) }));
    };
    child.onmessage = (msg: JSONRPCMessage) => {
      let relatedRequestId: string | number | undefined;
      if (isJSONRPCNotification(msg) && msg.method === "notifications/progress") {
        relatedRequestId = progress.get((msg.params as { progressToken: ProgressToken }).progressToken);
      }
      if (isJSONRPCResultResponse(msg) || isJSONRPCErrorResponse(msg)) {
        for (const [t, id] of progress) if (id === msg.id) progress.delete(t);
      }
      http.send(msg, relatedRequestId !== undefined ? { relatedRequestId } : undefined).catch(() => {});
    };
    child.onerror = (err) => opts.log.warn("stdio server error", { error: errorMessage(err) });
    child.onclose = shutdown;
    http.onclose = shutdown;

    try {
      await child.start();
      await http.start();
    } catch (err) {
      opts.log.error("failed to start stdio server", { command: opts.command, error: errorMessage(err) });
      shutdown();
      return rpcError(res, 502, "Failed to start the wrapped stdio MCP server");
    }
    await http.handleRequest(req, res, req.body);
  });

  let sweeper: NodeJS.Timeout | undefined;
  if (opts.idleTimeoutMs) {
    sweeper = setInterval(() => {
      const cutoff = Date.now() - opts.idleTimeoutMs!;
      for (const s of sessions.values()) if (s.lastSeen < cutoff) void s.http.close();
    }, 60_000);
    sweeper.unref();
  }

  return {
    app,
    get size() {
      return sessions.size;
    },
    async closeAll() {
      if (sweeper) clearInterval(sweeper);
      await Promise.all([...sessions.values()].map((s) => Promise.all([s.http.close().catch(() => {}), s.child.close().catch(() => {})])));
      sessions.clear();
    },
  };
}
