# Architecture

## Goal

Keep a session's raw history and full tool outputs lossless and locally searchable while giving the
model a smaller working context and exact recall after compaction and offload. Each session is
isolated; no cross-session indexing or global memory.

## Core invariants

1. Raw Pi session JSONL is never rewritten and remains the event source of truth.
2. Captured content (spills, tool text, images, structured JSON) is immutable in session content
   segments.
3. SQLite metadata and FTS indexes are derived and rebuildable.
   Duplicate chunks are stored as compact segment references (same sha256), not repeated payloads.
4. Content capture is lossless for spills: when a tool truncates output and exposes
   `details.fullOutputPath`, the full spill file is captured instead of the truncated result text.
5. Normal turns keep Pi's normal context behavior; context changes happen only through tool-result
   descriptors, explicit `/recall-offload`, or compaction evidence pointers.
6. Content is chunked so no single SQLite row or artifact file read is unbounded in the index.

## Storage model

Per-session directory:

```text
~/.pi/agent/recall/sessions/<session>/
  index.sqlite
  content/segments/000001.pack
```

### Content segments

A segment is an append-only sequence of chunk records:

```text
[4-byte LE header length][JSON SegmentHeader][stored payload bytes]
```

`SegmentHeader` records record/chunk identity, tool provenance, kind, MIME, searchability, sizes,
hashes, codec, byte range, and line range. Segment files rotate at 64MB and are never rewritten.

Chunks are bounded (~64KB):

- text chunks split on newline boundaries, with UTF-8-safe splits for giant single lines;
- binary/image chunks split by fixed byte size;
- compress with Node's built-in zstd if smaller, otherwise store `raw`;
- every chunk is independently decodable, so search reads/decompresses only matched chunks.

### SQLite schema

- `sessions` / `events` / `events_fts`: incremental entry indexing and entry search.
- `records`: captured content metadata (record id, tool, kind, MIME, sizes, hash, chunk count).
- `chunks`: chunk metadata and segment locations, plus `indexed` state.
- `chunks_fts`: contentless FTS5 trigram index over searchable chunks.

The SQLite index stores no full artifact text. `snippet()` on contentless FTS returns null, so search
reads and decodes the matched chunk from its segment to build snippets and line numbers.

## Content capture

Runtime prerequisites: Node.js >= 22.19.0 and `node:zlib` zstd support. The extension checks both at
load; unsupported runtimes fail loudly.

On `tool_result` (top-level calls only):

1. If `details.fullOutputPath` exists, stream-analyze and chunk-insert that spill file as the
   canonical text record (`kind=spill`), without loading the whole file into memory.
2. Otherwise use text blocks as `tool_result`.
3. Preserve each image block as an `image` record (base64 decoded to bytes).
4. Preserve `structuredContent` as a searchable `structured` JSON record only when it is not a
   duplicate of the primary text; small plain results stay in events without creating records.
5. Append chunks to segments, insert metadata, and return a context patch:
   - always attach `details.recallCapture` record summaries;
   - if the visible tool text exceeds `offloadThresholdChars`, replace content text with a small
     `<recall-record id kind source tool chars lines>` descriptor (plus a short get hint and input summary) while
     keeping non-text blocks and structured content. Descriptors contain no content previews or
     hashes; the full content is reached through `recall` search/get and cursor.

Nested tool calls (`parentToolCallId`) are not offloaded because that would alter what a codemode
script receives.

## Indexing

Captured content is streamed in bounded chunks during `insertRecord`; duplicate chunk payloads are
recorded as reference headers in segment packs. Content FTS indexing is asynchronous so large outputs
do not block the awaited `tool_result` hook:

- `session_start` rebuilds missing record/chunk metadata from segments and starts a timer queue.
- The queue calls `indexPending` in batches, inserting chunk text into contentless FTS and marking
  chunks indexed; it yields between batches.
- `session_shutdown` clears timers and closes resources.
- Searches fall back to scanning unindexed chunks (and all searchable chunks for queries shorter
  than three characters), so pending index work does not hide content.

## Retrieval

Single `recall` tool:

```text
recall({ action: "search", query, kind?, tool?, role?, limit?, max_chars?, scope? })
recall({ action: "count", query, kind?, tool?, role?, scope? })
recall({ action: "get", entry_id?, record_id?, chunk_id?, cursor?, before?, after?, max_chars?, session? })
```

- `search` combines entry hits (`entries_fts`) and content chunk hits (`chunks_fts`) with a result
  quota. Events hit via trigram FTS or LIKE fallback; record hits return record/chunk ids, source,
  match line, snippet, and an opaque cursor at the match byte offset.
- `count` runs complete AND-term match counts across entries and distinct records without the
  top-k limit or snippets; it returns per-session counts and follows the same `scope`/`raw`/`lazy`
  source rules.
- `get` reads an entry (`before`/`after` neighbors) or a content record. Record reads decode chunks
  from the cursor byte offset, concatenate until `max_chars`, and return `next_cursor` when more
  content remains.
- Image records return an image content block and base64 bytes via the tool result.

## Compaction and offload

- Compaction is unchanged from Pi; `session_compact` appends a `pi-recall-compaction-index` custom
  message with the hidden span and recent user messages. Duplicate appends are suppressed by
  compaction id, and no new turn is triggered.
- `/recall-offload` remains an explicit checkpoint command:
  - dry-run by default;
  - `apply` captures selected old tool results and appends `context_edit` replacements;
  - menu/help/flags/completions unchanged.
- Tool-result offload uses descriptors and does not require file paths or built-in `read`.

## Lifecycle

- `session_start`: optionally copy content segments from `previousSessionFile` on fork; sync event
  index; rebuild missing record metadata from segments; schedule FTS indexing.
- `turn_end` / `session_tree`: sync new event entries and schedule pending content indexing.
- `session_compact`: sync events and append evidence index.
- `session_shutdown`: stop timers, flush/close segments and SQLite.

Deleting `index.sqlite` is safe: events rebuild from JSONL; record/chunk metadata rebuilds from
segment headers; chunk FTS rebuilds from segments.

## Cross-session read path

Default `scope="current"` remains fully isolated. Explicit `scope="all"` on `recall action=search`
adds a read-only cross-session pass:

- Discover Pi raw sessions from `<agentDir>/sessions/**/*.jsonl` (or `PI_RECALL_SESSIONS_DIR`).
- `crossSessionScan="raw"`: stream-parse raw JSONL and search entries only; no writes.
- `crossSessionScan="lazy"` (default): use fresh per-session recall indexes read-only when
  metadata matches the raw file (`session_file`, `raw_size`, `raw_mtime_ms`); otherwise scan raw
  JSONL immediately and enqueue a background events-only per-session index rebuild.
  Background work lives in the existing extension timer lifecycle and stops on `session_shutdown`.
- Lazy indexing writes only `recall/sessions/<id>/index.sqlite` events/meta; it does not create
  content segments or fabricate historical spills. No global cross-session index is created.
- Cross-session `get` reads raw JSONL entries or opens target recall indexes with `readOnly: true`;
  `session` selects the source session. Cursors/records require a source session.

## Non-goals

- Cross-session memory injection or global cross-session indexing. Explicit read-only `scope="all"`
  queries and lazy per-session event indexes are supported as described above.
- Replacing Pi's default compaction summary.
- Per-turn dynamic context assembly or rewriting.
- Vector retrieval (keyword retrieval must be evaluated first).
- Human-readable materialized artifact files / built-in `read` as the retrieval path.
- Independent handoff feature.

## Limitations

- Keyword retrieval only; trigram FTS needs >=3 characters, with scan fallback for shorter terms.
- Captured content segments are session-local; `/export` does not include them.
- Session directories/files use 0700/0600 modes where the platform supports them.
- 100MB+ spill capture is streamed with bounded memory; 107MB benchmark measured ~31MB RSS delta.
- Chunk-level retrieval ranking needs evaluation against real session queries.
- Trigram FTS index disk size grows over content size (measured ~2.2x in synthetic 10MB test).
