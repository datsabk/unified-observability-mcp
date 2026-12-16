import * as k8s from "@kubernetes/client-node";
import { ProviderConfig } from "./types.js";

export class K8sSubMcpManager {
  private appsApi: k8s.AppsV1Api;
  private coreApi: k8s.CoreV1Api;
  private namespace: string;
  private lastActivity = new Map<string, number>();
  private idleTimeoutMs: number;

  constructor(namespace: string, idleTimeoutSeconds: number) {
    const kc = new k8s.KubeConfig();
    kc.loadFromDefault();
    this.appsApi = kc.makeApiClient(k8s.AppsV1Api);
    this.coreApi = kc.makeApiClient(k8s.CoreV1Api);
    this.namespace = namespace;
    this.idleTimeoutMs = idleTimeoutSeconds * 1000;
  }

  private resourceName(providerId: string): string {
    return `submcp-${providerId.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`;
  }

  public recordActivity(providerId: string) {
    this.lastActivity.set(providerId, Date.now());
  }

  public async provisionProvider(providerId: string, config: ProviderConfig): Promise<string> {
    if (!config.k8s) throw new Error(`Provider ${providerId} is missing k8s spec`);
    const name = this.resourceName(providerId);
    const labels = { app: name, "managed-by": "unified-observability-mcp", provider: providerId };

    const secretName = `${name}-secret`;
    if (config.k8s.secrets && Object.keys(config.k8s.secrets).length > 0) {
      const secretManifest: k8s.V1Secret = {
        metadata: { name: secretName, labels },
        stringData: config.k8s.secrets,
      };
      try {
        await this.coreApi.replaceNamespacedSecret(secretName, this.namespace, secretManifest);
      } catch {
        await this.coreApi.createNamespacedSecret(this.namespace, secretManifest);
      }
    }

    const envVars: k8s.V1EnvVar[] = Object.entries(config.k8s.env || {}).map(([k, v]) => ({
      name: k,
      value: v,
    }));
    for (const secretKey of Object.keys(config.k8s.secrets || {})) {
      envVars.push({
        name: secretKey,
        valueFrom: { secretKeyRef: { name: secretName, key: secretKey } },
      });
    }

    const deploymentManifest: k8s.V1Deployment = {
      metadata: { name, labels },
      spec: {
        replicas: 1,
        selector: { matchLabels: { app: name } },
        template: {
          metadata: { labels },
          spec: {
            containers: [
              {
                name: "sub-mcp",
                image: config.k8s.image,
                args: config.k8s.args,
                env: envVars,
                ports: [{ containerPort: config.k8s.port }],
                resources: {
                  requests: { cpu: "50m", memory: "128Mi" },
                  limits: { cpu: "500m", memory: "512Mi" },
                },
              },
            ],
          },
        },
      },
    };

    try {
      await this.appsApi.replaceNamespacedDeployment(name, this.namespace, deploymentManifest);
    } catch {
      await this.appsApi.createNamespacedDeployment(this.namespace, deploymentManifest);
    }

    const serviceManifest: k8s.V1Service = {
      metadata: { name, labels },
      spec: {
        selector: { app: name },
        ports: [{ port: config.k8s.port, targetPort: config.k8s.port }],
      },
    };

    try {
      await this.coreApi.readNamespacedService(name, this.namespace);
    } catch {
      await this.coreApi.createNamespacedService(this.namespace, serviceManifest);
    }

    this.recordActivity(providerId);
    await this.waitUntilReady(name);

    return `http://${name}.${this.namespace}.svc.cluster.local:${config.k8s.port}${config.k8s.mcpPath}`;
  }

  public async ensureAwake(providerId: string, config: ProviderConfig): Promise<string> {
    if (!config.k8s) throw new Error(`Provider ${providerId} is missing k8s spec`);
    const name = this.resourceName(providerId);
    this.recordActivity(providerId);

    try {
      const { body: dep } = await this.appsApi.readNamespacedDeployment(name, this.namespace);
      if ((dep.spec?.replicas ?? 0) === 0) {
        console.log(`[K8s] Waking up sub-MCP ${name} from 0 replicas...`);
        await this.appsApi.patchNamespacedDeploymentScale(
          name,
          this.namespace,
          { spec: { replicas: 1 } },
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { headers: { "Content-Type": "application/merge-patch+json" } }
        );
        await this.waitUntilReady(name);
      }
      return `http://${name}.${this.namespace}.svc.cluster.local:${config.k8s.port}${config.k8s.mcpPath}`;
    } catch {
      return this.provisionProvider(providerId, config);
    }
  }

  public async teardownProvider(providerId: string): Promise<void> {
    const name = this.resourceName(providerId);
    await Promise.allSettled([
      this.appsApi.deleteNamespacedDeployment(name, this.namespace),
      this.coreApi.deleteNamespacedService(name, this.namespace),
      this.coreApi.deleteNamespacedSecret(`${name}-secret`, this.namespace),
    ]);
    this.lastActivity.delete(providerId);
  }

  public startIdleReaper(getProviders: () => Record<string, ProviderConfig>) {
    setInterval(async () => {
      const now = Date.now();
      for (const [providerId, cfg] of Object.entries(getProviders())) {
        if (!cfg.enabled || cfg.driver !== "k8s-pod") continue;
        const last = this.lastActivity.get(providerId) || 0;
        if (now - last > this.idleTimeoutMs) {
          const name = this.resourceName(providerId);
          try {
            const { body: dep } = await this.appsApi.readNamespacedDeployment(name, this.namespace);
            if ((dep.spec?.replicas ?? 0) > 0) {
              console.log(`[K8s] Scaling idle sub-MCP ${name} down to 0 replicas.`);
              await this.appsApi.patchNamespacedDeploymentScale(
                name,
                this.namespace,
                { spec: { replicas: 0 } },
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                { headers: { "Content-Type": "application/merge-patch+json" } }
              );
            }
          } catch {
            // Ignore if not deployed
          }
        }
      }
    }, 60_000);
  }

  private async waitUntilReady(deploymentName: string, timeoutMs = 45_000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const { body: dep } = await this.appsApi.readNamespacedDeployment(deploymentName, this.namespace);
      if ((dep.status?.readyReplicas ?? 0) >= 1) return;
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw new Error(`Timed out waiting for sub-MCP pod ${deploymentName} to become ready`);
  }
}
