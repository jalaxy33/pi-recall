/**
 * Read-only retrieval benchmark over existing Pi session JSONL files.
 * No model calls: indexes entries into a temp SQLite DB, samples entries that
 * were hidden by the latest compaction, and checks whether keyword searches
 * recover the source entry.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { RecallStore, type EventRow } from "../src/store.ts";
import { entryToText } from "../src/text.ts";

interface SessionEntry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp?: string;
  [key: string]: unknown;
}

interface SessionHeader {
  type: "session";
  id: string;
  cwd?: string;
}

interface ParsedSession {
  file: string;
  header: SessionHeader;
  entries: SessionEntry[];
  name: string;
}

interface Sample {
  entryId: string;
  query: string;
  sourceChars: number;
}

const STOPWORDS = new Set([
  "assistant",
  "result",
  "toolResult",
  "toolCall",
  "session",
  "package",
  "typescript",
  "function",
  "return",
  "const",
  "string",
  "number",
  "undefined",
  "false",
  "true",
  "content",
  "message",
  "timestamp",
  "history",
  "search",
  "should",
  "would",
  "about",
  "which",
  "there",
  "these",
  "those",
  "where",
  "after",
  "before",
  "still",
  "already",
  "because",
  "without",
  "between",
  "through",
  "error",
]);

function parseSessionFile(file: string): ParsedSession {
  const lines = readFileSync(file, "utf8").split("\n");
  let header: SessionHeader = { type: "session", id: "" };
  const entries: SessionEntry[] = [];
  let name = "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: any;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed.type === "session") {
      header = parsed;
    } else if (typeof parsed.id === "string") {
      entries.push(parsed as SessionEntry);
      if (parsed.type === "session_info" && typeof parsed.name === "string") {
        name = parsed.name;
      }
    }
  }
  return { file, header, entries, name };
}

function activePath(entries: SessionEntry[]): SessionEntry[] {
  if (entries.length === 0) return [];
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const leaf = entries[entries.length - 1];
  const path: SessionEntry[] = [];
  const seen = new Set<string>();
  let current: SessionEntry | undefined = leaf;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    path.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  path.reverse();
  return path;
}

function contextSummary(entries: SessionEntry[], path: SessionEntry[]) {
  const compactions = path.filter((entry) => entry.type === "compaction");
  const latest = compactions[compactions.length - 1];
  if (!latest) {
    return {
      compactions: 0,
      omittedCount: 0,
      omitted: [] as SessionEntry[],
      keptCount: path.length,
    };
  }
  const compactionIndex = path.findIndex((entry) => entry.id === latest.id);
  const firstKeptIndex = path.findIndex((entry) => entry.id === latest.firstKeptEntryId);
  const omitted = firstKeptIndex >= 0 ? path.slice(0, firstKeptIndex) : path.slice(0, compactionIndex);
  const kept = firstKeptIndex >= 0 ? path.slice(firstKeptIndex) : path.slice(compactionIndex);
  return {
    compactions: compactions.length,
    omittedCount: omitted.length,
    omitted,
    keptCount: kept.length,
  };
}

function sessionFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".jsonl")) files.push(full);
    }
  };
  walk(root);
  return files;
}

function extractQueries(text: string): string[] {
  const tokens = new Set<string>();
  const cleanup = (value: string) => value.replace(/^[`'"([{]+|[`'"\])},.;:]+$/g, "");
  for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9_./-]{4,}/g)) {
    const token = cleanup(match[0]);
    if (token.length < 5 || token.length > 80) continue;
    if (STOPWORDS.has(token.toLowerCase())) continue;
    if (/^(https?|json|markdown)$/i.test(token)) continue;
    tokens.add(token);
  }
  for (const match of text.matchAll(/\b(?:TS|ERR|E)[A-Z0-9_-]{2,}\b/g)) {
    tokens.add(match[0]);
  }
  for (const match of text.matchAll(/\p{Script=Han}{4,12}/gu)) {
    const token = match[0].slice(0, 8);
    if (token.length >= 4) tokens.add(token);
  }
  return [...tokens];
}

function makeSample(entry: SessionEntry): Sample | null {
  const extracted = entryToText(entry);
  if (!extracted || extracted.text.length < 80) return null;
  const tokens = extractQueries(extracted.text);
  if (tokens.length === 0) return null;
  // Pick two informative terms if available; one is enough for rare identifiers.
  const sorted = tokens.sort((a, b) => b.length - a.length).slice(0, 2);
  const query = sorted.join(" ");
  return { entryId: entry.id, query, sourceChars: extracted.text.length };
}

function estimateTokens(chars: number): number {
  return Math.round(chars / 3.5);
}

function percent(part: number, total: number): string {
  return total === 0 ? "n/a" : `${((part / total) * 100).toFixed(1)}%`;
}

function evaluateSession(session: ParsedSession, samplesLimit: number) {
  const temp = mkdtempSync(join(tmpdir(), "pi-recall-eval-"));
  const store = new RecallStore(join(temp, "history.sqlite"));
  try {
    const rows: EventRow[] = [];
    const textChars = new Map<string, number>();
    session.entries.forEach((entry, seq) => {
      const extracted = entryToText(entry);
      if (!extracted) return;
      textChars.set(entry.id, extracted.text.length);
      rows.push({
        sessionId: session.header.id,
        entryId: entry.id,
        parentId: entry.parentId,
        seq,
        timestamp: entry.timestamp ?? null,
        role: extracted.role,
        kind: extracted.kind,
        toolName: extracted.toolName,
        text: extracted.text,
      });
    });
    store.insertEvents(session.header.id, session.file, rows, session.entries.length - 1);

    const path = activePath(session.entries);
    const context = contextSummary(session.entries, path);
    const sourceEntries = context.omitted.length > 0 ? context.omitted : path;
    const candidates = sourceEntries.filter((entry) => entryToText(entry)?.text && (textChars.get(entry.id) ?? 0) >= 80);
    const step = candidates.length > samplesLimit ? candidates.length / samplesLimit : 1;
    const sampled: SessionEntry[] = [];
    if (step === 1) sampled.push(...candidates);
    else {
      for (let i = 0; i < samplesLimit; i++) {
        const candidate = candidates[Math.floor(i * step)];
        if (candidate) sampled.push(candidate);
      }
    }

    let queries = 0;
    let hit1 = 0;
    let hit5 = 0;
    let outputChars = 0;
    let sourceChars = 0;
    let queryChars = 0;
    const misses: Array<{ entryId: string; query: string; top: string[] }> = [];
    for (const entry of sampled) {
      const sample = makeSample(entry);
      if (!sample) continue;
      const results = store.search({
        query: sample.query,
        sessionId: session.header.id,
        limit: 5,
        maxChars: 600,
      });
      queries++;
      sourceChars += sample.sourceChars;
      queryChars += sample.query.length;
      outputChars += results.reduce((sum, hit) => sum + hit.snippet.length, 0);
      const ids = results.map((hit) => hit.entryId);
      if (ids[0] === sample.entryId) hit1++;
      if (ids.includes(sample.entryId)) hit5++;
      else if (misses.length < 3) misses.push({ entryId: sample.entryId, query: sample.query, top: ids.slice(0, 3) });
    }

    const rawChars = rows.reduce((sum, row) => sum + row.text.length, 0);
    const keptChars = path
      .filter((entry) => (context.omitted.length > 0 ? !context.omitted.some((o) => o.id === entry.id) : true))
      .reduce((sum, entry) => sum + (textChars.get(entry.id) ?? 0), 0);
    const avgOutput = queries > 0 ? outputChars / queries : 0;
    const avgSource = queries > 0 ? sourceChars / queries : 0;

    return {
      name: session.name || "(unnamed)",
      id: session.header.id,
      file: session.file,
      sizeKB: Math.round(statSync(session.file).size / 1024),
      entries: session.entries.length,
      indexed: rows.length,
      activePath: path.length,
      compactions: context.compactions,
      omitted: context.omittedCount,
      kept: context.keptCount,
      rawTokens: estimateTokens(rawChars),
      keptTokens: estimateTokens(keptChars),
      sampleScope: context.omittedCount > 0 ? "omitted-by-latest-compaction" : "active-path",
      queries,
      hit1,
      hit5,
      avgOutputChars: Math.round(avgOutput),
      avgSourceChars: Math.round(avgSource),
      avgQueryChars: queries > 0 ? Math.round(queryChars / queries) : 0,
      reduction: avgSource > 0 ? 1 - avgOutput / avgSource : 0,
      misses,
    };
  } finally {
    store.close();
    rmSync(temp, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const limitArg = args.indexOf("--limit");
const samplesLimit = limitArg >= 0 ? Number(args[limitArg + 1] ?? 25) : 25;
const explicitFiles = args.filter((arg) => !arg.startsWith("--") && (limitArg < 0 || arg !== args[limitArg + 1]));
const root = join(homedir(), ".pi", "agent", "sessions");
const files = explicitFiles.length > 0 ? explicitFiles : sessionFiles(root);

const parsed = files
  .map(parseSessionFile)
  .sort((a, b) => b.entries.length - a.entries.length)
  .slice(0, explicitFiles.length > 0 ? explicitFiles.length : 8);

if (parsed.length === 0) {
  console.error("No session files found");
  process.exit(1);
}

const report = parsed.map((session) => evaluateSession(session, samplesLimit));
for (const row of report) {
  console.log(
    [
      `${row.name} (${row.id.slice(0, 8)})`,
      `${row.entries} entries/${row.indexed} indexed`,
      `path=${row.activePath}`,
      `compactions=${row.compactions}`,
      `omitted=${row.omitted}`,
      `kept=${row.kept}`,
      `~${row.rawTokens} tok raw`,
      `${row.sizeKB}KB`,
    ].join(" | "),
  );
  console.log(
    [
      `  samples=${row.sampleScope} n=${row.queries}`,
      `hit@1=${percent(row.hit1, row.queries)}`,
      `hit@5=${percent(row.hit5, row.queries)}`,
      `avg query=${row.avgQueryChars}ch`,
      `avg output=${row.avgOutputChars}ch (~${estimateTokens(row.avgOutputChars)} tok)`,
      `avg source=${row.avgSourceChars}ch (~${estimateTokens(row.avgSourceChars)} tok)`,
      `reduction=${(row.reduction * 100).toFixed(1)}%`,
    ].join(" | "),
  );
  if (row.misses.length > 0) {
    console.log(`  sample misses: ${row.misses.map((miss) => `${miss.entryId} q=${JSON.stringify(miss.query)} top=${miss.top.join(",")}`).join("; ")}`);
  }
}
