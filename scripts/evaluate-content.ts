/**
 * Deterministic chunk-level retrieval smoke benchmark. No model calls.
 * Builds synthetic content records, indexes chunks, and checks keyword
 * retrieval hit@1/hit@5 plus short-query fallback.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RecallStore } from "../src/store.ts";

const root = mkdtempSync(join(tmpdir(), "pi-recall-content-eval-"));
const sessionId = "eval-content";
const store = new RecallStore(join(root, sessionId));

const topics: Array<{ title: string; query: string; token: string; body: string }> = [];
const seedWords = [
  "timeout",
  "database",
  "permission",
  "webhook",
  "retry",
  "cache",
  "sandbox",
  "stream",
  "session",
  "render",
  "socket",
  "parser",
  "memory",
  "storage",
  "search",
  "index",
  "worker",
  "schema",
  "migration",
  "deploy",
  "rollback",
  "checkpoint",
  "artifact",
  "compaction",
];

// Build 24 records, each with a unique marker near the end.
topics.length = 0;
for (let i = 0; i < 24; i++) {
  const word = seedWords[i % seedWords.length];
  const title = `topic ${i} ${word}`;
  const token = `TOKEN_${i}_${word.toUpperCase()}`;
  const body =
    `section ${i} discussing ${word} behavior\n` +
    `${"log line with repeated text\n".repeat(400)}` +
    `unique marker ${token} and 中文检索内容_${i}\n` +
    `${"tail filler\n".repeat(100)}`;
  topics.push({ title, query: token, token, body });
}

try {
  for (let i = 0; i < topics.length; i++) {
    const topic = topics[i];
    store.insertRecord({
      recordId: `rec_eval_${i}`,
      sessionId,
      toolCallId: `tc_eval_${i}`,
      toolName: i % 2 === 0 ? "bash" : "codemode",
      kind: i % 3 === 0 ? "spill" : "tool_result",
      mime: "text/plain",
      searchable: true,
      data: Buffer.from(topic.body, "utf8"),
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  }
  store.indexPending(sessionId, 1000);

  let hit1 = 0;
  let hit5 = 0;
  const misses: string[] = [];
  for (let i = 0; i < topics.length; i++) {
    const topic = topics[i];
    const hits = store.searchRecords({
      query: topic.query,
      sessionId,
      limit: 5,
      maxChars: 200,
    });
    if (hits[0]?.recordId === `rec_eval_${i}`) hit1++;
    if (hits.some((hit) => hit.recordId === `rec_eval_${i}`)) hit5++;
    else misses.push(`${topic.token} -> ${hits.map((hit) => hit.recordId).join(",")}`);
  }

  const shortQuery = store.searchRecords({
    query: "中文",
    sessionId,
    limit: 5,
    maxChars: 200,
  });
  const shortOk = shortQuery.length === 5;
  const total = topics.length;
  const hit1Pct = ((hit1 / total) * 100).toFixed(1);
  const hit5Pct = ((hit5 / total) * 100).toFixed(1);
  console.log(
    `content-eval records=${total} hit@1=${hit1}/${total} (${hit1Pct}%) ` +
      `hit@5=${hit5}/${total} (${hit5Pct}%) short_query_hits=${shortQuery.length} short_ok=${shortOk}`,
  );
  if (misses.length > 0) console.log("misses:", misses.join("; "));
  if (hit5 < total || !shortOk) {
    console.error("content retrieval eval failed thresholds");
    process.exitCode = 1;
  }
} finally {
  store.close();
  rmSync(root, { recursive: true, force: true });
}
