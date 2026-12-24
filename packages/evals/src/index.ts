import { SCHEMA_VERSION } from "@zimo/protocol";

export const EVALS_PACKAGE_VERSION = "0.1.0";
export const EVALS_SCHEMA_VERSION = SCHEMA_VERSION;

export * from "./report.js";
export * from "./harness/fixture-grader.js";
export * from "./harness/task-templates.js";
export * from "./harness/single-agent-baseline.js";
export * from "./harness/fixture-workspace.js";
export * from "./harness/zimo-harness.js";
