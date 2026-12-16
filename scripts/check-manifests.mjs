#!/usr/bin/env node
// Fail if k8s/deploy.yaml differs *semantically* from a fresh render of the chart.
// Comparing parsed documents (not text) keeps the check independent of Helm's YAML formatting.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import yaml from "js-yaml";

const canon = (v) =>
  Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
const docs = (text) => yaml.loadAll(text).filter(Boolean).map(canon);
const id = (d) => `${d.kind}/${d.metadata?.name}`;

const annotate = (title, msg) => {
  console.error(msg);
  if (process.env.GITHUB_ACTIONS) console.log(`::error title=${title}::${msg.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`);
};

const committed = docs(fs.readFileSync("k8s/deploy.yaml", "utf-8"));
let rendered;
try {
  rendered = execFileSync("bash", ["scripts/render-manifests.sh", "--stdout"], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
} catch (err) {
  annotate("helm template failed", `scripts/render-manifests.sh failed:\n${String(err.stderr ?? err.message).slice(0, 3000)}`);
  process.exit(1);
}
const fresh = docs(rendered);

const problems = [];
const byId = new Map(committed.map((d) => [id(d), d]));
for (const d of fresh) {
  const c = byId.get(id(d));
  if (!c) problems.push(`missing in k8s/deploy.yaml: ${id(d)}`);
  else if (JSON.stringify(c) !== JSON.stringify(d)) problems.push(`differs: ${id(d)}\n  committed: ${JSON.stringify(c).slice(0, 600)}\n  rendered:  ${JSON.stringify(d).slice(0, 600)}`);
  byId.delete(id(d));
}
for (const extra of byId.keys()) problems.push(`not produced by the chart anymore: ${extra}`);

if (problems.length) {
  annotate("manifest drift", `k8s/deploy.yaml is out of date - run scripts/render-manifests.sh\n${problems.join("\n")}`);
  process.exit(1);
}
console.log(`k8s/deploy.yaml is up to date (${fresh.length} documents)`);
