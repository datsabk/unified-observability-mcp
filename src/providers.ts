import fs from "node:fs";
import path from "node:path";
import type { LoadedConfig, ProviderConfig } from "./config.js";
import type { Endpoint } from "./connections.js";
import type { SubMcpLifecycle } from "./lifecycle.js";
import type { ProviderTokens } from "./provider-tokens.js";

/**
 * The provider catalog plus runtime state. Which providers *exist* (image, URL, credentials) comes
 * only from the declarative catalog; at runtime they can only be enabled or disabled. That state is
 * persisted to the data volume so control-plane changes survive restarts. Credentials are never
 * persisted or returned.
 */

export type ProviderStatus = "disabled" | "misconfigured" | "unavailable" | "remote" | "pending" | "asleep" | "starting" | "ready" | "error";

export interface ProviderView {
  id: string;
  name: string;
  driver: ProviderConfig["driver"];
  enabled: boolean;
  signals: string[];
  description?: string;
  status: ProviderStatus;
  detail?: string;
  /** True for the first enabled provider in the routing table for the requested signal. */
  preferred?: boolean;
  replicas?: { desired: number; ready: number };
}

export class NotFoundError extends Error {
  override name = "NotFoundError";
}
export class ProviderConfigError extends Error {
  override name = "ProviderConfigError";
}
export class ProviderUnavailableError extends Error {
  override name = "ProviderUnavailableError";
}

export interface RegistryOptions {
  loaded: LoadedConfig;
  stateFile: string;
  lifecycle: SubMcpLifecycle | null;
  /** Drop any cached client session for a provider. */
  invalidate: (providerId: string) => Promise<void>;
  onError?: (msg: string, fields: Record<string, unknown>) => void;
  /** Bearer tokens sent to k8s-pod sub-MCPs. */
  providerTokens?: ProviderTokens;
}

interface PersistedState {
  version: 1;
  providers: Record<string, { enabled: boolean }>;
}

export class ProviderRegistry {
  private readonly providers: Record<string, ProviderConfig>;
  private readonly issues: Map<string, string[]>;
  private readonly lastError = new Map<string, string>();
  private readonly listeners: Array<() => void> = [];

  constructor(private readonly opts: RegistryOptions) {
    // Work on a copy so runtime toggles never mutate the loaded config object.
    this.providers = structuredClone(opts.loaded.config.providers);
    this.issues = opts.loaded.providerIssues;
    this.loadState();
  }

  public onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  /** Provision every enabled k8s-pod provider (lazily, with zero replicas unless warmOnEnable). */
  public async init(): Promise<void> {
    const work = Object.entries(this.providers)
      .filter(([id, p]) => p.enabled && p.driver === "k8s-pod" && !this.issues.has(id) && this.opts.lifecycle)
      .map(([id, p]) => this.provision(id, p).catch(() => {}));
    await Promise.all(work);
  }

  public has(providerId: string): boolean {
    return Object.hasOwn(this.providers, providerId);
  }

  public get(providerId: string): ProviderConfig | undefined {
    return this.has(providerId) ? this.providers[providerId] : undefined;
  }

  public async enable(providerId: string): Promise<ProviderView> {
    const p = this.require(providerId);
    const issues = this.issues.get(providerId);
    if (issues?.length) throw new ProviderConfigError(`Provider '${providerId}' cannot be enabled: ${issues.join("; ")}`);
    if (p.driver === "k8s-pod" && !this.opts.lifecycle) {
      throw new ProviderUnavailableError(`Provider '${providerId}' needs the Kubernetes API, which is not available to this orchestrator`);
    }
    p.enabled = true;
    this.saveState();
    await this.opts.invalidate(providerId);
    try {
      if (p.driver === "k8s-pod") await this.provision(providerId, p);
    } finally {
      this.emit();
    }
    return this.view(providerId);
  }

  public async disable(providerId: string): Promise<ProviderView> {
    const p = this.require(providerId);
    p.enabled = false;
    this.saveState();
    this.lastError.delete(providerId);
    await this.opts.invalidate(providerId);
    try {
      if (p.driver === "k8s-pod" && this.opts.lifecycle) await this.opts.lifecycle.teardown(providerId);
    } finally {
      this.emit();
    }
    return this.view(providerId);
  }

  /** Endpoint for a provider, waking its pod if needed. Used by the sub-MCP connection manager. */
  public async resolve(providerId: string, opts: { recheck: boolean }): Promise<Endpoint> {
    const p = this.require(providerId);
    if (!p.enabled) throw new ProviderConfigError(`Provider '${providerId}' is not enabled`);
    const issues = this.issues.get(providerId);
    if (issues?.length) throw new ProviderConfigError(`Provider '${providerId}' is misconfigured: ${issues.join("; ")}`);
    if (p.driver === "remote-http") return { url: p.remote!.url, headers: { ...p.remote!.headers } };
    if (!this.opts.lifecycle) {
      throw new ProviderUnavailableError(`Provider '${providerId}' runs as a Kubernetes pod, but the Kubernetes API is not available to this orchestrator`);
    }
    try {
      const url = await this.opts.lifecycle.ensureAwake(providerId, p.k8s!, opts);
      this.lastError.delete(providerId);
      const token = this.opts.providerTokens?.token(providerId);
      return { url, headers: token ? { Authorization: `Bearer ${token}` } : {} };
    } catch (err) {
      if ((err as Error).name !== "ProviderStartingError") this.lastError.set(providerId, (err as Error).message);
      throw err;
    }
  }

  public async list(filter: { signal?: string; enabledOnly?: boolean } = {}): Promise<ProviderView[]> {
    let ids = Object.keys(this.providers);
    if (filter.enabledOnly) ids = ids.filter((id) => this.providers[id]!.enabled);
    if (filter.signal) {
      const signal = filter.signal;
      ids = ids.filter((id) => this.providers[id]!.signals.includes(signal));
      const order = this.opts.loaded.config.routing[signal] ?? [];
      const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
      ids.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    }
    const views = await Promise.all(ids.map((id) => this.view(id)));
    if (filter.signal) {
      const first = views.find((v) => v.enabled && !["misconfigured", "unavailable", "error"].includes(v.status));
      if (first) first.preferred = true;
    }
    return views;
  }

  public async view(providerId: string): Promise<ProviderView> {
    const p = this.require(providerId);
    const base: ProviderView = {
      id: providerId,
      name: p.name,
      driver: p.driver,
      enabled: p.enabled,
      signals: [...p.signals],
      ...(p.description ? { description: p.description } : {}),
      status: "disabled",
    };
    const issues = this.issues.get(providerId);
    if (issues?.length) return { ...base, status: "misconfigured", detail: issues.join("; ") };
    if (!p.enabled) return base;
    if (p.driver === "remote-http") return { ...base, status: "remote" };
    if (!this.opts.lifecycle) return { ...base, status: "unavailable", detail: "Kubernetes API not available" };
    const err = this.lastError.get(providerId);
    try {
      const r = await this.opts.lifecycle.replicaStatus(providerId);
      if (!r) return { ...base, status: err ? "error" : "pending", ...(err ? { detail: err } : {}) };
      const replicas = { desired: r.replicas, ready: r.readyReplicas };
      const status: ProviderStatus = r.replicas === 0 ? "asleep" : r.readyReplicas >= 1 ? "ready" : "starting";
      return { ...base, status: err && status !== "ready" ? "error" : status, replicas, ...(err && status !== "ready" ? { detail: err } : {}) };
    } catch (e) {
      return { ...base, status: "error", detail: (e as Error).message };
    }
  }

  private async provision(providerId: string, p: ProviderConfig): Promise<void> {
    const warm = this.opts.loaded.config.kubernetes.warmOnEnable;
    try {
      await this.opts.lifecycle!.provision(providerId, p.k8s!, warm ? { replicas: 1 } : {});
      this.lastError.delete(providerId);
    } catch (err) {
      this.lastError.set(providerId, (err as Error).message);
      this.opts.onError?.("failed to provision sub-MCP", { provider: providerId, error: (err as Error).message });
      throw err;
    }
  }

  private require(providerId: string): ProviderConfig {
    const p = this.get(providerId);
    if (!p) throw new NotFoundError(`Unknown provider '${providerId}'`);
    return p;
  }

  private emit(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch {
        /* listeners must not break state changes */
      }
    }
  }

  private loadState(): void {
    let state: PersistedState;
    try {
      state = JSON.parse(fs.readFileSync(this.opts.stateFile, "utf-8")) as PersistedState;
    } catch {
      return; // no state yet, or unreadable: fall back to the catalog defaults
    }
    for (const [id, s] of Object.entries(state.providers ?? {})) {
      if (this.has(id) && typeof s?.enabled === "boolean") this.providers[id]!.enabled = s.enabled;
    }
  }

  private saveState(): void {
    const state: PersistedState = {
      version: 1,
      providers: Object.fromEntries(Object.entries(this.providers).map(([id, p]) => [id, { enabled: p.enabled }])),
    };
    fs.mkdirSync(path.dirname(this.opts.stateFile), { recursive: true, mode: 0o750 });
    const tmp = `${this.opts.stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o640 });
    fs.renameSync(tmp, this.opts.stateFile);
  }
}
