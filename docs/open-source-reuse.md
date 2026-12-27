> 2026-12-27 更新（`v0.2.0`）：自 `v0.2.0` 起 Zimo 已完成向纯 Rust Host（`packages/host-rust`）迁移并移除 `packages/host`（TS Host）与 `ZIMO_RUST_HOST=ts` 回退。下述历史阶段与调研保留供追溯。

# Zimo 开源项目复用指南

2026-12-26 · 20 个 GitHub 开源项目 · 面向本地 Windows、TypeScript、SQLite 和现有 CLI Worker

本指南按[目标架构](architecture-v0.4.md)的职责划分，列出可沿用的依赖、按需接入的工具和适合借鉴的实现。开发顺序、验收标准和各阶段的[实现与复用决策](p1-implementation-checklist.md#github-实现与复用决策)由自主交付路线图维护。

## 1. 交互与接入

- **按渠道直接复用**　[grammY](https://github.com/grammyjs/grammY/blob/main/src/bot.ts)（MIT）提供 Telegram 长轮询。[QQ Bot Node.js SDK](https://github.com/tencent-connect/qqbot-nodejs/blob/main/README.zh-CN.md)（MIT）提供 WebSocket 和 Webhook。[钉钉 Stream SDK](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs/blob/main/README.md)（MIT）处理机器人收消息和卡片回调。先选实际使用最多的一条渠道，原有 Pi TUI 继续承担本地交互。
- **Zimo 保留**　账号绑定、渠道消息去重、原会话路由、审批权限与方案版本核对。收到消息后先持久化，耗时任务交回 Runner，避免阻塞接收循环。
- **验收**　同一条消息重投两次只创建一个任务。陌生账号、已撤销授权和旧版本审批都不触发执行。

## 2. Superagent 智能编排

- **继续使用**　[Pi 的 Agent 循环](https://github.com/earendil-works/pi/blob/4ef85d70f25088f1a5bc494ac85abf617d18480a/packages/agent/src/agent-loop.ts#L304-L320)（MIT）在工具执行中处理用户插话，循环收尾时读取后续消息。[消息队列入口](https://github.com/earendil-works/pi/blob/4ef85d70f25088f1a5bc494ac85abf617d18480a/packages/agent/src/agent.ts#L318)已被 Zimo 的 [`pi-runner.ts`](../packages/runner/src/agent/pi-runner.ts) 封装。空闲会话的恢复仍需由 Runner 触发。
- **重点借鉴**　[DeepSeek DSH 的回复路由](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/core/replies.ts#L26-L33)（MIT）按触发消息和任务来源决定回复目的地。[Outbox](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/app/outbox.ts#L18-L44)将回执持久化并按消息 ID 去重，[Assignments](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src/core/assignments.ts)将执行报告和待人回答的问题分开。
- **现有实现**　[`attention-gate.ts`](../packages/runner/src/superagent/attention-gate.ts) 按任务归属投递，找不到归属的事件保留待核对。[`session-store.ts`](../packages/runner/src/superagent/session-store.ts) 分别记录界面投递和 Runner 处理状态。
- **验收**　A 派发后切到 B，A 的结果只推进 A 一次。用户插话优先，取消后迟到的完成事件不再唤醒任务。

## 3. Host 任务控制

- **借鉴恢复规则**　[OpenAI Symphony 规范](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md)（Apache-2.0）优先看 §7.4、§8.5、§14.3 和 §17，再对照[调度器实现](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L259)。每次派发前核对已认领、运行中和停滞的任务。其调度状态主要在内存中，Zimo 可继续用 SQLite 记录执行尝试和审批。
- **借鉴派发语义**　[Orca Orchestration](https://github.com/stablyai/orca/blob/bd660f6dbbea5496744eafdd467f0a9f5b83e60b/docs/site/content/docs/cli/orchestration.mdx#L12-L39)（MIT）将一次执行尝试与任务分开，并设置需要决策才能解除的阻塞。该文档仍标记实验性，依赖运行中的 Orca，旧的 `orchestration run` 和 `run-stop` 已无执行效果。现阶段保留 Zimo Host 作为唯一派发方。
- **恢复核查**　[`recovery.rs`](../packages/host-rust/src/recovery.rs) 按状态查询全部 UNKNOWN 执行、待审批与已批准未消费的方案、取消与阻塞任务。即使之后又创建了 500 多个任务，旧记录仍应出现在恢复报告里。核查只读，禁止盲目重派写入或消费审批。

## 4. Worker 执行

- **继续使用**　[ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk/blob/4a422ff6d0c37c32529f07176755c00d44fe23cc/src/examples/client.ts)（Apache-2.0）处理协议通信。[ACP Registry](https://github.com/agentclientprotocol/registry/blob/main/FORMAT.md)（Apache-2.0）可提供分发方式和平台清单，实际可用性仍由本机探测与握手确认。
- **对照实现**　[acpx 的会话管理](https://github.com/openclaw/acpx/blob/8abf89b66e757bc1f7a89cfbbaed7e31c57d0a1b/src/session/execution/session-management.ts)（MIT）区分本地记录、ACP 会话和 Agent 原生会话，并依据能力选择恢复或加载。Zimo 的 [`acp.rs`](../packages/host-rust/src/acp.rs) 已有相关逻辑，可直接对照失败分支，无需为每次调用多启动一层 CLI。
- **验收**　原会话失效时保留失败原因。仅在确认没有重复写入风险且授权有效时才重新派发。工作区或模型不兼容时不复用旧会话。

## 5. 记忆与上下文

- **借鉴检索方法**　[Lossless Claw](https://github.com/Martian-Engineering/lossless-claw/blob/c67cc08daf961535a9aa54d5bfa754377ac0e880/src/retrieval.ts#L119-L147)（MIT）允许沿摘要引用找回原文，[展开策略](https://github.com/Martian-Engineering/lossless-claw/blob/c67cc08daf961535a9aa54d5bfa754377ac0e880/src/expansion-policy.ts)约束检索深度和 Token 用量。它是 OpenClaw 插件，直接安装进 Zimo 的可行性未验证。
- **现有实现与建议**　沿用现有 SQLite、FTS5、[`memory.rs`](../packages/host-rust/src/memory.rs) 和 [`compaction.ts`](../packages/runner/src/superagent/compaction.ts)。优先给摘要保留关键决策对应的原文 ID 和适用范围，交接只带必要引用。先测简单引用能否解决遗漏，再决定是否需要多层摘要图。
- **验收**　多次压缩后能找回原始约束、审批版本和失败证据。使用相同任务比较找回率、实际输入 Token、延迟与成功率。

## 6. 产物管理

- **借鉴测试**　[Plannotator Artifact Server](https://github.com/plannotator/artifact-server/blob/d7ba3ba7d893c4067d03de07ab4c4ae218e0b2d6/tests/conformance/cmt-001-exact-version-thread.test.ts#L67)（Apache-2.0）验证发布新版或恢复旧版后，审查讨论依然指向原版本。可对照其 [SQLite 存储实现](https://github.com/plannotator/artifact-server/blob/d7ba3ba7d893c4067d03de07ab4c4ae218e0b2d6/src/storage/sqlite-artifact-repository.ts)。
- **现有实现**　[`acceptance.rs`](../packages/host-rust/src/acceptance.rs)（`complete_task`）核对产物所属 Run、任务和 SHA-256。方案文件必须匹配当前版本。Worker 产物按生产者追溯执行，拒绝与显式执行 ID 不符、方案过期、早于最近写入或未成功的执行。分批验收时重新检查已通过的引用，失效原因追加到历史记录。纯文字验收摘要仍依赖提交者判断。
- **验收**　v1 通过后发布 v2，v1 的审查意见仍能追溯，审批和测试结果不能自动算到 v2。产物丢失或内容改变时不能按通过处理。

## 7. 工作空间管理

- **直接调用**　[Git Worktree](https://github.com/git/git/blob/master/Documentation/git-worktree.adoc)（Git 主许可证 GPL-2.0，仅调用本机 CLI）负责目录和分支。通过 `git worktree list --porcelain -z` 读取机器可解析的清单。Zimo 只需管理任务归属、基线、写入权限和清理条件。
- **借鉴边界测试**　[Worktrunk](https://github.com/max-sixty/worktrunk/blob/06198af7c819421fd9321b4611b3b778c9674bb8/tests/integration_tests/remove.rs#L425)（Apache-2.0）有锁定目录等清理测试。[Windows 安装说明](https://github.com/max-sixty/worktrunk/blob/06198af7c819421fd9321b4611b3b778c9674bb8/README.md)提示 `wt` 可能指向 Windows Terminal，若选装应核对 `git-wt`。已有 Git 的环境无需额外安装 Worktrunk。
- **验收**　先排队处理冲突，确需同仓并行写时再分独立目录。清理只触及 Zimo 创建并记录的工作树，保留用户已有工作树、未提交修改及未跟踪文件。合并另行授权。

## 8. 配置与能力管理

- **模型分工**　参考 [pi-subagent](https://github.com/LukasParke/pi-subagent) 按任务配置模型与思考强度的方式，以及 [pi-subagents](https://github.com/emizuki/pi-subagents) 的逐次选择。Zimo 复用已有 Pi 和 Host，通过[模型路由](superagent-runner.md#model-routing)选择候选，在原有审批和工作区约束下执行。

- **沿用现有导入**　[CC Switch](https://github.com/farion1231/cc-switch/blob/1e523155c90254af5a221cfdfe56e29b015157d8/src-tauri/src/database/dao/mcp.rs)（MIT）提供按应用区分的 MCP 配置。保留 [`cc-switch-sync.ts`](../packages/runner/src/config/cc-switch-sync.ts) 的读取入口。
- **按需选择**　[Ruler](https://github.com/intellectronica/ruler/blob/1897a4c0081174e830f0a17d56ca6e1a2e8e3020/src/mcp/merge.ts#L46-L77)（MIT）适合研究规则分发、[目标能力表](https://github.com/intellectronica/ruler/blob/1897a4c0081174e830f0a17d56ca6e1a2e8e3020/src/mcp/capabilities.ts)和同名 MCP 配置合并。[Magpie Library](https://github.com/yetone/magpie/blob/d07587e31526cfec30935c466511cfa384b2463d/internal/cli/library_cli.go#L22-L48)（MIT）适合已经使用 Magpie 的环境，可按需调用指令、Skills、MCP 管理功能。
- **验收**　只向隔离目录生成目标 Worker 实际支持的配置，先检查差异。验证二次应用无额外改动、同名冲突可见、密钥不落入仓库、全局配置保持原状。AGY 与 Grok 的实际兼容性需分别实测。

## 9. 可观测性与评测

- **继续使用**　[vitest-evals](https://github.com/getsentry/vitest-evals/blob/005d164f7bf2b8e76abf664b9833580fad7de12f/packages/core/src/harness/transcript.ts)（Apache-2.0）保留工具调用和结果的对应关系。其 [Pi 适配器 0.19.0](https://github.com/getsentry/vitest-evals/blob/005d164f7bf2b8e76abf664b9833580fad7de12f/packages/harness-pi-ai/package.json#L37-L45)声明依赖 `@mariozechner/pi-*` 版本 `>=0.67 <1`，Zimo 使用 `@earendil-works/pi-*` 1.x，继续用已有 [`zimo-harness.ts`](../packages/evals/src/harness/zimo-harness.ts)。
- **借鉴独立验收**　[Harbor Reward Kit](https://github.com/harbor-framework/harbor/blob/main/skills/rewardkit/SKILL.md)（Apache-2.0）按验收标准拆分程序检查与模型评判。将可执行检查放在受控验证环节，Worker 的文字报告只作线索。沿用现有 Vitest 用例即可验证该设计。
- **借鉴字段**　[OpenTelemetry GenAI](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/invoke-agent.md)（Apache-2.0）提供调用时长、模型调用数、工具调用数等定义。规范标记为开发中，先做导出字段映射，保留现有 Trace ID 与本地报告。
- **验收**　固定初始仓库和任务，对照单 Agent、人工协调和 Zimo。优先看人工投入时间、催促次数及最终成功率，再看返工、耗时、Token 与费用。缺失数据记为未知，离线回放和真实交互分别报告。

## 建议的首轮验证顺序

| 场景 | 应观察到的结果 | 优先读的上游实现 |
|---|---|---|
| A 发起任务，切至 B，A 收到两次完成事件 | 只在 A 处理一次，B 没有审批或结果 | DSH Replies、Outbox，Pi Agent Loop |
| Worker 报成功，独立测试失败 | 维持待审状态，失败证据回到原任务，授权允许时才返工 | Harbor、Artifact Server |
| 返工中断，Host 重启，旧结果迟到 | 不重用旧授权，不重复写入，无法判定时明确阻塞 | Symphony、Orca、acpx |
| 任务完成后对照人工协调基线 | 可查每次人工介入、最终验收证据和实际成本 | vitest-evals、OpenTelemetry GenAI |

许可证依据调研时的 GitHub 元数据和仓库文件记录。选型建议基于源码阅读，尚未验证跨项目集成和性能。链接指向核对过的源码、测试或规范，其中部分固定到具体提交，跟随默认分支的链接会随上游更新。
