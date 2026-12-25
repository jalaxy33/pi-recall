/**
 * End-to-end shadow test: real Pi SDK session + real extension loading, fake
 * stream function for the summarization call (no network). Verifies that a
 * manual compaction appends the evidence index into the session history.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = mkdtempSync(join(tmpdir(), "pi-recall-e2e-"));
const recallDir = join(tempRoot, "recall");
const workDir = join(tempRoot, "work");
process.env.PI_RECALL_DIR = recallDir;
process.env.PI_CODING_AGENT_DIR = getAgentDir();

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function fakeSummaryStream(model: any) {
  const stream = createAssistantMessageEventStream();
  const text =
    "## Goal\nTest compaction summary\n\n## Next Steps\n1. Continue";
  const message = {
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
  stream.push({ type: "start", partial: message as any });
  stream.push({ type: "done", reason: "stop", message: message as any });
  stream.end(message as any);
  return stream;
}

const manager = SessionManager.inMemory();
const oldUserId = manager.appendMessage({
  role: "user",
  content: "早期决策：使用 blue-green 发布策略，测试代号 RECALL_E2E_FACT。",
  timestamp: Date.now(),
});
const oldAssistantId = manager.appendMessage({
  role: "assistant",
  content: [{ type: "text", text: "已记录该发布策略。" }],
  api: "openai-responses",
  provider: "openai",
  model: "fake",
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop",
  timestamp: Date.now(),
});
// Recent tail > keepRecentTokens (20k tokens) so older messages are summarized.
manager.appendMessage({
  role: "user",
  content: `KEEP_RECENT ${"noise ".repeat(14000)}`,
  timestamp: Date.now(),
});

const resourceLoader = new DefaultResourceLoader({
  cwd: workDir,
  agentDir: join(tempRoot, "agent"),
  additionalExtensionPaths: [projectRoot],
  noExtensions: false,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
});
await resourceLoader.reload();

let session: any;
try {
  const created = await createAgentSession({
    cwd: workDir,
    agentDir: getAgentDir(),
    sessionManager: manager,
    resourceLoader,
    tools: ["read", "bash", "recall_search", "recall_read"],
  });
  session = created.session;
  await session.bindExtensions({});
  session.agent.streamFunction = fakeSummaryStream;

  const activeTools = session.getActiveToolNames?.() ?? [];
  assert(activeTools.includes("recall_search"), `recall_search not active: ${activeTools.join(",")}`);
  assert(activeTools.includes("recall_read"), `recall_read not active: ${activeTools.join(",")}`);
  assert(existsSync(join(recallDir, `${manager.getSessionId()}.sqlite`)), "per-session sqlite not created at session_start");

  const result = await session.compact();
  assert(result?.summary?.includes("Test compaction summary"), "compaction did not use fake summary");

  const entries = manager.getEntries();
  const indexEntries = entries.filter(
    (entry: any) => entry.type === "custom_message" && entry.customType === "pi-recall-compaction-index",
  ) as any[];
  assert(indexEntries.length === 1, `expected 1 evidence index entry, got ${indexEntries.length}`);
  const content = String(indexEntries[0].content);
  assert(content.includes("<recall-compaction-index>"), "evidence index tag missing");
  assert(content.includes(`entry=${oldUserId}`), `hidden user entry pointer missing: ${oldUserId}`);
  assert(content.includes("RECALL_E2E_FACT"), "hidden user message snippet missing");
  assert(indexEntries[0].details?.omittedCount >= 2, `omittedCount too small: ${indexEntries[0].details?.omittedCount}`);
  assert(indexEntries[0].details?.userMessagesIncluded === 1, "userMessagesIncluded wrong");
  const summaryEntry = entries.find((entry: any) => entry.type === "compaction") as any;
  assert(summaryEntry?.firstKeptEntryId, "no compaction entry with kept boundary");

  console.log("PASS e2e compaction evidence index");
  console.log(`  session=${manager.getSessionId()} entries=${entries.length}`);
  console.log(`  oldUser=${oldUserId} oldAssistant=${oldAssistantId}`);
  console.log(`  index chars=${content.length} omitted=${indexEntries[0].details.omittedCount}`);
  console.log("  content preview:", content.replace(/\s+/g, " ").slice(0, 300));
} finally {
  session?.dispose?.();
  rmSync(tempRoot, { recursive: true, force: true });
}

// Auto-compaction path: threshold compaction happens inside prepareNextTurn while
// the agent run is active. The evidence index must steer into the next request.
{
  const autoRoot = mkdtempSync(join(tmpdir(), "pi-recall-e2e-auto-"));
  process.env.PI_RECALL_DIR = join(autoRoot, "recall");
  // This scenario needs the big tool result to stay in context to cross the
  // compaction threshold, so disable offload here.
  process.env.PI_RECALL_OFFLOAD_CHARS = "0";
  const autoWork = join(autoRoot, "work");
  const autoAgent = join(autoRoot, "agent");

  const runtime = await ModelRuntime.create();
  const available = await runtime.getAvailable();
  const realModel = runtime.getModel("deepseek", "deepseek-flash") ?? available[0];
  assert(realModel, "no available model for auto-compaction e2e");
  const smallContextModel = { ...realModel, contextWindow: 12000, maxTokens: 1000 } as any;

  const settings = SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: 2000, keepRecentTokens: 1000 },
  });
  const bigTool: any = {
    name: "big",
    label: "Big",
    description: "returns a large tool result",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      return { content: [{ type: "text", text: "B".repeat(40000) }], details: {} };
    },
  };

  let assistantCalls = 0;
  const requests: any[][] = [];
  const fakeStream = (model: any, context: any) => {
    const serialized = JSON.stringify(context);
    if (
      serialized.includes("context summarization assistant") ||
      serialized.includes("structured context checkpoint summary")
    ) {
      const stream = createAssistantMessageEventStream();
      const text = "## Goal\nAUTO_COMPACT_SUMMARY\n\n## Next Steps\n1. Continue";
      const message = {
        role: "assistant",
        content: [{ type: "text", text }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      stream.push({ type: "start", partial: message as any });
      stream.push({ type: "done", reason: "stop", message: message as any });
      stream.end(message as any);
      return stream;
    }
    requests.push(context.messages);
    const call = assistantCalls++;
    const message = {
      role: "assistant",
      content:
        call === 0
          ? [{ type: "toolCall", id: "tc1", name: "big", arguments: {} }]
          : [{ type: "text", text: "AUTO_DONE" }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: call === 0 ? "toolUse" : "stop",
      timestamp: Date.now(),
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: message as any });
    stream.push({
      type: "done",
      reason: call === 0 ? "toolUse" : "stop",
      message: message as any,
    });
    stream.end(message as any);
    return stream;
  };

  let autoSession: any;
  try {
    const loader = new DefaultResourceLoader({
      cwd: autoWork,
      agentDir: autoAgent,
      additionalExtensionPaths: [projectRoot],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
    });
    await loader.reload();
    const autoManager = SessionManager.inMemory();
    const created = await createAgentSession({
      cwd: autoWork,
      agentDir: getAgentDir(),
      sessionManager: autoManager,
      resourceLoader: loader,
      model: smallContextModel,
      settingsManager: settings,
      tools: ["big", "recall_search", "recall_read"],
      customTools: [bigTool],
    });
    autoSession = created.session;
    await autoSession.bindExtensions({});
    autoSession.agent.streamFunction = fakeStream;

    await autoSession.prompt("请记住 AUTO_FACT = 银色狐狸，然后调用 big 工具。");
    const entries = autoManager.getEntries() as any[];
    const compactions = entries.filter((entry) => entry.type === "compaction");
    const indexes = entries.filter(
      (entry) => entry.type === "custom_message" && entry.customType === "pi-recall-compaction-index",
    );
    assert(compactions.length === 1, `expected 1 auto compaction, got ${compactions.length}`);
    assert(indexes.length === 1, `expected 1 auto evidence index, got ${indexes.length}`);
    assert(requests.length === 2, `expected 2 assistant requests, got ${requests.length}`);
    const secondRequest = JSON.stringify(requests[1]);
    assert(secondRequest.includes("<recall-compaction-index>"), "evidence index missing before next assistant response");
    console.log("PASS e2e auto-compaction evidence index");
    console.log(`  entries=${entries.length} compactions=${compactions.length} indexes=${indexes.length}`);
    console.log(`  second request has index=${secondRequest.includes("<recall-compaction-index>")}`);
  } finally {
    delete process.env.PI_RECALL_OFFLOAD_CHARS;
    autoSession?.dispose?.();
    rmSync(autoRoot, { recursive: true, force: true });
  }
}
