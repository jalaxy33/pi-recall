# pi-recall

Per-session, lossless local memory for Pi. It keeps the full session history and captured tool
outputs searchable while letting the model work from a smaller context and recover exact details on
demand. Raw session JSONL is never rewritten.

## Features

- **Lossless content store** — tool outputs, spill files, images, and structured results are chunked,
  compressed with zstd, and stored in append-only session segments.
- **Agent-first retrieval** — a single `recall` tool searches entries and content records, then reads
  exact text or images by `entry_id`, `record_id`, `chunk_id`, or continuation `cursor`.
- **Compaction evidence index** — clean compaction appends a small index of hidden entries; the
  default Pi summary stays untouched.
- **Tool-result offload** — oversized results are replaced in context with descriptors while their
  full content stays searchable. `/recall-offload` applies the same operation explicitly to old
  results (dry-run, apply, menu, flags, completions).
- **Per-session isolation by default** — every session has its own `index.sqlite` and content
  segments; no global memory. Explicit `scope="all"` can read past sessions from raw JSONL, with
  optional lazy per-session event indexes (`crossSessionScan: "raw" | "lazy"`).
- **Rebuildable index** — deleting `index.sqlite` rebuilds record metadata and FTS from segments and
  re-indexes events from the session history.
- **Explicit prompt** — `/recall <query>` expands a prompt that forces history search and exact read.
- **Runtime requirement** — Node.js >= 22.19.0 with built-in `node:sqlite` and zstd.

## Install

```sh
pi install npm:@jalaxy33/pi-recall
```

From Git:

```sh
pi install git:github.com/jalaxy33/pi-recall
```

After installing, run `/reload` or start a new session. Verify the `recall` tool exists.

## Tools

```js
recall({ action: "search", query: "TS2322", role: "toolResult", limit: 5, max_chars: 600 })
recall({ action: "search", query: "spill marker", kind: "spill", tool: "bash", limit: 10 })
recall({ action: "search", query: "偏好", scope: "all" })
recall({ action: "count", query: "first-principles", role: "user", scope: "all" })
recall({ action: "get", entry_id: "raw-entry-id", session: "<other-session-id>" })
recall({ action: "get", record_id: "rec_...", session: "<other-session-id>" })
recall({ action: "get", entry_id: "70ba1229", before: 1, after: 1, max_chars: 4000 })
recall({ action: "get", record_id: "rec_0123456789abcdef", max_chars: 8000 })
recall({ action: "get", cursor: "eyJyIjoi..." })
```

- `action=search` searches current-session entries and captured content chunks. Results return
  `entry_id` snippets or record/chunk hits with `cursor`, line info, and source metadata.
- `action=count` returns complete match counts (not top-k snippets): `totalEntries`,
  `totalRecords`, and per-session counts, respecting `role`/`kind`/`tool` filters and `scope`.
- `action=get` reads an exact entry by `entry_id` (with up to 5 neighbors), or reads captured content
  by `record_id`, `chunk_id`, or `cursor`. Truncated reads return `next_cursor` for continuation.
- Image records return image content blocks; structured results are stored and searchable as JSON.
- Default is session-scoped. `scope: "all"` is opt-in and searches other Pi sessions read-only;
  `session` on `get` addresses a source session from a cross-session hit.

## Commands

| Command | Action |
|---|---|
| `/recall <query>` | explicit prompt to search history with `recall` |
| `/recall-offload` | dry-run with configured defaults |
| `/recall-offload 12000 2` | dry-run with threshold 12000, keepRecent 2 |
| `/recall-offload 12000 2 apply` | apply that offload |
| `/recall-offload apply` | apply with configured defaults |
| `/recall-offload menu` | interactive UI menu |
| `/recall-offload help` | usage and examples |

## Compaction

On `session_compact`, pi-recall appends a `pi-recall-compaction-index` custom message containing the
hidden entry range, recent user messages, and a reminder to use `recall` for exact source text. The
default compaction summary is unchanged.

## Storage

```text
~/.pi/agent/recall/sessions/<session>/
  index.sqlite                 # events + record/chunk metadata + contentless FTS
  content/segments/*.pack      # immutable append-only zstd/raw chunk segments
```

- `content/segments` holds canonical captured content (spills, tool results, images, structured JSON).
- `index.sqlite` is rebuildable metadata and search indexes; raw session JSONL remains the event
  source of truth.
- Chunks are bounded (~64KB, newline/UTF-8-safe), zstd-compressed when smaller, otherwise `raw`.
- Existing local cache directories from older pi-recall versions can be removed.

## Configuration

Config path: `~/.pi/agent/recall.json` (`PI_RECALL_CONFIG` overrides). Read when the extension loads;
edit then run `/reload`. Optional editor validation schema:
`schema/recall.schema.json` (add `"$schema": "https://raw.githubusercontent.com/jalaxy33/pi-recall/main/schema/recall.schema.json"`).

| Key | Default | Meaning |
|---|---|---|
| `offloadThresholdChars` | `4000` | replace tool results larger than this in model context; `0` disables replacement (capture still records spills/images/structured content) |
| `offloadKeepRecent` | `4` | default `--keep-recent` for `/recall-offload` |
| `crossSessionScan` | `lazy` | `raw` scans JSONL only; `lazy` uses fresh per-session indexes and builds missing event indexes in background; no global index |

Precedence for offload threshold: command arguments > `PI_RECALL_OFFLOAD_CHARS` > config file > defaults.

Environment:

| Variable | Meaning |
|---|---|
| `PI_RECALL_DIR` | override storage base directory (default `~/.pi/agent/recall/sessions`) |
| `PI_RECALL_CONFIG` | override config file path |
| `PI_RECALL_OFFLOAD_CHARS` | override offload threshold |
| `PI_RECALL_CROSS_SESSION_SCAN` | override `crossSessionScan` (`raw` or `lazy`) |
| `PI_RECALL_SESSIONS_DIR` | override raw Pi sessions directory discovery (default `<agentDir>/sessions`) |

## Behavior notes

- Indexing events runs at `session_start`, `turn_end`, `session_compact`, and `session_tree`; never
  inside a retrieval tool call.
- Content chunk FTS indexing runs in a background batch queue; unindexed chunks are scanned as a
  fallback so searches do not miss pending content.
- `/recall-offload --apply` changes the context prefix once per apply (one prompt-cache rebuild).
- Forked/cloned sessions copy the previous session's content segments when available.
- Captured image/structured content is returned by `recall action=get`.
- `scope="all"` searches raw JSONL entries across all local Pi sessions; `lazy` may create derived
  `recall/sessions/<id>/index.sqlite` event indexes for previously unindexed sessions, but never
  writes raw JSONL and never creates global cross-session indexes. Historical spills not present in
  raw JSONL cannot be recovered from unindexed sessions.

## Limits

- Keyword retrieval only; no vector search. Short (<3 char) queries fall back to chunk scanning.
- Retrieval depends on the model choosing to call `recall`; `/recall <query>` forces it.
- Cross-session `scope="all"` reads raw JSONL on demand and returns entry hits; only sessions with
  existing recall indexes expose captured record/spill hits. Cross-session `get` for a record
  requires a fresh target recall index; raw entry gets work for any raw JSONL session.
- Session deletion should remove the session's pi-recall directory; no automatic cross-session GC.
- `/export` does not include pi-recall content segments.

## Docs

- [Architecture](docs/architecture.md)
- [Storage](docs/storage.md)
- [Usage](docs/usage.md)
- [Validation](docs/validation.md)
- [License](LICENSE)
