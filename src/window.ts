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

const TRIM_MARKER = "[Previous tool calls/outputs omitted; use recall to search history.]";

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

  const assistants: Array<{ entryId: string; message: any }> = [];
  const toolResults: Array<{ entryId: string; assistantEntryId?: string }> = [];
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
        assistants.push({ entryId: currentAssistantId, message: visible });
      }
    } else if (sourceMessage.role === "toolResult") {
      const visible = Array.isArray(projected.messages) && projected.messages.length > 0;
      if (visible && typeof source.id === "string") {
        toolResults.push({ entryId: source.id, assistantEntryId: currentAssistantId });
      }
    } else if (sourceMessage.role === "user") {
      currentAssistantId = undefined;
    }
  }

  plan.keptTurns = Math.min(assistants.length, keep);
  const cutoff = assistants.length - keep;
  if (cutoff <= 0) return plan;

  for (let i = 0; i < cutoff; i++) {
    const item = assistants[i];
    plan.oldAssistantIds.add(item.entryId);
    const content = item.message.content;
    if (!Array.isArray(content)) continue;
    const hadThinking = content.some((block) => block?.type === "thinking");
    const hadToolCalls = content.some((block) => block?.type === "toolCall");
    if (!hadThinking && !hadToolCalls) continue;
    const kept = content.filter(
      (block) => block && block.type !== "thinking" && block.type !== "toolCall",
    );
    let replacement: { content: any[] } | null;
    if (hadToolCalls) {
      replacement = {
        content: [...kept, { type: "text", text: TRIM_MARKER }],
      };
    } else if (kept.length > 0) {
      replacement = { content: kept };
    } else {
      replacement = null;
    }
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
