/**
 * pi-recall: keep each session's raw history locally searchable and give the
 * model read-only retrieval tools. A compaction appends a small evidence index
 * with pointers to hidden entries; the default summary stays untouched.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

import { captureToolResult, type ContentBlockLike } from "./capture.ts";
import { buildCompactionEvidence } from "./compaction-index.ts";
import { loadRecallConfig } from "./config.ts";
import { assertNodeRuntime } from "./content.ts";
import { selectOldToolResults } from "./offload-old.ts";
import { planWindowTrim, type WindowTrimPlan } from "./window.ts";
import {
  countRawSession,
  discoverRawSessions,
  readRawEntryTexts,
  readRawSessionEntries,
  readRawSessionEntry,
  searchRawSession,
  type RawSessionInfo,
} from "./raw-history.ts";
import { RecallStore, truncateText, type EventRow } from "./store.ts";
import { entryToText } from "./text.ts";

const COMPACTION_INDEX_TYPE = "pi-recall-compaction-index";

function recallBaseDir(): string {
  if (process.env.PI_RECALL_DIR) return process.env.PI_RECALL_DIR;
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "recall", "sessions");
}

function sessionFileName(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_") || "session";
  if (safe === sessionId) return safe;
  const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 8);
  return `${safe.slice(0, 80)}-${hash}`;
}

function sessionDir(sessionId: string): string {
  return join(recallBaseDir(), sessionFileName(sessionId));
}

function previousSessionId(sessionFile: string | undefined): string | undefined {
  if (!sessionFile) return undefined;
  const name = basename(sessionFile).replace(/\.jsonl$/, "");
  return name || undefined;
}

interface OffloadDefaults {
  thresholdChars: number;
  keepRecentTurns: number;
}

function parseOffloadArgs(
  args: string,
  defaults: OffloadDefaults,
): {
  apply: boolean;
  thresholdChars: number;
  keepRecentTurns: number;
  help: boolean;
} {
  let apply = false;
  let help = false;
  let thresholdChars = defaults.thresholdChars;
  let keepRecentTurns = defaults.keepRecentTurns;
  let positional = 0;
  let rawArgs = args.trim();
  for (const prefix of ["/recall-offload", "recall-offload"]) {
    if (rawArgs === prefix) rawArgs = "";
    else if (rawArgs.startsWith(`${prefix} `)) rawArgs = rawArgs.slice(prefix.length).trimStart();
  }
  const tokens = rawArgs.split(/\s+/).filter(Boolean);
  const parseNumber = (token: string, value: string): number => {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) {
      throw new Error(`Invalid ${token} value: ${value}`);
    }
    return Math.floor(number);
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "--help" || token === "-h" || token === "help" || token === "?") {
      help = true;
    } else if (token === "--apply" || token === "-a" || token === "apply") {
      apply = true;
    } else if (token === "--threshold" || token === "-t" || token === "--keep-turns" || token === "-k") {
      const value = tokens[++i];
      if (value === undefined) throw new Error(`Missing value for ${token}`);
      const parsed = parseNumber(token, value);
      if (token === "--threshold" || token === "-t") {
        if (parsed <= 0) throw new Error(`Invalid ${token} value: ${value}`);
        thresholdChars = parsed;
      } else {
        keepRecentTurns = parsed;
      }
    } else if (token.startsWith("--threshold=") || token.startsWith("-t=")) {
      const value = token.slice(token.indexOf("=") + 1);
      const parsed = parseNumber(token, value);
      if (parsed <= 0) throw new Error(`Invalid ${token} value: ${value}`);
      thresholdChars = parsed;
    } else if (token.startsWith("--keep-turns=") || token.startsWith("-k=")) {
      const value = token.slice(token.indexOf("=") + 1);
      keepRecentTurns = parseNumber(token, value);
    } else if (token === "dry" || token === "dry-run") {
      apply = false;
    } else {
      const number = Number(token);
      if (!Number.isFinite(number) || number < 0) {
        throw new Error(`Unknown option: ${token}. Run /recall-offload help`);
      }
      if (positional === 0) {
        if (number <= 0) throw new Error(`Invalid threshold: ${token}`);
        thresholdChars = Math.floor(number);
      } else if (positional === 1) {
        keepRecentTurns = Math.floor(number);
      } else {
        throw new Error(`Unexpected positional value: ${token}`);
      }
      positional++;
    }
  }
  return { apply, thresholdChars, keepRecentTurns, help };
}

function offloadHelp(defaults: OffloadDefaults): string {
  return (
    `pi-recall /recall-offload\n` +
    `Usage: /recall-offload [threshold] [keepTurns] [apply|dry]\n` +
    `  threshold: chars (default ${defaults.thresholdChars}); keepTurns: recent complete turns (default ${defaults.keepRecentTurns})\n` +
    `Options: -t/--threshold N, -k/--keep-turns N, -a/--apply, -h/--help\n` +
    `Examples:\n` +
    `  /recall-offload              dry-run with defaults\n` +
    `  /recall-offload 12000 8      dry-run: threshold 12000, keep 8 turns\n` +
    `  /recall-offload 12000 8 apply\n` +
    `  /recall-offload apply        apply with defaults\n` +
    `  /recall-offload menu         interactive menu`
  );
}

const recallSchema = Type.Object({
  action: Type.String({ enum: ["search", "get", "count"] }),
  scope: Type.Optional(
    Type.String({
      enum: ["current", "all"],
      description: "all = explicit cross-session request",
    }),
  ),
  session: Type.Optional(Type.String({ description: "source session id" })),
  query: Type.Optional(Type.String({ description: "required for search/count" })),
  kind: Type.Optional(Type.String({ description: "filter: spill|tool_result|image|structured" })),
  tool: Type.Optional(Type.String({ description: "filter by tool name" })),
  entry_id: Type.Optional(Type.String({ description: "entry; with before/after" })),
  record_id: Type.Optional(Type.String()),
  chunk_id: Type.Optional(Type.Number()),
  cursor: Type.Optional(Type.String({ description: "continuation from search/get" })),
  role: Type.Optional(Type.String({ description: "filter entry role" })),
  limit: Type.Optional(Type.Number({ description: "1-20; default 5" })),
  before: Type.Optional(Type.Number({ description: "entry neighbors; max 5" })),
  after: Type.Optional(Type.Number({ description: "entry neighbors; max 5" })),
  max_chars: Type.Optional(Type.Number({ description: "search 600; get 8000" })),
  include_thinking: Type.Optional(Type.Boolean({ description: "entry get: include raw thinking" })),
});

export default function recall(pi: ExtensionAPI) {
  assertNodeRuntime();
  const config = loadRecallConfig();
  let store: RecallStore | undefined;
  let storeSessionId: string | undefined;
  let indexTimer: ReturnType<typeof setTimeout> | undefined;
  const lazyQueue: RawSessionInfo[] = [];
  const lazyQueued = new Set<string>();
  let lazyTimer: ReturnType<typeof setTimeout> | undefined;
  let autoTrimArmed = true;
  let autoTrimWarned = false;
  let lastError = "";

  const getStore = (sessionId: string): RecallStore => {
    if (store && storeSessionId !== sessionId) {
      store.close();
      store = undefined;
      storeSessionId = undefined;
    }
    if (!store) {
      store = new RecallStore(sessionDir(sessionId));
      storeSessionId = sessionId;
    }
    return store;
  };

  const isTargetIndexFresh = (target: RawSessionInfo): boolean => {
    const dir = sessionDir(target.sessionId);
    if (!existsSync(join(dir, "index.sqlite"))) return false;
    try {
      const targetStore = new RecallStore(dir, { readOnly: true, eventsOnly: true });
      try {
        const meta = targetStore.getSessionMeta(target.sessionId);
        return Boolean(
          meta &&
            meta.sessionFile === target.sessionFile &&
            meta.rawSize === target.size &&
            meta.rawMtimeMs === target.mtimeMs,
        );
      } finally {
        targetStore.close();
      }
    } catch {
      return false;
    }
  };

  const processLazyQueue = (): void => {
    lazyTimer = undefined;
    const target = lazyQueue.shift();
    if (!target) return;
    try {
      const rows = readRawSessionEntries(target);
      const targetStore = new RecallStore(sessionDir(target.sessionId), { eventsOnly: true });
      try {
        targetStore.replaceEvents(target.sessionId, target.sessionFile, rows, {
          cwd: target.cwd,
          rawSize: target.size,
          rawMtimeMs: target.mtimeMs,
        });
      } finally {
        targetStore.close();
      }
    } catch {
      // Background index failures keep raw fallback available; retry on a later query.
    } finally {
      lazyQueued.delete(target.sessionId);
      if (lazyQueue.length > 0) lazyTimer = setTimeout(processLazyQueue, 0);
    }
  };

  const enqueueLazyIndex = (target: RawSessionInfo): boolean => {
    if (lazyQueued.has(target.sessionId)) return false;
    lazyQueued.add(target.sessionId);
    lazyQueue.push(target);
    if (!lazyTimer) lazyTimer = setTimeout(processLazyQueue, 0);
    return true;
  };

  const appendContextEditIfChanged = (
    ctx: ExtensionContext,
    targetId: string,
    replacement: { content: any[] } | null,
  ): boolean => {
    const manager = ctx.sessionManager as unknown as {
      appendContextEdit?: (targetId: string, replacement: { content: any[] } | null) => string;
    };
    if (typeof manager.appendContextEdit !== "function") return false;
    const entries = ctx.sessionManager.getEntries();
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i] as any;
      if (entry?.type !== "context_edit" || entry.targetId !== targetId) continue;
      if (isDeepStrictEqual(entry.replacement, replacement)) return false;
      break;
    }
    manager.appendContextEdit(targetId, replacement);
    return true;
  };

  const WINDOW_TRIM_NOTICE_TYPE = "pi-recall-window-trim";
  const trimNoticeContent = (turns: number, hidden: number): string =>
    `[Earlier thinking and tool activity were omitted from context (${turns} turn(s), ${hidden} tool result(s)); use recall for tool history.]`;

  const noticeText = (value: unknown): string => {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      return value
        .map((block) => (block && typeof block === "object" && typeof (block as any).text === "string" ? (block as any).text : ""))
        .filter(Boolean)
        .join("\n");
    }
    return "";
  };

  const noticeCounts = (entry: any, edit: any): { content: string; turns: number; hidden: number } => {
    const visible = !edit || edit.replacement !== null;
    const content = visible
      ? noticeText(edit?.replacement?.content ?? entry.content)
      : noticeText(entry.content);
    const match = content.match(/\((\d+)\s+turn\(s\)(?:,\s*(\d+)\s+tool result\(s\))?\)/);
    const turns = match ? Number(match[1]) : Number(entry.details?.trimmedTurns ?? 0);
    const hiddenCount = match ? Number(match[2] ?? 0) : Number(entry.details?.hiddenToolResults ?? 0);
    return { content, turns: Number.isFinite(turns) ? turns : 0, hidden: Number.isFinite(hiddenCount) ? hiddenCount : 0 };
  };

  const syncWindowTrimNotice = (
    ctx: ExtensionContext,
    addedTurns = 0,
    addedHidden = 0,
  ): boolean => {
    const manager = ctx.sessionManager as unknown as {
      getBranch?: () => any[];
      getEntries: () => any[];
      appendContextEdit?: (targetId: string, replacement: { content: any } | null) => string;
    };
    const entries = typeof manager.getBranch === "function" ? manager.getBranch() : manager.getEntries();
    const latestEdit = new Map<string, any>();
    for (const entry of entries) {
      if (entry?.type === "context_edit") latestEdit.set(entry.targetId, entry);
    }
    const notices = entries
      .filter((entry) => entry?.type === "custom_message" && entry.customType === WINDOW_TRIM_NOTICE_TYPE)
      .map((entry) => {
        const edit = latestEdit.get(entry.id);
        const visible = !edit || edit.replacement !== null;
        return { entry, id: entry.id as string, visible, ...noticeCounts(entry, edit) };
      });
    const addTurns = Math.max(0, addedTurns);
    const addHidden = Math.max(0, addedHidden);
    if (notices.length === 0) {
      if (addTurns <= 0 && addHidden <= 0) return false;
      pi.sendMessage({
        customType: WINDOW_TRIM_NOTICE_TYPE,
        content: trimNoticeContent(addTurns, addHidden),
        display: false,
        details: { trimmedTurns: addTurns, hiddenToolResults: addHidden },
      });
      return true;
    }
    const visibleNotices = notices.filter((notice) => notice.visible);
    const base = visibleNotices.length > 0 ? visibleNotices : notices;
    const baseTurns = base.reduce((sum, notice) => sum + notice.turns, 0);
    const baseHidden = base.reduce((sum, notice) => sum + notice.hidden, 0);
    const content = trimNoticeContent(baseTurns + addTurns, baseHidden + addHidden);
    const survivor = (visibleNotices.length > 0 ? visibleNotices[visibleNotices.length - 1] : notices[notices.length - 1])!;
    if (typeof manager.appendContextEdit !== "function") return false;
    let changed = false;
    for (const notice of notices) {
      if (notice.id === survivor.id || !notice.visible) continue;
      manager.appendContextEdit(notice.id, null);
      changed = true;
    }
    if (!survivor.visible || survivor.content !== content) {
      manager.appendContextEdit(survivor.id, { content });
      changed = true;
    }
    return changed;
  };

  const appendTrimEdits = (plan: WindowTrimPlan, ctx: ExtensionContext): boolean => {
    let appended = 0;
    for (const edit of plan.edits) {
      if (appendContextEditIfChanged(ctx, edit.targetId, edit.replacement)) appended++;
    }
    return appended > 0;
  };

  const formatRatioPercent = (ratio: number): string =>
    `${Number((ratio * 100).toFixed(1))}%`;

  const maybeAutoWindowTrim = (ctx: ExtensionContext): void => {
    try {
      if (config.keepRecentTurns <= 0 || config.autoTrimRatio <= 0) return;
      const usage = ctx.getContextUsage?.();
      if (!usage || usage.tokens === null || usage.tokens === undefined) return;
      const contextWindow = usage.contextWindow > 0 ? usage.contextWindow : 120000;
      const highWater = Math.floor(contextWindow * config.autoTrimRatio);
      const warnRatio = config.autoTrimRatio * 0.9;
      const warnWater = Math.floor(contextWindow * warnRatio);
      const percent = Math.floor((usage.tokens / contextWindow) * 100);
      if (usage.tokens < warnWater) autoTrimWarned = false;
      if (usage.tokens < highWater) {
        autoTrimArmed = true;
        if (usage.tokens >= warnWater && !autoTrimWarned) {
          autoTrimWarned = true;
          ctx.ui?.notify(
            `pi-recall: context at ${percent}%; auto checkpoint will run at ${formatRatioPercent(config.autoTrimRatio)} (warning threshold ${formatRatioPercent(warnRatio)}). Set autoTrimRatio to 0 to disable.`,
            "info",
          );
        }
        return;
      }
      if (!autoTrimArmed) return;
      const projection = ctx.sessionManager.buildSessionProjection();
      const plan = planWindowTrim(
        projection.entries as unknown as Array<{ sourceEntry: any; messages: any[] }>,
        config.keepRecentTurns,
      );
      if (!appendTrimEdits(plan, ctx)) return;
      syncWindowTrimNotice(ctx, plan.trimmedTurns, plan.hiddenToolResults);
      autoTrimArmed = false;
      autoTrimWarned = true;
      ctx.ui?.notify(
        `pi-recall: trimmed ${plan.trimmedTurns} old turn(s), hid ${plan.hiddenToolResults} tool result(s) at ${formatRatioPercent(config.autoTrimRatio)} high-water; next request rebuilds its prompt prefix once`,
        "info",
      );
    } catch (error) {
      notifyError(ctx, error);
    }
  };

  const notifyError = (ctx: ExtensionContext, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (message === lastError) return;
    lastError = message;
    try {
      ctx.ui?.notify(`pi-recall: ${message}`, "warning");
    } catch {
      // Notifications must never affect the main run.
    }
  };

  const syncSession = (ctx: ExtensionContext): void => {
    try {
      const sessionId = ctx.sessionManager.getSessionId();
      const entries = ctx.sessionManager.getEntries();
      const current = getStore(sessionId);
      const lastSeq = current.getLastSeq(sessionId);
      if (lastSeq >= entries.length - 1) return;

      const rows: EventRow[] = [];
      for (let index = lastSeq + 1; index < entries.length; index++) {
        const entry = entries[index];
        if (!entry) continue;
        const extracted = entryToText(entry);
        if (!extracted) continue;
        rows.push({
          sessionId,
          entryId: entry.id,
          parentId: entry.parentId ?? null,
          seq: index,
          timestamp: entry.timestamp ?? null,
          role: extracted.role,
          kind: extracted.kind,
          toolName: extracted.toolName,
          text: extracted.text,
        });
      }
      current.insertEvents(
        sessionId,
        ctx.sessionManager.getSessionFile() ?? null,
        rows,
        entries.length - 1,
      );
      lastError = "";
    } catch (error) {
      notifyError(ctx, error);
    }
  };

  const scheduleIndexing = (ctx: ExtensionContext): void => {
    if (indexTimer) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const tick = () => {
      indexTimer = undefined;
      try {
        const current = getStore(sessionId);
        const result = current.indexPending(sessionId, 32);
        if (result.remaining > 0) {
          indexTimer = setTimeout(tick, 0);
        }
      } catch (error) {
        notifyError(ctx, error);
      }
    };
    indexTimer = setTimeout(tick, 0);
  };

  const insertCapture = (
    current: RecallStore,
    sessionId: string,
    toolCallId: string,
    toolName: string,
    capture: NonNullable<Awaited<ReturnType<typeof captureToolResult>>>,
  ): void => {
    const createdAt = new Date().toISOString();
    for (const part of capture.records) {
      current.insertRecord({
        recordId: part.recordId,
        sessionId,
        toolCallId,
        toolName,
        kind: part.kind,
        mime: part.mime,
        searchable: part.searchable,
        data: part.data,
        filePath: part.filePath,
        createdAt,
        sourcePath: part.sourcePath,
      });
    }
  };

  const copyForkContent = (_event: unknown, ctx: ExtensionContext): void => {
    const event = _event as { reason?: string; previousSessionFile?: string };
    if (event?.reason !== "fork") return;
    const oldId = previousSessionId(event.previousSessionFile);
    const newId = ctx.sessionManager.getSessionId();
    if (!oldId || oldId === newId) return;
    const oldContent = join(sessionDir(oldId), "content");
    const newContent = join(sessionDir(newId), "content");
    if (!existsSync(oldContent) || existsSync(newContent)) return;
    try {
      cpSync(oldContent, newContent, { recursive: true });
    } catch {
      // Fork content copy is best-effort; the old session remains readable on this machine.
    }
  };

  const appendCompactionIndex = (event: SessionCompactEvent, ctx: ExtensionContext): void => {
    try {
      const compaction = event.compactionEntry;
      const alreadyAdded = ctx.sessionManager.getEntries().some((entry) => {
        if (entry.type !== "custom_message" || entry.customType !== COMPACTION_INDEX_TYPE) {
          return false;
        }
        const details = entry.details as { compactionId?: string } | undefined;
        return details?.compactionId === compaction.id;
      });
      if (alreadyAdded) return;

      const branch = ctx.sessionManager.getBranch();
      const evidence = buildCompactionEvidence(
        branch as unknown as Array<Record<string, any>>,
        compaction as unknown as Record<string, any>,
      );
      if (!evidence) return;

      // No triggerTurn: while idle this appends immediately; during an active
      // run (auto-compaction in prepareNextTurn) it steers so the index is
      // included before the next assistant response, without starting a new run.
      pi.sendMessage({
        customType: COMPACTION_INDEX_TYPE,
        content: evidence.text,
        display: false,
        details: {
          compactionId: compaction.id,
          omittedCount: evidence.omittedCount,
          firstEntryId: evidence.firstEntryId,
          lastEntryId: evidence.lastEntryId,
          userMessageCount: evidence.userMessageCount,
          userMessagesIncluded: evidence.userMessagesIncluded,
        },
      });
    } catch (error) {
      notifyError(ctx, error);
    }
  };

  pi.on("session_start", async (event, ctx) => {
    try {
      autoTrimArmed = true;
      copyForkContent(event, ctx);
      syncSession(ctx);
      const sessionId = ctx.sessionManager.getSessionId();
      const current = getStore(sessionId);
      current.rebuildFromSegments(sessionId);
      scheduleIndexing(ctx);
    } catch (error) {
      notifyError(ctx, error);
    }
  });

  pi.on("turn_end", async (_event, ctx) => {
    syncSession(ctx);
    maybeAutoWindowTrim(ctx);
    scheduleIndexing(ctx);
  });

  pi.on("session_compact", async (event, ctx) => {
    syncSession(ctx);
    appendCompactionIndex(event, ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    syncSession(ctx);
    scheduleIndexing(ctx);
  });

  pi.on("tool_result", async (event, ctx) => {
    // Offloading a nested call would change what a codemode script sees.
    if (event.parentToolCallId) return;
    // recall output is already bounded by max_chars; don't offload it into another record.
    if (event.toolName === "recall") return;
    try {
      const sessionId = ctx.sessionManager.getSessionId();
      const capture = await captureToolResult({
        sessionId,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        input: event.input,
        content: event.content as ContentBlockLike[],
        details: event.details,
        structuredContent: event.structuredContent,
        thresholdChars: config.offloadThresholdChars,
      });
      if (!capture) return;
      insertCapture(getStore(sessionId), sessionId, event.toolCallId, event.toolName, capture);
      scheduleIndexing(ctx);
      const patch: Record<string, unknown> = { details: capture.details };
      if (capture.replaceContent) {
        patch.content = capture.content as typeof event.content;
        if (event.structuredContent !== undefined) patch.structuredContent = event.structuredContent;
      }
      return patch;
    } catch (error) {
      notifyError(ctx, error);
      return;
    }
  });

  pi.on("session_shutdown", async () => {
    if (indexTimer) {
      clearTimeout(indexTimer);
      indexTimer = undefined;
    }
    if (lazyTimer) {
      clearTimeout(lazyTimer);
      lazyTimer = undefined;
    }
    lazyQueue.length = 0;
    lazyQueued.clear();
    store?.close();
    store = undefined;
    storeSessionId = undefined;
  });

  type OffloadOptions = { apply: boolean; thresholdChars: number; keepRecentTurns: number };
  const offloadDefaults = () => ({
    thresholdChars: config.offloadThresholdChars > 0 ? config.offloadThresholdChars : 4000,
    keepRecentTurns: config.keepRecentTurns,
  });
  const computeCheckpoint = (ctx: ExtensionContext, options: OffloadOptions) => {
    const projection = ctx.sessionManager.buildSessionProjection();
    const selection = selectOldToolResults(projection.entries as any, {
      thresholdChars: options.thresholdChars,
      keepRecent: 0,
    });
    const trimPlan = planWindowTrim(
      projection.entries as unknown as Array<{ sourceEntry: any; messages: any[] }>,
      options.keepRecentTurns,
    );
    return { selection, trimPlan };
  };
  type Checkpoint = ReturnType<typeof computeCheckpoint>;
  const isEmptyCheckpoint = (checkpoint: Checkpoint) =>
    checkpoint.selection.selected.length === 0 && checkpoint.trimPlan.edits.length === 0;
  const nothingText = (checkpoint: Checkpoint, options: OffloadOptions) =>
    `pi-recall: nothing to offload or trim (eligible=${checkpoint.selection.eligibleCount}, ` +
    `threshold=${options.thresholdChars} chars, keepTurns=${options.keepRecentTurns})`;
  const dryRunText = (checkpoint: Checkpoint, options: OffloadOptions) => {
    const { selection, trimPlan } = checkpoint;
    const estimateTokens = Math.round(selection.selectedChars / 3.5);
    const preview = selection.selected
      .slice(0, 5)
      .map((item) => `${item.entryId}(${item.toolName},${item.rawText.length})`)
      .join(", ");
    const parts: string[] = [];
    if (selection.selected.length > 0) {
      parts.push(
        `would offload ${selection.selected.length} old tool result(s), ` +
          `~${selection.selectedChars} chars (~${estimateTokens} tokens)`,
      );
    }
    if (trimPlan.edits.length > 0) {
      parts.push(
        `would trim ${trimPlan.trimmedTurns} old assistant turn(s), hide ${trimPlan.hiddenToolResults} tool result(s)`,
      );
    }
    return (
      `pi-recall dry-run: ${parts.join("; ")}. ` +
      `eligible=${selection.eligibleCount}, keepTurns=${options.keepRecentTurns}` +
      (preview ? `. Entries: ${preview}${selection.selected.length > 5 ? ", ..." : ""}` : "") +
      `. Run /recall-offload ${options.thresholdChars} ${options.keepRecentTurns} apply to replace them, ` +
      `or /recall-offload help for options.`
    );
  };
  const applySelection = async (
    checkpoint: Checkpoint,
    options: OffloadOptions,
    ctx: ExtensionContext,
  ): Promise<{
    offloaded: number;
    savedChars: number;
    trimmedTurns: number;
    hiddenToolResults: number;
  }> => {
    const { selection, trimPlan } = checkpoint;
    const sessionId = ctx.sessionManager.getSessionId();
    const store = getStore(sessionId);
    const manager = ctx.sessionManager as unknown as {
      appendContextEdit?: (targetId: string, replacement: { content: any[] } | null) => string;
    };
    if (typeof manager.appendContextEdit !== "function") {
      throw new Error("sessionManager.appendContextEdit is unavailable");
    }
    let offloaded = 0;
    let savedChars = 0;
    for (const item of selection.selected) {
      const capture = await captureToolResult({
        sessionId,
        toolName: item.toolName,
        toolCallId: item.toolCallId,
        content: item.content as ContentBlockLike[],
        details: item.details,
        thresholdChars: options.thresholdChars,
      });
      if (!capture || !capture.replaceContent) continue;
      insertCapture(store, sessionId, item.toolCallId, item.toolName, capture);
      const hiddenByTrim = trimPlan.hiddenToolResultIds.has(item.entryId);
      if (!hiddenByTrim) {
        appendContextEditIfChanged(ctx, item.entryId, { content: capture.content as any[] });
      }
      const descriptorChars = hiddenByTrim
        ? 0
        : capture.content.reduce(
            (sum, block) => sum + (typeof block.text === "string" ? block.text.length : 0),
            0,
          );
      savedChars += Math.max(0, item.rawText.length - descriptorChars);
      offloaded++;
    }
    const trimApplied = trimPlan.edits.length > 0 && appendTrimEdits(trimPlan, ctx);
    if (trimApplied) autoTrimArmed = false;
    syncWindowTrimNotice(
      ctx,
      trimApplied ? trimPlan.trimmedTurns : 0,
      trimApplied ? trimPlan.hiddenToolResults : 0,
    );
    scheduleIndexing(ctx);
    return {
      offloaded,
      savedChars,
      trimmedTurns: trimPlan.trimmedTurns,
      hiddenToolResults: trimPlan.hiddenToolResults,
    };
  };
  const appliedText = (result: {
    offloaded: number;
    savedChars: number;
    trimmedTurns: number;
    hiddenToolResults: number;
  }) => {
    const parts: string[] = [];
    if (result.offloaded > 0) {
      parts.push(
        `offloaded ${result.offloaded} old tool result(s), moved ~${result.savedChars} chars ` +
          `(~${Math.round(result.savedChars / 3.5)} tokens) out of context`,
      );
    }
    if (result.trimmedTurns > 0 || result.hiddenToolResults > 0) {
      parts.push(
        `trimmed ${result.trimmedTurns} old assistant turn(s) and hid ${result.hiddenToolResults} tool result(s)`,
      );
    }
    return (
      `pi-recall: ${parts.length > 0 ? parts.join("; ") : "nothing changed"}. ` +
      `Next request will rebuild its prompt prefix once.`
    );
  };

  const askNumber = async (
    ctx: ExtensionContext,
    title: string,
    defaultValue: number,
    allowZero: boolean,
  ): Promise<number | undefined | null> => {
    const prompt = `${title} [default ${defaultValue}; leave blank to use default]`;
    const raw = await ctx.ui.input(prompt, `default ${defaultValue}`);
    if (raw === undefined) return undefined;
    const value = raw.trim() === "" ? defaultValue : Number(raw.trim());
    if (!Number.isFinite(value) || value < 0 || (!allowZero && value <= 0)) {
      ctx.ui.notify(
        `pi-recall: invalid ${title}; leave blank to use default ${defaultValue}`,
        "warning",
      );
      return null;
    }
    return Math.floor(value);
  };

  const runOffloadMenu = async (ctx: ExtensionContext): Promise<void> => {
    if (!ctx.hasUI) {
      ctx.ui.notify("pi-recall: interactive menu requires UI; use /recall-offload help", "warning");
      return;
    }
    const defaults = offloadDefaults();
    const choices = [
      "Dry-run with defaults",
      "Dry-run with custom values",
      "Apply with defaults",
      "Apply with custom values",
      "Help",
    ];
    const choice = await ctx.ui.select(
      `pi-recall offload (threshold=${defaults.thresholdChars}, keepTurns=${defaults.keepRecentTurns})`,
      choices,
    );
    if (!choice) return;
    if (choice === "Help") {
      ctx.ui.notify(offloadHelp(defaults), "info");
      return;
    }
    const options: OffloadOptions = {
      apply: choice.startsWith("Apply"),
      thresholdChars: defaults.thresholdChars,
      keepRecentTurns: defaults.keepRecentTurns,
    };
    if (choice.includes("custom")) {
      const threshold = await askNumber(ctx, "Offload threshold (chars)", defaults.thresholdChars, false);
      if (threshold === undefined || threshold === null) return;
      const keepTurns = await askNumber(ctx, "Keep recent turns", defaults.keepRecentTurns, true);
      if (keepTurns === undefined || keepTurns === null) return;
      options.thresholdChars = threshold;
      options.keepRecentTurns = keepTurns;
    }
    const checkpoint = computeCheckpoint(ctx, options);
    if (isEmptyCheckpoint(checkpoint)) {
      const noticeChanged = options.apply ? syncWindowTrimNotice(ctx, 0, 0) : false;
      ctx.ui.notify(
        noticeChanged
          ? "pi-recall: merged trim notices into one. Next request will rebuild its prompt prefix once."
          : nothingText(checkpoint, options),
        "info",
      );
      return;
    }
    if (!options.apply) {
      ctx.ui.notify(dryRunText(checkpoint, options), "info");
      return;
    }
    const ok = await ctx.ui.confirm(
      "Apply recall checkpoint?",
      `${dryRunText(checkpoint, options)}\n\nThis offloads/trims old context and rebuilds the prompt prefix once.`,
    );
    if (!ok) return;
    const result = await applySelection(checkpoint, options, ctx);
    ctx.ui.notify(appliedText(result), "info");
  };

  pi.registerCommand("recall-offload", {
    description:
      "Dry-run or apply an explicit checkpoint: offload old tool results and trim old tool/thinking turns; try /recall-offload help or menu",
    getArgumentCompletions: (argumentText) => {
      const defaults = offloadDefaults();
      const hasTrailingSpace = /\s$/.test(argumentText);
      const allTokens = argumentText.trim() === "" ? [] : argumentText.trim().split(/\s+/);
      const partial = hasTrailingSpace ? "" : allTokens[allTokens.length - 1] ?? "";
      const baseTokens = hasTrailingSpace ? allTokens : allTokens.slice(0, -1);
      const base = baseTokens.join(" ");
      const item = (text: string, label?: string, description?: string, trailingSpace = true) => ({
        value: `${base ? `${base} ` : ""}${text}${trailingSpace ? " " : ""}`,
        label: label ?? text,
        description,
      });
      const filter = (items: Array<{ text: string; label?: string; description?: string; trailingSpace?: boolean }>) =>
        items
          .filter((entry) => entry.text.startsWith(partial))
          .map((entry) => item(entry.text, entry.label, entry.description, entry.trailingSpace ?? true));

      const first = baseTokens[0];

      if (first && (first === "help" || first === "menu" || first === "-h" || first === "--help" || first === "?")) {
        return null;
      }
      if (baseTokens.length === 0) {
        return filter([
          { text: "help", description: "Show usage", trailingSpace: false },
          { text: "menu", description: "Interactive menu", trailingSpace: false },
          { text: "apply", description: "Apply checkpoint with defaults", trailingSpace: false },
          { text: "-a", description: "Apply flag" },
          { text: "-t", description: "Threshold flag (chars)" },
          { text: "-k", description: "Keep-turns flag (turns)" },
          { text: "-h", description: "Help flag", trailingSpace: false },
        ]);
      }
      if (first === "apply" || first === "-a" || first === "-t" || first === "--threshold" || first === "-k" || first === "--keep-turns") {
        return null;
      }
      if (first && /^\d+$/.test(first)) {
        if (baseTokens.length === 1) {
          return filter([
            { text: "apply", description: "Apply checkpoint with this threshold", trailingSpace: false },
            { text: "dry", description: "Dry-run only", trailingSpace: false },
          ]);
        }
        if (baseTokens.length === 2 && /^\d+$/.test(baseTokens[1])) {
          return filter([
            { text: "apply", description: "Apply checkpoint", trailingSpace: false },
            { text: "dry", description: "Dry-run only", trailingSpace: false },
          ]);
        }
        return null;
      }
      return null;
    },
    handler: async (args, ctx) => {
      try {
        const defaults = offloadDefaults();
        if (args.trim() === "menu" || args.trim() === "m") {
          await runOffloadMenu(ctx);
          return;
        }
        const options = parseOffloadArgs(args, defaults);
        if (options.help) {
          ctx.ui.notify(offloadHelp(defaults), "info");
          return;
        }
        const checkpoint = computeCheckpoint(ctx, options);
        if (isEmptyCheckpoint(checkpoint)) {
          const noticeChanged = options.apply ? syncWindowTrimNotice(ctx, 0, 0) : false;
          ctx.ui.notify(
            noticeChanged
              ? "pi-recall: merged trim notices into one. Next request will rebuild its prompt prefix once."
              : nothingText(checkpoint, options),
            "info",
          );
          return;
        }
        if (!options.apply) {
          ctx.ui.notify(dryRunText(checkpoint, options), "info");
          return;
        }
        const result = await applySelection(checkpoint, options, ctx);
        ctx.ui.notify(appliedText(result), "info");
      } catch (error) {
        notifyError(ctx, error);
      }
    },
  });

  pi.registerTool({
    name: "recall",
    label: "Recall",
    description:
      "Search/count history and captured content; read exact entries/records by id/cursor.",
    promptSnippet: "Search raw session history or get exact entries and captured content records",
    promptGuidelines: [
      "Use recall for earlier details missing from context or summary; do not answer from memory.",
    ],
    parameters: recallSchema,
    async execute(_toolCallId, params: Static<typeof recallSchema>, _signal, _onUpdate, ctx) {
      const sessionId = ctx.sessionManager.getSessionId();
      const sessionParam = params.session?.trim();
      if (params.action === "count") {
        const query = params.query?.trim();
        if (!query) throw new Error("recall action=count requires query");
        const scope = params.scope === "all" ? "all" : "current";
        const store = getStore(sessionId);
        let totalEntries = store.countEvents({
          query,
          sessionId,
          role: params.role,
        });
        let totalRecords = store.countRecords({
          query,
          sessionId,
          role: params.role,
          kind: params.kind,
          tool: params.tool,
        });
        const sessions: Array<{
          session: string;
          cwd: string | null;
          entries: number;
          records: number;
          source: "current" | "indexed" | "raw";
        }> = [];
        let scannedSessions = 0;
        let indexedSessions = 0;
        let rawSessionsRead = 0;
        let lazyQueuedCount = 0;

        if (scope === "current") {
          if (totalEntries + totalRecords > 0) {
            sessions.push({
              session: sessionId,
              cwd: null,
              entries: totalEntries,
              records: totalRecords,
              source: "current",
            });
          }
        } else {
          const rawSessions = discoverRawSessions();
          const currentInfo = rawSessions.find((item) => item.sessionId === sessionId);
          if (totalEntries + totalRecords > 0) {
            sessions.push({
              session: sessionId,
              cwd: currentInfo?.cwd ?? null,
              entries: totalEntries,
              records: totalRecords,
              source: "current",
            });
          }
          const targets = rawSessions.filter((item) => item.sessionId !== sessionId);
          scannedSessions = targets.length;
          for (const target of targets) {
            let usedIndex = false;
            if (config.crossSessionScan === "lazy" && isTargetIndexFresh(target)) {
              let targetStore: RecallStore | undefined;
              try {
                targetStore = new RecallStore(sessionDir(target.sessionId), { readOnly: true });
                const entryCount = targetStore.countEvents({
                  query,
                  sessionId: target.sessionId,
                  role: params.role,
                });
                const recordCount = targetStore.countRecords({
                  query,
                  sessionId: target.sessionId,
                  role: params.role,
                  kind: params.kind,
                  tool: params.tool,
                });
                if (entryCount + recordCount > 0) {
                  sessions.push({
                    session: target.sessionId,
                    cwd: target.cwd,
                    entries: entryCount,
                    records: recordCount,
                    source: "indexed",
                  });
                  totalEntries += entryCount;
                  totalRecords += recordCount;
                }
                indexedSessions++;
                usedIndex = true;
              } catch {
                usedIndex = false;
              } finally {
                targetStore?.close();
              }
            }
            if (!usedIndex && !params.kind && !params.tool) {
              const rawCount = countRawSession(target, query, { role: params.role });
              if (rawCount > 0) {
                sessions.push({
                  session: target.sessionId,
                  cwd: target.cwd,
                  entries: rawCount,
                  records: 0,
                  source: "raw",
                });
                totalEntries += rawCount;
              }
              rawSessionsRead++;
              if (config.crossSessionScan === "lazy" && enqueueLazyIndex(target)) {
                lazyQueuedCount++;
              }
            }
          }
        }

        sessions.sort(
          (a, b) =>
            b.entries + b.records - (a.entries + a.records) ||
            a.session.localeCompare(b.session),
        );
        const total = totalEntries + totalRecords;
        if (total === 0) {
          return {
            content: [{ type: "text", text: "No matching history entries or content records." }],
            details: {
              action: "count",
              totalEntries: 0,
              totalRecords: 0,
              total: 0,
              sessions: [],
              scope,
              scannedSessions,
              indexedSessions,
              rawSessions: rawSessionsRead,
              lazyQueued: lazyQueuedCount,
            },
          };
        }
        const scopeNote =
          scope === "all"
            ? ` (scope=all, sessions=${scannedSessions}, indexed=${indexedSessions}, ` +
              `raw=${rawSessionsRead}${lazyQueuedCount ? `, lazyQueued=${lazyQueuedCount}` : ""})`
            : "";
        const lines = sessions.map(
          (item) =>
            `- session=${item.session}${item.cwd ? ` cwd=${item.cwd}` : ""} ` +
            `entries=${item.entries} records=${item.records} source=${item.source}`,
        );
        const content =
          `Found ${total} match(es): ${totalEntries} entry, ${totalRecords} record ` +
          `across ${sessions.length} session(s)${scopeNote}.\n\n` +
          lines.join("\n");
        return {
          content: [{ type: "text", text: content }],
          details: {
            action: "count",
            totalEntries,
            totalRecords,
            total,
            sessions,
            scope,
            scannedSessions,
            indexedSessions,
            rawSessions: rawSessionsRead,
            lazyQueued: lazyQueuedCount,
          },
        };
      }

      if (params.action === "search") {
        const query = params.query?.trim();
        if (!query) {
          throw new Error("recall action=search requires query");
        }
        const scope = params.scope === "all" ? "all" : "current";
        const store = getStore(sessionId);
        const limit = Math.min(20, Math.max(1, Math.floor(params.limit ?? 5)));
        const events = store.search({
          query,
          sessionId,
          role: params.role,
          limit,
          maxChars: params.max_chars,
        });
        const records = store.searchRecords({
          query,
          sessionId,
          role: params.role,
          kind: params.kind,
          tool: params.tool,
          limit,
          maxChars: params.max_chars,
        });

        let scannedSessions = 0;
        let indexedSessions = 0;
        let rawSessionsRead = 0;
        let lazyQueuedCount = 0;
        if (scope === "all") {
          const rawSessions = discoverRawSessions();
          const currentInfo = rawSessions.find((item) => item.sessionId === sessionId);
          if (currentInfo) {
            for (const hit of events) {
              hit.source = "indexed";
              hit.cwd = currentInfo.cwd;
              hit.sessionFile = currentInfo.sessionFile;
            }
            for (const hit of records) hit.cwd = currentInfo.cwd;
          }
          const targets = rawSessions.filter((item) => item.sessionId !== sessionId);
          scannedSessions = targets.length;

          for (const target of targets) {
            let usedIndex = false;
            if (config.crossSessionScan === "lazy" && isTargetIndexFresh(target)) {
              let targetStore: RecallStore | undefined;
              try {
                targetStore = new RecallStore(sessionDir(target.sessionId), { readOnly: true });
                const targetEvents = targetStore.search({
                  query,
                  sessionId: target.sessionId,
                  role: params.role,
                  limit,
                  maxChars: params.max_chars,
                });
                const targetRecords = targetStore.searchRecords({
                  query,
                  sessionId: target.sessionId,
                  role: params.role,
                  kind: params.kind,
                  tool: params.tool,
                  limit,
                  maxChars: params.max_chars,
                });
                for (const hit of targetEvents) {
                  events.push({
                    ...hit,
                    source: "indexed",
                    cwd: target.cwd,
                    sessionFile: target.sessionFile,
                  });
                }
                for (const hit of targetRecords) {
                  records.push({ ...hit, source: "indexed", cwd: target.cwd });
                }
                indexedSessions++;
                usedIndex = true;
              } catch {
                usedIndex = false;
              } finally {
                targetStore?.close();
              }
            }
            if (!usedIndex && !params.kind && !params.tool) {
              const rawHits = searchRawSession(target, query, {
                role: params.role,
                limit,
                maxChars: params.max_chars,
              });
              events.push(...rawHits);
              rawSessionsRead++;
              if (config.crossSessionScan === "lazy" && enqueueLazyIndex(target)) {
                lazyQueuedCount++;
              }
            }
          }
        }

        const total = events.length + records.length;
        if (total === 0) {
          const text =
            scope === "all"
              ? "No matching history entries or content records in current or past sessions."
              : "No matching history entries or content records in this session.";
          return {
            content: [{ type: "text", text }],
            details: {
              results: [],
              records: [],
              totalEvents: 0,
              totalRecords: 0,
              scope,
              scannedSessions,
              indexedSessions,
              rawSessions: rawSessionsRead,
              lazyQueued: lazyQueuedCount,
            },
          };
        }
        const eventQuota = events.length > 0 && records.length > 0 ? Math.ceil(limit / 2) : limit;
        const takeEvents = events.slice(0, Math.min(events.length, eventQuota));
        const takeRecords = records.slice(0, Math.max(0, limit - takeEvents.length));
        const remaining = limit - takeEvents.length - takeRecords.length;
        if (remaining > 0 && takeEvents.length < events.length) {
          takeEvents.push(...events.slice(takeEvents.length, takeEvents.length + remaining));
        }
        const lines: string[] = [];
        let index = 1;
        for (const hit of takeEvents) {
          const tool = hit.toolName ? ` tool=${hit.toolName}` : "";
          const sessionPart =
            scope === "all"
              ? ` session=${hit.sessionId}${hit.source ? ` source=${hit.source}` : ""}`
              : "";
          lines.push(
            [
              `[${index++}] entry=${hit.entryId} seq=${hit.seq} ` +
                `time=${hit.timestamp ?? "-"} role=${hit.role}${tool}${sessionPart}`,
              hit.snippet,
            ].join("\n"),
          );
        }
        for (const hit of takeRecords) {
          const line = hit.matchLine ? ` line=${hit.matchLine}` : "";
          const source = hit.source ? ` source=${hit.source}` : "";
          const sessionPart = scope === "all" ? ` session=${hit.sessionId}${source}` : "";
          lines.push(
            [
              `[${index++}] record=${hit.recordId} kind=${hit.kind} ` +
                `tool=${hit.toolName} chars=${hit.chars} lines=${hit.lines}${line}${sessionPart}`,
              hit.snippet,
              `cursor=${hit.cursor}`,
            ].join("\n"),
          );
        }
        const scopeNote =
          scope === "all"
            ? ` (scope=all, sessions=${scannedSessions}, indexed=${indexedSessions}, ` +
              `raw=${rawSessionsRead}${lazyQueuedCount ? `, lazyQueued=${lazyQueuedCount}` : ""})`
            : "";
        const header =
          `Found ${events.length} entries, ${records.length} records${scopeNote}; ` +
          `showing ${takeEvents.length + takeRecords.length}.\n\n`;
        return {
          content: [{ type: "text", text: header + lines.join("\n\n") }],
          details: {
            results: takeEvents,
            records: takeRecords,
            totalEvents: events.length,
            totalRecords: records.length,
            scope,
            scannedSessions,
            indexedSessions,
            rawSessions: rawSessionsRead,
            lazyQueued: lazyQueuedCount,
          },
        };
      }

      if (params.action === "get") {
        const targetSessionId =
          sessionParam && sessionParam.length > 0 ? sessionParam : sessionId;
        const entryId = params.entry_id?.trim();
        if (entryId) {
          let rows;
          let rawSessionFile: string | null = null;
          if (targetSessionId !== sessionId) {
            const info = discoverRawSessions().find((item) => item.sessionId === targetSessionId);
            if (!info) throw new Error(`Raw session ${targetSessionId} was not found`);
            rawSessionFile = info.sessionFile;
            rows = readRawSessionEntry(info, entryId, params.before, params.after);
          } else {
            rows = getStore(sessionId).read({
              sessionId,
              entryId,
              before: params.before,
              after: params.after,
            });
            rawSessionFile = ctx.sessionManager.getSessionFile() ?? null;
          }
          if (params.include_thinking === true) {
            let rawText: string | undefined;
            if (targetSessionId === sessionId) {
              const original = ctx.sessionManager
                .getEntries()
                .find((entry: any) => entry?.type === "message" && entry?.id === entryId);
              if (original) rawText = entryToText(original, { includeThinking: true })?.text;
            }
            if (rawText === undefined && rawSessionFile && existsSync(rawSessionFile)) {
              rawText = readRawEntryTexts(rawSessionFile, [entryId], { includeThinking: true }).get(entryId);
            }
            if (rawText !== undefined) {
              rows = rows.map((row) =>
                row.entryId === entryId ? { ...row, text: rawText as string } : row,
              );
            }
          }
          const maxChars = Math.min(100000, Math.max(20, Math.floor(params.max_chars ?? 8000)));
          const rendered = rows
            .map((row) => {
              const tool = row.toolName ? ` tool=${row.toolName}` : "";
              return (
                `[entry=${row.entryId} seq=${row.seq} time=${row.timestamp ?? "-"} ` +
                `role=${row.role}${tool}]\n${row.text}`
              );
            })
            .join("\n\n");
          const result = truncateText(rendered, maxChars);
          return {
            content: [{ type: "text", text: result.text }],
            details: {
              entryIds: rows.map((row) => row.entryId),
              truncated: result.truncated,
              sessionId: targetSessionId,
            },
          };
        }
        const recordId = params.record_id?.trim();
        const cursor = params.cursor?.trim();
        if (!recordId && params.chunk_id === undefined && !cursor) {
          throw new Error(
            "recall action=get requires entry_id, record_id, chunk_id, or cursor",
          );
        }
        let readStore: RecallStore;
        let closeAfter = false;
        if (targetSessionId !== sessionId) {
          const dir = sessionDir(targetSessionId);
          if (!existsSync(join(dir, "index.sqlite"))) {
            throw new Error(`Session ${targetSessionId} has no recall index`);
          }
          readStore = new RecallStore(dir, { readOnly: true });
          closeAfter = true;
        } else {
          readStore = getStore(sessionId);
        }
        try {
          const result = readStore.readRecord({
            sessionId: targetSessionId,
            recordId,
            chunkId: params.chunk_id,
            cursor,
            maxChars: params.max_chars,
          });
          if (result.base64 !== undefined) {
            const header =
              `[record=${result.record.recordId} kind=${result.record.kind} ` +
              `mime=${result.record.mime} bytes=${result.record.bytes}]`;
            return {
              content: [
                { type: "text", text: header },
                {
                  type: "image" as const,
                  data: result.base64,
                  mimeType: result.mimeType ?? result.record.mime,
                },
              ],
              details: {
                recordId: result.record.recordId,
                kind: result.record.kind,
                mime: result.record.mime,
                chunkId: result.chunkId,
                sessionId: targetSessionId,
              },
            };
          }
          const chunkPart =
            result.record.chunkCount > 1
              ? `chunk=${result.chunkIndex + 1}/${result.record.chunkCount} `
              : "";
          const linePart = result.startLine > 1 ? `line=${result.startLine} ` : "";
          const header =
            `[record=${result.record.recordId} kind=${result.record.kind} ` +
            `tool=${result.record.toolName} ${chunkPart}${linePart}` +
            `chars=${result.record.chars} lines=${result.record.lines}` +
            (targetSessionId !== sessionId ? ` session=${targetSessionId}` : "") +
            `]`;
          const footer = result.nextCursor
            ? `\n\n... next_cursor=${result.nextCursor}`
            : "";
          return {
            content: [{ type: "text", text: `${header}\n${result.text ?? ""}${footer}` }],
            details: {
              recordId: result.record.recordId,
              chunkId: result.chunkId,
              chunkIndex: result.chunkIndex,
              truncated: result.truncated,
              nextCursor: result.nextCursor,
              sessionId: targetSessionId,
            },
          };
        } finally {
          if (closeAfter) readStore.close();
        }
      }

      throw new Error("recall requires action=search or action=get");
    },
  });
}
