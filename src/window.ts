import { isDeepStrictEqual } from "node:util";

export interface ProjectedContextEntry {
  sourceEntry: any;
  messages: any[];
}

export interface WindowTrimEdit {
  targetId: string;
  replacement: { content: any[] } | null;
}

export interface WindowTrimPlan {
  edits: WindowTrimEdit[];
  oldAssistantIds: Set<string>;
  hiddenToolResultIds: Set<string>;
  assistantEdits: number;
  hiddenToolResults: number;
  trimmedTurns: number;
  keptTurns: number;
}

const LEGACY_TRIM_MARKER = "[Previous tool calls/outputs omitted; use recall to search history.]";
const TRIM_CLUE_PREFIX = "[trimmed: ";
const TRIM_CLUE_SUFFIX = "]";
const MAX_TRIM_CLUE_CHARS = 100;
const MAX_TRIM_CLUE_TOOLS = 4;
const MAX_CLUE_TOKENS = 3;
const PRIORITY_ARG_KEYS = [
  "command",
  "cmd",
  "path",
  "file_path",
  "filePath",
  "pattern",
  "query",
  "url",
  "glob",
  "description",
  "task",
  "prompt",
  "agent",
  "name",
];
const IGNORED_TOKENS = new Set(["true", "false", "null", "undefined"]);

function isLegacyTrimMarker(block: any): boolean {
  return block?.type === "text" && block.text === LEGACY_TRIM_MARKER;
}

function isBoilerplateTrimClue(block: any): boolean {
  return block?.type === "text" && typeof block.text === "string" && block.text.startsWith("[trimmed: codemode code");
}

function valueToText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(valueToText).filter(Boolean).join(" ");
  if (value && typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  if (value === null || value === undefined) return "";
  return String(value);
}

function meaningfulTokens(value: unknown, limit: number): string[] {
  const text = valueToText(value).slice(0, 500);
  const matches = text.match(/[\p{L}\p{N}_./\\:@#+=&~-]+/gu) ?? [];
  const tokens: string[] = [];
  for (const match of matches) {
    if (!/[\p{L}\p{N}]/u.test(match) || IGNORED_TOKENS.has(match.toLowerCase())) continue;
    const token = match.length > 28 ? `${match.slice(0, 27)}...` : match;
    if (!tokens.includes(token)) tokens.push(token);
    if (tokens.length >= limit) break;
  }
  return tokens;
}

const CODE_FILTER_TOKENS = new Set([
  "const", "let", "var", "await", "async", "return", "function", "new", "true", "false", "null", "undefined",
  "if", "else", "for", "of", "in", "try", "catch", "typeof", "import", "from", "code", "tools", "args", "result",
]);

function stringLiterals(code: string): string[] {
  const values: string[] = [];
  const re = /"([^"]{1,200})"|'([^']{1,200})'/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(code)) !== null) {
    const value = (match[1] ?? match[2] ?? "").trim();
    if (value) values.push(value);
    if (values.length >= 8) break;
  }
  return values;
}

function pathBasename(value: string): string | null {
  const normalized = value.split(String.fromCharCode(92)).join("/").split("?")[0].split("#")[0];
  if (!normalized.includes("/")) return null;
  const base = normalized.split("/").filter(Boolean).pop() ?? "";
  const tokens = meaningfulTokens(base, 1);
  return tokens[0] ?? null;
}

function codemodeTargetTokens(code: string): string[] {
  const toolNames: string[] = [];
  const toolRe = /tools[.]([A-Za-z_$][A-Za-z0-9_$]*)[(]/g;
  for (const match of code.matchAll(toolRe)) {
    const tool = match[1];
    if (!toolNames.includes(tool)) toolNames.push(tool);
    if (toolNames.length >= 2) break;
  }

  let target: string | null = null;
  for (const literal of stringLiterals(code)) {
    const trimmed = literal.trim();
    if (trimmed.includes("&&") || trimmed.startsWith("cd ")) {
      const last = trimmed.split("&&").pop()?.trim() ?? "";
      const tokens = meaningfulTokens(last, 3);
      const candidate = tokens[tokens.length - 1];
      if (candidate) {
        target = candidate;
        break;
      }
    }
    const base = pathBasename(trimmed);
    if (base) {
      target = base;
      break;
    }
    const tokens = meaningfulTokens(trimmed, 2).filter((token) => {
      const lower = token.toLowerCase();
      return token.length > 1 && !CODE_FILTER_TOKENS.has(lower);
    });
    if (tokens.length > 0) {
      target = tokens[0];
      break;
    }
  }

  const tokens = [...toolNames];
  if (target && !tokens.includes(target)) tokens.push(target);
  if (tokens.length === 0) {
    const fallback = meaningfulTokens(code, 6).filter((token) => {
      const lower = token.toLowerCase();
      return token.length > 1 && !CODE_FILTER_TOKENS.has(lower);
    });
    return fallback.slice(0, MAX_CLUE_TOKENS);
  }
  return tokens.slice(0, MAX_CLUE_TOKENS);
}

function toolCallClue(block: any): string | null {
  const name = typeof block?.name === "string" && block.name.trim() ? block.name.trim() : "tool";
  const args = block?.arguments;
  if (name === "codemode" && args && typeof args === "object" && !Array.isArray(args)) {
    const code = (args as Record<string, unknown>).code;
    if (typeof code === "string") {
      const tokens = codemodeTargetTokens(code);
      if (tokens.length > 0) return [name, ...tokens].join(" ");
    }
  }
  let tokens: string[] = [];
  if (args && typeof args === "object" && !Array.isArray(args)) {
    for (const key of PRIORITY_ARG_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(args, key)) continue;
      tokens = meaningfulTokens((args as Record<string, unknown>)[key], MAX_CLUE_TOKENS);
      if (tokens.length > 0) break;
    }
  }
  if (tokens.length === 0) tokens = meaningfulTokens(args, MAX_CLUE_TOKENS);
  return tokens.length > 0 ? `${name} ${tokens.join(" ")}` : name;
}

function firstTextContent(content: unknown): string {
  if (typeof content === "string") return content.slice(0, 400);
  if (!Array.isArray(content)) return "";
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string") {
      return block.text.slice(0, 400);
    }
  }
  return "";
}

function toolResultErrorClue(message: any): string | null {
  if (message?.isError !== true) return null;
  const name = typeof message.toolName === "string" && message.toolName.trim() ? message.toolName.trim() : "tool";
  const tokens = meaningfulTokens(firstTextContent(message.content).replace(/^\s*exit\s+code\s+\d+\s*/i, ""), 2);
  return tokens.length > 0 ? `${name} error: ${tokens.join(" ")}` : `${name} error`;
}

function formatTrimClue(clues: string[]): string | null {
  const unique = clues.filter((clue, index) => clue && clues.indexOf(clue) === index);
  if (unique.length === 0) return null;
  const bodyLimit = MAX_TRIM_CLUE_CHARS - TRIM_CLUE_PREFIX.length - TRIM_CLUE_SUFFIX.length;
  const parts = unique.slice(0, MAX_TRIM_CLUE_TOOLS);
  const remaining = unique.length - parts.length;
  let body = parts.join("; ");
  if (remaining > 0) body += `; +${remaining} more`;
  if (body.length > bodyLimit) {
    body = `${body.slice(0, Math.max(0, bodyLimit - 3)).trimEnd()}...`;
  }
  return `${TRIM_CLUE_PREFIX}${body}${TRIM_CLUE_SUFFIX}`;
}

/**
 * Collapse assistant thinking/tool calls and their tool results older than the
 * most recent `keepRecentTurns` assistant responses. User/assistant text is
 * preserved; tool results are hidden through context_edit rather than the raw
 * session entries being rewritten.
 */
export function planWindowTrim(
  projectionEntries: ProjectedContextEntry[],
  keepRecentTurns: number,
): WindowTrimPlan {
  const plan: WindowTrimPlan = {
    edits: [],
    oldAssistantIds: new Set<string>(),
    hiddenToolResultIds: new Set<string>(),
    assistantEdits: 0,
    hiddenToolResults: 0,
    trimmedTurns: 0,
    keptTurns: 0,
  };
  const keep = Math.max(0, Math.floor(keepRecentTurns));
  if (keep === 0) return plan;

  const assistants: Array<{ entryId: string; message: any; sourceMessage: any }> = [];
  const toolResults: Array<{ entryId: string; assistantEntryId?: string; message: any }> = [];
  let currentAssistantId: string | undefined;

  for (const projected of projectionEntries) {
    const source = projected.sourceEntry;
    if (!source || source.type !== "message") continue;
    const sourceMessage = source.message;
    if (!sourceMessage) continue;
    if (sourceMessage.role === "assistant") {
      currentAssistantId = typeof source.id === "string" ? source.id : undefined;
      const visible = Array.isArray(projected.messages)
        ? projected.messages.find((message) => message?.role === "assistant")
        : undefined;
      if (visible && currentAssistantId) {
        assistants.push({ entryId: currentAssistantId, message: visible, sourceMessage });
      }
    } else if (sourceMessage.role === "toolResult") {
      const visible = Array.isArray(projected.messages) && projected.messages.length > 0;
      if (visible && typeof source.id === "string") {
        toolResults.push({ entryId: source.id, assistantEntryId: currentAssistantId, message: sourceMessage });
      }
    } else if (sourceMessage.role === "user") {
      currentAssistantId = undefined;
    }
  }

  const errorCluesByAssistant = new Map<string, string[]>();
  for (const item of toolResults) {
    if (!item.assistantEntryId) continue;
    const clue = toolResultErrorClue(item.message);
    if (!clue) continue;
    const clues = errorCluesByAssistant.get(item.assistantEntryId) ?? [];
    clues.push(clue);
    errorCluesByAssistant.set(item.assistantEntryId, clues);
  }

  plan.keptTurns = Math.min(assistants.length, keep);
  const cutoff = assistants.length - keep;
  if (cutoff <= 0) return plan;

  for (let i = 0; i < cutoff; i++) {
    const item = assistants[i];
    plan.oldAssistantIds.add(item.entryId);
    const content = item.message.content;
    if (!Array.isArray(content)) continue;
    const hadBoilerplateClue = content.some(isBoilerplateTrimClue);
    const sourceContent = Array.isArray(item.sourceMessage?.content) ? item.sourceMessage.content : [];
    const toolCallBlocks: any[] = hadBoilerplateClue && !content.some((block) => block?.type === "toolCall")
      ? sourceContent.filter((block: any) => block?.type === "toolCall")
      : content.filter((block) => block?.type === "toolCall");
    const hadThinking = content.some((block) => block?.type === "thinking");
    const hadToolCalls = toolCallBlocks.length > 0;
    const hadLegacyMarker = content.some(isLegacyTrimMarker);
    if (!hadThinking && !hadToolCalls && !hadLegacyMarker && !hadBoilerplateClue) continue;
    const kept = content.filter(
      (block) =>
        block &&
        block.type !== "thinking" &&
        block.type !== "toolCall" &&
        !isLegacyTrimMarker(block) &&
        !isBoilerplateTrimClue(block),
    );
    const clues = [
      ...toolCallBlocks.map((block) => toolCallClue(block)).filter((clue): clue is string => Boolean(clue)),
      ...(errorCluesByAssistant.get(item.entryId) ?? []),
    ];
    const clue = formatTrimClue(clues);
    const replacementContent = clue ? [...kept, { type: "text", text: clue }] : kept;
    const replacement = replacementContent.length > 0 ? { content: replacementContent } : null;
    if (replacement !== null && isDeepStrictEqual(replacement.content, content)) continue;
    plan.edits.push({ targetId: item.entryId, replacement });
    plan.assistantEdits++;
    plan.trimmedTurns++;
  }

  for (const item of toolResults) {
    if (!item.assistantEntryId || !plan.oldAssistantIds.has(item.assistantEntryId)) continue;
    plan.edits.push({ targetId: item.entryId, replacement: null });
    plan.hiddenToolResultIds.add(item.entryId);
    plan.hiddenToolResults++;
    if (plan.trimmedTurns === 0) plan.trimmedTurns = cutoff;
  }

  // If old assistants had no thinking/tool calls, there may still be tool results
  // associated with them; count the trimmed assistant turns for reporting.
  if (plan.trimmedTurns === 0) plan.trimmedTurns = cutoff;
  return plan;
}
