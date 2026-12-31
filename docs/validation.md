# Validation

## Automated tests

```sh
bun run test:all    # unit checks + e2e compaction scenarios
bun run typecheck
bun run eval        # keyword recall benchmark over existing session JSONL files
```

Current coverage (unit):

- entry text extraction skips thinking/system/label/non-content entries by default, with explicit
  `include_thinking` raw-entry get covered;
- text chunker respects line, giant-line, UTF-8, and size boundaries;
- zstd/raw codec roundtrip, streaming file chunker with CRLF/CJK, and Node >= 22.19 runtime check;
- streaming 107MB spill capture with bounded memory and full-text search/read;
- event index: Chinese/English/role search, neighbor reads, truncation;
- count action: FTS/short query, role/kind/tool filters, distinct multi-chunk record counting,
  cross-session raw/lazy counts;
- checkpoint window trim: text preservation, bounded `[trimmed: ...]` tool/error clues and
  truncation, thinking-only removal, old toolCall/toolResult removal, legacy marker cleanup,
  one merged recall notice updated across checkpoints, recent-turn retention,
  hidden-toolResult idempotency,
  `keepRecentTurns=0` disable, high-water warning/latch/rearm, `autoTrimRatio` validation/default;
- content capture:
  - spill file streamed losslessly and temp file deletion does not lose content;
  - small plain results create no records; duplicate structuredContent skipped; distinct structured kept;
  - duplicate chunks stored as references and preserved through DB rebuild;
  - permissions 0700/0600 verified on non-Windows;
  - pending-chunk scan fallback works before background indexing;
  - FTS search after `indexPending`;
  - cursor continuation reconstructs large records;
  - image binary and structuredContent preserved/returned;
  - short (<3 char) query fallback;
- rebuild records/chunks/index from segment packs after deleting `index.sqlite`;
- extension wiring: `recall` schema/scope, incremental event sync, tool_result spill hook capture,
  background indexing timer completion, cursor get;
- session isolation: separate storage dirs, no cross-session visibility;
- compaction evidence index: hidden span pointer, recent user message, dedup, retrieval after
  compaction;
- `/recall-offload`: dry-run/apply/context_edit descriptors, window trim, completions;
- fork copies content segments and rebuilds searchable/readable records;
- raw JSONL discovery/search/neighbor read, cross-session raw scope without cache writes, and lazy
  mixed indexed/raw scope with background per-session event indexing and read-only record get;
- content chunk eval (`bun run eval:content`): 24/24 hit@1/hit@5 + short query fallback;
- config precedence, zero disable, malformed fallback.

E2E coverage:

- manual compaction appends one `pi-recall-compaction-index` and keeps raw entries searchable;
- threshold auto-compaction injects the evidence index before the next assistant request.

## Benchmark notes

Measured on local Node v26.15.1 / Bun 1.5.0:

- Node v22.15+ provides built-in `node:zlib` zstd; `package.json` requires `>=22.19.0`;
- zstd-3 on ~1.9MB real artifact corpus: ~6ms, ratio ~0.236, decompress ~2ms;
- zstd-3 on 10MB synthetic log: ~26ms, ratio ~0.180;
- 107MB spill streaming benchmark: insert ~2.7s, RSS delta ~31MB, pending scan 86ms, background FTS index ~2.9s, FTS query 1ms, segment 2.4MB (repetitive), index DB 132.5MB (~1.7k chunks);
- raw historical search across 59 local JSONLs (165MB): ~0.17s, RSS ~112MB (streaming parser); lazy indexes events only and never creates content segments;
- raw cross-session count over 59 JSONLs: ~0.25s; explicit `<skill name="first-principles"` with `role=user` yielded 100 matches at measurement time;
- 10MB synthetic text chunked at 64KB (161 chunks):
  - contentless trigram FTS build ~482ms;
  - packs ~1.8MB compressed;
  - SQLite index ~22.5MB (trigram index ~2.2x raw text);
  - search ~0.4–6ms; chunk read/decompress ~4ms;
- short query scan over 10MB packed chunks ~19ms;
- existing event keyword eval: hit@5 roughly 68–100%, hit@1 24–76%; ranking remains the main
  retrieval quality limit.

## Not covered yet

- chunk-level retrieval eval against real session queries (aggregation/ranking; synthetic smoke eval now covers basic chunk search);
- Windows/macOS CI matrix for Node zstd, `node:sqlite` WAL, permissions, and segment reads;
- automatic session deletion/GC and `/export` inclusion.
