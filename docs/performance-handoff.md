# Zimo 性能优化交接 · 2026-12-26

**接手点在 C1 的多场景对照。** F1 与 F2 已提交，F2 收尾为 `88f7d29`。主规格见 [性能优化与 Rust 引入规格](./performance-and-rust-spec.md)。当前分支 `main`。

## 1. 先保护工作区

仓库位于 `E:\work_space\zimo`。当前工作区有大量其他并行改动，尤其是模型路由、会话、记忆、适配器和验收逻辑。先核对以下输出，不要整仓暂存、重置或覆盖他人改动。

```powershell
git status --short
git log -3 --oneline
git diff --cached --stat
git diff --cached -- packages/host/src/control/host-service.ts
git diff -- packages/host/src/control/host-service.ts
```

F2 提交之后，[host-service.ts](../packages/host/src/control/host-service.ts) 仍会显示 `MM` 或未暂存差异：那是其他任务的模型路由与验收逻辑，不是 F2。**不要对该文件整文件执行 git add，也不要使用 git commit -a。** 工作区里的 README、适配器、schema、runner、锁文件和模型路由文档都不属于 F2。

## 2. 已完成的工作

### F1 · CLI 帮助启动

- `7832115` 拆出 [轻量入口](../packages/runner/src/cli/entry.ts)，帮助和参数错误路径不加载完整命令运行时。保留原帮助文本、别名和参数规则。
- `41837b7` 隔离 [帮助基准](../scripts/bench-help.mjs) 的用户目录，修正规格中的包依赖说明。
- 本机 Windows、Node 24.3.0，使用相同 Windows 包装器分别指向新旧构建，交替采样各 30 次。帮助 P50 从 295.60 ms 降至 51.65 ms，P95 从 344.18 ms 降至 69.85 ms。输出逐字节一致。原工作区类型检查、207 项测试、50 项离线评测通过。
- 未测 TUI 首次可输入、首次实际交互反馈和其他平台。帮助基准需要 PATH 中的 zimo 指向当前构建。

### F2 · 运行中 Host 的响应能力

- 启动前异步采集 Git 基线（5 秒），收尾时 Git（3 秒）与遥测并行。执行在检查期间保持在途，阻止重叠工作区写入。同步 `captureWorkspaceBaseline` 仍保留。状态使用 `git status --porcelain=v1 -z`，路径把 `\` 规范成 `/`，重命名同时记录源和目标。
- 取消和关闭会中止 Git 并回收进程树。同一幂等键在启动窗口内并入同一次派发，另一侧返回 `idempotentHit: true`。不同键仍是 `TASK_ALREADY_RUNNING`。基线被取消时不消耗审批、不启动 Worker。
- 遥测抛错只保留 Worker 上报的用量，终态行照常写入。`gitChecked: false` 时不附带 `changedFiles`、`untrackedFiles` 或 `baselineDeltaFiles`，任务不会因此变成 `DONE`。非 Git 目录的 Worker `SUCCEEDED` 仍保持成功，因为交付完成取决于后续 `complete_task`。
- 回归在 [responsiveness.test.ts](../packages/host/src/__tests__/responsiveness.test.ts)，覆盖进程回收、超时、输出超限、非零退出、基线取消、关闭、重复派发、遥测异常、缺少文件证据，以及慢 Git 下的查询、取消和写冲突。
- Python 可执行文件的同步探测仍在 Host 构造期。尚未优化构造期、显式 Git worktree 管理或所有适配器探测路径。关闭等待最长为取消宽限加 1 秒（至少 3 秒）。若遥测无视 4 秒超时并活过这次等待，收尾会在数据库关闭后放弃终态写入，避免使用已关闭的数据库。

## 3. 验证证据及边界

审查按 Standards / Spec 两路对照 `41837b7` 之后的 F2。已修复的问题：Git 超时、中止和超限输出会回收进程树；取消和关闭会中止基线 Git；重复派发并入同一次启动；遥测异常仍写终态；Git 失败不发布空文件列表。慢 Git 断言不再和 1500 ms 自超时赛跑。未做的风格项：取消路径里重复的活动执行查找、把两份启动 Map 合成一个值、抽公共 fsmonitor 夹具。

本轮在混合工作区复跑，工作区同时含其他任务的未提交文件。`pnpm typecheck` 通过。`pnpm test` 通过：protocol 14、fixture 7、host 94、runner 115。`pnpm evals` 50 项通过，其中包括 Git 校验元数据和 `baselineDeltaFiles`。未运行付费 live 评测。此前隔离快照（201 项测试、48 项评测）排除了其他未提交测试，不能和这次混合计数直接相减。

| 慢 Git 期间 4 个并发 query_task 全部返回 | P50 | P95 | 说明 |
|---|---:|---:|---|
| 41837b7 基线 | 454.99 ms | 485.74 ms | 上一轮交替采样，基线构建现已不在 |
| F2 审查前暂存版 | 2.08 ms | 3.73 ms | 同上，各预热 3 次、正式 30 次 |
| 本轮当前构建 | 1.95 ms | 2.50 ms | 只测当前 `packages/host/dist`，n=30，没有对照二进制 |

数字只代表这一场景的整批 RPC 延迟。本轮没有重新测量 41837b7，不能把 1.95 ms 写成新的对照降幅。基准脚本在 `finally` 里用 `Promise.allSettled` 同时等待派发和关闭，关闭失败也会删除临时目录。pnpm 8.15.9 不兼容仓库 v9 锁文件的冻结安装，未改锁文件。

## 4. C1 交接去重和计量

Host 对相同的显式提示与目标、相同的摘要与上下文、重复的证据 ID 去重。直接执行已批准计划时保留 CLI 预览，Worker 接收完整计划与证据引用。不同的指令、约束、验收条件和用户原文仍需保留。

[离线专项评测](../packages/evals/src/evals/worker-input.eval.ts) 的重复交接样例固定使用 mock Codex 和新会话。相同输入在修改前后经 `estimateTextTokens` 估算为 135 和 81。这个样例刻意包含重复数据，未验证真实模型成功率、首交通过率或 C1 的 30% 整体目标。

报告中的 `cases[].cacheMetrics.workerInput` 记录已计量和预期派发数。按派发 ID 去重，计入失败、重试及只有错误事件的派发，排除主模型。Host 对同会话累计计数求差，缺少复用基线或计数器重置时保留未知。报告只接受单次归一化输入或可完整换算的原始数据。换算需要缓存写入量，输入不含缓存时还需要读取量。零值有效，缺失不能按零补齐。

`summary.workerInputPerSuccess` 以成功案例数为分母。缺失覆盖、无成功案例、混合离线与在线或混合 `comparisonGroup` 时为 `null`。A/B/C 报告保留各组案例用量。比较时须保证每个案例代表一个独立任务，各组单独汇总。

```powershell
pnpm build
pnpm --filter @zimo/evals exec vitest run --config vitest.evals.config.ts src/evals/worker-input.eval.ts
```

## 5. 下一位 Agent 的执行顺序

继续 C1。固定模型和路由，在独立修复、返工、多 Worker 审查和跨会话恢复上分别测量增量提示与 diff、Worker session 复用、稳定缓存前缀、按需读取 artifact、本地确定性验证。目标是归一化输入至少降低 30%，成功率和首交通过率不下降。分开记录实际 Token、缓存 Token、累计值、估算费用和实测费用。未授权不跑 live evals。

然后是 C2：进程树 CPU 与 RSS、空闲与峰值、1 对 4 Worker、子进程回收、超时取消崩溃、吞吐，以及 F1 留下的 TUI 首次可输入和首次交互。Q1 继续验证权限、审批、幂等、隔离、跨会话恢复和交付质量。Rust 仍要等 TS 优化和剖析之后，按规格的 20% / 5% 门槛决定。尚未新增 Rust 依赖、改动数据库格式或切换默认 Host。

常用命令：

```powershell
pnpm build
pnpm typecheck
pnpm test
pnpm evals
node scripts/bench-rpc.mjs
node scripts/bench-usage.mjs
```
