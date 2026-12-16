import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import { IncidentMemoryStore, type NoteInput } from "../src/memory.js";

const base: NoteInput = {
  service: "payments",
  title: "DB pool exhausted",
  symptoms: "p99 latency spike, db-pool saturation",
  rootCause: "leaked connections in retry path",
  resolution: "close connections in finally block",
  tags: ["db-pool", "postgres"],
};

let dir: string;
let store: IncidentMemoryStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "uomcp-mem-"));
  store = new IncidentMemoryStore(dir);
});
afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function frontmatterOf(file: string): Record<string, unknown> {
  const raw = fs.readFileSync(file, "utf-8");
  const match = /^---\n([\s\S]*?)\n---\n/.exec(raw);
  assert.ok(match, "file must start with a YAML frontmatter block");
  return yaml.load(match[1]!) as Record<string, unknown>;
}

describe("IncidentMemoryStore.saveNote", () => {
  test("writes frontmatter that round-trips hostile values without injecting keys", () => {
    const note = store.saveNote({ ...base, service: "checkout\nseverity: sev0", tags: ["a: b", "x"] });
    const fm = frontmatterOf(path.join(dir, note.file));
    assert.equal(fm.service, "checkout\nseverity: sev0");
    assert.deepEqual(fm.tags, ["a: b", "x"]);
    assert.equal(fm.severity, undefined);
  });

  test("gives every note a unique id and file even when saved in the same millisecond", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 25; i++) ids.add(store.saveNote({ ...base, title: `n${i}` }).id);
    assert.equal(ids.size, 25);
    assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".md")).length, 25);
  });

  test("keeps a multi-line title on a single Markdown heading line", () => {
    const note = store.saveNote({ ...base, title: "line one\n# injected heading" });
    const body = fs.readFileSync(path.join(dir, note.file), "utf-8");
    assert.match(body, /^# line one # injected heading$/m);
  });
});

describe("IncidentMemoryStore.searchNotes", () => {
  test("finds notes by hyphenated terms such as tags like db-pool", () => {
    store.saveNote(base);
    const hits = store.searchNotes("db-pool exhausted");
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.title, "DB pool exhausted");
  });

  test("does not throw on FTS5 operators or punctuation in free text", () => {
    store.saveNote(base);
    for (const q of ['connection NOT closed', 'OR', 'AND timeout', 'NEAR(a b)', '"unbalanced', 'col:value', 'a* OR (b', '^start', '{x}']) {
      assert.doesNotThrow(() => store.searchNotes(q), `query ${JSON.stringify(q)} threw`);
    }
  });

  test("ranks the most relevant note first instead of returning insertion order", () => {
    for (let i = 1; i <= 6; i++) store.saveNote({ ...base, service: `svc${i}`, title: `generic timeout ${i}`, symptoms: "timeout", rootCause: "unknown", resolution: "restart", tags: [] });
    store.saveNote({ ...base, service: "orders", title: "Kafka consumer timeout", symptoms: "kafka consumer lag then kafka timeout", rootCause: "kafka rebalance storm", resolution: "tune session.timeout.ms", tags: ["kafka"] });
    const hits = store.searchNotes("kafka timeout");
    assert.equal(hits[0]!.title, "Kafka consumer timeout");
  });

  test("filters by service case-insensitively and treats % and _ literally", () => {
    store.saveNote(base);
    store.saveNote({ ...base, service: "pay_ments-v2" });
    assert.equal(store.searchNotes("pool", "PAYMENTS").length, 1);
    assert.equal(store.searchNotes("pool", "%").length, 0);
    assert.equal(store.searchNotes("pool", "pay_ments-v2").length, 1);
  });

  test("returns the most recent notes when the query has no searchable terms", () => {
    store.saveNote({ ...base, title: "older" });
    store.saveNote({ ...base, title: "newer" });
    const hits = store.searchNotes("   !!! ");
    assert.deepEqual(hits.map((h) => h.title), ["newer", "older"]);
  });

  test("caps the limit at 20", () => {
    for (let i = 0; i < 30; i++) store.saveNote({ ...base, title: `pool ${i}` });
    assert.equal(store.searchNotes("pool", undefined, 500).length, 20);
  });
});

describe("Markdown files are the source of truth", () => {
  test("re-indexes edited and deleted Markdown files on startup", () => {
    const keep = store.saveNote(base);
    const drop = store.saveNote({ ...base, title: "to be pruned" });
    store.close();

    const keepPath = path.join(dir, keep.file);
    fs.writeFileSync(keepPath, fs.readFileSync(keepPath, "utf-8").replace("leaked connections in retry path", "pgbouncer misconfiguration"));
    fs.rmSync(path.join(dir, drop.file));

    store = new IncidentMemoryStore(dir);
    const hits = store.searchNotes("pgbouncer");
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.rootCause, "pgbouncer misconfiguration");
    assert.equal(store.searchNotes("pruned").length, 0);
  });

  test("skips malformed Markdown files instead of failing to start", () => {
    store.saveNote(base);
    store.close();
    fs.writeFileSync(path.join(dir, "garbage.md"), "no frontmatter here");
    store = new IncidentMemoryStore(dir);
    assert.equal(store.searchNotes("pool").length, 1);
  });
});
