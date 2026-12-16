export type DriverType = "k8s-pod" | "remote-http";

export interface K8sProviderSpec {
  image: string;
  port: number;
  mcpPath: string;
  args?: string[];
  env?: Record<string, string>;
  secrets?: Record<string, string>;
}

export interface RemoteProviderSpec {
  url: string;
  headers?: Record<string, string>;
}

export interface ProviderConfig {
  name: string;
  driver: DriverType;
  enabled: boolean;
  signals: string[];
  k8s?: K8sProviderSpec;
  remote?: RemoteProviderSpec;
}

export interface OrchestratorConfig {
  namespace: string;
  idleTimeoutSeconds: number;
  memoryDir: string;
  providers: Record<string, ProviderConfig>;
}

export interface IncidentNote {
  id: string;
  timestamp: string;
  service: string;
  title: string;
  symptoms: string;
  rootCause: string;
  resolution: string;
  tags: string[];
}
