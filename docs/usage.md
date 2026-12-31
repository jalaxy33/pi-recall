# Usage

## Configuration

Config path: `~/.pi/agent/recall.json` (override with `PI_RECALL_CONFIG`). Read when the extension
loads; edit then run `/reload`. The package includes `schema/recall.schema.json`; configs can set
`"$schema": "https://raw.githubusercontent.com/jalaxy33/pi-recall/main/schema/recall.schema.json"`
for editor validation/completion.

| Key | Default | Meaning |
|---|---|---|
| `offloadThresholdChars` | `4000` | replace larger tool results in context; `0` disables context replacement but still captures spills/images/structured content |
| `keepRecentTurns` | `8` | recent assistant-tool turns kept complete at checkpoint; older thinking/tool calls/results are trimmed to visible text, bounded tool clues, and one merged recall notice; `0` disables window trimming |
| `autoTrimRatio` | `0.6` | auto checkpoint high-water as a fraction of model context window (0–1); `0` disables automatic trimming; warns once at 90% of this ratio |
| `crossSessionScan` | `lazy` | `raw` scans JSONL only; `lazy` scans JSONL for missing/stale sessions and builds per-session event indexes in background |

Precedence for threshold: `/recall-offload` arguments > `PI_RECALL_OFFLOAD_CHARS` > config > defaults.

Environment:

- `PI_RECALL_DIR`: override storage base directory.
- `PI_RECALL_CONFIG`: override config path.
- `PI_RECALL_OFFLOAD_CHARS`: override threshold.
- `PI_RECALL_AUTO_TRIM_RATIO`: override the auto-trim ratio (0–1).
- `PI_RECALL_CROSS_SESSION_SCAN`: override `raw`/`lazy` cross-session scanning.
- `PI_RECALL_SESSIONS_DIR`: override raw Pi sessions directory for discovery.

## Tools

### `recall`

```text
recall({ action: "search", query, kind?, tool?, role?, limit?, max_chars?, scope? })
recall({ action: "count", query, kind?, tool?, role?, scope? })
recall({ action: "get", entry_id?, record_id?, chunk_id?, cursor?, before?, after?, max_chars?, session?, include_thinking? })
```

- `action=search`: searches current-session entries and captured content chunks. Limits: `limit`
  1–20 default 5; `max_chars` snippet 200–4000 default 600. Results include entry hits and
  record hits with `record_id`, kind/tool/size metadata, match line/source when present, and a
  compact `cursor`.
- `action=count`: complete count of matching entries and distinct records, with per-session
  breakdown. It uses AND term matching, ignores `limit`, returns no snippets, and supports
  `role`/`kind`/`tool` plus `scope="all"` (raw/lazy rules apply). Use it for questions like
  “统计所有历史里 first-principles 出现几次”; for skill invocations combine `role: "user"` with
  the exact marker query, e.g. `query: "<skill name=\"first-principles\""`.
- `action=get`:
  - `entry_id` reads exact entry text with optional `before`/`after` neighbors (max 5);
    `include_thinking: true` reads the original raw JSONL entry and includes its thinking blocks
    (default search/get still omit thinking);
  - `record_id` reads captured content from the start;
  - `chunk_id` reads a specific chunk;
  - `cursor` continues from a search hit or previous truncation;
  - `max_chars` total output 20–100000 default 8000; truncation returns `next_cursor`.
- Image records return an image content block; structured JSON records are searchable/readable text.
- `scope` defaults to `"current"`. `scope: "all"` searches other Pi sessions read-only across
  raw JSONL; `crossSessionScan` controls whether missing/stale per-session event indexes are built
  lazily in the background (`lazy`) or never written (`raw`). No global index is created.
- `session` on `action=get` selects the source session from a `scope="all"` hit. A raw JSONL entry
  can be read for any historical session; record/cursor reads need that session's recall index.

### Explicit prompt: `/recall`

```text
/recall <query>
```

Expands a prompt instructing the model to search with `recall` and read the exact hits. Without
arguments it asks for earlier details from the current conversation.

### Cross-session query example

```text
recall({ action: "search", query: "我的偏好", scope: "all", limit: 10 })
recall({ action: "count", query: "first-principles", role: "user", scope: "all" })
recall({ action: "get", entry_id: "raw-entry-id", session: "<source-session-id>" })
```

Only use `scope: "all"` when the user explicitly asks to review past sessions/history. `raw` mode
never creates caches for other sessions; `lazy` mode creates only per-session derived event indexes
(`index.sqlite`) in the background, never content segments and never a global cross-session index.

## Command: `/recall-offload`

```text
/recall-offload
/recall-offload 12000 8
/recall-offload 12000 8 apply
/recall-offload apply
/recall-offload -t 12000 -k 8 -a
/recall-offload help
/recall-offload menu
```

- Default is dry-run: reports old tool-result offload counts and old assistant-turn trim counts.
- `apply` captures selected old tool results into content records, replaces large results with
  descriptors, and collapses old assistant thinking/tool calls/tool results beyond `keepRecentTurns`:
  visible assistant text stays, tool calls/error results leave a bounded `[trimmed: ...]` clue,
  thinking is removed, and paired tool results are hidden; next request rebuilds its prompt prefix
  once.
- `keepRecentTurns` keeps the most recent N assistant-tool turns complete; `0` disables window
  trimming (`-k/--keep-turns`). Auto-trim uses `autoTrimRatio` (default 0.6 of contextWindow;
  `0` disables), warns once at 90% of the ratio, and latches until usage falls below the threshold.
- `menu` provides interactive selection and custom values; argument completion is supported.

## Workflows

### Recover a detail after compaction

```text
recall({ action: "search", query: "blue-green", limit: 5 })
```

Then:

```text
recall({ action: "get", entry_id: "70ba1229", before: 1, after: 1 })
```

### Search inside a full captured spill

```text
recall({ action: "search", query: "HOOK_SPILL_MARKER_3319", kind: "spill" })
```

Take the returned cursor or record id:

```text
recall({ action: "get", cursor: "rec_...:0:8000" })
recall({ action: "get", record_id: "rec_...", max_chars: 8000 })
```

Continue while `next_cursor` is shown.

### Inspect an image or structured result

```text
recall({ action: "search", query: "STRUCTURED_TOKEN_5521", kind: "structured" })
recall({ action: "get", record_id: "rec_..." })
```

Image records return an image block; structured records return JSON text.

## Troubleshooting

- `pi-recall requires Node.js >= 22.19.0` — run Pi with a supported Node version.
- `pi-recall requires node:zlib zstd support` — use an official Node build with zstd.
- `No matching history entries or content records in this session.` — try different keywords; short
  (<3 char) queries use scan fallback and may be slower.
- `recall action=get requires entry_id, record_id, chunk_id, or cursor` — pass a locator from search.
- `record ... was not found in this session` — records are session-scoped; do not reuse ids across
  sessions.
- Old local cache from pi-recall 0.1/0.2 lives at `~/.pi/agent/recall/sessions/<id>.sqlite` and
  `<id>/artifacts/`; remove it after upgrading.
