# pi-recall

Per-session, local, searchable history for Pi's retrieval-based context. Keeps pi's compaction
summary, offloads large tool output verbatim to local artifact files, and gives the model
a `recall` tool (`action=search` / `action=get`) to recover exact details on demand. Does not share memory
across sessions.

## Highlights

- **Compaction without losing the plot** — pi's summary stays untouched, while a pointer-rich
  `recall-compaction-index` and exact entry lookup keep omitted details recoverable.
- **Lossless tool-output offload** — top-level tool results over 8,000 chars move verbatim to
  local artifacts; only a compact descriptor stays in context, with full text searchable and
  readable by line. `/recall-offload` can shrink existing large tool results the same way.
- **Disposable, rebuildable index** — per-session SQLite/FTS data rebuilds from session JSONL plus
  artifact files, including artifact FTS from descriptors.
- **Session-isolated and cache-friendly** — no cross-session index or automatic memory mixing;
  no per-turn context rewriting, only entry offload or explicit checkpoints.
- **Terminal workflow** — `/recall-offload help|menu`, positional or short flags, argument tab
  completion, config file with env/CLI overrides.

## Install

From npm:

```bash
pi install npm:@jalaxy33/pi-recall
```

From GitHub:

```bash
pi install git:github.com/jalaxy33/pi-recall
```

Requires Pi and Node.js 22.19 or newer. Then run `/reload`, or start a new session.

## Tools

```js
recall({ action: "search", query: "TS2322", role: "toolResult", limit: 5, max_chars: 600 })
recall({ action: "search", query: "RECALL_EVIDENCE_7319", limit: 10 })
recall({ action: "get", entry_id: "70ba1229", before: 1, after: 1, max_chars: 4000 })
```

- `recall({ action: "search", query, role?, limit?, max_chars? })` searches the current session's
  indexed entries and offloaded artifacts. Returns `entry_id` snippets, or artifact id/path/match
  line. When both match, both get result slots.
- `recall({ action: "get", entry_id, before?, after?, max_chars? })` reads exact indexed entry text,
  optionally with up to 5 neighboring entries; truncation reports remaining characters.
- For an artifact hit, use the built-in `read` tool with the returned `path`, `offset`, `limit`.
- Ordinary turns are unchanged: indexing runs at `session_start`, `turn_end`, `session_compact`,
  and `session_tree`, never inside a search call.

## Commands

| Command | Action |
| --- | --- |
| `/recall <query>` | explicit prompt to search history with `recall` |
| `/recall-offload` | dry-run with configured defaults |
| `/recall-offload 12000 2` | dry-run with threshold 12000, keepRecent 2 |
| `/recall-offload 12000 2 apply` | apply that offload |
| `/recall-offload apply` | apply with configured defaults |
| `/recall-offload menu` | interactive UI menu (custom values show defaults; blank uses default) |
| `/recall-offload help` | usage and examples |

`[threshold] [keepRecent] [apply|dry]` is positional; flags `-t/--threshold`, `-k/--keep-recent`,
`-a/--apply`, `-h/--help` also work. Tab completion suggests commands, thresholds, keepRecent
values, and flags.

Dry-run never changes context. Apply writes old full outputs to local artifacts, indexes them for
recall action=search, and appends `context_edit` pointers. Raw session JSONL is unchanged. The next
request rebuilds its prompt prefix once; the smaller prefix is cached normally afterwards.

## Configuration

Config file: `~/.pi/agent/recall.json` (`PI_RECALL_CONFIG` overrides path). Read when the extension
loads; edit and run `/reload`.

```json
{
  "offloadThresholdChars": 8000,
  "offloadKeepRecent": 4
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `offloadThresholdChars` | `8000` | live tool-result offload threshold in chars; `0` disables live offload |
| `offloadKeepRecent` | `4` | default `--keep-recent` for `/recall-offload` |

Environment variables:

| Variable | Meaning |
| --- | --- |
| `PI_RECALL_CONFIG` | config file path |
| `PI_RECALL_DIR` | storage base directory (default `~/.pi/agent/recall/sessions`) |
| `PI_RECALL_OFFLOAD_CHARS` | overrides `offloadThresholdChars` |

Precedence: command-line arguments > `PI_RECALL_OFFLOAD_CHARS` > config file > defaults.

## Security and limits

- Session text and full tool outputs are stored locally in SQLite and artifact files under
  `~/.pi/agent/recall/`; they may contain secrets and inherit normal filesystem permissions.
  Tools are session-scoped and never query another session.
- Offloaded content needs an extra retrieval/read round trip; descriptors cost ~650 tokens each.
- `/recall-offload --apply` causes one prompt-cache miss; repeated small applies are wasteful.
- Artifacts are not copied on fork/clone, garbage-collected on session deletion, or included in
  export/share.
- Keyword search does not cover semantic paraphrases; short Chinese queries (<3 chars) fall back to
  LIKE without BM25 ranking.
- Retrieval depends on the model choosing to call `recall`.

## More

- [Usage](docs/usage.md)
- [Architecture](docs/architecture.md)
- [Storage and recovery](docs/storage.md)
- [Validation](docs/validation.md)

## Development

```bash
bun install
bun run test
bun run test:e2e
bun run typecheck
bun run eval
```

## License

MIT
