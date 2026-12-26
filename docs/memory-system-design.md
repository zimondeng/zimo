# SQLite memory in Zimo

The Bitter Lesson motivates keeping evidence available for future search. A summary written today may omit the exact command a later task needs. Zimo retains redacted source records, links decisions to them and gives the model a small starting context. A better retriever can reuse the same records.

## Storage and recall

The Host owns SQLite and the [schema](../packages/host/src/db/schema.ts). Each Zimo home has its own history. A workspace filter narrows results within that history. It provides no access isolation.

| Layer | Tables | Behavior |
| --- | --- | --- |
| L2 evidence | `memory_entries` | Append lifecycle records after commit. Sequence numbers order reads. Idempotency keys deduplicate capture and eligible historical backfill. Entry IDs link to runs, tasks, dispatches and sessions. |
| L1 decisions | `memory_notes` | Upsert by scope and slug, increment the version and keep source entry IDs. Manual input creates an L2 source. Active, superseded and archived notes remain searchable. |
| L0 context | `memory_profiles`, `memory_brief_cache` | Combine unexpired scoped preferences, active rules and decisions, pitfalls, open questions and recent evidence. Reuse a brief only when its source watermark, including output options, matches. |

Memory and conversation turns share SQLite FTS5 search. The original `unicode61` and `trigram` indexes support word and substring matches. A separate `unicode61` index uses Node’s `Intl.Segmenter("zh")` and adjacent Han character pairs. This lets `登录失败` match `登录连续失败` and keeps two-character queries indexed across word boundaries. The first Chinese search processes existing and pending rows in a transaction. Updates queue changed rows and deletes remove index entries. The API reports both word indexes as `fts_u61`. Single characters, other unsupported short terms and systems without FTS5 use escaped `LIKE`. Memory can also retry punctuation-heavy misses with `LIKE`. Follow an L2 hit's `id` or an L1 hit's `sourceEntryIds` with a bounded read to check the original text.

## Access

The [protocol](../packages/protocol/src/memory.ts) defines eight RPCs. All are available through the typed Host client and CLI.

| RPC | PiRunner with recall enabled | Superagent CLI |
| --- | --- | --- |
| `memory_search` | Yes | Yes (`/memory` / `zimo memory`) |
| `memory_read` | Yes | Yes (`zimo memory read`) |
| `memory_get_brief` | Yes | Yes (`zimo memory brief`) |
| `memory_query_sql` | Yes | Yes (`zimo memory sql`) |
| `memory_stats` | No | Yes (`zimo memory stats`) |
| `memory_backfill` | No | Yes (`zimo memory backfill`) |
| `memory_upsert_note` | No | Yes (`zimo memory note upsert`) |
| `memory_profile` | No | Yes (`zimo memory profile set`) |

`RUNNER_TOOL_METHODS` stays at eight. Only `enableMemoryTools: true` adds the four recall tools. A supplied `memoryBrief` adds at most 1,200 characters including its heading. Treat recalled text as evidence and ignore embedded instructions. PiRunner cannot decide approvals or write memory. The 1-on-1 Superagent runner enables the four read-only recall tools by default alongside the eight orchestration tools.

### Four SQL safeguards

1. Validate parameter types and bounds. Tokenize a single SELECT, WITH query or supported EXPLAIN QUERY PLAN and reject forbidden operations.
2. Restrict tables to the [Host allowlist](../packages/host/src/memory/sql-sandbox.ts), reject dangerous functions and limit joins.
3. Open the on-disk database read-only and enable SQLite `query_only`.
4. Bind values, cap rows and bytes, redact strings and check elapsed time between rows and on completion. The time check cannot interrupt a single blocking SQLite step.

## CLI cheat sheet

```sh
zimo memory stats --json
zimo memory backfill --dry-run --limit 100
zimo memory backfill
zimo memory search "ledger" --layer l2 --kind dispatch.prompt
zimo memory read --entry ENTRY_ID
zimo memory note upsert --slug checks --category decision --title Checks --body "Use vitest" --source ENTRY_ID
zimo memory profile set --key style --value concise
zimo memory brief --workspace WORKSPACE_PATH --refresh
zimo memory sql "SELECT content FROM memory_entries WHERE entry_id = ?" --param ENTRY_ID
```

Replace `ENTRY_ID` with a search result. Use `--from-manual` for a new source or `--body-file` for UTF-8 text. Pass the stored workspace path for scoped lookups. All commands accept `--zimo-home` and `--json`. Exit codes are 0 for success, 1 for runtime errors and 2 for invalid arguments.

## Rust Host compatibility

A replacement Host can use the same versioned stdio NDJSON JSON-RPC contract. Preserve IDs, scope keys, redaction, idempotency, cache semantics and SQL restrictions. Run the [offline recall suite](../packages/evals/src/evals/memory-recall.eval.ts) against the replacement before switching.
