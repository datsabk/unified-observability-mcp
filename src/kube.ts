import fs from "node:fs";
import * as k8s from "@kubernetes/client-node";

/**
 * The narrow slice of the Kubernetes API the orchestrator needs. Everything is namespaced and
 * limited to Deployments (+ /scale), Services and Secrets, matching the RBAC Role we ship.
 * Objects are written with server-side apply, which creates or updates in one call and handles
 * immutable fields (e.g. Service clusterIP) correctly.
 */

export interface DeploymentStatus {
  /** Desired replicas (spec.replicas). */
  replicas: number;
  readyReplicas: number;
  generation?: number;
  observedGeneration?: number;
  /** Human-readable reason when the rollout is failing (from Deployment conditions). */
  problem?: string;
}

export interface KubeApi {
  getDeployment(namespace: string, name: string): Promise<DeploymentStatus | null>;
  applyDeployment(namespace: string, manifest: k8s.V1Deployment): Promise<void>;
  scaleDeployment(namespace: string, name: string, replicas: number): Promise<void>;
  deleteDeployment(namespace: string, name: string): Promise<void>;
  applyService(namespace: string, manifest: k8s.V1Service): Promise<void>;
  deleteService(namespace: string, name: string): Promise<void>;
  applySecret(namespace: string, manifest: k8s.V1Secret): Promise<void>;
  deleteSecret(namespace: string, name: string): Promise<void>;
}

/** A Kubernetes API failure. The message never includes request bodies (which may hold secrets). */
export class KubeApiError extends Error {
  override name = "KubeApiError";
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export const FIELD_MANAGER = "unified-observability-mcp";
const SA_NAMESPACE_FILE = "/var/run/secrets/kubernetes.io/serviceaccount/namespace";

function statusOf(err: unknown): number | undefined {
  if (err instanceof k8s.ApiException) return err.code;
  const code = (err as { code?: unknown })?.code;
  return typeof code === "number" ? code : undefined;
}

function reasonOf(err: unknown): string {
  if (err instanceof k8s.ApiException) {
    const body = err.body as unknown;
    if (typeof body === "string") {
      try {
        const parsed = JSON.parse(body) as { message?: string; reason?: string };
        return parsed.message ?? parsed.reason ?? "";
      } catch {
        return body.slice(0, 300);
      }
    }
    if (body && typeof body === "object") return String((body as { message?: unknown }).message ?? "");
    return "";
  }
  return err instanceof Error ? err.message : String(err);
}

function wrap(op: string, kind: string, name: string, err: unknown): KubeApiError {
  const status = statusOf(err) ?? 0;
  const reason = reasonOf(err);
  return new KubeApiError(status, `Kubernetes API: ${op} ${kind}/${name} failed${status ? ` (HTTP ${status})` : ""}${reason ? `: ${reason}` : ""}`);
}

export class ClientNodeKubeApi implements KubeApi {
  private readonly apps: k8s.AppsV1Api;
  private readonly core: k8s.CoreV1Api;

  constructor(kc: k8s.KubeConfig) {
    this.apps = kc.makeApiClient(k8s.AppsV1Api);
    this.core = kc.makeApiClient(k8s.CoreV1Api);
  }

  private static ssa() {
    return k8s.setHeaderOptions("Content-Type", k8s.PatchStrategy.ServerSideApply);
  }

  async getDeployment(namespace: string, name: string): Promise<DeploymentStatus | null> {
    try {
      const d = await this.apps.readNamespacedDeployment({ name, namespace });
      const failing = (d.status?.conditions ?? []).filter(
        (c) => (c.type === "Progressing" && c.status === "False") || (c.type === "ReplicaFailure" && c.status === "True"),
      );
      return {
        replicas: d.spec?.replicas ?? 1,
        readyReplicas: d.status?.readyReplicas ?? 0,
        generation: d.metadata?.generation,
        observedGeneration: d.status?.observedGeneration,
        problem: failing.map((c) => `${c.reason ?? c.type}: ${c.message ?? ""}`.trim()).join("; ") || undefined,
      };
    } catch (err) {
      if (statusOf(err) === 404) return null;
      throw wrap("get", "deployment", name, err);
    }
  }

  async applyDeployment(namespace: string, manifest: k8s.V1Deployment): Promise<void> {
    const name = manifest.metadata!.name!;
    try {
      await this.apps.patchNamespacedDeployment({ name, namespace, body: manifest, fieldManager: FIELD_MANAGER, force: true }, ClientNodeKubeApi.ssa());
    } catch (err) {
      throw wrap("apply", "deployment", name, err);
    }
  }

  async scaleDeployment(namespace: string, name: string, replicas: number): Promise<void> {
    try {
      await this.apps.patchNamespacedDeploymentScale(
        { name, namespace, body: { spec: { replicas } } },
        k8s.setHeaderOptions("Content-Type", k8s.PatchStrategy.MergePatch),
      );
    } catch (err) {
      throw wrap("scale", "deployment", name, err);
    }
  }

  async deleteDeployment(namespace: string, name: string): Promise<void> {
    await this.ignore404("delete", "deployment", name, () => this.apps.deleteNamespacedDeployment({ name, namespace }));
  }

  async applyService(namespace: string, manifest: k8s.V1Service): Promise<void> {
    const name = manifest.metadata!.name!;
    try {
      await this.core.patchNamespacedService({ name, namespace, body: manifest, fieldManager: FIELD_MANAGER, force: true }, ClientNodeKubeApi.ssa());
    } catch (err) {
      throw wrap("apply", "service", name, err);
    }
  }

  async deleteService(namespace: string, name: string): Promise<void> {
    await this.ignore404("delete", "service", name, () => this.core.deleteNamespacedService({ name, namespace }));
  }

  async applySecret(namespace: string, manifest: k8s.V1Secret): Promise<void> {
    const name = manifest.metadata!.name!;
    try {
      await this.core.patchNamespacedSecret({ name, namespace, body: manifest, fieldManager: FIELD_MANAGER, force: true }, ClientNodeKubeApi.ssa());
    } catch (err) {
      throw wrap("apply", "secret", name, err);
    }
  }

  async deleteSecret(namespace: string, name: string): Promise<void> {
    await this.ignore404("delete", "secret", name, () => this.core.deleteNamespacedSecret({ name, namespace }));
  }

  private async ignore404(op: string, kind: string, name: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      if (statusOf(err) !== 404) throw wrap(op, kind, name, err);
    }
  }
}

export interface KubeContext {
  api: KubeApi;
  namespace: string;
  inCluster: boolean;
}

/**
 * Connect to Kubernetes: the in-cluster ServiceAccount when running in a pod, otherwise the
 * local kubeconfig. Returns null when neither is available (k8s-pod providers then report
 * "unavailable" instead of crashing the server).
 */
export function connectKube(configuredNamespace: string | undefined, env: NodeJS.ProcessEnv = process.env): KubeContext | null {
  const kc = new k8s.KubeConfig();
  const inCluster = Boolean(env.KUBERNETES_SERVICE_HOST && fs.existsSync(SA_NAMESPACE_FILE));
  try {
    if (inCluster) kc.loadFromCluster();
    else kc.loadFromDefault();
  } catch {
    return null;
  }
  if (!kc.getCurrentCluster()) return null;

  let namespace: string | undefined;
  if (inCluster) {
    // RBAC is namespace-scoped: sub-MCPs always live in the orchestrator's own namespace.
    namespace = env.POD_NAMESPACE || fs.readFileSync(SA_NAMESPACE_FILE, "utf-8").trim();
  } else {
    namespace = configuredNamespace || kc.getContextObject(kc.getCurrentContext())?.namespace || "default";
  }
  return { api: new ClientNodeKubeApi(kc), namespace: namespace!, inCluster };
}
