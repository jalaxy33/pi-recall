export interface ProjectedEntryLike {
  sourceEntry: any;
  messages: any[];
}

export interface OldOffloadCandidate {
  entryId: string;
  toolName: string;
  toolCallId: string;
  rawText: string;
  content: any[];
  details: unknown;
}

export interface OldOffloadSelection {
  selected: OldOffloadCandidate[];
  eligibleCount: number;
  keptRecent: number;
  selectedChars: number;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const block = raw as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n\n");
}

export function selectOldToolResults(
  projectionEntries: ProjectedEntryLike[],
  options: { thresholdChars: number; keepRecent: number },
): OldOffloadSelection {
  const threshold = Math.max(1000, Math.floor(options.thresholdChars));
  const keepRecent = Math.max(0, Math.floor(options.keepRecent));
  const candidates: OldOffloadCandidate[] = [];

  for (const projected of projectionEntries) {
    const source = projected.sourceEntry;
    if (!source || source.type !== "message") continue;
    const message = source.message;
    if (!message || message.role !== "toolResult") continue;
    const visible = projected.messages.find((item) => item?.role === "toolResult");
    if (!visible) continue;
    const rawText = contentText(message.content);
    if (rawText.length <= threshold) continue;
    const visibleText = contentText(visible.content);
    if (visibleText.startsWith("<recall-record ") || visibleText !== rawText) continue;
    const toolName = typeof message.toolName === "string" ? message.toolName : "tool";
    const toolCallId =
      typeof message.toolCallId === "string" && message.toolCallId ? message.toolCallId : source.id;
    candidates.push({
      entryId: source.id,
      toolName,
      toolCallId,
      rawText,
      content: Array.isArray(message.content) ? message.content : [{ type: "text", text: rawText }],
      details: message.details,
    });
  }

  const keptRecent = Math.min(keepRecent, candidates.length);
  const selected = candidates.slice(0, candidates.length - keptRecent);
  return {
    selected,
    eligibleCount: candidates.length,
    keptRecent,
    selectedChars: selected.reduce((sum, item) => sum + item.rawText.length, 0),
  };
}
