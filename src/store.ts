import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CHUNK_BYTES,
  ContentStore,
  analyzeFileContent,
  chunkBinary,
  chunkText,
  encodeChunk,
  sha256Hex,
  streamFileChunks,
  textStats,
  type ChunkLocation,
  type ChunkPiece,
} from "./content.ts";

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
  source?: "raw" | "indexed";
  sessionFile?: string;
  cwd?: string | null;
}

export interface ReadOptions {
  sessionId?: string;
  entryId: string;
  before?: number;
  after?: number;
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

export interface InsertRecordInput {
  recordId: string;
  sessionId: string;
  entryId?: string | null;
  toolCallId: string;
  toolName: string;
  kind: string;
  mime: string;
  searchable: boolean;
  data?: Buffer;
  filePath?: string;
  createdAt: string;
  sourcePath?: string;
}

export interface RecordRow {
  recordId: string;
  sessionId: string;
  entryId: string | null;
  toolCallId: string;
  toolName: string;
  kind: string;
  mime: string;
  searchable: boolean;
  chars: number;
  lines: number;
  bytes: number;
  sha256: string;
  chunkCount: number;
  createdAt: string;
  sourcePath: string | null;
}

export interface RecordSearchOptions {
  query: string;
  sessionId?: string;
  kind?: string;
  tool?: string;
  role?: string;
  limit?: number;
  maxChars?: number;
}

export interface RecordHit {
  sessionId: string;
  recordId: string;
  chunkId: number;
  chunkIndex: number;
  toolName: string;
  kind: string;
  mime: string;
  chars: number;
  lines: number;
  bytes: number;
  sha256: string;
  createdAt: string;
  sourcePath: string | null;
  snippet: string;
  matchLine: number | null;
  cursor: string;
  indexed: boolean;
  source?: "indexed";
  cwd?: string | null;
}

export interface ReadRecordOptions {
  sessionId: string;
  recordId?: string;
  chunkId?: number;
  cursor?: string;
  maxChars?: number;
}

export interface ReadRecordResult {
  record: RecordRow;
  text?: string;
  mimeType?: string;
  base64?: string;
  chunkId: number;
  chunkIndex: number;
  startLine: number;
  endLine: number;
  nextCursor?: string;
  truncated: boolean;
}

export interface RecallCursor {
  r: string;
  c: number;
  o: number;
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

interface ChunkDbRow {
  chunk_id: number;
  record_id: string;
  chunk_index: number;
  segment_id: string;
  offset: number;
  stored_size: number;
  raw_size: number;
  codec: "zstd" | "raw";
  start_byte: number;
  end_byte: number;
  start_line: number;
  end_line: number;
  indexed: number;
  session_id: string;
  tool_name: string;
  kind: string;
  mime: string;
  chars: number;
  lines: number;
  bytes: number;
  sha256: string;
  source_path: string | null;
  created_at: string;
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, "\\$&");
}

function matchIndex(textLower: string, terms: string[]): number {
  let at = -1;
  for (const term of terms) {
    const found = textLower.indexOf(term.toLowerCase());
    if (found < 0) return -1;
    if (at < 0 || found < at) at = found;
  }
  return at;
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

function newlineCountBefore(text: string, index: number): number {
  let count = 0;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) count++;
  return count;
}

export function encodeCursor(cursor: RecallCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeCursor(value: string): RecallCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as RecallCursor;
    if (
      parsed &&
      typeof parsed.r === "string" &&
      Number.isInteger(parsed.c) &&
      parsed.c >= 0 &&
      Number.isInteger(parsed.o) &&
      parsed.o >= 0
    ) {
      return parsed;
    }
  } catch {
    // fall through
  }
  throw new Error("Invalid recall cursor");
}

function chunkLocation(row: ChunkDbRow): ChunkLocation {
  return {
    segmentId: row.segment_id,
    offset: row.offset,
    storedSize: row.stored_size,
    rawSize: row.raw_size,
    codec: row.codec,
  };
}

function toRecord(row: Record<string, unknown>): RecordRow {
  return {
    recordId: String(row.record_id),
    sessionId: String(row.session_id),
    entryId: row.entry_id === null || row.entry_id === undefined ? null : String(row.entry_id),
    toolCallId: String(row.tool_call_id),
    toolName: String(row.tool_name),
    kind: String(row.kind),
    mime: String(row.mime),
    searchable: Boolean(row.searchable),
    chars: Number(row.chars),
    lines: Number(row.lines),
    bytes: Number(row.bytes),
    sha256: String(row.sha256),
    chunkCount: Number(row.chunk_count),
    createdAt: String(row.created_at),
    sourcePath: row.source_path === null || row.source_path === undefined ? null : String(row.source_path),
  };
}

function ensureColumn(
  db: DatabaseSync,
  table: string,
  column: string,
  definition: string,
): void {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
  if (!rows.some((row) => row.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export class RecallStore {
  readonly readOnly: boolean;
  private readonly db: DatabaseSync;
  private readonly content: ContentStore | undefined;
  readonly sessionDir: string;

  constructor(
    sessionDir: string,
    options: { readOnly?: boolean; eventsOnly?: boolean } = {},
  ) {
    this.sessionDir = sessionDir;
    this.readOnly = Boolean(options.readOnly);
    const dbPath = join(sessionDir, "index.sqlite");
    if (this.readOnly) {
      this.content = options.eventsOnly
        ? undefined
        : new ContentStore(sessionDir, { readOnly: true });
      this.db = new DatabaseSync(dbPath, { readOnly: true });
      return;
    }

    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(sessionDir, 0o700);
    } catch {
      // best-effort on platforms with restricted file modes
    }
    this.content = options.eventsOnly ? undefined : new ContentStore(sessionDir);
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

      CREATE TABLE IF NOT EXISTS records (
        record_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        entry_id TEXT,
        tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        mime TEXT NOT NULL,
        searchable INTEGER NOT NULL,
        chars INTEGER NOT NULL,
        lines INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        chunk_count INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        source_path TEXT
      );
      CREATE INDEX IF NOT EXISTS records_session ON records(session_id);

      CREATE TABLE IF NOT EXISTS chunks (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        record_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        segment_id TEXT NOT NULL,
        offset INTEGER NOT NULL,
        stored_size INTEGER NOT NULL,
        raw_size INTEGER NOT NULL,
        codec TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        start_byte INTEGER NOT NULL,
        end_byte INTEGER NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        indexed INTEGER NOT NULL DEFAULT 0,
        UNIQUE(record_id, chunk_index)
      );
      CREATE INDEX IF NOT EXISTS chunks_session_pending ON chunks(session_id, indexed);
      CREATE INDEX IF NOT EXISTS chunks_record ON chunks(record_id, chunk_index);

      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        text,
        content='',
        tokenize='trigram'
      );
      PRAGMA user_version = 3;
    `);
    ensureColumn(this.db, "sessions", "cwd", "TEXT");
    ensureColumn(this.db, "sessions", "raw_size", "INTEGER");
    ensureColumn(this.db, "sessions", "raw_mtime_ms", "INTEGER");
    for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      try {
        chmodSync(path, 0o600);
      } catch {
        // WAL/SHM may not exist yet; best-effort on all platforms
      }
    }
  }

  close(): void {
    this.content?.close();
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

  replaceEvents(
    sessionId: string,
    sessionFile: string,
    rows: EventRow[],
    meta: { cwd?: string | null; rawSize?: number | null; rawMtimeMs?: number | null } = {},
  ): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM events WHERE session_id = ?").run(sessionId);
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
          INSERT INTO sessions (session_id, session_file, last_seq, updated_at, cwd, raw_size, raw_mtime_ms)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            session_file = excluded.session_file,
            last_seq = excluded.last_seq,
            updated_at = excluded.updated_at,
            cwd = excluded.cwd,
            raw_size = excluded.raw_size,
            raw_mtime_ms = excluded.raw_mtime_ms
        `)
        .run(
          sessionId,
          sessionFile,
          rows.length - 1,
          new Date().toISOString(),
          meta.cwd ?? null,
          meta.rawSize ?? null,
          meta.rawMtimeMs ?? null,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getSessionMeta(sessionId: string): {
    sessionFile: string | null;
    lastSeq: number;
    cwd: string | null;
    rawSize: number | null;
    rawMtimeMs: number | null;
  } | undefined {
    const row = this.db
      .prepare(
        "SELECT session_file, last_seq, cwd, raw_size, raw_mtime_ms FROM sessions WHERE session_id = ?",
      )
      .get(sessionId) as
      | {
          session_file: string | null;
          last_seq: number;
          cwd: string | null;
          raw_size: number | null;
          raw_mtime_ms: number | null;
        }
      | undefined;
    if (!row) return undefined;
    return {
      sessionFile: row.session_file,
      lastSeq: row.last_seq,
      cwd: row.cwd,
      rawSize: row.raw_size,
      rawMtimeMs: row.raw_mtime_ms,
    };
  }

  hasRecord(sessionId: string, recordId: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM records WHERE session_id = ? AND record_id = ?")
        .get(sessionId, recordId),
    );
  }

  insertRecord(input: InsertRecordInput): boolean {
    if (!this.content) throw new Error("content storage is not enabled for this store");
    if (this.hasRecord(input.sessionId, input.recordId)) return false;
    if (!input.data && !input.filePath) {
      throw new Error("insertRecord requires data or filePath");
    }

    let stats: { chars: number; lines: number };
    let bytes: number;
    let recordSha: string;
    let chunkCount: number;
    let iteratePieces: () => Iterable<ChunkPiece>;

    if (input.filePath) {
      const analysis = analyzeFileContent(input.filePath, { text: input.searchable });
      stats = { chars: analysis.chars, lines: analysis.lines };
      bytes = analysis.bytes;
      recordSha = analysis.sha256;
      chunkCount = analysis.chunkCount;
      iteratePieces = () =>
        streamFileChunks(input.filePath!, {
          text: input.searchable,
          maxBytes: CHUNK_BYTES,
        });
    } else {
      const data = input.data!;
      stats = input.searchable ? textStats(data) : { chars: data.length, lines: 0 };
      bytes = data.length;
      recordSha = sha256Hex(data);
      const pieces = input.searchable ? chunkText(data, CHUNK_BYTES) : chunkBinary(data, CHUNK_BYTES);
      chunkCount = pieces.length;
      iteratePieces = () => pieces;
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(`
          INSERT OR IGNORE INTO records
            (record_id, session_id, entry_id, tool_call_id, tool_name, kind, mime,
             searchable, chars, lines, bytes, sha256, chunk_count, created_at, source_path)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.recordId,
          input.sessionId,
          input.entryId ?? null,
          input.toolCallId,
          input.toolName,
          input.kind,
          input.mime,
          input.searchable ? 1 : 0,
          stats.chars,
          stats.lines,
          bytes,
          recordSha,
          chunkCount,
          input.createdAt,
          input.sourcePath ?? null,
        );

      const insertChunk = this.db.prepare(`
        INSERT OR IGNORE INTO chunks
          (record_id, session_id, chunk_index, segment_id, offset, stored_size, raw_size,
           codec, sha256, start_byte, end_byte, start_line, end_line, indexed)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const findExisting = this.db.prepare(`
        SELECT segment_id, offset, stored_size, raw_size, codec
        FROM chunks
        WHERE session_id = ? AND sha256 = ?
        LIMIT 1
      `);

      let index = 0;
      for (const piece of iteratePieces()) {
        const rawSha = sha256Hex(piece.raw);
        const existing = findExisting.get(input.sessionId, rawSha) as
          | {
              segment_id: string;
              offset: number;
              stored_size: number;
              raw_size: number;
              codec: "zstd" | "raw";
            }
          | undefined;
        let location: ChunkLocation;
        if (existing) {
          const refLocation: ChunkLocation = {
            segmentId: existing.segment_id,
            offset: existing.offset,
            storedSize: existing.stored_size,
            rawSize: existing.raw_size,
            codec: existing.codec,
          };
          location = this.content.appendChunkReference(
            {
              recordId: input.recordId,
              sessionId: input.sessionId,
              chunkIndex: index,
              chunkCount,
              toolCallId: input.toolCallId,
              toolName: input.toolName,
              kind: input.kind,
              mime: input.mime,
              searchable: input.searchable,
              createdAt: input.createdAt,
              sourcePath: input.sourcePath,
              recordChars: stats.chars,
              recordLines: stats.lines,
              recordBytes: bytes,
              recordSha256: recordSha,
              chunkSha256: rawSha,
              codec: existing.codec,
              rawSize: existing.raw_size,
              startByte: piece.startByte,
              endByte: piece.endByte,
              startLine: piece.startLine,
              endLine: piece.endLine,
            },
            refLocation,
          );
        } else {
          const encoded = encodeChunk(piece.raw);
          location = this.content.appendChunk(
            {
              recordId: input.recordId,
              sessionId: input.sessionId,
              chunkIndex: index,
              chunkCount,
              toolCallId: input.toolCallId,
              toolName: input.toolName,
              kind: input.kind,
              mime: input.mime,
              searchable: input.searchable,
              createdAt: input.createdAt,
              sourcePath: input.sourcePath,
              recordChars: stats.chars,
              recordLines: stats.lines,
              recordBytes: bytes,
              recordSha256: recordSha,
              chunkSha256: rawSha,
              codec: encoded.codec,
              rawSize: piece.raw.length,
              startByte: piece.startByte,
              endByte: piece.endByte,
              startLine: piece.startLine,
              endLine: piece.endLine,
            },
            encoded.data,
          );
        }
        insertChunk.run(
          input.recordId,
          input.sessionId,
          index,
          location.segmentId,
          location.offset,
          location.storedSize,
          location.rawSize,
          location.codec,
          rawSha,
          piece.startByte,
          piece.endByte,
          piece.startLine,
          piece.endLine,
          input.searchable ? 0 : 1,
        );
        index++;
      }
      this.db.exec("COMMIT");
      this.content.sync();
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  rebuildFromSegments(sessionId: string): number {
    if (!this.content) return 0;
    const scanned = this.content.scanSegments();
    if (scanned.length === 0) return 0;
    let added = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const recordExists = this.db.prepare(
        "SELECT 1 FROM records WHERE session_id = ? AND record_id = ?",
      );
      const insertRecord = this.db.prepare(`
        INSERT OR IGNORE INTO records
          (record_id, session_id, entry_id, tool_call_id, tool_name, kind, mime,
           searchable, chars, lines, bytes, sha256, chunk_count, created_at, source_path)
        VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const chunkExists = this.db.prepare(
        "SELECT 1 FROM chunks WHERE record_id = ? AND chunk_index = ?",
      );
      const insertChunk = this.db.prepare(`
        INSERT OR IGNORE INTO chunks
          (record_id, session_id, chunk_index, segment_id, offset, stored_size, raw_size,
           codec, sha256, start_byte, end_byte, start_line, end_line, indexed)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const item of scanned) {
        const header = item.header;
        if (!recordExists.get(sessionId, header.recordId)) {
          insertRecord.run(
            header.recordId,
            sessionId,
            header.toolCallId,
            header.toolName,
            header.kind,
            header.mime,
            header.searchable ? 1 : 0,
            header.recordChars,
            header.recordLines,
            header.recordBytes,
            header.recordSha256,
            header.chunkCount,
            header.createdAt,
            header.sourcePath ?? null,
          );
        }
        if (!chunkExists.get(header.recordId, header.chunkIndex)) {
          insertChunk.run(
            header.recordId,
            sessionId,
            header.chunkIndex,
            item.segmentId,
            item.offset,
            item.storedSize,
            item.rawSize,
            item.codec,
            header.chunkSha256,
            header.startByte,
            header.endByte,
            header.startLine,
            header.endLine,
            header.searchable ? 0 : 1,
          );
          added++;
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return added;
  }

  indexPending(sessionId: string, limit = 32): { indexed: number; remaining: number } {
    if (!this.content) return { indexed: 0, remaining: 0 };
    const rows = this.db
      .prepare(`
        SELECT c.rowid AS chunk_id, c.record_id, c.chunk_index, c.segment_id, c.offset,
               c.stored_size, c.raw_size, c.codec, c.start_byte, c.end_byte,
               c.start_line, c.end_line, c.indexed,
               r.session_id, r.tool_name, r.kind, r.mime, r.chars, r.lines, r.bytes,
               r.sha256, r.source_path, r.created_at
        FROM chunks c
        JOIN records r ON r.record_id = c.record_id
        WHERE r.session_id = ? AND c.indexed = 0 AND r.searchable = 1
        ORDER BY c.rowid
        LIMIT ?
      `)
      .all(sessionId, Math.max(1, limit)) as unknown as ChunkDbRow[];
    if (rows.length === 0) return { indexed: 0, remaining: 0 };
    let indexed = 0;
    const insertFts = this.db.prepare("INSERT INTO chunks_fts(rowid, text) VALUES (?, ?)");
    const mark = this.db.prepare("UPDATE chunks SET indexed = 1 WHERE rowid = ?");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of rows) {
        const raw = this.content.readChunk(chunkLocation(row));
        const text = raw.toString("utf8");
        if (text.length > 0) insertFts.run(row.chunk_id, text);
        mark.run(row.chunk_id);
        indexed++;
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const remainingRow = this.db
      .prepare(`
        SELECT COUNT(*) AS count
        FROM chunks c
        JOIN records r ON r.record_id = c.record_id
        WHERE r.session_id = ? AND c.indexed = 0 AND r.searchable = 1
      `)
      .get(sessionId) as { count: number };
    return { indexed, remaining: Number(remainingRow?.count ?? 0) };
  }

  countEvents(options: { query: string; sessionId?: string; role?: string }): number {
    const query = options.query.trim();
    if (!query) return 0;
    const terms = query.split(/\s+/).filter(Boolean);
    if (terms.length === 0) return 0;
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
    if (terms.some((term) => term.length < 3)) {
      const where = ["1 = 1", ...filters];
      const likeParams = [...params];
      for (const term of terms) {
        where.push("e.text LIKE ? ESCAPE '\\'");
        likeParams.push(`%${escapeLike(term)}%`);
      }
      const row = this.db
        .prepare(`SELECT COUNT(*) AS count FROM events e WHERE ${where.join(" AND ")}`)
        .get(...likeParams) as { count: number } | undefined;
      return Number(row?.count ?? 0);
    }
    const quote = (term: string) => `"${term.replace(/"/g, '""')}"`;
    const where = filters.length > 0 ? `AND ${filters.join(" AND ")}` : "";
    const row = this.db
      .prepare(`
        SELECT COUNT(*) AS count
        FROM events_fts
        JOIN events e ON e.rowid = events_fts.rowid
        WHERE events_fts MATCH ? ${where}
      `)
      .get(terms.map(quote).join(" AND "), ...params) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  countRecords(options: {
    query: string;
    sessionId?: string;
    role?: string;
    kind?: string;
    tool?: string;
  }): number {
    if (!this.content) return 0;
    if (options.role && options.role !== "toolResult") return 0;
    const query = options.query.trim();
    if (!query) return 0;
    const terms = query.split(/\s+/).filter(Boolean);
    if (terms.length === 0) return 0;
    const filters: string[] = [];
    const params: Array<string | number> = [];
    if (options.sessionId) {
      filters.push("r.session_id = ?");
      params.push(options.sessionId);
    }
    if (options.kind) {
      filters.push("r.kind = ?");
      params.push(options.kind);
    }
    if (options.tool) {
      filters.push("r.tool_name = ?");
      params.push(options.tool);
    }
    const matchedRecordIds = new Set<string>();
    const shortTerm = terms.some((term) => term.length < 3);
    if (!shortTerm) {
      const quote = (term: string) => `"${term.replace(/"/g, '""')}"`;
      const where = filters.length > 0 ? `AND ${filters.join(" AND ")}` : "";
      const rows = this.db
        .prepare(`
          SELECT DISTINCT c.record_id
          FROM chunks_fts
          JOIN chunks c ON c.rowid = chunks_fts.rowid
          JOIN records r ON r.record_id = c.record_id
          WHERE chunks_fts MATCH ? AND c.indexed = 1 AND r.searchable = 1 ${where}
        `)
        .all(terms.map(quote).join(" AND "), ...params) as unknown as Array<{ record_id: string }>;
      for (const row of rows) matchedRecordIds.add(row.record_id);
    }

    const scanFilters = [...filters, "r.searchable = 1"];
    if (!shortTerm) scanFilters.push("c.indexed = 0");
    const scanWhere = `WHERE ${scanFilters.join(" AND ")}`;
    const chunkRows = this.db
      .prepare(`
        SELECT c.record_id, c.segment_id, c.offset, c.stored_size, c.raw_size, c.codec
        FROM chunks c
        JOIN records r ON r.record_id = c.record_id
        ${scanWhere}
      `)
      .all(...params) as unknown as Array<{
        record_id: string;
        segment_id: string;
        offset: number;
        stored_size: number;
        raw_size: number;
        codec: "zstd" | "raw";
      }>;
    for (const row of chunkRows) {
      if (matchedRecordIds.has(row.record_id)) continue;
      const raw = this.content.readChunk({
        segmentId: row.segment_id,
        offset: row.offset,
        storedSize: row.stored_size,
        rawSize: row.raw_size,
        codec: row.codec,
      });
      const text = raw.toString("utf8").toLowerCase();
      if (terms.every((term) => text.includes(term.toLowerCase()))) {
        matchedRecordIds.add(row.record_id);
      }
    }
    return matchedRecordIds.size;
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
    let rows = runFts(terms.map(quote).join(" AND "));
    if (rows.length === 0 && terms.length > 1) {
      rows = runFts(terms.map(quote).join(" OR "));
    }
    return rows.map((row) => this.toHit(row, excerpt(row.snippet, terms, maxChars)));
  }

  searchRecords(options: RecordSearchOptions): RecordHit[] {
    if (!this.content) return [];
    const query = options.query.trim();
    if (!query) return [];
    if (options.role && options.role !== "toolResult") return [];
    const terms = query.split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    const limit = clamp(options.limit, 5, 1, 20);
    const maxChars = clamp(options.maxChars, 600, 200, 4000);
    const filters: string[] = [];
    const params: Array<string | number> = [];
    if (options.sessionId) {
      filters.push("r.session_id = ?");
      params.push(options.sessionId);
    }
    if (options.kind) {
      filters.push("r.kind = ?");
      params.push(options.kind);
    }
    if (options.tool) {
      filters.push("r.tool_name = ?");
      params.push(options.tool);
    }
    const selectBase = `
      SELECT c.rowid AS chunk_id, c.record_id, c.chunk_index, c.segment_id, c.offset,
             c.stored_size, c.raw_size, c.codec, c.start_byte, c.end_byte,
             c.start_line, c.end_line, c.indexed,
             r.session_id, r.tool_name, r.kind, r.mime, r.chars, r.lines, r.bytes,
             r.sha256, r.source_path, r.created_at
      FROM chunks c
      JOIN records r ON r.record_id = c.record_id
    `;

    const results: Array<{ hit: RecordHit; score?: number }> = [];
    const seen = new Set<number>();
    const buildHit = (row: ChunkDbRow, text: string, matchedAt: number, indexed: boolean): RecordHit => {
      const matchLine =
        row.start_line > 0 ? row.start_line + newlineCountBefore(text, matchedAt) : null;
      const byteOffset = Buffer.byteLength(text.slice(0, matchedAt), "utf8");
      return {
        sessionId: row.session_id,
        recordId: row.record_id,
        chunkId: row.chunk_id,
        chunkIndex: row.chunk_index,
        toolName: row.tool_name,
        kind: row.kind,
        mime: row.mime,
        chars: row.chars,
        lines: row.lines,
        bytes: row.bytes,
        sha256: row.sha256,
        createdAt: row.created_at,
        sourcePath: row.source_path,
        snippet: excerpt(text, terms, maxChars),
        matchLine,
        cursor: encodeCursor({ r: row.record_id, c: row.chunk_index, o: byteOffset }),
        indexed,
      };
    };

    const hasShortTerm = terms.some((term) => term.length < 3);
    if (!hasShortTerm) {
      const quote = (term: string) => `"${term.replace(/"/g, '""')}"`;
      const where = filters.length > 0 ? `AND ${filters.join(" AND ")}` : "";
      const ftsSql = `
        SELECT c.rowid AS chunk_id, c.record_id, c.chunk_index, c.segment_id, c.offset,
               c.stored_size, c.raw_size, c.codec, c.start_byte, c.end_byte,
               c.start_line, c.end_line, c.indexed,
               r.session_id, r.tool_name, r.kind, r.mime, r.chars, r.lines, r.bytes,
               r.sha256, r.source_path, r.created_at,
               bm25(chunks_fts) AS score
        FROM chunks_fts
        JOIN chunks c ON c.rowid = chunks_fts.rowid
        JOIN records r ON r.record_id = c.record_id
        WHERE chunks_fts MATCH ? AND c.indexed = 1 AND r.searchable = 1 ${where}
        ORDER BY score
        LIMIT ?
      `;
      const runFts = (match: string) =>
        this.db.prepare(ftsSql).all(match, ...params, limit) as unknown as Array<
          ChunkDbRow & { score: number }
        >;
      let rows = runFts(terms.map(quote).join(" AND "));
      if (rows.length === 0 && terms.length > 1) {
        rows = runFts(terms.map(quote).join(" OR "));
      }
      for (const row of rows) {
        const raw = this.content.readChunk(chunkLocation(row));
        const text = raw.toString("utf8");
        const at = matchIndex(text.toLowerCase(), terms);
        if (at < 0) continue;
        results.push({ hit: buildHit(row, text, at, true), score: row.score });
        seen.add(row.chunk_id);
      }
    }

    if (results.length < limit || hasShortTerm) {
      const scanFilters = [...filters];
      const scanParams = [...params];
      scanFilters.push("r.searchable = 1");
      if (!hasShortTerm) {
        scanFilters.push("c.indexed = 0");
      }
      const scanWhere = scanFilters.length > 0 ? `WHERE ${scanFilters.join(" AND ")}` : "";
      const scanRows = this.db
        .prepare(`${selectBase} ${scanWhere} ORDER BY c.rowid DESC`)
        .all(...scanParams) as unknown as ChunkDbRow[];
      for (const row of scanRows) {
        if (results.length >= limit) break;
        if (seen.has(row.chunk_id)) continue;
        const raw = this.content.readChunk(chunkLocation(row));
        const text = raw.toString("utf8");
        const at = matchIndex(text.toLowerCase(), terms);
        if (at < 0) continue;
        results.push({ hit: buildHit(row, text, at, Boolean(row.indexed)) });
        seen.add(row.chunk_id);
      }
    }

    return results.slice(0, limit).map((item) => item.hit);
  }

  readRecord(options: ReadRecordOptions): ReadRecordResult {
    if (!this.content) throw new Error("content storage is not enabled for this store");
    const maxChars = clamp(options.maxChars, 8000, 20, 100000);
    let recordId: string | undefined;
    let chunkIndex = 0;
    let offset = 0;

    if (options.cursor) {
      const cursor = decodeCursor(options.cursor);
      recordId = cursor.r;
      chunkIndex = cursor.c;
      offset = cursor.o;
    } else if (options.chunkId !== undefined) {
      const row = this.db
        .prepare(
          `SELECT c.record_id, c.chunk_index
           FROM chunks c JOIN records r ON r.record_id = c.record_id
           WHERE c.rowid = ? AND r.session_id = ?`,
        )
        .get(options.chunkId, options.sessionId) as
        | { record_id: string; chunk_index: number }
        | undefined;
      if (!row) throw new Error(`Chunk ${options.chunkId} was not found in this session`);
      recordId = row.record_id;
      chunkIndex = row.chunk_index;
    } else {
      recordId = options.recordId?.trim();
    }
    if (!recordId) throw new Error("recall action=get requires entry_id, record_id, chunk_id, or cursor");

    const recordRaw = this.db
      .prepare("SELECT * FROM records WHERE session_id = ? AND record_id = ?")
      .get(options.sessionId, recordId) as Record<string, unknown> | undefined;
    if (!recordRaw) throw new Error(`Record ${recordId} was not found in this session`);
    const record = toRecord(recordRaw);

    const rows = this.db
      .prepare(
        `SELECT c.rowid AS chunk_id, c.record_id, c.chunk_index, c.segment_id, c.offset,
                c.stored_size, c.raw_size, c.codec, c.start_byte, c.end_byte,
                c.start_line, c.end_line, c.indexed,
                r.session_id, r.tool_name, r.kind, r.mime, r.chars, r.lines, r.bytes,
                r.sha256, r.source_path, r.created_at
         FROM chunks c JOIN records r ON r.record_id = c.record_id
         WHERE c.record_id = ? AND c.session_id = ? AND c.chunk_index >= ?
         ORDER BY c.chunk_index`,
      )
      .all(recordId, options.sessionId, chunkIndex) as unknown as ChunkDbRow[];
    const firstRow = rows[0];
    if (!firstRow) {
      if (record.kind === "image") {
        return {
          record,
          mimeType: record.mime,
          base64: "",
          chunkId: -1,
          chunkIndex: 0,
          startLine: 0,
          endLine: 0,
          truncated: false,
        };
      }
      return {
        record,
        text: "",
        chunkId: -1,
        chunkIndex: 0,
        startLine: 0,
        endLine: 0,
        truncated: false,
      };
    }

    if (!record.searchable) {
      const parts: Buffer[] = [];
      for (const row of rows) {
        const raw = this.content.readChunk(chunkLocation(row));
        parts.push(row.chunk_index === chunkIndex ? raw.subarray(offset) : raw);
      }
      return {
        record,
        mimeType: record.mime,
        base64: Buffer.concat(parts).toString("base64"),
        chunkId: firstRow.chunk_id,
        chunkIndex: firstRow.chunk_index,
        startLine: 0,
        endLine: 0,
        truncated: false,
      };
    }

    let remaining = maxChars;
    const parts: string[] = [];
    let nextCursor: string | undefined;
    let truncated = false;
    let startLine = firstRow.start_line;
    let endLine = firstRow.end_line;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const raw = this.content.readChunk(chunkLocation(row));
      const startOffset = i === 0 ? offset : 0;
      if (startOffset > raw.length) continue;
      if (i === 0) {
        startLine = row.start_line;
      }
      endLine = row.end_line;
      const text = raw.subarray(startOffset).toString("utf8");
      if (remaining <= 0) {
        nextCursor = encodeCursor({ r: recordId, c: row.chunk_index, o: startOffset });
        truncated = true;
        break;
      }
      if (text.length <= remaining) {
        parts.push(text);
        remaining -= text.length;
        if (remaining <= 0 && i < rows.length - 1) {
          nextCursor = encodeCursor({ r: recordId, c: rows[i + 1].chunk_index, o: 0 });
          truncated = true;
          break;
        }
        continue;
      }
      const piece = text.slice(0, remaining);
      parts.push(piece);
      const consumed = startOffset + Buffer.byteLength(piece, "utf8");
      nextCursor = encodeCursor({ r: recordId, c: row.chunk_index, o: consumed });
      truncated = true;
      remaining = 0;
      break;
    }

    return {
      record,
      text: parts.join(""),
      chunkId: firstRow.chunk_id,
      chunkIndex: firstRow.chunk_index,
      startLine,
      endLine,
      nextCursor,
      truncated,
    };
  }

  getRecord(sessionId: string, recordId: string): RecordRow | undefined {
    const raw = this.db
      .prepare("SELECT * FROM records WHERE session_id = ? AND record_id = ?")
      .get(sessionId, recordId) as Record<string, unknown> | undefined;
    return raw ? toRecord(raw) : undefined;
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
