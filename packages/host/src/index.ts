import { SCHEMA_VERSION } from "@zimo/protocol";

export const HOST_PACKAGE_VERSION = "0.1.0";
export const HOST_SCHEMA_VERSION = SCHEMA_VERSION;

export * from "./memory/index.js";
export * from "./db/schema.js";
export * from "./db/sqlite.js";
export * from "./control/workspace-guard.js";
export * from "./control/trace-writer.js";
export * from "./control/host-service.js";
export * from "./control/verification.js";
export * from "./control/scheduler.js";
export * from "./control/worktree-manager.js";
export * from "./control/merge-integrator.js";
export * from "./control/recovery.js";
export * from "./control/worker-health.js";
export * from "./adapters/mock-adapter.js";
export * from "./adapters/process-utils.js";
export * from "./adapters/acp-client.js";
export * from "./adapters/agy-adapter.js";
export * from "./adapters/codex-adapter.js";
export * from "./adapters/claude-adapter.js";
export * from "./adapters/grok-adapter.js";
export * from "./adapters/registry.js";
export * from "./telemetry/token-optimizer.js";
export * from "./rpc/stdio-server.js";
