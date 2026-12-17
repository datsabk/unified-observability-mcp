import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { SubMcpLifecycle, ProviderStartingError, buildManifests } from "../src/lifecycle.js";
import { KubeApiError } from "../src/kube.js";
import { FakeKube } from "./helpers/fake-kube.js";
import type { K8sSpec } from "../src/config.js";

const spec: K8sSpec = {
  image: "grafana/mcp-grafana:2.7.0",
  imagePullPolicy: "IfNotPresent",
  args: ["--allowed-hosts=$(UOMCP_SERVICE_HOST)"],
  port: 8000,
  mcpPath: "/mcp",
  env: { GRAFANA_URL: "http://grafana:3000" },
  secrets: { GRAFANA_SERVICE_ACCOUNT_TOKEN: "s3cr3t" },
  runAsNonRoot: false,
  readOnlyRootFilesystem: false,
};

let kube: FakeKube;
let clock: number;
let scaledDown: string[];
let lc: SubMcpLifecycle;

beforeEach(() => {
  kube = new FakeKube();
  clock = 1_000_000;
  scaledDown = [];
  lc = new SubMcpLifecycle(kube, {
    namespace: "obs",
    idleTimeoutMs: 30 * 60_000,
    wakeTimeoutMs: 10_000,
    pollIntervalMs: 1000,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    onScaledDown: (id) => scaledDown.push(id),
  });
});

describe("SubMcpLifecycle.ensureAwake", () => {
  test("provisions Secret, Service and Deployment when the provider does not exist yet, then waits for readiness", async () => {
    const url = await lc.ensureAwake("grafana", spec);
    assert.equal(url, "http://submcp-grafana.obs.svc.cluster.local:8000/mcp");
    assert.ok(kube.secrets.has("submcp-grafana-secret"));
    assert.ok(kube.services.has("submcp-grafana"));
    assert.equal(kube.deployments.get("submcp-grafana")!.readyReplicas, 1);
  });

  test("scales a sleeping provider from 0 to 1 and waits until it is ready", async () => {
    await lc.provision("grafana", spec, { replicas: 0 });
    await lc.ensureAwake("grafana", spec);
    assert.ok(kube.calls.includes("scale:submcp-grafana:1"));
    assert.equal(kube.deployments.get("submcp-grafana")!.readyReplicas, 1);
  });

  test("concurrent callers share one wake-up and none returns before the pod is ready", async () => {
    await lc.provision("grafana", spec, { replicas: 0 });
    const readyAtReturn: number[] = [];
    await Promise.all(
      Array.from({ length: 5 }, () => lc.ensureAwake("grafana", spec).then(() => readyAtReturn.push(kube.deployments.get("submcp-grafana")!.readyReplicas))),
    );
    assert.equal(kube.calls.filter((c) => c.startsWith("scale:")).length, 1);
    assert.deepEqual(readyAtReturn, [1, 1, 1, 1, 1]);
  });

  test("waits when replicas is already 1 but the pod is not ready yet", async () => {
    await lc.provision("grafana", spec, { replicas: 1 });
    await lc.ensureAwake("grafana", spec);
    assert.equal(kube.deployments.get("submcp-grafana")!.readyReplicas, 1);
  });

  test("skips the Kubernetes API for providers already known to be ready", async () => {
    await lc.ensureAwake("grafana", spec);
    const before = kube.calls.length;
    await lc.ensureAwake("grafana", spec);
    assert.equal(kube.calls.length, before);
  });

  test("re-checks the API when asked to (e.g. after a connection failure)", async () => {
    await lc.ensureAwake("grafana", spec);
    const before = kube.calls.length;
    await lc.ensureAwake("grafana", spec, { recheck: true });
    assert.ok(kube.calls.length > before);
  });

  test("throws a retryable ProviderStartingError with a hint when the pod is not ready in time", async () => {
    kube.readyAfter = 1_000;
    await assert.rejects(lc.ensureAwake("grafana", spec), (err: unknown) => {
      assert.ok(err instanceof ProviderStartingError);
      assert.ok(err.retryAfterSeconds > 0);
      assert.match(err.message, /retry/i);
      return true;
    });
  });

  test("propagates non-404 API errors instead of re-provisioning", async () => {
    kube.failGetWith = new KubeApiError(403, "forbidden");
    await assert.rejects(lc.ensureAwake("grafana", spec), /forbidden/);
    assert.ok(!kube.calls.some((c) => c.startsWith("apply-")));
  });
});

describe("SubMcpLifecycle.provision", () => {
  test("preserves the current replica count when re-applying an existing provider", async () => {
    await lc.provision("grafana", spec, { replicas: 0 });
    await lc.provision("grafana", { ...spec, image: "grafana/mcp-grafana:2.7.1" });
    assert.deepEqual(kube.calls.filter((c) => c.startsWith("apply-deployment")), ["apply-deployment:submcp-grafana:0", "apply-deployment:submcp-grafana:0"]);
  });

  test("teardown deletes all three objects and forgets the provider", async () => {
    await lc.ensureAwake("grafana", spec);
    await lc.teardown("grafana");
    assert.equal(kube.deployments.size + kube.services.size + kube.secrets.size, 0);
  });
});

describe("SubMcpLifecycle.reapIdle", () => {
  test("scales providers idle longer than the timeout to zero and notifies listeners", async () => {
    await lc.ensureAwake("grafana", spec);
    clock += 31 * 60_000;
    await lc.reapIdle();
    assert.equal(kube.deployments.get("submcp-grafana")!.replicas, 0);
    assert.deepEqual(scaledDown, ["grafana"]);
  });

  test("keeps recently used providers running", async () => {
    await lc.ensureAwake("grafana", spec);
    clock += 5 * 60_000;
    await lc.reapIdle();
    assert.equal(kube.deployments.get("submcp-grafana")!.replicas, 1);
  });

  test("never scales down a provider with a call in flight", async () => {
    await lc.ensureAwake("grafana", spec);
    const release = lc.track("grafana");
    clock += 60 * 60_000;
    await lc.reapIdle();
    assert.equal(kube.deployments.get("submcp-grafana")!.replicas, 1);
    release();
    await lc.reapIdle();
    assert.equal(kube.deployments.get("submcp-grafana")!.replicas, 1, "release counts as activity");
  });

  test("forces a fresh readiness check after scale-down", async () => {
    await lc.ensureAwake("grafana", spec);
    clock += 31 * 60_000;
    await lc.reapIdle();
    await lc.ensureAwake("grafana", spec);
    assert.equal(kube.calls.filter((c) => c === "scale:submcp-grafana:1").length, 1);
  });
});

describe("buildManifests", () => {
  const { deployment, service, secret } = buildManifests("grafana", spec, "obs", 1);
  const pod = deployment.spec!.template.spec!;
  const c = pod.containers[0]!;

  test("does not mount a service account token into sub-MCP pods", () => {
    assert.equal(pod.automountServiceAccountToken, false);
    assert.equal(pod.enableServiceLinks, false);
  });

  test("hardens the container security context", () => {
    assert.equal(c.securityContext?.allowPrivilegeEscalation, false);
    assert.deepEqual(c.securityContext?.capabilities?.drop, ["ALL"]);
    assert.equal(pod.securityContext?.seccompProfile?.type, "RuntimeDefault");
  });

  test("uses a TCP readiness probe by default and HTTP when readinessPath is set", () => {
    assert.equal(c.readinessProbe?.tcpSocket?.port, 8000);
    const http = buildManifests("grafana", { ...spec, readinessPath: "/readyz" }, "obs", 1).deployment.spec!.template.spec!.containers[0]!;
    assert.equal(http.readinessProbe?.httpGet?.path, "/readyz");
  });

  test("injects secrets via secretKeyRef and exposes the service host for allow-lists", () => {
    const env = Object.fromEntries((c.env ?? []).map((e) => [e.name, e]));
    assert.equal(env.GRAFANA_SERVICE_ACCOUNT_TOKEN?.valueFrom?.secretKeyRef?.name, "submcp-grafana-secret");
    assert.equal(env.GRAFANA_SERVICE_ACCOUNT_TOKEN?.value, undefined);
    assert.equal(env.UOMCP_SERVICE_HOST?.value, "submcp-grafana.obs.svc.cluster.local:8000");
    assert.equal(secret?.stringData?.GRAFANA_SERVICE_ACCOUNT_TOKEN, "s3cr3t");
  });

  test("creates a ClusterIP service on the provider port and labels everything as managed", () => {
    assert.equal(service.spec?.type, "ClusterIP");
    assert.equal(service.spec?.ports?.[0]?.port, 8000);
    for (const m of [deployment, service, secret!]) assert.equal(m.metadata?.labels?.["app.kubernetes.io/managed-by"], "unified-observability-mcp");
  });

  test("omits the Secret when the provider has no secrets", () => {
    assert.equal(buildManifests("p", { ...spec, secrets: {} }, "obs", 0).secret, undefined);
  });
});
