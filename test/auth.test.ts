import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TokenAuthenticator, loadAuthTokens } from "../src/auth.js";

const MCP = "m".repeat(40);
const ADMIN = "a".repeat(40);

describe("loadAuthTokens", () => {
  test("reads comma/newline separated tokens from env and *_FILE variants", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uomcp-auth-"));
    const file = path.join(dir, "admin");
    fs.writeFileSync(file, `${ADMIN}\n`);
    const t = loadAuthTokens({ MCP_AUTH_TOKENS: ` ${MCP} ,${"n".repeat(32)}\n`, MCP_ADMIN_TOKENS_FILE: file });
    assert.deepEqual(t.mcp, [MCP, "n".repeat(32)]);
    assert.deepEqual(t.admin, [ADMIN]);
  });

  test("rejects tokens shorter than 32 characters", () => {
    assert.throws(() => loadAuthTokens({ MCP_AUTH_TOKENS: "short" }), /32/);
  });
});

describe("TokenAuthenticator", () => {
  const auth = new TokenAuthenticator({ mcp: [MCP], admin: [ADMIN] });

  test("accepts a valid client token with the mcp scope only", () => {
    const p = auth.authenticate(`Bearer ${MCP}`);
    assert.deepEqual(p?.scopes, ["mcp"]);
  });

  test("grants admin tokens both admin and mcp scopes", () => {
    assert.deepEqual(auth.authenticate(`bearer ${ADMIN}`)?.scopes.sort(), ["admin", "mcp"]);
  });

  test("rejects unknown tokens, other schemes and missing headers", () => {
    assert.equal(auth.authenticate(`Bearer ${"x".repeat(40)}`), null);
    assert.equal(auth.authenticate(`Basic ${MCP}`), null);
    assert.equal(auth.authenticate(undefined), null);
    assert.equal(auth.authenticate("Bearer"), null);
  });

  test("identifies principals by a fingerprint, never the token itself", () => {
    const p = auth.authenticate(`Bearer ${MCP}`)!;
    assert.ok(!p.id.includes(MCP));
    assert.match(p.id, /^tok_[0-9a-f]{12}$/);
  });

  test("refuses to construct without any client or admin tokens", () => {
    assert.throws(() => new TokenAuthenticator({ mcp: [], admin: [] }), /MCP_AUTH_TOKENS/);
  });
});

describe("TokenAuthenticator.middleware", () => {
  const auth = new TokenAuthenticator({ mcp: [MCP], admin: [ADMIN] });
  function run(scope: "mcp" | "admin", header?: string) {
    const res = { statusCode: 200, headers: {} as Record<string, string>, body: undefined as unknown,
      status(c: number) { this.statusCode = c; return this; },
      setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; },
      json(b: unknown) { this.body = b; return this; } };
    const req = { headers: header ? { authorization: header } : {} } as Record<string, unknown>;
    let nextCalled = false;
    auth.middleware(scope)(req as never, res as never, () => { nextCalled = true; });
    return { res, req, nextCalled };
  }

  test("returns 401 with a WWW-Authenticate challenge when no token is sent", () => {
    const { res, nextCalled } = run("mcp");
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
    assert.match(res.headers["www-authenticate"]!, /^Bearer /);
  });

  test("returns 403 when the token lacks the required scope", () => {
    const { res, nextCalled } = run("admin", `Bearer ${MCP}`);
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
  });

  test("attaches the principal and continues when authorised", () => {
    const { req, nextCalled } = run("admin", `Bearer ${ADMIN}`);
    assert.equal(nextCalled, true);
    assert.ok((req.principal as { id: string }).id.startsWith("tok_"));
  });
});
