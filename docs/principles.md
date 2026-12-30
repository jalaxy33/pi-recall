# Design Rules and Working Rules

Design rules constrain the extension; working rules constrain changes to the project. A rule must
survive a change of implementation, have a pass/fail test, and name a concrete behavior that breaks
it. Keep file names, line numbers, settings, and current measurements out of the rules.

## Revising these rules

Before changing this document, show the user the proposed changes, the reasons and their effects.
Change it only after explicit approval.

## Part one: design rules

### 1. Raw history is the source of truth

**Rule.** Never rewrite or delete raw Pi session history. Summaries, descriptors, indexes, and
caches are derived views that can be discarded and rebuilt.

**Good example.** Deleting an index loses search speed until it is rebuilt, not the original text.

**Bad example.** Replacing the raw session entry with a summary because it makes the index smaller.

### 2. Content and index are separate

**Rule.** Captured content is immutable and lossless; search metadata and full-text indexes are
rebuildable and bounded. No index row may require loading an unbounded content blob.

**Good example.** A large output is stored as bounded chunks in immutable segments; SQLite stores
locations, metadata, and FTS terms.

**Bad example.** Putting an entire arbitrary-size tool output into one SQLite text row.

### 3. Lossless before truncation

**Rule.** When a tool exposes a full spill file, capture that file as the canonical content instead
of saving only the truncated text visible to the model.

**Good example.** A truncated command result still yields a searchable full spill record.

**Bad example.** Saving only the 50KB preview because that is what the model saw.

### 4. Sessions are isolated by default

**Rule.** Retrieval sees only the current session unless the user explicitly asks for past sessions.
Cross-session reads are read-only and never create a global cross-session index or inject other
sessions into normal context.

**Good example.** A normal question searches the current session; an explicit history request can
search raw past sessions read-only.

**Bad example.** Searching every session on every question or silently merging another session's
memory into the current one.

### 5. Context changes only at defined boundaries

**Rule.** Between checkpoints, context grows by appending messages only. Entry-time descriptors are
deterministic and immutable; older-turn trimming happens only at an explicit checkpoint or a
configured high-water checkpoint, not by rewriting old messages every turn.

**Good example.** A large tool result becomes a descriptor once; recent turns stay complete while
older tool/thinking turns are trimmed only at a checkpoint.

**Bad example.** Moving a window every turn by rewriting messages near the start of the prompt.

### 6. Retrieval is on demand and attributable

**Rule.** The model receives short pointers and retrieves exact text when needed. Search results
carry their source (session, entry or content record, provenance), and missing history is a retrieval
question rather than a reason to guess.

**Good example.** A descriptor points to a record; a search hit identifies its source and can be read
back with a cursor.

**Bad example.** Injecting full old outputs into every request or answering from a lossy summary
without a way to verify the source.

### 7. Runtime prerequisites fail loudly

**Rule.** Required runtime capabilities are explicit and checked at load. Do not silently substitute
external commands or degrade to a different storage contract.

**Good example.** The extension reports an unsupported Node runtime instead of writing unreadable
content chunks.

**Bad example.** Falling back to a platform-specific compression binary because the runtime API is
missing.

## Part two: working rules

### 1. Measure before adding retrieval complexity

**Rule.** Add semantic retrieval or a new index only after real queries show keyword retrieval is
insufficient. Prefer a measured gap over an assumed one.

**Good example.** Compare hit rates on real queries before proposing vector search.

**Bad example.** Adding an embedding pipeline because "search might be semantic".

### 2. Test the real failure mode

**Rule.** A change is verified against the scenario that motivated it, plus a regression case that
would pass under the old behavior. Unit checks alone do not establish the outcome.

**Good example.** Verify a captured spill after its temporary file disappears and confirm the
original output can be searched and read.

**Bad example.** Checking only that a row exists after capture.

### 3. Keep documentation layered

**Rule.** The README is a short user quickstart. Specific behavior lives in usage, storage,
architecture, design, and validation documents; principles stay implementation-independent.

**Good example.** README lists features, requirements, install, and a minimal quick start.

**Bad example.** Expanding the README with schema details, flags, and storage internals.

### 4. State limits and tradeoffs

**Rule.** Document what a design does not do and what it costs. A missing limitation is a defect in
the design record, not a neutral omission.

**Good example.** Recording that keyword search misses paraphrases and that checkpoint trimming
costs one prompt-cache rebuild.

**Bad example.** Claiming lossless retrieval without noting that historical spills from unindexed
sessions cannot be recovered.
