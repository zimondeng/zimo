# Open-Source Pi 1-on-1 Superagent Runner

Zimo separates the **control plane** from the **interactive 1-on-1 coordinator**:

| Layer | Package | Responsibility |
| --- | --- | --- |
| **Pure Host Control Plane** | `@zimo/protocol` + `@zimo/host` | Local stdio NDJSON JSON-RPC, SQLite state machine, approval gates, workspace containment, strict 1-layer delegation (`parentTaskId` depth <= 1 + verbatim `originalPrompt`), read-only `token-optimizer` telemetry, SQLite L2/L1/L0 memory + FTS5 + 4-layer SQL sandbox. |
| **1-on-1 Superagent Runner** | `@zimo/runner` (`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`, MIT) | Single persistent 1-on-1 conversation pulling human attention back from 4 CLIs (`agy`, `codex`, `claude`, `grok`), backed by `<zimoHome>/runner.sqlite`, 0.6E soft compaction, L0/L1/L2 attention gating, default read-only memory recall (12 tools total, zero `decide_approval`/write access), and CC Switch LLM import. |

## Architecture (DSH Superagent + MiniMax Bunny)

1. **Single Persistent 1-on-1 Thread** (`packages/runner/src/superagent/session-store.ts`):
   - Stored in `~/.zimo/runner.sqlite` (`conversations`, `conversation_turns`, `outbox_events`).
   - `zimo`, `zimo chat` and `zimo superagent` start a new conversation by default. `--new` makes that explicit. `--continue` opens the latest local conversation in this workspace or starts one if none exists. Combining it with `--new` or `--session <id>` exits with code 1.
   - Use `--session <id>` to open a specific conversation, `/sessions` to list conversations, `/resume <id>` to switch, and `/new` to start fresh. Switching or exiting discards only empty conversations created during this launch.
2. **Strict 1-Layer Delegation & Verbatim Intent** (`packages/host/src/control/host-service.ts`):
   - Independent work gets a fresh task. Rework on the same task can resume an active ACP session in a fresh process when worker, workspace, role, mode and model are compatible. Send only the change and evidence references in `deltaPrompt`. Use `sessionPolicy: force_new` or `ZIMO_SESSION_AFFINITY=off` to disable automatic reuse. The Host rejects concurrent writes in the same workspace or nested directories with `WORKSPACE_WRITE_CONFLICT` before consuming approval. Wait, use `/cancel <taskId>`, or dispatch read-only. Independent directories and read-only tasks can run concurrently.
   - In the TUI, the panel shows short task IDs. Prompts submitted while the main model streams run in order as separate turns. Esc aborts the current turn and clears the queue. `--plain` accepts input after background dispatch but has no live multi-worker panel or queue during streaming. Use `/tasks` and `/inbox`. `zimo run` still waits by default.
   - `create_task` rejects `parentTaskId` depth > 1 with `INVALID_STATE_TRANSITION`.
   - `tasks.original_prompt` persists the immutable original request and `formatHandoffPrompt` prepends it verbatim whenever it differs from the handoff summary.
3. **3-Tier Attention Gate & Outbox** (`packages/runner/src/superagent/attention-gate.ts`):
   - `L0` (silent): `worker.progress` chunks & activity updates update counters only; zero transcript spam.
   - `L1` (ambient): `worker.started` and tool lifecycle updates emit compact `[L1]` status lines.
   - `L2` (interrupt, `<= 450` chars pyramid summary): `approval.requested`, terminal `worker.finished`, and Host errors are persisted in `outbox_events` (deduped) and delivered cleanly between turns without stealing keyboard input.
4. **Soft Compaction and Stable Prompt Prefix** (`packages/runner/src/superagent/compaction.ts` & `superagent-runner.ts`):
   - The prefix contains stable rules, synced instructions, extensions, workspace and tool indexes, then a pinned L0 profile and rules snapshot. The checkpoint starts the message history. Activated skills enter the next user message.
   - Before sending, the estimate includes the pending input, tool schemas, thinking and tool arguments. Reported input includes cache reads and writes. The runner rechecks after each tool batch and keeps tool calls with their results, aiming for 35% after compaction. Soft compaction waits three turns between passes unless context reaches 80%.
   - At `>= 60%` by default (configurable with `runner.softCompactRatio`) (`0.6E`) of `contextWindow` (hard guard at `0.95E`), older turns compact into a structured checkpoint preserving user goals, IDs/paths, and recent turns verbatim, while raw turns remain in SQLite searchable via `memory_search` / `memory_read`.
5. **Security Boundary**:
   - `SuperagentRunner` uses a non-privileged `HostClient(false)` with **12 tools** (8 orchestration + 4 read-only memory recall).
   - Human approval (`/approve` / `/reject` in chat or `zimo approve` / `zimo reject`) always runs via a separate one-shot privileged CLI `HostClient(true)`.

## Configuring a Real LLM & Launching the TUI

Run the interactive setup wizard (auto-detects local `~/.cc-switch/cc-switch.db`, asks whether to reuse a CC Switch model or manually enter a provider, and saves secrets exclusively to `~/.zimo/.env`):

```powershell
zimo init
zimo        # Launches the streaming @earendil-works/pi-tui interface
```

For non-interactive setup, Zimo reads `~/.cc-switch/cc-switch.db` **read-only**, displays redacted summaries only, writes non-secret provider metadata (`provider`, `model`, `api`, `baseUrl`, `contextWindow`, `apiKeyEnv`) to `~/.zimo/config.json`, and writes `ZIMO_LLM_API_KEY` exclusively to `~/.zimo/.env` (never to `config.json`, stdout, or git).

```powershell
# List available providers (keys redacted)
zimo init --list-ccswitch

# Import a provider + full ecosystem sync (model profiles, MCP, skills, plugins, system prompt, recent sessions)
zimo init --from-ccswitch --ccswitch-app pi --ccswitch-provider Z1m0n --model gpt-5.6-luna --sync-all --workspace e:\work_space\zimo --overwrite

# Verify config, Host, token-optimizer, and workers
zimo doctor

# Launch the persistent 1-on-1 Superagent TUI (bare `zimo`, `zimo chat`, `zimo tui`, or `zimo --plain`)
zimo --workspace e:\work_space\zimo
```

## Interactive Slash Commands & Shortcuts

Commands: `/help`, `/model [id]`, `/fork [title]`, `/sessions`, `/resume <conversationId>`, `/new [title]`, `/skills`, `/skill:<name>`, `/extensions`, `/mcp`, `/plugins`, `/prompt`, `/reload`, `/workers`, `/tasks [runId]`, `/status [taskId]`, `/inbox`, `/usage`, `/memory <query>`, `/brief`, `/context`, `/compact`, `/approve <approvalId> [msg]`, `/reject <approvalId> [msg]`, `/cancel <taskId>`, `/quit`.

TUI shortcuts: `Ctrl+P` / `Alt+M` (model switcher), `Alt+F` (fork picker), `Ctrl+S` / `Alt+S` (sessions switcher), `Ctrl+O` / `Alt+A` (approval overlay), `Esc` (abort streaming turn), `Ctrl+C` (abort or exit).
