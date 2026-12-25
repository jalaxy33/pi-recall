import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface RecallConfig {
  offloadThresholdChars: number;
  offloadKeepRecent: number;
}

export const DEFAULT_RECALL_CONFIG: RecallConfig = {
  offloadThresholdChars: 8000,
  offloadKeepRecent: 4,
};

export function recallConfigPath(): string {
  if (process.env.PI_RECALL_CONFIG) return process.env.PI_RECALL_CONFIG;
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "recall.json");
}

function normalizeThreshold(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  if (value === 0) return 0;
  return Math.max(1000, Math.floor(value));
}

function normalizeKeepRecent(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

export function loadRecallConfig(): RecallConfig {
  const config: RecallConfig = { ...DEFAULT_RECALL_CONFIG };
  try {
    const parsed = JSON.parse(readFileSync(recallConfigPath(), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const threshold = normalizeThreshold((parsed as Record<string, unknown>).offloadThresholdChars);
      if (threshold !== undefined) config.offloadThresholdChars = threshold;
      const keepRecent = normalizeKeepRecent((parsed as Record<string, unknown>).offloadKeepRecent);
      if (keepRecent !== undefined) config.offloadKeepRecent = keepRecent;
    }
  } catch {
    // Missing or malformed config falls back to defaults; env still applies below.
  }
  const envThreshold = process.env.PI_RECALL_OFFLOAD_CHARS;
  if (envThreshold !== undefined && envThreshold !== "") {
    const parsed = Number(envThreshold);
    const threshold = normalizeThreshold(parsed);
    if (threshold !== undefined) config.offloadThresholdChars = threshold;
  }
  return config;
}
