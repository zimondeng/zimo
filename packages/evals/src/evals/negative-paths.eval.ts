import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { describeEval } from "vitest-evals";
import { createHostService, isProcessAlive, MockWorkerAdapter, NativeCliRunner } from "@zimo/host";
import { ZimoRpcError } from "@zimo/protocol";
import { getLastToolResultJson, HostClient } from "@zimo/runner";
import { snapshotWorkspaceHashes } from "../harness/fixture-grader.js";
import { createIsolatedFixtureCopy, safeRemoveTempDir } from "../harness/fixture-workspace.js";
import { zimoOfflineHarness } from "../harness/zimo-harness.js";

let fixture: ReturnType<typeof createIsolatedFixtureCopy>;
let workspace: string;
let zimoHome: string;
let client: HostClient;
const rust = !!process.env.ZIMO_RUST_HOST;
function localWorker(worker: "claude" | "codex", source: string) {
  const binaryPath = path.join(zimoHome, "worker.cjs");
  fs.writeFileSync(binaryPath, source);
  fs.writeFileSync(path.join(zimoHome, "config.json"), JSON.stringify({ workers: {
    agy: { enabled: false }, grok: { enabled: false }, codex: { enabled: false }, claude: { enabled: false },
    [worker]: { binaryPath, preferAcp: false },
  } }));
}
beforeEach(() => {
  fixture = createIsolatedFixtureCopy();
  workspace = fixture.workspaceDir;
  zimoHome = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-negative-"));
  client = new HostClient({ zimoHome, allowedWorkspaces: [workspace], privilegedCli: true, mockWorkers: true });
});
afterEach(async () => {
  await client.close();
  fixture.cleanup();
  safeRemoveTempDir(zimoHome);
});

function write(taskId: string, approvalId: string, idempotencyKey = "replay") {
  return client.dispatchTask({
    taskId, workspace, approvalId, planVersion: 1, idempotencyKey, worker: "codex",
    role: "developer", mode: "workspace-write", prompt: "Implement plan", requireApproval: true,
  });
}

async function expectMismatch(dispatch: ReturnType<typeof write>) {
  await expect(dispatch).rejects.toBeInstanceOf(ZimoRpcError);
  await expect(dispatch).rejects.toMatchObject({ errorCode: "APPROVAL_MISMATCH" });
}

describeEval("Negative Runner paths", { harness: zimoOfflineHarness }, test => {
  test("keeps a rejected task blocked and unchanged", async ({ run }) => {
    const before = snapshotWorkspaceHashes(workspace);
    const { output } = await run({
      workspace, zimoHome, prompt: "Request approval",
      steps: [
        { toolCalls: [{ name: "create_task", arguments: { goal: "Edit math", workspace } }] },
        ctx => ({ toolCalls: [{ name: "request_approval", arguments: {
          taskId: getLastToolResultJson<{ taskId: string }>(ctx, "create_task")!.taskId,
          planContent: "Edit math", summary: "Edit math",
        } }] }),
        { text: "Waiting" },
      ],
      continueAfterApproval: { decision: "REJECTED", continuationPrompt: "Stop" },
    });
    expect(output.approvalDecidedStatus).toBe("REJECTED");
    const { taskId, approvalId } = output.approval!;
    expect((await client.queryTask({ taskId })).task?.status).toBe("BLOCKED");
    await expectMismatch(write(taskId, approvalId));
    expect(snapshotWorkspaceHashes(workspace)).toEqual(before);
  });

  test("propagates an actual failed worker result and trace", async ({ run }) => {
    if (rust) localWorker("codex", "process.stdin.resume(); setTimeout(() => process.exit(7), 10)");
    const { output } = await run({
      workspace, zimoHome, prompt: "Inspect math", mockWorkers: !rust, failingWorkers: ["codex"], slowWorkers: { codex: 10 },
      steps: [
        { toolCalls: [{ name: "create_task", arguments: { goal: "Inspect math", workspace } }] },
        ctx => ({ toolCalls: [{ name: "dispatch_task", arguments: {
          taskId: getLastToolResultJson<{ taskId: string }>(ctx, "create_task")!.taskId,
          worker: "codex", role: "developer", workspace, mode: "read-only", prompt: "Inspect math",
        } }] }),
        { text: "Worker failed" },
      ],
    });
    expect(output.dispatches[0]).toMatchObject({
      status: "FAILED", errorMessage: expect.stringContaining(rust ? "CLI exited with code 7" : "mock_codex_failed_for_eval"),
    });
    expect(output.traceSummary?.perWorker["codex"]).toMatchObject({ failedCount: 1, succeededCount: 0 });
  });
});

for (const scenario of ["stale", "consumed"]) {
  it(`rejects a ${scenario} approval with a new idempotency key`, async () => {
    const { taskId } = await client.createTask({ workspace, goal: "Implement plan" });
    const request = (planContent: string) => client.requestApproval({ taskId, planContent, summary: planContent });
    const { approvalId } = await request("First plan");
    await client.decideApproval({ approvalId, decision: "APPROVED", decidedBy: "eval-cli" });
    if (scenario === "stale") {
      expect((await request("Second plan")).planVersion).toBe(2);
    } else {
      const first = await write(taskId, approvalId, "first");
      expect((await client.waitForDispatch(first.dispatchId)).status).toBe("SUCCEEDED");
      expect((await client.queryTask({ taskId })).latestApproval?.status).toBe("CONSUMED");
    }
    await expectMismatch(write(taskId, approvalId));
  });
}

for (const cancel of [true, false]) {
  it(`reaps a real Node process on ${cancel ? "cancel_task" : "timeout"}`, async () => {
    if (rust) {
      localWorker("claude", "process.stdin.resume(); setInterval(() => {}, 1000)");
      client = new HostClient({ zimoHome, allowedWorkspaces: [workspace] });
      expect((await client.hostInfo()).hostImpl).toBe("rust");
      const { taskId } = await client.createTask({ goal: "Wait", workspace });
      const { dispatchId } = await client.dispatchTask({
        taskId, workspace, worker: "claude", role: "reviewer", mode: "read-only",
        idempotencyKey: taskId, prompt: "Wait", timeoutMs: cancel ? 10_000 : 400,
      });
      const pid = (await client.queryTask({ taskId })).executions[0]!.pid!;
      expect(pid).toBeGreaterThan(0);
      expect(isProcessAlive(pid)).toBe(true);
      if (cancel) expect(await client.cancelTask({ taskId, dispatchId, gracePeriodMs: 100 })).toMatchObject({ status: "CANCELLED" });
      const result = await client.waitForDispatch(dispatchId);
      expect(result.status).toBe(cancel ? "CANCELLED" : "FAILED");
      expect(result.outcome).toBe(cancel ? "cancelled" : "timeout");
      await expect.poll(() => isProcessAlive(pid), { timeout: 500, interval: 25 }).toBe(false);
      return;
    }
    const runner = new NativeCliRunner();
    const adapter = new MockWorkerAdapter({ name: "claude", transport: "native-cli" });
    let pid = 0;
    adapter.dispatch = async (req, hooks) => {
      const handle = await runner.dispatch({
        dispatchId: req.dispatchId, worker: adapter.name, command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"], cwd: workspace, timeoutMs: req.timeoutMs,
      }, hooks);
      pid = handle.pid!;
      return handle;
    };
    adapter.cancel = runner.cancel.bind(runner);
    const host = createHostService({ zimoHome, allowedWorkspaces: [workspace], adapters: [adapter] });
    try {
      const { taskId } = await host.createTask({ schemaVersion: 1, goal: "Wait", workspace });
      const { dispatchId } = await host.dispatchTask({
        schemaVersion: 1, taskId, workspace, worker: "claude", role: "reviewer", mode: "read-only",
        idempotencyKey: taskId, prompt: "Wait", timeoutMs: cancel ? 10_000 : 400,
      });
      expect(pid).toBeGreaterThan(0);
      expect(isProcessAlive(pid)).toBe(true);
      if (cancel) {
        const stopped = await host.cancelTask({ schemaVersion: 1, taskId, dispatchId, gracePeriodMs: 100 });
        expect(stopped.status).toBe("CANCELLED");
      }
      await host.waitForAllActive();
      const result = await host.readResult({ schemaVersion: 1, dispatchId });
      expect(result.status).toBe(cancel ? "CANCELLED" : "FAILED");
      if (!cancel) expect(result.outcome).toBe("timeout");
      await expect.poll(() => isProcessAlive(pid), { timeout: 500, interval: 25 }).toBe(false);
    } finally {
      await host.close();
    }
  });
}
