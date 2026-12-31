/**
 * Deterministic tests for pi-recall v2: entry extraction, SQLite event FTS,
 * chunked content store, zstd codec, contentless chunk FTS, spill/image/
 * structured capture, cursor reads, rebuild, extension wiring and config.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { captureToolResult } from "../src/capture.ts";
import { loadRecallConfig } from "../src/config.ts";
import {
  analyzeFileContent,
  assertNodeRuntime,
  chunkText,
  encodeChunk,
  decodeChunk,
  streamFileChunks,
} from "../src/content.ts";
import recall from "../src/index.ts";
import {
  discoverRawSessions,
  readRawSessionEntries,
  readRawSessionEntry,
  searchRawSession,
} from "../src/raw-history.ts";
import {
  RecallStore,
  decodeCursor,
  encodeCursor,
  truncateText,
  type EventRow,
} from "../src/store.ts";
import { entryToText } from "../src/text.ts";
import { planWindowTrim } from "../src/window.ts";

const root = mkdtempSync(join(tmpdir(), "pi-recall-test-"));
process.env.PI_RECALL_CONFIG = join(root, "config.json");
const results: Array<{ name: string; ok: boolean; detail?: string }> = [];

async function check(name: string, fn: () => Promise<string | void>) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail || undefined });
  } catch (error) {
    results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function expectIncludes(text: string, needle: string, label: string) {
  assert(
    text.includes(needle),
    `${label}: expected to include ${JSON.stringify(needle)}, got:\n${text.slice(0, 600)}`,
  );
}

const entries = [
  {
    type: "message",
    id: "e0000001",
    parentId: null,
    timestamp: "2026-01-01T00:00:01.000Z",
    message: { role: "user", content: "我们需要把构建命令改成 bun run build", timestamp: 1 },
  },
  {
    type: "message",
    id: "e0000002",
    parentId: "e0000001",
    timestamp: "2026-01-01T00:00:02.000Z",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "private reasoning should not be indexed" },
        { type: "text", text: "先检查 package.json 里的脚本。" },
        { type: "toolCall", id: "t1", name: "read", arguments: { path: "package.json" } },
      ],
      timestamp: 2,
    },
  },
  {
    type: "message",
    id: "e0000003",
    parentId: "e0000002",
    timestamp: "2026-01-01T00:00:03.000Z",
    message: {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "read",
      content: [{ type: "text", text: "error TS2322: Type string is not assignable to type number" }],
      isError: true,
      timestamp: 3,
    },
  },
  {
    type: "message",
    id: "e0000004",
    parentId: "e0000003",
    timestamp: "2026-01-01T00:00:04.000Z",
    message: {
      role: "bashExecution",
      command: "bun test",
      output: "12 pass, 0 fail",
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: 4,
    },
  },
  {
    type: "custom_message",
    id: "e0000005",
    parentId: "e0000004",
    timestamp: "2026-01-01T00:00:05.000Z",
    customType: "team-rules",
    content: "项目约定：所有测试必须通过 bun 运行",
    display: true,
  },
  {
    type: "compaction",
    id: "e0000006",
    parentId: "e0000005",
    timestamp: "2026-01-01T00:00:06.000Z",
    summary: "之前已经讨论过部署流程和回滚步骤",
    firstKeptEntryId: "e0000005",
    tokensBefore: 1234,
  },
  {
    type: "context_edit",
    id: "e0000007",
    parentId: "e0000006",
    timestamp: "2026-01-01T00:00:07.000Z",
    targetId: "e0000004",
    replacement: null,
  },
  {
    type: "label",
    id: "e0000008",
    parentId: "e0000007",
    timestamp: "2026-01-01T00:00:08.000Z",
    targetId: "e0000001",
    label: "checkpoint",
  },
  {
    type: "message",
    id: "e0000009",
    parentId: "e0000008",
    timestamp: "2026-01-01T00:00:09.000Z",
    message: { role: "system", content: "system prompt noise", timestamp: 9 },
  },
];

function rowsFromEntries(sessionId: string): EventRow[] {
  const rows: EventRow[] = [];
  entries.forEach((entry, seq) => {
    const extracted = entryToText(entry);
    if (!extracted) return;
    rows.push({
      sessionId,
      entryId: entry.id,
      parentId: entry.parentId,
      seq,
      timestamp: entry.timestamp,
      role: extracted.role,
      kind: extracted.kind,
      toolName: extracted.toolName,
      text: extracted.text,
    });
  });
  return rows;
}

function createHarness() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const sent: Array<{ message: any; options: any }> = [];
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(definition: any) {
      tools.set(definition.name, definition);
    },
    registerCommand(name: string, options: any) {
      commands.set(name, options);
    },
    sendMessage(message: any, options: any) {
      sent.push({ message, options });
    },
  };
  recall(pi as any);
  return { handlers, tools, commands, sent };
}

function createCtx(
  sessionId: string,
  getEntries: () => any[],
  getBranch?: () => any[],
  notifications: string[] = [],
) {
  return {
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries,
      getBranch: () => getBranch?.() ?? getEntries(),
      getSessionFile: () => `/tmp/${sessionId}.jsonl`,
    },
    ui: {
      notify: (message: string) => notifications.push(message),
    },
  };
}

await check("extracts readable text and skips non-content entries", async () => {
  const records = entries.map((entry) => entryToText(entry)).filter(Boolean);
  assert(records.length === 7, `expected 7 searchable entries, got ${records.length}`);
  const all = records.map((item) => item!.text).join("\n");
  assert(!all.includes("private reasoning"), "thinking must be skipped");
  const withThinking = entryToText(entries[1], { includeThinking: true });
  assert(withThinking?.text.includes("private reasoning"), "explicit thinking include failed");
  assert(!all.includes("system prompt noise"), "system prompt must be skipped");
  assert(all.includes("bun run build"), "user text missing");
  return `${entries.length} entries projected to ${records.length} searchable records`;
});

await check("chunks text by line boundary, giant line and UTF-8 boundary", async () => {
  const max = 32;
  const lineText = "alpha\nbeta\n" + "x".repeat(70) + "\n中文结束";
  const pieces = chunkText(Buffer.from(lineText, "utf8"), max);
  assert(pieces.length > 1, "text should be split into multiple chunks");
  assert(pieces.map((piece) => piece.raw).reduce((a, b) => a + b.length, 0) === Buffer.byteLength(lineText), "chunk bytes lost");
  assert(pieces.map((piece) => piece.raw.toString("utf8")).join("") === lineText, "chunk roundtrip mismatch");
  assert(pieces.every((piece) => piece.raw.length <= max), "chunk exceeds max bytes");
  assert(pieces[0].startLine === 1, "first chunk start line wrong");

  const binary = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const encoded = encodeChunk(binary);
  assert(decodeChunk(encoded.data, encoded.codec).equals(binary), "codec roundtrip failed");
  assertNodeRuntime();
  return `${pieces.length} text chunks, zstd/raw roundtrip verified`;
});

await check("streams file chunks with CRLF/CJK and matches analysis", async () => {
  const file = join(root, "stream-source.txt");
  const body = `头行\r\n${"中文多字节文本".repeat(40)}\r\n${"z".repeat(500)}\r\n尾行`;
  writeFileSync(file, body, "utf8");
  const pieces = [...streamFileChunks(file, { text: true, maxBytes: 64 })];
  assert(pieces.length > 1, "file was not chunked");
  assert(pieces.every((piece) => piece.raw.length <= 64), "streamed chunk exceeds maxBytes");
  assert(pieces.map((piece) => piece.raw.toString("utf8")).join("") === body, "streamed chunks lost bytes");
  const analysis = analyzeFileContent(file, { text: true, maxBytes: 64 });
  assert(analysis.bytes === Buffer.byteLength(body), "streamed analysis bytes wrong");
  assert(analysis.chars === body.length, "streamed analysis chars wrong");
  assert(analysis.lines === body.split("\n").length, "streamed analysis lines wrong");
  assert(analysis.chunkCount === pieces.length, "streamed analysis chunkCount wrong");
  return `${pieces.length} streamed chunks, CRLF/CJK roundtrip verified`;
});

await check("indexes entries and searches English, Chinese, roles and neighbors", async () => {
  const dir = join(root, "events-store");
  const store = new RecallStore(dir);
  store.insertEvents("sess-a", "/tmp/sess-a.jsonl", rowsFromEntries("sess-a"), entries.length - 1);
  assert(store.search({ query: "构建命令", sessionId: "sess-a" }).length === 1, "Chinese search failed");
  assert(store.search({ query: "TS2322", sessionId: "sess-a", role: "toolResult" }).length === 1, "role filter failed");
  assert(store.search({ query: "不存在词语", sessionId: "sess-a" }).length === 0, "unexpected hit");

  const rows = store.read({
    sessionId: "sess-a",
    entryId: "e0000003",
    before: 1,
    after: 1,
  });
  assert(rows.map((row) => row.entryId).join(",") === "e0000002,e0000003,e0000004", "neighbor range wrong");
  assert(rows[1].text.includes("Type string is not assignable"), "exact tool text missing");
  const cut = truncateText(rows[1].text, 20);
  assert(cut.truncated && cut.text.includes("more characters"), "truncation marker missing");
  store.close();
  return "Chinese/English/role search, neighbors, truncation verified";
});

await check("counts events and distinct records with filters", async () => {
  const dir = join(root, "count-store");
  const store = new RecallStore(dir);
  const rows: EventRow[] = [
    {
      sessionId: "count-sess",
      entryId: "ce1",
      parentId: null,
      seq: 0,
      timestamp: "2026-01-01T00:00:00.000Z",
      role: "user",
      kind: "message",
      toolName: null,
      text: '<skill name="first-principles" location="/x/SKILL.md"> Run this breakdown',
    },
    {
      sessionId: "count-sess",
      entryId: "ce2",
      parentId: "ce1",
      seq: 1,
      timestamp: "2026-01-01T00:00:01.000Z",
      role: "assistant",
      kind: "message",
      toolName: null,
      text: "assistant mentions first-principles",
    },
    {
      sessionId: "count-sess",
      entryId: "ce3",
      parentId: "ce2",
      seq: 2,
      timestamp: "2026-01-01T00:00:02.000Z",
      role: "user",
      kind: "message",
      toolName: null,
      text: "短查询 token 中文",
    },
  ];
  store.insertEvents("count-sess", "/tmp/count.jsonl", rows, 2);
  assert(
    store.countEvents({ query: '<skill name="first-principles"', sessionId: "count-sess", role: "user" }) === 1,
    "FTS event count with punctuation/role failed",
  );
  assert(
    store.countEvents({ query: "first-principles", sessionId: "count-sess" }) === 2,
    "FTS event count failed",
  );
  assert(
    store.countEvents({ query: "中文", sessionId: "count-sess" }) === 1,
    "short event count fallback failed",
  );

  const big = Buffer.from("record count token CHUNK_COUNT_MARK " + "z".repeat(90000), "utf8");
  store.insertRecord({
    recordId: "rec_count_1",
    sessionId: "count-sess",
    toolCallId: "tc-count-1",
    toolName: "bash",
    kind: "spill",
    mime: "text/plain",
    searchable: true,
    data: big,
    createdAt: "2026-01-01T00:00:03.000Z",
  });
  store.indexPending("count-sess", 100);
  assert(
    store.countRecords({ query: "CHUNK_COUNT_MARK", sessionId: "count-sess", kind: "spill", tool: "bash" }) === 1,
    "distinct multi-chunk record count failed",
  );
  assert(store.countRecords({ query: "CHUNK_COUNT_MARK", sessionId: "count-sess", tool: "read" }) === 0, "record tool filter failed");
  store.close();
  return "event/record count, role/kind/tool filter, short query and distinct chunk counting verified";
});

await check("captures spill, images and structured content; searches full text", async () => {
  const dir = join(root, "content-store");
  const sessionId = "sess-content";
  const store = new RecallStore(dir);
  const spillPath = join(root, "spill.txt");
  const body = `start\n${"line\n".repeat(1000)}MIDDLE_NEEDLE_8842\n${"tail\n".repeat(500)}end`;
  writeFileSync(spillPath, body);
  const visible = body.slice(0, 120);

  const capture = await captureToolResult({
    sessionId,
    toolName: "bash",
    toolCallId: "tc-spill",
    input: { command: "long job" },
    content: [{ type: "text", text: visible }],
    details: { fullOutputPath: spillPath },
    thresholdChars: 100,
  });
  assert(capture, "capture returned null");
  assert(capture.replaceContent && capture.source === "spill", "spill should replace context");
  assert(capture.records.length === 1 && capture.records[0].kind === "spill", "spill record missing");
  assert(capture.records[0].filePath === spillPath, "spill should stream from source file");
  assert(capture.records[0].bytes === Buffer.byteLength(body), "spill byte size wrong");
  expectIncludes(capture.descriptor, "<recall-record ", "descriptor tag");
  expectIncludes(capture.descriptor, 'source="spill"', "descriptor source");
  expectIncludes(capture.descriptor, 'tool="bash"', "descriptor tool");
  expectIncludes(capture.descriptor, 'get: recall action="get" record_id="', "descriptor get hint");
  assert(capture.descriptor.length < 400, `descriptor too large: ${capture.descriptor.length}`);

  for (const part of capture.records) {
    store.insertRecord({
      recordId: part.recordId,
      sessionId,
      toolCallId: "tc-spill",
      toolName: "bash",
      kind: part.kind,
      mime: part.mime,
      searchable: part.searchable,
      data: part.data,
      filePath: part.filePath,
      createdAt: "2026-01-01T00:00:00.000Z",
      sourcePath: part.sourcePath,
    });
  }
  rmSync(spillPath, { force: true });

  // Pending chunks are searchable before background indexing.
  const pendingHits = store.searchRecords({ query: "MIDDLE_NEEDLE_8842", sessionId });
  assert(pendingHits.length === 1 && !pendingHits[0].indexed, "pending scan fallback failed");
  expectIncludes(pendingHits[0].snippet, "MIDDLE_NEEDLE_8842", "snippet match");
  assert((pendingHits[0].matchLine ?? 0) > 1, "match line missing");

  const indexed = store.indexPending(sessionId, 100);
  assert(indexed.indexed >= 1 && indexed.remaining === 0, "pending indexing failed");
  const hits = store.searchRecords({ query: "MIDDLE_NEEDLE_8842", sessionId });
  assert(hits.length === 1 && hits[0].indexed, "FTS search failed");
  assert(hits[0].recordId === capture.records[0].recordId, "record id mismatch");

  // Cursor continuation reconstructs the entire spill after the temp file is gone.
  let cursor: string | undefined = hits[0].cursor;
  let assembled = "";
  let reads = 0;
  while (cursor && reads < 20) {
    const part = store.readRecord({ sessionId, cursor, maxChars: 1000 });
    assembled += part.text ?? "";
    cursor = part.nextCursor;
    reads++;
  }
  assert(cursor === undefined, "cursor did not finish");
  assert(assembled.includes("MIDDLE_NEEDLE_8842"), "cursor read lost marker");
  assert(reads > 1, "large record should need continuation");
  const full = store.readRecord({
    sessionId,
    recordId: capture.records[0].recordId,
    maxChars: 100000,
  });
  assert(full.text === body, "streamed spill content mismatch after source deletion");

  const encodedCursor = encodeCursor({ r: "rec_x", c: 2, o: 7 });
  assert(encodedCursor === "rec_x:2:7", "cursor should use compact encoding");
  const decodedCursor = decodeCursor(encodedCursor);
  assert(decodedCursor.r === "rec_x" && decodedCursor.c === 2 && decodedCursor.o === 7, "cursor roundtrip failed");

  // Image + structured capture on the same tool result.
  const imageBytes = Buffer.from([137, 80, 78, 71, 1, 2, 3]);
  const imageCapture = await captureToolResult({
    sessionId,
    toolName: "mcp/demo",
    toolCallId: "tc-img",
    content: [
      { type: "text", text: "img" },
      { type: "image", data: imageBytes.toString("base64"), mimeType: "image/png" },
    ],
    structuredContent: { answer: "STRUCTURED_TOKEN_5521", ok: true },
    thresholdChars: 10000,
  });
  assert(imageCapture, "image/structured capture returned null");
  assert(imageCapture.records.length === 3, `expected 3 parts, got ${imageCapture.records.length}`);
  for (const part of imageCapture.records) {
    store.insertRecord({
      recordId: part.recordId,
      sessionId,
      toolCallId: "tc-img",
      toolName: "mcp/demo",
      kind: part.kind,
      mime: part.mime,
      searchable: part.searchable,
      data: part.data,
      createdAt: "2026-01-01T00:00:01.000Z",
    });
  }
  store.indexPending(sessionId, 100);
  const structuredHit = store.searchRecords({ query: "STRUCTURED_TOKEN_5521", sessionId, kind: "structured" });
  assert(structuredHit.length === 1, "structured content not searchable");
  const imagePart = imageCapture.records.find((part) => part.kind === "image")!;
  const imageRead = store.readRecord({ sessionId, recordId: imagePart.recordId });
  assert(imageRead.mimeType === "image/png" && imageRead.base64 === imageBytes.toString("base64"), "image not preserved");

  // Short query fallback (trigram needs >=3 chars).
  const shortPart = Buffer.from("中文检索测试短查询", "utf8");
  store.insertRecord({
    recordId: "rec_short_1",
    sessionId,
    toolCallId: "tc-short",
    toolName: "bash",
    kind: "tool_result",
    mime: "text/plain",
    searchable: true,
    data: shortPart,
    createdAt: "2026-01-01T00:00:02.000Z",
  });
  const shortHits = store.searchRecords({ query: "中文", sessionId });
  assert(shortHits.length === 1 && shortHits[0].recordId === "rec_short_1", "short query scan failed");

  store.close();
  return "spill lossless, cursor read, image/structured capture, short fallback verified";
});

await check("skips small plain results and duplicate structured content", async () => {
  const small = await captureToolResult({
    sessionId: "s",
    toolName: "bash",
    toolCallId: "tc-small",
    content: [{ type: "text", text: "hello" }],
    structuredContent: { output: "hello" },
    thresholdChars: 4000,
  });
  assert(small === null, "small plain result should not create records");

  const text = "same output\n".repeat(400);
  const duplicate = await captureToolResult({
    sessionId: "s",
    toolName: "bash",
    toolCallId: "tc-dup-structured",
    content: [{ type: "text", text }],
    structuredContent: { output: text, exitCode: 0 },
    thresholdChars: 4000,
  });
  assert(duplicate, "large result should be captured");
  assert(duplicate.records.length === 1 && duplicate.records[0].kind === "tool_result", "duplicate structured record was captured");

  const distinct = await captureToolResult({
    sessionId: "s",
    toolName: "mcp/demo",
    toolCallId: "tc-distinct-structured",
    content: [{ type: "text", text }],
    structuredContent: { answer: "DISTINCT_STRUCT_TOKEN_991" },
    thresholdChars: 4000,
  });
  assert(distinct && distinct.records.length === 2, "distinct structured record was dropped");
  return "small plain skipped; duplicate structured omitted; distinct structured kept";
});

await check("dedupes identical chunks and preserves records through rebuild", async () => {
  const dir = join(root, "dedupe-store");
  const sessionId = "sess-dedupe";
  let store = new RecallStore(dir);
  const noisy = Array.from({ length: 24000 }, (_, i) =>
    String.fromCharCode(32 + ((i * 37 + (i >> 3) * 17) % 90)),
  ).join("");
  const data = Buffer.from(`dedupe payload ${noisy} DEDUPE_TOKEN_441`, "utf8");
  const inputBase = {
    sessionId,
    toolName: "bash",
    kind: "tool_result",
    mime: "text/plain",
    searchable: true,
    data,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  store.insertRecord({ ...inputBase, recordId: "rec_dedupe_1", toolCallId: "tc-d1" });
  const segmentPath = join(dir, "content", "segments", "000001.pack");
  const sizeAfterFirst = statSync(segmentPath).size;
  store.insertRecord({ ...inputBase, recordId: "rec_dedupe_2", toolCallId: "tc-d2" });
  const sizeAfterSecond = statSync(segmentPath).size;
  assert(sizeAfterSecond - sizeAfterFirst < 1500, `duplicate chunk was stored again: ${sizeAfterSecond - sizeAfterFirst} bytes`);
  const hit = store.searchRecords({ query: "DEDUPE_TOKEN_441", sessionId });
  assert(hit.some((item) => item.recordId === "rec_dedupe_1"), "first duplicate not searchable");
  store.indexPending(sessionId, 100);
  const full1 = store.readRecord({ sessionId, recordId: "rec_dedupe_1", maxChars: 100000 });
  const full2 = store.readRecord({ sessionId, recordId: "rec_dedupe_2", maxChars: 100000 });
  assert(full1.text === data.toString("utf8") && full2.text === data.toString("utf8"), "deduped read mismatch");

  if (process.platform !== "win32") {
    const mode = (path: string) => statSync(path).mode & 0o777;
    assert(mode(dir) === 0o700, `session dir mode=${mode(dir).toString(8)}`);
    assert(mode(join(dir, "index.sqlite")) === 0o600, `db mode=${mode(join(dir, "index.sqlite")).toString(8)}`);
    assert(mode(segmentPath) === 0o600, `segment mode=${mode(segmentPath).toString(8)}`);
  }

  store.close();
  for (const name of ["index.sqlite", "index.sqlite-wal", "index.sqlite-shm"]) {
    rmSync(join(dir, name), { force: true });
  }
  store = new RecallStore(dir);
  store.rebuildFromSegments(sessionId);
  store.indexPending(sessionId, 100);
  const rebuilt = store.searchRecords({ query: "DEDUPE_TOKEN_441", sessionId });
  assert(new Set(rebuilt.map((item) => item.recordId)).size === 2, "rebuilt duplicate records missing");
  store.close();
  return "duplicate chunk stored as ref; modes 0700/0600; rebuild keeps both";
});

await check("rebuilds records and indexes from segments after DB deletion", async () => {
  const dir = join(root, "rebuild-store");
  const sessionId = "sess-rebuild";
  let store = new RecallStore(dir);
  const data = Buffer.from(`rebuild body ${"z".repeat(2000)} REBUILD_TOKEN_7712 end`, "utf8");
  store.insertRecord({
    recordId: "rec_rebuild_1",
    sessionId,
    toolCallId: "tc-rebuild",
    toolName: "bash",
    kind: "tool_result",
    mime: "text/plain",
    searchable: true,
    data,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  store.close();
  for (const name of ["index.sqlite", "index.sqlite-wal", "index.sqlite-shm"]) {
    rmSync(join(dir, name), { force: true });
  }
  store = new RecallStore(dir);
  const added = store.rebuildFromSegments(sessionId);
  assert(added >= 1, "no chunks rebuilt from segments");
  const pending = store.searchRecords({ query: "REBUILD_TOKEN_7712", sessionId });
  assert(pending.length === 1, "rebuilt record not searchable (pending scan)");
  store.indexPending(sessionId, 100);
  const hit = store.searchRecords({ query: "REBUILD_TOKEN_7712", sessionId });
  assert(hit.length === 1 && hit[0].indexed, "rebuilt FTS not searchable");
  const read = store.readRecord({ sessionId, recordId: "rec_rebuild_1", maxChars: 100000 });
  assert(read.text === data.toString("utf8"), "rebuilt record content mismatch");
  store.close();
  return "DB deleted; records/chunks/segments rebuilt and searched";
});

await check("extension indexes session, serves recall actions and captures spill hook", async () => {
  const extDir = join(root, "extension-index");
  process.env.PI_RECALL_DIR = extDir;
  const { handlers, tools } = createHarness();
  assert(tools.has("recall"), "recall tool not registered");
  assert(!("session_id" in tools.get("recall").parameters.properties), "recall must not accept session_id");

  let currentEntries = entries.slice(0, 5);
  const notifications: string[] = [];
  const ctx: any = createCtx("sess-ext", () => currentEntries, undefined, notifications);
  const emit = async (event: string, payload: any = {}) => {
    for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
  };
  await emit("session_start");

  const search = tools.get("recall");
  const searchResult = await search.execute(
    "call-1",
    { action: "search", query: "构建命令" },
    undefined,
    undefined,
    ctx,
  );
  const searchText = searchResult.content.map((block: any) => block.text).join("\n");
  expectIncludes(searchText, "entry=e0000001", "extension search result");
  assert(searchResult.details.results.length === 1, "search details count wrong");

  const nextEntry = {
    type: "message",
    id: "e0000010",
    parentId: "e0000009",
    timestamp: "2026-01-01T00:00:10.000Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "later deployment detail: use blue-green rollout" }],
      timestamp: 10,
    },
  };
  currentEntries = [...entries.slice(0, 5), nextEntry];
  await emit("turn_end");
  const laterResult = await search.execute(
    "call-2",
    { action: "search", query: "blue-green" },
    undefined,
    undefined,
    ctx,
  );
  expectIncludes(laterResult.content.map((block: any) => block.text).join("\n"), "entry=e0000010", "incremental search");

  const readResult = await search.execute(
    "call-3",
    { action: "get", entry_id: "e0000001", max_chars: 10 },
    undefined,
    undefined,
    ctx,
  );
  const readText = readResult.content.map((block: any) => block.text).join("\n");
  expectIncludes(readText, "more characters", "entry truncation");
  assert(readResult.details.truncated === true, "read should report truncation");
  assert(!readText.includes("chunk_id=") && !readText.includes("chunk=1/1"), "single-chunk get header should omit chunk fields");
  const defaultThinkingRead = await search.execute(
    "call-3-thinking-default",
    { action: "get", entry_id: "e0000002" },
    undefined,
    undefined,
    ctx,
  );
  assert(
    !defaultThinkingRead.content.map((block: any) => block.text).join("\n").includes("private reasoning"),
    "thinking should be omitted by default",
  );
  const explicitThinkingRead = await search.execute(
    "call-3-thinking-included",
    { action: "get", entry_id: "e0000002", include_thinking: true },
    undefined,
    undefined,
    ctx,
  );
  expectIncludes(
    explicitThinkingRead.content.map((block: any) => block.text).join("\n"),
    "private reasoning",
    "explicit thinking read",
  );

  // tool_result hook with spill file: full content preserved and searchable.
  const spillPath = join(root, "hook-spill.txt");
  const spillBody = `${"a".repeat(12000)}\nHOOK_SPILL_MARKER_3319\n${"b".repeat(4000)}`;
  writeFileSync(spillPath, spillBody);
  const patch = await emit("tool_result", {
    toolName: "bash",
    toolCallId: "tc-hook-spill",
    input: { command: "big" },
    content: [{ type: "text", text: spillBody.slice(0, 200) }],
    details: { fullOutputPath: spillPath },
    isError: false,
  });
  void patch;
  rmSync(spillPath, { force: true });
  const recallPatch = await emit("tool_result", {
    toolName: "recall",
    toolCallId: "tc-recall-self",
    input: { action: "get", record_id: "rec_x" },
    content: [{ type: "text", text: "RECALL_SELF_OUTPUT ".repeat(500) }],
    isError: false,
  });
  assert(recallPatch === undefined, "recall tool results must not be offloaded");
  const spillSearch = await search.execute(
    "call-4",
    { action: "search", query: "HOOK_SPILL_MARKER_3319" },
    undefined,
    undefined,
    ctx,
  );
  const spillText = spillSearch.content.map((block: any) => block.text).join("\n");
  expectIncludes(spillText, "kind=spill", "hook spill capture search");
  expectIncludes(spillText, "record=rec_", "hook spill record id");
  const recordId = spillSearch.details.records[0].recordId;
  const spillGet = await search.execute(
    "call-5",
    { action: "get", record_id: recordId, max_chars: 50 },
    undefined,
    undefined,
    ctx,
  );
  assert(spillGet.details.truncated === true && spillGet.details.nextCursor, "record get truncation/cursor missing");

  let indexedByTimer = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const checkResult = await search.execute(
      "call-index-check",
      { action: "search", query: "HOOK_SPILL_MARKER_3319", kind: "spill" },
      undefined,
      undefined,
      ctx,
    );
    if (checkResult.details.records?.some((hit: any) => hit.indexed)) {
      indexedByTimer = true;
      break;
    }
  }
  assert(indexedByTimer, "background indexing timer did not finish pending chunks");

  await emit("session_shutdown");
  await new Promise((resolve) => setTimeout(resolve, 20));
  return "entry search/get, incremental sync, spill hook capture and cursor get verified";
});

await check("isolates sessions in separate storage directories", async () => {
  const extDir = join(root, "isolation");
  process.env.PI_RECALL_DIR = extDir;
  const { handlers, tools } = createHarness();
  const tool = tools.get("recall");
  const entriesA = [
    {
      type: "message",
      id: "a1",
      parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: "ONLY_SESSION_A_FACT", timestamp: 1 },
    },
  ];
  const entriesB = [
    {
      type: "message",
      id: "b1",
      parentId: null,
      timestamp: "2026-01-01T00:00:02.000Z",
      message: { role: "user", content: "ONLY_SESSION_B_FACT", timestamp: 2 },
    },
  ];
  const ctxA: any = createCtx("sess-iso-a", () => entriesA);
  const ctxB: any = createCtx("sess-iso-b", () => entriesB);
  for (const handler of handlers.get("session_start") ?? []) await handler({}, ctxA);
  for (const handler of handlers.get("session_start") ?? []) await handler({}, ctxB);
  const cross = await tool.execute("c1", { action: "search", query: "ONLY_SESSION_A_FACT" }, undefined, undefined, ctxB);
  assert(cross.details.results.length === 0, "session B saw session A data");
  const own = await tool.execute("c2", { action: "search", query: "ONLY_SESSION_B_FACT" }, undefined, undefined, ctxB);
  assert(own.details.results.length === 1, "session B did not see own data");
  for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctxB);
  return "separate storage dirs; B cannot see A";
});

await check("appends a compaction evidence index with entry pointers", async () => {
  process.env.PI_RECALL_DIR = join(root, "compact-index");
  const { handlers, tools, sent } = createHarness();
  const compactEntries: any[] = [
    {
      type: "message",
      id: "c1",
      parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: "早期部署决策：使用 blue-green 发布策略", timestamp: 1 },
    },
    {
      type: "message",
      id: "c2",
      parentId: "c1",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "收到" }], timestamp: 2 },
    },
    {
      type: "message",
      id: "c3",
      parentId: "c2",
      timestamp: "2026-01-01T00:00:03.000Z",
      message: { role: "user", content: "继续实现", timestamp: 3 },
    },
    {
      type: "compaction",
      id: "c4",
      parentId: "c3",
      timestamp: "2026-01-01T00:00:04.000Z",
      summary: "部署决策摘要",
      firstKeptEntryId: "c3",
      tokensBefore: 500,
    },
  ];
  let currentEntries: any[] = compactEntries;
  const ctx: any = createCtx("sess-compact", () => currentEntries);
  const emit = async (event: string, payload: any) => {
    for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
  };
  await emit("session_compact", { compactionEntry: compactEntries[3], reason: "manual", willRetry: false });
  assert(sent.length === 1, `expected one compaction index message, got ${sent.length}`);
  const message = sent[0].message;
  assert(message.customType === "pi-recall-compaction-index", "wrong customType");
  expectIncludes(message.content, "<recall-compaction-index>", "compaction index tag");
  expectIncludes(message.content, "entry=c1", "hidden user message pointer");
  expectIncludes(message.content, "blue-green", "hidden user message snippet");
  assert(message.details.omittedCount === 2, `omittedCount=${message.details.omittedCount}`);
  assert(sent[0].options === undefined, "compaction index must not trigger a new turn");

  currentEntries = [
    ...compactEntries,
    {
      type: "custom_message",
      id: "c5",
      parentId: "c4",
      timestamp: "2026-01-01T00:00:05.000Z",
      customType: "pi-recall-compaction-index",
      content: message.content,
      display: false,
      details: message.details,
    },
  ];
  await emit("session_compact", { compactionEntry: compactEntries[3], reason: "manual", willRetry: false });
  assert(sent.length === 1, "duplicate compaction index appended");
  const search = tools.get("recall");
  const found = await search.execute("c-search", { action: "search", query: "blue-green" }, undefined, undefined, ctx);
  expectIncludes(found.content.map((block: any) => block.text).join("\n"), "entry=c1", "retrieval after compaction");
  for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  return "one index message with c1 pointer; duplicate suppressed";
});

await check("checkpoint trims old turns and offloads large tool results", async () => {
  const extDir = join(root, "offload-old-index");
  process.env.PI_RECALL_DIR = extDir;
  process.env.PI_RECALL_OFFLOAD_CHARS = "0";
  const { handlers, tools, commands, sent } = createHarness();
  const command = commands.get("recall-offload");
  assert(command, "recall-offload command not registered");
  const completions = command.getArgumentCompletions;
  assert(typeof completions === "function", "completions missing");
  const startValues = completions("").map((item: any) => item.value);
  assert(startValues.includes("help") && startValues.includes("menu") && startValues.includes("apply"), "start completions missing");
  assert(!startValues.includes("4000") && !startValues.includes("8000"), "threshold examples should not be suggested");
  assert(completions("-k ") === null, "keep-turns values should not be listed");

  const makeEntry = (id: string, message: any) => ({
    sourceEntry: {
      type: "message",
      id,
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message,
    },
    messages: [message],
  });
  const big1 = `old one ${"A".repeat(1500)} ART_OLD_ONE`;
  const big2 = `old two ${"B".repeat(1500)} ART_OLD_TWO`;
  const big3 = `recent ${"C".repeat(1500)} ART_OLD_RECENT`;
  const projectionEntries = [
    makeEntry("u0", { role: "user", content: "task", timestamp: 0 }),
    makeEntry("a1", {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "old private thought" },
        { type: "text", text: "old visible text" },
        { type: "toolCall", id: "tc1", name: "bash", arguments: { command: "one" } },
      ],
      timestamp: 1,
    }),
    makeEntry("e-old-1", {
      role: "toolResult",
      toolCallId: "tc1",
      toolName: "bash",
      content: [{ type: "text", text: big1 }],
      isError: false,
      timestamp: 2,
    }),
    makeEntry("a2", {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "old private thought 2" },
        { type: "toolCall", id: "tc2", name: "bash", arguments: { command: "two" } },
      ],
      timestamp: 3,
    }),
    makeEntry("e-old-2", {
      role: "toolResult",
      toolCallId: "tc2",
      toolName: "bash",
      content: [{ type: "text", text: big2 }],
      isError: false,
      timestamp: 4,
    }),
    makeEntry("a3", {
      role: "assistant",
      content: [
        { type: "text", text: "recent visible text" },
        { type: "toolCall", id: "tc3", name: "bash", arguments: { command: "three" } },
      ],
      timestamp: 5,
    }),
    makeEntry("e-recent", {
      role: "toolResult",
      toolCallId: "tc3",
      toolName: "bash",
      content: [{ type: "text", text: big3 }],
      isError: false,
      timestamp: 6,
    }),
  ];
  const ctxEntries = projectionEntries.map((item) => item.sourceEntry);
  ctxEntries.push({
    id: "n-old",
    type: "custom_message",
    customType: "pi-recall-window-trim",
    content: "[Earlier thinking and tool activity were omitted from context (1 turn(s), 1 tool result(s)); use recall for tool history.]",
    display: false,
  } as any);
  ctxEntries.push({
    id: "n-old2",
    type: "custom_message",
    customType: "pi-recall-window-trim",
    content: "[Earlier thinking and tool activity were omitted from context (1 turn(s), 1 tool result(s)); use recall for tool history.]",
    display: false,
  } as any);
  const edits: Array<{ targetId: string; replacement: any }> = [];
  const notifications: string[] = [];
  const ctx: any = {
    sessionManager: {
      getSessionId: () => "sess-offload-old",
      getEntries: () => ctxEntries,
      getBranch: () => ctxEntries,
      getSessionFile: () => "/tmp/sess-offload-old.jsonl",
      buildSessionProjection: () => ({ entries: projectionEntries }),
      appendContextEdit: (targetId: string, replacement: any) => {
        edits.push({ targetId, replacement });
        return `edit-${edits.length}`;
      },
    },
    ui: { notify: (message: string) => notifications.push(message) },
  };
  for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);

  await command.handler("help", ctx);
  expectIncludes(notifications.at(-1) ?? "", "Usage:", "command help");
  await command.handler("1000 1", ctx);
  assert(edits.length === 0, "dry-run must not append context edits");
  expectIncludes(notifications.at(-1) ?? "", "would offload 3", "dry-run offload summary");
  expectIncludes(notifications.at(-1) ?? "", "would trim 2 old assistant turn(s)", "dry-run trim summary");
  await command.handler("1000 1 apply", ctx);
  const byTarget = new Map((edits as any[]).map((edit) => [edit.targetId, edit.replacement]));
  assert(byTarget.has("a1") && byTarget.has("a2"), "old assistants were not edited");
  assert(byTarget.get("e-old-1") === null && byTarget.get("e-old-2") === null, "old tool results were not hidden");
  assert(byTarget.has("e-recent"), "recent large tool result should get descriptor");
  assert(!byTarget.has("a3"), "recent assistant turn should stay complete");
  const a1Content = byTarget.get("a1").content;
  assert(a1Content.length === 2 && a1Content[0].type === "text" && a1Content[0].text === "old visible text", "assistant text expected");
  assert(a1Content[1]?.type === "text" && a1Content[1].text === "[trimmed: bash one]", `unexpected assistant clue: ${JSON.stringify(a1Content[1])}`);
  assert(!a1Content.some((b: any) => b.type === "text" && b.text.includes("Previous tool calls/outputs omitted")), "legacy per-message trim marker should not be generated");
  assert(!a1Content.some((b: any) => b.type === "thinking" || b.type === "toolCall"), "old thinking/toolCall remains");
  const a2Content = byTarget.get("a2")?.content;
  assert(Array.isArray(a2Content) && a2Content.length === 1 && a2Content[0].type === "text" && a2Content[0].text === "[trimmed: bash two]", "tool-only assistant clue expected");
  assert(sent.length === 0, "trim should update the existing notice instead of emitting another");
  assert(byTarget.get("n-old") === null, "older duplicate trim notice should be hidden");
  expectIncludes(byTarget.get("n-old2").content, "(4 turn(s), 4 tool result(s))", "merged trim notice counts");
  expectIncludes(byTarget.get("e-recent").content[0].text, "<recall-record ", "recent descriptor missing");

  const search = tools.get("recall");
  const found = await search.execute("cmd-search", { action: "search", query: "ART_OLD_ONE" }, undefined, undefined, ctx);
  const foundText = found.content.map((block: any) => block.text).join("\n");
  expectIncludes(foundText, "record=rec_", "old content search hit");
  assert(found.details.records.length >= 1, "old content not indexed");
  for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  delete process.env.PI_RECALL_OFFLOAD_CHARS;
  return "checkpoint offloaded 3 large results, trimmed 2 old turns, hid 2 tool results";
});

await check("fork copies content segments from the previous session", async () => {
  const extDir = join(root, "fork-copy");
  process.env.PI_RECALL_DIR = extDir;
  const oldId = "sess-fork-old";
  const oldStore = new RecallStore(join(extDir, oldId));
  const data = Buffer.from("forked content FORK_TOKEN_2291", "utf8");
  oldStore.insertRecord({
    recordId: "rec_fork_1",
    sessionId: oldId,
    toolCallId: "tc-fork",
    toolName: "bash",
    kind: "tool_result",
    mime: "text/plain",
    searchable: true,
    data,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  oldStore.close();

  const { handlers, tools } = createHarness();
  const newId = "sess-fork-new";
  const entries: any[] = [];
  const ctx: any = createCtx(newId, () => entries);
  for (const handler of handlers.get("session_start") ?? []) {
    await handler({ reason: "fork", previousSessionFile: `/tmp/sessions/${oldId}.jsonl` }, ctx);
  }
  const search = tools.get("recall");
  const found = await search.execute(
    "fork-search",
    { action: "search", query: "FORK_TOKEN_2291" },
    undefined,
    undefined,
    ctx,
  );
  const text = found.content.map((block: any) => block.text).join("\n");
  expectIncludes(text, "record=rec_fork_1", "fork content search");
  const read = await search.execute(
    "fork-get",
    { action: "get", record_id: "rec_fork_1" },
    undefined,
    undefined,
    ctx,
  );
  expectIncludes(read.content.map((block: any) => block.text).join("\n"), "FORK_TOKEN_2291", "fork content read");
  for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  return "fork copied segments and rebuilt searchable/readable record";
});

function writeRawSession(
  filePath: string,
  sessionId: string,
  cwd: string,
  entries: Array<{ role: string; text: string; thinking?: string }>,
): void {
  mkdirSync(join(filePath, ".."), { recursive: true });
  const lines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd,
    }),
  ];
  entries.forEach((item, index) => {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `${sessionId}-e${index}`,
        parentId: index === 0 ? null : `${sessionId}-e${index - 1}`,
        timestamp: `2026-01-01T00:00:0${index}.000Z`,
        message: {
          role: item.role,
          content:
            item.role === "assistant"
              ? [
                  ...(item.thinking ? [{ type: "thinking", thinking: item.thinking }] : []),
                  { type: "text", text: item.text },
                ]
              : item.text,
          timestamp: index,
        },
      }),
    );
  });
  writeFileSync(filePath, lines.join("\n") + "\n");
}

await check("discovers raw sessions, searches entries and reads neighbors", async () => {
  const dir = join(root, "raw-sessions-unit");
  writeRawSession(join(dir, "project", "a.jsonl"), "raw-a", "/tmp/proj-a", [
    { role: "user", text: "我们的项目偏好：简洁回答 RAW_A_PREF" },
    { role: "assistant", text: "收到，保持简洁 RAW_A_REPLY" },
    { role: "user", text: "另一个话题 RAW_A_TAIL" },
  ]);
  writeRawSession(join(dir, "b.jsonl"), "raw-b", "/tmp/proj-b", [
    { role: "user", text: "另外一个偏好 RAW_B_PREF" },
  ]);
  process.env.PI_RECALL_SESSIONS_DIR = dir;
  const sessions = discoverRawSessions();
  assert(sessions.length === 2, `expected 2 raw sessions, got ${sessions.length}`);
  const a = sessions.find((item) => item.sessionId === "raw-a")!;
  assert(a.cwd === "/tmp/proj-a", "raw session cwd wrong");
  const rows = readRawSessionEntries(a);
  assert(rows.length === 3 && rows[0].seq === 0 && rows[1].seq === 1, "raw entry seq wrong");
  const hits = searchRawSession(a, "RAW_A_PREF", { limit: 5 });
  assert(hits.length === 1, `raw search expected 1 hit, got ${hits.length}`);
  assert(hits[0].entryId === "raw-a-e0" && hits[0].source === "raw", "raw hit wrong");
  const neighbors = readRawSessionEntry(a, "raw-a-e1", 1, 1);
  assert(neighbors.map((row) => row.entryId).join(",") === "raw-a-e0,raw-a-e1,raw-a-e2", "raw neighbors wrong");
  delete process.env.PI_RECALL_SESSIONS_DIR;
  return "discovery, cwd, seq, AND search, neighbor read verified";
});

await check("scope=all raw mode searches other sessions without writes", async () => {
  const recallDir = join(root, "scope-raw-recall");
  const sessionsDir = join(root, "scope-raw-sessions");
  process.env.PI_RECALL_DIR = recallDir;
  process.env.PI_RECALL_SESSIONS_DIR = sessionsDir;
  process.env.PI_RECALL_CROSS_SESSION_SCAN = "raw";
  writeRawSession(join(sessionsDir, "s.jsonl"), "raw-other", "/tmp/raw-other", [
    { role: "user", text: "跨会话标记 RAW_ONLY_TOKEN_3141" },
    { role: "assistant", text: "普通回复 RAW_NORMAL_REPLY", thinking: "RAW_THINKING_SECRET_9912" },
  ]);
  const { handlers, tools } = createHarness();
  const ctx: any = createCtx("sess-current-raw", () => []);
  for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
  const search = tools.get("recall");
  const result = await search.execute(
    "raw-search",
    { action: "search", query: "RAW_ONLY_TOKEN_3141", scope: "all" },
    undefined,
    undefined,
    ctx,
  );
  const text = result.content.map((block: any) => block.text).join("\n");
  expectIncludes(text, "session=raw-other", "raw cross-session hit");
  expectIncludes(text, "source=raw", "raw source label");
  assert(result.details.scope === "all" && result.details.rawSessions === 1, "raw scope details wrong");
  assert(!existsSync(join(recallDir, "raw-other")), "raw mode must not create recall cache");
  const counted = await search.execute(
    "raw-count",
    { action: "count", query: "RAW_ONLY_TOKEN_3141", scope: "all" },
    undefined,
    undefined,
    ctx,
  );
  assert(counted.details.totalEntries === 1 && counted.details.total === 1, "raw count total wrong");
  assert(counted.details.sessions[0].session === "raw-other" && counted.details.sessions[0].source === "raw", "raw count session wrong");
  const got = await search.execute(
    "raw-get",
    { action: "get", entry_id: "raw-other-e0", session: "raw-other" },
    undefined,
    undefined,
    ctx,
  );
  expectIncludes(got.content.map((block: any) => block.text).join("\n"), "RAW_ONLY_TOKEN_3141", "raw cross get");
  const gotAssistant = await search.execute(
    "raw-get-assistant",
    { action: "get", entry_id: "raw-other-e1", session: "raw-other" },
    undefined,
    undefined,
    ctx,
  );
  const assistantText = gotAssistant.content.map((block: any) => block.text).join("\n");
  expectIncludes(assistantText, "RAW_NORMAL_REPLY", "raw assistant get");
  assert(!assistantText.includes("RAW_THINKING_SECRET_9912"), "thinking should be hidden by default");
  const gotThinking = await search.execute(
    "raw-get-thinking",
    { action: "get", entry_id: "raw-other-e1", session: "raw-other", include_thinking: true },
    undefined,
    undefined,
    ctx,
  );
  const thinkingText = gotThinking.content.map((block: any) => block.text).join("\n");
  expectIncludes(thinkingText, "RAW_NORMAL_REPLY", "raw assistant get with thinking");
  expectIncludes(thinkingText, "RAW_THINKING_SECRET_9912", "explicit thinking include");
  for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  delete process.env.PI_RECALL_CROSS_SESSION_SCAN;
  delete process.env.PI_RECALL_SESSIONS_DIR;
  return "raw scope searched all JSONL and cross-session get without cache writes";
});

await check("scope=all lazy mode uses fresh index and backgrounds missing sessions", async () => {
  const recallDir = join(root, "scope-lazy-recall");
  const sessionsDir = join(root, "scope-lazy-sessions");
  process.env.PI_RECALL_DIR = recallDir;
  process.env.PI_RECALL_SESSIONS_DIR = sessionsDir;
  process.env.PI_RECALL_CROSS_SESSION_SCAN = "lazy";
  writeRawSession(join(sessionsDir, "new.jsonl"), "lazy-new", "/tmp/lazy-new", [
    { role: "user", text: "新会话偏好 LAZY_NEW_MARK_882" },
  ]);
  writeRawSession(join(sessionsDir, "indexed.jsonl"), "lazy-indexed", "/tmp/lazy-indexed", [
    { role: "user", text: "已索引会话 LAZY_INDEXED_MARK_441" },
  ]);
  const sessions = discoverRawSessions();
  const indexedInfo = sessions.find((item) => item.sessionId === "lazy-indexed")!;
  const indexedStore = new RecallStore(join(recallDir, "lazy-indexed"));
  indexedStore.replaceEvents(
    "lazy-indexed",
    indexedInfo.sessionFile,
    readRawSessionEntries(indexedInfo),
    { cwd: indexedInfo.cwd, rawSize: indexedInfo.size, rawMtimeMs: indexedInfo.mtimeMs },
  );
  indexedStore.insertRecord({
    recordId: "rec_lazy_record",
    sessionId: "lazy-indexed",
    toolCallId: "tc-lazy-record",
    toolName: "bash",
    kind: "spill",
    mime: "text/plain",
    searchable: true,
    data: Buffer.from("LAZY_INDEXED_RECORD_771", "utf8"),
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  indexedStore.close();
  const dbPath = join(recallDir, "lazy-indexed", "index.sqlite");
  const mtimeBefore = statSync(dbPath).mtimeMs;

  const { handlers, tools } = createHarness();
  const ctx: any = createCtx("sess-current-lazy", () => []);
  for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
  const search = tools.get("recall");

  const recordHit = await search.execute(
    "lazy-record-search",
    { action: "search", query: "LAZY_INDEXED_RECORD_771", scope: "all", kind: "spill" },
    undefined,
    undefined,
    ctx,
  );
  expectIncludes(recordHit.content.map((block: any) => block.text).join("\n"), "session=lazy-indexed", "indexed record hit");
  const recordCount = await search.execute(
    "lazy-record-count",
    { action: "count", query: "LAZY_INDEXED_RECORD_771", scope: "all", kind: "spill" },
    undefined,
    undefined,
    ctx,
  );
  assert(recordCount.details.totalRecords === 1 && recordCount.details.totalEntries === 0, "cross-session record count wrong");
  const recordId = recordHit.details.records[0].recordId;
  const recordGet = await search.execute(
    "lazy-record-get",
    { action: "get", record_id: recordId, session: "lazy-indexed" },
    undefined,
    undefined,
    ctx,
  );
  expectIncludes(recordGet.content.map((block: any) => block.text).join("\n"), "LAZY_INDEXED_RECORD_771", "read-only cross record get");
  assert(statSync(dbPath).mtimeMs === mtimeBefore, "read-only cross-session get modified target DB");

  const first = await search.execute(
    "lazy-first",
    { action: "search", query: "LAZY_NEW_MARK_882", scope: "all" },
    undefined,
    undefined,
    ctx,
  );
  expectIncludes(first.content.map((block: any) => block.text).join("\n"), "session=lazy-new", "lazy raw fallback hit");
  assert(first.details.lazyQueued >= 1, "missing session was not queued");

  let becameIndexed = false;
  for (let attempt = 0; attempt < 80; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 15));
    const next = await search.execute(
      "lazy-next",
      { action: "search", query: "LAZY_NEW_MARK_882", scope: "all" },
      undefined,
      undefined,
      ctx,
    );
    if (next.details.indexedSessions >= 1 && next.details.rawSessions === 0) {
      becameIndexed = next.content.map((block: any) => block.text).join("\n").includes("source=indexed");
      break;
    }
  }
  assert(becameIndexed, "lazy background index did not make session queryable via index");
  const countAfter = await search.execute(
    "lazy-count-after",
    { action: "count", query: "LAZY_NEW_MARK_882", scope: "all" },
    undefined,
    undefined,
    ctx,
  );
  assert(countAfter.details.totalEntries === 1, "lazy indexed count wrong");
  assert(countAfter.details.sessions[0].source === "indexed", "lazy indexed count source wrong");
  assert(!existsSync(join(recallDir, "lazy-new", "content")), "lazy indexing must not create content segments");
  for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  delete process.env.PI_RECALL_CROSS_SESSION_SCAN;
  delete process.env.PI_RECALL_SESSIONS_DIR;
  return "fresh indexed DB read-only, missing session raw fallback + background events-only index verified";
});

await check("stale raw JSONL invalidates lazy index and rebuilds from raw", async () => {
  const recallDir = join(root, "stale-recall");
  const sessionsDir = join(root, "stale-sessions");
  process.env.PI_RECALL_DIR = recallDir;
  process.env.PI_RECALL_SESSIONS_DIR = sessionsDir;
  process.env.PI_RECALL_CROSS_SESSION_SCAN = "lazy";
  const rawFile = join(sessionsDir, "stale.jsonl");
  writeRawSession(rawFile, "stale-sess", "/tmp/stale", [
    { role: "user", text: "旧内容 STALE_OLD_MARK_101" },
  ]);
  const { handlers, tools } = createHarness();
  const ctx: any = createCtx("sess-current-stale", () => []);
  for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
  const search = tools.get("recall");

  const first = await search.execute(
    "stale-1",
    { action: "count", query: "STALE_OLD_MARK_101", scope: "all" },
    undefined,
    undefined,
    ctx,
  );
  assert(first.details.totalEntries === 1 && first.details.sessions[0].source === "raw", "initial stale raw count wrong");
  let indexedOld = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const res = await search.execute(
      "stale-wait",
      { action: "count", query: "STALE_OLD_MARK_101", scope: "all" },
      undefined,
      undefined,
      ctx,
    );
    if (res.details.sessions[0]?.source === "indexed") {
      indexedOld = true;
      break;
    }
  }
  assert(indexedOld, "initial lazy index did not complete");

  // Append a new entry to the raw JSONL; size/mtime changes should invalidate the cached index.
  const existing = (await import("node:fs")).readFileSync(rawFile, "utf8");
  const newEntry = JSON.stringify({
    type: "message",
    id: "stale-sess-e1",
    parentId: "stale-sess-e0",
    timestamp: "2026-01-01T00:00:01.000Z",
    message: { role: "user", content: "新内容 STALE_NEW_MARK_202", timestamp: 1 },
  });
  (await import("node:fs")).writeFileSync(rawFile, `${existing}${newEntry}\n`);

  const stale = await search.execute(
    "stale-2",
    { action: "count", query: "STALE_NEW_MARK_202", scope: "all" },
    undefined,
    undefined,
    ctx,
  );
  assert(stale.details.totalEntries === 1 && stale.details.sessions[0].source === "raw", "stale fallback did not use raw");
  assert(stale.details.lazyQueued >= 1, "stale session was not queued for rebuild");

  let rebuilt = false;
  for (let attempt = 0; attempt < 80; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const res = await search.execute(
      "stale-wait-2",
      { action: "count", query: "STALE_NEW_MARK_202", scope: "all" },
      undefined,
      undefined,
      ctx,
    );
    if (res.details.sessions[0]?.source === "indexed" && res.details.totalEntries === 1) {
      rebuilt = true;
      break;
    }
  }
  assert(rebuilt, "stale raw JSONL rebuild did not finish");
  for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  delete process.env.PI_RECALL_CROSS_SESSION_SCAN;
  delete process.env.PI_RECALL_SESSIONS_DIR;
  return "raw size/mtime change invalidates lazy index, falls back raw, rebuilds indexed copy";
});

await check("planWindowTrim preserves text and recent turns", async () => {
  const entry = (id: string, message: any) => ({
    sourceEntry: { type: "message", id, parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message },
    messages: [message],
  });
  const projection = [
    entry("u0", { role: "user", content: "task" }),
    entry("a1", {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hidden" },
        { type: "text", text: "keep me" },
        { type: "toolCall", id: "t1", name: "bash", arguments: {} },
      ],
    }),
    entry("r1", { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "out1" }] }),
    entry("a2", { role: "assistant", content: [{ type: "text", text: "recent" }, { type: "toolCall", id: "t2", name: "bash", arguments: {} }] }),
    entry("r2", { role: "toolResult", toolCallId: "t2", toolName: "bash", content: [{ type: "text", text: "out2" }] }),
  ];
  const plan = planWindowTrim(projection as any, 1);
  assert(plan.assistantEdits === 1 && plan.hiddenToolResults === 1, "window trim counts wrong");
  const ids = new Map(plan.edits.map((e) => [e.targetId, e.replacement]));
  assert(ids.has("a1") && ids.has("r1") && !ids.has("a2") && !ids.has("r2"), "window trim targets wrong");
  assert(ids.get("r1") === null, "old tool result not hidden");
  const content = (ids.get("a1") as any).content;
  assert(content.some((b: any) => b.type === "text" && b.text === "keep me"), "text lost");
  assert(content.some((b: any) => b.type === "text" && b.text === "[trimmed: bash]"), "tool call clue missing");
  assert(!content.some((b: any) => b.type === "text" && b.text.includes("Previous tool calls/outputs omitted")), "legacy marker should not be generated");
  assert(!content.some((b: any) => b.type === "thinking" || b.type === "toolCall"), "thinking/toolCall retained");
  const legacyProjection = [
    entry("lu", { role: "user", content: "task" }),
    entry("lm", {
      role: "assistant",
      content: [{ type: "text", text: "[Previous tool calls/outputs omitted; use recall to search history.]" }],
    }),
    entry("lt", {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "old" },
        { type: "toolCall", id: "ltc", name: "bash", arguments: {} },
      ],
    }),
    entry("lr", { role: "toolResult", toolCallId: "ltc", toolName: "bash", content: [{ type: "text", text: "old out" }] }),
    entry("lthought", { role: "assistant", content: [{ type: "thinking", thinking: "only thought" }] }),
    entry("lrecent", { role: "assistant", content: [{ type: "text", text: "recent" }] }),
  ];
  const legacyPlan = planWindowTrim(legacyProjection as any, 1);
  const legacyIds = new Map(legacyPlan.edits.map((e) => [e.targetId, e.replacement]));
  assert(legacyIds.get("lm") === null, "legacy marker-only assistant not hidden");
  const ltContent = legacyIds.get("lt")?.content;
  assert(Array.isArray(ltContent) && ltContent.length === 1 && ltContent[0].type === "text" && ltContent[0].text === "[trimmed: bash]", "tool-only assistant clue expected");
  assert(legacyIds.get("lr") === null, "old tool result not hidden");
  assert(legacyIds.get("lthought") === null, "thinking-only assistant should be hidden");
  assert(!legacyIds.has("lrecent"), "recent assistant edited");
  const disabled = planWindowTrim(projection as any, 0);
  assert(disabled.edits.length === 0, "keepRecentTurns=0 should disable trimming");
  const alreadyHidden = projection.map((item) =>
    item.sourceEntry.id === "r1" ? { ...item, messages: [] } : item,
  );
  const second = planWindowTrim(alreadyHidden as any, 1);
  assert(second.hiddenToolResults === 0 && !second.edits.some((e) => e.targetId === "r1"), "already hidden tool result edited again");
  const clueProjection = [
    entry("cu", { role: "user", content: "task" }),
    entry("ca", {
      role: "assistant",
      content: [
        { type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test" } },
        { type: "toolCall", id: "c2", name: "read", arguments: { path: "a.ts" } },
        { type: "toolCall", id: "c3", name: "grep", arguments: { pattern: "foo" } },
        { type: "toolCall", id: "c4", name: "edit", arguments: { file_path: "b.ts" } },
        { type: "toolCall", id: "c5", name: "bash", arguments: { command: "extra" } },
      ],
    }),
    entry("cr", {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text: "Exit code 1 failed tests" }],
    }),
    entry("crecent", { role: "assistant", content: [{ type: "text", text: "recent" }] }),
  ];
  const cluePlan = planWindowTrim(clueProjection as any, 1);
  const clueContent = (new Map(cluePlan.edits.map((e) => [e.targetId, e.replacement])).get("ca") as any).content;
  const clueBlock = clueContent.find((b: any) => b.type === "text");
  assert(clueBlock && clueBlock.text.startsWith("[trimmed: ") && clueBlock.text.length <= 100, "clue format/length wrong");
  assert(clueBlock.text.includes("bash npm test") && clueBlock.text.includes("read a.ts"), "clue keywords missing");
  assert(clueBlock.text.includes("+2 more"), "clue tool cap missing");
  assert(!clueBlock.text.includes("{"), "clue should not contain JSON noise");
  const errorProjection = [
    entry("eu", { role: "user", content: "task" }),
    entry("ea", {
      role: "assistant",
      content: [{ type: "toolCall", id: "e1", name: "bash", arguments: { command: "npm test" } }],
    }),
    entry("er", {
      role: "toolResult",
      toolCallId: "e1",
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text: "Exit code 1 failed tests" }],
    }),
    entry("erecent", { role: "assistant", content: [{ type: "text", text: "recent" }] }),
  ];
  const errorPlan = planWindowTrim(errorProjection as any, 1);
  const errorContent = (new Map(errorPlan.edits.map((e) => [e.targetId, e.replacement])).get("ea") as any).content;
  const errorClue = errorContent.find((b: any) => b.type === "text" && b.text.includes("bash error"));
  assert(errorClue && errorClue.text.includes("bash error: failed tests"), "error result clue missing");
  const codemodeProjection = [
    entry("cdu", { role: "user", content: "task" }),
    entry("cda", {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "cd1",
          name: "codemode",
          arguments: { code: 'const r = await tools.read({ path: "/home/dai/Repos/mypi/pi-recall/src/window.ts", offset: 1 }); return r;' },
        },
        {
          type: "toolCall",
          id: "cd2",
          name: "codemode",
          arguments: { code: 'const r = await tools.grep({ pattern: "trim|omitted|thinking", path: "/home/dai/Repos/mypi/pi-recall/docs" }); return r;' },
        },
      ],
    }),
    entry("cdrecent", { role: "assistant", content: [{ type: "text", text: "recent" }] }),
  ];
  const codemodePlan = planWindowTrim(codemodeProjection as any, 1);
  const codemodeContent = (new Map(codemodePlan.edits.map((e) => [e.targetId, e.replacement])).get("cda") as any).content;
  const codemodeClue = codemodeContent.find((b: any) => b.type === "text");
  assert(codemodeClue && codemodeClue.text.includes("codemode read window.ts"), "codemode read clue missing");
  assert(codemodeClue.text.includes("codemode grep trim"), "codemode grep clue missing");
  assert(!codemodeClue.text.includes("code const"), "codemode boilerplate clue leaked");
  const oldClueProjection = [
    {
      sourceEntry: {
        type: "message",
        id: "oca",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: {
          role: "assistant",
          content: [{
            type: "toolCall",
            id: "oc1",
            name: "codemode",
            arguments: { code: 'const r = await tools.read({ path: "/home/dai/Repos/mypi/pi-recall/src/window.ts", offset: 1 }); return r;' },
          }],
        },
      },
      messages: [{
        role: "assistant",
        content: [{ type: "text", text: "[trimmed: codemode code const r]" }],
      }],
    },
    entry("ocrecent", { role: "assistant", content: [{ type: "text", text: "recent" }] }),
  ];
  const oldCluePlan = planWindowTrim(oldClueProjection as any, 1);
  const oldClueReplacement = new Map(oldCluePlan.edits.map((e) => [e.targetId, e.replacement])).get("oca") as any;
  const oldClueText = oldClueReplacement.content[0].text;
  assert(oldClueText.includes("codemode read window.ts") && !oldClueText.includes("code const"), "old boilerplate clue not regenerated");
  const applyProjectionPlan = (input: any[], trimPlan: any) => {
    const byTarget = new Map(trimPlan.edits.map((edit: any) => [edit.targetId, edit.replacement]));
    return input.map((item) => {
      if (!byTarget.has(item.sourceEntry.id)) return item;
      const replacement = byTarget.get(item.sourceEntry.id);
      if (replacement === null) return { ...item, messages: [] };
      const visible = item.messages[0];
      return { ...item, messages: [{ ...visible, content: (replacement as any).content }] };
    });
  };
  const reapplied = planWindowTrim(applyProjectionPlan(projection, plan) as any, 1);
  assert(reapplied.edits.length === 0, "window trim is not idempotent on replay");
  const repairedReplay = planWindowTrim(applyProjectionPlan(oldClueProjection, oldCluePlan) as any, 1);
  assert(repairedReplay.edits.length === 0, "boilerplate clue repair is not idempotent on replay");
  const longProjection = [
    entry("lu2", { role: "user", content: "task" }),
    entry("la", {
      role: "assistant",
      content: [{
        type: "toolCall",
        id: "l1",
        name: "bash",
        arguments: { command: `${"a".repeat(30)} ${"b".repeat(30)} ${"c".repeat(30)}` },
      }],
    }),
    entry("lrecent2", { role: "assistant", content: [{ type: "text", text: "recent" }] }),
  ];
  const longPlan = planWindowTrim(longProjection as any, 1);
  const longContent = (new Map(longPlan.edits.map((e) => [e.targetId, e.replacement])).get("la") as any).content;
  const longClue = longContent.find((b: any) => b.type === "text");
  assert(longClue && longClue.text.length <= 100 && longClue.text.endsWith("]") && longClue.text.includes("..."), "clue truncation wrong");
  return "text/clues preserved; thinking/toolCalls/toolResults trimmed; recent untouched; clue bounded and deterministic";
});

await check("high-water auto trim fires once and rearms below threshold", async () => {
  const previousConfig = process.env.PI_RECALL_CONFIG;
  const configPath = join(root, "window-auto-config.json");
  writeFileSync(configPath, JSON.stringify({ keepRecentTurns: 1, offloadThresholdChars: 4000, autoTrimRatio: 0.6 }));
  process.env.PI_RECALL_CONFIG = configPath;
  process.env.PI_RECALL_DIR = join(root, "window-auto-recall");
  const { handlers, sent } = createHarness();
  const entry = (id: string, message: any) => ({
    sourceEntry: { type: "message", id, parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message },
    messages: [message],
  });
  const projection = [
    entry("wa1", { role: "assistant", content: [{ type: "thinking", thinking: "old" }, { type: "toolCall", id: "wt1", name: "bash", arguments: {} }] }),
    entry("wr1", { role: "toolResult", toolCallId: "wt1", toolName: "bash", content: [{ type: "text", text: "old out" }] }),
    entry("wa2", { role: "assistant", content: [{ type: "text", text: "recent" }] }),
  ];
  const ctxEntries = projection.map((p) => p.sourceEntry);
  const edits: Array<{ targetId: string; replacement: any }> = [];
  const notifications: string[] = [];
  let usage = { tokens: 90, contextWindow: 100 };
  const ctx: any = {
    sessionManager: {
      getSessionId: () => "sess-window-auto",
      getEntries: () => ctxEntries,
      getBranch: () => ctxEntries,
      getSessionFile: () => "/tmp/sess-window-auto.jsonl",
      buildSessionProjection: () => ({ entries: projection }),
      appendContextEdit: (targetId: string, replacement: any) => {
        edits.push({ targetId, replacement });
        return `edit-${edits.length}`;
      },
    },
    getContextUsage: () => usage,
    ui: { notify: (message: string) => notifications.push(message) },
  };
  for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
  usage = { tokens: 55, contextWindow: 100 };
  for (const handler of handlers.get("turn_end") ?? []) await handler({}, ctx);
  assert(edits.length === 0, "trim ran below high-water");
  expectIncludes(notifications.at(-1) ?? "", "auto checkpoint will run at 60% (warning threshold 54%)", "pre-warning notification");
  const warnCount = notifications.length;
  for (const handler of handlers.get("turn_end") ?? []) await handler({}, ctx);
  assert(notifications.length === warnCount, "pre-warning should fire once per crossing");
  usage = { tokens: 90, contextWindow: 100 };
  for (const handler of handlers.get("turn_end") ?? []) await handler({}, ctx);
  assert((edits as any[]).length === 2, `expected 2 auto trim edits, got ${(edits as any[]).length}`);
  expectIncludes(notifications.at(-1) ?? "", "trimmed 1 old turn", "high-water notification");
  assert(sent.length === 1, "first high-water trim should emit one notice");
  expectIncludes(sent[0].message.content, "(1 turn(s), 1 tool result(s))", "first notice counts");
  ctxEntries.push({
    id: "n-auto",
    type: "custom_message",
    customType: "pi-recall-window-trim",
    content: sent[0].message.content,
    display: false,
    details: sent[0].message.details,
  } as any);
  for (const handler of handlers.get("turn_end") ?? []) await handler({}, ctx);
  assert((edits as any[]).length === 2, "auto trim fired again without rearming");
  usage = { tokens: 10, contextWindow: 100 };
  for (const handler of handlers.get("turn_end") ?? []) await handler({}, ctx);
  usage = { tokens: 90, contextWindow: 100 };
  for (const handler of handlers.get("turn_end") ?? []) await handler({}, ctx);
  assert((edits as any[]).length === 5, "auto trim did not rearm or update notice in place");
  assert((sent as any[]).length === 1, "auto trim should reuse the single notice");
  const noticeEdit = (edits as any[]).filter((edit) => edit.targetId === "n-auto").at(-1);
  expectIncludes(noticeEdit?.replacement?.content ?? "", "(2 turn(s), 2 tool result(s))", "merged auto trim counts");
  for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  process.env.PI_RECALL_CONFIG = previousConfig ?? "";
  if (!previousConfig) delete process.env.PI_RECALL_CONFIG;
  return "auto trim warned at 54%, fired at 60% high-water, stayed latched, rearmed after drop";
});

await check("loads persisted config and honors env override", async () => {
  const configPath = join(root, "config-test.json");
  process.env.PI_RECALL_CONFIG = configPath;
  delete process.env.PI_RECALL_OFFLOAD_CHARS;
  writeFileSync(configPath, JSON.stringify({ $schema: "https://example.invalid/schema.json", offloadThresholdChars: 12000, keepRecentTurns: 6, autoTrimRatio: 0.75, crossSessionScan: "raw" }));
  const fromFile = loadRecallConfig();
  assert(fromFile.offloadThresholdChars === 12000 && fromFile.keepRecentTurns === 6 && fromFile.autoTrimRatio === 0.75, "file config load failed");
  assert(fromFile.crossSessionScan === "raw", "crossSessionScan not loaded from config");
  process.env.PI_RECALL_OFFLOAD_CHARS = "16000";
  assert(loadRecallConfig().offloadThresholdChars === 16000, "env override failed");
  delete process.env.PI_RECALL_OFFLOAD_CHARS;
  writeFileSync(configPath, JSON.stringify({ offloadThresholdChars: 0, keepRecentTurns: -1, autoTrimRatio: 0 }));
  const disabled = loadRecallConfig();
  assert(disabled.offloadThresholdChars === 0 && disabled.keepRecentTurns === 8 && disabled.autoTrimRatio === 0, "disable/fallback failed");
  writeFileSync(configPath, JSON.stringify({ autoTrimRatio: 1.5 }));
  assert(loadRecallConfig().autoTrimRatio === 0.6, "autoTrimRatio >1 should fall back");
  writeFileSync(configPath, JSON.stringify({ autoTrimRatio: -0.1 }));
  assert(loadRecallConfig().autoTrimRatio === 0.6, "autoTrimRatio <0 should fall back");
  process.env.PI_RECALL_AUTO_TRIM_RATIO = "0.4";
  assert(loadRecallConfig().autoTrimRatio === 0.4, "autoTrimRatio env override failed");
  delete process.env.PI_RECALL_AUTO_TRIM_RATIO;
  writeFileSync(configPath, "{not json");
  const malformedConfig = loadRecallConfig();
  assert(malformedConfig.offloadThresholdChars === 4000, "malformed fallback failed");
  assert(malformedConfig.keepRecentTurns === 8, "keepRecentTurns default fallback failed");
  assert(malformedConfig.autoTrimRatio === 0.6, "autoTrimRatio default fallback failed");
  assert(malformedConfig.crossSessionScan === "lazy", "crossSessionScan default fallback failed");
  return "file config, env override, zero disable, malformed fallback verified";
});

await new Promise((resolve) => setTimeout(resolve, 30));
rmSync(root, { recursive: true, force: true });

const failed = results.filter((result) => !result.ok);
for (const result of results) {
  console.log(`${result.ok ? "PASS" : "FAIL"} ${result.name}${result.detail ? ` — ${result.detail}` : ""}`);
}
if (failed.length > 0) {
  console.error(`\n${failed.length}/${results.length} checks failed`);
  process.exit(1);
}
console.log(`\n${results.length}/${results.length} checks passed`);
