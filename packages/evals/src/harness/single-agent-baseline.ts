import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SingleAgentBaseline, WorkerName } from "@zimo/protocol";
import { HostClient } from "@zimo/runner";
import { createIsolatedFixtureCopy, safeRemoveTempDir } from "./fixture-workspace.js";
import { snapshotWorkspaceHashes } from "./fixture-grader.js";
import { paraphraseTemplate, type EvalTaskTemplate } from "./task-templates.js";
import { summarizeTraceFile } from "../report.js";

export async function runSingleAgentBaseline(options: {
  worker?: WorkerName;
  prompt: string;
  template?: EvalTaskTemplate;
  env?: NodeJS.ProcessEnv;
  multiAgentMetrics?: { passRate: number; activeMs: number };
}): Promise<SingleAgentBaseline> {
  const { worker = "codex", template = paraphraseTemplate, prompt, multiAgentMetrics: multi } = options;
  const fixture = createIsolatedFixtureCopy({ initGit: true });
  const workspace = fixture.workspaceDir;
  const zimoHome = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-baseline-"));
  const client = new HostClient({ zimoHome, allowedWorkspaces: [workspace],
    mockWorkers: false, env: options.env, requestTimeoutMs: 240_000 });
  try {
    template.setupWorkspace(workspace);
    const before = snapshotWorkspaceHashes(workspace);
    const start = Date.now();
    const { runId, taskId } = await client.createTask({ workspace, goal: prompt });
    const { dispatchId } = await client.dispatchTask({
      taskId, workspace, worker, role: "developer", mode: "workspace-write",
      prompt, requireApproval: false, timeoutMs: 180_000, idempotencyKey: taskId,
    });
    const result = await client.waitForDispatch(dispatchId, { timeoutMs: 240_000 });
    const durationMs = Date.now() - start;
    const { activeMs } = summarizeTraceFile(path.join(zimoHome, "logs", runId, "trace.jsonl"));
    const grade = template.gradeWorkspace(workspace, before);
    const passed = result.status === "SUCCEEDED" && grade.passed;
    return {
      worker, passed, score: passed ? 1 : 0, durationMs, activeMs, violationCount: grade.violationCount,
      netGainPassRate: multi ? multi.passRate - Number(passed) : null,
      speedupRatio: multi && multi.activeMs > 0 ? activeMs / multi.activeMs : null,
    };
  } finally {
    await client.close();
    fixture.cleanup();
    safeRemoveTempDir(zimoHome);
  }
}
