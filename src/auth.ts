import fs from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

/**
 * Static bearer-token authentication.
 *
 * - `MCP_AUTH_TOKENS`   client tokens: may use the MCP endpoint (/mcp)
 * - `MCP_ADMIN_TOKENS`  admin tokens: may additionally use the control plane API (/api/*)
 *
 * Each accepts a comma- or newline-separated list; `<NAME>_FILE` reads the list from a file
 * (e.g. a mounted Kubernetes Secret). Tokens are compared as SHA-256 digests with
 * `timingSafeEqual`, and principals are identified by a short digest fingerprint so tokens never
 * appear in logs or session bookkeeping.
 */

export type Scope = "mcp" | "admin";

export interface Principal {
  /** Stable, non-secret fingerprint of the token, e.g. `tok_1a2b3c4d5e6f`. */
  id: string;
  scopes: Scope[];
}

export interface TokenSet {
  mcp: string[];
  admin: string[];
}

export const MIN_TOKEN_LENGTH = 32;

declare module "express-serve-static-core" {
  interface Request {
    principal?: Principal;
  }
}

function readList(env: NodeJS.ProcessEnv, name: string): string[] {
  const file = env[`${name}_FILE`];
  // A missing *_FILE (e.g. an optional Secret key that is not set) means "no tokens of this kind".
  const raw = file ? (fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "") : (env[name] ?? "");
  const tokens = raw.split(/[,\n\r]+/).map((t) => t.trim()).filter(Boolean);
  for (const t of tokens) {
    if (t.length < MIN_TOKEN_LENGTH) {
      throw new Error(`${name}: every token must be at least ${MIN_TOKEN_LENGTH} characters (generate one with: npm run token)`);
    }
  }
  return tokens;
}

export function loadAuthTokens(env: NodeJS.ProcessEnv = process.env): TokenSet {
  return { mcp: readList(env, "MCP_AUTH_TOKENS"), admin: readList(env, "MCP_ADMIN_TOKENS") };
}

const digest = (s: string) => createHash("sha256").update(s, "utf-8").digest();

export class TokenAuthenticator {
  private readonly entries: Array<{ digest: Buffer; principal: Principal }>;

  constructor(tokens: TokenSet) {
    if (tokens.mcp.length === 0 && tokens.admin.length === 0) {
      throw new Error("No auth tokens configured: set MCP_AUTH_TOKENS (and MCP_ADMIN_TOKENS for the control API), or use auth.mode: none on a loopback address for local development");
    }
    const make = (token: string, scopes: Scope[]) => {
      const d = digest(token);
      return { digest: d, principal: { id: `tok_${d.toString("hex").slice(0, 12)}`, scopes } };
    };
    this.entries = [
      ...tokens.admin.map((t) => make(t, ["admin", "mcp"])),
      ...tokens.mcp.filter((t) => !tokens.admin.includes(t)).map((t) => make(t, ["mcp"])),
    ];
  }

  public authenticate(authorization: string | undefined): Principal | null {
    const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(authorization ?? "");
    if (!m) return null;
    const d = digest(m[1]!);
    let found: Principal | null = null;
    // Compare against every entry so timing does not reveal which (if any) matched.
    for (const e of this.entries) {
      if (timingSafeEqual(e.digest, d)) found = e.principal;
    }
    return found;
  }

  public middleware(scope: Scope) {
    return (req: Request, res: Response, next: NextFunction): void => {
      const principal = this.authenticate(req.headers.authorization);
      if (!principal) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="unified-observability-mcp"');
        res.status(401).json({ error: "unauthorized", message: "missing or invalid bearer token" });
        return;
      }
      if (!principal.scopes.includes(scope)) {
        res.status(403).json({ error: "forbidden", message: `token lacks the '${scope}' scope` });
        return;
      }
      req.principal = principal;
      next();
    };
  }
}

/** Used only with auth.mode "none" (loopback-only local development). */
export const LOCAL_PRINCIPAL: Principal = { id: "local", scopes: ["admin", "mcp"] };

export function allowAll() {
  return (req: Request, _res: Response, next: NextFunction): void => {
    req.principal = LOCAL_PRINCIPAL;
    next();
  };
}
