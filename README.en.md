<p align="center">
  <a href="README.md">简体中文</a> &nbsp;|&nbsp; <strong><a href="README.en.md">English</a></strong>
</p>

<h1 align="center">
  <img src="assets/zimo-logo.jpeg" width="400" alt="Zimo">
</h1>

<p align="center"><strong>Lead an AI dev team with less coordination.</strong></p>

<p align="center">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-475569"></a>
  <img alt="In development" src="https://img.shields.io/badge/status-in_development-475569">
  <img alt="Node.js 24 or later" src="https://img.shields.io/badge/Node.js-24%2B-475569">
</p>

<p align="center">
  Zimo is an open-source CLI that coordinates local AI coding agents in one terminal conversation.<br>
  You set the goal, make key decisions, and sign off. Zimo assigns work, manages handoffs, and checks the results.
</p>

## Why Zimo

You work out a plan in AGY, paste it into Codex, then take the diff and test results back for review. If the reviewer spots a gap, you have to pull together the findings, reproduction steps, and latest status for another round. Each new agent can add another handoff to manage.

With Zimo, you follow the whole task in one conversation. Zimo chooses from the agents available on your machine and uses just one when that’s enough. When agents collaborate, Zimo passes along your original request, relevant findings, and supporting evidence. You can add a constraint, check progress, or cancel a task at any time.

## How a bug fix works

> When I resume a session, the last message appears twice. Reproduce it first, make the smallest fix, and add a regression test. Keep the storage format unchanged.

With AGY, Codex, and Claude Code configured, Zimo might divide the work like this.

1. **Reproduce the bug.** AGY inspects the session restore path without editing files, tries to reproduce the duplicate message, and records the steps and actual output.
2. **Fix and test.** Zimo gives Codex your original request and the reproduction steps. Codex implements the fix, adds a regression test, and runs the relevant checks.
3. **Review and follow up.** Claude Code checks that the fix covers the reported case and preserves the storage format. If something still fails, Zimo sends the findings and failure evidence back to Codex and checks the revised result.
4. **Decide whether to merge.** Zimo summarizes the changes, test results, and anything left unverified. You make the final call.

When a task requires approval, it pauses until you approve or reject it. These roles are just an example. You can also ask for investigation or review only.

## Run from source

Use Node.js 24+, pnpm 8.15.9, and Rust 1.101+ (to build the native Host binary). To delegate work, install and authenticate at least one local agent (`agy`, `codex`, `claude`, or `grok`).

Run these commands in an interactive terminal at the root of the Zimo repository. The setup wizard asks for a coordinator model and credentials. For a first run, keep this repository as the default workspace.

```sh
pnpm install
pnpm build:rust
pnpm zimo init
pnpm zimo
```

[installation and updates](docs/install.md) (Chinese).

In the session, enter `/workers` to see which agents are available. Try this read-only task first.

> Ask one agent to locate the CLI entry point and its tests in this repository. List the file paths and explain how to run those tests. Don’t change any files.

Use `/tasks` to track progress, `/inbox` to check notifications, and `/usage` to inspect usage. Next time you start Zimo, use `/sessions` to find the conversation and `/resume <id>` to continue it.

## Core modules

| Directory | Responsibility |
| --- | --- |
| [packages/runner](packages/runner) | Runs the terminal UI, manages sessions, and calls the coordinator model. |
| [packages/host-rust](packages/host-rust) | Native Rust Host control plane: schedules local agents, enforces workspace and approval rules, and stores task state and memory in SQLite. |
| [packages/protocol](packages/protocol) | Defines RPC messages, configuration schemas, and agent interfaces for Runner and Host. |
| [packages/evals](packages/evals) | Runs evaluation scenarios and records traces and results. |

## Status and limits

Zimo is in development. Try it on code reviews, bug fixes, and small refactors in a local repository.

- **Delegation** goes one level deep. Subtasks cannot create further subtasks.
- **Concurrency** allows independent read-only tasks to run in parallel. Writes to the same or nested workspaces must run in sequence.
- **Coordination costs** vary by task. For follow-up fixes, Zimo can resume a compatible agent session and send only new findings and evidence. Extra reviews still take time and tokens. Weigh that cost against test results, rounds of rework, and how often you had to step in.
- **Final review** stays with you. Check the diff, test results, and any outstanding gaps before merging.

[Sessions and commands](docs/superagent-runner.md) · [Roadmap](docs/p1-implementation-checklist.md)
