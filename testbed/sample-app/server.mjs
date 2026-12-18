// Sample "checkout" service for the test bed. It needs no dependencies:
// - serves GET /checkout, /cart, /products, /health and Prometheus metrics on /metrics;
// - sends traces and logs as OTLP/HTTP JSON to $OTEL_EXPORTER_OTLP_ENDPOINT;
// - generates its own traffic, and every INCIDENT_EVERY_SECONDS runs an incident for
//   INCIDENT_DURATION_SECONDS: the DB pool is exhausted, /checkout slows down and returns 503s;
// - if SENTRY_DSN is set, reports its 500s and 503s to Sentry as error events (throttled, see below).
// `node server.mjs --selftest` simulates traffic and prints the outputs without opening sockets.
import http from "node:http";
import { randomBytes } from "node:crypto";

const PORT = Number(process.env.PORT ?? 8080);
const SERVICE = process.env.SERVICE_NAME ?? "checkout-service";
const OTLP = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.replace(/\/$/, "");
const INCIDENT_EVERY_MS = Number(process.env.INCIDENT_EVERY_SECONDS ?? 600) * 1000;
const INCIDENT_FOR_MS = Number(process.env.INCIDENT_DURATION_SECONDS ?? 180) * 1000;
const ROUTES = ["/checkout", "/cart", "/products"];
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
const POOL_SIZE = 20;
const MAX_BUFFER = 1000;
// Sentry: at most one event per error type every SENTRY_MIN_INTERVAL_SECONDS, and SENTRY_MAX_EVENTS per run,
// so a long-running test bed stays well inside a free plan's error quota.
const SENTRY_MIN_INTERVAL_MS = Number(process.env.SENTRY_MIN_INTERVAL_SECONDS ?? 60) * 1000;
const SENTRY_MAX_EVENTS = Number(process.env.SENTRY_MAX_EVENTS ?? 200);
const CLIENT = "uomcp-testbed-sample-app/1.0.0";
const ERRORS = {
  500: { type: "TypeError", value: "Cannot read properties of undefined (reading 'sku')" },
  503: { type: "DbPoolExhaustedError", value: "db pool exhausted: timed out after 2000ms waiting for a connection (pool=primary size=20)" },
};

const started = Date.now();
const requests = new Map(); // "route|status" -> count
const durations = new Map(); // route -> { counts per bucket, sum, count }
let poolInUse = 4;
let logs = [];
let spans = [];

function incidentActive(now = Date.now()) {
  if (process.env.INCIDENT === "always") return true;
  if (process.env.INCIDENT === "never") return false;
  // The incident occupies the last INCIDENT_FOR_MS of every INCIDENT_EVERY_MS window.
  return (now - started) % INCIDENT_EVERY_MS >= INCIDENT_EVERY_MS - INCIDENT_FOR_MS;
}

const hex = (bytes) => randomBytes(bytes).toString("hex");
const nanos = (ms) => `${BigInt(Math.round(ms)) * 1_000_000n}`;
const SEVERITY = { INFO: 9, WARN: 13, ERROR: 17 };

function record(route, status, seconds) {
  const key = `${route}|${status}`;
  requests.set(key, (requests.get(key) ?? 0) + 1);
  const d = durations.get(route) ?? { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 };
  BUCKETS.forEach((le, i) => { if (seconds <= le) d.buckets[i]++; });
  d.sum += seconds;
  d.count++;
  durations.set(route, d);
}

function push(buffer, item) {
  buffer.push(item);
  if (buffer.length > MAX_BUFFER) buffer.shift();
}

/** Simulate one request: returns its status, latency and log message. */
function simulate(route) {
  const incident = incidentActive();
  let seconds = 0.01 + Math.random() * 0.08;
  let status = Math.random() < 0.01 ? 500 : 200;
  let level = "INFO";
  let message = "request served";

  if (incident && route === "/checkout") {
    poolInUse = POOL_SIZE;
    seconds += 0.5 + Math.random() * 1.5;
    const r = Math.random();
    if (r < 0.35) {
      status = 503;
      level = "ERROR";
      message = "db pool exhausted: timed out after 2000ms waiting for a connection (pool=primary size=20)";
    } else if (r < 0.6) {
      level = "WARN";
      message = "slow query: SELECT * FROM orders WHERE customer_id = $1 took 1.8s";
    }
  } else {
    poolInUse = Math.min(POOL_SIZE, 3 + Math.round(Math.random() * 4));
  }
  if (status === 500) {
    level = "ERROR";
    message = "unhandled exception: TypeError: Cannot read properties of undefined (reading 'sku')";
  }

  record(route, status, seconds);
  const end = Date.now();
  const traceId = hex(16);
  const spanId = hex(8);
  if (status >= 500) reportError(status, route, traceId, spanId, end);
  const durationMs = Math.round(seconds * 1000);
  const line = { time: new Date(end).toISOString(), level, service: SERVICE, route, status, duration_ms: durationMs, msg: message, trace_id: traceId };
  if (level !== "INFO" || Math.random() < 0.05) console.log(JSON.stringify(line));

  push(logs, {
    timeUnixNano: nanos(end),
    severityText: level,
    severityNumber: SEVERITY[level],
    body: { stringValue: message },
    traceId,
    spanId,
    attributes: [
      { key: "http.route", value: { stringValue: route } },
      { key: "http.response.status_code", value: { intValue: status } },
      { key: "duration_ms", value: { intValue: durationMs } },
    ],
  });
  push(spans, {
    traceId,
    spanId,
    name: `GET ${route}`,
    kind: 2, // SERVER
    startTimeUnixNano: nanos(end - seconds * 1000),
    endTimeUnixNano: nanos(end),
    attributes: [
      { key: "http.request.method", value: { stringValue: "GET" } },
      { key: "http.route", value: { stringValue: route } },
      { key: "http.response.status_code", value: { intValue: status } },
    ],
    status: { code: status >= 500 ? 2 : 1 },
  });
  return { status, seconds, message };
}

function metrics() {
  const out = [
    "# HELP http_requests_total Requests served, by route and status.",
    "# TYPE http_requests_total counter",
  ];
  for (const [key, n] of requests) {
    const [route, status] = key.split("|");
    out.push(`http_requests_total{service="${SERVICE}",route="${route}",status="${status}"} ${n}`);
  }
  out.push("# HELP http_request_duration_seconds Request latency.", "# TYPE http_request_duration_seconds histogram");
  for (const [route, d] of durations) {
    const labels = `service="${SERVICE}",route="${route}"`;
    BUCKETS.forEach((le, i) => out.push(`http_request_duration_seconds_bucket{${labels},le="${le}"} ${d.buckets[i]}`));
    out.push(`http_request_duration_seconds_bucket{${labels},le="+Inf"} ${d.count}`);
    out.push(`http_request_duration_seconds_sum{${labels}} ${d.sum.toFixed(6)}`);
    out.push(`http_request_duration_seconds_count{${labels}} ${d.count}`);
  }
  out.push(
    "# HELP db_pool_connections_in_use Connections checked out of the primary DB pool.",
    "# TYPE db_pool_connections_in_use gauge",
    `db_pool_connections_in_use{service="${SERVICE}",pool="primary"} ${poolInUse}`,
    "# HELP db_pool_connections_max Size of the primary DB pool.",
    "# TYPE db_pool_connections_max gauge",
    `db_pool_connections_max{service="${SERVICE}",pool="primary"} ${POOL_SIZE}`,
    "# HELP incident_active 1 while the simulated incident is running.",
    "# TYPE incident_active gauge",
    `incident_active{service="${SERVICE}"} ${incidentActive() ? 1 : 0}`,
  );
  return `${out.join("\n")}\n`;
}

const resource = { attributes: [{ key: "service.name", value: { stringValue: SERVICE } }, { key: "deployment.environment", value: { stringValue: "testbed" } }] };
const scope = { name: "uomcp-testbed-sample-app", version: "1.0.0" };

function otlpPayloads() {
  const batch = { logs, spans };
  logs = [];
  spans = [];
  return {
    logs: batch.logs.length ? { resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: batch.logs }] }] } : null,
    traces: batch.spans.length ? { resourceSpans: [{ resource, scopeSpans: [{ scope, spans: batch.spans }] }] } : null,
  };
}

/** Parse a Sentry DSN (https://<public key>@<host>[/<path>]/<project id>) into its envelope endpoint. */
function parseDsn(dsn) {
  if (!dsn) return null;
  const u = new URL(dsn);
  const parts = u.pathname.split("/").filter(Boolean);
  const projectId = parts.pop();
  if (!u.username || !projectId) throw new Error("SENTRY_DSN must look like https://<key>@<host>/<project id>");
  const prefix = parts.length ? `/${parts.join("/")}` : "";
  return { key: decodeURIComponent(u.username), url: `${u.protocol}//${u.host}${prefix}/api/${projectId}/envelope/` };
}

let sentry = parseDsn(process.env.SENTRY_DSN);
let sentryQueue = [];
let sentrySent = 0;
const sentryLast = new Map(); // error type -> time of the last event

function reportError(status, route, traceId, spanId, now) {
  const err = ERRORS[status];
  if (!sentry || !err || sentrySent >= SENTRY_MAX_EVENTS) return;
  if (now - (sentryLast.get(err.type) ?? -Infinity) < SENTRY_MIN_INTERVAL_MS) return;
  sentryLast.set(err.type, now);
  sentrySent++;
  sentryQueue.push({
    event_id: hex(16),
    timestamp: now / 1000,
    platform: "node",
    level: "error",
    logger: SERVICE,
    server_name: "sample-app",
    release: `${SERVICE}@1.0.0`,
    environment: "testbed",
    transaction: `GET ${route}`,
    tags: { service: SERVICE, "http.route": route, "http.status_code": String(status) },
    exception: { values: [{ type: err.type, value: err.value, mechanism: { type: "generic", handled: true } }] },
    // The same trace id as the OTLP span and log, so the error can be followed into SigNoz or Datadog.
    contexts: { trace: { trace_id: traceId, span_id: spanId, op: "http.server" } },
    fingerprint: [err.type],
  });
}

/** A Sentry envelope carrying one event: envelope header, item header, payload, one JSON document per line. */
function sentryEnvelope(event) {
  return `${JSON.stringify({ event_id: event.event_id, sent_at: new Date().toISOString() })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify(event)}\n`;
}

let lastSentryWarning = 0;
async function exportSentry() {
  const batch = sentryQueue;
  sentryQueue = [];
  for (const event of batch) {
    try {
      const res = await fetch(sentry.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-sentry-envelope",
          "X-Sentry-Auth": `Sentry sentry_version=7, sentry_client=${CLIENT}, sentry_key=${sentry.key}`,
        },
        body: sentryEnvelope(event),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      if (Date.now() - lastSentryWarning > 60_000) {
        lastSentryWarning = Date.now();
        console.warn(JSON.stringify({ level: "WARN", msg: `Sentry export failed: ${err.message}` }));
      }
    }
  }
}

let lastExportWarning = 0;
async function exportOtlp() {
  if (!OTLP) return;
  const { logs: l, traces: t } = otlpPayloads();
  for (const [path, body] of [["/v1/logs", l], ["/v1/traces", t]]) {
    if (!body) continue;
    try {
      const res = await fetch(`${OTLP}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      if (Date.now() - lastExportWarning > 60_000) {
        lastExportWarning = Date.now();
        console.warn(JSON.stringify({ level: "WARN", msg: `OTLP export to ${OTLP}${path} failed: ${err.message}` }));
      }
    }
  }
}

if (process.argv.includes("--selftest")) {
  sentry ??= parseDsn("https://publickey@o0.ingest.sentry.invalid/42"); // queued only, never sent
  for (let i = 0; i < 300; i++) simulate(ROUTES[i % ROUTES.length]);
  process.env.INCIDENT = "always";
  for (let i = 0; i < 50; i++) simulate("/checkout");
  const p = otlpPayloads();
  console.log(metrics());
  console.log(`selftest: ${p.logs.resourceLogs[0].scopeLogs[0].logRecords.length} log records, ${p.traces.resourceSpans[0].scopeSpans[0].spans.length} spans`);
  const lines = sentryQueue.length ? sentryEnvelope(sentryQueue[0]).trimEnd().split("\n").map((l) => JSON.parse(l)) : [];
  console.log(`selftest: ${sentryQueue.length} Sentry events queued (${sentryQueue.map((e) => e.exception.values[0].type).join(", ")}) for ${sentry.url}; envelope has ${lines.length} lines, item type ${lines[1]?.type}`);
  process.exit(0);
}

const server = http.createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (path === "/metrics") {
    res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4" }).end(metrics());
  } else if (path === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"status":"ok"}');
  } else if (ROUTES.includes(path)) {
    const r = simulate(path);
    setTimeout(() => res.writeHead(r.status, { "Content-Type": "application/json" }).end(JSON.stringify({ route: path, status: r.status, message: r.message })), r.seconds * 1000);
  } else {
    res.writeHead(404).end();
  }
});

server.listen(PORT, () => console.log(JSON.stringify({ level: "INFO", msg: `${SERVICE} listening on :${PORT}`, otlp: OTLP ?? null, sentry: sentry ? new URL(sentry.url).host : null })));
setInterval(() => simulate(ROUTES[Math.floor(Math.random() * ROUTES.length)]), 200).unref();
setInterval(() => { void exportOtlp(); if (sentry) void exportSentry(); }, 2000).unref();
process.on("SIGTERM", () => server.close(() => process.exit(0)));
