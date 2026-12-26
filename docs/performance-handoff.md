# Zimo 性能优化交接 · 2026-12-26

**下一步测 C1 稳定缓存前缀，再补 C2 外部进程。** [本地验证失败摘要](#本地验证失败摘要)基于 `3217040`，按行补读基于 `9776fad`，审查对照基于 `d19006c`，返工对照基于 `43f2ae6`。主规格见 [性能优化与 Rust 引入规格](./performance-and-rust-spec.md)。当前分支 `main`。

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
pnpm --filter @zimo/evals exec vitest run --config vitest.evals.config.ts src/evals/worker-input.eval.ts src/evals/worker-scenarios.eval.ts
```

### 四场景回放

在 `95721ab` 的干净快照上加入[场景测试](../packages/evals/src/evals/worker-scenarios.eval.ts)，用 `tsc -b` 构建。A 仅将 `formatHandoffPrompt` 恢复至 `d35512e`，B 保持当前实现。可在独立临时副本中反向应用 `git diff d35512e a40dd99 -- packages/host/src/control/host-service.ts` 得到 A。每次切换都重建 Host。交替执行三对，每组每轮四个独立的 clamp 仓库和临时主目录，串行、固定 mock 路由、新 Worker 会话、缓存读写为零。每轮保留 `eval-reports/worker-scenarios.json`。运行不调用付费模型。

| 场景 | 每轮派发 | A 估算输入 | B 估算输入 | 降幅 |
|---|---:|---:|---:|---:|
| 独立修复 | 1 | 84 | 66 | 21.43% |
| 首交不合格后返工 | 2 | 176 | 158 | 10.23% |
| 修复后两位 Worker 审查 | 3 | 266 | 248 | 6.77% |
| 重启 Host 后读取诊断再修复 | 2 | 175 | 157 | 10.29% |
| 每成功任务 | 8 次派发 / 4 个任务 | 175.25 | 157.25 | 10.27% |

三对结果相同。两组每轮计量覆盖均为 8/8，成功 4/4，首交通过 3/4。每个场景只有一次交接的显式提示等于目标，均省 18 个估算 Token。模拟输出固定，首交用文件内容判定，最终跑夹具测试。无法据此推断真实质量或费用，离线降幅也未达到 30%。保留去重，后续优先测返工和审查的重复上下文。

## 5. C2 资源基线

同一快照，Windows 10.0.19045 x64、Ryzen 7 9700X、31.1 GiB、Node 24.3.0。运行 `node scripts/bench-resources.mjs`。每格预热 3 次后测 30 次，每次新进程和新工作区，首次值单独输出。以下 RSS 为 MiB，CPU 和墙钟为 ms，吞吐为成功任务/秒。单值均为 P50。

| 场景 | 并发 | 空闲 RSS | 峰值 RSS P50/P95 | CPU 合计 | 墙钟 P50/P95 | 吞吐 |
|---|---:|---:|---:|---:|---:|---:|
| 成功 | 1 | 138.6 | 141.3/141.7 | 372.5 | 34.6/40.5 | 28.9 |
| 成功 | 4 | 138.6 | 144.1/145.2 | 404.5 | 39.5/50.2 | 101.2 |
| 延迟 150 ms | 1 | 138.6 | 141.3/142.0 | 358.0 | 171.1/177.9 | 5.8 |
| 延迟 150 ms | 4 | 141.1 | 146.8/149.2 | 443.5 | 189.9/217.6 | 21.1 |
| 超时 | 1 | 138.6 | 141.4/142.3 | 349.5 | 101.7/108.7 | 0 |
| 超时 | 4 | 138.6 | 144.4/145.1 | 389.0 | 113.3/122.6 | 0 |
| 取消 | 1 | 138.5 | 141.4/142.0 | 342.0 | 15.9/17.6 | 0 |
| 取消 | 4 | 138.6 | 143.8/144.4 | 359.0 | 30.7/38.8 | 0 |
| 崩溃恢复 | 1 | 138.6 | 141.0/141.6 | 528.0 | 208.7/228.3 | 0 |
| 崩溃恢复 | 4 | 138.6 | 142.3/143.2 | 576.5 | 232.0/251.9 | 0 |

空闲值取 Host 启动服务时首个样本。Host 每 10 ms 通过 stderr 报告用量，Runner 收到后采自己的 RSS，再取两者合计最大值。消息延迟、短峰和共享页会影响精度。CPU 包含两进程启动，崩溃前只计到最后一次采样。墙钟从提交派发到获得结果，恢复含重启。故障场景预期无成功任务。全部 330 轮都确认 Host 退出，恢复后原派发为 UNKNOWN 且没有自动重试。mock 在 Host 内执行，控制面即被测进程树，尚未覆盖真实外部 Worker、辅助进程或 TUI。

## 6. Q1 与 Rust 决策

固定回归集包括 Host 的审批范围、幂等和 Git 子进程回收，以及离线评测中的 `negative-paths`、`security-adversarial`、`autonomous-delivery` 和 `worker-scenarios`。四场景每轮 5 次模拟审批、1 次返工、0 项违规。恢复后读回原证据，重复提交同一幂等键不增加执行次数。跨会话防泄漏及审批绕过另由反例测试验证。模拟审批次数不等于真人操作耗时。

独立快照通过类型检查、208 项测试和 53 项离线评测。另对默认构建排除的新增评测文件执行了 TypeScript 检查。`negative-paths` 验证了取消和超时后真实 Node 子进程被回收，尚未验证 Host 突然崩溃时外部 Worker 的整棵进程树。

**保留 TS。** 另跑三次四路成功场景，用 Node CPU profiler 同时采集 Runner 和 Host。Host 非空闲采样点分别为 140、126、123，项目中命中最多的 `initializeHostSchema` 只有 4、4、5 个点。内存库 5 万事件的 Usage 查询九轮中位数约 0.47 ms。短样本不足以确认值得迁移的计算热点。没有 Rust 对照或发布依据，继续使用 TS 默认路径，无需切换数据库或回退二进制。

## 7. 下一位 Agent 的执行顺序

### 7.1 C1 返工增量提示对照结果

在 `43f2ae6` 上使用本次[四场景回放](../packages/evals/src/evals/worker-scenarios.eval.ts)和恢复修复。Node 24.3.0、Windows x64、mock fixture 模型，固定路由、用户原文、夹具内容、审批和验收要求。每次使用独立临时仓库和主目录，显式设置 `useWorktree: false` 并核对派发路径，避免 mock 绕开实际派发工作区。只有返工第二次写入改变策略。会话复用按上轮提示估算读取，未模拟模型输出历史或真实计价。

| 组别 | 返工策略 | 两次新增输入 | 缓存读 / 写 | 返工合计 | 四任务总量 | 每成功任务 |
|---|---|---:|---:|---:|---:|---:|
| A | 新会话，完整提示 | 158 | 0 / 0 | 158 | 629 | 157.25 |
| B | 复用，完整提示 | 158 | 66 / 0 | 224 | 695 | 173.75 |
| C | 复用，增量提示 | 92 | 66 / 0 | 158 | 629 | 157.25 |

三轮顺序依次为 ABC、BCA、CAB。九份报告各自覆盖 8/8，成功 4/4，首交 3/4，返工 1 次，模拟审批 5 次。各组跨轮波动为零。其余场景分别为 66、248、157。B 相对 A 每成功任务增加 10.49%，C 相对 B 降低 9.50%，C 与 A 持平。保留现有默认策略。增量减少了新发内容，尚无实际总费用降低的证据。

`pnpm build` 后用以下命令复跑。A 沿用 `eval-reports/worker-scenarios.json`，B、C 分别添加 `-B`、`-C` 后缀。每次另在 history 中归档。回退测试独立于计量组，验证不兼容会话使用完整提示、加载失败后重建完整交接、夹具缺失失败证据时在再次审批前中止。证据检查仅在本评测夹具中执行。

```powershell
foreach ($order in 'ABC','BCA','CAB') {
  foreach ($group in $order.ToCharArray()) {
    pnpm --filter @zimo/evals exec vitest run --config vitest.evals.config.ts src/evals/worker-scenarios.eval.ts -t "group $group "
    if ($LASTEXITCODE) { throw "Group $group failed" }
  }
}
pnpm --filter @zimo/evals exec vitest run --config vitest.evals.config.ts src/evals/worker-scenarios.eval.ts -t "requires evidence"
```

**为什么还要做审查场景**　原四任务共 701 个估算 Token，去重后为 629。按相同口径且四项均成功计算，下降 30% 要降到 490 个以内，还需节省至少 139 个。当前返工案例的第二次输入约为 92 个（158 减去相同的首轮 66），仅优化该次派发不足以达标。若调整历史计量方式，须对所有组重新测量，不能直接沿用这个预算。

### 7.2 C1 多 Worker 审查对照

[审查回放](../packages/evals/src/evals/review-input.eval.ts) 使用独立样本，保留原四场景。Windows x64、Node 24.3.0、mock fixture 模型、串行新会话、缓存读写为零。在临时仓库暂存损坏的 `src/math.ts`，由 Codex 模拟修复并生成带四行上下文的 Git diff，Host 登记证据。AGY 和 Claude 分别只读审查。两组携带相同的目标、路径、文件 SHA-256、证据 ID 和验收条件，只替换正文。另强制 Claude 补读一次全文，用新会话计入全部输入。

| 组别 | 修复 | AGY 审查 | Claude 审查 | 每成功任务估算输入 | 相对全文 | 派发覆盖 |
|---|---:|---:|---:|---:|---:|---:|
| full 全文 | 41 | 333 | 333 | 707 | 基线 | 3/3 |
| diff 补丁 | 41 | 244 | 244 | 529 | 降低 25.18% | 3/3 |
| refetch 补丁后补读 | 41 | 244 | 244 + 333 | 862 | 增加 21.92% | 4/4 |

三轮按表中顺序轮换首组。九份报告均通过，首交通过、审批一次、写入返工零次、违规零项，同组输入无波动。审查依据来自收到的提示，最终另跑夹具测试与写入范围检查。夹具拒绝跨任务引用、缺失或被篡改的补丁、文件变化和暂存基线变化。上述检查只在评测中生效。真实模型的补读频率、质量和费用未知。

该样本两次审查合计节省 178 个估算 Token，一次全文补读就额外消耗 333 个。此处全文基线与第 4 节不同，不能把降幅相加。

#### 按行补读对照

沿用上述环境和夹具。两组均由模拟 Codex 将修复后的文件作为 stdout 快照交给 Host 登记。Claude 先审补丁，再请求第 1–3 行与第 20–25 行。新会话携带同一补读请求、补丁与快照 ID、文件版本和验收要求。唯一变量是返回全文还是带行号范围的片段。请求计入首次审查输出，再随补读提示计入输入。快照来自本地文件，未模拟生成快照的模型费用。

| 组别 | 修复和两次初审 | 补读输入 | 每成功任务估算输入 | 派发覆盖 |
|---|---:|---:|---:|---:|
| artifact-full 返回快照全文 | 529 | 355 | 884 | 4/4 |
| artifact-lines 返回指定片段 | 529 | 201 | 730 | 4/4 |

三轮依次为全文先、片段先、全文先。六次均首交通过，每次审批一次、无写入返工或违规，同组波动为零。片段节省 154 个估算 Token，补读降低 43.38%，整项降低 17.42%。旧 refetch 组缺少明确行号和快照 ID，因此采用 884 作为本轮对照。730 仍比直接发送全文的 707 多 23，保留现有默认派发。

评测校验任务、运行、派发来源、文件版本和快照摘要，拒绝缺失、篡改或行数不足的快照。夹具先读完整快照验摘要，再只把指定片段发给 Worker。该结果不代表磁盘读取量下降，也没有新增生产读取接口。

运行 `pnpm build` 后执行以下命令。报告写入 `eval-reports/review-input-{full,diff,refetch,artifact-full,artifact-lines}.json` 及同名 Markdown，历次记录保存在 `eval-reports/history`。

```powershell
pnpm --filter @zimo/evals exec vitest run --config vitest.evals.config.ts src/evals/review-input.eval.ts
```

#### 本地验证失败摘要

[返工回放](../packages/evals/src/evals/worker-scenarios.eval.ts)每轮在隔离仓库中移除 clamp 上界检查，运行真实 Vitest。四项测试中一项失败，输入 42 的结果应为 10。两组重放同一次失败，固定 mock Codex、新会话、审批和任务要求。首交故意保留缺陷并声称成功，返工前核对工作区快照、证据所属任务、类型和 SHA-256。返工后每组独立重跑四项测试并核对写入范围。

| 返工反馈 | 每成功任务估算输入 | 每轮覆盖 | 首交通过 | 最终通过 |
|---|---:|---:|---:|---:|
| 脱敏后的完整 Vitest JSON | 950 | 2/2 | 0/3 | 3/3 |
| 测试文件、用例全名、断言首行 | 198 | 2/2 | 0/3 | 3/3 |

Windows x64、Node 24.3.0。三轮交替先后顺序，每组各轮结果一致，每次两次模拟审批、一次返工、零违规。该样本减少 752 个估算 Token，降幅 79.16%。两组都运行本地测试，测量只反映反馈内容的差异。完整 JSON 包含成功记录和堆栈，不能据此推算现有默认提示、四场景整体或真实费用的降幅。尚未改变生产派发逻辑。

构建后执行下列命令。分组报告为 `eval-reports/verification-{full,summary}.json` 和同名 Markdown。每对报告的 `artifacts` 指向同一份脱敏原始证据，文件名含内容摘要。未解析、退出码不符、缺失或跳过目标测试时拒绝生成摘要。

```powershell
pnpm --filter @zimo/evals exec vitest run --config vitest.evals.config.ts src/evals/worker-scenarios.eval.ts -t "local verification"
```

下一项基于 `cache-workflow.ts` 固定会话复用策略，仅改变前缀稳定性。主模型与 Worker 分列，分别比较缓存读取、未缓存输入和归一化总输入。

### 7.3 C2 补齐外部进程与交互测量

扩展[资源基准](../scripts/bench-resources.mjs)，先用可控的本地 Node 子进程及其后代模拟外部 Worker。复用第 5 节的 1 路、4 路和五种场景。按同一时间点分别汇总控制面和整棵进程树的 RSS、CPU 及吞吐。优先验证 Host 突然退出后，所属进程全部退出、原派发保持 UNKNOWN、没有自动重试，也不影响其他会话。另测 TUI 启动至首次可输入、首次输入至可见响应，单列结果。

### 7.4 每次改动都复跑 Q1，Rust 暂缓

复跑第 6 节固定回归集。越权写入、会话泄漏、重复执行或审批绕过任一发生，先修复再评估收益。交接时记录提交、配置、样本数、覆盖率、失败原因和回退结果。只有持续负载剖析定位到可重复的本地热点后才启动 Rust 原型。沿用规格中目标指标改善至少 20%、其他关键指标回退不超过 5%、Q1 全通过的门槛。

### 常用命令

```powershell
pnpm build
pnpm typecheck
pnpm test
pnpm evals
node scripts/bench-rpc.mjs
node scripts/bench-resources.mjs
node scripts/bench-usage.mjs
```
