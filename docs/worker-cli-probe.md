# Worker CLI 与本地环境探测报告

> **状态更新（2026-12-27 / `v0.2.0`）**：本文记录 2026-12-24 早期 TS 适配阶段的探测结果。`v0.2.0` 已移除 `packages/host`（TS Host），现由原生 Rust Host（`packages/host-rust/src/acp.rs`、`process.rs`）直接负责 Worker 进程管理与 ACP 协议握手。

> 探测日期：2026-12-24（北京时间）  
> 探测环境：Windows / PowerShell 5.1  
> 范围：只读环境检查、`node:sqlite` 验证、Context7 / npm 注册表依赖核查，以及 `agy`、`codex`、`claude`、`grok` 四个目标 CLI 的版本、帮助参数与只读认证状态探测。  
> 原则：严格区分 **已实测验证（Verified）** 与 **待真实有界运行阶段验证（Pending Live Bounded Run）**。

---

## 1. 本地开发与运行环境探测（已实测）

| 工具 | 状态 | 版本 | 路径 |
|---|---|---|---|
| `git` | 已就绪 | `2.50.0.windows.1` | `E:\develop_tools\Git\cmd\git.exe` |
| `node` | 已就绪 | `v24.3.0` | `E:\develop_tools\Nodejs\node.exe` |
| `npm` | 已就绪 | `11.18.0` | `E:\develop_tools\Nodejs\npm.ps1` |
| `pnpm` | 已就绪 | `8.15.9` | `E:\develop_tools\Nodejs\node_global\pnpm.ps1` |
| `bun` | 已就绪 | 未单独采样版本 | `C:\Users\Administrator\.bun\bin\bun.exe` |
| `uv` | 已就绪 | 未单独采样版本 | `C:\Users\Administrator\.local\bin\uv.exe` |
| `python` | 已就绪 | 未单独采样版本 | `E:\develop_tools\miniconda3\python.exe` |
| `sqlite3` | 已就绪 | 未单独采样版本 | `E:\develop_tools\miniconda3\Library\bin\sqlite3.exe` |
| `rustc` / `cargo` | PATH 未检测到 | — | — |
| `orca` | PATH 未检测到 | — | — |
| `magpie` | PATH 未检测到 | — | — |
| `pi` | PATH 未检测到 | — | — |

### 代理与网络实测

- 本地代理 `http://127.0.0.1:10808` 连通可用（TCP 探测通过，`ctx7` 与 `npm view` 均经由该代理成功返回）。
- **Node 24 运行时注意**：Node 24 原生 `fetch`（含 `ctx7` 及后续 Pi HTTP 请求）不会默认读取 `HTTP_PROXY` / `HTTPS_PROXY`，需显式设置 `NODE_USE_ENV_PROXY=1` 才会经由环境变量代理发请求。

---

## 2. Node 24 `node:sqlite` 验证（已实测）

- 在 Node `v24.3.0` 上直接执行 `import { DatabaseSync } from 'node:sqlite'`，`PRAGMA foreign_keys = ON`、建表、插入与参数化查询均通过（返回 `[{"id":1,"v":"ok"}]`）。
- 优势：在 Windows 下 **零 C++ 原生编译依赖**，无需安装 Visual Studio Build Tools 或 `node-gyp`。
- **Stdio 协议隔离注意**：Node `v24.3.0` 首次导入 `node:sqlite` 时会向 `stderr` 输出：
  `ExperimentalWarning: SQLite is an experimental feature and might change at any time`
  由于 `zimo` 的 JSON-RPC 2.0 协议严格仅占用 `stdout`，且 Host 日志与告警严格走 `stderr`，该告警不会污染协议通道；但客户端或测试在解析 Host `stderr` 时需容忍该告警（或按需在启动参数中传递 `--disable-warning=ExperimentalWarning`）。

---

## 3. NPM 依赖与 API 核查（Context7 + npm registry 已实测）

| 包名 | 实测版本 | 关键依赖 / Peer 约束 | 核查结论 |
|---|---|---|---|
| `@earendil-works/pi-agent-core` | `1.11.0` | `dependencies`: `@earendil-works/pi-ai: 1.11.0`, `@earendil-works/pi-schema: 1.11.0` | 对应 V0.4 引用的 `github.com/earendil-works/pi` v1.x 主线；**`packages/runner` 采用此包**（注：`@earendil-works/pi-agent` 不存在，返回 404） |
| `@mariozechner/pi-agent-core` | `0.73.1` | `dependencies`: `typebox: ^1.1.24`, `@mariozechner/pi-ai: ^0.73.1` | 旧命名空间（仓库 `github.com/badlogic/pi-mono.git`），不与 `@earendil-works/*` 混用 |
| `vitest` | `5.1.2` | — | 与 `vitest-evals@0.19.0` 的 `vitest >=5 <6` 匹配 |
| `vitest-evals` | `0.19.0` | `peerDependencies`: `ai >=4 <7`, `zod >=3 <5`, `vitest >=5 <6`, `tinyrainbow >=2 <4` | **`packages/evals` 采用此包**，直接使用其公开 API 编写自定义 harness |
| `@vitest-evals/harness-pi-ai` | `0.19.0` | `peerDependencies`: `@mariozechner/pi-ai >=0.67 <1`, `@mariozechner/pi-agent-core >=0.67 <1` | **兼容风险：仍锁定旧命名空间**，P0 不引入该 harness 包，避免双命名空间冲突 |
| `zod` | `4.6.7` | — | 与 `vitest-evals` 的 `zod >=3 <5` 兼容，用于 `packages/protocol` Schema 校验 |

### Context7 API 确认摘要

- **Pi Agent Core（`/earendil-works/pi`）**：
  - 提供 `new Agent(options)`、`AgentTool`（支持 `executionMode: "sequential" | "parallel"`、`onUpdate`、`terminate`）、`Agent.subscribe()`（`agent_start` / `agent_end` / `turn_start` / `turn_end` / `message_*` / `tool_execution_*`），以及 `beforeToolCall`、`afterToolCall`、`finishTurn` 钩子。
  - 提供 `@earendil-works/pi-ai/compat` 的 `createProvider(...)` 与 `openAICompletionsApi()`，支持接入自定义 OpenAI 兼容网关。
- **Vitest Evals（`/getsentry/vitest-evals` v0.19）**：
  - 主 API 从 `vitest-evals` 根路径导入：`describeEval`、`createJudge`、`expect(result).toSatisfyJudge(judge, options?)`、`ToolCallJudge`、`StructuredOutputJudge`、`createHarness`、`normalizeHarnessRun`、`toolCalls`、`assistantMessages`、`userMessages`、`systemMessages`、`toolMessages`、`messagesByRole`、`formatScores`。
  - 建议独立 `vitest.evals.config.ts` 与 `reporters: ["vitest-evals/reporter"]`，避免评测超时与回放配置泄漏到普通单元测试。

---

## 4. 四个目标 Worker CLI 能力与认证探测矩阵（已实测）

> 以下全部来自本机实际 `--version`、`--help`、子命令 `--help` 及只读状态命令输出，未执行任何写操作或模型对话任务。

| Worker | 版本 | 可执行路径 | 只读认证状态 | 非交互与结构化输出参数 | 会话恢复 / 扩展接口 | Windows 细节备注 |
|---|---|---|---|---|---|---|
| **AGY** | `1.6.4` | `C:\Users\Administrator\AppData\Local\agy\bin\agy.exe` | 已登录（`agy models` 返回 `gemini-4-neon-high`、`gemini-helium-xhigh` 等列表）；`agy server status` 为 `inactive` | `-p`/`--print`、`--output-format text\|json\|stream-json`、`--input-format text\|stream-json`、`--json-schema`、`--print-timeout`、`--mode accept-edits\|auto\|plan`、`--add-dir`、`--sandbox`、`--no-server` | `-r`/`--resume`/`--conversation <id>`、`-c`/`--continue`；原生 **`agy acp --stdio`**（支持 `--process-per-session`、`--add-dir`、`--sandbox`） | `agy --help` 与 `agy acp --help` 输出到 `stderr` |
| **Codex** | `codex-cli 0.180.0` | `E:\develop_tools\Nodejs\node_global\codex.ps1` | 已登录（`codex login status` 输出 `Logged in using ChatGPT`，exit 0） | `codex exec --json`（stdout JSONL）、`-C`/`--cd <DIR>`、`-s`/`--sandbox read-only\|workspace-write\|danger-full-access`、`-o`/`--output-last-message <FILE>`、`--output-schema <FILE>`、`--add-dir <DIR>`、`--skip-git-repo-check`、`--ephemeral`；支持 stdin（`-`）传 prompt | `codex exec resume <SESSION_ID> [PROMPT]`（支持 `--json`、`-o`、`--output-schema`、stdin） | 通过 npm 全局 `.ps1` 包装器安装；Node `child_process.spawn` 调用时需解析实际可执行 shim（如 `.cmd`）或安全包装入口，取消时需按进程树清理（`taskkill /PID <pid> /T /F`） |
| **Claude Code** | `2.1.358 (Claude Code)` | `C:\Users\Administrator\.local\bin\claude.exe` | 已登录（`claude auth status`：`loggedIn: true`, `authMethod: "oauth_token"`, `apiProvider: "firstParty"`） | `-p`/`--print`、`--output-format text\|json\|stream-json`、`--input-format text\|stream-json`、`--json-schema`、`--permission-mode acceptEdits\|auto\|bypassPermissions\|manual\|dontAsk\|plan`、`--permission-prompts host\|none`、`--add-dir`、`--allowed-tools` / `--disallowed-tools`、`--max-budget-usd`、`--no-session-persistence` | `-r`/`--resume <id>`、`--session-id <uuid>`、`-c`/`--continue` | 原生 `.exe` 可直接 spawn |
| **Grok Build** | `grok 1.0.116 (d45bc0d81417) [stable]` | `C:\Users\Administrator\.grok\bin\grok.exe` | 已登录（`grok models` 返回默认 `magpie`，可用 `grok-4.6`、`grok-4.5`、`magpie`；提示 `magpie` 使用自有 API key） | `-p`/`--single [PROMPT]`、`--prompt-file <PATH>`、`--output-format plain\|json\|streaming-json\|streaming-messages-json\|stream-json`、`--cwd <DIR>`、`--permission-mode default\|acceptEdits\|auto\|dontAsk\|bypassPermissions\|plan`、`--max-turns <N>`、`--add-dir <DIR>`、`--sandbox <PROFILE>`、`--json-schema <SCHEMA>`、`--no-memory` | `-r`/`--resume <id>`、`-s`/`--session-id <uuid>`；另有 `grok agent stdio` 与 `grok usage [SESSION_ID] --json` | 原生 `.exe` 可直接 spawn；注意 `grok` 默认模型配置指向 `magpie`，实际路由与计费行为需在有界测试中确认 |

> 说明：探测仅确认了本地 CLI 与认证可用，尚未测试真实任务调用；在 P0 M3 真实 Smoke Test 完成前，不宣称任何 Worker 的完整端到端适配已完成。

---

## 5. 待真实有界运行阶段（Smoke Test）确认的事项

以下行为无法仅靠 `--help` 或只读状态命令判断，必须在 P0 M3 对每个 CLI 执行有界 Smoke Test 时实测并回填本报告：

1. **NDJSON 事件字段规范**：四个 CLI 在 `--output-format stream-json` / `--json` 下的实际事件 schema、原生会话 ID 字段名（`session_id` / `thread_id` / `conversation_id`）及最终助手文本提取路径。
2. **Usage 与成本字段覆盖**：在当前订阅 / OAuth 模式下，各 CLI 是否输出真实的输入 / 输出 / 缓存 Token 与美元成本字段；若缺失，统一记录 `null` 与明确 `reason`，不填 `0`、不编造。
3. **`claude -p --output-format stream-json` 参数要求**：确认该组合在 `2.1.358` 下是否要求同时传递 `--verbose`。
4. **Windows 非交互退出与取消行为**：各 CLI 的退出码规范、权限拒绝时是否非阻塞失败（避免卡在交互式 prompt）、以及 `taskkill /PID <pid> /T /F` 取消后是否完全释放子进程树。
5. **`agy --print` 与共享服务器生命周期**：确认 `agy --print` 是否会拉起共享 `agy server`，以及是否需要固定传 `--no-server` 以保证单次任务进程可干净取消与回收。

---

## 6. M3 真实有界 Smoke Test 与 ACP 协议实测结果（已实测）

> 实测日期：2026-12-24（北京时间）  
> 实测环境：Windows / PowerShell 5.1，`HTTP_PROXY=http://127.0.0.1:10808`、`HTTPS_PROXY=http://127.0.0.1:10808`、`NODE_USE_ENV_PROXY=1`  
> 实测协议栈：`@agentclientprotocol/sdk@2.16.1`（`acp.client` + `acp.ndJsonStream`）+ `packages/host/src/adapters/*`  
> 实测任务：隔离临时目录（含 `README.txt`），只读模式（`mode: "read-only"`），Prompt 为 `"Reply with exactly the token ZIMO_SMOKE_OK and nothing else."`，超时 90s。

### 6.1 四个真实 Adapter 实测矩阵

| Worker | 实际生效传输 (`transport`) | 探测状态 (`available` / `authStatus`) | ACP 能力（实测 `initialize`） | `outputText` | `nativeSessionId` | 实测 `usage`（严格诚实上报） | 耗时 / 退出码 / 孤儿进程 |
|---|---|---|---|---|---|---|---|
| **AGY** (`1.6.4`) | **`acp`**（`agy acp --stdio --add-dir <ws>`） | `true` / `authenticated` | `protocolVersion: 1`, `loadSession: true`, `resumeSession: true`, `forkSession: true` | `ZIMO_SMOKE_OK` | `5cbdc169-1826-4e45-b440-ee4bfab6e6f3` | `inputTokens: 23065`, `outputTokens: 831`, `cacheTokens: null`, `costUsd: null`, `source: "worker_cli"`（模型 `gemini-4-neon`） | `12487ms` / `0` / 无残留进程 |
| **Codex** (`codex-cli 0.180.0`) | **`native-cli`**（`codex exec --json -C <ws> -s read-only -o <file> --skip-git-repo-check -`） | `true` / `authenticated` | `@zed-industries/codex-acp@0.16.0` 启动报错（见 6.2 备注），自动诚实回退原生 CLI | `ZIMO_SMOKE_OK` | `01a2a9d3-4833-77b3-a95e-cc6eca17f071` | `inputTokens: 17950`, `outputTokens: 9`, `cacheTokens: 3840`, `costUsd: null`, `source: "worker_cli"` | `8298ms` / `0` / 无残留进程 |
| **Claude Code** (`2.1.358`) | **`acp`**（`@zed-industries/claude-code-acp@0.16.2`） | `true` / `authenticated` | `protocolVersion: 1`, `loadSession: true`, `resumeSession: true`, `forkSession: true` | `ZIMO_SMOKE_OK` | `cde3aa54-aa90-44b9-8393-efaad0f071a9` | `inputTokens: null`, `outputTokens: null`, `cacheTokens: null`, `costUsd: null`, `source: "unavailable"`, `reason: "acp_usage_not_exposed"` | `3697ms` / `0` / 无残留进程 |
| **Grok Build** (`1.0.116`) | **`acp`**（`grok agent --no-leader stdio`） | `true` / `authenticated` | `protocolVersion: 1`, `loadSession: true`, `resumeSession: true`, `forkSession: false` | `ZIMO_SMOKE_OK` | `01a2a9d3-7dcb-7562-bd8d-b08e52cd14b9` | `inputTokens: 18731`, `outputTokens: 421`, `cacheTokens: null`, `costUsd: null`, `source: "worker_cli"`（模型 `magpie`） | `5270ms` / `0` / 无残留进程 |

### 6.2 关键实测发现与适配器落地细节

1. **三路真 ACP v1 + 一路受控原生 CLI 回退**：
   - `agy acp --stdio`、`@zed-industries/claude-code-acp@0.16.2`、`grok agent --no-leader stdio` 均原生支持 **ACP v1** 握手、会话创建（`session/new`）、流式输出（`agent_message_chunk`）以及客户端权限回调（`session/request_permission`）。
   - `grok agent --no-leader stdio` 实测支持标准 ACP v1 并通过 `usage_update` 返回真实输入/输出 Token（`--no-leader` 避免与外部共享 leader 串线，便于单次任务取消与隔离）；同时保留 `grok -p --output-format stream-json --no-memory` 作为降级后备（实测其原生流中包含 `type: "thinking"` 推理增量，解析器已严格过滤避免污染 `outputText`）。
   - `@zed-industries/codex-acp@0.16.0` 在本机读取用户 `C:\Users\Administrator\.codex\config.toml` 时因配置 schema 版本漂移失败（`config.toml:153:1: invalid type: string "codex/gpt-6.1-terra", expected struct AgentRoleToml`，本地安装的是较新的 `codex-cli 0.180.0`）。遵守不篡改用户全局配置原则，`CodexWorkerAdapter` 在 `probe()` 探测失败后自动平滑回退到原生 `codex exec --json` 并如实标注 `transport: "native-cli"`（若未来升级 `codex-acp` 或配置兼容，将自动无缝切回 ACP）。
2. **Codex 原生 JSONL 与 Windows 进程启动**：
   - `codex.cmd` 为 npm 全局批处理包装，适配器优先直接通过 `process.execPath`（`node.exe`）执行同级 `node_modules/@openai/codex/bin/codex.js`，规避 `cmd.exe` 引号转义问题并直接掌控真实子进程 PID；prompt 通过 `stdin`（`-`）传入。
   - 实测 JSONL 事件顺序为 `thread.started`（提供 `thread_id`）→ `turn.started` → `item.completed`（`item.type === "agent_message"`）→ `turn.completed`（提供真实 `input_tokens` / `cached_input_tokens` / `cache_write_input_tokens` / `output_tokens`）。
   - 实测 `codex exec resume --help` 不接受 `-C`/`-s`，续聊时通过子进程 `cwd` 锁定工作目录并传入 `--json -o <lastMsgFile> --skip-git-repo-check <SESSION_ID> -`。
3. **Usage 诚实度与成本字段**：
   - `agy`、`codex`、`grok` 均实测返回真实 Token 计数（`source: "worker_cli"`），未返回的 `costUsd` / `cacheTokens` 严格保持 `null`。
   - `claude-code-acp` 当前在 ACP 模式下未暴露 Token/费用指标，严格返回全 `null` + `source: "unavailable"` + `reason: "acp_usage_not_exposed"`，不填 `0`、不估算。
4. **Windows 进程树清理与权限护栏**：
   - 全部 4 个真实 Smoke Test 结束后 250ms 复查 PID 均已彻底退出（`pidStillAlive: false`，零孤儿进程），`stderr` 均为空。
   - `acp-client.ts` 已对所有 ACP 会话强制实施 `evaluateAcpPermission` 与 `fs.realpathSync` 工作区边界守卫：`read-only` 仅放行只读/搜索/思考工具并拒绝一切写/执行工具；`workspace-write` 放行工作区内编辑与测试，强制拦截 `git push`、主分支合并、破坏性删除、全局配置写入与工作区逃逸。
   - `packages/host/src/__tests__/adapters-unit.test.ts` 15 项离线单元测试全部通过，覆盖权限护栏、工作区逃逸拦截、真实 stdio 假 ACP Agent 往返、NDJSON/Usage 解析、4 CLI 命令构建与 Windows `taskkill /PID <pid> /T /F` 进程树终止验证。

### 6.3 2026-12-25 ACP 升级复测（四路全 ACP v1 通过）

将已弃用的 `@zed-industries/codex-acp@0.16.0` 与 `@zed-industries/claude-code-acp@0.16.2` 升级为官方维护包 **`@agentclientprotocol/codex-acp@2.18.0`** 与 **`@agentclientprotocol/claude-agent-acp@0.119.2`**（未改动用户任何全局配置文件），并修复两点适配细节：

1. `process-utils.ts` 通过解析 `package.json` 的 `bin` 字段定位 `@agentclientprotocol/claude-agent-acp` 入口（该包 `exports` 未直接暴露 `./dist/index.js`）。
2. `claude-adapter.ts` 新增 `selectClaudeAcpMode`：在 `read-only` 模式下选用 `"default"` 而非 `"plan"`，避免 Claude Agent ACP 触发 `ExitPlanMode`（`kind: "switch_mode"` / `Approve Plan`）交互式切模式循环并在被拒后返回 `cancelled`；所有写/执行工具仍由 `evaluateAcpPermission` 严格拦截。

升级后 `zimo doctor` 与真实四 Agent 端到端评测（`ZIMO_LIVE_E2E=1 pnpm evals:live`）实测结果：

| Worker | 实际通道 (`transport`) | 端到端结果 | 耗时 | 实测 Token（in / out / cache） | Cost USD | 来源 |
|---|---|---|---:|---|---:|---|
| **AGY** (`1.6.4`) | **`acp`** | SUCCEEDED | 29.3s | `26216 / 3017 / null` | `null` | `worker_cli` |
| **Codex** (`codex-cli 0.180.0`) | **`acp`** (`@agentclientprotocol/codex-acp@2.18.0`) | SUCCEEDED | 44.1s | `20422 / 741 / null` | `null` | `worker_cli` |
| **Claude Code** (`2.1.358`) | **`acp`** (`@agentclientprotocol/claude-agent-acp@0.119.2`) | SUCCEEDED | 37.9s | `20028 / 1460 / null` | `$0.181608` | `worker_cli` |
| **Grok Build** (`1.0.116`) | **`acp`** (`grok agent --no-leader stdio`) | SUCCEEDED | 8.2s | `38330 / 746 / null` | `null` | `worker_cli` |

- 四路均通过真实 **ACP v1** 跑通端到端，Token 覆盖率由 `3/4 (75%)` 提升至 **`4/4 (100%)`**（`claude` 同时返回真实费用 `$0.181608`）；原生 CLI 仍保留作为容错降级路径。
