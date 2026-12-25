export interface ArtifactDescriptor {
  artifactId: string;
  path: string;
  toolName: string;
  toolCallId: string;
  chars?: number;
  lines?: number;
  sha256?: string;
  createdAt?: string;
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((raw) => {
      if (!raw || typeof raw !== "object") return "";
      const block = raw as Record<string, unknown>;
      return block.type === "text" && typeof block.text === "string" ? block.text : "";
    })
    .join("\n");
}

function parseDescriptorText(text: string): ArtifactDescriptor | null {
  const match = text.match(/<artifact\s+([^>]+)>/);
  if (!match) return null;
  const attrs: Record<string, string> = {};
  for (const attr of match[1].matchAll(/([A-Za-z0-9_-]+)="([^"]*)"/g)) {
    attrs[attr[1]] = attr[2];
  }
  if (!attrs.id || !attrs.path) return null;
  return {
    artifactId: attrs.id,
    path: attrs.path,
    toolName: attrs.tool || "unknown",
    toolCallId: `descriptor-${attrs.id}`,
    chars: attrs.chars ? Number(attrs.chars) : undefined,
    lines: attrs.lines ? Number(attrs.lines) : undefined,
    sha256: attrs.sha256 || undefined,
  };
}

export function extractArtifactDescriptors(entries: unknown[]): ArtifactDescriptor[] {
  const found = new Map<string, ArtifactDescriptor>();
  const add = (descriptor: ArtifactDescriptor) => {
    if (!found.has(descriptor.artifactId)) found.set(descriptor.artifactId, descriptor);
  };

  for (const rawEntry of entries) {
    if (!rawEntry || typeof rawEntry !== "object") continue;
    const entry = rawEntry as Record<string, any>;
    if (entry.type === "message" && entry.message?.role === "toolResult") {
      const artifact = entry.message.details?.recallArtifact;
      if (
        artifact &&
        typeof artifact === "object" &&
        typeof artifact.id === "string" &&
        typeof artifact.path === "string"
      ) {
        add({
          artifactId: artifact.id,
          path: artifact.path,
          toolName: typeof artifact.toolName === "string" ? artifact.toolName : "unknown",
          toolCallId: typeof artifact.toolCallId === "string" ? artifact.toolCallId : `details-${artifact.id}`,
          chars: typeof artifact.chars === "number" ? artifact.chars : undefined,
          lines: typeof artifact.lines === "number" ? artifact.lines : undefined,
          sha256: typeof artifact.sha256 === "string" ? artifact.sha256 : undefined,
          createdAt: typeof entry.timestamp === "string" ? entry.timestamp : undefined,
        });
      }
    } else if (entry.type === "context_edit" && entry.replacement) {
      const parsed = parseDescriptorText(textFromContent(entry.replacement.content));
      if (parsed) {
        parsed.createdAt = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
        add(parsed);
      }
    }
  }
  return [...found.values()];
}
