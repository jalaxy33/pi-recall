# Storage

## Location

Base directory: `~/.pi/agent/recall/sessions` (override with `PI_RECALL_DIR`).

```text
sessions/<session-id>/
  index.sqlite
  index.sqlite-wal
  index.sqlite-shm
  content/segments/000001.pack
  content/segments/000002.pack
```

Session ids are sanitized for filenames; collisions are avoided with a short hash suffix.

Old versions stored `<session>.sqlite` and `<session>/artifacts/*.txt`. Those are obsolete and can be
deleted; the new code does not read them.

## Segment pack format

Segments are append-only and immutable. Session directories use mode 0700 and index/segment files
use mode 0600 where supported. Duplicate chunk payloads are stored as reference headers (`ref`) that
point at the existing segment offset instead of repeating the payload. Each chunk record is:

```text
uint32le header_length
header_length bytes UTF-8 JSON SegmentHeader
storedSize bytes payload
```

`SegmentHeader` fields:

- `version`, `recordId`, `sessionId`, `chunkIndex`, `chunkCount`;
- `toolCallId`, `toolName`, `kind`, `mime`, `searchable`;
- `createdAt`, optional `sourcePath`;
- `recordChars`, `recordLines`, `recordBytes`, `recordSha256`;
- `chunkSha256`, `codec` (`zstd` or `raw`), `rawSize`, `storedSize`;
- `startByte`, `endByte`, `startLine`, `endLine`;
- optional `ref` for deduplicated chunks pointing at an existing `ChunkLocation`.

Segments rotate at 64MB (`MAX_SEGMENT_BYTES`). Chunk payloads are capped at ~64KB
(`CHUNK_BYTES`); text chunks end at newline boundaries where possible and split giant single lines
on UTF-8 boundaries.

Compression uses `node:zlib` zstd when it makes the chunk smaller; incompressible chunks are stored
as `raw`.

## SQLite tables

- `sessions(session_id, session_file, last_seq, updated_at, cwd, raw_size, raw_mtime_ms)`
- `events` + `events_fts` (trigram FTS over entry text)
- `records(record_id, session_id, entry_id, tool_call_id, tool_name, kind, mime, searchable, chars,
  lines, bytes, sha256, chunk_count, created_at, source_path)`
- `chunks(rowid, record_id, session_id, chunk_index, segment_id, offset, stored_size, raw_size,
  codec, sha256, start_byte, end_byte, start_line, end_line, indexed)`
- `chunks_fts` contentless FTS5 trigram (`text`, `content=''`), rowid = `chunks.rowid`

Index SQLite is WAL mode. Content text is not stored in SQLite; only metadata and FTS terms.

## Read path

Record search returns chunk ids from `chunks_fts`, or scans pending/unindexed chunks when needed.
Reading a chunk:

1. Look up `segment_id`, `offset`, `stored_size`, `raw_size`, `codec` in `chunks`.
2. Read exact bytes from `content/segments/<segment_id>.pack` at offset.
3. Decode zstd/raw, verify raw size.
4. Build snippet/line from the decoded chunk; continuation returns a cursor.

## Rebuild

Delete `index.sqlite*` and restart/resume the session:

- events are re-indexed from Pi session entries at `session_start`;
- `rebuildFromSegments` scans segment headers and inserts missing `records`/`chunks` metadata;
- pending chunk FTS is rebuilt by the background indexing queue;
- content bytes are never in SQLite, so deleting the index loses no captured content.

## Cross-session lazy event indexes

`scope="all"` with `crossSessionScan="lazy"` may create a derived `index.sqlite` for a historical
session that only had raw JSONL. It rebuilds `events`/`events_fts` and session metadata (`cwd`,
`raw_size`, `raw_mtime_ms`) and never creates `content/segments`. Opening another session's index
for cross-session reads uses SQLite `readOnly` mode.

## Deletion

Session deletion is manual: remove the session's `recall/sessions/<session-id>/` directory. Raw Pi
JSONL is separate and untouched. There is no cross-session garbage collector.
