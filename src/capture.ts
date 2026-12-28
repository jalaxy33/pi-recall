import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { analyzeFileContent } from "./content.ts";

export interface ContentBlockLike {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface CapturePart {
  recordId: string;
  kind: "spill" | "tool_result" | "image" | "structured";
  mime: string;
  searchable: boolean;
  data?: Buffer;
  filePath?: string;
  chars: number;
  lines: number;
  bytes: number;
  sha256: string;
  sourcePath?: string;
}

export interface CaptureRecordSummary {
  id: string;
  kind: CapturePart["kind"];
  mime: string;
  searchable: boolean;
  chars: number;
  lines: number;
  bytes: number;
  sha256: string;
  sourcePath?: string;
}

export interface CaptureOptions {
  sessionId: string;
  toolName: string;
  toolCallId: string;
  input?: Record<string, unknown>;
  content: ContentBlockLike[];
  details?: unknown;
  structuredContent?: unknown;
  thresholdChars: number;
}

export interface CaptureResult {
  records: CapturePart[];
  summaries: CaptureRecordSummary[];
  primaryRecordId: string;
  descriptor: string;
  content: ContentBlockLike[];
  details: Record<string, unknown>;
  replaceContent: boolean;
  textChars: number;
  lines: number;
  source: "spill" | "tool_result";
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function countLines(buf: Buffer): number {
  if (buf.length === 0) return 0;
  let count = 0;
  for (const byte of buf) if (byte === 0x0a) count++;
  return count + (buf[buf.length - 1] === 0x0a ? 0 : 1);
}

function isLikelyText(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  let control = 0;
  for (const byte of sample) {
    if (byte === 0) return false;
    if (byte < 9 || (byte > 13 && byte < 32)) control++;
  }
  return control === 0;
}

function isLikelyTextFile(filePath: string): boolean {
  const fd = openSync(filePath, "r");
  try {
    const sample = Buffer.alloc(8192);
    const n = readSync(fd, sample, 0, sample.length, 0);
    return isLikelyText(sample.subarray(0, Math.max(0, n)));
  } finally {
    closeSync(fd);
  }
}

function recordIdFor(sessionId: string, toolCallId: string, kind: string, index: number): string {
  const hash = createHash("sha256")
    .update(`${sessionId}\0${toolCallId}\0${kind}\0${index}`)
    .digest("hex")
    .slice(0, 16);
  return `rec_${hash}`;
}

function makeBufferPart(
  sessionId: string,
  toolCallId: string,
  kind: CapturePart["kind"],
  index: number,
  mime: string,
  data: Buffer,
  options: { searchable?: boolean; sourcePath?: string } = {},
): CapturePart {
  const searchable = options.searchable ?? (kind !== "image" && mime !== "application/octet-stream");
  const bytes = data.length;
  const chars = searchable ? data.toString("utf8").length : bytes;
  const lines = searchable ? countLines(data) : 0;
  return {
    recordId: recordIdFor(sessionId, toolCallId, kind, index),
    kind,
    mime,
    searchable,
    data,
    chars,
    lines,
    bytes,
    sha256: createHash("sha256").update(data).digest("hex"),
    sourcePath: options.sourcePath,
  };
}

function makeFilePart(
  sessionId: string,
  toolCallId: string,
  kind: CapturePart["kind"],
  index: number,
  filePath: string,
  mime: string,
  searchable: boolean,
): CapturePart {
  const analysis = analyzeFileContent(filePath, { text: searchable });
  return {
    recordId: recordIdFor(sessionId, toolCallId, kind, index),
    kind,
    mime,
    searchable,
    filePath,
    chars: analysis.chars,
    lines: analysis.lines,
    bytes: analysis.bytes,
    sha256: analysis.sha256,
    sourcePath: filePath,
  };
}

function summarize(part: CapturePart): CaptureRecordSummary {
  return {
    id: part.recordId,
    kind: part.kind,
    mime: part.mime,
    searchable: part.searchable,
    chars: part.chars,
    lines: part.lines,
    bytes: part.bytes,
    sha256: part.sha256,
    sourcePath: part.sourcePath,
  };
}

function mergeDetails(details: unknown, summaries: CaptureRecordSummary[]): Record<string, unknown> {
  const base: Record<string, unknown> =
    details && typeof details === "object" && !Array.isArray(details)
      ? { ...(details as Record<string, unknown>) }
      : details === undefined
        ? {}
        : { value: details };
  base.recallCapture = { records: summaries };
  return base;
}

function collectLargeStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 6 || out.length >= 64) return;
  if (typeof value === "string") {
    if (value.length >= 256) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectLargeStrings(item, out, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectLargeStrings(item, out, depth + 1);
    }
  }
}

function structuredDuplicatesText(structured: unknown, primaryText: string): boolean {
  if (!primaryText || primaryText.length < 256) return false;
  const strings: string[] = [];
  collectLargeStrings(structured, strings);
  for (const value of strings) {
    if (value === primaryText) return true;
    if (value.includes(primaryText)) return true;
    if (primaryText.includes(value) && value.length >= 256) return true;
  }
  return false;
}

function buildDescriptor(
  options: CaptureOptions,
  primary: CapturePart,
  source: "spill" | "tool_result",
): string {
  let inputSummary = "";
  if (options.input) {
    try {
      inputSummary = truncate(JSON.stringify(options.input), 150);
    } catch {
      inputSummary = "[unserializable input]";
    }
  }
  return (
    `<recall-record id="${primary.recordId}" kind="${primary.kind}" source="${source}" ` +
    `tool="${options.toolName}" chars="${primary.chars}" lines="${primary.lines}">\n` +
    `get: recall action="get" record_id="${primary.recordId}"\n` +
    (inputSummary ? `input: ${inputSummary}\n` : "") +
    `</recall-record>`
  );
}

export async function captureToolResult(options: CaptureOptions): Promise<CaptureResult | null> {
  const details = options.details as Record<string, unknown> | undefined;
  const spillPath =
    details && typeof details.fullOutputPath === "string" && details.fullOutputPath
      ? details.fullOutputPath
      : undefined;

  const textBlocks: string[] = [];
  const imageBlocks: ContentBlockLike[] = [];
  for (const block of options.content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") textBlocks.push(block.text);
    else if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
      imageBlocks.push(block);
    }
  }
  const contentText = textBlocks.join("\n\n");
  const threshold = Math.max(0, Math.floor(options.thresholdChars));
  const replaceContent = threshold > 0 && contentText.length > threshold;
  const includesImages = imageBlocks.length > 0;
  const includesStructured = options.structuredContent !== undefined;
  const hasSpill = Boolean(spillPath && existsSync(spillPath));

  // Small plain tool results stay in session events; do not duplicate them as records.
  if (!hasSpill && !replaceContent && !includesImages && !(includesStructured && !contentText)) {
    return null;
  }

  const parts: CapturePart[] = [];
  let source: "spill" | "tool_result" = "tool_result";
  let primary: CapturePart | undefined;

  if (hasSpill && spillPath) {
    const mime = isLikelyTextFile(spillPath) ? "text/plain" : "application/octet-stream";
    primary = makeFilePart(
      options.sessionId,
      options.toolCallId,
      "spill",
      0,
      spillPath,
      mime,
      mime === "text/plain",
    );
    source = "spill";
    parts.push(primary);
  } else if (contentText) {
    const buffer = Buffer.from(contentText, "utf8");
    primary = makeBufferPart(options.sessionId, options.toolCallId, "tool_result", 0, "text/plain", buffer, {
      searchable: true,
    });
    parts.push(primary);
  }

  let imageIndex = 0;
  for (const block of imageBlocks) {
    const bytes = Buffer.from(block.data ?? "", "base64");
    parts.push(
      makeBufferPart(
        options.sessionId,
        options.toolCallId,
        "image",
        imageIndex++,
        block.mimeType ?? "application/octet-stream",
        bytes,
        { searchable: false },
      ),
    );
  }

  if (includesStructured) {
    const duplicate =
      Boolean(primary && primary.searchable) &&
      structuredDuplicatesText(options.structuredContent, contentText);
    if (!duplicate) {
      let json: string;
      try {
        json = JSON.stringify(options.structuredContent);
      } catch {
        json = String(options.structuredContent);
      }
      const buffer = Buffer.from(json, "utf8");
      parts.push(
        makeBufferPart(options.sessionId, options.toolCallId, "structured", 0, "application/json", buffer, {
          searchable: true,
        }),
      );
    }
  }

  if (!primary) primary = parts[0];
  if (!primary) return null;

  const summaries = parts.map(summarize);
  const descriptor = buildDescriptor(options, primary, source);
  const replacement: ContentBlockLike[] = [
    { type: "text", text: descriptor },
    ...options.content.filter((block) => block && block.type !== "text"),
  ];

  return {
    records: parts,
    summaries,
    primaryRecordId: primary.recordId,
    descriptor,
    content: replacement,
    details: mergeDetails(options.details, summaries),
    replaceContent,
    textChars: primary.searchable ? primary.chars : 0,
    lines: primary.lines,
    source,
  };
}
