import type { DeploymentStatus, KubeApi } from "../../src/kube.js";

/** In-memory Kubernetes: deployments become ready `readyAfter` status reads after being scaled up. */
export class FakeKube implements KubeApi {
  deployments = new Map<string, { manifest: any; replicas: number; readyReplicas: number; readsUntilReady: number }>();
  services = new Map<string, any>();
  secrets = new Map<string, any>();
  calls: string[] = [];
  readyAfter = 2;
  failGetWith?: Error;
  /** Fail applying objects whose name is in this set (e.g. to simulate RBAC denials). */
  failApply = new Map<string, Error>();

  async getDeployment(_ns: string, name: string): Promise<DeploymentStatus | null> {
    this.calls.push(`get:${name}`);
    if (this.failGetWith) throw this.failGetWith;
    const d = this.deployments.get(name);
    if (!d) return null;
    if (d.replicas > 0 && d.readyReplicas < d.replicas) {
      if (d.readsUntilReady <= 0) d.readyReplicas = d.replicas;
      else d.readsUntilReady--;
    }
    return { replicas: d.replicas, readyReplicas: d.readyReplicas };
  }
  async applyDeployment(_ns: string, manifest: any) {
    const name = manifest.metadata.name;
    const fail = this.failApply.get(name);
    if (fail) throw fail;
    this.calls.push(`apply-deployment:${name}:${manifest.spec.replicas}`);
    const replicas = manifest.spec.replicas;
    this.deployments.set(name, { manifest, replicas, readyReplicas: 0, readsUntilReady: this.readyAfter });
  }
  async scaleDeployment(_ns: string, name: string, replicas: number) {
    this.calls.push(`scale:${name}:${replicas}`);
    const d = this.deployments.get(name)!;
    d.replicas = replicas;
    d.readyReplicas = Math.min(d.readyReplicas, replicas);
    d.readsUntilReady = this.readyAfter;
  }
  async deleteDeployment(_ns: string, name: string) { this.calls.push(`delete-deployment:${name}`); this.deployments.delete(name); }
  async applyService(_ns: string, m: any) { const fail = this.failApply.get(m.metadata.name); if (fail) throw fail; this.calls.push(`apply-service:${m.metadata.name}`); this.services.set(m.metadata.name, m); }
  async deleteService(_ns: string, name: string) { this.calls.push(`delete-service:${name}`); this.services.delete(name); }
  async applySecret(_ns: string, m: any) { const fail = this.failApply.get(m.metadata.name); if (fail) throw fail; this.calls.push(`apply-secret:${m.metadata.name}`); this.secrets.set(m.metadata.name, m); }
  async deleteSecret(_ns: string, name: string) { this.calls.push(`delete-secret:${name}`); this.secrets.delete(name); }
}
