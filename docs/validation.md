# Validation

## Automated checks

```sh
cd ~/Repos/experiments/pi-recall
bun install
bun run test        # unit checks
bun run test:e2e    # real Pi SDK session + fake model stream
bun run test:all
bun run typecheck
bun run eval        # offline per-session retrieval benchmark
```

Current coverage:

- entry text extraction and non-content skips;
- bilingual FTS search, AND→OR fallback, role filters;
- exact read, neighbor window, truncation;
- persistence across reopen;
- current-session tool registration and incremental indexing;
- per-session isolation;
- compaction evidence index (manual + automatic);
- large tool result offload, descriptor/artifact verification, artifact FTS, line match;
- mixed entry/artifact result quota;
- `recall-offload` dry-run/apply/positions/flags/help/menu/completions;
- artifact FTS rebuild after SQLite deletion;
- config loading/env precedence/invalid fallback.

`eval` is read-only and model-free: it indexes a session into a temp SQLite DB, samples entries hidden by the latest compaction, and reports keyword hit@1/hit@5 and snippet-vs-source reduction.

## Isolated live validation

Use temp dirs to avoid touching real sessions/config:

```sh
EVAL=$(mktemp -d /tmp/pi-recall-verify.XXXXXX)
mkdir -p "$EVAL/work/.pi" "$EVAL/sessions" "$EVAL/recall"
cat > "$EVAL/work/.pi/settings.json" <<'JSON'
{ "compaction": { "enabled": true, "keepRecentTokens": 200 } }
JSON
cat > "$EVAL/recall.json" <<'JSON'
{ "offloadThresholdChars": 8000, "offloadKeepRecent": 4 }
JSON

cd "$EVAL/work"
PI_RECALL_DIR="$EVAL/recall" PI_RECALL_CONFIG="$EVAL/recall.json" \
pi --session-dir "$EVAL/sessions"
```

Then `/name recall-verify`.

### Scenarios

1. **Basic recall**
   - Seed `VERIFY_ALPHA` / `VERIFY_BETA` facts.
   - `recall({ action: "search", query: "VERIFY_ALPHA", limit: 3 })` then `recall({ action: "get", entry_id })`.
   - Confirm entry pointers, exact text, no current-call echo.

2. **Short Chinese query**
   - Search `"灯塔"`.
   - Confirm relevant entries return and current call does not self-index.

3. **Automatic artifact offload**
   - Run a bash command printing 401 lines with `VERIFY_ARTIFACT_MARKER token=K9-771-QUARTZ` at line 200.
   - Confirm result is `<artifact ...>` descriptor, artifact file exists, full text has 401 lines.
   - `recall({ action: "search", query: "VERIFY_ARTIFACT_MARKER", limit: 10 })` returns artifact hit with `line=200`.
   - `read(path, offset=197, limit=7)` returns exact line 200 text.

4. **Explicit old-context offload**
   - Generate old >8000-char outputs.
   - `/recall-offload` dry-run; `/recall-offload 8000 4 apply`.
   - Confirm JSONL gains `context_edit` entries, raw entries unchanged, artifact FTS hit, next request has one cache rebuild.
   - Re-run dry-run: selected entries should disappear.

5. **Menu/config**
   - `/recall-offload menu`: custom inputs show defaults and `leave blank to use default`; cancel leaves no edits.
   - Edit config, `/reload`, verify new defaults.
   - Env `PI_RECALL_OFFLOAD_CHARS` overrides file threshold.

6. **Compaction**
   - `/compact` with small `keepRecentTokens`.
   - Confirm `compaction` + `pi-recall-compaction-index` entries, hidden entry pointers, and recovery through `recall` search/get.
   - Confirm no duplicate index.

7. **Isolation**
   - New session cannot find `VERIFY_ALPHA`.
   - Confirm separate SQLite files.

8. **Rebuild**
   - Close temp session, move/delete `<session-id>.sqlite*`, reopen.
   - Confirm events and artifacts rebuild from JSONL/descriptor files; artifact search works; missing artifact files are skipped.

## Acceptance criteria

- All automated checks pass.
- Offloaded content is byte-identical to artifact files; original JSONL entries unchanged.
- Context token usage drops after apply; one cache rebuild only.
- Compaction evidence index present and deduplicated.
- No cross-session results.
- Config precedence and reload behavior correct.
- Rebuild works from JSONL + artifacts alone.
