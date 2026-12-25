import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface ContentBlockLike {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface OffloadOptions {
  sessionId: string;
  toolName: string;
  toolCallId: string;
  input?: Record<string, unknown>;
  content: ContentBlockLike[];
  details?: unknown;
  thresholdChars: number;
  artifactsDir: string;
  previewHeadChars?: number;
  previewTailChars?: number;
}

export interface OffloadResult {
  artifactId: string;
  artifactPath: string;
  text: string;
  chars: number;
  lines: number;
  sha256: string;
  content: ContentBlockLike[];
  details: Record<string, unknown>;
  artifactDetails: {
    id: string;
    path: string;
    chars: number;
    lines: number;
    sha256: string;
    toolName: string;
    toolCallId: string;
  };
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function mergeDetails(details: unknown, artifact: OffloadResult["artifactDetails"]): Record<string, unknown> {
  if (details && typeof details === "object" && !Array.isArray(details)) {
    return { ...(details as Record<string, unknown>), recallArtifact: artifact };
  }
  return details === undefined ? { recallArtifact: artifact } : { value: details, recallArtifact: artifact };
}

export async function offloadToolResult(options: OffloadOptions): Promise<OffloadResult | null> {
  const threshold = Math.max(1000, Math.floor(options.thresholdChars));
  const texts: string[] = [];
  const nonText: ContentBlockLike[] = [];
  for (const block of options.content) {
    if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
    else nonText.push(block);
  }
  const fullText = texts.join("\n\n");
  if (fullText.length <= threshold) return null;

  const lines = fullText.split(/\r?\n/).length;
  const sha256 = createHash("sha256").update(fullText).digest("hex");
  const artifactId = `art_${createHash("sha256")
    .update(`${options.sessionId}:${options.toolCallId}`)
    .digest("hex")
    .slice(0, 16)}`;
  const artifactPath = join(options.artifactsDir, `${artifactId}.txt`);
  await mkdir(options.artifactsDir, { recursive: true });
  await writeFile(artifactPath, fullText, "utf8");

  const head = fullText.slice(0, Math.max(200, Math.floor(options.previewHeadChars ?? 1200)));
  const tail = fullText.slice(-Math.max(200, Math.floor(options.previewTailChars ?? 800)));
  let inputSummary = "";
  if (options.input) {
    try {
      inputSummary = truncate(JSON.stringify(options.input), 300);
    } catch {
      inputSummary = "[unserializable input]";
    }
  }
  const descriptor =
    `<artifact id="${artifactId}" tool="${options.toolName}" chars="${fullText.length}" ` +
    `lines="${lines}" sha256="${sha256}" path="${artifactPath}">\n` +
    (inputSummary ? `input: ${inputSummary}\n` : "") +
    `head:\n${head}\n\n` +
    `tail:\n${tail}\n` +
    `</artifact>`;

  const artifactDetails = {
    id: artifactId,
    path: artifactPath,
    chars: fullText.length,
    lines,
    sha256,
    toolName: options.toolName,
    toolCallId: options.toolCallId,
  };

  return {
    artifactId,
    artifactPath,
    text: fullText,
    chars: fullText.length,
    lines,
    sha256,
    content: [{ type: "text", text: descriptor }, ...nonText],
    details: mergeDetails(options.details, artifactDetails),
    artifactDetails,
  };
}
