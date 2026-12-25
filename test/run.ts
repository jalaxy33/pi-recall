/**
 * Deterministic tests for pi-recall P0: entry extraction, SQLite FTS indexing,
 * exact reads, persistence, and extension tool wiring. No model calls.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { offloadToolResult } from "../src/artifacts.ts";
import { loadRecallConfig } from "../src/config.ts";
import recall from "../src/index.ts";
import { RecallStore, truncateText, type EventRow } from "../src/store.ts";
import { entryToText } from "../src/text.ts";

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
  assert(text.includes(needle), `${label}: expected to include ${JSON.stringify(needle)}, got:\n${text.slice(0, 600)}`);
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

await check("extracts readable text and skips non-content entries", async () => {
  const user = entryToText(entries[0]);
  assert(user && user.role === "user" && user.text.includes("bun run build"), "user text missing");
  const assistant = entryToText(entries[1]);
  assert(assistant && assistant.text.includes("read({\"path\":\"package.json\"})"), "tool call missing");
  assert(!assistant.text.includes("private reasoning"), "thinking block should be omitted");
  const tool = entryToText(entries[2]);
  assert(tool && tool.toolName === "read" && tool.text.includes("Tool error: read"), "tool error missing");
  const bash = entryToText(entries[3]);
  assert(bash && bash.text.includes("bun test") && bash.text.includes("12 pass"), "bash text missing");
  const custom = entryToText(entries[4]);
  assert(custom && custom.text.includes("所有测试必须通过 bun 运行"), "custom message missing");
  const compaction = entryToText(entries[5]);
  assert(compaction && compaction.text.includes("部署流程"), "compaction summary missing");
  const edit = entryToText(entries[6]);
  assert(edit && edit.text.includes("omitted entry e0000004"), "context edit missing");
  assert(entryToText(entries[7]) === null, "label should be skipped");
  assert(entryToText(entries[8]) === null, "system message should be skipped");
  return "9 entries projected to 7 searchable records";
});

const dbPath = join(root, "history.sqlite");
let store = new RecallStore(dbPath);

await check("indexes entries and searches English and Chinese", async () => {
  store.insertEvents("sess-a", "/tmp/sess-a.jsonl", rowsFromEntries("sess-a"), entries.length - 1);
  assert(store.getLastSeq("sess-a") === entries.length - 1, "last_seq not recorded");

  const chinese = store.search({ query: "构建命令", sessionId: "sess-a" });
  assert(chinese.length > 0 && chinese[0].entryId === "e0000001", "Chinese phrase search missed user entry");
  expectIncludes(chinese[0].snippet, "构建命令", "Chinese snippet");

  const shortChinese = store.search({ query: "构建", sessionId: "sess-a" });
  assert(shortChinese.some((hit) => hit.entryId === "e0000001"), "2-char fallback search missed user entry");

  const english = store.search({ query: "TS2322", sessionId: "sess-a" });
  assert(english.length > 0 && english[0].entryId === "e0000003", "error code search missed tool result");

  const roleFiltered = store.search({ query: "bun", sessionId: "sess-a", role: "bashExecution" });
  assert(roleFiltered.length === 1 && roleFiltered[0].entryId === "e0000004", "role filter failed");

  const fallback = store.search({ query: "TS2322 straywordxyz", sessionId: "sess-a" });
  assert(fallback.some((hit) => hit.entryId === "e0000003"), "OR fallback missed partial match");

  const none = store.search({ query: "no-such-token-xyz", sessionId: "sess-a" });
  assert(none.length === 0, "unexpected hit for absent token");
  return `${chinese.length} Chinese hits, ${english.length} TS2322 hits, ${roleFiltered.length} role-filtered hits, fallback ok`;
});

await check("reads exact entries with neighbor range and truncation", async () => {
  const rows = store.read({ sessionId: "sess-a", entryId: "e0000003", before: 1, after: 1 });
  assert(rows.map((row) => row.entryId).join(",") === "e0000002,e0000003,e0000004", "neighbor range wrong");
  assert(rows[1].text.includes("Type string is not assignable"), "exact tool result text missing");

  const short = store.read({ sessionId: "sess-a", entryId: "e0000006" });
  const cut = truncateText(short.map((row) => row.text).join("\n\n"), 30);
  assert(cut.truncated && cut.text.includes("more characters"), "truncation marker missing");

  let ambiguous = false;
  store.insertEvents(
    "sess-b",
    "/tmp/sess-b.jsonl",
    [
      {
        sessionId: "sess-b",
        entryId: "e0000003",
        parentId: null,
        seq: 0,
        timestamp: "2026-01-01T00:00:03.000Z",
        role: "user",
        kind: "message",
        toolName: null,
        text: "[User]\nduplicate id in another session",
      },
    ],
    0,
  );
  try {
    store.read({ entryId: "e0000003" });
  } catch (error) {
    ambiguous = error instanceof Error && error.message.includes("multiple sessions");
  }
  assert(ambiguous, "ambiguous entry lookup should require session_id");
  return "neighbor range, truncation, and ambiguity guard verified";
});

await check("persists index across reopen", async () => {
  store.close();
  store = new RecallStore(dbPath);
  assert(store.getLastSeq("sess-a") === entries.length - 1, "last_seq lost after reopen");
  const hits = store.search({ query: "部署流程", sessionId: "sess-a" });
  assert(hits.some((hit) => hit.entryId === "e0000006"), "compaction summary lost after reopen");
  return "index survives reopen";
});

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

await check("extension indexes current session and serves both tools", async () => {
  const extDir = join(root, "extension-index");
  process.env.PI_RECALL_DIR = extDir;

  const { handlers, tools } = createHarness();
  assert(tools.has("recall_search") && tools.has("recall_read"), "tools not registered");
  assert(
    !("session_id" in tools.get("recall_search").parameters.properties),
    "recall_search must not accept session_id",
  );
  assert(
    !("session_id" in tools.get("recall_read").parameters.properties),
    "recall_read must not accept session_id",
  );

  let currentEntries = entries.slice(0, 5);
  const notifications: string[] = [];
  const ctx = createCtx("sess-ext", () => currentEntries, undefined, notifications);

  const emit = async (event: string, payload: any = {}) => {
    for (const handler of handlers.get(event) ?? []) {
      await handler(payload, ctx);
    }
  };

  await emit("session_start");
  const search = tools.get("recall_search");
  const searchResult = await search.execute("call-1", { query: "构建命令" }, undefined, undefined, ctx);
  const searchText = searchResult.content.map((block: any) => block.text).join("\n");
  expectIncludes(searchText, "entry=e0000001", "extension search result");
  assert(searchResult.details.results.length === 1, "search details count wrong");

  // New entries after the first sync must be indexed on turn_end.
  const nextEntry = {
    type: "message",
    id: "e0000010",
    parentId: "e0000009",
    timestamp: "2026-01-01T00:00:10.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "later deployment detail: use blue-green rollout" }], timestamp: 10 },
  };
  currentEntries = [...entries.slice(0, 5), nextEntry];
  await emit("turn_end");

  const laterResult = await search.execute("call-2", { query: "blue-green" }, undefined, undefined, ctx);
  const laterText = laterResult.content.map((block: any) => block.text).join("\n");
  expectIncludes(laterText, "entry=e0000010", "incremental search result");

  const read = tools.get("recall_read");
  const readResult = await read.execute(
    "call-3",
    { entry_id: "e0000001", max_chars: 10 },
    undefined,
    undefined,
    ctx,
  );
  const readText = readResult.content.map((block: any) => block.text).join("\n");
  assert(readResult.details.truncated === true, "read should report truncation");
  expectIncludes(readText, "more characters", "read truncation marker");

  await emit("session_shutdown");
  assert(existsSync(join(extDir, "sess-ext.sqlite")), "per-session index file was not created");
  assert(notifications.length === 0, `unexpected notifications: ${notifications.join("; ")}`);
  return `${searchResult.details.results.length} initial hit, 1 incremental hit, truncation reported`;
});

await check("isolates sessions in separate index files", async () => {
  const extDir = join(root, "isolated-index");
  process.env.PI_RECALL_DIR = extDir;
  const { handlers, tools } = createHarness();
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
  const ctxA = createCtx("session-a", () => entriesA);
  const ctxB = createCtx("session-b", () => entriesB);
  const emit = async (event: string, ctx: any) => {
    for (const handler of handlers.get(event) ?? []) await handler({}, ctx);
  };
  await emit("session_start", ctxA);
  await emit("session_start", ctxB);

  const search = tools.get("recall_search");
  const cross = await search.execute("c1", { query: "ONLY_SESSION_A_FACT" }, undefined, undefined, ctxB);
  const crossText = cross.content.map((block: any) => block.text).join("\n");
  expectIncludes(crossText, "No matching history entries in this session.", "cross-session isolation");
  const own = await search.execute("c2", { query: "ONLY_SESSION_B_FACT" }, undefined, undefined, ctxB);
  const ownText = own.content.map((block: any) => block.text).join("\n");
  expectIncludes(ownText, "entry=b1", "own-session search");
  assert(existsSync(join(extDir, "session-a.sqlite")), "session A index file missing");
  assert(existsSync(join(extDir, "session-b.sqlite")), "session B index file missing");
  return "separate DB files; session B cannot see session A";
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
  assert(message.details.userMessagesIncluded === 1, "wrong user message count");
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
  assert(sent.length === 1, "duplicate compaction index was appended");

  // The hidden entry is still retrievable after compaction through the current session index.
  const search = tools.get("recall_search");
  const found = await search.execute("c-search", { query: "blue-green" }, undefined, undefined, ctx);
  const foundText = found.content.map((block: any) => block.text).join("\n");
  expectIncludes(foundText, "entry=c1", "retrieval after compaction");
  return "one index message with c1 pointer; duplicate suppressed; history still searchable";
});

await check("offloads large tool results and indexes artifacts", async () => {
  const extDir = join(root, "artifact-index");
  process.env.PI_RECALL_DIR = extDir;
  process.env.PI_RECALL_OFFLOAD_CHARS = "2000";
  const { handlers, tools } = createHarness();
  const ctx: any = createCtx("sess-artifact", () => []);
  const handler = handlers.get("tool_result")?.[0];
  assert(handler, "tool_result handler not registered");
  const lines = Array.from({ length: 100 }, (_, index) =>
    index === 45 ? "NEEDLE_ARTIFACT_123 token=XYZ" : `line ${index} ${"x".repeat(40)}`,
  );
  const big = lines.join("\n");
  const offloaded = await handler(
    {
      type: "tool_result",
      toolName: "bash",
      toolCallId: "call-art",
      input: { command: "generate-big-output" },
      content: [
        { type: "text", text: big },
        { type: "image", data: "aa", mimeType: "image/png" },
      ],
      details: { exitCode: 0 },
      structuredContent: { ok: true },
      isError: false,
    },
    ctx,
  );
  assert(offloaded, "large tool result was not offloaded");
  const descriptor = offloaded.content[0].text;
  expectIncludes(descriptor, "<artifact ", "artifact descriptor");
  expectIncludes(descriptor, "tool=\"bash\"", "artifact tool metadata");
  expectIncludes(descriptor, "command\":\"generate-big-output\"", "artifact input summary");
  assert(!descriptor.includes("NEEDLE_ARTIFACT_123"), "middle content should not be in descriptor preview");
  assert(offloaded.content.some((block: any) => block.type === "image"), "image block dropped");
  assert(offloaded.structuredContent?.ok === true, "structuredContent lost");
  assert(offloaded.details.exitCode === 0, "original details lost");
  const artifact = offloaded.details.recallArtifact;
  assert(existsSync(artifact.path), "artifact file not created");
  assert(readFileSync(artifact.path, "utf8") === big, "artifact file content mismatch");

  const search = tools.get("recall_search");
  const found = await search.execute("call-search", { query: "NEEDLE_ARTIFACT_123" }, undefined, undefined, ctx);
  const text = found.content.map((block: any) => block.text).join("\n");
  expectIncludes(text, `artifact=${artifact.id}`, "artifact search hit");
  expectIncludes(text, `path=${artifact.path}`, "artifact path in search hit");
  expectIncludes(text, "line=46", "artifact match line");
  expectIncludes(text, "token=XYZ", "artifact snippet");
  assert(found.details.artifacts.length === 1, "artifact details missing");
  assert(found.details.artifacts[0].matchLine === 46, "matchLine mismatch");

  // When both entries and artifacts match, a small limit must still expose artifact hits.
  const mixedEntries = Array.from({ length: 4 }, (_, index) => ({
    type: "message",
    id: `m${index}`,
    parentId: index === 0 ? null : `m${index - 1}`,
    timestamp: `2026-01-01T00:00:0${index}.000Z`,
    message: { role: "user", content: `user mention NEEDLE_ARTIFACT_123 item ${index}`, timestamp: index },
  }));
  const mixedCtx: any = createCtx("sess-artifact", () => mixedEntries);
  for (const sessionHandler of handlers.get("session_start") ?? []) await sessionHandler({}, mixedCtx);
  const mixed = await search.execute(
    "call-search-mixed",
    { query: "NEEDLE_ARTIFACT_123", limit: 2 },
    undefined,
    undefined,
    mixedCtx,
  );
  const mixedText = mixed.content.map((block: any) => block.text).join("\n");
  expectIncludes(mixedText, "entry=", "mixed result includes entry");
  expectIncludes(mixedText, `artifact=${artifact.id}`, "mixed result includes artifact");
  assert(mixed.details.results.length === 1 && mixed.details.artifacts.length === 1, "mixed quota wrong");

  const smallResult = await handler(
    {
      type: "tool_result",
      toolName: "bash",
      toolCallId: "call-small",
      input: {},
      content: [{ type: "text", text: "short" }],
      details: undefined,
      isError: false,
    },
    ctx,
  );
  assert(smallResult === undefined, "small result should not be offloaded");
  const nestedResult = await handler(
    {
      type: "tool_result",
      toolName: "read",
      toolCallId: "parent/call",
      parentToolCallId: "parent",
      input: {},
      content: [{ type: "text", text: big }],
      details: undefined,
      isError: false,
    },
    ctx,
  );
  assert(nestedResult === undefined, "nested call should not be offloaded");
  return `artifact ${artifact.id} saved (${artifact.chars} chars, ${artifact.lines} lines); search hit at line ${found.details.artifacts[0].matchLine}`;
});

await check("recall-offload dry-run and applies context edits to old large tool results", async () => {
  const extDir = join(root, "offload-old-index");
  process.env.PI_RECALL_DIR = extDir;
  process.env.PI_RECALL_OFFLOAD_CHARS = "0";
  const { tools, commands } = createHarness();
  const command = commands.get("recall-offload");
  assert(command, "recall-offload command not registered");
  const completions = command.getArgumentCompletions;
  assert(typeof completions === "function", "recall-offload argument completions missing");
  const startValues = completions("").map((item: any) => item.value);
  assert(startValues.includes("help") && startValues.includes("menu") && startValues.includes("apply"), "start completions missing commands");
  const afterThreshold = completions("12000 ").map((item: any) => item.value);
  assert(afterThreshold.includes("12000 2 "), "keep-recent completions missing");
  assert(afterThreshold.includes("12000 apply"), "apply completion after threshold missing");
  const afterBoth = completions("12000 2 a").map((item: any) => item.value);
  assert(afterBoth.includes("12000 2 apply"), "apply completion after both numbers missing");
  const flagValues = completions("-").map((item: any) => item.value);
  assert(flagValues.includes("-t ") && flagValues.includes("-k ") && flagValues.includes("-a "), "flag completions missing");

  const makeProjected = (id: string, toolCallId: string, text: string) => {
    const message = {
      role: "toolResult",
      toolCallId,
      toolName: "bash",
      content: [{ type: "text", text }],
      isError: false,
      timestamp: 1,
    };
    return {
      sourceEntry: { type: "message", id, parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message },
      messages: [message],
    };
  };
  const big1 = `old one ${'A'.repeat(1500)} ART_OLD_ONE`;
  const big2 = `old two ${'B'.repeat(1500)} ART_OLD_TWO`;
  const big3 = `recent ${'C'.repeat(1500)} ART_OLD_RECENT`;
  const projectionEntries = [
    makeProjected("e-old-1", "tc1", big1),
    makeProjected("e-old-2", "tc2", big2),
    makeProjected("e-recent", "tc3", big3),
  ];
  const entries = projectionEntries.map((item) => item.sourceEntry);
  const edits: Array<{ targetId: string; replacement: any }> = [];
  const notifications: string[] = [];
  const ctx: any = {
    sessionManager: {
      getSessionId: () => "sess-offload-old",
      getEntries: () => entries,
      getBranch: () => entries,
      getSessionFile: () => "/tmp/sess-offload-old.jsonl",
      buildSessionProjection: () => ({ entries: projectionEntries }),
      appendContextEdit: (targetId: string, replacement: any) => {
        edits.push({ targetId, replacement });
        return `edit-${edits.length}`;
      },
    },
    ui: { notify: (message: string) => notifications.push(message) },
  };

  await command.handler("help", ctx);
  expectIncludes(notifications.at(-1) ?? "", "Usage:", "command help");

  const menuCtx = {
    ...ctx,
    hasUI: true,
    ui: { ...ctx.ui, select: async () => "Help" },
  };
  await command.handler("menu", menuCtx);
  expectIncludes(notifications.at(-1) ?? "", "Usage:", "interactive menu help");

  const inputTitles: string[] = [];
  const menuDryCtx = {
    ...ctx,
    hasUI: true,
    ui: {
      ...ctx.ui,
      select: async () => "Dry-run with custom values",
      input: async (title: string) => {
        inputTitles.push(title);
        return inputTitles.length === 1 ? "1000" : "1";
      },
    },
  };
  await command.handler("menu", menuDryCtx);
  assert(inputTitles.length === 2, `expected 2 menu inputs, got ${inputTitles.length}`);
  assert(inputTitles.every((title) => title.includes("default") && title.includes("leave blank")), "menu input titles must state defaults");
  expectIncludes(notifications.at(-1) ?? "", "would offload 2", "interactive menu custom dry-run");

  await command.handler("/recall-offload 1000 1", ctx);
  assert(edits.length === 0, "dry-run must not append context edits");
  expectIncludes(notifications.at(-1) ?? "", "would offload 2", "dry-run summary");
  expectIncludes(notifications.at(-1) ?? "", "kept recent=1", "dry-run kept recent");
  expectIncludes(notifications.at(-1) ?? "", "/recall-offload 1000 1 apply", "apply hint");

  await command.handler("1000 1 apply", ctx);
  assert((edits as any[]).length === 2, `expected 2 context edits, got ${(edits as any[]).length}`);
  assert(edits.some((edit) => edit.targetId === "e-old-1"), "missing e-old-1 edit");
  assert(edits.some((edit) => edit.targetId === "e-old-2"), "missing e-old-2 edit");
  assert(!edits.some((edit) => edit.targetId === "e-recent"), "recent entry should be kept");
  const descriptor = edits[0].replacement.content[0].text;
  expectIncludes(descriptor, "<artifact ", "offload-old descriptor");
  expectIncludes(descriptor, "tool=\"bash\"", "offload-old tool metadata");
  expectIncludes(notifications.at(-1) ?? "", "offloaded 2 old tool result(s)", "apply summary");

  const search = tools.get("recall_search");
  const found = await search.execute("cmd-search", { query: "ART_OLD_ONE" }, undefined, undefined, ctx);
  const foundText = found.content.map((block: any) => block.text).join("\n");
  expectIncludes(foundText, "artifact=art_", "old artifact search hit");
  assert(found.details.artifacts.length >= 1, "old artifact not indexed");
  return "dry-run reported 2; apply wired 2 context edits and indexed old artifact";
});

await check("rebuilds artifact index from session descriptors after DB deletion", async () => {
  const extDir = join(root, "artifact-rebuild-index");
  process.env.PI_RECALL_DIR = extDir;
  process.env.PI_RECALL_OFFLOAD_CHARS = "0";
  const sessionId = "sess-rebuild";
  const artifactsDir = join(extDir, sessionId, "artifacts");
  const toolText = `REBUILD_TOOL_MARKER ${"T".repeat(1400)}`;
  const editText = `REBUILD_EDIT_MARKER ${"E".repeat(1400)}`;
  const toolArtifact = await offloadToolResult({
    sessionId,
    toolName: "bash",
    toolCallId: "rc-tool",
    content: [{ type: "text", text: toolText }],
    thresholdChars: 1000,
    artifactsDir,
  });
  const editArtifact = await offloadToolResult({
    sessionId,
    toolName: "bash",
    toolCallId: "rc-edit",
    content: [{ type: "text", text: editText }],
    thresholdChars: 1000,
    artifactsDir,
  });
  assert(toolArtifact && editArtifact, "failed to create rebuild artifacts");
  const entries = [
    {
      type: "message",
      id: "r-tool",
      parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "toolResult",
        toolName: "bash",
        toolCallId: "rc-tool",
        content: toolArtifact.content,
        details: toolArtifact.details,
        isError: false,
        timestamp: 1,
      },
    },
    {
      type: "message",
      id: "r-old",
      parentId: "r-tool",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        role: "toolResult",
        toolName: "bash",
        toolCallId: "rc-old",
        content: [{ type: "text", text: "old original content" }],
        isError: false,
        timestamp: 2,
      },
    },
    {
      type: "context_edit",
      id: "r-edit",
      parentId: "r-old",
      timestamp: "2026-01-01T00:00:03.000Z",
      targetId: "r-old",
      replacement: { content: editArtifact.content },
    },
  ];

  const first = createHarness();
  const firstCtx = createCtx(sessionId, () => entries);
  for (const handler of first.handlers.get("session_start") ?? []) await handler({}, firstCtx);
  for (const handler of first.handlers.get("session_shutdown") ?? []) await handler({}, firstCtx);

  const dbPath = join(extDir, `${sessionId}.sqlite`);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
  assert(!existsSync(dbPath), "DB should be removed before rebuild test");

  const second = createHarness();
  const secondCtx = createCtx(sessionId, () => entries);
  for (const handler of second.handlers.get("session_start") ?? []) await handler({}, secondCtx);
  const search = second.tools.get("recall_search");
  const toolHit = await search.execute("rs-1", { query: "REBUILD_TOOL_MARKER" }, undefined, undefined, secondCtx);
  const toolTextOut = toolHit.content.map((block: any) => block.text).join("\n");
  expectIncludes(toolTextOut, `chars=${toolText.length}`, "tool artifact rebuilt");
  const editHit = await search.execute("rs-2", { query: "REBUILD_EDIT_MARKER" }, undefined, undefined, secondCtx);
  const editTextOut = editHit.content.map((block: any) => block.text).join("\n");
  expectIncludes(editTextOut, `chars=${editText.length}`, "context_edit artifact rebuilt");
  assert(toolHit.details.artifacts.length === 1 && editHit.details.artifacts.length === 1, "rebuilt artifact details missing");
  return "toolResult details + context_edit descriptors rebuilt artifact FTS after DB deletion";
});

await check("loads persisted config and honors env override", async () => {
  const configPath = join(root, "config-test.json");
  process.env.PI_RECALL_CONFIG = configPath;
  delete process.env.PI_RECALL_OFFLOAD_CHARS;
  writeFileSync(configPath, JSON.stringify({ offloadThresholdChars: 12000, offloadKeepRecent: 4 }));
  const fromFile = loadRecallConfig();
  assert(fromFile.offloadThresholdChars === 12000, "threshold not loaded from config");
  assert(fromFile.offloadKeepRecent === 4, "keepRecent not loaded from config");

  process.env.PI_RECALL_OFFLOAD_CHARS = "16000";
  const fromEnv = loadRecallConfig();
  assert(fromEnv.offloadThresholdChars === 16000, "env threshold should override config");
  assert(fromEnv.offloadKeepRecent === 4, "keepRecent should remain from config");
  delete process.env.PI_RECALL_OFFLOAD_CHARS;

  writeFileSync(configPath, JSON.stringify({ offloadThresholdChars: 0, offloadKeepRecent: -1 }));
  const disabled = loadRecallConfig();
  assert(disabled.offloadThresholdChars === 0, "zero threshold should disable offload");
  assert(disabled.offloadKeepRecent === 4, "invalid keepRecent should fall back");

  writeFileSync(configPath, "{not json");
  const malformed = loadRecallConfig();
  assert(malformed.offloadThresholdChars === 8000, "malformed config should fall back to default");
  return "file config, env override, zero disable, malformed fallback verified";
});

store.close();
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
