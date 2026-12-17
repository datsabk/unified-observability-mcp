import { inject } from "light-my-request";
import type { RequestListener } from "node:http";

export const PROTOCOL_VERSION = "2025-06-18";

export interface RpcResult {
  status: number;
  headers: import("node:http").OutgoingHttpHeaders;
  /** Parsed JSON-RPC message (from JSON or the first SSE `data:` line). */
  message: any;
  raw: string;
}

function parseBody(raw: string, contentType: string | undefined): any {
  if (!raw) return undefined;
  if (contentType?.includes("text/event-stream")) {
    const data = raw.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    return data.find((d) => "result" in d || "error" in d) ?? data[0];
  }
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export async function http(
  app: RequestListener,
  opts: { method?: string; url: string; token?: string; session?: string; body?: unknown; headers?: Record<string, string> },
): Promise<RpcResult> {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
    ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    ...(opts.session ? { "mcp-session-id": opts.session } : {}),
    ...opts.headers,
  };
  const res = await inject(app, {
    method: (opts.method ?? "POST") as "POST",
    url: opts.url,
    headers,
    ...(opts.body !== undefined ? { payload: JSON.stringify(opts.body) } : {}),
  });
  return { status: res.statusCode, headers: res.headers, raw: res.payload, message: parseBody(res.payload, res.headers["content-type"] as string | undefined) };
}

let nextId = 1;

export async function initialize(app: RequestListener, token?: string, headers?: Record<string, string>) {
  const res = await http(app, {
    url: "/mcp",
    token,
    headers,
    body: { jsonrpc: "2.0", id: nextId++, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "test", version: "1" } } },
  });
  const session = res.headers["mcp-session-id"] as string | undefined;
  if (session) await http(app, { url: "/mcp", token, session, body: { jsonrpc: "2.0", method: "notifications/initialized" } });
  return { ...res, session };
}

export async function rpc(app: RequestListener, token: string | undefined, session: string | undefined, method: string, params: unknown = {}) {
  return http(app, { url: "/mcp", token, session, body: { jsonrpc: "2.0", id: nextId++, method, params } });
}

export async function callTool(app: RequestListener, token: string, session: string, name: string, args: Record<string, unknown> = {}) {
  const res = await rpc(app, token, session, "tools/call", { name, arguments: args });
  return res.message?.result as { content: Array<{ type: string; text: string }>; isError?: boolean } | undefined;
}

export const textOf = (r: { content: Array<{ type: string; text?: string }> } | undefined) =>
  (r?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
