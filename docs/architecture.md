# Architecture

See [Design](design.md) for motivation and tradeoffs, [Principles](principles.md) for design rules,
[Storage](storage.md) for the on-disk format, and [Usage](usage.md) for tool and configuration
contracts. This document covers components, hooks, and data flow.

## Components

- **Event index** — per-session `events` + `events_fts` built incrementally from Pi session entries.
- **Content store** — append-only compressed segment packs holding captured spills, text, images,
  and structured JSON as bounded chunks.
- **Content index** — metadata and contentless trigram FTS in `index.sqlite`; disposable and
  rebuildable from segment headers.
- **Retrieval tool** — the single `recall` tool (`search`, `count`, `get`).
- **Context hooks** — `tool_result` descriptors, compaction evidence index, and checkpoint window
  trimming.

## Capture flow

On `tool_result` for top-level calls:

1. Resolve canonical content: stream `details.fullOutputPath` when present, otherwise text blocks.
2. Preserve image blocks as `image` records and non-duplicate `structuredContent` as `structured`
   records; small plain results stay in events only.
3. Chunk, compress, and append content to segments; insert record/chunk metadata.
4. If visible text exceeds the offload threshold, replace it in context with a short descriptor.
   Descriptors contain ids, kind, source, tool, and size — no content preview or hashes.

Nested calls (`parentToolCallId`) are left untouched because modifying them would change what a
codemode script receives. `recall`'s own output is never offloaded.

## Indexing

- Event indexing runs at lifecycle boundaries only: `session_start`, `turn_end`, `session_compact`,
  and `session_tree`. Retrieval calls never trigger event writes to the current session.
- Content FTS indexing runs asynchronously in bounded batches after `tool_result` and on session
  start; unindexed chunks are scanned as a fallback during search.
- `session_shutdown` stops timers and closes handles.

## Retrieval

`recall` search combines event hits and content chunk hits; count computes complete AND-term matches
without top-k truncation; get reads entries, content chunks, images, or cursors. Content reads decode
only the matched chunks from segment offsets. Cross-session reads open target indexes read-only or
stream raw JSONL; lazy mode may build derived events-only indexes in the background. Tool signatures
and filters are specified in [Usage](usage.md).

## Compaction and checkpoints

- Pi's compaction summary is unchanged. `session_compact` appends a small
  `pi-recall-compaction-index` with the hidden span and recent user messages, deduplicated by
  compaction id.
- Entry-time offload is append-only and deterministic.
- Checkpoint trimming runs only via `/recall-offload` or the configured high-water checkpoint
  (`autoTrimRatio`), keeping recent `keepRecentTurns` assistant-tool turns complete. Older
  assistant turns keep visible text plus a bounded `[trimmed: ...]` clue from tool calls/error
  results; thinking is dropped and paired tool results are hidden. High-water behavior, warnings,
  and off-ramps are specified in [Usage](usage.md).

## Lifecycle

- `session_start`: copy content segments on fork when available; sync new events; rebuild missing
  record metadata from segments; start the indexing queue.
- `turn_end` / `session_tree`: sync events and schedule pending content indexing.
- `session_compact`: sync events and append the evidence index.
- `session_shutdown`: stop timers, flush segments, and close SQLite.

## Durability

Raw Pi JSONL is never rewritten. Segments are immutable. SQLite is derived: deleting `index.sqlite`
re-indexes events from Pi history, rebuilds record/chunk metadata from segment headers, and re-queues
content FTS.
