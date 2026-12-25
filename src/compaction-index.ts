import { entryToText } from "./text.ts";

type Entry = Record<string, any>;

export interface CompactionEvidence {
  text: string;
  omittedCount: number;
  firstEntryId: string | null;
  lastEntryId: string | null;
  userMessageCount: number;
  userMessagesIncluded: number;
}

export interface CompactionIndexOptions {
  maxUserMessages?: number;
  maxSnippetChars?: number;
  maxChars?: number;
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function findIndex(entries: Entry[], id: string | undefined): number {
  if (!id) return -1;
  return entries.findIndex((entry) => entry.id === id);
}

function userText(entry: Entry): string | null {
  if (entry.type !== "message") return null;
  const message = entry.message;
  if (!message || typeof message !== "object" || message.role !== "user") return null;
  const extracted = entryToText(entry);
  if (!extracted) return null;
  const withoutLabel = extracted.text.replace(/^\[User\]\s*/, "");
  const text = normalize(withoutLabel);
  return text || null;
}

/**
 * Build a compact, deterministic index of the raw entries hidden by a
 * compaction. Default summary generation stays untouched; this only gives the
 * model entry pointers and recent user messages to recover exact history.
 */
export function buildCompactionEvidence(
  branchEntries: Entry[],
  compactionEntry: Entry,
  options: CompactionIndexOptions = {},
): CompactionEvidence | null {
  const maxUserMessages = Math.max(1, Math.floor(options.maxUserMessages ?? 25));
  const maxSnippetChars = Math.max(40, Math.floor(options.maxSnippetChars ?? 180));
  const maxChars = Math.max(400, Math.floor(options.maxChars ?? 6000));

  const compactionIndex = findIndex(branchEntries, compactionEntry.id);
  if (compactionIndex < 0) return null;

  const beforeCompaction = branchEntries.slice(0, compactionIndex);
  const previousCompactions = beforeCompaction.filter((entry) => entry.type === "compaction");
  const previous = previousCompactions[previousCompactions.length - 1];
  let baseIndex = 0;
  if (previous) {
    const keptIndex = findIndex(beforeCompaction, previous.firstKeptEntryId);
    baseIndex = keptIndex >= 0 ? keptIndex : findIndex(beforeCompaction, previous.id) + 1;
  }

  const firstKeptIndex = findIndex(beforeCompaction, compactionEntry.firstKeptEntryId);
  const endIndex = firstKeptIndex >= 0 ? firstKeptIndex : beforeCompaction.length;
  const omitted = beforeCompaction.slice(Math.min(baseIndex, endIndex), endIndex);
  if (omitted.length === 0) return null;

  const allUserMessages = omitted
    .map((entry) => ({ entry, text: userText(entry) }))
    .filter((item): item is { entry: Entry; text: string } => item.text !== null);
  const recentUserMessages = allUserMessages.slice(-maxUserMessages);

  const first = omitted[0];
  const last = omitted[omitted.length - 1];
  const header =
    `<recall-compaction-index>\n` +
    `Compaction hid ${omitted.length} earlier raw entries ` +
    `(from entry ${first.id}${first.timestamp ? ` at ${first.timestamp}` : ""} ` +
    `to entry ${last.id}${last.timestamp ? ` at ${last.timestamp}` : ""}).\n` +
    `Original history remains searchable with recall (action="search") and readable with recall (action="get"); ` +
    `use those tools for exact text before relying on the summary.\n`;
  const footer =
    recentUserMessages.length > 0
      ? `</recall-compaction-index>`
      : `No user messages in the hidden span.\n</recall-compaction-index>`;

  let body = "";
  let included = 0;
  if (recentUserMessages.length > 0) {
    const lines: string[] = [];
    for (const item of recentUserMessages) {
      const timestamp = item.entry.timestamp ? ` time=${item.entry.timestamp}` : "";
      const line = `- entry=${item.entry.id}${timestamp}: ${truncate(item.text, maxSnippetChars)}`;
      const candidateBody = `Recent user messages in the hidden span:\n${[...lines, line].join("\n")}\n`;
      if (header.length + candidateBody.length + footer.length > maxChars) break;
      lines.push(line);
      included++;
      body = candidateBody;
    }
    if (lines.length === 0) {
      body = 'Recent user messages omitted to keep this index small; search raw history with recall (action="search").\n';
    }
  }

  return {
    text: `${header}${body}${footer}`,
    omittedCount: omitted.length,
    firstEntryId: first.id ?? null,
    lastEntryId: last.id ?? null,
    userMessageCount: allUserMessages.length,
    userMessagesIncluded: included,
  };
}
