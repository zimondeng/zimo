# zimo 接入 Pi Roam 指南与验证记录

> 日期：2026-12-25（北京时间）  
> 插件包：[plugins/pi-roam-zimo/](../plugins/pi-roam-zimo/)（插件名 `zimo.orchestrator`，版本 `0.1.0`）  
> 目标运行时：Pi Roam `1.10.0`（Windows build `202612211633`，内置 Node `v26.15.1`、`esbuild@0.28.2`、`pi-env@1.10.0`）

---

## 1. 集成架构

`plugins/pi-roam-zimo` 独立于 `zimo` 的 Node 24 pnpm 工作区（不加入 `pnpm-workspace.yaml`），无任何外部运行时依赖（`@earendil-works/pi-roam` 仅列在 `peerDependencies` 与 `devDependencies`），确保 `zimo` 主仓库保持纯 Node 24 零冲突，同时符合 `pi-roam plugin check` 规则与 `npm install --ignore-scripts` 约束。

```mermaid
flowchart LR
    U["用户（浏览器 / 桌面 / 远程漫游）"] <--> PR["Pi Roam 1.10.0 (port 8799)<br/>Web UI + Durable Agent"]
    PR <--> ZW["worker.ts (thingTools)<br/>8 个安全工具 + make（无审批工具）"]
    PR <--> ZU["web.tsx (thingPage)<br/>ACP Workers / Approvals / Tasks / Trace / Evals"]
    ZW <--> ZS["server.ts + own.server.ts<br/>ZimoHostBridge (纯 Node 内置模块)"]
    ZU <--> ZS
    ZS <-->|"NDJSON JSON-RPC 2.0 (stdio, schemaVersion: 1)"| H["zimo-host<br/>SQLite / 审批门禁 / Trace"]
    H <-->|"ACP v1"| W["agy · codex · claude · grok"]
```

未来 `zimo-host` 迁移至 Rust 后，只需将 `hostEntryPath` / `ZIMO_HOST_ENTRY` 指向新的宿主二进制，本插件无需改动。

---

## 2. 权限边界与纵深防御

| Tick | 最低角色 | 覆盖成员 | 宿主进程权限 |
|---|---|---|---|
| `read` | `viewer` | `settings`, `getSnapshot`, `listWorkers`, `queryTask`, `readResult`, `readPlan`, `readTrace`, `readEvalReports` | 非特权常驻 `zimo-host`（无 `--privileged-cli`） |
| `operate` | `participant`（Agent 可用） | `createTask`, `requestApproval`, `dispatchTask`, `messageWorker`, `cancelTask` | 非特权常驻 `zimo-host`（无 `--privileged-cli`） |
| `approve` | `editor`（**仅限人工 UI**） | `decideApproval`, `updateSettings` | 仅在 `decideApproval` 内临时启动一次性 `--privileged-cli` 子进程，调用结束立即关闭 |

额外安全约束：

- `worker.ts` 仅注册 8 个安全编排工具（`list-workers`, `create-task`, `request-approval`, `dispatch-task`, `query-task`, `message-worker`, `cancel-task`, `read-result`）以及 `make`；**严禁注册 `decide-approval` 与 `update-settings`**。
- `server.ts` 的 `decideApproval` 额外执行 `requireHumanDecidedBy(caller)`：即使 Agent 拥有工作区 `editor` 角色，也无法绕过人工审批。
- `own.server.ts` 对 `readPlan` 与 `readTrace` 执行 `fs.realpathSync` 路径包含校验（Windows 大小写不敏感），防止越界读取 `<zimoHome>/artifacts/` 或 `<zimoHome>/logs/` 之外的文件；并通过 Chord `self.open(...)` 引用计数与 `deleted` 钩子自动回收 `zimo-host` 子进程。

---

## 3. 文件清单

- [package.json](../plugins/pi-roam-zimo/package.json) / [plugin.json](../plugins/pi-roam-zimo/plugin.json) / [tsconfig.json](../plugins/pi-roam-zimo/tsconfig.json) / [biome.json](../plugins/pi-roam-zimo/biome.json)
- [plugin.ts](../plugins/pi-roam-zimo/plugin.ts) / [messages.ts](../plugins/pi-roam-zimo/messages.ts) / [contract.ts](../plugins/pi-roam-zimo/contract.ts)
- [own.server.ts](../plugins/pi-roam-zimo/own.server.ts)（纯 Node 内置 NDJSON stdio 桥接器、Trace 聚合、Eval 读取、路径校验）
- [server.ts](../plugins/pi-roam-zimo/server.ts)（`thingServer`、`thingValue` 设置持久化、`self.open` 生命周期管理）
- [worker.ts](../plugins/pi-roam-zimo/worker.ts)（`thingTools` 注册 8 个安全工具 + `make`）
- [web.tsx](../plugins/pi-roam-zimo/web.tsx)（Elanor React 仪表盘与设置页）
- [test/host-bridge.test.ts](../plugins/pi-roam-zimo/test/host-bridge.test.ts) / [test/server.test.ts](../plugins/pi-roam-zimo/test/server.test.ts)

---

## 4. Windows 安装、校验与日常命令

### 4.1 首次安装（已完成）

```powershell
# 如需走本地代理
$env:HTTP_PROXY = 'http://127.0.0.1:10808'
$env:HTTPS_PROXY = 'http://127.0.0.1:10808'
[System.Net.WebRequest]::DefaultWebProxy = New-Object System.Net.WebProxy('http://127.0.0.1:10808')

irm https://pi.dev/roam/install.ps1 | iex
```

安装位置：`%LOCALAPPDATA%\Pi\install\bin\pi-roam.cmd`（自带独立 Node `v26.15.1`，不影响系统 Node 24）。

### 4.2 静态校验与测试

```powershell
$piRoam = "$env:LOCALAPPDATA\Pi\install\bin\pi-roam.cmd"
& $piRoam plugin check e:\work_space\zimo\plugins\pi-roam-zimo

# 在 plugins/pi-roam-zimo 下使用 Pi Roam 内置 Node 26 运行测试
$node26 = "$env:LOCALAPPDATA\Pi\install\pi-roam\202612211633\node\bin\node.exe"
Push-Location e:\work_space\zimo\plugins\pi-roam-zimo
& $node26 --disable-warning=ExperimentalWarning --import @earendil-works/pi-roam/v1/testing/register --test --test-timeout=30000 "test/*.test.ts"
Pop-Location
```

### 4.3 启动、挂载与热更新

```powershell
$env:ZIMO_HOST_ENTRY = 'e:\work_space\zimo\packages\host\dist\bin\zimo-host.js'
$env:ZIMO_EVAL_REPORTS_DIR = 'e:\work_space\zimo\eval-reports'
$piRoam = "$env:LOCALAPPDATA\Pi\install\bin\pi-roam.cmd"

# 前台运行（或直接运行 `& $piRoam` 后台启动，在终端获取本机私有 owner 登录链接，切勿外泄）
& $piRoam server

# 安装 / 热更新 / 查看状态
& $piRoam plugin install e:\work_space\zimo\plugins\pi-roam-zimo --yes
& $piRoam apply
& $piRoam plugin list --json
& $piRoam status
& $piRoam stop
```

> 说明：在 Pi Roam Web UI（默认 `http://127.0.0.1:8799`）创建 **Zimo Hub** 后，可在 Hub Settings 中按需覆盖 `zimoHome`、`hostEntryPath`、`allowedWorkspaces`、`evalReportsDir` 和 `mockWorkers`。因 Pi Roam 插件打包不允许使用 `import.meta.url` / `__dirname`，`own.server.ts` 按以下顺序解析 `zimo-host`：`settings.hostEntryPath` → `ZIMO_HOST_ENTRY` → `process.cwd()/packages/host/dist/bin/zimo-host.js`。

---

## 5. 实测验证结果（2026-12-25）

| 验证项 | 结果 |
|---|---|
| `pi-roam plugin check plugins/pi-roam-zimo` | PASS — `no findings`（exit 0） |
| Node `v26.15.1` 插件测试（`test/host-bridge.test.ts` + `test/server.test.ts`） | PASS — **4/4**（1.76s，覆盖完整审批/门禁/Trace/Eval/Tick/`KindTools`/Agent 拒审） |
| `pi-roam plugin install` + `pi-roam apply`（真实 esbuild 打包 `server.ts` / `worker.ts` / `web.tsx`） | PASS — `server reloaded`、`web reloaded`、`applied`（exit 0） |
| `pi-roam plugin list --json` | `zimo.orchestrator`：`origin: "yours"`, `switch.on: true`, `state: "loaded"` |
| `pi-roam status` | `running`，`port: 8799`，`version: 1.10.0`，无报错插件 |

### Windows 上游 Alpha 说明（`ERNDL-1059`）

- 安装与运行期间 Pi Roam 官方输出 Windows 已知限制：`pi.ssh.access` 报告 SSH hosts 暂不支持；强制停止会立即终止进程；内置密钥库以未加密形式保存在数据目录旁并依赖 Windows 用户目录权限保护。
- 以上均为 Pi Roam 上游 Windows alpha 限制，不影响本地 `zimo.orchestrator` 插件挂载与调度 4 个 ACP Agent。
