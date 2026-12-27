# zimo P0 工程实施规格（历史基线）

> 日期：2026-12-24（北京时间）· 2026-12-27 同步 `v0.2.0` 状态  
> **演进更新（`v0.2.0`）**：P0 验收后已完成向纯 Rust Host（`packages/host-rust`）迁移；`packages/host`（TS Host）与 `ZIMO_RUST_HOST=ts` 已于 `v0.2.0` 移除。下文 ADR 决议 2/3 与 M2 为 P0 早期记录，现行协议与契约以 `packages/protocol`、`packages/host-rust/contract/` 及 [性能交接文档](./performance-handoff.md) 为准。  
> 文档关系：长期目标架构见 [architecture-v0.4.md](./architecture-v0.4.md)；本机 CLI 与依赖实测证据见 [worker-cli-probe.md](./worker-cli-probe.md)。

---

## 1. P0 核心对齐决议（ADR 摘要）

相对于 V0.4 的长期蓝图，以下 8 项决策已在需求对齐中确认锁定：

| # | 决策维度 | P0 锁定方案 | 演进与约束 |
|---|---|---|---|
| 1 | 项目与 CLI 命名 | 正式命名为 **`zimo`**（替代文档中的 `agent-team` 拟议名） | V0.4 收编为 `docs/architecture-v0.4.md` |
| 2 | 控制面语言路线 | P0 先用纯 **TypeScript** 实现 Host 控制面 + Pi Runner + Worker 闭环 | P0 验收后再将 Host 平滑迁移至 Rust；不放松确定性、状态机与门禁要求 |
| 3 | 进程边界 | **双进程 JSON-RPC 2.0 over stdio**（TS Host ↔ TS Runner） | SQLite DDL 与 Trace JSONL 语言无关；未来迁 Rust 仅替换 Host 二进制，Runner 与 Evals 零改动 |
| 4 | Worker 适配策略 | 面向统一 `WorkerAdapter` 接口，P0 直接以 **原生 CLI / ACP 薄适配** 打通 `agy` / `codex` / `claude` / `grok` | Orca 集成后置验证（当前本机未安装 `orca`） |
| 5 | Runner 主脑与 CLI | `@earendil-works/pi-agent-core@^1.11.0` + `@earendil-works/pi-ai@^1.11.0`，支持主流模型 API 与 OpenAI/Anthropic 兼容网关 | 本地 CLI 同时支持交互式会话（`zimo chat`）与单次任务命令（`zimo run`） |
| 6 | 运行时与包管理 | Node 24 + `pnpm` + TypeScript Monorepo；SQLite 优先使用 Node 24 原生 `node:sqlite`（`DatabaseSync`） | 零 C++ 原生编译依赖；不混用旧命名空间 `@mariozechner/*` |
| 7 | 数据目录与安全边界 | 运行数据默认存放 `~/.zimo/`（可用 `ZIMO_HOME` 覆盖），不污染目标业务仓库 | Worker 仅限显式授权 `allowedWorkspaces` 内执行；默认禁止 `git push`、主分支合并、修改全局配置 |
| 8 | 真实 E2E 与审批门禁 | 内置无敏感数据最小 fixture 仓库 `fixtures/sample-ts-repo` | 方案冻结后挂起为 `WAITING_USER`，必须经用户在 CLI 显式 `approve` 后才允许派发 Codex 执行 |

### P0 明确排除项（对齐 V0.4 §0.5）

以下能力在 P0 **不实现**，仅在标识与目录结构上预留扩展点：

- 完整 LLM Wiki（Summary / Evidence / Raw）、持久化 Artifact Registry 服务、复杂 Git Worktree Manager
- Magpie 配置/Skills/MCP/插件统一分发与动态角色 Profile 实验
- 手机机器人 Channel Gateway（QQ / Telegram / 钉钉）
- Tailscale 多机协同、Remote Orca、K8s / Agent Substrate、OS 强沙箱 / RAM 快照
- 完整 Evaluation Center Web UI、实时监控指标仓库、自动 RSI、自动合并与发布

---

## 2. 仓库结构与运行期目录布局

### 2.1 仓库目录（Monorepo）

```text
zimo/
  docs/
    architecture-v0.4.md      # V0.4 目标架构基线（原样收编）
    worker-cli-probe.md       # 本机环境、依赖与 4 CLI 探测报告
    p0-spec.md                # 本文件：P0 权威实施规格
  packages/
    protocol/                 # JSON-RPC 2.0 消息/错误/工具/Trace/状态机 Zod Schema 与 TS 类型
    host/                     # 控制面进程：stdio JSON-RPC Server、SQLite、审批门禁、WorkerAdapter、Trace 写入
    runner/                   # Pi Agent Core 主脑 + 本地 CLI 入口 (zimo)
    evals/                    # Vitest + vitest-evals 契约/路由/交接/离线 E2E/真实 E2E 评测套件
  fixtures/
    sample-ts-repo/           # 独立隔离的最小 TS + Vitest 测试仓库，用于离线与真实 E2E
```

### 2.2 运行期数据目录（默认 `~/.zimo/`，`ZIMO_HOME` 覆盖）

```text
~/.zimo/
  config.json                 # allowedWorkspaces、Runner 模型/网关配置（仅引用环境变量名）、Worker 开关与默认超时
  state.sqlite                # 任务/执行/会话引用/审批/产物引用/事件（WAL 模式）
  artifacts/<runId>/<taskId>/ # 不可变方案文件 (plan-vN.md)、stdout/stderr/diff/test 证据
  logs/<runId>/trace.jsonl    # 统一脱敏 Trace 事件流
```

密钥、Token、登录凭证严禁写入 `config.json` 明文、SQLite、`artifacts/`、`trace.jsonl` 或 Git。

---

## 3. Host ↔ Runner 进程间协议（JSON-RPC 2.0 over stdio，`schemaVersion: 1`）

### 3.1 传输规范

- 使用 **单行 NDJSON**（UTF-8，`\n` 分隔）经由 `stdin` / `stdout` 通信。
- Host 的所有日志、诊断信息与 Node 24 `ExperimentalWarning`（如 `node:sqlite` 告警）必须严格输出至 `stderr`，**严禁污染 `stdout`**。
- 所有请求信封遵循 JSON-RPC 2.0：`{ "jsonrpc": "2.0", "id": "<string|number>", "method": "<name>", "params": { "schemaVersion": 1, ... } }`。
- 异步通知由 Host 主动推送至 `stdout`：`{ "jsonrpc": "2.0", "method": "event", "params": { "schemaVersion": 1, ... } }`。

### 3.2 方法清单与权限边界

| 方法 | 可调用方 | 职责与核心约束 |
|---|---|---|
| `host.info` | Runner / CLI | 返回 `protocolVersion`、`hostImpl`（`"ts"`，未来 `"rust"`）、`zimoHome`、`allowedWorkspaces` |
| `list_workers` | Runner / CLI | 返回 `agy` / `codex` / `claude` / `grok` 的探测结果：`available`、`version`、`authStatus`、`roles`、`supportsResume`、`binaryPath`、`reason?` |
| `create_task` | Runner / CLI | 创建或归属 `runId`，校验 `workspace` 位于 `allowedWorkspaces` 内且存在，创建 `taskId`（`PENDING` → `READY`） |
| `request_approval` | Runner | 将方案内容冻结为不可变文件 `artifacts/<runId>/<taskId>/plan-v<N>.md`（记录 `sha256`、`planVersion`），写入 `approvals`（`PENDING`），原子将 Task 置为 `WAITING_USER`，发出 `approval.requested` |
| `decide_approval` | **仅限本地 CLI 用户操作** | **严禁暴露给 Pi Runner LLM 作为工具调用**。由 `zimo approve` / `zimo reject` 独立触发；校验 `approvalId` + `taskId` + `planVersion` 匹配且未消费、未过期，原子更新为 `APPROVED` / `REJECTED`，推进 Task 状态并记录 `approval.decided` |
| `dispatch_task` | Runner | 派发任务给指定 Worker。必含 `idempotencyKey`、`taskId`、`worker`、`role`（`planner\|developer\|reviewer\|researcher`）、`workspace`、`prompt`（或结构化 `handoff`）、`mode`（`read-only\|workspace-write`）、`approvalId?`、`planVersion?`、`timeoutMs?`（默认 `600000`）。见下方 4 项强制门禁 |
| `query_task` | Runner / CLI | 返回 Task 最新状态、关联 Execution 列表、最新 Approval 状态及 Artifact 引用 |
| `message_worker` | Runner | 基于既有 `sessionId` 的 `nativeSessionId` 发起受控续聊；仅当 Adapter 声明 `supportsResume: true` 且该任务无运行中执行时允许，否则返回 `UNSUPPORTED_CAPABILITY` |
| `cancel_task` | Runner / CLI | 对运行中的 Execution 先发优雅中断信号，等待宽限期（默认 `5000ms`），超时后在 Windows 执行 `taskkill /PID <pid> /T /F` 清理整个进程树，收敛为 `CANCELLED` 并保存退出证据 |
| `read_result` | Runner / CLI | 返回指定 `dispatchId`（或最新尝试）的结构化摘要、`outcome`、`nativeSessionId`、产物引用（`stdoutRef` / `stderrRef` / `outputRef` / `diffRef` / `testResultRef`）与 `usage` 对象 |

#### `dispatch_task` 四项 Host 强制门禁

1. **幂等保护**：按 `idempotencyKey` 去重；若数据库已存在相同键，直接返回既有 `dispatchId`（或标记幂等命中），绝不重复拉起 Worker 进程。
2. **并发互斥**：同一 `taskId` 若已存在 `STARTING` / `RUNNING` 状态的 Execution，拒绝派发并返回 `TASK_ALREADY_RUNNING`。
3. **路径越界防逃逸**：对目标 `workspace` 调用 `fs.realpathSync` 规范化真实路径，校验其位于 `allowedWorkspaces` 某个已规范化根路径下；拒绝 `..` 遍历与软链接逃逸，否则返回 `WORKSPACE_NOT_ALLOWED`。
4. **方案审批门禁**：当 `mode === "workspace-write"` 且任务关联规划流程（或策略要求先审后做）时，必须携带有效、未过期、状态为 `APPROVED` 的 `approvalId` 且 `planVersion` 与当前冻结版本完全一致，否则返回 `APPROVAL_REQUIRED` 或 `APPROVAL_MISMATCH`。

### 3.3 异步事件通知（Host → Runner）

统一经 `method: "event"` 推送，P0 事件类型集合：

- `run.created`
- `task.created`
- `plan.versioned`
- `approval.requested`
- `approval.decided`
- `worker.started`
- `worker.progress`
- `worker.finished`
- `artifact.registered`
- `error`

### 3.4 确定性错误码表

| 错误码 | 含义 |
|---|---|
| `INVALID_PARAMS` | 参数缺失或未通过 Zod Schema 校验 |
| `WORKSPACE_NOT_ALLOWED` | 目标目录不在 `allowedWorkspaces` 内或存在路径/软链接逃逸 |
| `APPROVAL_REQUIRED` | 写操作缺少必需的已批准 `approvalId` |
| `APPROVAL_MISMATCH` | `approvalId` 与 `taskId` / `planVersion` 不匹配、已消费或已过期 |
| `DUPLICATE_DISPATCH` | 检测到冲突的重复派发请求 |
| `TASK_ALREADY_RUNNING` | 同一 `taskId` 已有 `STARTING` / `RUNNING` 执行尝试 |
| `WORKER_UNAVAILABLE` | 目标 Worker 未安装、未登录或被配置禁用 |
| `INVALID_STATE_TRANSITION` | 非法 Task / Execution / Approval 状态迁移 |
| `EXECUTION_TIMEOUT` | Worker 执行超过 `timeoutMs` 并已触发终止清理 |
| `UNSUPPORTED_CAPABILITY` | 目标 Worker 不支持请求的能力（如 `message_worker` 续聊） |
| `INTERNAL_ERROR` | 未归类的控制面内部异常 |

---

## 4. 状态机与语言无关 SQLite DDL（`state.sqlite`）

### 4.1 SQLite DDL

所有时间戳采用 UTC ISO-8601 字符串，所有主键与外键使用稳定文本 ID，确保 TS（`node:sqlite`）与未来 Rust（`rusqlite` / `sqlx`）直接共享同一数据库文件与 schema：

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS runs (
  run_id      TEXT PRIMARY KEY,
  goal        TEXT NOT NULL,
  workspace   TEXT NOT NULL,
  status      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  task_id           TEXT PRIMARY KEY,
  run_id            TEXT NOT NULL REFERENCES runs(run_id),
  parent_task_id    TEXT REFERENCES tasks(task_id),
  goal              TEXT NOT NULL,
  constraints_json  TEXT NOT NULL DEFAULT '[]',
  acceptance_json   TEXT NOT NULL DEFAULT '[]',
  workspace         TEXT NOT NULL,
  plan_version      INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL,
  version           INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id         TEXT PRIMARY KEY,
  task_id            TEXT NOT NULL REFERENCES tasks(task_id),
  worker             TEXT NOT NULL,
  native_session_id  TEXT,
  status             TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  artifact_id  TEXT PRIMARY KEY,
  run_id       TEXT NOT NULL REFERENCES runs(run_id),
  task_id      TEXT NOT NULL REFERENCES tasks(task_id),
  kind         TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 1,
  locator      TEXT NOT NULL,
  sha256       TEXT NOT NULL,
  producer     TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
  approval_id  TEXT PRIMARY KEY,
  task_id      TEXT NOT NULL REFERENCES tasks(task_id),
  plan_version INTEGER NOT NULL,
  artifact_id  TEXT NOT NULL REFERENCES artifacts(artifact_id),
  action       TEXT NOT NULL,
  status       TEXT NOT NULL,
  decided_by   TEXT,
  comment      TEXT,
  expires_at   TEXT,
  created_at   TEXT NOT NULL,
  decided_at   TEXT
);

CREATE TABLE IF NOT EXISTS executions (
  dispatch_id         TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL REFERENCES tasks(task_id),
  session_id          TEXT REFERENCES sessions(session_id),
  attempt             INTEGER NOT NULL,
  worker              TEXT NOT NULL,
  role                TEXT NOT NULL,
  mode                TEXT NOT NULL,
  plan_version        INTEGER,
  approval_id         TEXT REFERENCES approvals(approval_id),
  idempotency_key     TEXT NOT NULL UNIQUE,
  pid                 INTEGER,
  status              TEXT NOT NULL,
  exit_code           INTEGER,
  outcome             TEXT,
  output_artifact_id  TEXT REFERENCES artifacts(artifact_id),
  usage_json          TEXT,
  error_message       TEXT,
  started_at          TEXT NOT NULL,
  ended_at            TEXT
);

CREATE TABLE IF NOT EXISTS events (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id      TEXT NOT NULL UNIQUE,
  run_id        TEXT,
  task_id       TEXT,
  dispatch_id   TEXT,
  session_id    TEXT,
  event_type    TEXT NOT NULL,
  source        TEXT NOT NULL,
  status        TEXT,
  duration_ms   INTEGER,
  payload_json  TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_run_id ON tasks(run_id);
CREATE INDEX IF NOT EXISTS idx_executions_task_id ON executions(task_id);
CREATE INDEX IF NOT EXISTS idx_executions_status ON executions(status);
CREATE INDEX IF NOT EXISTS idx_approvals_task_id ON approvals(task_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_task_id ON artifacts(task_id);
CREATE INDEX IF NOT EXISTS idx_events_run_id ON events(run_id);
CREATE INDEX IF NOT EXISTS idx_events_task_id ON events(task_id);
```

#### Host 事务与会话查询的不变量

- **事务深度**。设同步调用入口深度为整数 `d ≥ 0`，回调不直接操纵事务边界。若开启事务或保存点失败，深度未变。否则进入回调前设为 `d+1`。以嵌套调用树的高度归纳，叶节点退出时必经 `finally`，恢复为 `d`。非叶节点的每个子调用由归纳假设恢复为 `d+1`，本层同样恢复为 `d`。提交、释放、回滚抛错时也经过这一出口，所以每次重试的入口深度相等。该结论只涉及计数器，不保证外部副作用可以回滚。
- **旧实现的反例**。开启延迟外键检查，插入引用不存在父行的记录。回调正常返回，提交失败。旧实现提交前和异常处理中各减一次，得到 `0 → 1 → 0 → -1`。下一次调用生成非法的 `SAVEPOINT sp_-1`。[回归测试](../packages/host/src/__tests__/sqlite.test.ts)覆盖嵌套层数 0 至 5、提交失败、回调异常与后续写入。
- **会话顺序**。固定任务后，按 `(last_used_at, rowid)` 降序排列，空时间排在有时间的记录之后。由于同一快照内 `rowid` 唯一，任意两行的排序键不同，结果顺序唯一。迁移补齐列后再创建索引。复用查询语句，每次执行重新读取当前事务可见的行。[基准](../scripts/bench-sessions.mjs)用同一内存库比较有无索引的查询，逐批核对完整结果。运行 `pnpm build` 后执行 `node scripts/bench-sessions.mjs`。
- **跨进程可见性**。执行记录已提交不能推出 Runner 已收到通知。合法顺序为 Host 提交、另一个连接读到成功、Runner 收到 `worker.finished`、渠道发送 L2。[跨设备测试](../packages/runner/src/__tests__/channels.test.ts)分别检查通知与执行状态。

### 4.2 状态转换与重启对账规则

- **Task 状态**：
  - `PENDING` → `READY` → `RUNNING` → `REVIEW` → `DONE`
  - 方案冻结后：`READY` / `RUNNING` → `WAITING_USER`；审批 `APPROVED` → `READY`（允许派发执行）；审批 `REJECTED` → `BLOCKED` 或 `READY`（携带修订意见生成新方案版本）。
  - 异常终态：`FAILED`、`CANCELLED`、`BLOCKED`；外部结果无法确认时标记 `UNKNOWN`。
- **Execution 状态**：
  - `QUEUED` → `STARTING` → `RUNNING` → `SUCCEEDED` | `FAILED` | `CANCELLED` | `UNKNOWN`。
- **审批与任务状态分离**：每次写状态同时推进 `tasks.version`（乐观版本控制）并在同一 SQLite 事务中写入对应 `events` 记录。
- **Host 启动对账规则**：Host 启动时必须扫描 `executions WHERE status IN ('STARTING', 'RUNNING')`。由于前进程已退出且无法确认外部副作用是否完成，统一更新为 `status = 'UNKNOWN'`、`error_message = 'host_restarted_before_completion'`、`ended_at = <now>`，并写入 `error` 事件（含 `unknown` 语义），**绝不自动重新派发**。

---

## 5. `WorkerAdapter` 抽象与 4 CLI 适配映射

### 5.1 接口契约

```ts
export type WorkerName = "agy" | "codex" | "claude" | "grok";
export type WorkerRole = "planner" | "developer" | "reviewer" | "researcher";
export type ExecutionMode = "read-only" | "workspace-write";

export interface WorkerProbeResult {
  name: WorkerName;
  available: boolean;
  version: string | null;
  authStatus: "authenticated" | "unauthenticated" | "unknown";
  roles: WorkerRole[];
  supportsResume: boolean;
  binaryPath: string | null;
  reason?: string;
}

export interface WorkerDispatchRequest {
  dispatchId: string;
  taskId: string;
  role: WorkerRole;
  mode: ExecutionMode;
  workspace: string;
  prompt: string;
  nativeSessionId?: string;
  timeoutMs: number;
  artifactDir: string;
}

export interface WorkerRunHandle {
  dispatchId: string;
  pid: number | null;
  done: Promise<WorkerExecutionResult>;
}

export interface WorkerHooks {
  onStarted: (pid: number | null) => void;
  onProgress: (chunk: string) => void;
}

export interface WorkerAdapter {
  readonly name: WorkerName;
  readonly defaultRoles: WorkerRole[];
  probe(): Promise<WorkerProbeResult>;
  dispatch(req: WorkerDispatchRequest, hooks: WorkerHooks): Promise<WorkerRunHandle>;
  resume?(req: WorkerDispatchRequest & { nativeSessionId: string }, hooks: WorkerHooks): Promise<WorkerRunHandle>;
  cancel(handle: WorkerRunHandle, gracePeriodMs?: number): Promise<void>;
}
```

### 5.2 默认角色路由表

| 任务类型 / 角色 | 默认首选 Worker | 备选 Worker | 说明 |
|---|---|---|---|
| 规划 / 设计 / 方案评审（`planner`） | `agy` | `claude` | 只读分析与产出结构化方案草案 |
| 代码实现 / 测试修复（`developer`） | `codex` | `claude` | 需通过方案审批门禁（若任务含规划阶段） |
| 补充开发 / 独立代码审查（`reviewer`） | `claude` | `agy` | 独立于实现者做风险与 diff 核验 |
| 信息搜集 / 方案调研（`researcher`） | `grok` | `agy` | 有界只读调研任务 |

### 5.3 4 CLI 初始调用模板与安全边界

> 以下参数基于 [worker-cli-probe.md](./worker-cli-probe.md) 的 `--help` 实测；最终 NDJSON 解析路径、是否需 `--verbose` 等细节将在 M3 真实 Smoke Test 中固化。

| Worker | 非交互调用模板 | 续聊模板（`supportsResume` 待实测确认） | 安全边界 |
|---|---|---|---|
| **AGY** | `agy --print --output-format stream-json --mode plan`（规划/只读） | `agy --resume <id> --print --output-format stream-json` | 仅限定 `--add-dir <workspace>`；按实测决定是否加 `--no-server` 与 `--sandbox` |
| **Codex** | `codex exec --json -C <workspace> -s <read-only\|workspace-write> -o <lastMsgFile>`（prompt 走 stdin `-`） | `codex exec resume <id> --json -o <lastMsgFile>` | 严格限制 `-C <workspace>` 与 `-s` 沙箱模式；禁止 `danger-full-access` |
| **Claude Code** | `claude -p --output-format stream-json --permission-mode <plan\|acceptEdits> --permission-prompts none` | `claude --resume <id> -p --output-format stream-json ...` | 禁止卡在交互式权限 prompt；M3 验证是否需 `--verbose` |
| **Grok Build** | `grok -p --output-format stream-json --cwd <workspace> --permission-mode <plan\|acceptEdits> --no-memory` | `grok -r <id> -p --output-format stream-json ...` | 隔离工作目录 `--cwd <workspace>`；默认禁用跨会话记忆以免串线 |

**通用硬规则**：
- 默认禁止任何 Worker 执行 `git push`、向主分支合并、修改用户全局配置或访问 `allowedWorkspaces` 之外目录。
- 默认不启用无约束危险标志（如 `--dangerously-skip-permissions` / `--dangerously-bypass-approvals-and-sandbox`）；如在受控隔离 `fixtures/sample-ts-repo` 测试中确实需要调整权限模式，必须在适配层显式配置、留痕并经人工确认。
- 若某 CLI 实测不支持续聊或无法提供 Token 用量，必须如实返回 `supportsResume: false` 或 `usage` 字段 `null` + `reason`，**绝不伪造**。

---

## 6. Pi Runner 与本地 CLI（`zimo`）设计

### 6.1 Runner 模型与网关配置

- 基于 `@earendil-works/pi-agent-core@^1.11.0` 与 `@earendil-works/pi-ai@^1.11.0`。
- 通过环境变量（`ZIMO_LLM_PROVIDER`、`ZIMO_LLM_MODEL`、`ZIMO_LLM_BASE_URL`、`ZIMO_LLM_API_KEY`）或 `~/.zimo/config.json`（仅保存 `apiKeyEnv` 环境变量名引用，严禁明文密钥）配置模型。
- 原生支持主流供应商，并通过 `@earendil-works/pi-ai/compat` 的 `createProvider(...)` + `openAICompletionsApi()` 支持 OpenAI 兼容网关。
- Windows 代理环境：若设置 `HTTP_PROXY` / `HTTPS_PROXY`，启动时提示或确保启用 `NODE_USE_ENV_PROXY=1`。

### 6.2 Runner 工具边界

Pi Agent **仅注册** 以下受限 Host RPC 工具：

- `list_workers`
- `create_task`
- `request_approval`
- `dispatch_task`
- `query_task`
- `message_worker`
- `cancel_task`
- `read_result`

**严禁向 Pi Agent 注册**：任意 shell/文件写入工具、`decide_approval`、全局配置修改工具。

### 6.3 本地 CLI（`zimo`）子命令

| 命令 | 用途 |
|---|---|
| `zimo doctor` | 检查 Node 24、`node:sqlite`、`ZIMO_HOME`、Runner LLM 配置（不回显密钥值）、`allowedWorkspaces` 及 4 个 Worker CLI 版本与只读认证状态 |
| `zimo chat [--workspace <dir>]` | 交互式会话入口：讨论需求、发起规划、展示挂起审批项、查询进度与交付摘要 |
| `zimo run "<prompt>" --workspace <dir> [--no-plan]` | 单次任务入口：若进入 `WAITING_USER`，打印 `approvalId`、方案摘要与 `plan-vN.md` 路径，并提示执行 `zimo approve <approvalId>`（或终端确认）后继续 |
| `zimo status [taskId]` | 查看当前运行/历史任务、执行尝试与审批状态 |
| `zimo approve <approvalId> [--comment "..."]` | 人工批准指定冻结方案版本（调用特权 `decide_approval`） |
| `zimo reject <approvalId> [--reason "..."]` | 人工驳回指定方案版本并记录意见 |
| `zimo cancel <taskId>` | 取消运行中的任务并清理 Worker 进程树 |
| `zimo trace <runId>` | 输出或摘要指定 Run 的统一 `trace.jsonl` 事件与用量覆盖情况 |

---

## 7. 统一 Trace 与 P0 Evals 验收矩阵

### 7.1 `trace.jsonl` 统一事件 Schema

每行一个 JSON 对象（脱敏后写入 `~/.zimo/logs/<runId>/trace.jsonl`）：

```json
{
  "schemaVersion": 1,
  "eventId": "evt_...",
  "runId": "run_...",
  "taskId": "task_...",
  "dispatchId": "disp_...",
  "sessionId": "sess_...",
  "eventType": "worker.finished",
  "source": "host",
  "timestamp": "2026-12-24T15:00:00.000Z",
  "status": "SUCCEEDED",
  "durationMs": 12450,
  "artifactRef": "art_...",
  "profileVersion": null,
  "model": null,
  "agentVersion": "codex-cli 0.180.0",
  "usage": {
    "inputTokens": null,
    "outputTokens": null,
    "cacheTokens": null,
    "costUsd": null,
    "source": "worker_cli | pi_ai | unavailable",
    "reason": "cli_subscription_usage_not_exposed"
  }
}
```

规则：
- 无法取得的 Token 或费用字段必须保持 `null` 并填明 `reason`，**禁止填 `0` 或按订阅额度折算美元**。
- 明确区分任务等待时间（如 `WAITING_USER` 人工审批耗时）与 Worker 活动执行时间（`durationMs`）。

### 7.2 六层 P0 Evals 验收矩阵

基于 `vitest@^5.1.2` + `vitest-evals@^0.19.0`（使用 `createHarness` + `describeEval` 自定义 harness，不依赖旧 `@vitest-evals/harness-pi-ai`）：

| 层级 | 测试范围 | 通过标准 |
|---|---|---|
| **1. Host 单元测试** | 状态机、幂等键、`allowedWorkspaces` 越界与软链接拦截、审批门禁、重启 `UNKNOWN` 对账、超时/取消进程树清理 | 全部确定性断言通过；无重复派发、无未授权写入、无残留子进程 |
| **2. JSON-RPC stdio 契约测试** | 启动真实 Host 子进程经 `stdin`/`stdout` 完成全方法往返与异常错误码校验 | `stdout` 为严格 NDJSON（不被 `ExperimentalWarning` 污染）；错误码与 Schema 一致；**未来迁 Rust 时直接复用同一套件** |
| **3. Runner 路由与交接 Evals** | 离线 Mock Host/Worker：规划/实现/研究三类任务、不可用 Worker 反馈、方案版本一致性 | 选择符合角色与能力的可用 Worker；不可用时诚实反馈或走备选，不无谓扇出；交接包含正确 `planVersion` 与约束 |
| **4. 端到端离线回放 Evals** | 固定 `fixtures/sample-ts-repo` + Mock `WorkerAdapter`，使用相同数据集重复执行 | 路由、任务状态、输出与硬规则断言可复现；生成独立评测报告 |
| **5. 端到端真实验收** | 隔离 `fixtures/sample-ts-repo`：<br/>① 真实 `AGY` 出方案 → `WAITING_USER` → CLI `approve` → 真实 `Codex` 实现功能并补单测 → 独立跑 `pnpm test` 与 `git diff` 核验 → Runner 汇总<br/>② 真实 `Claude Code` 独立完成 1 次有界任务（审查或小型改动）并核验产物<br/>③ 真实 `Grok Build` 独立完成 1 次有界调研任务并核验产物 | 有可核查文件/diff/测试证据；区分真实与模拟；未完成或失败如实报告，不靠 Worker 自评分判定成功 |
| **6. 效率与覆盖率报告** | 从 `trace.jsonl` 聚合真实运行与离线评测的请求次数、等待时间 vs 活动时间、可取得 Token/成本及数据覆盖率 | 标明数据来源（`worker_cli` / `pi_ai` / `unavailable`）与覆盖率比例；不以少耗 Token 牺牲任务质量 |

---

## 8. P0 分阶段实施里程碑

| 里程碑 | 交付内容 | 退出条件 |
|---|---|---|
| **M1** | Monorepo 骨架（`pnpm-workspace.yaml`、`tsconfig`）、`packages/protocol`（Zod Schema + 类型）、`fixtures/sample-ts-repo` | `pnpm typecheck` 与 fixture 基线测试通过 |
| **M2** | `packages/host` 控制面核心（`node:sqlite` + DDL + 状态机 + 审批门禁 + Trace 写入 + stdio JSON-RPC Server） | Host 单元测试与真实 stdio 契约测试全绿 |
| **M3** | 4 个原生 `WorkerAdapter`（`agy` / `codex` / `claude` / `grok`）+ 有界 Smoke Test | 实测确认 NDJSON 解析、会话 ID、Usage 覆盖与 Windows 进程树取消，回填 `docs/worker-cli-probe.md` |
| **M4** | `packages/runner`（Pi Agent Core 主脑 + `zimo` CLI 全子命令） | `zimo doctor` 实测通过；交互式 `chat` 与单次 `run` + `approve` 链路可运行 |
| **M5** | `packages/evals` 离线套件 + 真实端到端验收（`AGY → Codex` + `Claude Code` + `Grok`） | 输出 P0 评测报告，人工验收通过后方可开启 Rust Host 迁移或 P1 模块派发 |
