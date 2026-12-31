# pi-recall

Per-session, lossless local memory for Pi. Keep the full session history and captured tool outputs
searchable while the model works from a smaller context and retrieves exact details on demand. Raw
session JSONL is never rewritten.

## Features

- **Lossless local memory** — full session history and captured tool outputs stay searchable; raw
  JSONL is never rewritten.
- **Agent-first retrieval** — one `recall` tool searches and reads exact entries, content, images,
  and structured results.
- **Compaction support** — compaction adds recall pointers without replacing Pi's summary.
- **Tool-result offload** — large tool results become compact descriptors while full content stays
  searchable.
- **Checkpoint window trimming** — checkpoints keep recent turns complete and remove older
  tool/thinking content, leaving one merged recall notice.
- **Per-session by default** — sessions stay isolated; explicit cross-session recall is read-only.
- **Rebuildable indexes** — indexes can be deleted and rebuilt from raw history and content segments.
- **Explicit prompt** — `/recall <query>` forces history search and exact read.

## Requirements

- Node.js >= 22.19.0 with built-in `node:sqlite` and zstd.

## Install

```sh
pi install npm:@jalaxy33/pi-recall
```

From Git:

```sh
pi install git:github.com/jalaxy33/pi-recall
```

After installing, run `/reload` or start a new session.

## Quick start

```text
recall({ action: "search", query: "error text" })
recall({ action: "get", entry_id: "<entry-id>" })
/recall <query>
/recall-offload
/recall-offload apply
```

Default is session-scoped. Configuration lives in `~/.pi/agent/recall.json`; edit then `/reload`.
See [Usage](docs/usage.md) for tools, commands, configuration, and cross-session recall.

## Docs

- [Design](docs/design.md)
- [Principles](docs/principles.md)
- [Architecture](docs/architecture.md)
- [Storage](docs/storage.md)
- [Usage](docs/usage.md)
- [Validation](docs/validation.md)
- [License](LICENSE)
