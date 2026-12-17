import express, { type NextFunction, type Request, type Response } from "express";
import { allowAll, type TokenAuthenticator } from "./auth.js";
import { KubeApiError } from "./kube.js";
import { errorMessage, type Logger } from "./log.js";
import { NotFoundError, ProviderConfigError, ProviderUnavailableError, type ProviderRegistry } from "./providers.js";
import type { SessionManager } from "./sessions.js";

export interface AppDeps {
  /** null only for auth.mode "none" (loopback-only local development). */
  auth: TokenAuthenticator | null;
  sessions: SessionManager;
  registry: ProviderRegistry;
  log: Logger;
  allowedOrigins: string[];
  maxBodyBytes: number;
  isReady: () => boolean;
}

export function createApp(deps: AppDeps): express.Express {
  const { auth, sessions, registry, log } = deps;
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", false);
  app.set("etag", false);

  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });
  app.get("/readyz", (_req, res) => {
    if (deps.isReady()) res.json({ status: "ready" });
    else res.status(503).json({ status: "not-ready" });
  });

  const requireScope = (scope: "mcp" | "admin") => (auth ? auth.middleware(scope) : allowAll());

  // Browsers always send Origin on cross-site requests; reject unknown ones (DNS-rebinding defence).
  const checkOrigin = (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && !deps.allowedOrigins.includes(origin)) {
      res.status(403).json({ error: "forbidden", message: "origin not allowed" });
      return;
    }
    next();
  };

  app.all(
    "/mcp",
    checkOrigin,
    requireScope("mcp"),
    express.json({ limit: deps.maxBodyBytes }),
    async (req: Request, res: Response) => {
      if (!["GET", "POST", "DELETE"].includes(req.method)) {
        res.setHeader("Allow", "GET, POST, DELETE");
        res.status(405).json({ error: "method_not_allowed" });
        return;
      }
      await sessions.handle(req, res, req.principal!);
    },
  );

  const api = express.Router();
  api.use(checkOrigin, requireScope("admin"), express.json({ limit: "16kb" }));

  api.get("/providers", async (_req, res) => {
    res.json({ providers: await registry.list() });
  });
  api.get("/providers/:id", async (req, res) => {
    res.json(await registry.view(req.params.id!));
  });
  for (const action of ["enable", "disable"] as const) {
    api.post(`/providers/:id/${action}`, async (req, res) => {
      if (req.body && typeof req.body === "object" && Object.keys(req.body).length > 0) {
        res.status(400).json({ error: "bad_request", message: "Provider definitions come from the catalog (config.yaml / Helm values); this endpoint only enables or disables a provider and takes no body." });
        return;
      }
      const view = action === "enable" ? await registry.enable(req.params.id!) : await registry.disable(req.params.id!);
      log.info(`provider ${action}d`, { provider: req.params.id, by: req.principal?.id });
      res.json(view);
    });
  }
  app.use("/api", api);

  app.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  // Express 5 forwards rejected promises from async handlers here.
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const status = (err as { status?: number; type?: string }).status;
    if (res.headersSent) return;
    if (err instanceof NotFoundError) return void res.status(404).json({ error: "not_found", message: err.message });
    if (err instanceof ProviderConfigError) return void res.status(409).json({ error: "conflict", message: err.message });
    if (err instanceof ProviderUnavailableError) return void res.status(503).json({ error: "unavailable", message: err.message });
    if (err instanceof KubeApiError) return void res.status(502).json({ error: "kubernetes_error", message: err.message });
    if (status === 400 || status === 413 || status === 415) return void res.status(status).json({ error: "bad_request", message: errorMessage(err) });
    log.error("unhandled request error", { path: req.path, method: req.method, error: errorMessage(err) });
    res.status(500).json({ error: "internal_error" });
  });

  return app;
}
