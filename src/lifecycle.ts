import { createHash } from "node:crypto";
import type * as k8s from "@kubernetes/client-node";
import type { K8sSpec } from "./config.js";
import { KubeApiError, type KubeApi } from "./kube.js";

/**
 * Lifecycle of `k8s-pod` sub-MCPs: provision (Secret + Deployment + ClusterIP Service), wake on
 * demand with a single shared wake-up per provider, wait for real readiness, and scale idle
 * providers back to zero without interrupting in-flight calls.
 */

export interface LifecycleOptions {
  namespace: string;
  idleTimeoutMs: number;
  wakeTimeoutMs: number;
  pollIntervalMs?: number;
  reaperIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Called after a provider is scaled to zero, so cached client sessions can be dropped. */
  onScaledDown?: (providerId: string) => void;
  onError?: (msg: string, fields: Record<string, unknown>) => void;
  /** Per-provider token injected as UOMCP_PROVIDER_TOKEN (see provider-tokens.ts). */
  providerToken?: (providerId: string) => string;
}

/** The sub-MCP pod did not become ready within the wake timeout. Safe to retry. */
export class ProviderStartingError extends Error {
  override name = "ProviderStartingError";
  constructor(
    public readonly providerId: string,
    public readonly retryAfterSeconds: number,
    detail?: string,
  ) {
    super(
      `Provider '${providerId}' is still starting (its pod is not ready yet${detail ? `: ${detail}` : ""}). ` +
        `Retry the same call in about ${retryAfterSeconds} seconds.`,
    );
  }
}

export const MANAGED_BY = "unified-observability-mcp";

export function resourceName(providerId: string): string {
  return `submcp-${providerId}`;
}

export function serviceHost(providerId: string, namespace: string, port: number): string {
  return `${resourceName(providerId)}.${namespace}.svc.cluster.local:${port}`;
}

const DEFAULT_RESOURCES = {
  requests: { cpu: "50m", memory: "128Mi" },
  limits: { cpu: "500m", memory: "512Mi" },
};

export function buildManifests(
  providerId: string,
  spec: K8sSpec,
  namespace: string,
  replicas: number,
  providerToken?: string,
): { deployment: k8s.V1Deployment; service: k8s.V1Service; secret?: k8s.V1Secret } {
  const name = resourceName(providerId);
  const secretName = `${name}-secret`;
  const selector = { "app.kubernetes.io/name": name, "app.kubernetes.io/instance": providerId };
  const labels = {
    ...selector,
    "app.kubernetes.io/component": "sub-mcp",
    "app.kubernetes.io/part-of": "unified-observability-mcp",
    "app.kubernetes.io/managed-by": MANAGED_BY,
  };
  const secretData: Record<string, string> = { ...spec.secrets, ...(providerToken ? { UOMCP_PROVIDER_TOKEN: providerToken } : {}) };
  const secretKeys = Object.keys(spec.secrets);
  const fromSecret = (k: string): k8s.V1EnvVar => ({ name: k, valueFrom: { secretKeyRef: { name: secretName, key: k } } });

  const env: k8s.V1EnvVar[] = [
    // First, so other env values and args can reference it as $(UOMCP_PROVIDER_TOKEN).
    ...(providerToken ? [fromSecret("UOMCP_PROVIDER_TOKEN")] : []),
    // Lets sub-MCPs that validate the Host header allow-list their own service name, e.g.
    // args: ["--allowed-hosts=$(UOMCP_SERVICE_HOST)"] (Kubernetes expands $(VAR) in args).
    { name: "UOMCP_SERVICE_HOST", value: serviceHost(providerId, namespace, spec.port) },
    ...Object.entries(spec.env).map(([k, v]) => ({ name: k, value: v })),
    ...secretKeys.map(fromSecret),
  ];

  const readinessProbe: k8s.V1Probe = {
    ...(spec.readinessPath ? { httpGet: { path: spec.readinessPath, port: spec.port } } : { tcpSocket: { port: spec.port } }),
    periodSeconds: 2,
    timeoutSeconds: 2,
    failureThreshold: 3,
  };

  const deployment: k8s.V1Deployment = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name, namespace, labels },
    spec: {
      replicas,
      revisionHistoryLimit: 2,
      selector: { matchLabels: selector },
      template: {
        metadata: {
          labels,
          // Changing the token (e.g. a new key) rolls the pods so they pick it up.
          ...(providerToken ? { annotations: { "uomcp.io/provider-token-hash": createHash("sha256").update(providerToken).digest("hex").slice(0, 16) } } : {}),
        },
        spec: {
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          terminationGracePeriodSeconds: 10,
          securityContext: {
            seccompProfile: { type: "RuntimeDefault" },
            ...(spec.runAsNonRoot ? { runAsNonRoot: true } : {}),
            ...(spec.runAsUser !== undefined ? { runAsUser: spec.runAsUser } : {}),
          },
          containers: [
            {
              name: "sub-mcp",
              image: spec.image,
              imagePullPolicy: spec.imagePullPolicy,
              ...(spec.command ? { command: spec.command } : {}),
              args: spec.args,
              env,
              ports: [{ name: "mcp", containerPort: spec.port, protocol: "TCP" }],
              readinessProbe,
              resources: {
                requests: { ...DEFAULT_RESOURCES.requests, ...spec.resources?.requests },
                limits: { ...DEFAULT_RESOURCES.limits, ...spec.resources?.limits },
              },
              securityContext: {
                allowPrivilegeEscalation: false,
                capabilities: { drop: ["ALL"] },
                readOnlyRootFilesystem: spec.readOnlyRootFilesystem,
              },
            },
          ],
        },
      },
    },
  };

  const service: k8s.V1Service = {
    apiVersion: "v1",
    kind: "Service",
    metadata: { name, namespace, labels },
    spec: {
      type: "ClusterIP",
      selector,
      ports: [{ name: "mcp", port: spec.port, targetPort: spec.port, protocol: "TCP" }],
    },
  };

  const secret: k8s.V1Secret | undefined = Object.keys(secretData).length
    ? { apiVersion: "v1", kind: "Secret", metadata: { name: secretName, namespace, labels }, type: "Opaque", stringData: secretData }
    : undefined;

  return { deployment, service, secret };
}

export class SubMcpLifecycle {
  private readonly lastActivity = new Map<string, number>();
  private readonly inflight = new Map<string, number>();
  private readonly ready = new Set<string>();
  private readonly waking = new Map<string, Promise<string>>();
  private readonly known = new Set<string>();
  private reaper?: NodeJS.Timeout;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly poll: number;

  constructor(
    private readonly kube: KubeApi,
    private readonly opts: LifecycleOptions,
  ) {
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.poll = opts.pollIntervalMs ?? 1000;
  }

  public get namespace(): string {
    return this.opts.namespace;
  }

  public endpoint(providerId: string, spec: K8sSpec): string {
    return `http://${serviceHost(providerId, this.opts.namespace, spec.port)}${spec.mcpPath}`;
  }

  /**
   * Create or update the provider's Secret, Service and Deployment. If `replicas` is omitted the
   * current replica count is preserved (0 for new providers), so a restart or config change never
   * wakes idle pods.
   */
  public async provision(providerId: string, spec: K8sSpec, opts: { replicas?: number } = {}): Promise<void> {
    const name = resourceName(providerId);
    const current = await this.kube.getDeployment(this.opts.namespace, name);
    const replicas = opts.replicas ?? current?.replicas ?? 0;
    const { deployment, service, secret } = buildManifests(providerId, spec, this.opts.namespace, replicas, this.opts.providerToken?.(providerId));
    if (secret) await this.kube.applySecret(this.opts.namespace, secret);
    else await this.kube.deleteSecret(this.opts.namespace, `${name}-secret`);
    await this.kube.applyService(this.opts.namespace, service);
    await this.kube.applyDeployment(this.opts.namespace, deployment);
    this.known.add(providerId);
    this.ready.delete(providerId);
    this.lastActivity.set(providerId, this.now());
  }

  /** Make sure the provider has a ready pod and return its in-cluster MCP endpoint. */
  public async ensureAwake(providerId: string, spec: K8sSpec, opts: { recheck?: boolean } = {}): Promise<string> {
    this.lastActivity.set(providerId, this.now());
    if (opts.recheck) this.ready.delete(providerId);
    if (this.ready.has(providerId)) return this.endpoint(providerId, spec);

    let pending = this.waking.get(providerId);
    if (!pending) {
      pending = this.wake(providerId, spec).finally(() => this.waking.delete(providerId));
      this.waking.set(providerId, pending);
    }
    return pending;
  }

  private async wake(providerId: string, spec: K8sSpec): Promise<string> {
    const name = resourceName(providerId);
    const dep = await this.kube.getDeployment(this.opts.namespace, name);
    if (!dep) {
      await this.provision(providerId, spec, { replicas: 1 });
    } else if (dep.replicas === 0) {
      await this.kube.scaleDeployment(this.opts.namespace, name, 1);
      this.known.add(providerId);
    } else {
      this.known.add(providerId);
    }
    await this.waitReady(providerId);
    this.ready.add(providerId);
    this.lastActivity.set(providerId, this.now());
    return this.endpoint(providerId, spec);
  }

  private async waitReady(providerId: string): Promise<void> {
    const name = resourceName(providerId);
    const deadline = this.now() + this.opts.wakeTimeoutMs;
    let problem: string | undefined;
    for (;;) {
      const dep = await this.kube.getDeployment(this.opts.namespace, name);
      if (!dep) throw new KubeApiError(404, `Deployment ${name} disappeared while waiting for it to become ready`);
      const rolledOut = dep.generation === undefined || dep.observedGeneration === undefined || dep.observedGeneration >= dep.generation;
      if (dep.readyReplicas >= 1 && rolledOut) return;
      problem = dep.problem;
      if (this.now() >= deadline) break;
      await this.sleep(this.poll);
    }
    throw new ProviderStartingError(providerId, 10, problem);
  }

  /** Mark the start of a call; the returned function marks its end. Busy providers are never reaped. */
  public track(providerId: string): () => void {
    this.inflight.set(providerId, (this.inflight.get(providerId) ?? 0) + 1);
    this.lastActivity.set(providerId, this.now());
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.inflight.set(providerId, Math.max(0, (this.inflight.get(providerId) ?? 1) - 1));
      this.lastActivity.set(providerId, this.now());
    };
  }

  /** Mark a provider as possibly unhealthy so the next call re-checks Kubernetes. */
  public markSuspect(providerId: string): void {
    this.ready.delete(providerId);
  }

  public async reapIdle(): Promise<void> {
    const now = this.now();
    for (const providerId of this.known) {
      if ((this.inflight.get(providerId) ?? 0) > 0 || this.waking.has(providerId)) continue;
      const last = this.lastActivity.get(providerId) ?? now;
      if (now - last <= this.opts.idleTimeoutMs) continue;
      const name = resourceName(providerId);
      try {
        const dep = await this.kube.getDeployment(this.opts.namespace, name);
        if (dep && dep.replicas > 0) {
          await this.kube.scaleDeployment(this.opts.namespace, name, 0);
          this.ready.delete(providerId);
          this.opts.onScaledDown?.(providerId);
        }
      } catch (err) {
        this.opts.onError?.("failed to scale idle sub-MCP to zero", { provider: providerId, error: (err as Error).message });
      }
    }
  }

  public async teardown(providerId: string): Promise<void> {
    const name = resourceName(providerId);
    this.known.delete(providerId);
    this.ready.delete(providerId);
    this.lastActivity.delete(providerId);
    await this.kube.deleteDeployment(this.opts.namespace, name);
    await this.kube.deleteService(this.opts.namespace, name);
    await this.kube.deleteSecret(this.opts.namespace, `${name}-secret`);
  }

  public async replicaStatus(providerId: string): Promise<{ replicas: number; readyReplicas: number } | null> {
    const dep = await this.kube.getDeployment(this.opts.namespace, resourceName(providerId));
    return dep ? { replicas: dep.replicas, readyReplicas: dep.readyReplicas } : null;
  }

  public start(): void {
    if (this.reaper) return;
    this.reaper = setInterval(() => void this.reapIdle(), this.opts.reaperIntervalMs ?? 60_000);
    this.reaper.unref();
  }

  public stop(): void {
    if (this.reaper) clearInterval(this.reaper);
    this.reaper = undefined;
  }
}
