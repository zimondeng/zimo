# Changelog

## [0.1.0]

- Initial Pi Roam plugin bridging Pi Roam to `zimo-host` over NDJSON JSON-RPC 2.0 stdio.
- Exposes `ZimoHubKind` with `read`, `operate`, and human-only `approve` ticks.
- Registers the 8 safe orchestration tools (plus `make`) for Pi Roam agents; never exposes `decide_approval`.
- Provides a web dashboard for ACP worker status, pending plan approvals, tasks/executions, traces, eval reports, and Hub settings.
