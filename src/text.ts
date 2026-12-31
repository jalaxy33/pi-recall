/**
 * Turn a persisted session entry into searchable text without depending on the
 * Pi runtime. Keep the original wording; retrieval must be able to quote it.
 */
export interface EntryText {
  role: string;
  kind: string;
  toolName: string | null;
  text: string;
}

type RecordValue = Record<string, unknown>;

function asRecord(value: unknown): RecordValue | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
}

function textBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const raw of content) {
    const block = asRecord(raw);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "image") {
      const mime = typeof block.mimeType === "string" ? `: ${block.mimeType}` : "";
      parts.push(`[image${mime}]`);
    }
  }
  return parts.join("\n");
}

function thinkingBlocks(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const raw of content) {
    const block = asRecord(raw);
    if (!block || block.type !== "thinking") continue;
    if (typeof block.thinking === "string" && block.thinking.trim()) parts.push(block.thinking);
  }
  return parts.join("\n");
}

function toolCallsText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const calls: string[] = [];
  for (const raw of content) {
    const block = asRecord(raw);
    if (!block || block.type !== "toolCall" || typeof block.name !== "string") continue;
    let args = "";
    if (block.arguments && typeof block.arguments === "object") {
      try {
        args = JSON.stringify(block.arguments);
      } catch {
        args = "[unserializable arguments]";
      }
    }
    calls.push(`${block.name}(${args})`);
  }
  return calls.join("; ");
}

function messageText(message: RecordValue, includeThinking = false): EntryText | null {
  const role = typeof message.role === "string" ? message.role : "unknown";
  const kind = "message";
  if (role === "system") {
    // The system prompt is replayed as a checkpoint and is not conversation memory.
    return null;
  }
  if (role === "user") {
    return { role, kind, toolName: null, text: `[User]\n${textBlocks(message.content)}` };
  }
  if (role === "assistant") {
    const thinking = includeThinking ? thinkingBlocks(message.content) : "";
    const text = textBlocks(message.content);
    const calls = toolCallsText(message.content);
    const parts: string[] = [];
    if (thinking) parts.push(`[Assistant thinking]\n${thinking}`);
    if (text) parts.push(`[Assistant]\n${text}`);
    if (calls) parts.push(`[Assistant tool calls]\n${calls}`);
    return { role, kind, toolName: null, text: parts.join("\n\n") };
  }
  if (role === "toolResult") {
    const toolName = typeof message.toolName === "string" ? message.toolName : "unknown";
    const label = message.isError === true ? "Tool error" : "Tool result";
    return {
      role,
      kind,
      toolName,
      text: `[${label}: ${toolName}]\n${textBlocks(message.content)}`,
    };
  }
  if (role === "bashExecution") {
    const command = typeof message.command === "string" ? message.command : "";
    const output = typeof message.output === "string" ? message.output : "";
    const parts = [`[Bash command]\n${command}`];
    if (output) parts.push(`[Bash output]\n${output}`);
    if (typeof message.exitCode === "number") parts.push(`[Exit code: ${message.exitCode}]`);
    if (message.cancelled === true) parts.push("[Command cancelled]");
    if (message.truncated === true) parts.push("[Output truncated]");
    return { role, kind, toolName: "bash", text: parts.join("\n\n") };
  }
  if (role === "custom") {
    const customType = typeof message.customType === "string" ? message.customType : "custom";
    return {
      role,
      kind,
      toolName: null,
      text: `[Custom: ${customType}]\n${textBlocks(message.content)}`,
    };
  }
  if (role === "branchSummary" || role === "compactionSummary") {
    const summary = typeof message.summary === "string" ? message.summary : "";
    const label = role === "branchSummary" ? "Branch summary" : "Compaction summary";
    return { role, kind, toolName: null, text: `[${label}]\n${summary}` };
  }
  return null;
}

export function entryToText(
  entry: unknown,
  options: { includeThinking?: boolean } = {},
): EntryText | null {
  const record = asRecord(entry);
  if (!record || typeof record.type !== "string") return null;
  const type = record.type;

  if (type === "message") {
    const message = asRecord(record.message);
    if (!message) return null;
    const result = messageText(message, Boolean(options.includeThinking));
    if (!result) return null;
    return result.text.trim() ? { ...result, text: result.text.trim() } : null;
  }

  if (type === "custom_message") {
    const customType = typeof record.customType === "string" ? record.customType : "custom";
    const text = textBlocks(record.content);
    return {
      role: "custom",
      kind: type,
      toolName: null,
      text: `[Custom message: ${customType}]\n${text}`.trim(),
    };
  }

  if (type === "branch_summary") {
    const summary = typeof record.summary === "string" ? record.summary : "";
    return {
      role: "branchSummary",
      kind: type,
      toolName: null,
      text: `[Branch summary]\n${summary}`.trim(),
    };
  }

  if (type === "compaction") {
    const summary = typeof record.summary === "string" ? record.summary : "";
    return {
      role: "compaction",
      kind: type,
      toolName: null,
      text: `[Compaction summary]\n${summary}`.trim(),
    };
  }

  if (type === "context_edit") {
    const targetId = typeof record.targetId === "string" ? record.targetId : "unknown";
    const replacement = record.replacement;
    if (replacement === null) {
      return {
        role: "contextEdit",
        kind: type,
        toolName: null,
        text: `[Context edit]\nomitted entry ${targetId}`,
      };
    }
    const replacementRecord = asRecord(replacement);
    const content = textBlocks(replacementRecord?.content);
    return {
      role: "contextEdit",
      kind: type,
      toolName: null,
      text: `[Context edit]\nreplaced entry ${targetId}:\n${content}`.trim(),
    };
  }

  // label, session_info, model_change, thinking_level_change, usage, custom state:
  // none of them are conversation content worth searching.
  return null;
}
