import fs from "node:fs";
import { z } from "zod";
import yaml from "js-yaml";

/**
 * Configuration is loaded from YAML, then `${VAR}` placeholders are substituted *after* parsing
 * (so secret values can never alter the YAML structure), then validated with a strict schema
 * (unknown keys are errors, so typos don't silently disable settings).
 *
 * Placeholder syntax inside any string value:
 *   ${VAR}            value of env var VAR; if unset the owning provider is marked misconfigured
 *   ${VAR:-fallback}  value of VAR, or "fallback" if unset/empty (no issue raised)
 *   $${VAR}           literal "${VAR}"
 */

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SIGNAL = /^[a-z][a-z0-9-]*$/;
/** DNS-label safe and short enough for `submcp-<id>-secret` (<= 63 chars). */
export const PROVIDER_ID = /^[a-z]([a-z0-9-]{0,30}[a-z0-9])?$/;

const quantityMap = z.record(z.string(), z.union([z.string(), z.number()]).transform(String));

const k8sSpec = z
  .object({
    image: z.string().min(1),
    imagePullPolicy: z.enum(["Always", "IfNotPresent", "Never"]).default("IfNotPresent"),
    command: z.array(z.string()).optional(),
    args: z.array(z.string()).default([]),
    port: z.number().int().min(1).max(65535),
    mcpPath: z.string().startsWith("/").default("/mcp"),
    env: z.record(z.string().regex(ENV_NAME, "invalid env var name"), z.string()).default({}),
    secrets: z.record(z.string().regex(ENV_NAME, "invalid env var name"), z.string()).default({}),
    /** HTTP readiness probe path. If omitted, a TCP probe on `port` is used. */
    readinessPath: z.string().startsWith("/").optional(),
    resources: z.object({ requests: quantityMap.optional(), limits: quantityMap.optional() }).strict().optional(),
    runAsNonRoot: z.boolean().default(false),
    runAsUser: z.number().int().min(0).optional(),
    readOnlyRootFilesystem: z.boolean().default(false),
  })
  .strict();

const remoteSpec = z
  .object({
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).default({}),
    allowInsecureHttp: z.boolean().default(false),
  })
  .strict()
  .superRefine((r, ctx) => {
    const proto = safeProtocol(r.url);
    if (proto !== "https:" && !(proto === "http:" && r.allowInsecureHttp)) {
      ctx.addIssue({ code: "custom", path: ["url"], message: "remote url must use https (set allowInsecureHttp: true to allow http)" });
    }
  });

/** Which of a provider's tools agents may discover and call. Patterns support "*" wildcards. */
const toolPolicy = z
  .object({
    /** Only tools the sub-MCP annotates with readOnlyHint: true. */
    readOnly: z.boolean().default(false),
    /** If set, only tools matching one of these patterns. */
    allow: z.array(z.string().min(1)).optional(),
    /** Tools matching any of these patterns are never exposed. */
    deny: z.array(z.string().min(1)).default([]),
  })
  .strict();

const providerSchema = z
  .object({
    name: z.string().min(1),
    driver: z.enum(["k8s-pod", "remote-http"]),
    enabled: z.boolean().default(false),
    signals: z.array(z.string().regex(SIGNAL, "signals must be lowercase words")).min(1),
    description: z.string().optional(),
    k8s: k8sSpec.optional(),
    remote: remoteSpec.optional(),
    tools: toolPolicy.prefault({}),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (p.driver === "k8s-pod" && !p.k8s) ctx.addIssue({ code: "custom", path: ["k8s"], message: "driver k8s-pod requires a k8s block" });
    if (p.driver === "remote-http" && !p.remote) ctx.addIssue({ code: "custom", path: ["remote"], message: "driver remote-http requires a remote block" });
  });

const configSchema = z
  .object({
    server: z
      .object({
        host: z.string().default("0.0.0.0"),
        port: z.number().int().min(1).max(65535).default(3000),
        /** Browser Origins allowed to call /mcp. Requests with any other Origin header are rejected. */
        allowedOrigins: z.array(z.string()).default([]),
        maxSessions: z.number().int().min(1).default(100),
        /** Per token, so one client cannot exhaust all sessions. */
        maxSessionsPerPrincipal: z.number().int().min(1).default(20),
        sessionIdleTimeoutSeconds: z.number().int().min(60).default(3600),
        maxRequestBodyBytes: z.number().int().min(1024).default(1_048_576),
      })
      .strict()
      .prefault({}),
    auth: z.object({ mode: z.enum(["bearer", "none"]).default("bearer") }).strict().prefault({}),
    dataDir: z.string().min(1).default("./data"),
    kubernetes: z
      .object({
        /** Only used outside a cluster; in-cluster the orchestrator's own namespace is always used. */
        namespace: z.string().optional(),
        idleTimeoutSeconds: z.number().int().min(60).default(1800),
        reaperIntervalSeconds: z.number().int().min(5).default(60),
        wakeTimeoutSeconds: z.number().int().min(5).max(300).default(25),
        /** Start sub-MCP pods as soon as a provider is enabled instead of on first use. */
        warmOnEnable: z.boolean().default(false),
      })
      .strict()
      .prefault({}),
    memory: z
      .object({
        maxNotes: z.number().int().min(1).default(10_000),
        maxSavesPerPrincipalPerHour: z.number().int().min(1).default(60),
      })
      .strict()
      .prefault({}),
    toolCallTimeoutSeconds: z.number().int().min(5).max(900).default(120),
    maxToolOutputChars: z.number().int().min(1000).default(100_000),
    /** Preferred providers per signal, most preferred first. */
    routing: z.record(z.string().regex(SIGNAL), z.array(z.string())).default({}),
    providers: z.record(z.string(), providerSchema).default({}),
  })
  .strict()
  .superRefine((c, ctx) => {
    for (const id of Object.keys(c.providers)) {
      if (!PROVIDER_ID.test(id)) {
        ctx.addIssue({ code: "custom", path: ["providers", id], message: `invalid provider id '${id}': use 1-32 lowercase letters, digits or '-', starting with a letter` });
      }
    }
    for (const [signal, ids] of Object.entries(c.routing)) {
      for (const id of ids) {
        if (!c.providers[id]) ctx.addIssue({ code: "custom", path: ["routing", signal], message: `routing.${signal} references unknown provider '${id}'` });
      }
    }
    if (c.auth.mode === "none" && !isLoopback(c.server.host)) {
      ctx.addIssue({ code: "custom", path: ["auth", "mode"], message: "auth.mode 'none' is only allowed when server.host is a loopback address (127.0.0.1, ::1 or localhost)" });
    }
  });

export type Config = z.infer<typeof configSchema>;
export type ProviderConfig = z.infer<typeof providerSchema>;
export type K8sSpec = z.infer<typeof k8sSpec>;
export type RemoteSpec = z.infer<typeof remoteSpec>;
export type ToolPolicy = z.infer<typeof toolPolicy>;

export interface LoadedConfig {
  config: Config;
  /** Providers that cannot be enabled, with human-readable reasons (e.g. missing env vars). */
  providerIssues: Map<string, string[]>;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

export function loadConfig(path: string, env: NodeJS.ProcessEnv = process.env): LoadedConfig {
  return loadConfigFromString(fs.readFileSync(path, "utf-8"), env, path);
}

export function loadConfigFromString(text: string, env: NodeJS.ProcessEnv, source = "config"): LoadedConfig {
  let raw: unknown;
  try {
    raw = yaml.load(text, { schema: yaml.CORE_SCHEMA }) ?? {};
  } catch (err) {
    throw new ConfigError(`${source}: invalid YAML: ${(err as Error).message}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ConfigError(`${source}: top level must be a mapping`);

  const missing: Array<{ path: string[]; name: string }> = [];
  const interpolated = interpolate(raw, env, [], missing) as Record<string, unknown>;
  applyEnvOverrides(interpolated, env);

  const parsed = configSchema.safeParse(interpolated);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new ConfigError(`${source}: invalid configuration\n${details}`);
  }

  const providerIssues = new Map<string, string[]>();
  for (const m of missing) {
    if (m.path[0] === "providers" && m.path[1]) {
      const list = providerIssues.get(m.path[1]) ?? [];
      list.push(`missing environment variable ${m.name} (${m.path.join(".")})`);
      providerIssues.set(m.path[1], list);
    } else {
      throw new ConfigError(`${source}: missing environment variable ${m.name} referenced at ${m.path.join(".")}`);
    }
  }
  return { config: parsed.data, providerIssues };
}

const PLACEHOLDER = /\$\$\{|\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

function interpolate(value: unknown, env: NodeJS.ProcessEnv, path: string[], missing: Array<{ path: string[]; name: string }>): unknown {
  if (typeof value === "string") {
    return value.replace(PLACEHOLDER, (match, name: string | undefined, fallback: string | undefined) => {
      if (match === "$${") return "${";
      const v = env[name!];
      if (v !== undefined && v !== "") return v;
      if (fallback !== undefined) return fallback;
      missing.push({ path, name: name! });
      return "";
    });
  }
  if (Array.isArray(value)) return value.map((v, i) => interpolate(v, env, [...path, String(i)], missing));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v, env, [...path, k], missing)]));
  }
  return value;
}

function applyEnvOverrides(raw: Record<string, unknown>, env: NodeJS.ProcessEnv): void {
  const server = (raw.server ??= {}) as Record<string, unknown>;
  if (env.PORT) server.port = Number(env.PORT);
  if (env.HOST) server.host = env.HOST;
  if (env.DATA_DIR) raw.dataDir = env.DATA_DIR;
}

export function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function safeProtocol(url: string): string | undefined {
  try {
    return new URL(url).protocol;
  } catch {
    return undefined;
  }
}
