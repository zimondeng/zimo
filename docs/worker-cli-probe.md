# Worker CLI 与本地环境探测报告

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
