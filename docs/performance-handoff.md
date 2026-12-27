# Zimo Rust 生产迁移交接 · 2026-12-27

**`v0.2.0` 架构决策：已完全移除 TypeScript Host（`packages/host`）及 `ZIMO_RUST_HOST=ts` 回退选项，本机与生产发行包均只运行原生 Rust Host（`packages/host-rust`）。** 发行包在 `win32-x64`、`darwin-arm64`、`darwin-x64`、`linux-x64` 四个目标平台均内置并预校验 `runtime/zimo-host(.exe)`（失败即拒绝启动，无 TS 回退）；契约、DDL 与 SQLite PRAGMA 固化在 `packages/host-rust/contract/`；`packages/runner` 的会话搜索与 ACP 二进制解析已内聚到 `packages/runner/src/superagent/search.ts` 与 `packages/runner/src/rpc/worker-binaries.ts`；全部离线 `packages/evals` 与 `packages/host-rust/tests/stdio-contract.test.ts` 均直接针对真实 Rust Host 运行。

下文表格与 §7 保留完整迁移过程与 `8e822cd` / `5416fe0` 历史实测数据供追溯（标注 TS/双实现对照的历史结论仅反映切换前阶段）；`v0.2.0` 变更与发版验证记录见 §7.13。先读[准入与退出规格](./performance-and-rust-spec.md#5-rust-准入与退出)。

## 迁移完成状态（P0–P4）

| 顺序 | 阶段 | 状态与证据 |
|---|---|---|
| 1. Host 行为对齐 | P0 | **已完成**（`d1b0621`, `99969c6`）。接入 `icu_segmenter` 2.4.0（CJ 词典）与 `*_fts_zh_meta` 分词器版本标记，打通中文分词、二字组、混合查询、排序、更新/删除及旧库重开重建（TS ↔ Rust ↔ TS 全部 19 组查询一致）。移植完整 ACP 复杂命令权限解析，由 `contract.mjs` 单一来源导出规则，并同时加固 TS/Rust 的 `git -c` / `--git-dir` / `-C` 越界 / `git grep -O` / `curl` 组合短参数与 `--request=` / `kind: "other"` 隐藏命令漏洞，通过 20 例端到端 stdio 权限与审计矩阵。 |
| 2. 工作区与 Q1 | P1 | **已完成**（`5d2b2a3`）。将 `Baseline::verify` 移入监督线程，合并候选构建/检查工作树 Git 操作通过 `run_pumping` 响应查询、取消和撤权。新增跨 Host 并发合并分支锁互斥测试。`8e822cd` 复跑 Rust 单测 6/6、共享 stdio 契约 40/40、四套 Q1 评测 21/21 全部在真实 Rust Host 上通过；TS 测试 `@zimo/protocol` 14、`@zimo/fixture` 7、`@zimo/host` 141（含 `stdio-contract` 40 项）、`@zimo/runner` 127、`@zimo/evals` 68（2 跳过）全部通过。 |
| 3. 性能验收 | P2 | **本机达标**（`8e822cd`，见 §7.12）。定位并移除 `jsonschema` v0.33（单此一项占用 ~21–46 MiB 工作集），改用 ~240 行纯 Rust 契约校验器 `schema.rs`（含 fail-closed 关键字覆盖单测）。二进制从 `10.55 MB` 降至 `8.49 MB`；`hostPeakMiB` 下降 **89.2%–90.4%**（`81–89 MiB` → `8.5–8.9 MiB`）；控制面峰值 RSS：mock 下降 **49.8%**、外部 ACP 下降 **47.8%–48.2%**；TUI 首次可输入 P95 两轮分别下降 **31.3%** / **26.9%**；崩溃恢复 `restartMs` P95 下降 **82.4%–84.5%**。**外部限制**：当前会话仅单台物理机，跨物理机独立复测仍待发版前安排。 |
| 4. 安装和回退 | P3 | **已完成**（`5416fe0`，见 §7.11 & §7.12）。`0.1.0` 与隔离副本 `0.1.1` 候选包通过全部 7 项冒烟检查（默认 Rust、强制 `ZIMO_RUST_HOST=ts`、`bundled` Rust、缺失/篡改双场景告警回退 TS），并通过 `install.ps1` 回环全新安装（含 `manifest.json` 缺失告警回退与 TS→Rust 中文恢复）、`0.1.0`→`0.1.1`（无环境变量默认 Rust）→离线回滚 `0.1.0` 同库恢复。发布 CI 已新增 Windows `verify-rust`（Clippy + locked test）与 `win32-x64 --with-rust-host`。四个真实厂商 ACP 入口（`agy`, `codex`, `claude`, `grok`）均通过 `list_workers` 与 `initialize` v1 握手；**未测项**：无付费预算授权，未发真实模型会话/提示词。 |
| 5. 生产切换 | P4 | **已完成 `win32-x64` 默认切换**（`5416fe0`）。`packages/runner/src/rpc/host-client.ts` 在 `win32-x64` 检测到内置 `runtime/zimo-host.exe` 或 `manifest.json.rustHost` 时默认走 `bundledHost()` 预校验并启动 Rust；显式 `ZIMO_RUST_HOST=ts` 强制回退 TS 无告警；macOS / Linux / 源码开发态保持 TS。发布正式版前仍需外部独立机器复测及获得授权后的真实模型冒烟。 |

**有意保留的差异**
- **中文分词器**：TS 使用 Node `Intl.Segmenter("zh")`（ICU4C 77.1 DP），Rust 使用 `icu_segmenter` 2.4.0（CJ 词典最长前缀）。约少数词存在 1 字切分差异（如 `工作区隔离`、`二进制`），通过 `*_fts_zh_meta` 记录分词器 ID 并在切换实现或 Node ICU 升级时一次性重建 `*_fts_zh`，保障两端召回与评分一致；回滚至不包含 `_meta` 的历史 `0.1.0` 旧二进制时不报错但不会自动重建。
- **Token Optimizer**：Rust Host 不内嵌 Python 子进程桥，`usage_summary` 如实报告 `engine: { enabled: false, available: false, reason: "Native Host uses recorded execution usage only" }` 及 `backfilledCount: 0`；对库中已有的 `token_optimizer` 丰富记录仍按统一规则汇总。
- **ACP 忽略取消宽限期**：`bench-acp.mjs` `ignore` 场景请求 `gracePeriodMs: 100`，Rust 严格等待 100 ms 宽限期后再强杀（`elapsedMs` 高 ~95–120 ms），属预期行为；合作取消与超时均快于 TS。
- **旧交付标记**：新交付取代旧交付时 Rust 将旧 `merge_queue` 项标为 `BLOCKED`（`superseded_delivery`），TS 可能保留 `AWAITING_AUTH`；勿混用两种 Host 并发合并同一分支。
- 仅在 `win32-x64` 完成了本机实测；macOS / Linux 通过 GitHub Actions CI 的 Rust `clippy` + `cargo test --locked` + 打包冒烟门禁验证后随 `v0.2.0` 发布。
- **未执行项**：`pnpm evals:live` 及真实厂商付费会话（未获预算授权）；第二台物理机的独立性能复测（当前环境仅单机）。
- **ACP 活动心跳**：Rust Host 当前转发 `agent_message_chunk` 与 `usage_update`，暂未转发 `agent_thought_chunk` / `tool_call` / `tool_call_update` 心跳（对应旧 TS 测试已随 `packages/host` 移除）。

**本机环境** 为 Windows x64、Node 24.3.0、pnpm 8.15.9、Rust 1.101.0 MSVC。同机若存在以下工具目录，可在 PowerShell 当前会话中使用。新机器使用自己安装的工具链和冻结锁文件，临时目录与原始日志未提交。

```powershell
$env:CARGO_HOME = "$PWD\.zimo-tmp\rust\cargo"
$env:RUSTUP_HOME = "$PWD\.zimo-tmp\rust\rustup"
$env:PATH = "$env:CARGO_HOME\bin;$env:PATH"
$env:RUSTUP_TOOLCHAIN = "1.101.0"
```

## 1. 先保护工作区

仓库位于 `E:\work_space\zimo`。F2 期间曾存在并行改动，本轮开始时工作区干净。接手时先核对以下输出，避免覆盖他人改动。

```powershell
git status --short
git log -3 --oneline
git diff --cached --stat
git diff --stat
```

## 2. 已完成的工作

### F1 · CLI 帮助启动

- `7832115` 拆出 [轻量入口](../packages/runner/src/cli/entry.ts)，帮助和参数错误路径不加载完整命令运行时。保留原帮助文本、别名和参数规则。
- `41837b7` 隔离 [帮助基准](../scripts/bench-help.mjs) 的用户目录，修正规格中的包依赖说明。
- 本机 Windows、Node 24.3.0，使用相同 Windows 包装器分别指向新旧构建，交替采样各 30 次。帮助 P50 从 295.60 ms 降至 51.65 ms，P95 从 344.18 ms 降至 69.85 ms。输出逐字节一致。原工作区类型检查、207 项测试、50 项离线评测通过。
- 帮助基准需要 PATH 中的 zimo 指向当前构建。交互启动另见 [TUI 首次交互](#tui-首次交互)，尚未跨平台复测。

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

在 `b890abd` 对应工作树通过类型检查、Clippy（警告按错误处理）及 `pnpm test:rust`。Rust 单测 4 项、共享 stdio 契约 36 项、上述四套离线评测 21 项均通过。`pnpm test` 通过 265 项、跳过 18 项。`pnpm evals` 通过 68 项、跳过 2 项。未运行付费评测，跳过项未计入通过。

四套离线评测已通过 Rust 进程边界运行。完整 TS 测试和离线评测仍含直接调用 TS Host 的场景。不要把它们全部记为原生覆盖，也不要把模拟 Worker 的结果用于推断真实模型质量、费用或登录能力。

## 7. 已完成的实验与验证范围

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

#### 等量前缀对照

原 A/B/C 基线中 B 刷新近期记忆，C 固定快照，两者主模型归一化输入分别为 25,928 和 25,051，相差 877。新增 [early / late](../packages/evals/src/harness/cache-workflow.ts) 沿用 C 的固定快照、自动复用、后两轮增量提示和五次派发。离线计量时将同一个轮次标记放在序列化系统消息之前或之后。只模拟系统块结束处的一个缓存边界，按相邻两次前缀完全相同计读，不模拟历史命中、过期或写入费用。

| 每成功任务 | 归一化输入 | 缓存读 / 写 | 未缓存输入 | 估算美元 |
|---|---:|---:|---:|---:|
| 主模型 early | 25,066 | 0 / 0 | 25,066 | 0.0251110 |
| 主模型 late | 25,066 | 19,328 / 0 | 5,738 | 0.0077158 |
| Worker 两组各自合计 | 1,482 | 585 / 0 | 897 | 0.0010995 |

三轮按 early 先、late 先、early 先运行，各组数值无波动。每组最终通过 3/3，刻意错修使首交通过 0/3。每次两次模拟审批、一次返工、零违规，Worker 用量覆盖 5/5，复用 2/5。主模型 late 首轮冷读为零，随后四轮各读 4,832，模拟未缓存输入下降 77.11%。按每百万输入、读取、输出分别 1、0.1、3 美元估算。Worker 归一化输入降幅为零，保留默认策略。该结果只描述模拟缓存边界，无法推断供应商账单。

构建后运行下列命令，分组报告在 `eval-reports/prefix-{early,late}.json`，历史副本在 `eval-reports/history/`。

```powershell
foreach ($reverse in 0,1,0) {
  $env:ZIMO_PREFIX_REVERSE = "$reverse"
  pnpm --filter @zimo/evals exec vitest run --config vitest.evals.config.ts src/evals/cache-ab-offline.eval.ts -t "isolates prefix"
}
Remove-Item Env:ZIMO_PREFIX_REVERSE
```

### 7.3 C2 外部进程测量

在第 5 节同一机器上运行[资源基准](../scripts/bench-resources.mjs)。每路 mock 适配器启动一个 Node Worker，Worker 再启动一个 Node 辅助进程。成功和慢响应分别等待 30、150 ms，超时设为 400 ms 以覆盖启动。取消和崩溃先等全部进程上报，再等 20 ms。与第 5 节负载不同，不据此计算性能回退。

Host 每 10 ms 上报，Runner 同时取自身 RSS 和各后代最近样本求和，再取最大值。采样存在时间偏差，短峰可能漏计，共享页可能重复。CPU 含启动，突然退出只计至最后样本。墙钟从派发到取回结果，恢复包含退出检查和重启。空闲时两种范围相同，吞吐按同一批成功任务计算。

每格新进程预热 3 次、正式测 30 次，首次结果单列在 JSONL。下表均为 P50/P95，RSS 单位 MiB，CPU 与墙钟单位 ms，吞吐单位成功任务/秒。

| 场景 | 并发 | 空闲 RSS | 控制面峰值 | 整树峰值 | 控制面 CPU | 整树 CPU | 墙钟 | 吞吐 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| success | 1 | 141.7/142.1 | 145.8/146.4 | 246.0/246.6 | 373.0/451.0 | 434.0/497.0 | 140.7/163.3 | 7.1/7.6 |
| success | 4 | 141.7/142.4 | 148.4/149.4 | 550.1/550.8 | 435.5/592.0 | 702.0/835.0 | 162.4/175.4 | 24.6/26.5 |
| slow | 1 | 141.7/142.1 | 145.9/146.4 | 246.4/247.0 | 373.0/451.0 | 435.5/512.0 | 264.4/270.0 | 3.8/3.9 |
| slow | 4 | 141.6/142.0 | 148.4/149.0 | 551.1/551.8 | 411.5/498.0 | 664.5/773.0 | 277.4/291.8 | 14.4/14.8 |
| timeout | 1 | 141.7/142.2 | 146.3/146.9 | 247.5/248.0 | 404.0/482.0 | 464.5/558.0 | 423.2/431.5 | 0.0/0.0 |
| timeout | 4 | 141.7/142.0 | 149.6/150.2 | 555.0/555.8 | 420.5/513.0 | 710.0/884.0 | 438.4/445.8 | 0.0/0.0 |
| cancel | 1 | 141.8/142.1 | 145.9/146.7 | 246.2/246.7 | 372.5/483.0 | 419.0/529.0 | 129.5/145.4 | 0.0/0.0 |
| cancel | 4 | 141.8/142.3 | 148.8/149.4 | 550.2/551.2 | 404.0/545.0 | 670.0/818.0 | 155.5/194.2 | 0.0/0.0 |
| recovery | 1 | 141.8/142.2 | 145.3/145.9 | 246.2/246.7 | 575.0/716.0 | 621.5/777.0 | 300.4/329.5 | 0.0/0.0 |
| recovery | 4 | 141.6/142.2 | 146.8/147.3 | 550.2/550.7 | 560.0/668.0 | 827.0/929.0 | 315.3/335.4 | 0.0/0.0 |

含预热共 330 轮，记录并核对 825 个 Worker 和 825 个辅助进程退出。取消、超时在关闭 Host 前检查，崩溃在重启前检查。仅以信号 0 探活，强杀只使用当前 Host 的子进程句柄。66 轮恢复中，165 次原派发各保留一条同 ID 的 UNKNOWN 记录，独立 Node 对照进程仍存活。此检查只覆盖进程存活，尚未验证其他真实会话可继续工作。

真实 Worker CLI、脱离父进程的后代和其他平台仍需单独验证。

#### TUI 首次交互

第 5 节同一台 Windows 机器，Node 24.3.0，`pnpm build` 后运行 [bench-tui.mjs](../scripts/bench-tui.mjs)。每轮启动新的 CLI 和 Host，使用空工作区、独立用户目录和预配置的本机模型。关闭自动更新，启用 mock Worker。通过管道模拟 120 列、36 行的终端，走实际 CLI、编辑器和模型请求路径。本机 HTTP 服务立即返回一段固定文本。首次值取正式命令的第一轮，预热 3 轮后统计 30 轮，单位 ms。

| 观测区间 | JSON 字段 | 首次 | P50 | P95 |
|---|---|---:|---:|---:|
| 启动至首屏 Ready 文本 | firstFrameMs | 448.40 | 442.98 | 466.57 |
| 启动至确认输入回显 | inputReadyMs | 451.83 | 446.26 | 470.87 |
| 输入探针至编辑器回显 | echoMs | 3.44 | 3.24 | 4.30 |
| 回车至用户消息卡片 | feedbackMs | 1.54 | 1.52 | 1.84 |
| 回车至首段模拟回复 | answerMs | 196.80 | 153.74 | 164.37 |
| 输入探针至首段模拟回复 | inputToAnswerMs | 200.24 | 157.50 | 167.63 |

父进程收到首屏后立即写入探针，看到完整回显才按回车。每轮确认仅有一次请求、用户输入完整、消息卡片先于或同时随回复出现，并通过 `/quit` 正常退出。首次可输入取回显时间作为上界。可见时间以父进程收到终端输出为准，未涵盖真实终端绘制、已安装命令包装器、首次配置向导或远程推理。首次值不代表文件系统冷缓存。

### 7.4 R0 启动分段与 R1 持续负载

#### R0 启动分段

沿用第 7.3 节 TUI 条件。交替运行原版和带[计时探针](../scripts/tui-probes.mjs)的版本，每组预热 3 次后各测 30 次，单位 ms。探针仅在本次进程内给构建产物插入计时点。原版首屏 P50/P95 为 439.89/479.62，带探针为 443.11/493.06。两组首次运行分别为 445.94 和 450.66。探针版首屏中位数高约 0.73%，分段数据仅供定位。

| 区间 | P50 | P95 | 计量范围 |
|---|---:|---:|---|
| Runner 动态导入 | 243.95 | 255.53 | 从 CLI 入口加载 zimo.js 及依赖 |
| 配置及界面准备 | 4.24 | 4.54 | 导入结束至创建 Superagent |
| Superagent 及编辑器构造 | 9.74 | 11.01 | 含会话库构造 5.41/6.40 |
| Superagent.init | 139.15 | 152.64 | 含 Host 启动和并行初始化 |
| 启动 Host 至记忆返回 | 136.43 | 149.98 | 与恢复查询重叠 |
| 启动 Host 至恢复查询返回 | 137.00 | 150.58 | 与记忆查询重叠 |
| Host 预加载至 main | 79.52 | 86.55 | 含模块导入和探针安装 |
| Host 配置和适配器 | 2.30 | 4.09 | main 至创建 HostService |
| HostService 构造至 RPC 就绪 | 11.35 | 15.40 | 含数据库初始化 9.28/12.72，其中 schema 8.95/12.36 |
| 初始化后至 TUI.start 返回 | 2.42 | 3.11 | 尚未收到首屏输出 |

各进程独立计时，嵌套区间与分位数不能相加。未单列 Node 引导和最后渲染。Runner 动态导入约占带探针首屏中位数的 55%。先检查交互启动加载了哪些非交互命令依赖，优化后用无探针版本复测首屏、首次回显及首次回复。

#### R1 内存与持续负载

R0 在 TUI.start 和 Host RPC 各自就绪时采集一次内存。下表为各字段的中位数，单位 MiB。外部内存包含 ArrayBuffer，堆总量包含堆已用，均不可再加到 RSS 上。

| 进程 | RSS | V8 堆总量 | 堆已用 | 外部内存 | ArrayBuffer |
|---|---:|---:|---:|---:|---:|
| TUI Runner | 85.35 | 52.50 | 27.46 | 2.17 | 0.03 |
| Host | 68.97 | 28.65 | 16.12 | 2.13 | 0.03 |

[持续负载脚本](../scripts/profile-control.mjs)单独测试 HostClient 与 Host，不加载完整 TUI。三次独立启动，各自连续跑 100 批四路只读 mock 任务。逐项检查成功终态及唯一派发，共 1,200 项通过。进程内 V8 剖析排除启动导入，Host 另含初始查询和等待 Runner 停止采样的时间。每 10 ms 采 RSS，表中为三轮范围，CPU 为每轮总时间。

| 进程 | CPU ms | 初始 RSS MiB | 峰值 RSS MiB | 结束堆已用 MiB | 非空闲样本 |
|---|---:|---:|---:|---:|---:|
| Runner | 375–422 | 70.3–70.5 | 81.3–82.0 | 16.4–22.3 | 130/130/132 |
| Host | 3,219–3,499 | 80.5–80.6 | 136.2–139.4 | 20.9–27.2 | 1,701/1,696/1,834 |

按调用栈把每个非空闲样本归给最近的项目函数。Runner 的 handleStdoutLine 占 36.9%–47.7%，包含事件解析及校验，但 Runner 绝大部分采样为空闲。Host 的 [TraceWriter.emit](../packages/host/src/control/trace-writer.ts) 占 22.2%–24.3%，其中 mkdir 与 writeFileUtf8 两条路径合计占全部 Host 非空闲样本的 19.5%–21.4%。另有 10.9%–13.6% 归于记忆入库，8.6%–9.3% 归于事件入库。

同步 I/O 等待可能出现在采样中，比例不能当成可节省的 CPU 时间。每轮约 3.9 秒，未评估长期内存泄漏。下一项 Host 实验先对照减少同一 run 反复创建目录的开销，验证目录被删除后的恢复、事件落盘、脱敏与顺序。尚未定位可独立迁移的计算热点或未解决的进程管理故障，暂不进入 R2。

### 7.5 R0.1 与 R1.1 对照

基线为 `30e737c` 的 dist 快照。Windows x64、Node 24.3.0，沿用同一组依赖。每组预热 3 次、正式测量 30 次，新进程交替先后，无探针。单位 ms，均为 P50/P95。

| 路径 | 基线 | 优化后 |
|---|---:|---:|
| TUI 首屏 | 515.09/633.07 | 422.22/483.65 |
| 首次确认可输入 | 518.75/638.12 | 429.77/487.84 |
| 回车至本机回复 | 168.37/203.68 | 168.61/185.05 |
| 四路 10 批共 40 个任务墙钟 | 486.19/523.16 | 471.48/499.73 |
| 同批 Host CPU | 429.5/546 | 413.5/484 |

R0.1 两组使用相同 Host。显式网关按协议加载适配器，延迟加载内置模型目录、直派、频道适配器和初始化向导。首屏中位数下降 18.03%，首次回复中位数差 0.24 ms。内置模型仍须查目录，未测首次打开模型选择器的延迟。R1.1 固定 HostClient，替换 Host 构建。Trace 保留同步追加，只有 ENOENT 时才建目录并重试一次。40 项任务中位墙钟下降 3.03%，结果限于本机 mock 工作负载。回归通过类型检查、246 项测试及 68 项离线评测。

构建后用 `node scripts/bench-tui.mjs --baseline <旧Runner的dist/bin/zimo.js>` 和 `node scripts/profile-control.mjs --baseline <旧Host的dist/index.js>` 复测。后者输出逐轮 JSONL，按 name 分组并排除 warmup。基线应使用相同依赖且能解析相同 Host。

### 7.6 Rust 迁移与 Q1

复跑第 6 节固定回归集。越权写入、会话泄漏、重复执行或审批绕过任一发生，先修复再评估收益。新目标要求持续推进 Rust 迁移，原先的热点门槛用于决定优化顺序。默认切换沿用规格中目标指标改善至少 20%、其他关键指标回退不超过 5%、Q1 全通过的门槛。

候选实现位于 [packages/host-rust](../packages/host-rust)。需要 Rust 2024 工具链与已安装的工作区依赖。构建时从协议和 Host 导出校验规则、SQLite 表结构、索引与触发器。运行时使用原生 stdio 和 SQLite。两端在同一写事务中检查和迁移旧表，Rust 复用 TS 构建时导出的补列清单。Windows 本机分别用 TS、Rust、两端混合各做 5 轮四进程首次启动，60 次创建任务均成功，每轮通过 SQLite 完整性检查。缺失列和 trigram 索引重建另有共享契约，验证保留已有任务和恢复检索。生产入口仍使用 TS，不在写入后自动重试。

共享契约覆盖 mock 派发、计划审批、验收及结果读取。跨实现回归覆盖 TS 建任务、Rust 审批派发、TS 去重与读取。原生 CLI 路径使用构建期导出的参数模板。Windows 本地测试程序覆盖并发、双管道、超时、取消进程树、Host 强制退出、跨进程恢复、会话隔离及任务预算。中断执行记为 UNKNOWN，不自动重试。记忆已支持分页、FTS、笔记、摘要缓存和历史回填，用量汇总已有 TS 对照。尚需核对中文检索排序、真实厂商 CLI 和其他平台。共享生命周期通过不能替代 Q1。

Rust 管理 ACP 子进程及会话。Runner 从 Host 包解析 Codex 和 Claude 的 Node 入口，agy 和 grok 使用自身的 ACP 参数。显式模型目标或 preferAcp=false 走原生 CLI。四种 Worker 的本地协议代理覆盖初始化、历史回放隔离、恢复模型不匹配、分段 token 和费用计数。取消时先发 session/cancel，宽限期后回收进程树。只读命令仅放行部分简单查询，复杂命令及模式匹配仍须对齐 TS。权限请求和直接文件访问拒绝在回复前写入 SQLite 并发布事件。审计失败时终止当前 ACP 交互，不发送授权。本机 0.1.0 候选包以非 mock 模式启动 Rust，list_workers 找到四个 ACP 入口。使用包内 Node 和隔离用户目录，按相同参数单独启动 agy、grok 以及包内 Codex、Claude 适配器，四者均回答 initialize 协议版本 1，并以状态 0 退出。此次未建会话或发送提示词，不证明厂商登录和模型调用可用。

`pnpm test:rust` 通过本地 ACP 子进程运行 worker-scenarios 的 A/B/C 组、证据缺失与恢复反例、三轮日志与摘要对照。普通 Host 执行任务，独立特权 Host 处理审批。自动模式下仅在发送提示词前收到匹配的加载或恢复错误时尝试新会话，重新校验冻结计划，保留派发 ID 和原审批。以 query_task 的最终执行记录和 worker.finished 为准，初始 dispatch_task 返回时握手可能尚未完成。强制恢复、模型不匹配和提示词发送后的错误不会触发降级。离线 Worker 的用量为模拟值。

autonomous-delivery 已通过 Rust Host 和本地 ACP 子进程验证虚假成功、独立验收、定向返工、会话隔离、过期反馈和预算保护。实际写任务在启动前后按工作区范围比较 Git 状态，对派发前已有的修改核对内容摘要。worker.finished 的 verification 区分已有修改和执行期间的差异。Git 检查不可用时 gitChecked 为 false。差异不能证明由哪个进程造成，也不覆盖已提交且工作区干净的改动。

Rust Worker 队列沿用 TS 的进程内排队语义。依赖等待验收完成，容量和写冲突按 queueOnConflict 排队。按优先级、创建时间和任务 ID 排序，启动时复核工作区、审批及预算。已验证八路容量、跨 Host 依赖变化、审批过期、取消和正常关闭。进程崩溃后不会自动重放内存队列。

Rust 默认隔离 Git 写入，支持子目录交付、按 HEAD 验收、授权撤销、squash 合并和中断恢复。集成检查期间释放 SQLite 写锁，同一 Zimo home 下的 Rust Host 按仓库和目标分支加锁。两端对旧交付的状态标记有差异，Rust 标为 BLOCKED，TS 可能保留 AWAITING_AUTH。不要混用两种 Host 并发合并。`b890abd` 支持显式确认后复制选定草稿，拒绝敏感路径和未隔离写入。共享测试覆盖暂存区不变、二进制文件、数字文件名、跨实现重开、清单丢失与篡改、同路径改动及原样改名复制。Rust 在派发记录提交后应用草稿，目标文件冲突时记录 FAILED，保留两侧文件，幂等重试不启动 Worker。两端均验证目标分支包含已合并的依赖提交。摘要比对不能识别改写或片段复制，仍需独立审查。已验证同一或另一个 Host 在集成检查期间撤权都会阻止后续检查和合并。运行检查命令时仍处理状态查询、取消、权限审计和授权变更，可能引起嵌套交付的写请求按顺序延迟执行。延迟队列达到 32 帧或累计达到 16 MiB 后暂停接收，后续 RPC 需等待。同一任务和计划版本内累计合并尝试次数，已验证直接重试及换提交返工均遵守 maxReworkAttempts。Git 子进程有超时和输出上限，派发前后状态检查为 5 秒和 1 MiB，其他 Git 命令为 15 秒和 16 MiB。目标更新超时时保留合并意图，重启后核对目标提交。合并后遇到锁定或有本地修改的工作树时记录清理失败，解锁并保留用户修改后可单独重试清理，不重复合并。集成检查通过后若目标已前进，Rust 在原分支锁内重新核对授权、交付 HEAD 和证据，基于最新目标重建候选并重跑检查。与 TS 一致，每次合并最多检查三个候选，持续前进时记录 target_branch_kept_advancing，保留目标提交并允许显式重试。进入更新引用阶段后不自动重放。Rust squash 提交记录任务、运行、交付、计划版本、基线、验收 HEAD、目标分支及可用证据 ID。集成检查将脱敏后的命令和输出登记为 test_result，stdout 和 stderr 各限 16 MiB。超时或超限按失败处理，仅保留错误摘要。Git 调用仍会同步占用 RPC 主循环，需复测并发延迟。

### 7.7 Rust 文件校验

Windows 本机对比 `11343f0` 和流式校验版 release 构建。每个样本启动新 Host，创建任务，注册 64 MiB 重复 ASCII 字符的证据文件，通过 `complete_task` 验收并检查 completed。预热各一次，交替执行 5 对，记录 RPC 墙钟和进程 PeakWorkingSet64。验收耗时中位数从 43.82 ms 降至 33.91 ms，峰值工作集中位数从 96.75 MiB 降至 32.89 MiB。此项只比较 Rust 实现内部变化。Worker 原始日志也已改为边写边计算 SHA-256，Rust 候选现将单帧及累计 Worker 文本分别限制为 16 MiB。超限请求返回无 ID 的 INVALID_PARAMS，超限 Worker 输出按失败处理。原生 CLI 原始日志仍流式落盘。

### 7.8 同一 Runner 的 TS 与 Rust Host 对照

运行 `pnpm build:rust` 后执行 `node scripts/bench-tui.mjs --rust-host packages/host-rust/target/release/zimo-host.exe`。Windows 本机每轮交替启动两个 Host，每组预热 3 次、采样 30 次。使用模拟 TTY、全新临时目录、mock Worker 和本地 SSE 回复。表内为 P50 / P95，单位 ms。

| 指标 | 首轮 TS | 首轮 Rust | 复测 TS | 复测 Rust |
|---|---:|---:|---:|---:|
| 首屏 | 348.50 / 361.75 | 274.96 / 285.34 | 349.13 / 356.59 | 275.03 / 285.58 |
| 首次可输入 | 351.51 / 364.85 | 278.16 / 288.31 | 352.13 / 359.56 | 278.03 / 288.99 |
| 输入回显 | 3.03 / 3.76 | 3.02 / 3.95 | 3.02 / 3.23 | 3.04 / 3.46 |
| 提交至首次可见回复 | 145.13 / 165.51 | 146.43 / 157.57 | 144.77 / 154.11 | 144.32 / 154.28 |

首次可输入 P95 两轮分别改善 20.98% 和 19.63%。复测回显 P95 增加 0.24 ms（7.29%）。尚不能认定达到默认切换门槛，仍需独立环境复测和同负载进程资源对照。Runner 默认启动 TS。显式试用时将 `ZIMO_RUST_HOST` 设为可信二进制绝对路径，取消变量即可在下次启动时恢复 TS。显式 hostCommand 或 hostArgs 优先。写入结果未知时先查询状态，禁止自动重放。

**后续同机复测** 使用 `8eae647` 的 Rust 1.101 MSVC release，SHA-256 为 `A9CA4F91EC9C4DEAAB6D97BED388CD8A9A7A9AD63F7F339BF38C78EB056DF5A8`。两轮各预热 3 对、交替采样 30 对。下表为 P95 毫秒，斜线左 TS、右 Rust。

| 指标 | 第一轮 | 第二轮 |
|---|---:|---:|
| 首次可输入 | 581.97 / 451.30 | 577.76 / 483.29 |
| 编辑器回显 | 4.678 / 4.687 | 5.008 / 4.759 |
| 用户消息卡片 | 2.759 / 2.695 | 2.354 / 2.588 |
| 提交至首段模拟回复 | 244.66 / 250.03 | 256.11 / 244.77 |

首次可输入改善 22.45% 和 16.35%。第二轮消息卡片回退约 9.9%，超过 5%。两轮均早于草稿改动，不能代替独立复测。本机记录为 `.zimo-tmp/8eae647-tui-{1,2}.jsonl`。

### 7.9 控制面峰值内存与事件写入

Windows 10 Pro 19045，Ryzen 7 9700X，Node 24.3.0，Rust 1.93.0 MSVC release，PowerShell 7.7。以 `f8a325d` 为基线，Runner 不变。运行 `pnpm build:rust` 和 `node scripts/profile-control.mjs --rust-host packages/host-rust/target/release/zimo-host.exe`。每轮新建临时目录和进程，核对 host.info 后运行 10 批、每批四种 mock Worker 各一项只读任务，核对成功状态和唯一派发记录。每轮交替顺序，预热 3 对，正式采样 30 对。以下两轮使用同一优化构建，每组 1200 项任务，均无失败。首次运行 TS/Rust 墙钟分别为 424.40/249.24 ms，第二轮为 389.53/248.50 ms。

| 每 40 项任务，P50 / P95 | TS | Rust | 同机复测 TS | 同机复测 Rust |
|---|---:|---:|---:|---:|
| 控制面峰值工作集 MiB | 161.38 / 162.00 | 111.92 / 112.33 | 161.40 / 162.07 | 111.84 / 112.41 |
| Host 峰值工作集 MiB | 89.17 / 90.61 | 40.79 / 40.93 | 89.36 / 91.27 | 40.79 / 40.89 |
| Runner 峰值工作集 MiB | 72.32 / 72.83 | 71.14 / 71.51 | 72.30 / 72.81 | 71.08 / 71.59 |
| 墙钟 ms | 412.55 / 435.65 | 247.15 / 255.44 | 412.55 / 441.71 | 249.57 / 259.11 |
| 吞吐量（任务/秒） | 96.96 / 102.35 | 161.84 / 164.31 | 96.96 / 106.08 | 160.28 / 163.78 |
| 控制面 CPU ms | 328.13 / 421.88 | 281.25 / 343.75 | 343.75 / 421.88 | 281.25 / 343.75 |
| Host CPU ms | 281.25 / 343.75 | 234.38 / 250.00 | 296.88 / 343.75 | 234.38 / 265.63 |
| Runner CPU ms | 46.88 / 93.75 | 31.25 / 125.00 | 46.88 / 93.75 | 31.25 / 93.75 |

优化前 Rust 墙钟中位数 441.39 ms，Host CPU 421.88 ms。先减少已存在目录的重复创建和路径解析，分别降到 315.63 和 312.50 ms。再把同一次任务创建或完成的事件随业务事务持久化，提交后一次追加对应日志。复测合计峰值工作集中位数改善 30.7%。首轮 Runner CPU P95 回退 33.3%，复测持平，仍需更长负载验证。

外部采样器每次读取两个进程工作集后休眠 10 ms，实际间隔受系统时钟与调度影响。合计峰值取同次采样的和，可能重复计算共享页及漏掉短峰。CPU 取测量窗口前后累计值之差。未计入采样器、进程启动及关闭开销。此处无外部 Worker 进程，尚需单路和外部进程树场景、独立环境复测及完整 Q1。

**后续同机复测** 与 §7.8 使用相同的 `8eae647` 构建和采样安排，四路共 40 项 mock 任务。下表为 P95，斜线左 TS、右 Rust。

| 指标 | 第一轮 | 第二轮 |
|---|---:|---:|
| 控制面峰值 MiB | 162.16 / 113.16 | 162.23 / 112.87 |
| 墙钟 ms | 543.82 / 394.97 | 567.97 / 413.75 |
| Runner CPU ms | 125 / 125 | 171.88 / 125 |
| Host CPU ms | 531.25 / 390.62 | 531.25 / 406.25 |

峰值改善约 30%，只覆盖 mock 控制面。本机记录为 `.zimo-tmp/8eae647-control-{1,2}.jsonl`。

### 7.10 Windows 外部 ACP 对照

运行 `node scripts/bench-acp.mjs --rust-host packages/host-rust/target/release/zimo-host.exe`。同 §7.9 机器，Rust 1.101 MSVC release，采用 Windows Job 直接恢复主线程、按配置段校验和异步取消的候选版本，早于帧上限和 Runner 异常派发保护。每种组合先预热 3 对，再交替采 30 对，共核对 792 条记录。每轮新建 Host，预热一次本地 agy 协议模拟器，每个 Worker 再启动一个 Node 子进程。短任务等待采样器取得两个进程句柄，等待计入耗时。峰值口径同 §7.9。检查全部后代退出、无关进程存活及重启后每个派发仅一条 UNKNOWN 记录。

| 场景 | 单路 TS / Rust P95 ms | 四路 TS / Rust P95 ms | 四路控制面峰值 P50 MiB TS / Rust | 四路全树峰值 P50 MiB TS / Rust |
|---|---:|---:|---:|---:|
| 成功 | 138.5 / 164.6 | 162.4 / 184.8 | 149.7 / 122.3 | 547.9 / 519.7 |
| 慢响应 | 259.1 / 278.3 | 282.3 / 297.5 | 149.7 / 122.3 | 548.6 / 521.3 |
| 超时 | 1029.9 / 1035.2 | 1043.1 / 1058.7 | 150.1 / 122.4 | 548.7 / 521.4 |
| 确认取消 | 173.7 / 172.5 | 197.4 / 202.1 | 149.5 / 122.2 | 548.1 / 521.0 |
| 忽略取消 | 168.9 / 286.8 | 190.3 / 295.6 | 149.4 / 122.3 | 547.9 / 521.4 |
| 派发到杀停 Host | 166.2 / 159.0 | 180.2 / 178.1 | 149.4 / 122.3 | 548.5 / 520.5 |
| 重启及核对状态 | 153.9 / 41.4 | 158.3 / 43.7 | 未测 | 未测 |

P95 取升序第 29 项。四路成功控制面峰值仅下降 18.3%，耗时 P95 回退 13.8%。慢响应四路全树 CPU P95 从 375.0 增至 437.5 ms。两端均请求 100 ms 取消宽限，Rust 在对方忽略时等待宽限，不能直接扣除。重启明显加快，整体仍未达到切换要求。尚缺独立环境和真实厂商验证。

在 `805be60` 改用 ACP 完成通知唤醒监督线程与主循环后，使用同一命令追加 `success slow`，交替测量 264 条记录。单路成功 P95 为 TS 189.2 / Rust 181.7 ms，四路 241.3 / 229.0 ms。单路慢响应 P95 为 306.9 / 300.2 ms，四路 359.0 / 342.2 ms。四路成功控制面峰值 P50 为 150.7 / 123.4 MiB，降低 18.1%。本次 TS 基线也明显变慢，且部分样本与本地编译、测试重叠。只用于定位，不作独立复测或因果结论。

### 7.11 Windows 候选包与回退

在 Windows x64 上用 Rust 1.100 以上、Node 24 和 pnpm 执行 `pnpm release:pack --with-rust-host`。构建前提交 Host、协议和 Rust 源码。构建器使用锁定依赖编译，在版本目录的 manifest.json 记录源码提交、Cargo 包标识、二进制大小和 SHA-256。安装端沿用发布清单的归档 SHA-256，不需要 Rust。仅从可信渠道获取发布清单，包内摘要不能防止清单与二进制同时被替换。

默认仍使用 TS。设置 `$env:ZIMO_RUST_HOST = "bundled"` 后启动新进程，运行 `zimo doctor --mock-workers --json` 核对 host.hostImpl。Runner 检查平台、包版本、普通文件、大小和摘要。缺失或异常时在 stderr 告警并在启动前选择 TS。手工指定绝对路径仍是独立的受信开发入口，会绕过包内校验。

回退前停止派发，核对旧 Host、Worker 归属与任务状态。派发超时、断管或结果不可解析时，同一个客户端停止继续派发。核实幂等键和实际写入，UNKNOWN 保留现场，不自动重试。确认无并发写入后清除 `ZIMO_RUST_HOST`，重新启动并检查 hostImpl 为 ts。候选包构建会验证帮助、会话搜索、重新打开和分叉，以及两种 Host 和二进制缺失、同大小篡改的回退告警。

本机通过回环服务向 `scripts/install.ps1` 提供 0.1.0 候选 ZIP 与清单，在独立目录安装且禁用 PATH 修改。通过生成的 PowerShell 启动器在同一数据目录连续验证 TS → Rust → TS，三次 doctor 均报告正确实现且健康。

跨版本回归使用 `node scripts/verify-release-upgrade.mjs <旧包目录> <新包目录>`，两个目录都要有可信 Windows ZIP 和 asset-win32-x64.json。在独立源码副本用 `node scripts/bump-version.mjs 0.1.1` 同步更新工作区、Cargo.toml 与 Cargo.lock，提交至该副本后构建候选。0.1.1 只用于本地验证，未发布。仓库用 pnpm 8.15.9 补齐缺失的工作区锁记录，在全新副本通过离线冻结安装、构建和包内冒烟检查。

2026-12-27 本机实测通过。安装 0.1.0 后由 TS 创建任务并申请审批，更新至 0.1.1 后由 Rust 批准并执行一次 mock 写任务，关闭回环服务，离线回滚至 0.1.0。TS 重用幂等键命中原派发，核对结果、已消费审批、会话和产物 ID。执行与 worker.finished 事件各一条，SQLite 完整性、外键和完成事件索引检查通过。测试包早于后续 Git 候选重建改动。

### 7.12 最终生产验收与默认切换（`8e822cd` / `5416fe0`）

**环境与构建摘要**：Windows 10 Pro `10.0.19045` x64、AMD Ryzen 7 9700X（8C/16T）、31.1 GiB RAM、Node `v24.3.0`、pnpm `8.15.9`、Rust `1.101.0` MSVC release。二进制基于 `8e822cd5160a254f5d3e777344545b7344794664`，大小 `8,485,888` 字节（较 `5d2b2a3` 的 `10,546,688` 字节减少 `2,060,800` 字节），SHA-256 `ECC1A9D57FCA1D2F90A0CDEECB43B233CB4BB99F86E3C53F32594B237A3264AD`。原始数据保留在本机未提交文件 `.zimo-tmp/schema-{tui-1r,tui-2,control-1,control-2,acp}.jsonl`（以及优化前对照 `.zimo-tmp/5d2b2a3-{tui,control,acp}.jsonl`）。

**根因优化**：单进程内存分解显示 `jsonschema` v0.33 编译 `config.json` 占用 `21.1 MiB`，编译 `create_task` + `dispatch_task` + `read_result` 占用 `24.5 MiB`（`zimo-host.exe` 工作集共 `54.48 MiB`、私有内存 `49.49 MiB`）。替换为 `packages/host-rust/src/schema.rs`（覆盖 `contract.json` 全部 20 个 JSON Schema 关键字，未知关键字 fail-closed，单测遍历全部契约验证）后，同场景工作集降至 **`7.99 MiB`**（**-85.3%**），私有内存降至 **`3.30 MiB`**（**-93.3%**）。

**TUI 首次交互（`bench-tui.mjs`，每组预热 3 对、正式 30 对，单位 ms，P50 / P95）**

| 指标 | R1 TS | R1 Rust | R2 TS | R2 Rust | P95 变化（R1 / R2） |
|---|---:|---:|---:|---:|---:|
| `firstFrameMs` | 524.00 / 561.12 | 361.19 / 385.33 | 562.36 / 592.34 | 392.67 / 430.83 | **-31.3%** / **-27.3%** |
| `inputReadyMs` | 528.22 / 565.40 | 364.95 / 388.71 | 566.05 / 595.80 | 397.39 / 435.54 | **-31.3%** / **-26.9%** |
| `echoMs` | 3.96 / 4.48 | 3.68 / 4.69 | 4.04 / 5.18 | 4.33 / 5.31 | +4.7% / +2.5% |
| `feedbackMs` | 1.90 / 2.48 | 1.94 / 2.40 | 2.23 / 2.60 | 2.04 / 2.55 | **-3.2%** / **-2.2%** |
| `answerMs` | 220.73 / 243.62 | 225.72 / 238.13 | 238.40 / 256.81 | 240.08 / 278.23 | **-2.3%** / +8.3% |

注：首次 `TUI R1` 在预热/采样途中出现 1 次瞬时 `Connection error.: bad port`，重跑 `schema-tui-1r.jsonl` 完成全部 66 轮；`answerMs` 为本机 HTTP SSE 往返噪声（`5d2b2a3` 与 `8e822cd R1` 均优于 TS）。

**控制面 40 任务（`profile-control.mjs`，两轮独立复跑，P50 / P95）**

| 指标 | R1 TS | R1 Rust | R2 TS | R2 Rust | P95 变化（R1 / R2） |
|---|---:|---:|---:|---:|---:|
| `peakMiB`（合计） | 164.00 / 165.04 | **82.45 / 82.80** | 164.08 / 164.83 | **82.37 / 82.83** | **-49.8%** / **-49.8%** |
| `hostPeakMiB` | 89.03 / 90.47 | **8.66 / 8.73** | 89.09 / 89.66 | **8.67 / 8.73** | **-90.4%** / **-90.3%** |
| `elapsedMs` | 515.18 / 544.86 | **356.37 / 397.82** | 517.34 / 603.63 | **358.26 / 429.71** | **-27.0%** / **-28.8%** |
| `tasksPerSecond` | 77.64 / 82.31 | **112.26 / 116.68** | 77.32 / 82.77 | **111.65 / 115.96** | **+41.8%** / **+40.1%** |
| `hostCpuMs` | 468.75 / 515.63 | **343.75 / 390.63** | 453.13 / 656.25 | **343.75 / 390.63** | **-24.2%** / **-40.5%** |

**外部 ACP 负载（`bench-acp.mjs`，6 场景 × n=1,4 × 33 对 = 792 轮，全部后代回收且 UNKNOWN 状态无重放）**

| 场景 | n | `elapsedMs` P95 (TS / Rust) | `peakMiB` P50 (TS / Rust) | `hostPeakMiB` P50 (TS / Rust) | `treePeakMiB` P50 (TS / Rust) | `restartMs` P95 (TS / Rust) |
|---|---:|---:|---:|---:|---:|---:|
| `success` | 1 | 177.89 / **172.25** | 151.43 / **78.88** (-47.9%) | 81.56 / **8.50** (-89.6%) | 250.31 / **178.54** (-28.7%) | — |
| `success` | 4 | 259.00 / **250.08** | 153.40 / **79.47** (-48.2%) | 83.38 / **8.91** (-89.3%) | 441.97 / **367.98** (-16.7%) | — |
| `slow` | 1 | 310.87 / **304.46** | 151.22 / **78.74** (-47.9%) | 81.41 / **8.50** (-89.6%) | 250.44 / **178.41** (-28.8%) | — |
| `slow` | 4 | 382.52 / **364.79** | 152.79 / **79.46** (-48.0%) | 82.69 / **8.92** (-89.2%) | 548.86 / **469.77** (-14.4%) | — |
| `timeout` | 1 | 1043.31 / **1030.84** | 151.62 / **78.88** (-48.0%) | 81.83 / **8.51** (-89.6%) | 250.62 / **178.54** (-28.8%) | — |
| `timeout` | 4 | 1071.07 / **1060.98** | 152.88 / **79.34** (-48.1%) | 82.74 / **8.91** (-89.2%) | 551.14 / **477.75** (-13.3%) | — |
| `cancel` | 1 | 241.26 / **223.20** | 151.39 / **78.83** (-47.9%) | 81.57 / **8.51** (-89.6%) | 250.21 / **178.46** (-28.7%) | — |
| `cancel` | 4 | 356.90 / **300.33** | 152.55 / **79.55** (-47.9%) | 82.54 / **8.93** (-89.2%) | 402.33 / 422.67 (P95 551.41→**478.32**) | — |
| `ignore` | 1 | 233.32 / 327.73* | 151.45 / **78.82** (-48.0%) | 81.57 / **8.52** (-89.6%) | 250.45 / **178.43** (-28.8%) | — |
| `ignore` | 4 | 294.78 / 415.34* | 152.53 / **79.45** (-47.9%) | 82.61 / **8.93** (-89.2%) | 451.75 / 478.08 (P95 550.88→**478.56**) | — |
| `recovery` | 1 | 234.83 / **218.00** | 151.06 / **78.84** (-47.8%) | 81.01 / **8.50** (-89.5%) | 250.71 / **178.52** (-28.8%) | 318.62 / **49.33** (-84.5%) |
| `recovery` | 4 | 317.97 / **292.81** | 152.56 / **79.36** (-48.0%) | 82.56 / **8.91** (-89.2%) | 495.51 / 424.15 (P95 551.25→**478.48**) | 313.21 / **55.08** (-82.4%) |

**Q1 覆盖映射**：
- **真实 Rust Host 覆盖**：Rust 单测 6 项（`recovery`、`config`、`schema` 全关键字、`bounded_output`、`timeout_kills_the_entire_process_group`）；共享 `stdio-contract.test.ts` 40 项（含中文分词/混排/旧库恢复/TS↔Rust↔TS 一致性、20 例复杂 ACP 命令权限与审计、跨 Host 并发合并锁互斥、草稿隔离/失败恢复、工作区隔离、撤销授权、队列/预算/取消）；原生 Q1 评测 21 项（`negative-paths`, `security-adversarial`, `autonomous-delivery`, `worker-scenarios`）。
- **TS Host 直接覆盖**：`packages/protocol` 14、`fixtures/sample-ts-repo` 7、`packages/host` 非 stdio 101、`packages/runner` 127（含 `ZIMO_RUST_HOST=ts` 及缺失回退单测）、`packages/evals` 全部离线套件 68（2 跳过：`resilience-reliability`, `grader-audit`, `worker-input`, `review-input` 等直接调用 TS `createHostService`）。

**安装包、升级、回滚与厂商检查（`5416fe0`）**：
- `zimo-v0.1.0-win32-x64.zip`（`424,730,834` 字节，SHA-256 `9bac5e1fbe8b40d24cae869cff108ae3ea321d7451d7c058cad451548b04a483`）与隔离副本 `zimo-v0.1.1-win32-x64.zip`（`424,731,369` 字节，SHA-256 `598dcb4af773fbd3f4208411dd18391c010c1905fcb2e00e1623b6f5a670c21e`）均通过 7 项冒烟检查（无环境变量默认 `rust`、`ZIMO_RUST_HOST=ts` 静音回退 `ts`、`bundled` `rust`、二进制缺失/同大小篡改在默认与 `bundled` 下均告警回退 `ts`）。
- `verify-release-upgrade.mjs` 实测通过：`0.1.0` TS 建任务申请审批 → 升级至 `0.1.1`（无环境变量默认 Rust）批准并派发一次 → 关闭回环服务离线回滚至 `0.1.0` TS → 幂等命中原派发、审批/会话/产物一致、SQLite 完整性与外键正常。
- `install.ps1` 全新回环安装 `0.1.0` 实测通过：无环境变量 `doctor` 报告 `rust`、`ZIMO_RUST_HOST=ts` 报告 `ts` 无告警、篡改二进制告警回退 `ts`、删除 `manifest.json` 告警回退 `ts`、TS 创建中文任务后由默认 Rust 检索 `"跨语言恢复"` 命中 1 条。
- 非 mock `list_workers`（Rust）与真实厂商 ACP 入口 `initialize` v1 握手全部通过：`agy` 1.6.4（`Antigravity ACP Server`）、`codex` 0.180.0 / `@agentclientprotocol/codex-acp@2.18.0`、`claude` 2.1.358 / `@agentclientprotocol/claude-agent-acp@0.119.2`、`grok` 1.0.116（未建会话、未发提示词、未调用付费模型）。
- `.github/workflows/release.yml` 已新增 Windows `verify-rust` 门禁（Clippy `-D warnings` + `cargo test --locked`）并对 `win32-x64` 启用 `--with-rust-host`；macOS / Linux 继续构建 TS。

### 7.13 `v0.2.0` 纯 Rust Host 收敛与正式发版

- **移除范围**：删除 `packages/host`（TS Host 及测试）、`packages/host-rust/{build.rs,contract.mjs}`、`packages/evals/src/harness/mock-host-entry.ts` 及依赖 TS Host 的旧脚本（`bench-resources.mjs`, `bench-rpc.mjs`, `bench-sessions.mjs`, `bench-usage.mjs`, `tui-probes.mjs`, `profile-control.mjs`）。
- **契约固化与依赖迁移**：将 `contract.json`、`schema.json`、`pragmas.sql` 固化提交至 `packages/host-rust/contract/`，Rust 编译不再依赖 Node 或 `packages/host/dist`。`search.ts` 迁至 `packages/runner/src/superagent/search.ts`，`resolveCodexAcpBinary` / `resolveClaudeCodeAcpBinary` 与 `@agentclientprotocol/{codex-acp,claude-agent-acp}` 迁至 `packages/runner`。
- **运行时 fail-closed**：`packages/runner/src/rpc/host-client.ts` 移除 `ZIMO_RUST_HOST=ts` 与 TS 回退路径；传入 `ZIMO_RUST_HOST=ts` 直接报错；发行包预校验 `runtime/zimo-host(.exe)` 失败直接拒绝启动；源码开发态（含本机全局 `zimo` shim）默认使用 `packages/host-rust/target/{release,debug}/zimo-host(.exe)`。
- **测试与评测迁移**：`stdio-contract.test.ts` 迁至 `packages/host-rust/tests/stdio-contract.test.ts` 并由 `cargo test --locked` 驱动；`packages/evals` 全部离线套件及 live 入口均迁移至真实 Rust Host（`nativeWorker` / `HostClient`）。
- **验证与修复**：迁移过程中捕获并修复三处 Rust Host 细节差异：`delivery.rs` 在 `AWAITING_AUTH` 阶段补写 `next_action`（`zimo merge authorize --task ... --target-branch ...`）、`merge.rs` 在 `REWORK` 阶段补写 `next_action`（并在 `MERGED`/`MERGE_PENDING` 清空）、`worker.rs` 对 handoff 的 `constraints`/`acceptanceCriteria`/`artifactRefs` 按顺序去重。验证通过：`pnpm build:rust`、`pnpm typecheck`（5/5）、`cargo clippy --locked --all-targets -- -D warnings`、`pnpm test`（`fixture` 7/7、`@zimo/protocol` 14/14、`@zimo/runner` 127/127）、`pnpm test:rust`（单测 6/6、`stdio-contract.test.ts` 全通过、原生 Q1 评测 21/21）、`pnpm evals`（13 个套件 66/66，含 `resilience-reliability.eval.ts` 对齐 Rust 有界进度通道与 `timedOut` 事件）。本机全局 `zimo` 已重新链接并验证 `zimo doctor --mock-workers --json` 默认返回 `hostImpl: "rust"`、`runningVersion: "0.2.0"`，且 `ZIMO_RUST_HOST=ts` 失败退出（exit 1）；真实 `~/.zimo/state.sqlite` 副本经 Rust Host 正常打开。
- **全平台 CI 与发布**：`.github/workflows/release.yml` 的 `verify` 阶段新增 Rust 工具链并运行 `build:rust`、`typecheck`、`test`、`evals`；`build-assets` 在全部四个平台运行 `cargo clippy --locked --all-targets -- -D warnings`、`cargo test --locked` 与纯 Rust 发行包构建冒烟。版本号统一升至 `0.2.0` 并推送 `v0.2.0` tag。

### 常用命令

```powershell
pnpm build:rust
pnpm typecheck
pnpm test:rust
pnpm test
pnpm evals
node scripts/link-global.mjs
node scripts/build-release.mjs --out-dir release-artifacts --target win32-x64
```
