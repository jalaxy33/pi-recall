import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface EventRow {
  sessionId: string;
  entryId: string;
  parentId: string | null;
  seq: number;
  timestamp: string | null;
  role: string;
  kind: string;
  toolName: string | null;
  text: string;
}

export interface SearchOptions {
  query: string;
  sessionId?: string;
  role?: string;
  limit?: number;
  maxChars?: number;
}

export interface SearchHit {
  sessionId: string;
  entryId: string;
  seq: number;
  timestamp: string | null;
  role: string;
  kind: string;
  toolName: string | null;
  snippet: string;
}

export interface ReadOptions {
  sessionId?: string;
  entryId: string;
  before?: number;
  after?: number;
}

export interface ArtifactRow {
  artifactId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  path: string;
  chars: number;
  lines: number;
  sha256: string;
  createdAt: string;
  text: string;
}

export interface ArtifactHit {
  sessionId: string;
  artifactId: string;
  toolName: string;
  path: string;
  chars: number;
  lines: number;
  sha256: string;
  snippet: string;
  matchLine: number | null;
}

export interface HistoryEntry {
  sessionId: string;
  entryId: string;
  seq: number;
  timestamp: string | null;
  role: string;
  kind: string;
  toolName: string | null;
  text: string;
}

interface EventDbRow {
  session_id: string;
  entry_id: string;
  seq: number;
  timestamp: string | null;
  role: string;
  kind: string;
  tool_name: string | null;
  text: string;
}

interface ArtifactDbRow {
  artifact_id: string;
  session_id: string;
  tool_name: string;
  path: string;
  chars: number;
  lines: number;
  sha256: string;
  text: string;
  snippet?: string;
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, "\\$&");
}

function matchLineFor(text: string, terms: string[]): number | null {
  const lower = text.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const found = lower.indexOf(term.toLowerCase());
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  if (at < 0) return null;
  let line = 1;
  for (let i = 0; i < at; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function excerpt(text: string, terms: string[], maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  const lower = normalized.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const found = lower.indexOf(term.toLowerCase());
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  if (at < 0) return `${normalized.slice(0, maxChars)}...`;
  const start = Math.max(0, at - Math.floor(maxChars / 3));
  const end = Math.min(normalized.length, start + maxChars);
  return `${start > 0 ? "..." : ""}${normalized.slice(start, end)}${end < normalized.length ? "..." : ""}`;
}

export class RecallStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        session_file TEXT,
        last_seq INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        parent_id TEXT,
        seq INTEGER NOT NULL,
        timestamp TEXT,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        tool_name TEXT,
        text TEXT NOT NULL,
        UNIQUE(session_id, entry_id)
      );

      CREATE INDEX IF NOT EXISTS events_session_seq ON events(session_id, seq);

      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
        text,
        content='events',
        content_rowid='rowid',
        tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
        INSERT INTO events_fts(rowid, text) VALUES (new.rowid, new.text);
      END;

      CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
        INSERT INTO events_fts(events_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
      END;

      CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE ON events BEGIN
        INSERT INTO events_fts(events_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
        INSERT INTO events_fts(rowid, text) VALUES (new.rowid, new.text);
      END;

      CREATE TABLE IF NOT EXISTS artifacts (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        artifact_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        path TEXT NOT NULL,
        chars INTEGER NOT NULL,
        lines INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL,
        text TEXT NOT NULL,
        UNIQUE(session_id, artifact_id)
      );

      CREATE INDEX IF NOT EXISTS artifacts_session ON artifacts(session_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS artifacts_fts USING fts5(
        text,
        content='artifacts',
        content_rowid='rowid',
        tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS artifacts_ai AFTER INSERT ON artifacts BEGIN
        INSERT INTO artifacts_fts(rowid, text) VALUES (new.rowid, new.text);
      END;

      CREATE TRIGGER IF NOT EXISTS artifacts_ad AFTER DELETE ON artifacts BEGIN
        INSERT INTO artifacts_fts(artifacts_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
      END;

      CREATE TRIGGER IF NOT EXISTS artifacts_au AFTER UPDATE ON artifacts BEGIN
        INSERT INTO artifacts_fts(artifacts_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
        INSERT INTO artifacts_fts(rowid, text) VALUES (new.rowid, new.text);
      END;
    `);
  }

  close(): void {
    this.db.close();
  }

  getLastSeq(sessionId: string): number {
    const row = this.db
      .prepare("SELECT last_seq FROM sessions WHERE session_id = ?")
      .get(sessionId) as { last_seq: number } | undefined;
    return row ? row.last_seq : -1;
  }

  insertEvents(
    sessionId: string,
    sessionFile: string | null,
    rows: EventRow[],
    lastSeq: number,
  ): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const insert = this.db.prepare(`
        INSERT OR IGNORE INTO events
          (session_id, entry_id, parent_id, seq, timestamp, role, kind, tool_name, text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of rows) {
        insert.run(
          row.sessionId,
          row.entryId,
          row.parentId,
          row.seq,
          row.timestamp,
          row.role,
          row.kind,
          row.toolName,
          row.text,
        );
      }
      this.db
        .prepare(`
          INSERT INTO sessions (session_id, session_file, last_seq, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            session_file = excluded.session_file,
            last_seq = MAX(sessions.last_seq, excluded.last_seq),
            updated_at = excluded.updated_at
        `)
        .run(sessionId, sessionFile, lastSeq, new Date().toISOString());
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  hasArtifact(sessionId: string, artifactId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM artifacts WHERE session_id = ? AND artifact_id = ?")
      .get(sessionId, artifactId);
    return Boolean(row);
  }

  insertArtifact(row: ArtifactRow): void {
    this.db
      .prepare(`
        INSERT OR IGNORE INTO artifacts
          (artifact_id, session_id, tool_call_id, tool_name, path, chars, lines, sha256, created_at, text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        row.artifactId,
        row.sessionId,
        row.toolCallId,
        row.toolName,
        row.path,
        row.chars,
        row.lines,
        row.sha256,
        row.createdAt,
        row.text,
      );
  }

  search(options: SearchOptions): SearchHit[] {
    const query = options.query.trim();
    if (!query) return [];
    const terms = query.split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    const limit = clamp(options.limit, 5, 1, 20);
    const maxChars = clamp(options.maxChars, 600, 200, 4000);
    const filters: string[] = [];
    const params: Array<string | number> = [];
    if (options.sessionId) {
      filters.push("e.session_id = ?");
      params.push(options.sessionId);
    }
    if (options.role) {
      filters.push("e.role = ?");
      params.push(options.role);
    }

    const useLike = terms.some((term) => term.length < 3);
    if (useLike) {
      const likeFilters = [...filters];
      for (const term of terms) {
        likeFilters.push("e.text LIKE ? ESCAPE '\\'");
        params.push(`%${escapeLike(term)}%`);
      }
      const where = likeFilters.length > 0 ? `WHERE ${likeFilters.join(" AND ")}` : "";
      const sql = `
        SELECT e.session_id, e.entry_id, e.seq, e.timestamp, e.role, e.kind, e.tool_name, e.text
        FROM events e
        ${where}
        ORDER BY e.seq DESC
        LIMIT ?
      `;
      const rows = this.db.prepare(sql).all(...params, limit) as unknown as EventDbRow[];
      return rows.map((row) => this.toHit(row, excerpt(row.text, terms, maxChars)));
    }

    const quote = (term: string) => `"${term.replace(/"/g, '""')}"`;
    const where = filters.length > 0 ? `AND ${filters.join(" AND ")}` : "";
    const sql = `
      SELECT
        e.session_id, e.entry_id, e.seq, e.timestamp, e.role, e.kind, e.tool_name,
        snippet(events_fts, 0, '[', ']', '...', 16) AS snippet
      FROM events_fts
      JOIN events e ON e.rowid = events_fts.rowid
      WHERE events_fts MATCH ? ${where}
      ORDER BY bm25(events_fts)
      LIMIT ?
    `;
    const runFts = (match: string) =>
      this.db.prepare(sql).all(match, ...params, limit) as unknown as Array<
        EventDbRow & { snippet: string }
      >;
    // AND keeps precision; if nothing matches all terms, retry with OR so a
    // natural-language query with one stray word can still recover entries.
    let rows = runFts(terms.map(quote).join(" AND "));
    if (rows.length === 0 && terms.length > 1) {
      rows = runFts(terms.map(quote).join(" OR "));
    }
    return rows.map((row) => this.toHit(row, excerpt(row.snippet, terms, maxChars)));
  }

  searchArtifacts(options: SearchOptions): ArtifactHit[] {
    if (options.role && options.role !== "toolResult") return [];
    const query = options.query.trim();
    if (!query) return [];
    const terms = query.split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    const limit = clamp(options.limit, 5, 1, 20);
    const maxChars = clamp(options.maxChars, 600, 200, 4000);
    const filters: string[] = [];
    const params: Array<string | number> = [];
    if (options.sessionId) {
      filters.push("a.session_id = ?");
      params.push(options.sessionId);
    }

    const quote = (term: string) => `"${term.replace(/"/g, '""')}"`;
    const where = filters.length > 0 ? `AND ${filters.join(" AND ")}` : "";
    const sql = `
      SELECT
        a.artifact_id, a.session_id, a.tool_name, a.path, a.chars, a.lines, a.sha256, a.text,
        snippet(artifacts_fts, 0, '[', ']', '...', 16) AS snippet
      FROM artifacts_fts
      JOIN artifacts a ON a.rowid = artifacts_fts.rowid
      WHERE artifacts_fts MATCH ? ${where}
      ORDER BY bm25(artifacts_fts)
      LIMIT ?
    `;
    const runFts = (match: string) =>
      this.db.prepare(sql).all(match, ...params, limit) as unknown as ArtifactDbRow[];
    let rows: ArtifactDbRow[];
    if (terms.some((term) => term.length < 3)) {
      const likeFilters = [...filters];
      for (const term of terms) {
        likeFilters.push("a.text LIKE ? ESCAPE '\\'");
        params.push(`%${escapeLike(term)}%`);
      }
      const whereLike = likeFilters.length > 0 ? `WHERE ${likeFilters.join(" AND ")}` : "";
      rows = this.db
        .prepare(`
          SELECT a.artifact_id, a.session_id, a.tool_name, a.path, a.chars, a.lines, a.sha256, a.text
          FROM artifacts a
          ${whereLike}
          ORDER BY a.rowid DESC
          LIMIT ?
        `)
        .all(...params, limit) as unknown as ArtifactDbRow[];
    } else {
      rows = runFts(terms.map(quote).join(" AND "));
      if (rows.length === 0 && terms.length > 1) {
        rows = runFts(terms.map(quote).join(" OR "));
      }
    }
    return rows.map((row) => ({
      sessionId: row.session_id,
      artifactId: row.artifact_id,
      toolName: row.tool_name,
      path: row.path,
      chars: row.chars,
      lines: row.lines,
      sha256: row.sha256,
      snippet: excerpt(row.text, terms, maxChars),
      matchLine: matchLineFor(row.text, terms),
    }));
  }

  read(options: ReadOptions): HistoryEntry[] {
    const entryId = options.entryId.trim();
    if (!entryId) throw new Error("entry_id is required");
    const sessionFilter = options.sessionId ? "AND session_id = ?" : "";
    const lookupParams = options.sessionId ? [entryId, options.sessionId] : [entryId];
    const matches = this.db
      .prepare(`
        SELECT session_id, entry_id, seq, timestamp, role, kind, tool_name, text
        FROM events
        WHERE entry_id = ? ${sessionFilter}
        ORDER BY seq DESC
        LIMIT 2
      `)
      .all(...lookupParams) as unknown as EventDbRow[];
    if (matches.length === 0) {
      throw new Error(
        options.sessionId
          ? `Entry ${entryId} was not found in session ${options.sessionId}`
          : `Entry ${entryId} was not found`,
      );
    }
    if (matches.length > 1) {
      throw new Error(`Entry ${entryId} exists in multiple sessions; pass session_id`);
    }
    const target = matches[0];
    const before = clamp(options.before, 0, 0, 5);
    const after = clamp(options.after, 0, 0, 5);
    const rows = this.db
      .prepare(`
        SELECT session_id, entry_id, seq, timestamp, role, kind, tool_name, text
        FROM events
        WHERE session_id = ? AND seq BETWEEN ? AND ?
        ORDER BY seq ASC
      `)
      .all(target.session_id, target.seq - before, target.seq + after) as unknown as EventDbRow[];
    return rows.map((row) => ({
      sessionId: row.session_id,
      entryId: row.entry_id,
      seq: row.seq,
      timestamp: row.timestamp,
      role: row.role,
      kind: row.kind,
      toolName: row.tool_name,
      text: row.text,
    }));
  }

  private toHit(row: EventDbRow, snippet: string): SearchHit {
    return {
      sessionId: row.session_id,
      entryId: row.entry_id,
      seq: row.seq,
      timestamp: row.timestamp,
      role: row.role,
      kind: row.kind,
      toolName: row.tool_name,
      snippet,
    };
  }
}

export function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters; request a smaller range or entry]`,
    truncated: true,
  };
}
