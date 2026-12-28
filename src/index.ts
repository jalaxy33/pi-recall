/**
 * pi-recall: keep each session's raw history locally searchable and give the
 * model read-only retrieval tools. A compaction appends a small evidence index
 * with pointers to hidden entries; the default summary stays untouched.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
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
import {
  countRawSession,
  discoverRawSessions,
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
  keepRecent: number;
}

function parseOffloadArgs(
  args: string,
  defaults: OffloadDefaults,
): {
  apply: boolean;
  thresholdChars: number;
  keepRecent: number;
  help: boolean;
} {
  let apply = false;
  let help = false;
  let thresholdChars = defaults.thresholdChars;
  let keepRecent = defaults.keepRecent;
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
    } else if (token === "--threshold" || token === "-t" || token === "--keep-recent" || token === "-k") {
      const value = tokens[++i];
      if (value === undefined) throw new Error(`Missing value for ${token}`);
      const parsed = parseNumber(token, value);
      if (token === "--threshold" || token === "-t") {
        if (parsed <= 0) throw new Error(`Invalid ${token} value: ${value}`);
        thresholdChars = parsed;
      } else {
        keepRecent = parsed;
      }
    } else if (token.startsWith("--threshold=") || token.startsWith("-t=")) {
      const value = token.slice(token.indexOf("=") + 1);
      const parsed = parseNumber(token, value);
      if (parsed <= 0) throw new Error(`Invalid ${token} value: ${value}`);
      thresholdChars = parsed;
    } else if (token.startsWith("--keep-recent=") || token.startsWith("-k=")) {
      const value = token.slice(token.indexOf("=") + 1);
      keepRecent = parseNumber(token, value);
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
        keepRecent = Math.floor(number);
      } else {
        throw new Error(`Unexpected positional value: ${token}`);
      }
      positional++;
    }
  }
  return { apply, thresholdChars, keepRecent, help };
}

function offloadHelp(defaults: OffloadDefaults): string {
  return (
    `pi-recall /recall-offload\n` +
    `Usage: /recall-offload [threshold] [keepRecent] [apply|dry]\n` +
    `  threshold: chars (default ${defaults.thresholdChars}); keepRecent: count (default ${defaults.keepRecent})\n` +
    `Options: -t/--threshold N, -k/--keep-recent N, -a/--apply, -h/--help\n` +
    `Examples:\n` +
    `  /recall-offload              dry-run with defaults\n` +
    `  /recall-offload 12000 2      dry-run: threshold 12000, keep 2\n` +
    `  /recall-offload 12000 2 apply\n` +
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

  type OffloadOptions = { apply: boolean; thresholdChars: number; keepRecent: number };
  const offloadDefaults = () => ({
    thresholdChars: config.offloadThresholdChars > 0 ? config.offloadThresholdChars : 4000,
    keepRecent: config.offloadKeepRecent,
  });
  const computeSelection = (ctx: ExtensionContext, options: OffloadOptions) => {
    const projection = ctx.sessionManager.buildSessionProjection();
    return selectOldToolResults(projection.entries as any, {
      thresholdChars: options.thresholdChars,
      keepRecent: options.keepRecent,
    });
  };
  type Selection = ReturnType<typeof selectOldToolResults>;
  const nothingText = (selection: Selection, options: OffloadOptions) =>
    `pi-recall: nothing to offload (eligible=${selection.eligibleCount}, kept recent=${selection.keptRecent}, threshold=${options.thresholdChars} chars)`;
  const dryRunText = (selection: Selection, options: OffloadOptions) => {
    const estimateTokens = Math.round(selection.selectedChars / 3.5);
    const preview = selection.selected
      .slice(0, 5)
      .map((item) => `${item.entryId}(${item.toolName},${item.rawText.length})`)
      .join(", ");
    return (
      `pi-recall dry-run: would offload ${selection.selected.length} old tool result(s), ` +
      `~${selection.selectedChars} chars (~${estimateTokens} tokens); ` +
      `eligible=${selection.eligibleCount}, kept recent=${selection.keptRecent}. ` +
      `Entries: ${preview}${selection.selected.length > 5 ? ", ..." : ""}. ` +
      `Run /recall-offload ${options.thresholdChars} ${options.keepRecent} apply to replace them, ` +
      `or /recall-offload help for options.`
    );
  };
  const applySelection = async (
    selection: Selection,
    options: OffloadOptions,
    ctx: ExtensionContext,
  ): Promise<{ offloaded: number; savedChars: number }> => {
    const sessionId = ctx.sessionManager.getSessionId();
    const store = getStore(sessionId);
    const manager = ctx.sessionManager as unknown as {
      appendContextEdit?: (targetId: string, replacement: { content: any[] }) => string;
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
      manager.appendContextEdit(item.entryId, { content: capture.content as any[] });
      const descriptorChars = capture.content.reduce(
        (sum, block) => sum + (typeof block.text === "string" ? block.text.length : 0),
        0,
      );
      savedChars += Math.max(0, item.rawText.length - descriptorChars);
      offloaded++;
    }
    scheduleIndexing(ctx);
    return { offloaded, savedChars };
  };
  const appliedText = (result: { offloaded: number; savedChars: number }) =>
    `pi-recall: offloaded ${result.offloaded} old tool result(s), moved ~${result.savedChars} chars ` +
    `(~${Math.round(result.savedChars / 3.5)} tokens) out of the model context. ` +
    `Next request will rebuild its prompt prefix once.`;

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
      `pi-recall offload (threshold=${defaults.thresholdChars}, keepRecent=${defaults.keepRecent})`,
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
      keepRecent: defaults.keepRecent,
    };
    if (choice.includes("custom")) {
      const threshold = await askNumber(ctx, "Offload threshold (chars)", defaults.thresholdChars, false);
      if (threshold === undefined || threshold === null) return;
      const keepRecent = await askNumber(ctx, "Keep recent large outputs", defaults.keepRecent, true);
      if (keepRecent === undefined || keepRecent === null) return;
      options.thresholdChars = threshold;
      options.keepRecent = keepRecent;
    }
    const selection = computeSelection(ctx, options);
    if (selection.selected.length === 0) {
      ctx.ui.notify(nothingText(selection, options), "info");
      return;
    }
    if (!options.apply) {
      ctx.ui.notify(dryRunText(selection, options), "info");
      return;
    }
    const ok = await ctx.ui.confirm(
      "Apply recall offload?",
      `${dryRunText(selection, options)}\n\nThis replaces old entries with content pointers and rebuilds the prompt prefix once.`,
    );
    if (!ok) return;
    const result = await applySelection(selection, options, ctx);
    ctx.ui.notify(appliedText(result), "info");
  };

  pi.registerCommand("recall-offload", {
    description:
      "Dry-run or offload old large tool results to content records; try /recall-offload help or menu",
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

      const thresholdValues = [...new Set([defaults.thresholdChars, 8000, 12000, 16000])]
        .filter((value) => value > 0)
        .sort((a, b) => a - b);
      const keepValues = [...new Set([0, 2, 4, 8, defaults.keepRecent])].sort((a, b) => a - b);
      const first = baseTokens[0];

      if (first && (first === "help" || first === "menu" || first === "-h" || first === "--help" || first === "?")) {
        return null;
      }
      if (baseTokens.length === 0) {
        return filter([
          { text: "help", description: "Show usage and examples", trailingSpace: false },
          { text: "menu", description: "Interactive menu", trailingSpace: false },
          { text: "apply", description: "Apply offload with defaults", trailingSpace: false },
          ...thresholdValues.map((value) => ({
            text: String(value),
            description: value === defaults.thresholdChars ? "Default threshold (dry-run)" : "Dry-run threshold example",
          })),
          { text: "-a", description: "Apply flag" },
          { text: "-t", description: "Threshold flag (chars)" },
          { text: "-k", description: "Keep-recent flag (count)" },
          { text: "-h", description: "Help flag", trailingSpace: false },
        ]);
      }
      if (first === "apply" || first === "-a") {
        return filter(
          thresholdValues.map((value) => ({
            text: String(value),
            description: "Threshold (chars) then optional keepRecent",
          })),
        );
      }
      if (first === "-t" || first === "--threshold") {
        if (baseTokens.length === 1) {
          return filter(thresholdValues.map((value) => ({ text: String(value), description: "Threshold (chars)" })));
        }
        return null;
      }
      if (first === "-k" || first === "--keep-recent") {
        if (baseTokens.length === 1) {
          return filter(keepValues.map((value) => ({ text: String(value), description: "Keep recent large outputs" })));
        }
        return null;
      }
      if (first && /^\d+$/.test(first)) {
        if (baseTokens.length === 1) {
          return filter([
            ...keepValues.map((value) => ({
              text: String(value),
              description: value === defaults.keepRecent ? "Default keep recent" : "Keep recent large outputs",
            })),
            { text: "apply", description: "Apply offload with this threshold", trailingSpace: false },
          ]);
        }
        if (baseTokens.length === 2 && /^\d+$/.test(baseTokens[1])) {
          return filter([
            { text: "apply", description: "Apply offload", trailingSpace: false },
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
        const selection = computeSelection(ctx, options);
        if (selection.selected.length === 0) {
          ctx.ui.notify(nothingText(selection, options), "info");
          return;
        }
        if (!options.apply) {
          ctx.ui.notify(dryRunText(selection, options), "info");
          return;
        }
        const result = await applySelection(selection, options, ctx);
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
              `[${index++}] record=${hit.recordId} chunk_id=${hit.chunkId} kind=${hit.kind} ` +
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
          `Found ${events.length} entry result(s) and ${records.length} record result(s)${scopeNote}; ` +
          `showing ${takeEvents.length + takeRecords.length}. ` +
          `Use recall with action="get" with entry_id, record_id, chunk_id, or cursor.\n\n`;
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
          if (targetSessionId !== sessionId) {
            const info = discoverRawSessions().find((item) => item.sessionId === targetSessionId);
            if (!info) throw new Error(`Raw session ${targetSessionId} was not found`);
            rows = readRawSessionEntry(info, entryId, params.before, params.after);
          } else {
            rows = getStore(sessionId).read({
              sessionId,
              entryId,
              before: params.before,
              after: params.after,
            });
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
          const header =
            `[record=${result.record.recordId} kind=${result.record.kind} ` +
            `tool=${result.record.toolName} chunk_id=${result.chunkId} ` +
            `chunk=${result.chunkIndex + 1}/${result.record.chunkCount}` +
            (result.startLine > 0 ? ` line=${result.startLine}` : "") +
            ` chars=${result.record.chars} lines=${result.record.lines}` +
            (targetSessionId !== sessionId ? ` session=${targetSessionId}` : "") +
            `]`;
          const footer = result.nextCursor
            ? `\n\n[... truncated; next_cursor=${result.nextCursor}]`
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
