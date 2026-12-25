# Architecture

## Goal

Keep a session's original history lossless and locally searchable while giving the model a smaller working context and reliable recall after compaction and offload.

The model is stateless; every request is a handoff from previous state to a new inference. pi-recall treats the session JSONL as the source of truth and all summaries, pointers, descriptors, and indexes as derived views.

## Non-goals

- Cross-session indexing or automatic memory.
- Replacing pi's default compaction summary.
- Vector/semantic retrieval (deferred until keyword retrieval is measured inadequate).
- Automatic per-turn context rewriting (breaks prompt cache).
- Automatic handoff commands or cross-session memory transfer.

## Invariants

1. Raw session JSONL is never modified or deleted by pi-recall.
2. Each session has its own SQLite index and artifact directory; tools only see the current session.
3. Indexes are disposable and rebuildable from JSONL plus artifact files.
4. Offloaded content is preserved byte-for-byte in artifact files; only the model-visible projection is replaced with a descriptor.
5. Normal turns do not rewrite context; context changes happen only at tool entry (new result offload) or at an explicit checkpoint (`/recall-offload --apply` / compaction evidence).
6. Source references (`entry_id`, file path, line number, sha256) are preserved so the model can verify details.

## Layers

- **L2: raw session log** — pi's JSONL tree. Lossless truth.
- **L1: derived storage**
  - per-session SQLite FTS5 for events and offloaded artifacts;
  - artifact files under the session's `artifacts/` directory;
  - compaction evidence index messages;
  - prompt-cache-safe descriptors/pointers.
- **L0: current context** — system prompt, active conversation, recent tool results, and compact descriptors/pointers.

## Runtime flows

### Normal turn

1. pi persists user/assistant/tool entries.
2. Extension incrementally indexes new entries on `session_start`, `turn_end`, `session_compact`, `session_tree` (never during a tool call, so searches do not echo the in-flight call).
3. Model may call `recall` with `action=search` or `action=get` on demand.

### Large tool result

1. A top-level `tool_result` over `offloadThresholdChars` (default 8000) is written verbatim to an artifact file.
2. The tool result content stored in the session becomes an `<artifact ...>` descriptor with id, tool, chars, lines, sha256, path, input summary, and head/tail preview.
3. Full artifact text is inserted into the session's artifact FTS table.
4. Model finds it with `recall` `action=search` (artifact hits include path and match line) and reads exact lines with the built-in `read` tool.

Nested `tool_result`s (`parentToolCallId` set) are not offloaded, so codemode scripts still receive complete nested results.

### Compaction

1. pi generates its normal summary; pi-recall does not replace it.
2. On `session_compact`, pi-recall appends `<recall-compaction-index>` with:
   - omitted entry count and first/last entry pointers;
   - recent user messages from the hidden span.
3. The index is delivered immediately when idle or via steering during an active run, so it reaches the next model request.
4. Index messages are deduplicated by compaction entry id.

### Explicit old-context offload

`/recall-offload` scans the current session projection for old over-threshold `toolResult`s:

- dry-run by default (counts, chars, estimated tokens, entry preview);
- `--apply` writes artifacts, indexes them, and appends `context_edit` entries replacing selected old tool results with descriptors;
- raw JSONL entries remain unchanged;
- each apply changes the prompt prefix once (one cache miss), then the smaller prefix is cached normally.

`--keep-recent N` preserves the newest N eligible large results; it counts eligible results, not all tool results.

### Recovery / rebuild

On `session_start`, events are rebuilt incrementally from JSONL, and missing artifact FTS rows are rebuilt from:

- `toolResult` message `details.recallArtifact`;
- `<artifact ...>` descriptors inside `context_edit` replacements.

Files are read from disk, checked against `sha256` when present, and skipped if missing/corrupt.

## Modules

| File | Responsibility |
|---|---|
| `src/index.ts` | Extension factory, hooks, tools, `/recall-offload` command/menu/completions |
| `src/store.ts` | SQLite schema, event/artifact indexing and search/read |
| `src/text.ts` | Session entry to searchable text extraction |
| `src/artifacts.ts` | Artifact file writer and descriptor builder |
| `src/compaction-index.ts` | Deterministic evidence index builder |
| `src/offload-old.ts` | Selection of old tool results for checkpoint offload |
| `src/artifact-rebuild.ts` | Descriptor extraction for index rebuild |
| `src/config.ts` | Config/env loading and precedence |

## Key decisions

- **No cross-session index**: sessions may use different models, tools, rules, and personas; mixing risks wrong constraints and privacy leaks. Explicit file handoff remains a user workflow, not an index.
- **Compaction is a handoff too**: summary, evidence index, and explicit handoff are the same kind of derived view; the raw log stays authoritative.
- **Store original tool output, not a second summary**: offload descriptors are metadata + previews; full content stays searchable/readable.
- **No per-turn rewriting**: avoids prompt-cache churn; only entry-time or explicit checkpoint changes.
- **8000 chars / keep 4**: chosen from local session analysis: ~16% of tool results exceed 8000 chars but account for ~63% of tool-result characters; descriptors cost ~2290 chars (~650 tokens), so 8000 keeps a healthy net win without creating excessive pointers. `keepRecent=4` retains recent working context with modest net savings loss.

## Findings that changed the design

- **Tool output dominates growth**: 65–86% of context characters in long local sessions came from bash/codemode results, so offloading tool results is higher leverage than changing the summarizer.
- **Descriptor cost sets the floor**: descriptors are ~2290 chars (~650 tokens); offloading below ~6000 chars has weak net benefit. 8000 captures ~63% of tool-result characters from ~16% of results on local sessions.
- **Don't index during tool calls**: indexing at `turn_end` / lifecycle boundaries instead of inside a `recall` call removed latency spikes and self-echo results.
- **Old-context shrinking must be explicit**: one checkpoint apply is one cache rebuild; automatic per-turn rewrite would thrash the cache.
- **Artifact FTS must be rebuildable**: storing descriptors in JSONL/context edits is not enough for search recovery; descriptors must carry id/path/sha/lines and rebuild reads files back.
- **Short CJK queries need ranking**: trigram FTS cannot match <3-char queries; LIKE fallback returns recent results without relevance ranking.

## Alternatives considered

| Decision | Chosen | Rejected | Why |
|---|---|---|---|
| Compaction recovery | Keep pi summary + evidence index + exact retrieval | Better summary prompt; summary-only | Summary is lossy and drift accumulates; raw log already exists locally |
| Search | SQLite FTS5 trigram + metadata filters | Vector/hybrid retrieval first | Fast, deterministic, no embedding dependency; vector addresses semantic recall, not speed; add only if evaluation shows vocabulary-mismatch misses |
| Context growth control | Offload large tool results to immutable artifacts + descriptors | Truncate outputs; per-turn dynamic pruning | Truncation loses information; per-turn pruning breaks prompt cache |
| Old context shrink | Explicit `/recall-offload` with `context_edit` pointers | Automatic pruning every turn; automatic old-context rewrite | Explicit checkpoint changes prefix once and keeps raw JSONL; per-turn rewriting invalidates cache |
| Index scope | One SQLite index per session | Global cross-session index | Sessions may differ in model, tools, rules, cwd, and persona; mixing risks wrong constraints and privacy leaks |
| Handoff | User-level explicit file workflow | Built-in cross-session handoff command | Same nature as compaction; current scope is single-session recall |

## Tradeoffs and failure modes

- **Descriptor cost**: each artifact descriptor is ~2290 chars (~650 tokens). Offloading content below ~6000 chars has weak net benefit; 8000 is the default balance.
- **Cache miss on apply**: `context_edit` changes the prompt prefix once. Subsequent turns cache the smaller prefix. Avoid frequent small applies.
- **Artifact lifecycle**: artifacts are not garbage-collected when a session is deleted; fork/clone copies JSONL descriptors but not artifact files; export/share does not include artifact content. Keep original artifact directories if old sessions/forked branches need them.
- **Missing/corrupt artifacts**: rebuild skips missing files or sha256 mismatches without blocking session start; the descriptor remains as a pointer to an unavailable file.
- **Retrieval dependence**: offloaded content only helps if the model searches/reads it. Prompt guidelines cover the common case, but model behavior is not guaranteed.
- **Keyword limits**: FTS handles identifiers, paths, errors, and exact phrases well; very short Chinese queries (<3 chars) fall back to LIKE with limited relevance ranking; paraphrase/synonym queries may miss.
- **Search result shape**: entries and artifacts are ranked separately and then quota-balanced; a small `limit` may hide lower-ranked hits from either source. Header shows total counts.
- **Compaction evidence scope**: the evidence index lists recent hidden user messages and entry ranges, not every assistant/tool detail; exact details rely on retrieval.
- **Privacy**: session JSONL, SQLite, and artifact files may contain secrets. They are local files with normal filesystem permissions and session-scoped isolation.

## Future work

- Artifact cleanup/GC for deleted sessions and explicit lifecycle commands.
- Artifact copy or portable references for fork/clone/export.
- Improve short-query ranking (role/occurrence scoring or CJK bigram index).
- Task-level evaluation of retrieval benefit and proactive tool use on real long sessions.
- Decide whether automatic checkpoint offload is worth its cache-miss cost.
- Add semantic/hybrid retrieval only after evaluation shows meaningful paraphrase-miss rates.
