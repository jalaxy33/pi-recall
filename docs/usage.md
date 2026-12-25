# Usage

## Install

From npm:

```sh
pi install npm:@jalaxy33/pi-recall
```

From GitHub:

```sh
pi install git:github.com/jalaxy33/pi-recall
```

Requires Pi and Node.js 22.19 or newer. After installing, run `/reload` in existing sessions or start a new session. Verify the `recall` tool after reload.

## Config

Config path: `~/.pi/agent/recall.json` (override with `PI_RECALL_CONFIG`). Read when the extension loads; edit then run `/reload`.

```json
{
  "offloadThresholdChars": 8000,
  "offloadKeepRecent": 4
}
```

- `offloadThresholdChars`: live tool-result offload threshold in characters; `0` disables live offload (minimum nonzero 1000).
- `offloadKeepRecent`: default `--keep-recent` for `/recall-offload`.

Precedence (high to low):

1. `/recall-offload` command-line arguments
2. `PI_RECALL_OFFLOAD_CHARS` environment variable (threshold only)
3. config file
4. built-in defaults (8000 / 4)

Other environment variables:

- `PI_RECALL_DIR`: override storage base directory (default `~/.pi/agent/recall/sessions`).
- `PI_RECALL_CONFIG`: override config file path.

## Tools

### `recall`

```text
recall({ action: "search", query, role?, limit?, max_chars? })
recall({ action: "get", entry_id, before?, after?, max_chars? })
```

- `action=search`: searches the current session's indexed entries and offloaded artifacts. Results include `entry_id` (for entries) or `artifact` id/path/match line (for artifacts), plus snippets. When both match, both get result slots.
- `action=get`: reads exact indexed entry text by `entry_id`, optionally including up to 5 neighboring entries. Truncates to `max_chars` with an explicit remaining-character notice.
- For artifact line ranges, use the built-in `read` tool with the returned path/offset/limit.

### Explicit prompt: `/recall`

```text
/recall <query>
```

Expands a prompt that tells the model to search the current session with `recall` and read the exact hits. Optional arguments default to the current conversation's earlier details. Run `/reload` after installing or updating the package.

## Command: `/recall-offload`

Dry-run by default; reports old large tool results that can be moved out of the model context.

```text
/recall-offload
/recall-offload 12000 2
/recall-offload 12000 2 apply
/recall-offload apply
/recall-offload -t 12000 -k 2 -a
/recall-offload help
/recall-offload menu
```

- Positional: `[threshold] [keepRecent] [apply|dry]`.
- `threshold`: chars; `keepRecent`: count of newest eligible results to preserve (`0` allowed).
- Flags: `-t`/`--threshold`, `-k`/`--keep-recent`, `-a`/`--apply`, `-h`/`--help`.
- `menu` (or `m`) opens an interactive UI menu in TUI mode:
  - dry-run/apply with defaults or custom values;
  - custom input titles show defaults and `leave blank to use default`;
  - apply asks for confirmation and shows the estimated move.
- Tab completion supports `help`, `menu`, `apply`, thresholds, keep-recent values, and flags.

Important:

- Dry-run never appends edits.
- Apply creates artifact files, indexes them, and appends `context_edit` pointers in the current branch.
- Raw session JSONL is unchanged.
- Apply changes the prompt prefix once; expect one prompt-cache rebuild, then the smaller prefix is cached again.
- Re-running dry-run after apply only sees results not yet replaced; recent kept results may still be eligible if `keepRecent > 0`.

## Typical workflows

### Recover a detail lost by compaction

Ask the model naturally about the earlier detail, or explicitly:

```text
Use recall action=search to find the earlier error, then recall action=get for exact text.
```

### Inspect an offloaded artifact

`recall action=search` returns something like:

```text
artifact=art_... tool=bash path=/.../artifacts/art_....txt chars=20803 lines=401 line=200
```

Then use the built-in `read`:

```text
read(path=/.../artifacts/art_....txt, offset=197, limit=7)
```

### Shrink an existing long session without summarizing

```text
/recall-offload              # review
/recall-offload 8000 4 apply # shrink old large tool results
```

## Troubleshooting

### `nothing to offload`

All over-threshold tool results in the current projection were already replaced by descriptors, or none exceed the threshold. Check with `recall action=search` before lowering the threshold. Lowering below 6000 creates many descriptors; `6000` is a reasonable aggressive setting.

### A search returns no artifact

Artifact text is indexed only for files that were offloaded and still exist. If an artifact file was deleted, its descriptor remains but FTS rebuild skips the missing file. Check `path` on the descriptor.

### Prompt cache miss after apply

Expected: `context_edit` changes the context prefix once. Subsequent requests cache the new smaller prefix.

### Config changes not applied

Config is loaded at extension startup. Run `/reload` after editing `~/.pi/agent/recall.json`. Command-line flags and `PI_RECALL_OFFLOAD_CHARS` are evaluated separately.

### Old sessions mention `history_search` / `history_read`

Those are historical transcripts from before the rename. The active tool is `recall` with `action=search` / `action=get`; old text is harmless history.
