# Token Optimizer Read-Only Integration

> **Status update (`v0.2.0`)**: The TypeScript Host (`packages/host`) and its Python bridge (`packages/host/scripts/token-optimizer-bridge.py`) were removed in `v0.2.0`. The Rust-only Host (`packages/host-rust/src/usage.rs`) does not embed a Python subprocess bridge: `usage_summary` reports `engine: { enabled: false, available: false, reason: "Native Host uses recorded execution usage only" }` and `backfilledCount: 0`, while still aggregating any existing `token_optimizer`-enriched rows already recorded in `state.sqlite` under the exact same accounting invariants below.

Zimo historically integrated [`alexgreensh/token-optimizer`](https://github.com/alexgreensh/token-optimizer) as an **external, read-only telemetry engine** to monitor token usage, cache hits, reasoning tokens, USD cost (distinguishing measured ticks from list-price estimates), context fill, and quality scores/grades (`S`–`F`) across all four ACP workers (`agy`, `codex`, `claude`, `grok`).

## License & Source Boundary

- `alexgreensh/token-optimizer` is licensed under **PolyForm Noncommercial 1.0.0** (personal/noncommercial use).
- **No source files from `token-optimizer` are vendored or copied into this repository.**
- Previously Zimo cloned it externally into `~/.zimo/tools/token-optimizer` and invoked a thin bridge script (removed with `packages/host` in `v0.2.0`).

## Zero Global CLI Hooks Policy

Zimo intentionally does **not** run `install.sh`, `codex-install`, `antigravity-install`, `grok-install`, or install any Claude Code plugin:

- `~/.claude/`, `~/.codex/hooks.json`, `~/.gemini/config/plugins/token-optimizer/`, and `~/.grok/hooks/token-optimizer.json` are never modified.
- Bash-compression hooks are not injected, keeping Zimo's ACP `read-only` command allowlist completely unaffected.
- **Antigravity R20 consent**: Per-session read-only inspection via `antigravity_state.py` / `antigravity_session.py` writes nothing to `~/.gemini/token-optimizer/config.json`. Only when launching the native Antigravity HTML dashboard with explicit user opt-in (`--grant-consent` in CLI) does Zimo run `measure.py consent --grant` (still zero global hooks).

## Worker Session Mapping & Native Dashboard Ports

| Zimo Worker | `TOKEN_OPTIMIZER_RUNTIME` | Native Session Store | Rollup Command | Dashboard Port | Cost Source |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `agy` | `antigravity` | `~/.gemini/antigravity-cli/conversations/<sid>.db` | `antigravity-rollup` | `24847` | Antigravity credits or Gemini list-price estimate |
| `codex` | `codex` | `~/.codex/sessions/...-<sid>.jsonl` | `collect` | `24843` | OpenAI list-price estimate |
| `claude` | `claude` | `~/.claude/projects/.../<sid>.jsonl` | `collect` | `24842` | Model list-price estimate |
| `grok` | `grok` | `~/.grok/sessions/.../<sid>/{usage.json,updates.jsonl}` | `grok-rollup` | `24848` | Exact `costUsdTicks` (`1e10` ticks = `$1`) |

> Note on Grok 1.0.116: upstream `grok_state.py` expects legacy `updates.jsonl` shapes; Zimo's bridge reads `usage.json` (and `_x.ai/session/update` `turn_completed` lines) read-only as fallback so exact `costUsdTicks`, `cachedReadTokens`, `reasoningTokens`, and `primaryModelId` are captured accurately.

## Honesty & Token Accounting Invariants

- Unpriced models or `*_no_cost_data` sources are always stored as `costUsd: null`, **never** `$0.00`.
- Measured costs (e.g., Grok `costUsdTicks` or ACP-reported USD) and list-price estimates (`costEstimated: true`) are aggregated separately as `measuredCostUsd` and `estimatedCostUsd`.
- Direct ACP usage values are never overwritten with lower-fidelity data; `token-optimizer` enriches missing fields (`cacheReadTokens`, `cacheCreationTokens`, `reasoningTokens`, `costUsd`, `model`, `contextFillPct`, `contextWindowTokens`, `qualityScore`, `qualityGrade`).
- Under `--mock-workers` or mock-only `HostService` instances, `TokenOptimizerTelemetry` is automatically disabled so unit tests and offline evals remain 100% hermetic.

### Why each execution contributes at most one completion

For a dispatch ID `d`, let `F(d)` be the set of event sequence numbers with that ID and type `worker.finished` in one SQLite statement snapshot. If `F(d)` is empty, the scalar subquery returns SQL NULL. The left join retains the execution with both event fields NULL. Otherwise the finite set has a greatest element `m`. Since `events.seq` is a primary key, exactly one row has sequence `m`. Both the original scalar projections and the joined row therefore return the same duration and payload. The partial index contains precisely the eligible events. It changes the lookup cost and preserves this argument even when the latest payload is malformed.

### When cumulative token counts are conserved

For a reused session with no worker-native override, let `c₀ ≤ … ≤ cₙ` be nonnegative safe integer snapshots of one counter. Each delta is `cᵢ − cᵢ₋₁`. Summing cancels every interior term, yielding `cₙ − c₀`. A missing prior value or a decrease breaks the premise. For example, snapshots 10 and 1 could represent a reset followed by 1 token or an unobserved increase followed by a reset. The increment is indeterminate, so `executionDelta` returns null. Worker-native values take precedence. Floating-point costs are outside this exact integer argument.

## Configuration

Optional `tokenOptimizer` block in `~/.zimo/config.json`:

```json
{
  "tokenOptimizer": {
    "enabled": true,
    "repoDir": "C:/Users/Administrator/.zimo/tools/token-optimizer",
    "pythonPath": "E:/develop_tools/miniconda3/python.exe",
    "timeoutMs": 12000,
    "enrichOnFinish": true
  }
}
```

Environment overrides:
- `TOKEN_OPTIMIZER_DIR` — path to external `token-optimizer` checkout.
- `TOKEN_OPTIMIZER_PYTHON` — explicit Python 3 binary (Zimo automatically skips WindowsApps Store stubs).

## Usage

### CLI
```bash
# Check readiness (non-blocking)
zimo doctor

# Inspect ACP consumption across all 4 workers (optionally backfill history)
zimo usage
zimo usage --backfill
zimo usage --worker grok --days 30 --json

# Launch native token-optimizer HTML dashboard for a worker
zimo usage dashboard --worker codex
zimo usage dashboard --worker grok --no-open
zimo usage dashboard --worker agy --grant-consent
```

### RPC
- `usage_summary` (read-only Host RPC method; **not** exposed in `RUNNER_TOOL_METHODS`, keeping the Runner LLM tool surface strictly at 8 tools).
