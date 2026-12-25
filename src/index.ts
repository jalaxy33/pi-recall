/**
 * pi-recall: keep each session's raw history locally searchable and give the
 * model read-only retrieval tools. A compaction appends a small evidence index
 * with pointers to hidden entries; the default summary stays untouched.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

import { extractArtifactDescriptors } from "./artifact-rebuild.ts";
import { offloadToolResult, type ContentBlockLike } from "./artifacts.ts";
import { buildCompactionEvidence } from "./compaction-index.ts";
import { loadRecallConfig } from "./config.ts";
import { selectOldToolResults } from "./offload-old.ts";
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

function defaultDbPath(sessionId: string): string {
  return join(recallBaseDir(), `${sessionFileName(sessionId)}.sqlite`);
}

function sessionArtifactsDir(sessionId: string): string {
  return join(recallBaseDir(), sessionFileName(sessionId), "artifacts");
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
  action: Type.Union([Type.Literal("search"), Type.Literal("get")], {
    description: "search: find entries/artifacts; get: read one entry by entry_id.",
  }),
  query: Type.Optional(
    Type.String({
      description: "search: 1-3 distinctive keywords or a short phrase.",
    }),
  ),
  entry_id: Type.Optional(
    Type.String({
      description: "get: entry ID from action=search.",
    }),
  ),
  role: Type.Optional(
    Type.String({
      description: "search: optional role filter, e.g. user, assistant, toolResult.",
    }),
  ),
  limit: Type.Optional(
    Type.Number({
      description: "search: max results 1-20, default 5.",
    }),
  ),
  before: Type.Optional(
    Type.Number({
      description: "get: neighbor entries before target, max 5.",
    }),
  ),
  after: Type.Optional(
    Type.Number({
      description: "get: neighbor entries after target, max 5.",
    }),
  ),
  max_chars: Type.Optional(
    Type.Number({
      description: "search: snippet max (default 600); get: total max (default 8000).",
    }),
  ),
});

export default function recall(pi: ExtensionAPI) {
  const config = loadRecallConfig();
  let store: RecallStore | undefined;
  let storeSessionId: string | undefined;
  let lastError = "";

  const getStore = (sessionId: string): RecallStore => {
    if (store && storeSessionId !== sessionId) {
      store.close();
      store = undefined;
      storeSessionId = undefined;
    }
    if (!store) {
      store = new RecallStore(defaultDbPath(sessionId));
      storeSessionId = sessionId;
    }
    return store;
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

  const restoreArtifacts = async (ctx: ExtensionContext): Promise<void> => {
    try {
      const sessionId = ctx.sessionManager.getSessionId();
      const descriptors = extractArtifactDescriptors(ctx.sessionManager.getEntries());
      if (descriptors.length === 0) return;
      const current = getStore(sessionId);
      for (const descriptor of descriptors) {
        if (current.hasArtifact(sessionId, descriptor.artifactId)) continue;
        try {
          const text = await readFile(descriptor.path, "utf8");
          const sha256 = createHash("sha256").update(text).digest("hex");
          if (descriptor.sha256 && descriptor.sha256 !== sha256) continue;
          current.insertArtifact({
            artifactId: descriptor.artifactId,
            sessionId,
            toolCallId: descriptor.toolCallId,
            toolName: descriptor.toolName,
            path: descriptor.path,
            chars: text.length,
            lines: descriptor.lines ?? text.split(/\r?\n/).length,
            sha256: descriptor.sha256 ?? sha256,
            createdAt: descriptor.createdAt ?? new Date().toISOString(),
            text,
          });
        } catch {
          // Missing or unreadable artifact file: leave it out of the FTS index.
        }
      }
    } catch (error) {
      notifyError(ctx, error);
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

  pi.on("session_start", async (_event, ctx) => {
    syncSession(ctx);
    await restoreArtifacts(ctx);
  });

  pi.on("turn_end", async (_event, ctx) => {
    syncSession(ctx);
  });

  pi.on("session_compact", async (event, ctx) => {
    syncSession(ctx);
    appendCompactionIndex(event, ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    syncSession(ctx);
  });

  pi.on("tool_result", async (event, ctx) => {
    // Offloading a nested call would change what a codemode script sees.
    if (event.parentToolCallId) return;
    const thresholdChars = config.offloadThresholdChars;
    if (thresholdChars <= 0) return;
    try {
      const sessionId = ctx.sessionManager.getSessionId();
      const result = await offloadToolResult({
        sessionId,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        input: event.input,
        content: event.content as ContentBlockLike[],
        details: event.details,
        thresholdChars,
        artifactsDir: sessionArtifactsDir(sessionId),
      });
      if (!result) return;
      getStore(sessionId).insertArtifact({
        artifactId: result.artifactId,
        sessionId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        path: result.artifactPath,
        chars: result.chars,
        lines: result.lines,
        sha256: result.sha256,
        createdAt: new Date().toISOString(),
        text: result.text,
      });
      return {
        content: result.content as typeof event.content,
        details: result.details,
        ...(event.structuredContent !== undefined
          ? { structuredContent: event.structuredContent }
          : {}),
      };
    } catch (error) {
      notifyError(ctx, error);
      return;
    }
  });

  pi.on("session_shutdown", async () => {
    store?.close();
    store = undefined;
    storeSessionId = undefined;
  });

  type OffloadOptions = { apply: boolean; thresholdChars: number; keepRecent: number };
  const offloadDefaults = () => ({
    thresholdChars: config.offloadThresholdChars > 0 ? config.offloadThresholdChars : 8000,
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
      const result = await offloadToolResult({
        sessionId,
        toolName: item.toolName,
        toolCallId: item.toolCallId,
        content: item.content as ContentBlockLike[],
        details: item.details,
        thresholdChars: options.thresholdChars,
        artifactsDir: sessionArtifactsDir(sessionId),
      });
      if (!result) continue;
      store.insertArtifact({
        artifactId: result.artifactId,
        sessionId,
        toolCallId: item.toolCallId,
        toolName: item.toolName,
        path: result.artifactPath,
        chars: result.chars,
        lines: result.lines,
        sha256: result.sha256,
        createdAt: new Date().toISOString(),
        text: result.text,
      });
      manager.appendContextEdit(item.entryId, { content: result.content as any[] });
      const descriptorChars = result.content.reduce(
        (sum, block) => sum + (typeof block.text === "string" ? block.text.length : 0),
        0,
      );
      savedChars += Math.max(0, item.rawText.length - descriptorChars);
      offloaded++;
    }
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
      `${dryRunText(selection, options)}\n\nThis replaces old entries with artifact pointers and rebuilds the prompt prefix once.`,
    );
    if (!ok) return;
    const result = await applySelection(selection, options, ctx);
    ctx.ui.notify(appliedText(result), "info");
  };

  pi.registerCommand("recall-offload", {
    description:
      "Dry-run or offload old large tool results to artifacts; try /recall-offload help or menu",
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
      "Search this session's raw history and offloaded artifacts (action=search), including entries hidden by compaction, or read an exact entry by entry_id (action=get). For artifact path hits use the built-in read tool.",
    promptSnippet: "Search session history or get an exact entry by id",
    promptGuidelines: [
      "Use recall for earlier details missing from context or summary; do not answer from memory.",
    ],
    parameters: recallSchema,
    async execute(_toolCallId, params: Static<typeof recallSchema>, _signal, _onUpdate, ctx) {
      const sessionId = ctx.sessionManager.getSessionId();
      if (params.action === "search") {
        const query = params.query?.trim();
        if (!query) {
          throw new Error("recall action=search requires query");
        }
        const store = getStore(sessionId);
        const limit = Math.min(20, Math.max(1, Math.floor(params.limit ?? 5)));
        const events = store.search({
          query,
          sessionId,
          role: params.role,
          limit,
          maxChars: params.max_chars,
        });
        const artifacts = store.searchArtifacts({
          query,
          sessionId,
          role: params.role,
          limit,
          maxChars: params.max_chars,
        });
        const total = events.length + artifacts.length;
        if (total === 0) {
          return {
            content: [{ type: "text", text: "No matching history entries in this session." }],
            details: { results: [], artifacts: [], totalEvents: 0, totalArtifacts: 0 },
          };
        }
        // Keep artifact hits visible when both entries and artifacts match.
        const eventQuota = events.length > 0 && artifacts.length > 0 ? Math.ceil(limit / 2) : limit;
        const takeEvents = events.slice(0, Math.min(events.length, eventQuota));
        const takeArtifacts = artifacts.slice(0, Math.max(0, limit - takeEvents.length));
        const remaining = limit - takeEvents.length - takeArtifacts.length;
        if (remaining > 0 && takeEvents.length < events.length) {
          takeEvents.push(...events.slice(takeEvents.length, takeEvents.length + remaining));
        }
        const lines: string[] = [];
        let index = 1;
        for (const hit of takeEvents) {
          const tool = hit.toolName ? ` tool=${hit.toolName}` : "";
          lines.push(
            [
              `[${index++}] entry=${hit.entryId} seq=${hit.seq} ` +
                `time=${hit.timestamp ?? "-"} role=${hit.role}${tool}`,
              hit.snippet,
            ].join("\n"),
          );
        }
        for (const hit of takeArtifacts) {
          const line = hit.matchLine ? ` line=${hit.matchLine}` : "";
          lines.push(
            [
              `[${index++}] artifact=${hit.artifactId} tool=${hit.toolName} path=${hit.path} ` +
                `chars=${hit.chars} lines=${hit.lines}${line}`,
              hit.snippet,
              `Use read({path, offset, limit}) for exact artifact lines.`,
            ].join("\n"),
          );
        }
        const header =
          `Found ${events.length} entry result(s) and ${artifacts.length} artifact result(s); ` +
          `showing ${takeEvents.length + takeArtifacts.length}. ` +
          `Use recall with action="get" for entry_id or read for artifact path.\n\n`;
        return {
          content: [{ type: "text", text: header + lines.join("\n\n") }],
          details: {
            results: takeEvents,
            artifacts: takeArtifacts,
            totalEvents: events.length,
            totalArtifacts: artifacts.length,
          },
        };
      }

      if (params.action === "get") {
        const entryId = params.entry_id?.trim();
        if (!entryId) {
          throw new Error("recall action=get requires entry_id");
        }
        const rows = getStore(sessionId).read({
          sessionId,
          entryId,
          before: params.before,
          after: params.after,
        });
        const maxChars = Math.min(20000, Math.max(20, Math.floor(params.max_chars ?? 8000)));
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
          },
        };
      }

      throw new Error("recall requires action=search or action=get");
    },
  });
}
