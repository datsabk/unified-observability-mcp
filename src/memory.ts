import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import yaml from "js-yaml";

/**
 * Incident memory: one Markdown file (YAML frontmatter + fixed sections) per note on the
 * persistent volume. The Markdown files are the source of truth; the SQLite FTS5 index is
 * derived from them and rebuilt on startup, so notes edited or pruned by hand (or by a UI)
 * are picked up after a restart.
 */

export interface NoteInput {
  service: string;
  title: string;
  symptoms: string;
  rootCause: string;
  resolution: string;
  tags: string[];
  /** Fingerprint of the token that saved the note. */
  author?: string;
}

export interface IncidentNote extends NoteInput {
  author: string;
  id: string;
  timestamp: string;
  /** File name relative to the memory directory. */
  file: string;
}

const SECTIONS = [
  ["symptoms", "Symptoms"],
  ["rootCause", "Root Cause"],
  ["resolution", "Resolution & Prevention"],
] as const;

const MAX_LIMIT = 20;
const MAX_TERMS = 32;
// bm25 weights, in column order: id, timestamp, file, author, service, title, symptoms, root_cause, resolution, tags
const BM25_WEIGHTS = "0, 0, 0, 0, 2.0, 5.0, 3.0, 2.0, 1.0, 4.0";

type Row = Record<"id" | "timestamp" | "file" | "author" | "service" | "title" | "symptoms" | "root_cause" | "resolution" | "tags", string>;

export class IncidentMemoryStore {
  private readonly db: Database.Database;

  constructor(
    private readonly dir: string,
    private readonly onWarn: (msg: string, fields?: Record<string, unknown>) => void = () => {},
  ) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
    this.db = new Database(path.join(dir, "memory_index.sqlite"));
    this.db.pragma("journal_mode = WAL");
    // The index is derived data: rebuild it from Markdown on every start (also migrates old schemas).
    this.db.exec(`
      DROP TABLE IF EXISTS incident_notes;
      CREATE VIRTUAL TABLE incident_notes USING fts5(
        id UNINDEXED, timestamp UNINDEXED, file UNINDEXED, author UNINDEXED,
        service, title, symptoms, root_cause, resolution, tags,
        tokenize = 'unicode61 remove_diacritics 2'
      );
    `);
    this.reindex();
  }

  /** Rebuild the search index from the Markdown files on disk. Returns the number of notes indexed. */
  public reindex(): number {
    const files = fs.readdirSync(this.dir).filter((f) => f.endsWith(".md"));
    const notes: IncidentNote[] = [];
    for (const file of files) {
      try {
        notes.push(parseNote(file, fs.readFileSync(path.join(this.dir, file), "utf-8")));
      } catch (err) {
        this.onWarn("skipping malformed incident note", { file, reason: (err as Error).message });
      }
    }
    const tx = this.db.transaction((all: IncidentNote[]) => {
      this.db.exec("DELETE FROM incident_notes");
      for (const n of all) this.insert(n);
    });
    tx(notes);
    return notes.length;
  }

  public saveNote(input: NoteInput): IncidentNote {
    const now = new Date();
    const id = `inc-${now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}-${randomBytes(4).toString("hex")}`;
    const file = `${id}-${slugify(input.service) || "service"}.md`;
    const note: IncidentNote = {
      ...input,
      author: input.author ?? "",
      title: singleLine(input.title),
      tags: normalizeTags(input.tags),
      id,
      timestamp: now.toISOString(),
      file,
    };
    // "wx": never overwrite an existing note.
    fs.writeFileSync(path.join(this.dir, file), renderNote(note), { encoding: "utf-8", flag: "wx", mode: 0o640 });
    this.insert(note);
    return note;
  }

  public searchNotes(query: string, service?: string, limit = 5): IncidentNote[] {
    const lim = Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit) || 5));
    const match = toFtsQuery(query);
    const params: unknown[] = [];
    let where = "";

    if (match) {
      where = "incident_notes MATCH ?";
      params.push(match);
    }
    if (service?.trim()) {
      where += `${where ? " AND " : ""}service LIKE ? ESCAPE '\\'`;
      params.push(`%${service.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    const order = match ? `bm25(incident_notes, ${BM25_WEIGHTS})` : "timestamp DESC, rowid DESC";
    const sql = `SELECT id, timestamp, file, author, service, title, symptoms, root_cause, resolution, tags
                 FROM incident_notes ${where ? `WHERE ${where}` : ""} ORDER BY ${order} LIMIT ?`;
    params.push(lim);
    return (this.db.prepare(sql).all(...params) as Row[]).map(fromRow);
  }

  public count(): number {
    return (this.db.prepare("SELECT count(*) AS n FROM incident_notes").get() as { n: number }).n;
  }

  public close(): void {
    if (this.db.open) this.db.close();
  }

  private insert(n: IncidentNote): void {
    this.db
      .prepare(
        `INSERT INTO incident_notes (id, timestamp, file, author, service, title, symptoms, root_cause, resolution, tags)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(n.id, n.timestamp, n.file, n.author, n.service, n.title, n.symptoms, n.rootCause, n.resolution, n.tags.join("\n"));
  }
}

/**
 * Turn free text into a safe FTS5 expression: every term becomes a quoted prefix string, OR-ed
 * together. Quoting neutralises FTS5 syntax (AND/OR/NOT/NEAR, column filters, parentheses,
 * carets), and hyphenated terms like "db-pool" become phrase queries instead of column filters.
 */
export function toFtsQuery(query: string): string {
  const terms = query.match(/[\p{L}\p{N}_]+(?:[-.:/][\p{L}\p{N}_]+)*/gu) ?? [];
  const unique = [...new Set(terms.map((t) => t.toLowerCase()))].slice(0, MAX_TERMS);
  return unique.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" OR ");
}

function renderNote(n: IncidentNote): string {
  const frontmatter = yaml.dump(
    { id: n.id, timestamp: n.timestamp, service: n.service, tags: n.tags, ...(n.author ? { author: n.author } : {}) },
    { schema: yaml.CORE_SCHEMA, lineWidth: -1 },
  );
  const sections = SECTIONS.map(([key, heading]) => `## ${heading}\n${escapeHeadings(n[key])}\n`);
  return `---\n${frontmatter}---\n# ${n.title}\n\n${sections.join("\n")}`;
}

function parseNote(file: string, raw: string): IncidentNote {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!fm) throw new Error("missing YAML frontmatter");
  const meta = yaml.load(fm[1]!, { schema: yaml.CORE_SCHEMA });
  if (!meta || typeof meta !== "object") throw new Error("frontmatter is not a mapping");
  const m = meta as Record<string, unknown>;
  if (typeof m.service !== "string" || !m.service) throw new Error("frontmatter.service is required");

  const body = raw.slice(fm[0].length);
  const title = /^# (.*)$/m.exec(body)?.[1]?.trim() ?? (typeof m.title === "string" ? m.title : "");
  const section = (heading: string) => {
    const re = new RegExp(`^## ${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*\\r?\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m");
    return unescapeHeadings(re.exec(body)?.[1]?.trim() ?? "");
  };
  const tags = Array.isArray(m.tags) ? m.tags.map(String) : typeof m.tags === "string" ? m.tags.split(/[\s,]+/) : [];

  return {
    id: typeof m.id === "string" && m.id ? m.id : path.basename(file, ".md"),
    timestamp: typeof m.timestamp === "string" ? m.timestamp : "",
    file,
    author: typeof m.author === "string" ? m.author : "",
    service: m.service,
    title,
    symptoms: section("Symptoms"),
    rootCause: section("Root Cause"),
    resolution: section("Resolution & Prevention"),
    tags: normalizeTags(tags),
  };
}

function fromRow(r: Row): IncidentNote {
  return {
    id: r.id,
    timestamp: r.timestamp,
    file: r.file,
    author: r.author,
    service: r.service,
    title: r.title,
    symptoms: r.symptoms,
    rootCause: r.root_cause,
    resolution: r.resolution,
    tags: r.tags ? r.tags.split("\n") : [],
  };
}

/** Keep user text from creating new sections: escape Markdown headings at line start. */
function escapeHeadings(text: string): string {
  return text.replace(/^(\\*)(#{1,6}\s)/gm, "\\$1$2");
}
function unescapeHeadings(text: string): string {
  return text.replace(/^\\(\\*#{1,6}\s)/gm, "$1");
}

function singleLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, " ").trim();
}

function normalizeTags(tags: string[]): string[] {
  return [...new Set(tags.map((t) => singleLine(t)).filter(Boolean))];
}

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "").slice(0, 40);
}
