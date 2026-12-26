# Zimo

Zimo is an open-source, Pi-like 1-on-1 Superagent CLI that coordinates local coding-agent Worker CLIs (`agy`, `codex`, `claude`, `grok`) behind a strict local control plane (`@zimo/protocol` + `@zimo/host` + `@zimo/runner`).

## Quick Start

### 一键安装与后台静默自动更新（免配 Node / pnpm）

通过 GitHub Releases 安装自包含运行时（内置 Node 24 与全部依赖），并启用类似 Claude Code 的后台静默原子更新：

```powershell
# Windows (PowerShell 5.1 / 7+)
irm https://raw.githubusercontent.com/zimondeng/zimo/main/scripts/install.ps1 | iex
```

```sh
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/zimondeng/zimo/main/scripts/install.sh | sh
```

常用更新命令：

```bash
zimo --version                  # 查看当前运行版本
zimo update --status            # 查看托管槽位、自动更新与最近检查状态
zimo update --check             # 仅检查是否有新版本
zimo update                     # 立即下载、校验 SHA-256、冒烟验证并原子切换
zimo update --to 0.2.0          # 安装并切换到指定版本
zimo update --rollback          # 离线原子回滚到上一版本
zimo update --auto off          # 关闭后台静默自动更新（on 重新开启）
```

常用环境变量：
- `ZIMO_INSTALL_DIR`：自定义安装根目录（默认 `~/.zimo`）
- `ZIMO_GITHUB_REPO`：自定义 GitHub 仓库（默认 `zimondeng/zimo`）
- `ZIMO_GITHUB_TOKEN` / `GITHUB_TOKEN`：私有仓库安装或更新时使用的 Token
- `ZIMO_UPDATE_MANIFEST_URL` / `ZIMO_RELEASE_BASE_URL`：镜像或内网 Release 清单地址覆盖
- `ZIMO_DISABLE_AUTO_UPDATE=1` / `ZIMO_NO_UPDATE_CHECK=1`：禁用后台静默自动更新
- `ZIMO_AUTO_UPDATE_INTERVAL_MS`：后台检查间隔（默认 4 小时）
- `ZIMO_NO_MODIFY_PATH=1`：安装脚本不自动修改 `PATH`

维护者发版流程：

```bash
pnpm run version:bump 0.2.0
git commit -am "chore(release): v0.2.0"
git tag v0.2.0
git push origin main --tags
```

推送 `v*` tag 后，`.github/workflows/release.yml` 会自动验证、构建多平台自包含产物，并发布包含 `latest.json` 与 `SHA256SUMS.txt` 的 GitHub Release。

### 从源码安装（本地开发自迭代）

```bash
# Option A: npm global install (requires Node.js >= 24.0.0)
npm install -g @zimo/runner

# Option B: link from this monorepo for self-iteration
pnpm install
pnpm run link:global
```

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
