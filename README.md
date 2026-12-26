# Zimo

Zimo is an open-source, Pi-like 1-on-1 Superagent CLI that coordinates local coding-agent Worker CLIs (`agy`, `codex`, `claude`, `grok`) behind a strict local control plane (`@zimo/protocol` + `@zimo/host` + `@zimo/runner`).

## Quick Start

### Install globally (after publishing or linking locally)

```bash
# Option A: npm global install
npm install -g @zimo/runner

# Option B: link from this monorepo for self-iteration
pnpm install
pnpm run link:global
```

Requires Node.js `>= 24.0.0`.

### Initialize configuration

```bash
zimo init
```

The interactive wizard automatically detects your local CC Switch database (`~/.cc-switch/cc-switch.db`) and companion CLI configs, letting you:
1. Reuse an existing CC Switch provider and model (or manually enter a custom provider, Wire API, base URL, model ID, context window, and API key), and
2. Sync **Model Profiles, MCP servers** (secret env/header keys extracted to `~/.zimo/.env` as `${ZIMO_MCP_...}`), **Skills** (`SKILL.md` roots + `synced-skills.json`), **Plugins & Pi extensions** (`plugins.json` + loadable `.mjs`/`.js` extensions), **System Prompt** (`SYSTEM_PROMPT.md`), and **recent Sessions** (idempotently imported from Pi/Claude/Codex JSONL into `~/.zimo/runner.sqlite`).

Non-interactive full sync is also supported via `zimo init --from-ccswitch --sync-all --overwrite` (or `--sync mcp,skills,plugins,prompt,sessions,profiles`). Secrets are written exclusively to `~/.zimo/.env` (mode `0600`), never to `~/.zimo/config.json` or `mcp.json`.

### Launch the streaming Pi-TUI

```bash
zimo
```

Running bare `zimo` opens the streaming `@earendil-works/pi-tui` interface (`--plain` or non-TTY input falls back to readline REPL). If no model is configured yet, `zimo` offers to launch the setup wizard right away.

## Core Capabilities

- **Streaming Pi-TUI** (`@earendil-works/pi-tui`): live Markdown streaming, tool execution cards, `@file` & `/command` autocomplete, loader, and compact status chrome.
- **Persistent Sessions, Resume & Fork**: SQLite-backed threads in `~/.zimo/runner.sqlite` with `/new`, `/sessions`, `/resume <id>`, and `/fork` (branch from latest or any earlier user turn).
- **Live Sub-ACP Worker Panel**: real-time progress, elapsed time, latest activity, and permission status for active workers.
- **Interactive Plan Approval Overlay**: pops up on `approval.requested` (or press `Ctrl+O`), displays a preview of frozen `plan-vN.md`, and submits decisions through a separate privileged `HostClient(true)` so the Superagent LLM never receives `decide_approval`.
- **Memory Recall & Compaction**: default-enabled read-only SQLite L0/L1/L2 memory recall (`memory_get_brief`, `memory_search`, `memory_read`, `memory_query_sql`) plus 0.6E soft / 0.95E hard compaction.
- **Model Switching**: `/model` (`Ctrl+P` / `Alt+M`) switches between current config, `config.modelProfiles`, CC Switch models, and configured built-in models mid-session without losing history.
- **Skills (`SKILL.md`)**: auto-discovers skills from `.zimo/skills/`, `.agents/skills/`, and `~/.zimo/skills/`; activate with `/skills` or `/skill:<name>`.
- **Extensions**: loads ESM `.mjs`/`.js` extensions from `~/.zimo/extensions/` and `.zimo/extensions/` supporting custom commands, hooks, prompt sections, and non-privileged tools (`/extensions`, `/reload`).

## Shortcuts & Commands

| Shortcut | Action |
| --- | --- |
| `Ctrl+P` / `Alt+M` | Model switcher (`/model`) |
| `Alt+F` | Fork conversation picker (`/fork`) |
| `Ctrl+S` / `Alt+S` | Sessions switcher (`/sessions`) |
| `Ctrl+O` / `Alt+A` | Pending approval overlay |
| `Esc` | Abort current streaming turn (when no overlay is open) |
| `Ctrl+C` | Abort streaming turn, or exit when idle |

See [docs/superagent-runner.md](docs/superagent-runner.md) for architecture details and non-interactive CLI flags.

The [performance and Rust adoption proposal](docs/performance-and-rust-spec.md) defines measurement criteria, compatibility checks, and rollback conditions.

The [open-source reuse guide](docs/open-source-reuse.md) lists tools, licenses, and integration constraints by module.

See the [autonomous delivery roadmap](docs/p1-implementation-checklist.md) for priorities and acceptance criteria, and the [GitHub implementation guide](docs/p1-implementation-checklist.md#github-实现与复用决策) for reusable components and upstream tests.
