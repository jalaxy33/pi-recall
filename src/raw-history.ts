import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { EventRow, HistoryEntry, SearchHit } from "./store.ts";
import { entryToText } from "./text.ts";

export interface RawSessionInfo {
  sessionId: string;
  sessionFile: string;
  cwd: string | null;
  timestamp: string | null;
  size: number;
  mtimeMs: number;
}

export interface RawSearchHit extends SearchHit {
  source: "raw";
  sessionFile: string;
  cwd: string | null;
}

export interface RawSearchOptions {
  role?: string;
  limit?: number;
  maxChars?: number;
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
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

export function rawSessionsDir(): string {
  if (process.env.PI_RECALL_SESSIONS_DIR) return process.env.PI_RECALL_SESSIONS_DIR;
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "sessions");
}

function readFirstLine(filePath: string): string {
  const fd = openSync(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(8192);
    let total = 0;
    while (total < 256 * 1024) {
      const n = readSync(fd, buf, 0, buf.length, total);
      if (n <= 0) break;
      const slice = Buffer.from(buf.subarray(0, n));
      const nl = slice.indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(slice.subarray(0, nl));
        break;
      }
      chunks.push(slice);
      total += n;
    }
    return Buffer.concat(chunks).toString("utf8").trim();
  } finally {
    closeSync(fd);
  }
}

function collectJsonl(dir: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collectJsonl(path, out);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(path);
  }
}

export function discoverRawSessions(): RawSessionInfo[] {
  const files: string[] = [];
  collectJsonl(rawSessionsDir(), files);
  const sessions: RawSessionInfo[] = [];
  for (const sessionFile of files) {
    try {
      const first = readFirstLine(sessionFile);
      if (!first) continue;
      const header = JSON.parse(first) as Record<string, unknown>;
      if (header.type !== "session" || typeof header.id !== "string") continue;
      const stat = statSync(sessionFile);
      sessions.push({
        sessionId: header.id,
        sessionFile,
        cwd: typeof header.cwd === "string" ? header.cwd : null,
        timestamp: typeof header.timestamp === "string" ? header.timestamp : null,
        size: stat.size,
        mtimeMs: Math.trunc(stat.mtimeMs),
      });
    } catch {
      // Ignore unreadable or malformed raw session files.
    }
  }
  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs || a.sessionFile.localeCompare(b.sessionFile));
  return sessions;
}

function* readFileLines(filePath: string): Generator<string> {
  const fd = openSync(filePath, "r");
  const buf = Buffer.alloc(256 * 1024);
  let carry = Buffer.alloc(0);
  try {
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      const chunk =
        carry.length > 0
          ? Buffer.concat([carry, Buffer.from(buf.subarray(0, n))])
          : Buffer.from(buf.subarray(0, n));
      let start = 0;
      while (true) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl < 0) {
          carry = Buffer.from(chunk.subarray(start));
          break;
        }
        const line = chunk.subarray(start, nl).toString("utf8").replace(/\r$/, "");
        start = nl + 1;
        yield line;
      }
    }
    if (carry.length > 0) yield carry.toString("utf8").replace(/\r$/, "");
  } finally {
    closeSync(fd);
  }
}

function iterateRawEntries(
  session: RawSessionInfo,
  sessionId: string,
  onRow: (row: EventRow) => boolean | void,
): void {
  let seq = 0;
  for (const line of readFileLines(session.sessionFile)) {
    if (!line) continue;
    let entry: Record<string, any>;
    try {
      entry = JSON.parse(line) as Record<string, any>;
    } catch {
      continue;
    }
    if (entry?.type === "session") continue;
    const currentSeq = seq++;
    const extracted = entryToText(entry);
    if (!extracted) continue;
    const row: EventRow = {
      sessionId,
      entryId: typeof entry.id === "string" ? entry.id : `seq-${currentSeq}`,
      parentId: typeof entry.parentId === "string" ? entry.parentId : null,
      seq: currentSeq,
      timestamp: typeof entry.timestamp === "string" ? entry.timestamp : null,
      role: extracted.role,
      kind: extracted.kind,
      toolName: extracted.toolName,
      text: extracted.text,
    };
    if (onRow(row) === false) return;
  }
}

export function readRawSessionEntries(
  session: RawSessionInfo,
  sessionId = session.sessionId,
): EventRow[] {
  const rows: EventRow[] = [];
  iterateRawEntries(session, sessionId, (row) => {
    rows.push(row);
  });
  return rows;
}

export function readRawEntryTexts(
  sessionFile: string,
  entryIds: Iterable<string>,
  options: { includeThinking?: boolean } = {},
): Map<string, string> {
  const wanted = new Set(entryIds);
  const out = new Map<string, string>();
  if (wanted.size === 0) return out;
  for (const line of readFileLines(sessionFile)) {
    if (!line) continue;
    let entry: Record<string, any>;
    try {
      entry = JSON.parse(line) as Record<string, any>;
    } catch {
      continue;
    }
    if (entry?.type === "session") continue;
    const id = typeof entry?.id === "string" ? entry.id : "";
    if (!id || !wanted.has(id) || out.has(id)) continue;
    const extracted = entryToText(entry, options);
    if (extracted) out.set(id, extracted.text);
    if (out.size >= wanted.size) break;
  }
  return out;
}

export function searchRawSession(
  session: RawSessionInfo,
  query: string,
  options: RawSearchOptions = {},
): RawSearchHit[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const terms = trimmed.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  const limit = clamp(options.limit, 5, 1, 50);
  const maxChars = clamp(options.maxChars, 600, 200, 4000);
  const strong: RawSearchHit[] = [];
  const partial: RawSearchHit[] = [];
  const strongIds = new Set<string>();
  const makeHit = (row: EventRow): RawSearchHit => ({
    sessionId: row.sessionId,
    entryId: row.entryId,
    seq: row.seq,
    timestamp: row.timestamp,
    role: row.role,
    kind: row.kind,
    toolName: row.toolName,
    snippet: excerpt(row.text, terms, maxChars),
    source: "raw",
    sessionFile: session.sessionFile,
    cwd: session.cwd,
  });

  iterateRawEntries(session, session.sessionId, (row) => {
    if (options.role && row.role !== options.role) return;
    const lower = row.text.toLowerCase();
    if (terms.every((term) => lower.includes(term.toLowerCase()))) {
      strong.push(makeHit(row));
      strongIds.add(row.entryId);
      if (strong.length >= limit) return false;
    } else if (terms.some((term) => lower.includes(term.toLowerCase()))) {
      if (partial.length < limit) partial.push(makeHit(row));
    }
  });

  if (strong.length >= limit) return strong.slice(0, limit);
  const extra = partial
    .filter((hit) => !strongIds.has(hit.entryId))
    .slice(0, limit - strong.length);
  return [...strong, ...extra].slice(0, limit);
}

export function countRawSession(
  session: RawSessionInfo,
  query: string,
  options: { role?: string } = {},
): number {
  const trimmed = query.trim();
  if (!trimmed) return 0;
  const terms = trimmed.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return 0;
  const lowerTerms = terms.map((term) => term.toLowerCase());
  let count = 0;
  iterateRawEntries(session, session.sessionId, (row) => {
    if (options.role && row.role !== options.role) return;
    const lower = row.text.toLowerCase();
    if (lowerTerms.every((term) => lower.includes(term))) count++;
  });
  return count;
}

export function readRawSessionEntry(
  session: RawSessionInfo,
  entryId: string,
  before = 0,
  after = 0,
): HistoryEntry[] {
  const rows = readRawSessionEntries(session);
  let index = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].entryId === entryId) {
      index = i;
      break;
    }
  }
  if (index < 0) throw new Error(`Entry ${entryId} was not found in session ${session.sessionId}`);
  const b = clamp(before, 0, 0, 5);
  const a = clamp(after, 0, 0, 5);
  return rows.slice(Math.max(0, index - b), index + a + 1).map((row) => ({
    sessionId: row.sessionId,
    entryId: row.entryId,
    seq: row.seq,
    timestamp: row.timestamp,
    role: row.role,
    kind: row.kind,
    toolName: row.toolName,
    text: row.text,
  }));
}
