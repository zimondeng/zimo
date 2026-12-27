> 2026-12-27 · **状态更新（`v0.2.0`）**：已完成 P0–P4 迁移并移除旧 TS Host（`packages/host`）及 `ZIMO_RUST_HOST=ts` 回退开关。Zimo 现仅运行原生 Rust Host（`packages/host-rust`），契约与 DDL 固化在 `packages/host-rust/contract/`，发布 CI 在 `win32-x64`、`darwin-arm64`、`darwin-x64`、`linux-x64` 四平台均编译并通过 Rust Clippy + 测试门禁。下文保留原提案与历史实验口径供追溯；现行架构与最新数据见 [性能交接文档](./performance-handoff.md)。

# Zimo 性能优化与 Rust 引入规格

> 2026-12-26 · 提案，待评审。适用于 P0 之后的技术选型。现行契约以 [P0 工程规格](./p0-spec.md)、[Runner 架构](./superagent-runner.md) 和协议源码为准。交付优先级沿用 [P1 清单](./p1-implementation-checklist.md)。

## 1. 决策与目标

保留 Node.js 24+、TypeScript、Pi 和 SQLite。先在现有实现中消除不必要的工作，再对可测量的本地瓶颈试验 Rust。只有原型在真实调用边界内表现更好、行为兼容且能安全回退，才考虑分发。完整 Rust Host 是独立决策。

面向本地 CLI 用户，成功意味着短命令响应快、多 Worker 运行期间仍能取消和审批、同等质量的交付消耗更少。以下目标分别验收，单项达标不能替代其他指标。

| 编号 | 用户可观察的结果 | 建议验收条件 |
|---|---|---|
| F1 | 快速查看帮助 | 参考机上新进程执行 `zimo --help` 的 P50 < 100 ms，P95 不高于基线。输出、退出码和别名一致 |
| F2 | 长任务期间能操作 CLI | 慢 Git 或遥测阻塞场景下，独立只读 RPC 在慢操作结束前返回，取消请求及时受理。并发负载下 RPC P95 不高于基线 |
| C1 | 用更少上下文交付同一批任务 | 按第 4 节计算，每个成功任务的 Worker 归一化输入 Token 降低至少 30%，成功率和首交通过率不降 |
| C2 | 本地资源可控 | 同时报告空闲内存、峰值内存、CPU 时间和吞吐量。取消、超时、崩溃恢复后无本次任务遗留的失控子进程 |
| Q1 | 自主交付可靠 | 固定回归集全部通过，越权写入、跨会话泄漏、重复执行和审批绕过均为零。记录人工介入次数和返工次数 |

100 ms 与 30% 是实验目标。Rust Host 已有 [TUI 和控制面对照数据](./performance-handoff.md#78-同一-runner-的-ts-与-rust-host-对照)。暂不更换 TUI、插件运行时、数据库或模型 SDK，不同时引入 Go、原生 Node 绑定或常驻服务。

## 2. 现有证据与局限

本地初测使用 Windows、Node.js 24.3.0 和当时工作区的 `dist`。这些数字用于确定调查方向，正式对照需重新构建并记录版本。

| 样本 | 观察值 | 可得结论 |
|---|---|---|
| 空 Node 与直接运行 CLI 入口，各 6 次 | P50 分别为 25.5、341.5 ms | 值得分解模块加载与初始化耗时。未测全局命令包装器和 TUI 就绪时间 |
| 内存 SQLite，5 万条 Session，50 次查询，9 轮中位数 | 无索引 56.77 ms，有索引 0.33 ms | 保留已有索引。不能推算磁盘写入或并发性能 |
| 内存 SQLite，5 万条事件、200 次执行 | Usage 查询中位数 0.54 ms | 暂无替换 SQLite 的依据 |
| 2026-12-24 UTC 四 Worker 实测，1 个任务 | 墙钟 115.467 s，Worker 活跃时间合计 109.604 s，原始输入合计 103,491，费用覆盖 1/4 | 优先测量上下文和 Worker 生命周期。活跃时间可能重叠，不能用两者相减估算 Host 开销 |

四 Worker 案例见 [live-4agents](../packages/evals/src/evals/live-4agents.live.eval.ts)。历史原始输入未统一缓存语义，不直接用作 C1 分母。离线缓存模拟仅验证计算逻辑。

## 3. 职责与行为约束

| 边界 | 保留的职责 | 允许试验的变化 |
|---|---|---|
| [Runner CLI](../packages/runner/src/cli/zimo.ts) 与 [Superagent](../packages/runner/src/superagent) | 命令、TUI、模型调用、工具可见性、扩展和会话 | 按命令加载、上下文选择、按需读取证据 |
| [Protocol](../packages/protocol/src/rpc-methods.ts) | 方法、参数、返回值、错误与版本 | 复用现有契约生成测试样例，避免手工维护第二份协议 |
| [Host](../packages/host-rust/src) | 唯一的派发、授权、状态迁移和恢复决策方（`v0.2.0` 起为纯 Rust Host） | 持续维护原生控制面性能与安全性 |
| [存储与检索](../packages/host-rust/src/storage.rs) 和 [记忆](./memory-system-design.md) | SQLite、FTS5（`icu_segmenter` 2.4.0）、访问范围、原始证据 | 维护固化 DDL（`packages/host-rust/contract/schema.json`）与检索一致性 |
| [Evals](../packages/evals/src/evals) | 使用同一批任务、判分器和安全断言 | 增加性能采样及双实现对照 |

### 3.1 启动与响应

- 帮助路径只做参数识别和输出。覆盖 `-h`、`--help`、`help` 与既有子命令帮助行为。全新临时用户目录下无需密钥，不启动 Worker、发起网络请求或写配置。帮助正文保持单一来源。
- 分开记录进程创建至帮助退出、交互启动至首次可输入、提交至首个可见反馈。延迟加载后复测首次实际操作，防止耗时被转移到第一次交互。
- 优先检查 [Git 验证](../packages/host/src/control/verification.ts) 和 [遥测探测](../packages/host/src/telemetry/token-optimizer.ts) 的同步调用。异步化须保留超时、输出限制、退出码和进程回收。验证失败时不得标记交付成功。
- 复用既有并行与会话策略。只读任务、独立目录可并行。同一或嵌套目录的冲突写入仍须在消耗审批前拒绝。恢复会话不等于复用存活进程。

### 3.2 上下文与交付质量

1. 固定用户原文、权限、工作区、验收条件和必要证据，逐字保留 `originalPrompt`。只裁剪可重取的派生内容。
2. 同一授权范围内相同版本的文件只附一次。优先发送路径、版本、相关片段和差异。内容变更时使旧引用失效，引用缺失时重新读取或显式报告缺口。不得跨任务共享未经授权的内容。
3. 同一任务返工时，沿用现有兼容性检查，使用 `deltaPrompt` 传递变更及证据引用。新任务、上下文不兼容或强制新建时发送独立任务所需信息。
4. 先运行确定性的本地检查，再按需回传失败摘要和证据。权限判定、审批和最终验证不得交给摘要或模型推断。保留完整证据供复核。
5. 分别对照去重、会话恢复、缓存前缀和模型路由。测 C1 时固定模型与路由。另测分级路由时按任务类型比较通过率、返工、耗时和实测费用，避免低价模型的重试掩盖总成本。

Python Bridge 用于[外部只读遥测](./token-optimizer-integration.md)。保留现有可选集成和数据来源标记。仅在测出频繁启动开销后考虑合并调用。移除遥测、漏记 Token 或把缓存读取当作零输入均不能计为节省。

## 4. 对照实验与计量

### 4.1 固定实验条件

- A 为当前可用实现，B 每次只改变一个因素。Rust 的 A 必须是已经优化过的 TS 版本。记录提交、未提交差异、构建参数、机器、系统、运行时、Worker 和模型版本、配置摘要、并发度及缓存状态。禁止把密钥、原始私有提示词写入报告。
- 从同一 fixture 快照和独立临时 `ZIMO_HOME` 开始。交替运行 A/B，分开报告首次运行与缓存预热结果。每组本地计时预热 3 次，正式采样至少 30 次，每次使用新进程。以排序后中位数和第 ⌈0.95n⌉ 项报告 P50、P95。
- F1 从父进程启动已安装的 `zimo` 到子进程退出并读完输出。另测直接执行构建入口以定位包装开销。新进程不代表文件系统冷缓存。
- 并发用 1、4 个 mock Worker 分别运行成功、慢响应、超时、取消和恢复案例。按固定间隔采集 Runner、Host、辅助进程及 Worker 的 RSS 和 CPU，分别报告控制面与整棵进程树。峰值取同一时刻的合计最大值，注明共享页可能重复计算。吞吐量按单位墙钟时间成功任务数计算。
- 真实任务至少覆盖独立修复、同任务返工、多 Worker 审查和跨会话恢复。预先固定样本、重复次数、预算和停止条件，保留失败与超时。报告配对结果和波动范围，样本不足或差异落在噪声内时保留当前实现。

### 4.2 Token 与费用

沿用 [Usage](../packages/protocol/src/usage.ts) 的字段与归一化规则。每次派发只计一次，计入失败、重试及返工。会话累计值须先按同一会话相邻快照求差，无法确定起点或计数器重置时标为未知。

```text
每成功任务输入量 = 全部 Worker 执行的 normalizedTotalInputTokens 之和 / 成功任务数
相对降幅 = 1 - B 的每成功任务输入量 / A 的每成功任务输入量
覆盖率 = 有有效测量的执行数 / 应测执行数
```

例：同一批任务两组各成功 10 个，含失败尝试的输入总量从 100 万降至 70 万，降幅为 30%。若任一组成功数为零、基线输入为零或归一化覆盖不足 100%，C1 标记为无法判定。

主模型与 Worker 分列，同时报告输出、缓存读取、缓存写入和重试。主模型数据缺失时只声明 Worker 结果。实测费用和估算费用分列，缺失值保留 `null` 及原因。只有全链路费用覆盖完整且计价条件一致时才声明实际总费用下降。

## 5. Rust 准入与退出

| 阶段 | 进入条件 | 通过条件及未通过时的处理 |
|---|---|---|
| A · TS 优化 | 已获得可复跑基线 | 分项复测 F1、F2、C1、C2、Q1。目标已满足的路径停止迁移。外部模型等待或查询计划问题在原层解决 |
| B · 单一计算原型 | 剖析能定位可重复的本地 CPU 或内存热点 | 用相同输入离线回放，覆盖空值、中英文、超大输入、截断与损坏数据。结果等价后再计入启动、序列化、复制和回收开销。收益不足则保留 TS |
| C · 进程管理试验 | 证据指向进程管理，且现有异步修复仍未解决问题 | 在隔离工作区验证启动、流式输出、超时、取消、退出竞争、父进程崩溃及恢复。Host 保留审批和派发所有权。失败时停止试验 |
| D · 完整 Host 候选 | 仍存在跨模块瓶颈，局部优化不足，分发与维护成本已评审 | 同一 Runner、同一套契约和恢复测试通过，满足下述收益与回退条件后再评审默认切换。允许长期保留 TS Host |

B、C 按测量结果选择，互不依赖。建议的原生实现准入线为预先指定的用户路径 P95 或控制面峰值 RSS 至少改善 20%，其余关键性能指标回退不超过 5%，独立复测结果一致，Q1 全部通过。门槛属于本提案，须在对照前确定，不能用纯函数微基准代替调用方结果。

R0 使用 [TUI 基准](../scripts/bench-tui.mjs) 的 `--phases` 交替测量原版与插桩版，拆分模块导入、会话库和 Host 初始化。R1 使用[控制面剖析](../scripts/profile-control.mjs)在每轮内复用进程，分别记录 Runner 与 Host 的内存、CPU 和调用栈。两者均支持 `--smoke`。剖析用于定位候选，验收仍须使用未插桩的用户路径对照。见[实测结果](./performance-handoff.md#74-r0-启动分段与-r1-持续负载)。

### 5.1 兼容性与现行状态（`v0.2.0`）

- `v0.2.0` 起已移除 `packages/host`（TypeScript Host）及 `ZIMO_RUST_HOST=ts` 回退开关。`HostClient` 在发行包中通过 `manifest.json` 预校验 `runtime/zimo-host(.exe)` 的 `schemaVersion`、`target`、`version`、`size` 和 `sha256`（失败即拒绝启动，不再回退 TS）；在源码开发态自动查找 `packages/host-rust/target/{release,debug}/zimo-host(.exe)`。
- 契约与 DDL 由 `packages/host-rust/contract/{contract.json,schema.json,pragmas.sql}` 固化，不再依赖构建期运行 Node 脚本导出 TS Host 定义。
- [stdio 契约测试](../packages/host-rust/tests/stdio-contract.test.ts) 与四套原生 Q1 评测由 `cargo test --locked`（`packages/host-rust/tests/contract.rs`）驱动，直接验证真实 Rust Host 二进制。
- Runner 自身 `runner.sqlite` 的搜索辅助模块已迁至 [packages/runner/src/superagent/search.ts](../packages/runner/src/superagent/search.ts)，ACP 二进制解析已迁至 [packages/runner/src/rpc/worker-binaries.ts](../packages/runner/src/rpc/worker-binaries.ts)。
- 发行包升级与离线回滚（Rust → Rust → Rust）见 [verify-release-upgrade.mjs](../scripts/verify-release-upgrade.mjs)；CI 对全部四个目标平台运行 Clippy、Rust 测试与打包冒烟。

## 6. 验收入口与评审结果

从仓库根目录执行现有检查。保持项目的 TypeScript ESM、Zod 契约和 Vitest 测试风格，测试靠近对应包的 `src/__tests__`，跨包场景放在 `packages/evals/src/evals`。

```powershell
pnpm build
pnpm typecheck
pnpm test
pnpm evals
node scripts/bench-usage.mjs
node scripts/bench-help.mjs
node scripts/bench-tui.mjs
node scripts/bench-tui.mjs --phases
node scripts/profile-control.mjs
node scripts/bench-rpc.mjs
node scripts/bench-resources.mjs
node scripts/bench-resources.mjs --external
```

运行 [帮助基准](../scripts/bench-help.mjs) 前确认 PATH 中的 `zimo`（Windows 使用 `zimo.cmd`）指向当前构建。脚本交替采样直接入口与已安装命令，校验帮助输出一致。当前命令不覆盖交互就绪或双 Host 对照。真实模型评测使用 `pnpm evals:live`，需另行配置对应套件、凭据、隔离工作区及费用预算。跳过的用例不得计为通过。

[TUI 基准](../scripts/bench-tui.mjs) 直接启动构建入口，用固定尺寸管道模拟终端，`--smoke` 运行一次。首屏后立即输入，看到编辑器回显后才按回车。启动至回显作为首次可输入的可观测上界。提交至用户消息卡片、提交至本机模拟回复分别计时。每轮必须正常退出，且本机服务只收到一次内容正确的请求。详见[交接文档](./performance-handoff.md#tui-首次交互)。

[四场景回放](../packages/evals/src/evals/worker-scenarios.eval.ts) 使用独立仓库、实际审批流程与 Host 调度，固定 mock 输出并估算输入。返工分别测新会话完整提示、复用完整提示、复用增量提示。结果见 `eval-reports/worker-scenarios.json` 和同名的 `-B`、`-C` 报告。按[交接文档第 7.1 节](./performance-handoff.md#71-c1-返工增量提示对照结果)交替运行，单独核对回退路径。脚本不推断真实模型质量。

[缓存对照](../packages/evals/src/evals/cache-ab-offline.eval.ts) 的 early 和 late 组固定会话策略和总输入，只改变轮次标记相对系统块的位置。分别读取 `eval-reports/prefix-early.json` 和 `prefix-late.json`，按主模型和 Worker 核对归一化输入、未缓存输入及缓存读写。模拟费用单列。

[资源基准](../scripts/bench-resources.mjs) 可用 `--smoke` 先检查 10 个组合。正式运行向 stdout 写入 JSONL，分别给出首次结果与预热后 30 次的 P50、P95。Runner 只加载 HostClient。默认在 Host 内运行 mock，`--external` 为每路启动一个 Node Worker 和一个辅助进程。控制面看 `peakMiB` 和 `cpuMs`，整树看 `treePeakMiB` 和 `treeCpuMs`。空闲时尚无 Worker，两者共用空闲值和任务吞吐。RSS 合计可能重复统计共享页。脚本核对进程退出和崩溃恢复状态，真实供应商 CLI 需另测。详见[交接文档](./performance-handoff.md)。

[F2 基准](../scripts/bench-rpc.mjs) 每轮新建隔离仓库和 mock Host，用 Git fsmonitor 模拟 150 ms 延迟。确认 Git 已进入慢操作后，通过 stdio 并发发送 4 个 `query_task`，统计从发出到全部返回的墙钟时间。传入基线构建入口即可交替采样，例如 `node scripts/bench-rpc.mjs ../zimo-base/packages/host/dist/bin/zimo-host.js`。该脚本只比较 Node Host。取消、写入互斥和延迟遥测由 [Host 回归测试](../packages/host/src/__tests__/responsiveness.test.ts) 验证。

每次评审提交一份对照表，列出场景、A/B 版本、样本数、基线、候选值、变化比例、覆盖率、失败原因、回退演练和结论。结论限定为保留 TS、继续隔离试验、允许可选发布或提请默认切换。

**待评审项**：确定 F1 参考机与发布平台、C1 真实任务集与费用上限、原生实现的收益及回退阈值。评审前继续使用现有 TS 默认实现。
