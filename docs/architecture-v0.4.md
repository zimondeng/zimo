# 个人多智能体协作系统：需求与架构 V0.4

> 日期：2026-12-24（北京时间）· 2026-12-27 同步 `v0.2.0` 状态  
> 状态：**已落地 Rust Host（`packages/host-rust`）+ TypeScript Pi Runner（`packages/runner`）双进程架构**。`v0.2.0` 已完全移除早期过渡期的 TS Host（`packages/host`）及 `ZIMO_RUST_HOST=ts` 回退开关；下文早期 P0 讨论与 V0.4 目标蓝图保留供追溯，现行细节见 [性能交接文档](./performance-handoff.md) 与 [Runner 架构](./superagent-runner.md)。  
> 定位：可复用、低消耗、个人电脑可快速部署的多智能体协作底座，而不是替代现有 Coding Agent 的新产品。

## 0. 第一阶段：最小 MVP（P0，2026-12-24 确认）

**先搭建主体，而不是一次性实现完整产品。** V0.3 是全局目标架构；V0.4 以本节为首要开发和验收范围。以下章节保留未来模块的完整设计，但不得将其视为第一阶段必须实现的功能。P0 验收后，允许利用 Task Runner 自身派发后续模块的开发任务，形成迭代闭环；不要让它未经人工验收就自行修改运行中的生产版本。

### 0.1 最小架构

```mermaid
flowchart TB
    U["用户 · 本地 CLI"] <-->|发需求 / 返回结果| R["Task Runner · TypeScript Pi Agent Core<br/>理解需求、选择 Worker、编排决策、汇总"]
    R <-->|JSON-RPC / stdio| H["Rust Host · 最小控制面<br/>任务派发、消息与状态、失败及取消"]
    H <-->|Orca CLI / 支持接口| O["Orca Orchestration"]
    O <-->|ACP / 各 Agent 原生适配| W["按需 Worker<br/>AGY · Codex · Claude Code · Grok Build"]
    H <--> D[("SQLite：Task / Execution / Session 引用")]
    H -.-> T["统一 Trace · runId / taskId / dispatchId"]
    R -.-> T
    W -.-> T
    T --> E["Evals · 组件级 + 端到端<br/>Rust 测试 + Vitest / vitest-evals"]
    E --> REP["评测报告 / 人工验收"]
    REP -.-> U
```

### 0.2 P0 交付模块

| 模块 | 必须做到什么 | 暂不需要 |
|---|---|---|
| Task Runner | 唯一对话入口，接受需求、根据角色/可用能力选 Worker，派发任务、汇总结果 | 不实现自己的 Coding Agent，不重写 Pi，不做复杂 UI |
| Rust Host | 通过结构化 IPC 提供最少工具，维护 taskId / runId / execution/dispatchId，处理提交、状态、结果、错误、超时/取消与基本重复派发保护 | 不做通用分布式调度器和完整业务治理平台 |
| Orca/ACP 接入 | 在本地真实启动、派发和接收 Agent 结果；验证四种目标 Agent 的适配路径（ACP 或 Orca 实际支持的原生机制） | 不为每种 CLI 重写一套 ACP Server，不实现远程节点 |
| 最小持久化 + Trace | SQLite 保存任务事实、执行尝试、原生 Session 引用；JSON/JSONL 记录统一事件 ID、状态、耗时、输入输出引用、可得 Token/成本 | 不实现完整 LLM Wiki/Artifact 服务、通用恢复框架；预留标识与接口 |
| 独立 Evals | 同一批核心测试组件级可复跑；真实端到端链路有可核查交付证据及报告；Vitest/evals 侧和 Rust 侧按职责分别测试 | 不建设完整 Evaluation Center UI、实时监控/指标仓库或自动 RSI |

最小 Host 工具：`dispatch_task`、`query_task`、`message_worker`（验证平台支持后）、`cancel_task`、`read_result`。请求使用确定性 schema，仅被授权的工作目录和已配置 Worker；不能通过 Runner 进行无约束的 shell 或全局设置修改。原生 Session 恢复不支持则标明，P0 仅记录原生 ID 和失败后的安全核对，不声称跨 Agent 恢复上下文。

### 0.3 最小用例

1. 运行本地 Host 和 Runner，检测 Orca 与用户已安装 Agent 是否可用；未配置/未登录的 Agent 明确显示，不自动替用户登录或修改原配置。
2. 用户发一个小型开发需求（例如隔离测试仓库中增加一个功能和测试），Runner 选择 AGY 设计，向 Codex 派发批准后的方案；不要求所有任务都双 Agent。
3. 真实 Orca Worker 在明确授权的测试目录内执行；回传任务 ID、状态、输出引用、测试结果/变更证据。Runner 汇总并向用户回复，无需手动复制方案或结果，无额外平台。
4. 同时验证 Claude Code、Grok Build 可分别独立接受有界任务并回传结果。四种 Agent 的通信和启动路径以当前 Orca 和实际运行验证为准。
5. 以同一个 runId 汇总全链路 Trace，生成本次运行的评测结果，并能通过独立测试命令复跑核心评测。如果某类 Agent 不提供 Token 用量，写 null/unknown 和原因，绝不编造。

### 0.4 Evals 验收

| 层级 | P0 用例 | 通过标准 |
|---|---|---|
| Runner 路由 | 方案/实现/研究三类任务；不可用 Worker | 选择符合角色与能力的可用 Worker；不可用时清楚反馈或允许备选，不无谓启动全部 Worker |
| Host 与 Orca 适配 | 正常派发、进度、结果、取消/超时、失败、重复事件 | 状态与真实执行一致；一个请求不重复派发；未确认状态不被当成成功 |
| 交接与 Trace | AGY 方案交给 Codex、执行结果交回 Runner | 必要目标/约束及方案版本一致；runId/taskId/dispatchId 可串联；缺失用量明确 |
| 端到端离线 | 固定测试仓库和模拟 Worker 结果，使用相同数据集重复执行 | 路由、任务状态、输出及断言可复现；生成报告；硬规则优先 |
| 端到端真实 | 真实 AGY → Codex 完成一个有界开发任务，独立核验测试和实际文件/变更；再验证 Claude Code / Grok 各一次 | 可核查交付物，测试通过或诚实报告未完成；区分真实与模拟；生成评测报告 |
| 效率 | 记录实际执行与评测各自的请求次数、耗时及可取 Token | 可比较且标明数据来源/覆盖率；不以少耗 Token 代替任务质量 |

Vitest + vitest-evals 用于 TypeScript Runner 与跨层离线/端到端 harness；Rust 用自身测试框架覆盖 Host 状态机、进程和接口。只要最小链路和测试确实通过即可进入第二阶段，不要求先建设完整评测平台。若某个 Agent 的当前接口不支持所需 ACP 能力，使用 Orca 公布的兼容接口并明确记录；缺乏实际执行证据不宣称接入成功。

### 0.5 P0 明确排除项与后置顺序

- 完整 LLM Wiki、持久化 Artifact Registry、复杂 Worktree Manager：后置；P0 保留基本文件引用、授权测试目录，不额外实现一套复杂的知识库。
- Skills/MCP/插件统一分发（Magpie）、动态角色 Profile 与 Token 优化实验：后置；P0 复用本机已有已授权工具配置，不改账户或全局设置。
- 手机机器人 Channel Gateway、QQ/Telegram/钉钉：已确认目标需求，但后置；P0 使用本地 CLI。
- 双机 Tailscale、K8s、Agent Substrate、OS 强沙箱/RAM 快照、全量统一可观测平台、自动 RSI：均后置。
- **先可执行，再可扩展。** P0 验收后，优先让 Runner 在独立开发分支中派发 Wiki、Worktree、Profile、移动接入等新增模块；保留人审批和离线回归门禁。目标版本需要重新启动/发布时由用户确认，不改运行中的主控进程。

## 1. 背景与目标

用户当前开发流程通常是：与本地 Antigravity CLI（AGY）讨论方案，人工把确认后的方案转交 Codex，人工将开发结果传回 AGY 复核；Grok Build 擅长辅助搜集信息，Claude Code 偶尔用于开发与审查。存在以下痛点：

| 编号 | 痛点 | 要达成的效果 |
|---|---|---|
| P1 | 不同 Agent 之间手动搬运需求、方案和反馈 | 由统一 Runner 自动派发、交接、汇总，不再手工复制 |
| P2 | 各 Agent 独立 Session，记忆和任务状态容易错乱 | 任务事实集中管理，共享必要上下文，保留原始证据 |
| P3 | 临时插入新需求时，同目录编辑造成冲突和发布风险 | 任务级 Git Worktree 隔离，独立分支与人工合并门禁 |
| P4 | 各 Agent 的 AGENTS.md、Skills、MCP、插件、模型配置分散 | 统一配置来源、版本与目标分发；复用成熟工具 |
| P5 | 不知道多 Agent 是否比现有工作方式更好、更省 Token | 统一 Trace 和独立 Evals，比较质量、时延、成本、返工与人工操作 |
| P6 | 希望其他用户也能快速在个人电脑搭建 | 检测本地已有 Agent，按需启用；可复现安装、检查和启动 |
| P7 | 离开电脑时也要能够下发需求、查询进度、审批与获取结果 | 手机通过 QQ、Telegram、钉钉等渠道访问同一个 Runner，避免每个平台形成新的主脑和任务状态 |

产品原则：**一个对话入口、多种可替换 Worker、共享任务事实而不共享完整聊天、原始证据可追溯、按需获取上下文、任务与计算资源解耦。**

## 2. 完整目标架构的版本范围与决策

### 2.1 已确认

- 当前先在一台电脑上跑通；用户只与 Pi Runner 对话。从移动端（QQ 机器人、Telegram 机器人、钉钉机器人等）和本地入口访问同一个 Host、Runner 和任务系统，不增加多个主脑。
- 主脑采用 **TypeScript Pi Agent Core**；常驻执行宿主采用 **Rust Host**，以 JSON-RPC/stdio 解耦。
- Runner 负责需求理解、任务拆解、Worker 选择、编排决策、进度协调、结果汇总；不亲自编写业务代码。
- 复用 Orca（Stably AI）Orchestration 管理实际任务派发和 Worker 生命周期；通信优先使用 Orca 已有 ACP 或原生适配能力。
- 四种目标 Worker：AGY（方案规划）、Codex（主要开发）、Claude Code（补充开发/审查）、Grok Build（信息搜集）；按任务选择，并非每个任务都调用四个。
- 任务工作目录使用 Git Worktree 隔离。最终方案确认、合并/发布由用户授权。
- 状态采用 SQLite；共享工作记忆采用 LLM Wiki 三层结构：Summary / Evidence / Raw。保留文件在本地，使用 Artifact Manager 传递版本化文件引用并按需读取。
- 指令、Skills、MCP、插件、模型参数采用统一配置来源；Rust Host 按任务生成 Profile，复用现成分发工具。
- 从第一天定义 Trace 与离线 Evals，评测报告用于人工优化，不自动修改系统或发布。

### 2.2 推荐选型（需验证后冻结）

| 模块 | 优先方案 | 范围及边界 |
|---|---|---|
| 用户入口 | 最小 CLI/TUI + 插拔式 Channel Gateway | 通过本地或手机机器人访问同一 Runner；不先做大型 Web 管理平台 |
| 移动渠道 | Telegram Bot API long polling（建议首个） / 钉钉 Stream SDK / QQ 官方机器人 SDK | 优先复用官方 SDK；单独适配器进程可选；各平台帐号、网络、消息限制需验证。P0 验收后先验证至少一个平台，再扩展其余，不将三端接入都做成启动必需条件 |
| 常驻 Host | Rust（异步运行时建议 Tokio） | 确定性控制面、状态、事件、资源、权限 |
| 主脑 | TypeScript Pi Agent Core / Node.js 子进程 | 模型、工具与决策；不移植整套 Coding Agent |
| 编排执行 | stablyai/orca | 复用 Run/Task/Dispatch、Worker 启停、回传。核实各 Worker 的实际可用接入形态，不能假定全部经 ACP |
| 配置分发 | **yetone/magpie** 优先验证 Library CLI | 管理指令、Skills、MCP、插件；不强制接管模型调用或订阅账户 |
| 配置备选 | x0c/agentsync 或 amtiYo/agents | 仅在 Magpie 不满足兼容、体积、隔离需求时替换；避免多个工具写同一配置 |
| 账户与供应商 | 用户原生 Agent 登录；CC Switch 可选 | 不让 Runner 自行切换/导出账户或凭证；不要求统一网关 |
| 持久化 | SQLite + 本地文件 + Git Worktree | 自有任务元数据；不直接写 Orca 内部数据库；简单检索优先 SQLite FTS5 |
| Evals | Vitest + vitest-evals（先验证自定义 harness）；已有 AI Evaluation Center 设计可复用 | Host 侧离线回归、组件和端到端；评测与真实执行独立 |
| 多机延伸 | Tailscale + Remote Orca（后续） | 任务标识与文件引用保持稳定；增加节点注册、远程读取及失联恢复 |

选型凭据：官方文档表明 Orca 有受监督 Worker 编排；Magpie 有 Library CLI 和项目级分发。本文是设计，不代表已在本机完成安装、四种 Worker 集成或基准测试。

### 2.3 完整单机目标版非目标

Kubernetes、Agent Substrate 正式部署、gVisor/microVM 或 RAM 级快照、分布式调度、多租户、全量 RAG 向量库、自动 RSI、自动向主分支合并、自动生产发布、默认接管所有模型请求与账户。不要求四种 Worker 同时驻留；任何不可用 Agent 都应能被禁用而不影响其他可用 Worker。

## 3. 完整目标系统架构（P1/P2 蓝图）

```mermaid
flowchart TB
    U["用户"] <--> L["本地 CLI / 手机：QQ / Telegram / 钉钉 Bot"]
    L <--> CG["Channel Gateway：身份绑定 / 入站去重 / 会话映射 / 出站通知"]
    CG <--> R["Pi Runner｜TypeScript Pi Agent Core<br/>理解、拆解、路由、编排、汇总"]
    R <-->|JSON-RPC/stdio：工具请求与异步事件| H
    subgraph H["Rust Host · 确定性控制面"]
      T["Task / Session / Execution Manager<br/>事件队列、并发、超时、取消、恢复、审批"]
      HO["Handoff / Context Manager<br/>增量交接、上下文预算、证据检索"]
      AR["Artifact Manager<br/>文件注册、版本、哈希、权限、按需读取"]
      CO["Capability / Profile Manager<br/>配置快照、角色、Skills、MCP、插件"]
      WT["Worktree Manager<br/>独立分支、目录准备、合并门禁"]
      T <--> HO
      HO <--> AR
      T --> CO
      T --> WT
    end
    T <-->|Orca CLI / 受支持接口| O["Orca Orchestration<br/>Run / Task / Dispatch"]
    O <--> A["Orca Agent Adapters<br/>ACP / 原生接口"]
    subgraph W["按需 Worker · 单机"]
      AGY["AGY：方案"]
      COD["Codex：实现"]
      CLA["Claude Code：实现 / 审查"]
      GROK["Grok Build：研究"]
    end
    A <--> AGY
    A <--> COD
    A <--> CLA
    A <--> GROK
    WT --> WORK["独立 Git Worktree / 任务产物目录"]
    WORK <--> W
    CO <-->|同步、校验、配置投影| M["Magpie Library CLI<br/>备选：AgentSync / agents"]
    M -.-> W
    T <--> DB[("SQLite：任务事实 / 版本 / 事件")]
    HO <--> WI["LLM Wiki<br/>Summary / Evidence / Raw"]
    AR <--> FS["本地文件与产物<br/>artifactId / hash / version"]
    R -.-> TR["Trace Collector<br/>统一运行 ID、事件、消耗"]
    H -.-> TR
    O -.-> TR
    W -.-> TR
    TR --> EV["独立 Evaluation Center<br/>组件级 / 端到端 / 成本 / 回归"]
    EV --> REP["报告、失败归因、优化建议"]
    REP -.->|用户采纳| U
    T -.-> NEXT["后续：nodeId / Tailscale / Remote Orca"]
    classDef core fill:#E6EFFD,stroke:#4167A1,color:#142C4A;
    classDef storage fill:#FFF4DF,stroke:#BD9249,color:#563B13;
    classDef work fill:#E8F7EC,stroke:#57A483,color:#204735;
    class R,T,HO,AR,CO,WT,O,A core;
    class DB,WI,FS,TR,EV,REP storage;
    class AGY,COD,CLA,GROK,WORK work;
```

### 3.1 职责边界

- Channel Gateway 是**交互适配层**，负责身份验证、会话映射、消息规范化、去重、投递和回复；不执行任务、不提供独立模型，不直接接触 Worker 的凭证。
- Runner 是**决策者**，只能使用 Host 注册的结构化工具；不拥有任意 shell、全局配置改写或生产发布权。
- Rust Host 是**事实的唯一写入者及执行门禁**，验证参数、状态、权限与计划版本，使用持久队列记录等待和交接。避免 Runner 在模型调用中一直等待 Worker。
- Orca 负责**实际执行与 Worker 生命周期**；Orca 的 Run/Task/Dispatch 和 Host 内部业务任务保持映射并核对，不创建两份互相竞争的生命周期真相。
- Worker 专注执行被委派的任务，拥有独立原生 Session、工作目录、角色配置与最小必要能力。用户审批和需要跨任务的决策交回 Runner。
- Evaluation Center 消费独立的记录和验收证据，区分真实运行与离线测试，不由 Worker 自评分决定任务成功。

### 3.2 移动端多渠道接入（V0.3 新增）

目标：在电脑外通过手机与同一个 Pi Runner 对话，提交需求、确认方案、继续既有 Task、查看状态、接收重要通知与交付摘要。QQ、Telegram、钉钉是可插拔 Channel Adapter，不是三个独立 Agent。未来新增飞书、Slack、Web 等渠道时，不重写核心任务系统。

```mermaid
flowchart LR
    P["手机"] --> Q["QQ Bot"]
    P --> TG["Telegram Bot"]
    P --> DD["钉钉 Bot"]
    L["本地 CLI"] --> C
    Q <--> C["Channel Gateway"]
    TG <--> C
    DD <--> C
    C <-->|规范化消息 / 异步反馈| R["Pi Runner"]
    R <--> H["Rust Host"]
    H <--> S[("SQLite：身份绑定 / 会话 / Task / 收发记录")]
    H --> O["Orca Workers"]
    H --> C
```

**接入方式：**

- Telegram：优先官方 Bot API long polling（getUpdates），不要求在本机开公网入口；Webhook 可选且需独立安全配置。消息接收存在时限，Host 离线不能保证长期不丢消息。若网络不可达，用户自行提供合规的可用网络环境，不承诺可用。
- 钉钉：优先官方 Stream Mode；可复用官方 Node.js SDK（本系统已有 Node 运行时）或其他受支持 SDK，使用出站连接接收事件和交互回调。应用注册、组织权限、发布与可见范围由用户配置。
- QQ：采用腾讯 QQ 机器人开放平台与官方 SDK，依据账号当前获准的 WebSocket/Webhook、会话范围、频控、被动/主动消息和媒体能力确定。不可用时明确告知，**不使用逆向个人 QQ 协议或绕过平台授权**；若必须公网回调，仅由独立受控网关接入，不直接暴露 Rust Host 或 Worker。
- 本地 UI/CLI 保留，未来可选通过 Tailscale 访问鉴权 Web UI。机器人接入并不等同于多机调度；仍在单台电脑执行。电脑必须保持开机、Host 与适配器运行、网络可达；休眠/关机时不能承诺即时执行。
- 优先复用官方 SDK，例如一个轻量适配器 sidecar 通过受限的本机 IPC 或仅 loopback 的鉴权 API 调用 Gateway，协议仅传标准消息。不强制所有渠道 SDK 安装到 Host，按用户选装。

**统一消息接口与可靠投递：**

- 入站字段：schemaVersion, channel, botInstanceId, externalEventId, externalUserId, externalChatId, replyToId, text, attachmentRefs, receivedAt, conversationId（授权映射后）。不能信任昵称或手机聊天中的“我是管理员”等文字。
- 用户第一次绑定通过本地受保护流程确认真实平台 ID，默认只允许本机拥有者的已绑定私聊；群聊和跨用户管理不在 MVP。多个渠道可经显式绑定使用同一逻辑会话/项目；各渠道的聊天 ID 不是会话 ID，不能自动合并不同账号。
- 入站去重键为 channel + botInstanceId + externalEventId；先持久化再确认收到，重复事件不重复启动任务。出站使用持久化 outbox、平台消息 ID 和送达状态，区分可靠发送与结果未知，避免重复推送。平台速率限制、字符长度、附件大小与回调有效期按实际适配处理。
- 用户通过“提交需求、进度、继续、取消、确认方案”控制任务；长任务先回复已受理/任务 ID，后续由事件触发状态通知。只在重要节点（需要审批、阻塞、执行结束、交付就绪）通知，避免每条 Trace 刷屏。
- 手机端默认只分享经过脱敏的摘要。原始代码、日志、附件留在本机，确实需要发送时按项目权限、收件人范围和平台能力确认；大文件可通过未来本人已授权的内网 Web 读取，不能直接发送本机路径或凭证。
- 审批必须绑定 ownerId、taskId、approvalId、action、具体产物/版本或影响范围与有效期，收到有效且未消费的确认后 Host 原子执行；不接受群聊旁人、Worker 或外部内容代替批准。重要操作可要求本地二次确认。不要自动开放公网管理员 API。
- 机器人密钥由用户本地配置，存入本机安全存储或受限环境变量；禁止进入模型上下文、Trace、Wiki、共享文件和 Git。按渠道隔离与吊销授权。移动端入口不能扩大原有 Worker 权限。

**实现分期：** 最小 P0 不做移动端；P1 先跑通一条官方渠道（建议 Telegram，若本人使用/网络条件不满足则钉钉），实现消息→Runner→任务→结果与审批，随后逐个接入其他渠道并验证各自账号及平台限制。不能因未配置某个平台而阻止本地模式启动。

## 4. 核心用户流程

### 4.1 需求 → 方案 → 执行 → 审查

1. 用户通过 Runner 输入需求；创建项目、Run 和业务 Task（含目标、约束、验收标准、优先级）。
2. Runner 为需要设计的任务调用 AGY；AGY 返回方案草案与证据引用，由 Runner 与用户讨论。
3. 用户确认最终方案后，将批准版本作为不可变 Artifact 保存。Host 保存 planVersion 和批准记录。
4. Runner 派发 Codex：Host 准备独立 Worktree、解析 Profile、创建 Orca Dispatch，给 Worker 最小交接包。
5. 模型当前轮结束；Host 持久化运行状态。Worker 状态、问题、结束事件异步唤醒 Runner。
6. Worker 返回变更摘要、Commit/diff 引用、测试结果和未完成项；Host 验证实际产物，而非相信一句“完成”。
7. 需要时派 AGY 或 Claude Code 独立审查；不通过时生成有限次数的修正任务，保留评测和方案版本。
8. 通过验收后 Runner 向用户交付结果。只有用户授权且合并前检查通过，才能执行后续合并/发布；否则保留独立分支供审阅。

简单任务可以跳过规划或双重审查；复杂任务才使用多步编排。目标是减少不必要模型调用。

### 4.2 临时插入新任务

A 正在开发时，用户提出 B；Runner 新建 B，不把 B 的背景注入 A。Worktree Manager 依据明确基线为 B 创建新的分支和目录；若 B 依赖 A，显式记录依赖并选择已提交版本，不能隐式使用 A 的未提交内容。A 和 B 独立推进，完成后分别验证合并风险。Win/macOS/Linux 路径及文件锁差异要兼容。

### 4.3 失败、等待及恢复

当 Worker 等审批、工具失败或模型限额时记录状态，不反复轮询模型。状态事件到来再唤醒 Runner。程序重启后必须先核对 Orca 当前 Dispatch、进程和产物，不能盲目重派；若无法判断外部执行是否已发生，标为 UNKNOWN，等待核查。可支持人工取消或在无副作用且明确失败后重试。

## 5. 状态模型与会话解耦

### 5.1 核心实体（逻辑数据模型，非最终 DDL）

| 实体 | 关键字段 | 职责 |
|---|---|---|
| Project | projectId, repoRoot, defaultBranch, rulesRef | 项目根和默认规则 |
| Conversation | conversationId, projectId, ownerProfile | 用户与 Runner 的逻辑会话，可经本人绑定从不同渠道访问 |
| ChannelBinding / Message | ownerId, channel, botInstanceId, externalUserId/chatId, conversationId; eventId, messageId, direction, status, payloadRef | 真实身份绑定、会话映射、入站去重与出站送达状态 |
| Run | runId, conversationId, goal, createdAt | 一次需求/运行追踪的根 |
| Task | taskId, runId, parentTaskId, deps, goal, planVersion, status, priority, version | 逻辑任务事实 |
| Session | sessionId, taskId, agentType, nativeSessionId, summaryRef, checkpointRef, status | 逻辑 Worker 会话，保存可恢复标识 |
| Dispatch / Execution | dispatchId, taskId, sessionId, attempt, orcaRunId, orcaTaskId, orcaDispatchId, nodeId, workspaceId, profileVersion, status, startedAt/endedAt | 实际一次执行尝试与 Orca 映射；本期 nodeId=local；重试新建 attempt |
| Worktree | workspaceId, projectId, taskId, path, branch, baseCommit, headCommit, status | 任务隔离与版本证据 |
| Artifact | artifactId, taskId, kind, version, locator, sha256, producer, accessScope, createdAt | 可读取的版本化产物引用 |
| Handoff | handoffId, fromTask/Session, toTask, planVersion, artifactRefs, status, idempotencyKey | 交接与回传证据 |
| Profile | profileId, version, role, instructionRefs, enabledSkills/MCP/plugins, modelRef, permissions | 配置快照与能力选择 |
| Event / EvalRun | eventId, traceIds, type, timestamp, payloadRef; evalId, datasetVersion, scorerVersion, candidateVersion, resultRef | 有序可追踪事件、评测运行 |

用户 Conversation 与 Worker Session 分离，Task 与 Execution 分离。每个 Task 可多次执行，每次执行可沿用支持恢复的原 Session，或从检查点/交接包重建新 Session。**不承诺跨 Agent 原生会话互相恢复，不把会话记录等同于进程/RAM 快照。**

### 5.2 建议状态机

- Task：PENDING → READY → RUNNING → REVIEW → DONE；按情况进入 WAITING_USER / BLOCKED / FAILED / CANCELLED，或 REVIEW 提出新的修正任务。
- Execution：QUEUED → STARTING → RUNNING → SUCCEEDED / FAILED / CANCELLED；失联或结果不明进入 UNKNOWN，确认后才能收敛。
- 申请审批独立记录；任务完成与进程释放独立记录。即使模型回传完成，若进程尚未退出或产物尚未验证，分别标明。
- Host 使用事务、乐观版本或单写队列，防止同一任务重复派发。每次派发和交接使用幂等键；对未确认的外部副作用先对账，不做无条件重试。

## 6. Handoff、共享工作记忆与 Token

### 6.1 分层 LLM Wiki

| 层 | 存储内容 | 使用方式 |
|---|---|---|
| Summary | 项目目标、架构、重要决策、当前任务摘要 | 默认注入少量相关摘要；标版本和证据 |
| Evidence | 原始出处、文件/行范围、Commit、方案/测试版本、变更说明 | 先检索索引，按需展开具体证据 |
| Raw | 完整会话、原始 Markdown、代码、日志、测试报告 | 保留供追溯；不默认加入上下文 |

状态库保存可确定的实时事实（谁在执行、任务状态、方案版本），Wiki 保存知识和证据。摘要不能覆盖/伪造原始事实，过期版本必须标注。建议全局指令与项目 Wiki 分开；任务内对话不写入全局记忆。写入 Summary 在方案确认、阶段完成、重大变更等事件发生时执行，不每轮自动总结。优先从结构化回传生成客观增量；仅语义压缩需要模型。

### 6.2 交接包（示意 JSON）

```json
{
  "schemaVersion": 1,
  "runId": "R001",
  "taskId": "T001",
  "handoffId": "H001",
  "planVersion": 3,
  "goal": "实现已批准的功能",
  "constraints": ["不修改无关模块", "不向主分支推送"],
  "acceptance": ["指定测试通过", "输出简明变更摘要"],
  "projectSummaryRef": "artifact:project-summary:v2",
  "planRef": "artifact:T001:plan:v3",
  "workspaceId": "W001",
  "evidenceRefs": ["artifact:T001:requirements:v1"],
  "profileVersion": "developer@3",
  "idempotencyKey": "R001/T001/H001"
}
```

回传至少包含 taskId、dispatchId、outcome、changedFiles/diffRef、headCommit、testResultRef、未完成项、阻塞与建议、需要审批的问题。若消费方需要细节，应主动读取引用，而不是让发送方复制整段历史。

### 6.3 节省 Token 的策略

- 先规则后模型：固定路由和可确定状态交给 Rust，不为每次状态查询单独请求 LLM。
- 任务级上下文：起始项目摘要约 500–1000 Token、交接包约 500–2000 Token（试验预算、不是强制截断），全部规则和源文件按需展开。
- 优先继续同一 Agent 原生 Session，传追加变化；新 Agent 使用显式交接包。原 Session 可能仍包含长上下文，缓存命中、压缩能力及实际计费须实测。
- 索引先 SQLite FTS5 + taskId/path/tag/版本过滤；尚不引入独立向量数据库。默认不传模型思考全文。
- 不为所有任务启动全部 Worker；仅高风险或明确需要时交叉审查。限制最大并发、最长运行时间、重试次数和可获得的成本预算。
- 记录实际输入、输出、缓存 Token（可取得时）、额外摘要/裁判开销。缺失值为 unknown/null，不填 0，也不把订阅额度直接换算成美元成本。

## 7. Artifact Manager 与 Worktree

原始文件保存在用户电脑，通过 artifactId + version + sha256 定位；不靠硬编码绝对路径进行跨 Agent 交接。Host 提供 list/search/read/register；读支持摘要、章节、行范围。记录生成者、任务、版本、引用、文件定位和访问范围。已确认方案冻结，变更生成新版本，不在原版本上静默覆盖。

建议目录布局（根目录由用户指定；不自动迁改已有目录）：

```text
agent-team/
  config/                 # 版本化配置模板与 Profile
  data/
    state.sqlite          # 任务事实、事件索引、配置版本
    wiki/<projectId>/     # summary / evidence / raw 索引
    artifacts/<projectId>/<taskId>/   # 方案、报告、交接等
    logs/<runId>/         # 脱敏 Trace
  workspaces/<projectId>/<taskId>/   # 独立 Git Worktree
  evals/                 # 黄金任务、规则、报告与测试
```

- 源仓库和 Worktree 保留在本机，任务独立分支，记录 baseCommit/headCommit；仅允许在授权目录访问；读取路径应规范化，拒绝越界与软链接逃逸。
- Worktree 隔离 Git 修改而非 OS 安全沙箱，不能阻止权限过大的 CLI 访问宿主。第一版对自有本机可信项目使用最小权限与可核实原生权限功能；不将其宣传为强安全隔离，不运行不受信来源的任意代码。
- 归档 Worktree 前确认没有未提交改动或未保存产物，未经授权不删除未完成工作；任务完成不等于自动合并。
- 下一步多机时 Artifact locator 支持节点及内容地址；用受授权远程读取或明确同步，保证版本哈希可核对，而非直接远程使用本机绝对路径。

## 8. 指令与能力管理（Capability / Profile Manager）

目标：共享一个可版本化的配置来源，低频分发全局设置，高频派发任务时选择最小必要 Profile，不破坏并行 Worker 或用户已有配置。

配置内容：全局团队规范、角色提示词、仓库 AGENTS.md、已批准 Skills、MCP、插件与模型/思考级别引用、运行参数、预算和工具权限。账户/凭证独立保存在用户原生安全配置或指定管理器；禁止写入共享 Wiki、日志及 Git。

```text
config/
  AGENTS.md                # 团队共同规范
  roles/planner.md
  roles/developer.md
  roles/researcher.md
  roles/reviewer.md
  skills/                  # 已审核 Skills 固定版本
  capabilities.yaml       # 能力定义和允许名单（引用）
  profiles/*.yaml           # 角色、Agent、最小能力、预算
```

- 指令组合：团队通用规范 + 角色规则 + 项目规则 + 当次任务；冲突由 Host 解析并记录，不允许任务文本越过高优先级硬权限。
- 统一来源映射到各 Agent 原生文件/参数：AGENTS.md、CLAUDE.md、GEMINI.md、JSON/TOML、插件安装格式等。不假定每种 Agent 对每类能力完全互通。
- Skills 在格式、访问策略允许时使用只读链接；AGY 等有特殊路径/链接限制时采用复制并记录版本。禁止把所有全局目录无差别软链接。MCP 采用格式转换、环境变量引用、逐目标白名单，不携带明文密钥。
- **Magpie Library CLI 优先做分发原型**，利用其同步、目标选择、项目配置、备份机制。CC Switch 可用于账户/供应商，但与 Magpie 分配明确所有权，禁止竞争地改写同一受管配置。必要时换 AgentSync/amtiYo/agents；Host 持有抽象配置接口。
- 任务级 Profile 只在隔离项目/工作目录或每 Agent 原生支持的配置隔离机制中生效；如果 Agent 仅有全局配置且不能隔离，不允许并行任务相互覆盖；保留固定安全配置或串行、经确认后变更。同步工具不能自动实现安全隔离。
- 全局配置更新仅在显式批准时执行；发版前进行 dry-run/差异检查、备份、校验、回滚；新任务采用新版本，运行任务保持原有效配置（若原生热加载不能保证，记录实际版本并暂停冲突变更）。
- 运行时记录 profileVersion、policyVersion、skill/plugin 版本、Agent CLI 版本、实际能力列表。Runtime 工具只接收已批准 Profile ID，而不是任意 shell 命令、任意安装 URL 或全局写权限。

## 9. Host 与 Runner 接口及安全边界

JSON-RPC/stdio 是自有进程间接口，并非 Pi 自动提供整个 Host 管理协议。使用 schemaVersion、requestId、请求/响应/通知；Host 持久化异步任务和事件，在 Runner 无运行轮次时等待必要事件。协议示意：

| 工具 | 职责 |
|---|---|
| create_task / dispatch_task | 提议并验证任务、选择 Worker、启动受监督 Dispatch |
| query_task / list_workers | 读取任务状态和实际节点/Agent 能力 |
| message_worker / cancel_task | 跟进、追加指令或请求取消；保留原生结果 |
| resolve_profile / prepare_worker | 选择已批准能力、准备 Worktree 与配置 |
| read_artifact / search_artifacts | 按访问范围获取证据 |
| request_approval | 向用户提出明确的方案、敏感操作或合并请求 |
| submit_result / evaluate_run | 保存结构化交付并触发离线评测或报告 |

仅 Host 能发起经验证的状态改变，Runner 工具输入结构化且受权限限制；拒绝访问未授权目录、暴露密钥、未经批准安装插件、提交/合并/发布；关键事件带审批 ID。Orca、各 Agent 原生工具和命令可能直接运行，实际权限需单独验证；Host 的逻辑门禁不能替代 OS 隔离。外部内容与 Worker 回传都作为数据而不是高优先级指令，禁止外部文档改变授权或安装软件。

## 10. Trace 与 Evals

### 10.1 Trace 事件模型

统一 schemaVersion、runId、taskId、dispatchId、sessionId、eventId、eventType、source、timestamp、status、durationMs、artifactRef、profileVersion、model/agentVersion；使用明确的 usage 对象保存 input/output/cacheTokens、costUsd 与来源（不足则 null）；保留敏感数据脱敏和权限边界。

关键事件（建议最小集合）：channel.message.received/channel.message.sent、channel.delivery.unknown、run.created、task.created、plan.versioned、approval.decided、worker.started、handoff.sent/received、worker.progress、worker.finished、artifact.registered、eval.completed、worker.released、error/unknown。按实际 Orca/Agent 可获得事件记录，未支持的指标标注覆盖不足；不在线抓取完整用户凭证。记录任务等待时间、活动时间、模型请求次数，避免把整个等待时间误当推理延迟。

### 10.2 评测维度

| 层级 | 测什么 | 检查方式 |
|---|---|---|
| Runner | 需求理解、任务拆分与路由、是否无故委派 | 黄金任务、规则断言、人工或 Judge 校准 |
| Handoff/Context | 方案版本正确、必要约束与证据完整、是否重复转发 | 结构化断言、引用可访问且哈希一致、漏项测试 |
| Host/Orca | 幂等派发、正确归属、失败恢复、取消、超时、资源回收 | 组件测试、模拟事件、重启/失败案例 |
| Worker | 代码或研究交付质量、测试、无越权修改 | 实际测试/构建、diff、可验证证据；非代码任务用独立 rubric |
| 端到端 | 用户需求到可交付产物及复核的完整链路 | 固定任务、真实执行与离线回放、门禁与错误定位 |
| 资源效率 | 总 Token、实际费用（如可验证）、模型请求数、延迟、Worker 启动率、人工操作与返工率 | Trace 聚合、对比基线，分开记录不可获取字段 |

Vitest/vitest-evals 作为 TypeScript 侧的离线测试执行入口，Rust Host 需有自己的单元、集成与状态机测试；跨语言通过公开接口和 Trace/JSON 评测结果接入。第一版 Host 侧跑固定样例与模拟 Worker 测试，真实 Agent 端到端用无敏感数据的测试仓库；不用生产账户做未经批准的高风险操作。确定性规则优先，LLM Judge 只补语义评价；Judge 不能单独放行权限和发布门禁。

### 10.3 低消耗对照实验

建立 10 个固定代表性开发任务（方案确认、实现、审查、临时插入、失败重试），记录基线：用户原来手动复制方案与结果。同任务对照新方案（结构化交接 + Wiki + 选择性派发），保持任务输入、版本、可比较模型设置不变；测量总输入/output/cache Token、请求次数、运行时长、人工操作次数、重试/返工率、验收通过率。不得只报告 Runner 的用量而忽略 Worker、摘要及裁判消耗。订阅不可获得成本应标缺失，数据覆盖率单独报告。目标：降低重复上下文与人工交接，同时不降低可验证任务质量；绝不承诺未实测的具体节省比例。

## 11. 完整目标功能需求与实施顺序（以第 0 节为 P0 权威范围）

| ID | 优先级 | 需求 | 验收方式 |
|---|---|---|---|
| FR-01 | P0 | 唯一 Runner 入口，完成需求/结果转述 | 用户无需打开 Worker 聊天或手动复制方案 |
| FR-02 | P0 | 本地 Agent 探测与适配，按需启动 | AGY→Codex 最小链路跑通；随后 Claude Code/Grok Build 均有可测试适配与示例，缺少 Agent 显示不可用 |
| FR-03 | P0 | 最小方案/结果交接 | 已确认方案及引用被正确派发；执行结果自动回传；完整 Handoff Manager 版本管理在 P1 |
| FR-04 | P0 | 最小 Task/Execution 持久化及 Session 引用 | Host 重启后读取待处理记录、核对已知 Dispatch；不重复启动；完整 Session 恢复在 P1 |
| FR-05 | P1 | 本地 Artifact + Wiki 索引 | 通过引用读取正确版本、哈希一致；仅相关内容进入上下文；拒绝目录越界 |
| FR-06 | P1 | Worktree 隔离 | 同一仓库 A/B 并行任务独立分支，主工作区无意外改动；合并前检查，人工批准 |
| FR-07 | P1 | 统一配置与任务 Profile | 四种 Agent 能力清单可检测；至少 AGY、Codex 验证有效指令/Skills，不覆盖正在运行的配置；其他能力逐项验证 |
| FR-08 | P0 | Trace / Evals | 统一 ID 可追踪一个 Run；测试可重跑、失败可归因，结果和成本缺口明确 |
| FR-09 | P0 | 依赖与 Worker 可用性检查 | 以本机已有 CLI 启动，检查可用 Worker 与网络/权限；完整跨平台安装器、配置冲突检查在 P1 |
| FR-10 | P0 | 人工审批、安全门禁 | 未批准方案不执行，未批准合并/发布不操作；敏感配置改动需要独立确认 |
| FR-11 | P1 | 更丰富的 Profile、策略与评测对比 | 多角色配置、兼容性测试、真实 Token 节省和多 Worker 路由对照 |
| FR-12 | P2 | Tailscale 多机协同 | 增加 Remote Orca/nodeId、可验证跨机产物、失联与重连；本期不做 |
| FR-13 | P1 | 统一多渠道入口，先实现一条手机渠道 | 已绑定用户在手机发需求，Host 创建唯一 Task，后续能查询状态及收到结果。重复消息不重复派发；未绑定帐号无权访问，审批绑定具体方案版本。 |
| FR-14 | P1 | QQ / Telegram / 钉钉逐个接入 | 每个已配置平台完成授权、入站、回复、进度、审批和断线测试；账号不互相串线，未配置渠道不影响本地运行。 |

实施顺序（先跑通竖切链路，避免一开始开发完整平台）：

1. **P0 技术验证**：确认本地 Orca CLI 与 Pi Agent Core 的版本/API；分别探测 AGY、Codex、Claude Code、Grok Build，验证认证、启动、消息、结果、取消、状态、释放与用量事件。原生 Session 能力仅记录验证情况；Magpie 后置。
2. **P0 最小闭环并验收**：Rust Host + Pi Runner JSON-RPC，最小 SQLite 与 Trace，AGY 输出已确认方案，Codex 在授权测试目录内执行，结果返回 Runner；四种 Worker 实际派发并验证组件级与端到端 Evals。仅保留必要工具/本机配置。
3. **P1 并行与恢复**：在四种已接入 Worker 上增加完整 Worktree、任务插入、完整恢复、Artifact 与 Wiki、配置 Profile；利用通过验收的 Runner 派发相关开发工作。
4. **P1 移动端接入**：实现 Channel Gateway 与本地统一入口，使用官方 SDK 验证一条手机渠道的授权、去重、反馈和审批闭环；其他适配器按平台能力逐个增加。
5. **P1 评测完善与可复用交付**：固定黄金集、组件/端到端自动化、统计对照、配置核查、安装/兼容性说明和 CLI。`agent-team init/doctor/start` 是拟议产品命令，不是已存在的工具。

## 12. 待验证事项与风险

- Orca 的各 Agent 适配与远程调度能力随版本变化，CLI 是否能被外部 Rust Host 稳定调用、是否需要已运行 Orca 进程、结构化结果及生命周期事件覆盖范围须先实测。
- Magpie 是否能仅作为配置分发器而不接管默认模型；AGY/Grok 对 Skills、规则、MCP、插件与任务级独立配置具体支持情况、路径及热加载行为；如果无法满足安全版本隔离，切换更小的分发适配器或固定配置，不为每个任务改全局文件。
- 原生聊天应用的输入/输出用量可能不完整，尤其订阅账号；Evals 的数据覆盖必须显式报告。
- Worktree 减少目录冲突，不消除最终合并冲突；明确基线和依赖关系。
- LLM Wiki 摘要可能遗漏或过期；证据原文和版本不可替代，评测需专门测试交接漏项。
- 完整进程快照是更高级运行时能力；Agent Substrate 的 MEMORY 恢复有兼容性/持久化前提。单机只做应用级 Session 恢复，此处不声称可无损迁移。
- Windows 是当前使用环境，需要验证路径、原生 CLI、软链接/复制、进程退出；之后再推进跨平台预构建和可复用安装。
- 移动渠道依赖各平台机器人账号权限、网络、消息保留与媒体/通知限制；默认拒绝未知身份，机器离线时不承诺实时任务执行。

## 13. 参考项目与文档

各模块的选型建议、接入限制和上游测试见[开源项目复用指南](open-source-reuse.md)。以下保留 V0.4 的设计依据。

- [Pi Agent Core](https://github.com/earendil-works/pi/blob/main/packages/agent/README.md)
- [DSH Superagent 架构](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/007-architecture.md)
- [Orca](https://github.com/stablyai/orca) / [Orchestration](https://api.onorca.dev/docs/cli/orchestration) / [Remote Orca](https://orca.dev/docs/remote-servers)
- [Agent Client Protocol](https://agentclientprotocol.com/protocol/v1/overview)
- [Where Kubernetes falls short for AI agents](https://generativeprogrammer.com/p/where-kubernetes-falls-short-for)
- [Agent Substrate 架构](https://github.com/agent-substrate/substrate/blob/main/docs/concepts/architecture.md)
- [Magpie](https://github.com/yetone/magpie) / [Library CLI](https://usemagpie.ai/docs/library)
- [AgentSync](https://github.com/x0c/agentsync), [amtiYo/agents](https://github.com/amtiYo/agents), [CC Switch](https://github.com/farion1231/cc-switch)
- [vitest-evals](https://github.com/getsentry/vitest-evals)
- [Telegram Bot API](https://core.telegram.org/bots/api)、[钉钉 Stream 模式](https://open-dingtalk.github.io/developerpedia/docs/learn/stream/overview/)、[QQ 官方 Node SDK](https://github.com/tencent-connect/qqbot-nodejs/blob/main/README.zh-CN.md)

**结论：** 让成熟 Agent 专注它擅长的工作；新系统只补跨 Agent 协作、状态、上下文、配置、资源管理与评测连接层。第一版先验证少量真实任务的协作效果和资源成本，再决定后续扩展。
