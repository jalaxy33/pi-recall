# Storage and Recovery

## Paths

Default storage root:

```text
~/.pi/agent/recall/sessions/
  <session-id>.sqlite
  <session-id>.sqlite-wal
  <session-id>.sqlite-shm
  <session-id>/
    artifacts/
      <artifact-id>.txt
```

Overrides:

- `PI_RECALL_DIR` changes the base directory.
- `PI_RECALL_CONFIG` changes the config path (`~/.pi/agent/recall.json` by default).

Artifacts are session-scoped and not shared across sessions.

## SQLite schema

### `sessions`

Tracks last indexed session-entry sequence and session file path.

### `events` / `events_fts`

- One row per model-visible session message/content entry:
  - `session_id`, `entry_id`, `parent_id`, `seq`, `timestamp`, `role`, `kind`, `tool_name`, `text`.
- `events_fts` is FTS5 with trigram tokenizer for substring/CJK matching.
- Triggers keep FTS in sync on insert/update/delete.

### `artifacts` / `artifacts_fts`

- One row per offloaded tool result:
  - `artifact_id`, `session_id`, `tool_call_id`, `tool_name`, `path`, `chars`, `lines`, `sha256`, `created_at`, `text`.
- `artifacts_fts` is FTS5 with trigram tokenizer over full artifact text.
- Full text is stored in SQLite for search; the artifact file remains the byte source of truth.

## Artifact descriptor

When a large top-level tool result is offloaded, the persisted tool result content becomes:

```text
<artifact id="art_..." tool="bash" chars="20803" lines="401" sha256="..." path="/.../artifacts/art_....txt">
input: ...
head:
...first preview...
tail:
...last preview...
</artifact>
```

Images and structured tool metadata are preserved separately by the `tool_result` hook (`structuredContent`, original `details` merged with `recallArtifact`). Nested tool results (`parentToolCallId` set) are never offloaded.

## Rebuild semantics

On `session_start`:

1. Events are incrementally indexed from current session entries.
2. Missing artifact rows are reconstructed from descriptors found in:
   - `toolResult` message `details.recallArtifact`;
   - `<artifact ...>` descriptor text inside `context_edit` replacements.
3. Each artifact file is read and its `sha256` checked when provided.
4. Missing/corrupt artifact files are skipped without blocking session start.

To rebuild from scratch, remove the session's `.sqlite*` files and reopen the session.

## Known limitations

- Artifact files are not copied when sessions are forked/cloned; descriptors keep absolute paths. Keep the original artifact directory if forked sessions need old artifacts.
- Deleting a session does not currently garbage-collect its artifact directory.
- Export/share includes session descriptors but not artifact file contents.
- SQLite/artifacts may contain sensitive session data; treat them as private local files.
