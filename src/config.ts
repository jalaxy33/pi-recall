import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type CrossSessionScan = "raw" | "lazy";

export interface RecallConfig {
  offloadThresholdChars: number;
  keepRecentTurns: number;
  autoTrimRatio: number;
  crossSessionScan: CrossSessionScan;
}

export const DEFAULT_RECALL_CONFIG: RecallConfig = {
  offloadThresholdChars: 4000,
  keepRecentTurns: 8,
  autoTrimRatio: 0.6,
  crossSessionScan: "lazy",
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

function normalizeKeepRecentTurns(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

function normalizeAutoTrimRatio(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) return undefined;
  return value;
}

export function loadRecallConfig(): RecallConfig {
  const config: RecallConfig = { ...DEFAULT_RECALL_CONFIG };
  try {
    const parsed = JSON.parse(readFileSync(recallConfigPath(), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const threshold = normalizeThreshold((parsed as Record<string, unknown>).offloadThresholdChars);
      if (threshold !== undefined) config.offloadThresholdChars = threshold;
      const keepRecentTurns = normalizeKeepRecentTurns(
        (parsed as Record<string, unknown>).keepRecentTurns,
      );
      if (keepRecentTurns !== undefined) config.keepRecentTurns = keepRecentTurns;
      const autoTrimRatio = normalizeAutoTrimRatio(
        (parsed as Record<string, unknown>).autoTrimRatio,
      );
      if (autoTrimRatio !== undefined) config.autoTrimRatio = autoTrimRatio;
      const scan = (parsed as Record<string, unknown>).crossSessionScan;
      if (scan === "raw" || scan === "lazy") config.crossSessionScan = scan;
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
  const envAutoTrim = process.env.PI_RECALL_AUTO_TRIM_RATIO;
  if (envAutoTrim !== undefined && envAutoTrim !== "") {
    const ratio = normalizeAutoTrimRatio(Number(envAutoTrim));
    if (ratio !== undefined) config.autoTrimRatio = ratio;
  }
  const envScan = process.env.PI_RECALL_CROSS_SESSION_SCAN;
  if (envScan === "raw" || envScan === "lazy") config.crossSessionScan = envScan;
  return config;
}
