# Design

## Problem

Long-running Pi sessions accumulate large tool outputs, thinking blocks, and old turns. Context
management usually relies on compaction summaries:

- summaries are lossy and drift away from the original record;
- tool output is truncated before the model sees it, so important middle sections disappear;
- the model cannot reliably answer "what exactly happened?" from a summary later;
- rewriting old messages every turn breaks the prompt-cache prefix and repeatedly re-bills context.

The result is stale memory or an unbounded context. `pi-recall` keeps full history local and
searchable while the active context holds the current working set plus pointers to exact source
text.

## Goals

- Preserve full session history and complete tool outputs losslessly.
- Retrieve exact entries or captured content on demand.
- Keep context append-only between checkpoints so KV cache remains useful.
- Keep sessions isolated by default; make cross-session history an explicit read-only action.
- Keep indexes derived and rebuildable; raw Pi session JSONL is never rewritten.
- Handle arbitrarily long sessions without unbounded SQLite rows or full-file reads.

## Non-goals

- Replacing Pi's default compaction summary.
- Cross-session global memory or automatic memory injection.
- Vector search before keyword retrieval is measured insufficient.
- A permission/link system for cross-session access.
- Human-oriented artifact files as the primary retrieval path.
- External compression binaries; Node.js >= 22.19.0 with built-in zstd is required.

## Principles

The design rules are listed in [Principles](principles.md). In short: raw history is the source of
truth, content and index are separate, capture is lossless before truncation, sessions stay isolated,
context changes only at defined boundaries, retrieval is on demand and attributable, and runtime
requirements fail loudly.

## Design shape

- **Raw history + disposable indexes.** Pi JSONL stays untouched; per-session SQLite holds event and
  content metadata/FTS and can be deleted and rebuilt.
- **Chunked content segments.** Captured content is stored as bounded zstd/raw chunks in immutable
  segment packs. The model never depends on file paths; `recall` reads chunks by offset.
- **Compaction evidence index.** Compaction keeps Pi's summary and appends a small pointer index to
  hidden entries, preserving the ability to verify or recover exact text.
- **Entry-time offload.** Large tool results become short descriptors when they enter context; full
  content is already captured locally. This is deterministic and append-only.
- **Checkpoint window trimming.** At explicit or high-water checkpoints, recent assistant-tool turns
  stay complete while older thinking/tool calls and tool results are removed from context. User and
  visible assistant text remain; old assistant turns keep a bounded `[trimmed: ...]` clue from tool
  calls (and error results) so the model knows what keywords to search. Thinking is removed without
  content fragments; one merged recall notice tracks the trim across checkpoints. This bounds context growth without
  rewriting history every turn.
- **Single retrieval tool.** `recall` provides search, complete counts, and exact reads with source
  provenance and cursors. There are no hidden global-memory injections.
- **Read-only cross-session recall.** Explicit `scope="all"` scans raw JSONL and fresh per-session
  indexes; optional lazy mode builds only derived per-session event indexes in the background. No
  global cross-session index exists.

Implementation details live in [Architecture](architecture.md), [Storage](storage.md), and
[Usage](usage.md).

## Why this shape

- **Why not rely on compaction summaries?** They lose exact text and cannot be verified. An evidence
  index plus searchable raw history fixes drift without requiring a better summarizer.
- **Why chunked segments + SQLite FTS?** Keeping full content in SQLite caused large rows, index
  bloat, and whole-file reads. Chunked compressed content keeps content bytes immutable while SQLite
  remains a disposable search layer.
- **Why not text artifacts + built-in `read`?** That is human-oriented and needs path/line tool
  plumbing. Agent-oriented retrieval returns snippets, provenance, and cursors directly; content is
  binary-safe and chunk-addressable.
- **Why not trim on every turn?** Rewriting an old message invalidates the prompt-cache suffix from
  that point. Checkpointed trimming pays one cache miss per checkpoint and stays append-only in
  between.
- **Why not a global cross-session index?** Most sessions are never queried across sessions. Raw
  JSONL is fast enough for occasional global search, avoids a second source of truth, and preserves
  one-session/one-memory isolation. Lazy per-session event indexes are derived caches, not global
  memory.
- **Why not vector retrieval yet?** Keyword FTS5 with trigram matching, filters, snippets, and line
  locations is measured and predictable. Add semantic retrieval only when real queries show a
  measured recall gap.

## Tradeoffs and limits

- Keyword retrieval only; short (<3 character) queries scan chunks as fallback. Semantic paraphrases
  may be missed.
- Trigram FTS index size grows with content (roughly a small multiple of indexed text); the index is
  disposable and rebuildable.
- Checkpoint trimming necessarily rebuilds the prompt prefix once; automatic trimming is configurable
  and can be disabled.
- `keepRecentTurns` trades context savings against active working-set completeness.
- Historical spills from sessions without recall capture cannot be recovered from raw JSONL; lazy
  cross-session indexing only indexes entries already present in JSONL.
- No automatic session deletion GC or `/export` packaging for content segments yet.

## Related documents

- [Principles](principles.md) — implementation-independent design and working rules
- [Architecture](architecture.md) — components, hooks, and data flow
- [Storage](storage.md) — on-disk format, schema, rebuild, deletion
- [Usage](usage.md) — tools, commands, configuration
- [Validation](validation.md) — tests and measured checks
