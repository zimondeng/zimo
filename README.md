<p align="center">
  <strong><a href="README.md">简体中文</a></strong> &nbsp;|&nbsp; <a href="README.en.md">English</a>
</p>

<h1 align="center">
  <img src="assets/zimo-logo.jpeg" width="400" alt="Zimo">
</h1>

<p align="center"><strong>一人轻松带领 AI 开发团队</strong></p>

<p align="center">
  <a href="LICENSE"><img alt="MIT 许可证" src="https://img.shields.io/badge/license-MIT-475569"></a>
  <img alt="开发中" src="https://img.shields.io/badge/status-in_development-475569">
  <img alt="Node.js 24 及以上" src="https://img.shields.io/badge/Node.js-24%2B-475569">
</p>

<p align="center">
  Zimo 是一个开源命令行工具，让你在一个终端会话里调度本机的 AI 编程助手。<br>
  你定目标、做关键决策、验收成果。Zimo 负责分工、交接、跟进和核对结果。
</p>

## 为什么用 Zimo

你在 AGY 里讨论好方案，复制到 Codex 里实现，再把改动和测试结果带回去审查。审查发现遗漏，你还得把问题、复现步骤和最新进度重新整理一遍。助手越多，越容易把时间花在交接上。

Zimo 让你在同一段对话里推进整件事。它根据任务和本机可用的助手安排分工，一个助手能完成的工作就交给一个。需要协作时，Zimo 会保留你的原始要求，把相关结论和证据传给下一位助手。你可以随时补充约束、查看进度或取消任务。

## 一次缺陷修复如何推进

> 恢复会话后，最后一条消息显示了两次。请先复现，再做最小修复，补一个回归测试。不要改存储格式。

假设你已配置 AGY、Codex 和 Claude Code，Zimo 可以这样安排工作。

1. **复现问题。** AGY 只读检查会话恢复流程，尝试复现重复显示，记录操作步骤和实际输出。
2. **修复并测试。** Zimo 把原始要求和复现步骤交给 Codex，让它完成修复、补上回归测试并运行相关检查。
3. **复核与返工。** Claude Code 检查改动是否覆盖复现场景，存储格式是否保持不变。如果仍有遗漏，Zimo 把具体问题和失败证据交回 Codex，再核对修复结果。
4. **由你验收。** Zimo 汇总改动、测试结果和未验证项。你据此决定是否合并。

需要审批时，相关任务会暂停，等你批准或拒绝。上面的分工只是示例，你也可以只要求调查或审查。

## 从源码开始

准备 Node.js 24+ 和 pnpm 9。要委派任务，请至少安装并登录一个本地助手（`agy`、`codex`、`claude` 或 `grok`）。
准备 Node.js 24+ 和 pnpm 8。要委派任务，请至少安装并登录一个本地助手（`agy`、`codex`、`claude` 或 `grok`）。

在 Zimo 仓库根目录打开交互式终端，运行以下命令。初始化时按向导配置协调模型和凭据，首次试用可保留当前仓库作为默认工作区。

```sh
pnpm install
pnpm build
pnpm zimo init
pnpm zimo
```

[安装与更新](docs/install.md)。
当前锁文件与工作区依赖不一致，安装时可能会更新 `pnpm-lock.yaml`。另见[安装与更新](docs/install.md)。

进入会话后，输入 `/workers` 查看可用助手。第一次可以试试这个只读任务。

> 请让一个助手只读检查这个仓库，找出 CLI 入口和对应测试，列出文件路径，并说明如何运行这些测试。

用 `/tasks` 查看进度，`/inbox` 查看通知，`/usage` 查看用量。下次启动后，用 `/sessions` 查找会话，再用 `/resume <id>` 继续。

用 `/tasks` 查看进度，`/inbox` 查看通知，`/usage` 查看用量。下次启动后，用 `/sessions` 查找会话，再用 `/resume <id>` 继续。

## 按任务选择模型

在终端输入 `/routes`，选择方案、简单执行、复杂执行、检索或评审。编辑候选模型及思考强度后按 Enter 保存。也可以直接输入下面的命令。

```text
/routes simple agy/agy-helium@xhigh agy/agy-hydrogen@xhigh grok/grok-4.7@high
/routes complex codex/gpt-6.3-astra@medium agy/agy-neon@high
/workers
```

每行会替换对应类别。默认按顺序选第一个可用候选。`/routes simple clear` 恢复默认分工。模型名需与本地 CLI 支持的 ID 一致。主脑可用 `/model` 切换，自动切换默认关闭。参见[完整配置示例](docs/model-routes.example.json)和[路由与限流规则](docs/superagent-runner.md#model-routing)。

## 核心模块

| 目录 | 职责 |
| --- | --- |
| [packages/runner](packages/runner) | 提供终端界面，管理会话，调用协调模型。 |
| [packages/host](packages/host) | 调度本地助手，检查工作区和审批权限，用 SQLite 保存任务状态。 |
| [packages/protocol](packages/protocol) | 定义 Runner 与 Host 之间的 RPC 消息、配置和助手接口。 |
| [packages/evals](packages/evals) | 运行评测场景，记录执行过程和结果。 |

## 当前阶段与边界

Zimo 仍在开发中，适合在本地仓库里试用代码审查、缺陷修复和小范围重构。

- **任务委派**只支持一层。子任务不能再创建子任务。
- **并行执行**适用于独立的只读任务。对同一工作区或嵌套工作区的写入必须依次进行。
- **协作成本**取决于任务。返工时，Zimo 可复用兼容的助手会话，只补充新发现和证据。额外审查仍会消耗时间和 Token，建议结合测试结果、返工次数和人工介入次数判断是否值得。
- **最终验收**由你负责。合并前请检查改动、测试结果和未验证项。

[会话与命令](docs/superagent-runner.md) · [开发路线图](docs/p1-implementation-checklist.md)
