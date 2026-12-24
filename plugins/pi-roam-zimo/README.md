# Zimo

Multi-agent ACP orchestration plugin for Pi Roam. It bridges Pi Roam over strict NDJSON JSON-RPC 2.0 stdio to `zimo-host`, coordinating AGY (planner), Codex (developer), Claude Code (reviewer/developer), and Grok Build (researcher) with frozen plan approvals, unified traces, and eval reports.

## Security Model

- `read` (`viewer`): view workers, tasks, executions, frozen plans, traces, and eval reports.
- `operate` (`participant`, available to agents): create tasks, freeze plans for approval, dispatch bounded tasks, send follow-up messages, and cancel tasks.
- `approve` (`editor`, human UI only): approve or reject frozen plans and update Hub settings. `decide_approval` is never registered as an agent tool, and `zimo-host` is spawned with `--privileged-cli` only inside human `decideApproval` calls.

## Configuration

Configure `zimoHome`, `hostEntryPath`, `allowedWorkspaces`, `evalReportsDir`, and `mockWorkers` in the Hub's Settings panel. When `hostEntryPath` is left blank, `ZIMO_HOST_ENTRY` is checked first, followed by `../../packages/host/dist/bin/zimo-host.js` relative to this plugin folder.
