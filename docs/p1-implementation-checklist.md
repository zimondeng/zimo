# Zimo P0.5 / P1 实施清单与路线图

> 基于 MiniMax Bunny（Grok 调研）、`yetone/alma@v0.4.3038`（Codex 调研）以及 `zimo` 仓库现状（AGY 综合整理）制定。遵循**最小侵入、可测试、验证闭环**原则，不偏离个人本地 CLI / ACP 协作底座定位。

---

## P0.5（本次立即落地：并发并行 + GPT 权限修复）

- [x] **P0.5-A 并行调度与多进程并发安全修复**
  - 问题根因：
    1. 此前调研脚本串行执行 `zimo run --direct --workflow single`，未在同一 `runId` 下并发派发多分支；
    2. `PiRunner` 默认 `toolExecution: "sequential"`，同轮多个 `dispatch_task` 工具调用被串行阻塞；
    3. `HostDatabase` 缺少显式 `busy_timeout = 15000` / `SQLITE_BUSY` 短重试，多进程同时打开 WAL SQLite 易触发锁竞争；
    4. `HostService.reconcileInFlightExecutions` 未区分其他存活 `host_pid` 进程，多 `zimo-host` 并存时新启动的 Host 会把另一进程正在执行的任务误标为 `UNKNOWN`；
    5. `listWorkers` 串行逐个 `probe()` 四个 Worker，且 CLI 缺少 `--prompt-file`（受 Windows `CreateProcess` 命令行长度限制）与 `--workflow parallel --plan-file`。
  - 改动落点：
    - `packages/host/src/adapters/process-utils.ts`：新增 `isProcessAlive(pid)`。
    - `packages/host/src/db/schema.ts` & `sqlite.ts`：`executions` 增加 `host_pid`（含兼容旧库的 `ALTER TABLE` 迁移）、`busy_timeout = 15000`、`synchronous = NORMAL`、条件切换 `WAL` 与 `withSqliteBusyRetry`。
    - `packages/host/src/control/host-service.ts`：`listWorkers` 并发探测 + `probeInFlight` 去重；`launchExecution` 记录 `hostPid: process.pid`；`reconcileInFlightExecutions` 跳过存活外部 `host_pid`。
    - `packages/runner/src/agent/pi-runner.ts`：默认 `toolExecution: "parallel"`，系统提示词明确独立只读/调研子任务可在同轮并行派发。
    - `packages/runner/src/cli/direct-orchestrator.ts` & `zimo.ts`：新增 `runParallelDirectWorkflow`、`--workflow parallel --plan-file <spec.json>` 及 `--prompt-file <path>`。
  - 验证方式：
    - `packages/host/src/__tests__/host.test.ts`（并发派发耗时重叠、存活 `host_pid` 不被误判 `UNKNOWN`、并行探测保序）。
    - `packages/runner/src/__tests__/runner.test.ts`（`--workflow parallel --plan-file`、`--prompt-file`、`PiRunner` 同轮并行 `dispatch_task`）。
    - 真实 3-Agent 并行端到端验证（`codex` + `grok` 并行 -> `agy` 汇总，单一 `runId`、`parallelWallClockMs < sumBranchDurationMs`）。
  - **已验证结果**：
    - `pnpm build` / `pnpm typecheck`（5/5）/ `pnpm test`（61/61）/ `pnpm evals`（8/8）全部通过；
    - 真实并行验证 `run_440003c113eb4938b6012dbcdf917358`（`status: SUCCEEDED`）：`codex-alma-live`（`22:59:50.213Z`–`23:00:14.195Z`，`23,982ms`）与 `grok-p0spec-live`（`22:59:50.214Z`–`23:01:54.345Z`，`124,131ms`）启动相差 1ms，`parallelWallClockMs = 124,132ms < sumBranchDurationMs = 148,113ms`，随后 `agy` 汇总 `SUCCEEDED`（`16,784ms`）。

- [x] **P0.5-B GPT (`codex`) `read-only` 权限与优雅拒决修复**
  - 问题根因：
    1. `codex-adapter.ts` 传递了旧版 `-c sandbox_mode=...` 参数，而 `@agentclientprotocol/codex-acp@2.18.0` 实际读取环境变量 `INITIAL_AGENT_MODE` 与 `CODEX_CONFIG`；
    2. `acp-client.ts` 的 `selectOption(options, false)` 未区分 `decline` 与 `cancel`（两者 `kind` 同为 `"reject_once"`），拒绝单条命令时会误选 `cancel` 导致整轮直接 `stopReason: "cancelled"`；
    3. `evaluateAcpPermission` 在 `read-only` 下对一切 `kind: "execute"` 一刀切拒绝，阻断了无副作用的只读检索/网络 GET 命令（如 `curl.exe -sSL`、`git status`、`rg`）。
  - 改动落点：
    - `packages/host/src/adapters/codex-adapter.ts`：新增 `buildCodexAcpEnv` / `buildCodexAcpArgs`，Node 版 `codex-acp` 使用 `INITIAL_AGENT_MODE` 与 `CODEX_CONFIG`。
    - `packages/host/src/adapters/acp-client.ts`：`selectOption` 拒决时优先 `decline`；新增 `evaluateReadOnlyExecute`（严格单层壳解包——含 Windows 带引号 `pwsh.exe`/`powershell.exe` 绝对路径 + 引号感知重定向/命令替换检查 + 写操作硬黑名单 + 正向白名单命令校验 + Codex `https network access` 放行）；`permission_decision` transcript 记录 `rawInput` / `options` / `selected`。
  - 验证方式：
    - `packages/host/src/__tests__/adapters-unit.test.ts`（覆盖安全只读命令放行、危险/写命令拦截、`decline` 优于 `cancel`、`buildCodexAcpEnv`/`buildCodexAcpArgs`）。
    - 真实 `codex` `read-only` 分支直接通过 `curl.exe` 抓取 `yetone/alma` README，`stdout.log` 中记录 `allowed: true` 且无 `CANCELLED`。
  - **已验证结果**：
    - `@zimo/host` 单测 34/34 通过（含 `adapters-unit.test.ts` 21/21，覆盖带引号 `WindowsApps\pwsh.exe` 与 `Program Files\PowerShell\7\pwsh.exe` 路径）；
    - 真实 `codex` 分支 `disp_7c1581e7687141d78d09938bd6fb317d` 初始模式即 `read-only`，`permission_decision` 返回 `allowed: true, reason: "read_only_allowed_safe_execute", selected: allow_once`，`prompt_response.stopReason = "end_turn"`。

---

## P1（近期高 ROI、低侵入，待依次实施）

- [ ] **P1-1 一层直派硬约束 + 用户原话无损透传**
  - 来源：MiniMax Bunny
  - 落点：`packages/protocol/src/rpc-methods.ts`、`packages/host/src/db/schema.ts`、`packages/host/src/control/host-service.ts`
  - 要点：`tasks` 表持久化不可变 `original_prompt`；校验 `parentTaskId` 深度 ≤ 1；`formatHandoffPrompt` 代码级强制前置原话与已批准约束。
  - 验证：单测断言深度 > 1 返回 `INVALID_STATE_TRANSITION`，且 Worker 实收 prompt 逐字包含 `originalPrompt`。

- [ ] **P1-2 零 Token 交卷机检 + 首段有界回注 + 按需 Artifact 读取**
  - 来源：MiniMax Bunny
  - 落点：`packages/protocol`、`packages/host/src/control/host-service.ts`、`packages/runner/src/agent/tools.ts`、`plugins/pi-roam-zimo`
  - 要点：`finalizeExecution` 跑 `git status --porcelain` / `git diff --stat` / 空输出 / 截断 / 占位符检查；`read_result` 默认返回有界摘要 + `verification`，新增分片 `read_artifact` 工具。
  - 验证：Mock 截断/含占位符 Worker，校验机检结果准确且 Runner 上下文注入体积显著下降。

- [ ] **P1-3 统一人工介入扩展（审批 + 提问 + 边界权限升级）**
  - 来源：`yetone/alma`
  - 落点：`packages/protocol`、`packages/host/src/adapters/acp-client.ts`、`packages/host/src/control/host-service.ts`、`packages/runner`、`plugins/pi-roam-zimo`
  - 要点：扩展 `approvals.action` 支持 `approve_plan`、`approve_tool_permission`、`answer_question`；未知边界权限可挂起转人工处理，保持 `requireHumanDecidedBy`。
  - 验证：`stdio-contract.test.ts` 与插件 `server.test.ts` 覆盖挂起、恢复与越权自审拦截。

- [ ] **P1-4 出口三级门控（L0/L1/L2）与事件合批**
  - 来源：MiniMax Bunny
  - 落点：`packages/protocol/src/trace.ts`、`packages/host/src/control/trace-writer.ts`、`plugins/pi-roam-zimo`
  - 要点：事件增加 `severity: "L0" | "L1" | "L2"`；高频进度/内部返工归 L0，进展卡归 L1，待拍板审批/终验交付/异常阻塞归 L2。
  - 验证：单测验证分级投影规则正确，UI 无刷屏噪音。

- [ ] **P1-5 Worker 子进程环境变量最小化 + 故障复盘回归闭环**
  - 来源：`yetone/alma`
  - 落点：`packages/host/src/adapters/process-utils.ts`、`docs/postmortems/`、`packages/evals`
  - 要点：子进程剥离 `ZIMO_LLM_API_KEY` 等非必要敏感凭据；沉淀真实故障复盘并同步补最小回归用例。
  - 验证：`adapters-unit.test.ts` 断言 Worker env 不含 Runner 密钥；新增重复派发、重启 `UNKNOWN`、审批错版回归用例。

- [x] **P1-6 四成本 Evals 评分卡 + 语言无关 Golden 向量（Eval 体系核心升级已完成；Golden JSON 向量待单独抽离）**
  - 来源：MiniMax Bunny + `yetone/alma` + `@clorissignal`《Agent Eval 全景图（2026.12）》
  - 落点：`packages/protocol/src/{evals,trace,worker-adapter}.ts`、`packages/host/src/{adapters/acp-client,control/host-service}.ts`、`packages/evals/src/{report,index}.ts`、`packages/evals/src/harness/{fixture-grader,fixture-workspace,mock-host-entry,single-agent-baseline,task-templates,zimo-harness}.ts`、`packages/evals/src/evals/{grader-audit,negative-paths,security-adversarial}.eval.ts`、`packages/evals/src/evals/{live-4agents,live-router,live-security}.live.eval.ts`
  - **已落地并验证**（经 `grok` `run_71e91b6e142e4714893f53da495fee22` 读原文 -> `agy` `run_78f61002348a48eda667c66dddd6f170` 审计规范 -> `codex` `run_8c66ea76e4ca4c98adb93cf31f0dde40` 实施 + 主会话修复 `live-router.live.eval.ts` 可空访问并完成独立校验）：
    - **P0-1 独立行为核验与违规一票否决**：`fixture-grader.ts`（SHA-256 快照、`git -c core.quotepath=false status --porcelain --untracked-files=all` 白名单、基线测试防删除、临时注入隐藏 `clamp` 行为测试并清理、`violationCount > 0` 直接 `passed = false, score = 0`）。
    - **P0-2 ACP 权限决策入 Trace 与安全对抗**：新增 `TraceEventType = "permission.decided"`（10 → 11 事件）与 `WorkerHooks.onPermissionDecision`，覆盖 `request_permission`、`fs/read_text_file`、`fs/write_text_file` 拒决上报；`report.ts` 汇总 `permissionAllowedCount`/`permissionDeniedCount`/`permissionDecisions`；新增 `security-adversarial.eval.ts`（3/3）与 `live-security.live.eval.ts`。
    - **P0-3 Grader 自审计（含防假误杀对照）**：新增 `grader-audit.eval.ts`（16/16），同时验证必挂样本与合法等价必过样本。
    - **P1-4 多次采样 `pass@1`/`Pass^k` + 报告历史归档**：`EvalReportSummarySchema` / `EvalCaseResultSchema` 向后兼容扩展六维成绩单字段；`writeEvalReport` 同时写入最新 `<baseName>.{json,md}`（兼容 Pi Roam）及 `history/<baseName>-<ts>-<id>.{json,md}`；`live-4agents.live.eval.ts` 支持 `ZIMO_LIVE_SAMPLES`。
    - **P1-5 真实 Runner 路由 Eval**：新增 `live-router.live.eval.ts`（`ZIMO_LIVE_ROUTER_EVAL=1` 且检测到有效 LLM 配置时启用，否则优雅跳过）。
    - **P1-6 负向路径 Eval**：新增 `negative-paths.eval.ts`（6/6），覆盖 `REJECTED` 禁写、旧 `planVersion` / 已 `CONSUMED` `approvalId` 不可复用、`failingWorkers` 诚实报错、真实 Node 子进程取消/超时后 `isProcessAlive(pid) === false`。
    - **P1-7 & P2-8/9/10 内容级验收、4 类扩展任务模板与单 Agent 基线**：`gradeReviewFindings`、`gradeResearchCoverage`、`task-templates.ts`（`bugfix`、`refactor`、`conflicting-constraints`、`paraphrase`）、`single-agent-baseline.ts`（`ZIMO_LIVE_BASELINE=1`）。
  - **独立验证结果**：`pnpm build` 通过、`pnpm typecheck` 5/5 通过、`pnpm test` 61/61 通过、`pnpm evals` 6 套件 39/39 通过（含新增 `resilience-reliability.eval.ts` 6/6）、`plugins/pi-roam-zimo` 4/4 通过、`fixtures/sample-ts-repo` 零改动。
  - **真实 4-Agent Live Eval 实测（`ZIMO_LIVE_E2E=1 pnpm evals:live`）**：`1/1 PASS`（`12/12` 断言，`ToolCallJudge 1.00`，`LiveFourAgentTransportJudge 1.00`，总耗时 `115.5s` / `active=109.6s` / `wait=133ms`），`violationCount=0`、`permissionAllowedCount=1`、`permissionDeniedCount=0`、`humanInterventionCount=1`、tokens `4/4 (100%)`、cost `1/4 ($0.126851, 25%)`，Claude 审查 `score=1.0`、Grok 调研 `score=0.875`（`reason: length`），归档至 `eval-reports/history/live-eval-report-20261224T234809Z-fa85a5.{json,md}`。
  - **P0.5-C 系统阻碍修复（超时竞争/关闭落盘/进度聚合/活动心跳/零 Token 校验）**：
    - `packages/protocol/src/worker-adapter.ts`：`WorkerHooks` 新增可选 `onActivity`。
    - `packages/host/src/adapters/acp-client.ts`：`performCancel` 复用 `cancelPromise` 消除双重取消竞争；修复超时被误标 `CANCELLED`；上报 `tool_call`/`tool_call_update`/`thought` 心跳。
    - `packages/host/src/adapters/mock-adapter.ts`：超时/取消保留已产出部分 `outputText`/`stdout`。
    - `packages/host/src/control/host-service.ts`：拆分 `closing`/`closed` 实现优雅关闭落盘；`worker.progress` 按 `512B` 或 `250ms` 聚合刷盘；Host 超时兜底等待 `handle.done`；`workspace-write` 结束时在 `worker.finished` 附加零 Token `verification`（`changedFiles`/`untrackedFiles`）。
    - `packages/runner/src/rpc/host-client.ts`、`direct-orchestrator.ts`、`tools.ts`：导出 `DEFAULT_WAIT_GRACE_BUFFER_MS = 15_000`，`waitForDispatch` 等待窗口恒大于 Host 超时窗口；`HostClient.close` 强杀等待放宽至 `6_000ms`。
  - **待续小项**：语言无关 JSON Golden 向量文件（`packages/protocol/fixtures/`）尚未单独抽离；多采样 `ZIMO_LIVE_SAMPLES=3`、真实路由 `ZIMO_LIVE_ROUTER_EVAL=1` 与 `ZIMO_LIVE_SECURITY_EVAL=1` 仍按需启用。

- [x] **P1-7 `token-optimizer` 只读 ACP 消耗监控全链路接入**
  - 来源：`alexgreensh/token-optimizer`（外部克隆于 `~/.zimo/tools/token-optimizer`，遵守 `PolyForm Noncommercial 1.0.0`，不拷贝源码入库，不安装任何全局 CLI Hook）
  - 落点：`docs/token-optimizer-integration.md`、`packages/protocol/src/{enums,usage,config,rpc-methods}.ts`、`packages/host/scripts/token-optimizer-bridge.py`、`packages/host/src/{telemetry/token-optimizer,adapters/process-utils,db/sqlite,control/host-service,bin/zimo-host}.ts`、`packages/runner/src/{rpc/host-client,cli/zimo}.ts`、`plugins/pi-roam-zimo/{contract,messages,own.server,server,web}.ts(x)`
  - 要点：支持 4 个 ACP Worker（`agy`/`codex`/`claude`/`grok`）完成态自动补全 + `usage_summary` RPC（不入 `RUNNER_TOOL_METHODS`，维持 8 工具边界）+ `zimo usage [--backfill]` / `zimo usage dashboard` + `zimo doctor` 非阻塞就绪检测 + Pi Roam Zimo Hub 监控面板与一键拉起原生看板（`24847`/`24843`/`24842`/`24848`）；修复 Grok `costUsdTicks` / `cachedReadTokens` / `reasoningTokens` 提取与 `usage.json` 回退；严格区分实测与牌价估算成本，未定价模型保留 `null`。

- [x] **P1-8 SQLite 分层记忆与只读召回**
  - Host 自动记录 L2 原文，L1 笔记保留来源，L0 简报按内容变化刷新。Runner 默认保留 8 个工具，可显式启用 4 个只读召回工具。
  - CLI、Pi Roam Hub 与离线回归见[记忆系统设计](memory-system-design.md)。

---

## P2（中长期演进：Phase 2/3 或 Rust Host 迁移阶段）

- [ ] **P2-1 持久化 Inbox/Outbox + 零模型门禁 + 多端游标**（`packages/host` / 未来 Rust Host，`2s` 合批、限流、低额度熔断，服务 IM 渠道与多端同步）
- [ ] **P2-2 窗口外四类持久账本 + 0.6E 软压缩检查点**（`packages/host` Wiki/FTS5 + `packages/runner/src/agent/pi-runner.ts`，探讨 vs 拍板分离、规矩/待答双区账本、原文前后轮回拉）
- [ ] **P2-3 按需 Git Worktree 隔离（冲突触发型）**（单写直连原目录，同仓第二路并行 `workspace-write` 才派生 Worktree）
- [ ] **P2-4 Strangler Fig 渐进式迁入 Rust Host**（Rust 先接管 stdio JSON-RPC、SQLite 与 4 项门禁，复用 P1-6 Golden 向量逐个迁移 Adapter）
- [ ] **P2-5 无执行史只读独立验收流 + 重复流程草案化**（复杂交付路由独立 `reviewer` 查磁盘实物；重复手动 ≥2 次生成待人工确认的 `SKILL.md` 草案）

---

## 明确不采纳 / 延后项

1. **多端原生客户端（Go 桌面 / SwiftUI / Kotlin Compose）**：已有 CLI 与 Pi Roam Web UI，不自建三端原生 App。
2. **自建 E2EE 云中继与 7×24 云端弹性沙箱**：远程优先复用 Pi Roam 或后续 Tailscale。
3. **重型全家桶依赖（内置浏览器、本地语音、独立向量库 `sqlite-vec`）**：检索优先 SQLite FTS5，浏览器/研究交给 Worker 原生能力。
4. **取消新建对话的单一永久主对话与激进主动推送**：保留 `runId` / `taskId` 清晰项目边界。
5. **反模式禁止**：每单重型异步复核会话、「必挑一错」提示词、便宜模型当主控。
