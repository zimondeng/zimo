# Zimo 按模型和思考强度分工交接

> **状态更新（2026-12-27 / `v0.2.0`）**：旧 TS Host（`packages/host`）已移除，文内提及的 `packages/host/src/adapters/`、`session-affinity.ts`、`host-service.ts` 等实现已迁移至原生 Rust Host（`packages/host-rust/src/`）；下述交接记录保留供追溯。

2026-12-26 · 工作区 `E:\work_space\zimo` · 未提交

**接手先读**　用户因额度用尽要求暂停。当前已实现可离线验证的第一版。不要直接跑付费模型，也不要覆盖用户的 `~/.zimo/config.json`。工作区原本就有大量未提交修改，期间其他任务也在改 Host、测试和文档。请按文件和代码块核对，避免整仓回滚或打包提交。新增文件要单独检查，`git diff` 看不到未跟踪文件。

## 1. 用户目标

用户希望从任务出发选择具体模型和思考强度，让 Zimo 主脑负责一对一沟通。CLI 和 ACP 属于执行细节。优先查 GitHub 并复用已有能力。

| 用途 | 用户给出的候选顺序 |
|---|---|
| 提方案 | gpt-6.3-astra (medium)、agy-neon (high)、agy-carbon (high) |
| 简单执行 | agy-helium (xhigh)、agy-hydrogen (xhigh)、grok-4.7 (high) |
| 复杂执行 | gpt-6.3-astra (medium)、agy-neon (high) |
| 文档和网站检索 | grok-4.7 (high) |
| 一对一主脑 | gpt-6.3-astra (medium)，备用 grok-4.7，备用强度未指定 |

完整示例见 [model-routes.example.json](model-routes.example.json)。模型名沿用用户举例，网关、鉴权方式、模型 ID 和支持的强度都没有经过真实账号验证。示例没有工作区授权，使用时应合并到已有配置，保留现有工作区、网关和密钥变量。用户本机配置未修改。

## 2. 已做的工作

- **开源调研**　参考 [LukasParke/pi-subagent](https://github.com/LukasParke/pi-subagent) 的任务默认模型、thinking 和备选模型，以及 [emizuki/pi-subagents](https://github.com/emizuki/pi-subagents) 的逐次选择。复用仓库已有 Pi Agent、模型目录、Host RPC、审批和 SQLite。没有引入第二套调度器或新增依赖。
- **配置和协议**　见 `packages/protocol/src/{config,rpc-methods,worker-adapter}.ts`。新增 `modelRoutes`，可配置 planner、simple、complex、researcher、reviewer。每项含 worker、model、可选 effort，支持 low、medium、high、xhigh。主脑 `runner` 和 `modelProfiles` 也支持 effort。派发 RPC 传 `target`，查询会话可看到请求的目标。
- **路由**　见 `packages/runner/src/agent/{model-routing,tools,coordination-prompt}.ts` 和 `cli/{direct-orchestrator,entry,zimo}.ts`。主脑通过 list_workers 看到路由，dispatch_task 选角色、复杂度和可选的候选序号。开发任务未指定复杂度时按 complex。直接执行、审批后继续、并行分支和综合任务共用选择逻辑。候选从 1 开始。未配置类别沿用原有 worker 路径。直接模式的显式 worker 会筛选候选。
- **执行**　见 `packages/host/src/adapters/` 下的 agy、grok、codex、claude、mock 适配器。指定 target 的内置 worker 使用原生 CLI 显式传参。未指定 target 时保留原传输方式。已查本机 agy 和 grok 的帮助信息，并用单测检查四类 CLI 参数构造。
- **会话与去重**　见 Host 的 `control/{host-service,session-affinity}.ts` 和 `db/{schema,sqlite}.ts`。新增可空的 sessions.target_json，旧记录可读。派发去重和会话兼容性检查包含模型与强度。显式跟进读取原目标。原生 CLI 自动续接仍受已有策略限制。
- **主脑和可见性**　见 Runner 的 `config/config.ts`、`agent/{pi-runner,provider}.ts`、`superagent/{model-registry,superagent-runner}.ts`、`tui/zimo-tui.ts`。Pi 接收 thinkingLevel，自定义网关启用 reasoning。按强度区分模型目录项，具名配置使用独立密钥。切换主脑时保留配置其他字段。示例支持手动 `/model backup` 和 `/model primary`。可用 `/workers`、`zimo doctor` 查看分工。当前编辑入口是 JSON。

## 3. 验证记录和复现

1. `pnpm typecheck` 通过。全量 `pnpm test` 曾通过 213 个测试，含 fixture 7、protocol 14、host 87、runner 105。早期两个 Host 响应性测试在并行修改期间出现过失败，后续全量通过。
2. 手工 CLI 验证发现 `--candidate 3` 被拼入提示词。已在 `cli/entry.ts` 注册两个带值参数，增加完整命令行回归。最后改动后重新通过 `pnpm typecheck` 和 `pnpm --filter @zimo/runner test` 的 105 个测试，未再次跑全仓。
3. 重点检查 `packages/runner/src/__tests__/model-routing.test.ts`、`prefix-stability.test.ts`、`packages/host/src/__tests__/{adapters-unit,session-affinity}.test.ts`。测试覆盖示例解析、候选不可用、同 CLI 第 2 个模型、越界拒绝、主脑强度、密钥隔离、参数构造和强度变化时的会话隔离。使用模拟 worker，未请求真实推理。

在仓库根目录用 PowerShell 离线复测。临时目录只授权给本次测试，保留以便检查。

```powershell
pnpm build
$tmp = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("zimo-route-" + [guid]::NewGuid()))).FullName
Copy-Item docs/model-routes.example.json (Join-Path $tmp config.json)
node packages/runner/dist/bin/zimo.js doctor --zimo-home $tmp --mock-workers
node packages/runner/dist/bin/zimo.js run "plan a change" --direct --workflow single --role planner --candidate 3 --workspace $tmp --allowed-workspace $tmp --zimo-home $tmp --mock-workers --json
```

预期为 `workerUsed=agy`、`target.model=agy-carbon`、`target.effort=high`。继续测试 simple 第 2 项和 complex 默认项。真实配置中除密钥外还要核对模型服务地址。

## 4. 后续接手进展

已补充终端 `/routes` 编辑、模型级限流冷却、可选的主脑限流切换、请求目标与实际模型对照，并验证并行提案和独立评审。最新使用方法见 [Runner 文档](superagent-runner.md#model-routing)，上方步骤 1 至 3 是首轮记录。

- 本轮 `pnpm typecheck` 与 `pnpm test` 通过，共 234 个测试。新增测试覆盖 TUI 选择、路由保存与清除、同一 CLI 下模型隔离、并行分工、主脑切回与独立密钥。本地模拟 OpenAI Responses 网关收到 medium 和 xhigh 请求。
- 未调用付费模型。实际账号可用模型、服务端是否采纳强度、原生 CLI 的权限和网页访问仍需在获得授权后逐项核验。模型冷却范围为当前 Host 进程，无法预知余额。主脑自动切换需要用户显式配置，失败的 worker 不会自动重放。
- 当前工作区还有发布、更新和其他并行改动。按功能检查差异，不要整仓回滚。继续遵守 AGENTS.md。
