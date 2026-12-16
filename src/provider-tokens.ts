import fs from "node:fs";
import { createHmac, randomBytes } from "node:crypto";

/**
 * Per-provider bearer tokens for orchestrator -> sub-MCP calls (defence in depth when the CNI does
 * not enforce NetworkPolicy). token(id) = base64url(HMAC-SHA256(key, "uomcp-provider:" + id)), so
 * tokens are stable across orchestrator restarts without the orchestrator ever reading a Secret.
 * Each k8s-pod provider receives its token as UOMCP_PROVIDER_TOKEN (from its own Secret); the
 * bundled bridge enforces it, and vendor servers with caller auth can use it via
 * env/args like MCP_GRAFANA_SERVER_TOKEN: "$(UOMCP_PROVIDER_TOKEN)".
 */

export const MIN_KEY_LENGTH = 32;

export function loadProviderTokenKey(env: NodeJS.ProcessEnv = process.env): { key: Buffer; persistent: boolean } {
  const file = env.UOMCP_PROVIDER_TOKEN_KEY_FILE;
  const raw = (file ? (fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "") : (env.UOMCP_PROVIDER_TOKEN_KEY ?? "")).trim();
  if (!raw) return { key: randomBytes(32), persistent: false };
  if (raw.length < MIN_KEY_LENGTH) throw new Error(`UOMCP_PROVIDER_TOKEN_KEY must be at least ${MIN_KEY_LENGTH} characters`);
  return { key: Buffer.from(raw, "utf-8"), persistent: true };
}

export class ProviderTokens {
  constructor(private readonly key: Buffer) {}

  public token(providerId: string): string {
    return createHmac("sha256", this.key).update(`uomcp-provider:${providerId}`).digest("base64url");
  }
}
