import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { IncidentNote } from "./types.js";

export class IncidentMemoryStore {
  private memoryDir: string;
  private db: Database.Database;

  constructor(memoryDir: string) {
    this.memoryDir = memoryDir;
    fs.mkdirSync(this.memoryDir, { recursive: true });

    const dbPath = path.join(this.memoryDir, "memory_index.sqlite");
    this.db = new Database(dbPath);
    this.initSchema();
  }

  private initSchema() {
    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS incident_notes USING fts5(
        id UNINDEXED,
        timestamp UNINDEXED,
        service,
        title,
        symptoms,
        root_cause,
        resolution,
        tags
      );
    `);
  }

  public saveNote(note: Omit<IncidentNote, "id" | "timestamp">): IncidentNote {
    const id = `inc-${Date.now()}`;
    const timestamp = new Date().toISOString();
    const fullNote: IncidentNote = { id, timestamp, ...note };

    const mdContent = [
      `---`,
      `id: ${fullNote.id}`,
      `timestamp: ${fullNote.timestamp}`,
      `service: ${fullNote.service}`,
      `tags: [${fullNote.tags.join(", ")}]`,
      `---`,
      `# ${fullNote.title}`,
      ``,
      `## Symptoms`,
      fullNote.symptoms,
      ``,
      `## Root Cause`,
      fullNote.rootCause,
      ``,
      `## Resolution & Prevention`,
      fullNote.resolution,
      ``
    ].join("\n");

    const filePath = path.join(this.memoryDir, `${id}-${this.slugify(fullNote.service)}.md`);
    fs.writeFileSync(filePath, mdContent, "utf-8");

    const stmt = this.db.prepare(`
      INSERT INTO incident_notes (id, timestamp, service, title, symptoms, root_cause, resolution, tags)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      fullNote.id,
      fullNote.timestamp,
      fullNote.service,
      fullNote.title,
      fullNote.symptoms,
      fullNote.rootCause,
      fullNote.resolution,
      fullNote.tags.join(" ")
    );

    return fullNote;
  }

  public searchNotes(query: string, service?: string, limit = 5): IncidentNote[] {
    const sanitizedQuery = query
      .replace(/[^\w\s-]/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((term) => `${term}*`)
      .join(" OR ");

    if (!sanitizedQuery && !service) {
      const rows = this.db
        .prepare(`SELECT * FROM incident_notes ORDER BY timestamp DESC LIMIT ?`)
        .all(limit) as any[];
      return rows.map(this.mapRow);
    }

    let sql = `SELECT * FROM incident_notes WHERE `;
    const params: any[] = [];

    if (sanitizedQuery) {
      sql += `incident_notes MATCH ? `;
      params.push(sanitizedQuery);
    }
    if (service) {
      sql += sanitizedQuery ? `AND service LIKE ? ` : `service LIKE ? `;
      params.push(`%${service}%`);
    }

    sql += `LIMIT ?`;
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as any[];
    return rows.map(this.mapRow);
  }

  private mapRow(row: any): IncidentNote {
    return {
      id: row.id,
      timestamp: row.timestamp,
      service: row.service,
      title: row.title,
      symptoms: row.symptoms,
      rootCause: row.root_cause,
      resolution: row.resolution,
      tags: row.tags ? row.tags.split(" ") : [],
    };
  }

  private slugify(text: string): string {
    return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  }
}
