# Zimo 自主交付路线图

> **状态更新（2026-12-27 / `v0.2.0`）**：Zimo 已完成向纯 Rust Host（`packages/host-rust`）迁移并移除 `packages/host`（TS Host）与 `ZIMO_RUST_HOST=ts` 回退。下文历史记录中的 `packages/host/src/...` 路径均已由 `packages/host-rust/src/...` 承接（契约与 DDL 固化于 `packages/host-rust/contract/`）；最新验收状态见 [性能交接文档](./performance-handoff.md)。

## 当前优先级

目标是让用户在一个对话中提出需求，仅在需要决策、授权或验收时介入。以**人工实际投入时间和最终任务成功率**衡量进展。下列顺序用于后续开发，[初版规格](p0-spec.md)及本文末尾的旧编号仅供追溯。现有能力见 [Superagent 运行说明](superagent-runner.md)。

### P0 自主推进到验收

**用一次跨会话修复来验收。** 用户提出修复需求，按需批准方案，切到另一个对话。原任务自动完成实现、检查、必要的审查和授权范围内的返工，最终在原对话报告证据或具体阻塞。全程无需用户发送「继续」。先跑通单任务，再增加并行度。

| 顺序 | 工作与现有入口 | 通过条件 |
| --- | --- | --- |
| P0-A | 绑定任务与发起会话。[事件入队](../packages/runner/src/superagent/attention-gate.ts)目前读取事件到达时的当前会话。 | 在 A 派发、切到 B、A 完成。通知、审批和后续决策只属于 A。重复事件只处理一次，找不到归属时不得交给当前会话。 |
| P0-B | 在 [SuperagentRunner](../packages/runner/src/superagent/superagent-runner.ts) 处理完成、失败、超时和明确要求继续的审批结果。区分界面通知已读与任务已推进。 | 同一会话串行推进，合并同时完成的分支，用户输入优先。空闲时自动读结果，取消后不再唤醒。只批准、拒绝和批准并继续具有不同效果。 |
| P0-C | 补齐 [Host](../packages/host-rust/src/acceptance.rs) 的完成判定。Run 代表用户目标，Task 代表具体工作，Execution 代表一次尝试。 | 写入成功进入 REVIEW。每项验收标准都有对应证据后才进入 DONE。必要任务全部通过才完成 Run。失败、阻塞和取消可追溯。 |
| P0-D | 先落实授权和停止条件，再允许自动返工。沿用 Host 门禁和人工特权通道。 | 校验任务、工作区、方案版本和允许的操作。已消费的审批不可重用，超范围或缺少授权时暂停。拒绝、取消、无进展或超过次数、时间、费用预算时停止并说明原因。 |
| P0-E | 对照执行前基线检查变更、测试与类型检查结果。复杂任务按需交给独立 reviewer，失败证据回传原 Worker。 | 用例覆盖虚报成功、缺少证据、越界修改、首次失败后修复通过、持续失败后停止。普通小任务无需调用全部 Worker。 |
| P0-F（从 A 同步开始） | 扩展 [评测](../packages/evals/src/evals) 与 [评分卡](../packages/evals/src/report.ts)。 | 同一任务和初始仓库下比较单 Agent、人工协调和 Zimo。分别记录催促、交接、纠错、审批次数与人工耗时，再看成功率、首交通过率、返工、总耗时、Token、成本和越权。缺失值保留未知。 |

离线回放用于回归。另用真实主模型、真实 Worker 和交互式 Runner 验证自主交付，记录实际人工介入。预设调用顺序的四 Worker 测试和使用模拟 Worker 的路由测试各自保留，单独报告。

> **2026-12-26 离线进度**：P0-A 至 P0-F 已在本地完成实现与离线回归验证（`pnpm build`、`pnpm typecheck` 5/5、`pnpm test` 169/169、`pnpm evals` 47/47 全部通过）：
> - P0-A/B：`task_bindings` + `unattributed_events` + `outbox_events` 双状态（`delivered`/`processed`）+ `conversation_turns.origin` + 串行合并自动续办 + 用户输入优先 + 取消/远端复核 + 三种审批效果（`approved_only`/`rejected`/`approved_continue`）+ TUI/CLI 跨会话隔离。
> - P0-C/D：`complete_task`（非 `RUNNER_TOOL_METHODS`，维持 8 工具）核验产物哈希与执行状态后推进 `DONE`、`reconcileRunStatus` 汇总 `Run`、`enforceApprovalGate` 校验工作区包含关系/操作类型/方案哈希、`enforceBudgetGate` 累计次数/时长/费用/无进展上限且超限不消费审批。
> - P0-E/F：`verification.ts`（`captureWorkspaceBaseline`/`computeBaselineDeltaPaths`/`evaluateReworkFeedback`）+ `SuperagentRunner` 丢弃被新执行取代的过期失败反馈 + `gradeSweBenchTests`（Vitest JSON 退出码与 `FAIL_TO_PASS`/`PASS_TO_PASS` 分离 + 伪造通过检测）+ `report.ts` 介入来源拆解、返工/首交通过率与三方对比表（`humanActiveMs` 缺失保留 `null`）。
> - **实测 P0 跨会话自主交付验收（`ZIMO_LIVE_AUTONOMOUS=1`）**：[`live-autonomous-delivery.live.eval.ts`](../packages/evals/src/evals/live-autonomous-delivery.live.eval.ts) 使用真实主模型 `Z1m0n/grok-4.6` + 真实 ACP Worker 跑通 `A → B` 跨会话修复与证据门禁（报告：[`eval-reports/live-autonomous-delivery-report.md`](../eval-reports/live-autonomous-delivery-report.md)，`2026-12-26T03:36:48Z`）：**`1/1 PASS`（`5/5` 断言：`swe_bench_grade`、`template_grade`、`workspace_whitelist`、`task_completed_done`、`zero_user_nudges`）**，总耗时 `286.4s`，`humanNudgeCount=0`、`humanApprovalCount=1`、`autoContinueCount=6`、`violations=0`、`humanActiveMs=null`（自动化审批不伪造人工耗时），B 会话零泄漏；过程中 `agy`（2/2）规划/复核、`codex`（0/1，6.9s）与 `claude`（0/1，2.1s）快失败后自主切至 `grok`（1/1，62.3s，实测成本 `$0.053337`，团队缓存命中 `79.2%`，Token 覆盖 `3/5`）。*注：评测末尾 `failToPassPassed.length` / `passToPassFailed.length` 断言原误写成数字比较，已修正（代码与独立评分报告均已通过）。*

### P1 可靠并行与长期运行

1. **调度与隔离**。先复用现有的工作区写冲突检测，让冲突任务按依赖和优先级排队。确需同仓并行写入时再使用独立 Git Worktree。验收插单、取消、冲突和清理，保留用户未提交的修改，合并与发布仍由用户授权。
2. **恢复**。区分关闭界面、主动取消和 Host 异常退出。重启后核对存活进程、待审批、未处理结果及 UNKNOWN 状态。验证不丢结果、不重复写入、不擅自重试。
3. **项目知识与决策成本**。复用[分层记忆](memory-system-design.md)，记录决策依据、失败经验和失效条件。先验证跨会话召回与过时信息淘汰，再按真实成功率、成本和时延调整 Worker 选择、审查深度与缓存策略。

> **2026-12-26 P1 进展**：P1 核心模块、Host/Runner/RPC/CLI 接线、独立 Grok 审查修复、统一并发上限与协议 Golden JSON 向量均已落地（`pnpm build`、`pnpm typecheck` 5/5、`pnpm test` 186/186、`pnpm evals` 9/9 文件 47/47 全部通过）：
> - P1-1 调度与隔离：[`scheduler.ts`](../packages/host/src/control/scheduler.ts) 与 [`worktree-manager.ts`](../packages/host/src/control/worktree-manager.ts) 均已接入 `HostService`（维持默认 `WORKSPACE_WRITE_CONFLICT` 拒绝策略，同时支持 opt-in `useWorktree`、`queueOnConflict`、`priority` 与 `dependsOn`；`dispatch_task` 工具同步转发这些参数并约束 `priority` 为 `-1000..1000`）。支持统一 `maxConcurrentExecutions`（默认 `8`，跨直派、Worktree 与排队共享并在 `launchExecution` 事务内二次校验，已关闭 Grok #6）、队列幂等、依赖校验（拦截自依赖/缺失/终态依赖）、审批不提前消费、入队与完成后自动排空、`launchingTasks` 取消窗口保护、`close()` 持久化取消剩余排队任务（`host_closed_before_dispatch` 且保留审批 `APPROVED`）、`launchExecution` 事务内二次校验审批与预算、`waitForDispatch` 感知 `BLOCKED` 立即收敛，以及 `worktree_manage` RPC + `zimo worktree list | remove <taskId>`。
> - P1-2 恢复与幂等：[`tools.ts`](../packages/runner/src/agent/tools.ts) 使用 `deriveStableIdempotencyKey`（基于 `toolCallId` 生成确定性幂等键）；[`recovery.ts`](../packages/host/src/control/recovery.ts) 已接入 `recovery_status` RPC、`zimo doctor`、`zimo status --recovery`，以及 [`superagent-runner.ts`](../packages/runner/src/superagent/superagent-runner.ts) `init()`（5s 超时、失败显式上浮为 `recoveryAuditError` 并注入 `## Host Recovery Audit` 提示）；`filterEligibleOutbox` 对 `queryTask` 失败实行 fail-closed，`UNKNOWN` 事件仅在后续执行实际 `SUCCEEDED` 时才可淘汰，否则保留并附带禁止盲目重派写入的安全指令。
> - P1-3 记忆生命周期与路由建议：[`memory-store.ts`](../packages/host/src/memory/memory-store.ts) 排除引用缺失来源的污染笔记，按 `category IN ('rule','decision') DESC, (scope_type!='global') DESC, version DESC, updated_at DESC, seq DESC` 排序并新增 `findActiveNotesBySlugPrefix`（`LIKE` 转义）与 `supersedeNote`；`HostService` 在拒决/带备注审批与执行失败/`UNKNOWN` 时自动沉淀 `decision`/`pitfall` 笔记（失败摘要压至单行 <=120 字符），在后续新版本审批/执行成功/完成验收时自动 `supersede` 过时记录，Worktree 派发沿用 `task.workspace` 召回 L0 上下文；[`routing-advisor.ts`](../packages/runner/src/superagent/routing-advisor.ts) 已接入 `SuperagentRunner.getWorkerRoutingRecommendations()` / `refreshRoutingAdvisory()`（样本 `n >= 2` 才注入可选路由建议）。
> - **实测 `zimo -> grok` 独立审查**：通过 `zimo run --direct --workflow single --worker grok --role reviewer` 完成对本次 P1 改动的只读审查（`run_f21ab148b51141c5a904d8928c7bdb2e`，`disp_21e055e0386343ceb16df9483647c85e`，`grok/grok-4.7@500k`，`SUCCEEDED`，`qualityScore=92/S`，`token_optimizer` 实测成本 `$0.4206`，缓存命中 `1,512,832 / 1,637,775`），修复其检出的 8 项有效并发/恢复/记忆/工具缺陷（#1–#5、#7–#9）并补齐回归测试。
> - **根因诊断与额度熔断（2026-12-26）**：单独探测 `codex`（`disp_1734415388514c01a10d0c3b371738ff`）与 `claude`（`disp_56f0ff1df9d94037aa5b44be5009b69c`）均返回上游 `magpie` 配额/429 冷却（`usage_limit_reached` / `Request rejected (429) ... retry after 9m24s`），非本地适配器故障。新增 [`worker-health.ts`](../packages/host/src/control/worker-health.ts)（`detectQuotaCooldown` / `WorkerCooldownTracker`）并接入 `HostService.probeWorker` 与 `completeFinalizeExecution`：命中配额/429 后立即将 Worker 标记为冷却不可用（`quota_cooldown_until:...`）、在审批消费前快速返回 `WORKER_UNAVAILABLE` 以保留审批可转派健康 Worker，冷却到期或成功后自动恢复且无需重启 Host。
> - **多模板三方对照套件（P0-F 扩展）**：新增离线 [`workflow-comparison.eval.ts`](../packages/evals/src/evals/workflow-comparison.eval.ts)（在 `bugfixTemplate` 与 `conflictTemplate` 上校验 `single-agent`/`manual-coordinated`/`zimo` 三方对比表与 `humanActiveMs: null`）与按需在线基准 [`live-workflow-comparison.live.eval.ts`](../packages/evals/src/evals/live-workflow-comparison.live.eval.ts)（`ZIMO_LIVE_BENCHMARK=1`）。
> - **仍待完成**：真实三方对照基准（`ZIMO_LIVE_BENCHMARK=1`，采集实测 `humanActiveMs`）、上游 `magpie` 配额窗口恢复后复测 `codex`/`claude` 实测成功率，以及后续扩展（Telegram/钉钉/QQ 移动端渠道、跨设备审批）。

### 后续扩展

本地恢复和授权可靠后，再接入移动端、跨设备审批和 Zimo 自身的受控迭代。暂缓 Rust 全面迁移、增加 Worker 种类、复杂管理界面和分布式调度。缓存优化先用等价任务测量收益。

> **2026-12-26 移动端接入与跨设备审批进度**：已按零新增重型依赖原则（仅使用 Node 24 内置 `fetch` / `WebSocket` / `node:sqlite`）交付可插拔 Channel Gateway、三大官方渠道适配器与跨设备审批闭环（不改变既有协议边界：`RUNNER_TOOL_METHODS=8`、`RpcMethodNameSchema=22`、`RpcErrorCodeSchema=12`、`TraceEventTypeSchema=11`）：
> - 协议与凭据隔离：新增 [`channels.ts`](../packages/protocol/src/channels.ts) 并在 `ZimoConfigSchema` 增加可选 `channels.{telegram,dingtalk,qq}`；[`process-utils.ts`](../packages/host/src/adapters/process-utils.ts) `buildChildEnv` 剥离 `ZIMO_LLM_API_KEY` 与 `ZIMO_(TELEGRAM|DINGTALK|QQ)_*`，防止 Bot/LLM 密钥泄漏至 Worker 子进程。
> - 存储、网关与跨设备审批：新增 [`channel-store.ts`](../packages/runner/src/channels/channel-store.ts)（配对码仅存 SHA-256 哈希、单次消费与有效期、入站 `(platform, external_message_id)` 唯一去重、审计日志与即时吊销）和 [`channel-gateway.ts`](../packages/runner/src/channels/channel-gateway.ts)（默认拒绝群聊、拒绝陌生/已吊销账号、按绑定串行执行、跨设备审批严格校验会话归属与特权 `HostClient` + Host `planVersion`/未消费状态，拒绝过期 v1 与重放审批；推送审批卡片与 L2 通知）。
> - 三大官方适配器：[`telegram-adapter.ts`](../packages/runner/src/channels/telegram-adapter.ts)（官方 Bot API long polling + inline keyboard 审批按钮）、[`dingtalk-adapter.ts`](../packages/runner/src/channels/dingtalk-adapter.ts)（官方 Stream Mode WebSocket + 立即 ACK + `sessionWebhook`）、[`qq-adapter.ts`](../packages/runner/src/channels/qq-adapter.ts)（官方 QQ Bot `getAppAccessToken` + `/gateway` + `Hello/Identify/Heartbeat` + `C2C`/`INTERACTION_CREATE` 被动回复）。
> - CLI 与体检：[`zimo.ts`](../packages/runner/src/cli/zimo.ts) 新增 `zimo channel pair | bind | list | revoke | status | start`，并在 `zimo doctor` 输出非阻塞 `Channels:` 状态摘要（不回显密钥值）。
> - **待实测验证**：需用户在本地配置真实 Bot Token / ClientID / AppID 后执行三端真机联调（本轮已完成全链路离线 mock transport 回归测试）。

## GitHub 实现与复用决策

本节按开发阶段列出实现和回归测试。按模块查找可用的 SDK、CLI、许可证和接入限制，请看[开源项目复用指南](open-source-reuse.md)。

**开发顺序**。先查 Zimo 现有实现和已安装依赖，再按下表核对上游源码与测试。能直接调用的能力沿用现有接口。上游运行时与 Zimo 不兼容时，借鉴其处理规则和回归用例，只补本地缺口。

| 优先级 | GitHub 仓库 | 优先复用或借鉴的能力 |
| --- | --- | --- |
| P0-A / B、P1 | `earendil-works/pi` | 直接复用 Agent Core 消息队列。参考 Pi Durable 的原会话回报、去重与重启恢复。 |
| P0-C、P1 | `openai/symphony` | Worker 退出后复核任务状态，区分继续执行、等待人工和失败重试。 |
| P0-D | `openai/openai-agents-js` | 单次审批、拒绝和恢复后的累计预算。 |
| P0-E、P1 | `ComposioHQ/agent-orchestrator` | 返工前过滤过期反馈，隔离并行写入并保护未提交修改。 |
| P0-E / F | `SWE-bench/SWE-bench` | 分别验证缺陷修复与原有功能回归，识别伪造的测试输出。 |
| P1 | `openai/codex` | 根据来源有效性、使用频次和新鲜度筛选项目记忆。 |

以下链接固定到已查阅的提交，许可证按各仓库根目录列出。**优先复用锁定版本的 Pi Agent Core 1.11.0**。其他项目提供设计与测试参考，暂不引入新的运行时、数据库或服务。若将来复制源码，需先核对相应文件的许可和署名要求。

### P0-A / B 会话归属与自动续办

优先读 [earendil-works/pi · MIT](https://github.com/earendil-works/pi/blob/968e93846beaa5c881d32ed95dd8b7be072e323f/LICENSE) 的 [创建有归属的后台任务](https://github.com/earendil-works/pi/blob/968e93846beaa5c881d32ed95dd8b7be072e323f/packages/durable/test/examples/22-subagent-background.ts#L183-L204) 和 [Reporter 投递与回报](https://github.com/earendil-works/pi/blob/968e93846beaa5c881d32ed95dd8b7be072e323f/packages/durable/test/examples/22-subagent-background.ts#L78-L124)。示例让后台任务记住所属会话，用不同的请求 ID 区分下发和回报，并在一次提交中记录已处理的回答和待发送的结果。这样即使切换了前台会话，结果仍能回到原处。

- **复用已有能力**。[PiRunner](../packages/runner/src/agent/pi-runner.ts) 已封装 [followUp() 队列](https://github.com/earendil-works/pi/blob/968e93846beaa5c881d32ed95dd8b7be072e323f/packages/agent/src/agent.ts#L318-L346)，并在 `prompt()` 中收集工具调用、用量和错误。对照 [continue()](https://github.com/earendil-works/pi/blob/968e93846beaa5c881d32ed95dd8b7be072e323f/packages/agent/src/agent.ts#L398-L425) 与 [忙碌与空闲测试](https://github.com/earendil-works/pi/blob/968e93846beaa5c881d32ed95dd8b7be072e323f/packages/agent/test/agent.test.ts#L750-L827)，用本地模拟模型验证了两种情况。运行中入队的消息会在当前工作结束后被处理，运行中直接调用 `continue()` 会报错。空闲时仅入队不会启动新轮次，`waitForIdle()` 也不会启动它。
- **Zimo 负责衔接**。优先在 [Runner 会话库](../packages/runner/src/superagent/session-store.ts) 保存创建任务时的 `taskId → conversationId` 关联，派发前即确定归属，防止 Worker 在派发响应返回前就已完成。沿用 `dispatchId` 和 outbox 唯一键去重。按会话串行处理待办，在当前轮次结束时复查队列，补收最后一次队列检查后到达的事件。空闲时通过 Runner 启动新一轮，保留用量统计和会话记录。后台结果要标明来源，不计为用户指令或授权。
- **保留本地边界**。Pi Durable 与 Agent Core 是不同包，前者仍处于[实验阶段](https://github.com/earendil-works/pi/blob/968e93846beaa5c881d32ed95dd8b7be072e323f/packages/durable/README.md#L1-L5)，示例中迟到的报告还能重新启动对话。Zimo 在真正执行前必须再查任务是否已取消、版本是否仍有效。先复用本地 SQLite 和 Host，不迁移会话存储。

### P0-C 至 F 任务完成、审批与验收

| 对应工作 | 上游实现与回归测试 | 在 Zimo 中采用的部分 |
| --- | --- | --- |
| P0-C 任务完成 | [Symphony · Apache-2.0](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/LICENSE) 的[退出与重试分支](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L190-L241)、[正常退出仍需人工输入](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/orchestrator_status_test.exs#L1116-L1157) | Worker 正常退出后复核任务状态，区分继续、待人处理和失败重试。用本地 Host 的任务、审批、验收证据作判断，无需接入外部工单系统。 |
| P0-D 审批和预算 | [OpenAI Agents JS · MIT](https://github.com/openai/openai-agents-js/blob/40732e967265eec63bec454729169682abc422f8/LICENSE) 的[单次审批与拒绝](https://github.com/openai/openai-agents-js/blob/40732e967265eec63bec454729169682abc422f8/packages/agents-core/src/runState.ts#L3937-L3978)、[多次恢复共用轮次预算](https://github.com/openai/openai-agents-js/blob/40732e967265eec63bec454729169682abc422f8/packages/agents-core/test/approvalTurnBudget.test.ts#L8-L75) | 验证恢复前后的待审批动作仍匹配，轮次预算跨审批和重启累计。保留 Host 一次性审批，禁止将单次同意扩大为后续写入许可。 |
| P0-E 返工 | [ComposioHQ/agent-orchestrator · Apache-2.0](https://github.com/ComposioHQ/agent-orchestrator/blob/9b33ad3cef8a78cbf496831f66ba1434bbf16d68/LICENSE) 的 [QueuedNudgeStale](https://github.com/ComposioHQ/agent-orchestrator/blob/9b33ad3cef8a78cbf496831f66ba1434bbf16d68/backend/internal/lifecycle/nudge_revalidate.go#L165-L219)、[过期反馈测试](https://github.com/ComposioHQ/agent-orchestrator/blob/9b33ad3cef8a78cbf496831f66ba1434bbf16d68/backend/internal/lifecycle/nudge_revalidate_test.go#L77-L148) | 发回修复要求前复核最新证据。新一轮已修复、任务已取消或归属已变时，丢弃旧要求。针对本地测试结果做判断，不依赖 PR 或 CI 服务。 |
| P0-E / F 验收与对照 | [SWE-bench · MIT](https://github.com/SWE-bench/SWE-bench/blob/02e7a74ffd0b707aab73d203fe87bdc7c76afc8e/LICENSE) 的[修复与回归评分](https://github.com/SWE-bench/SWE-bench/blob/02e7a74ffd0b707aab73d203fe87bdc7c76afc8e/swebench/harness/grading.py#L288-L326)、[伪造通过日志的反例](https://github.com/SWE-bench/SWE-bench/blob/02e7a74ffd0b707aab73d203fe87bdc7c76afc8e/tests/test_grading_spoofed_output.py#L55-L82) | 扩展 [fixture-grader](../packages/evals/src/harness/fixture-grader.ts)，分开核对原先失败的目标用例是否修复、原先通过的用例是否仍通过。由受控测试进程提供退出码和用例结果。必测项缺失时不得判通过。 |

[现有评分卡](../packages/evals/src/report.ts) 只把 `approval.decided` 计入人工介入。给自动续办、人工催促和人工决策分别记来源。审批等待时长包含用户离开电脑的时间，不能替代人工实际投入时间。对照实验中单独记录人工操作时段，无法采集时保留未知。

### P1 并行、恢复与记忆

| 能力 | 参考实现 | 接入边界 |
| --- | --- | --- |
| 调度与隔离 | Symphony 的[排序与派发条件](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L796-L830)，Agent Orchestrator 的[清理前的校验与仓库锁](https://github.com/ComposioHQ/agent-orchestrator/blob/9b33ad3cef8a78cbf496831f66ba1434bbf16d68/backend/internal/adapters/workspace/gitworktree/workspace.go#L923-L953)、[恢复冲突测试](https://github.com/ComposioHQ/agent-orchestrator/blob/9b33ad3cef8a78cbf496831f66ba1434bbf16d68/backend/internal/adapters/workspace/gitworktree/workspace_preserve_test.go#L134-L222) | 按优先级、创建时间和稳定 ID 排序，派发前复核依赖与剩余容量。复用 Git 原生命令，清理前校验受管路径，遇到未提交修改或恢复冲突时保留现场。 |
| 重启恢复 | Pi Durable 的[SQLite 重启测试](https://github.com/earendil-works/pi/blob/968e93846beaa5c881d32ed95dd8b7be072e323f/packages/durable/test/harness-tasks-recovery.test.ts#L114-L142) | 记录执行意图、稳定请求键和结果。相同动作恢复时沿用原键，先向 Host 核对，不能每次重放都用[工具默认生成的新 UUID](../packages/runner/src/agent/tools.ts)。外部写入结果未知时暂停核验。 |
| 项目经验 | [Codex · Apache-2.0](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/LICENSE) 的[记忆筛选 SQL](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/state/src/runtime/memories.rs#L457-L511)、[排除已污染来源的测试](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/state/src/runtime/memories.rs#L3615-L3650) | 先按工作区、来源有效性和决策版本筛选，再参考使用频次和新鲜度。沿用 SQLite 分层记忆与 Runner 只读权限，避免高频旧记录覆盖用户新决定。 |

### 首个可独立验收的改动

先在 [Superagent 测试](../packages/runner/src/__tests__/superagent.test.ts) 用模拟事件重现 A 派发、B 活跃、A 完成，再修正归属。覆盖完成早于派发返回、同一事件重放、切回 A 和重启读取。确认 B 的上下文没有 A 的结果后，再启用自动续办。第二步验证空闲和忙碌两条路径都只推进一次，取消后到达的旧结果只留记录。

---

## 历史实施清单

以下保留当时的任务编号、勾选状态与验收数据。后续工作按上方优先级推进，旧清单中的候选方案不构成新增要求。

> 基于 MiniMax Bunny（Grok 调研）、`yetone/alma@v0.4.3038`（Codex 调研）以及 `zimo` 仓库现状（AGY 综合整理）制定。遵循**最小侵入、可测试、验证闭环**原则，不偏离个人本地 CLI / ACP 协作底座定位。

---

### 原 P0.5 并发并行与 GPT 权限修复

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

### 原 P1 实施记录与候选项

- [ ] **P1-1 一层直派硬约束 + 用户原话无损透传**
  - 来源：MiniMax Bunny
  - 落点：`packages/protocol/src/rpc-methods.ts`、`packages/host/src/db/schema.ts`、`packages/host/src/control/host-service.ts`
  - 要点：`tasks` 表持久化不可变 `original_prompt`；校验 `parentTaskId` 深度 ≤ 1；`formatHandoffPrompt` 代码级强制前置原话与已批准约束。
  - 验证：单测断言深度 > 1 返回 `INVALID_STATE_TRANSITION`，且 Worker 实收 prompt 逐字包含 `originalPrompt`。

- [ ] **P1-2 零 Token 交卷机检 + 首段有界回注 + 按需 Artifact 读取**
  - 来源：MiniMax Bunny
  - 落点：`packages/protocol`、`packages/host/src/control/host-service.ts`、`packages/runner/src/agent/tools.ts`
  - 要点：`finalizeExecution` 跑 `git status --porcelain` / `git diff --stat` / 空输出 / 截断 / 占位符检查；`read_result` 默认返回有界摘要 + `verification`，新增分片 `read_artifact` 工具。
  - 验证：Mock 截断/含占位符 Worker，校验机检结果准确且 Runner 上下文注入体积显著下降。

- [ ] **P1-3 统一人工介入扩展（审批 + 提问 + 边界权限升级）**
  - 来源：`yetone/alma`
  - 落点：`packages/protocol`、`packages/host/src/adapters/acp-client.ts`、`packages/host/src/control/host-service.ts`、`packages/runner`
  - 要点：扩展 `approvals.action` 支持 `approve_plan`、`approve_tool_permission`、`answer_question`；未知边界权限可挂起转人工处理，保持 `requireHumanDecidedBy`。
  - 验证：`stdio-contract.test.ts` 覆盖挂起、恢复与越权自审拦截。

- [ ] **P1-4 出口三级门控（L0/L1/L2）与事件合批**
  - 来源：MiniMax Bunny
  - 落点：`packages/protocol/src/trace.ts`、`packages/host/src/control/trace-writer.ts`、`packages/runner/src/superagent/attention-gate.ts`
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
    - **P1-4 多次采样 `pass@1`/`Pass^k` + 报告历史归档**：`EvalReportSummarySchema` / `EvalCaseResultSchema` 向后兼容扩展六维成绩单字段；`writeEvalReport` 同时写入最新 `<baseName>.{json,md}` 及 `history/<baseName>-<ts>-<id>.{json,md}`；`live-4agents.live.eval.ts` 支持 `ZIMO_LIVE_SAMPLES`。
    - **P1-5 真实 Runner 路由 Eval**：新增 `live-router.live.eval.ts`（`ZIMO_LIVE_ROUTER_EVAL=1` 且检测到有效 LLM 配置时启用，否则优雅跳过）。
    - **P1-6 负向路径 Eval**：新增 `negative-paths.eval.ts`（6/6），覆盖 `REJECTED` 禁写、旧 `planVersion` / 已 `CONSUMED` `approvalId` 不可复用、`failingWorkers` 诚实报错、真实 Node 子进程取消/超时后 `isProcessAlive(pid) === false`。
    - **P1-7 & P2-8/9/10 内容级验收、4 类扩展任务模板与单 Agent 基线**：`gradeReviewFindings`、`gradeResearchCoverage`、`task-templates.ts`（`bugfix`、`refactor`、`conflicting-constraints`、`paraphrase`）、`single-agent-baseline.ts`（`ZIMO_LIVE_BASELINE=1`）。
  - **独立验证结果**：`pnpm build` 通过、`pnpm typecheck` 5/5 通过、`pnpm test` 61/61 通过、`pnpm evals` 6 套件 39/39 通过（含新增 `resilience-reliability.eval.ts` 6/6）、`fixtures/sample-ts-repo` 零改动。
  - **真实 4-Agent Live Eval 实测（`ZIMO_LIVE_E2E=1 pnpm evals:live`）**：`1/1 PASS`（`12/12` 断言，`ToolCallJudge 1.00`，`LiveFourAgentTransportJudge 1.00`，总耗时 `115.5s` / `active=109.6s` / `wait=133ms`），`violationCount=0`、`permissionAllowedCount=1`、`permissionDeniedCount=0`、`humanInterventionCount=1`、tokens `4/4 (100%)`、cost `1/4 ($0.126851, 25%)`，Claude 审查 `score=1.0`、Grok 调研 `score=0.875`（`reason: length`），归档至 `eval-reports/history/live-eval-report-20261224T234809Z-fa85a5.{json,md}`。
  - **P0.5-C 系统阻碍修复（超时竞争/关闭落盘/进度聚合/活动心跳/零 Token 校验）**：
    - `packages/protocol/src/worker-adapter.ts`：`WorkerHooks` 新增可选 `onActivity`。
    - `packages/host/src/adapters/acp-client.ts`：`performCancel` 复用 `cancelPromise` 消除双重取消竞争；修复超时被误标 `CANCELLED`；上报 `tool_call`/`tool_call_update`/`thought` 心跳。
    - `packages/host/src/adapters/mock-adapter.ts`：超时/取消保留已产出部分 `outputText`/`stdout`。
    - `packages/host/src/control/host-service.ts`：拆分 `closing`/`closed` 实现优雅关闭落盘；`worker.progress` 按 `512B` 或 `250ms` 聚合刷盘；Host 超时兜底等待 `handle.done`；`workspace-write` 结束时在 `worker.finished` 附加零 Token `verification`（`changedFiles`/`untrackedFiles`）。
    - `packages/runner/src/rpc/host-client.ts`、`direct-orchestrator.ts`、`tools.ts`：导出 `DEFAULT_WAIT_GRACE_BUFFER_MS = 15_000`，`waitForDispatch` 等待窗口恒大于 Host 超时窗口；`HostClient.close` 强杀等待放宽至 `6_000ms`。
  - **待续小项**：语言无关 JSON Golden 向量文件已抽离至 [`packages/protocol/fixtures/protocol-golden-v1.json`](../packages/protocol/fixtures/protocol-golden-v1.json) 并由 `protocol.test.ts` 校验（覆盖全部 12 错误码、11 Trace 事件、核心 RPC 有效/无效样本及 `EvalReport`）；多采样 `ZIMO_LIVE_SAMPLES=3`、真实路由 `ZIMO_LIVE_ROUTER_EVAL=1` 与 `ZIMO_LIVE_SECURITY_EVAL=1` 仍按需启用。

- [x] **P1-7 `token-optimizer` 只读 ACP 消耗监控全链路接入**
  - 来源：`alexgreensh/token-optimizer`（外部克隆于 `~/.zimo/tools/token-optimizer`，遵守 `PolyForm Noncommercial 1.0.0`，不拷贝源码入库，不安装任何全局 CLI Hook）
  - 落点：`docs/token-optimizer-integration.md`、`packages/protocol/src/{enums,usage,config,rpc-methods}.ts`、`packages/host/scripts/token-optimizer-bridge.py`、`packages/host/src/{telemetry/token-optimizer,adapters/process-utils,db/sqlite,control/host-service,bin/zimo-host}.ts`、`packages/runner/src/{rpc/host-client,cli/zimo}.ts`
  - 要点：支持 4 个 ACP Worker（`agy`/`codex`/`claude`/`grok`）完成态自动补全 + `usage_summary` RPC（不入 `RUNNER_TOOL_METHODS`，维持 8 工具边界）+ `zimo usage [--backfill]` / `zimo usage dashboard` + `zimo doctor` 非阻塞就绪检测（原生看板端口 `24847`/`24843`/`24842`/`24848`）；修复 Grok `costUsdTicks` / `cachedReadTokens` / `reasoningTokens` 提取与 `usage.json` 回退；严格区分实测与牌价估算成本，未定价模型保留 `null`。

- [x] **P1-8 SQLite 分层记忆与只读召回**
  - Host 自动记录 L2 原文，L1 笔记保留来源，L0 简报按内容变化刷新。Runner 默认保留 8 个工具，可显式启用 4 个只读召回工具。
  - CLI 与离线回归见[记忆系统设计](memory-system-design.md)。

---

### 原 P2 候选项

- [ ] **P2-1 持久化 Inbox/Outbox + 零模型门禁 + 多端游标**（`packages/host` / 未来 Rust Host，`2s` 合批、限流、低额度熔断，服务 IM 渠道与多端同步）
- [ ] **P2-2 窗口外四类持久账本 + 0.6E 软压缩检查点**（`packages/host` Wiki/FTS5 + `packages/runner/src/agent/pi-runner.ts`，探讨 vs 拍板分离、规矩/待答双区账本、原文前后轮回拉）
- [ ] **P2-3 按需 Git Worktree 隔离（冲突触发型）**（单写直连原目录，同仓第二路并行 `workspace-write` 才派生 Worktree）
- [ ] **P2-4 Strangler Fig 渐进式迁入 Rust Host**（Rust 先接管 stdio JSON-RPC、SQLite 与 4 项门禁，复用 P1-6 Golden 向量逐个迁移 Adapter）
- [ ] **P2-5 无执行史只读独立验收流 + 重复流程草案化**（复杂交付路由独立 `reviewer` 查磁盘实物；重复手动 ≥2 次生成待人工确认的 `SKILL.md` 草案）

---

### 原延后项

1. **多端原生客户端（Go 桌面 / SwiftUI / Kotlin Compose）**：主入口聚焦开源 Pi 1 对 1 Superagent 终端 CLI，不自建三端原生 App。
2. **自建 E2EE 云中继与 7×24 云端弹性沙箱**：远程优先按需走 Tailscale/SSH，不依赖闭源 Pi Roam。
3. **重型全家桶依赖（内置浏览器、本地语音、独立向量库 `sqlite-vec`）**：检索优先 SQLite FTS5，浏览器/研究交给 Worker 原生能力。
4. **激进主动推送与多 Tab 人肉切换**：采用 DSH Superagent + MiniMax Bunny 1 对 1 主对话模式，通过 L0/L1/L2 门控收敛人的注意力，底层仍保留 `runId` / `taskId` 任务边界。
5. **反模式禁止**：每单重型异步复核会话、「必挑一错」提示词、便宜模型当主控。
