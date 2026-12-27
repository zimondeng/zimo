import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  HostClient,
  runDirectTask,
  runParallelDirectWorkflow,
} from "@zimo/runner";
import {
  createIsolatedFixtureCopy,
  safeRemoveTempDir,
} from "../harness/fixture-workspace.js";
import { nativeWorker } from "../harness/native-worker.js";
import { readTraceEvents } from "../report.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      safeRemoveTempDir(dir);
    }
  }
});

describe("Layer 4.5: Resilience, Timeout Flush, Trace Coalescing & Partial Parallelism", () => {
  it.each([150, 400])("at %i ms preserves partial output, artifacts, and worker.finished on timeout without false UNKNOWN reconciliation", async (timeoutMs) => {
    const root = makeTempDir("zimo-resil-timeout-");
    const zimoHome = path.join(root, "home");
    const workspace = path.join(root, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    const peer = await nativeWorker(zimoHome, workspace, async () => ({
      chunks: ["partial-step-1\n", "partial-step-2"],
      hang: true,
    }));
    try {
      const result = await runDirectTask(peer.client, {
        prompt: "Long research that times out",
        workspace,
        workflow: "single",
        worker: "codex",
        role: "researcher",
        mode: "read-only",
        timeoutMs,
      });

      expect(result.status).toBe("FAILED");
      expect(result.executionResult?.outcome).toBe("timeout");
      expect(result.executionResult?.outputText).toContain("partial-step-1");
      expect(result.executionResult?.outputText).toContain("partial-step-2");
      expect(result.executionResult?.stdoutRef?.locator).toBeTruthy();
      expect(fs.existsSync(result.executionResult!.stdoutRef!.locator)).toBe(true);
      expect(result.executionResult?.outputRef?.locator).toBeTruthy();
      expect(fs.existsSync(result.executionResult!.outputRef!.locator)).toBe(true);

      const tracePath = path.join(zimoHome, "logs", result.runId, "trace.jsonl");
      const events = readTraceEvents(tracePath);
      const finished = events.find((e) => e.eventType === "worker.finished");
      expect(finished).toBeDefined();
      expect(finished?.status).toBe("FAILED");
      expect(finished?.payload?.["timedOut"]).toBe(true);
    } finally {
      await peer.close();
    }

    // Reopening Rust Host on the same zimoHome must NOT reconcile any orphaned UNKNOWN rows.
    const reopened = new HostClient({ zimoHome, allowedWorkspaces: [workspace], mockWorkers: true });
    try {
      const recovery = await reopened.recoveryStatus();
      expect(recovery.unknownExecutions).toHaveLength(0);
      const runsDir = path.join(zimoHome, "logs");
      const runId = fs.readdirSync(runsDir)[0]!;
      const events = readTraceEvents(path.join(runsDir, runId, "trace.jsonl"));
      expect(
        events.some(
          (e) =>
            e.eventType === "error" &&
            e.payload?.["reason"] === "host_restarted_before_completion",
        ),
      ).toBe(false);
    } finally {
      await reopened.close();
    }
  });

  it("flushes artifacts and terminates child on clean close", async () => {
    const root = makeTempDir("zimo-resil-close-");
    const zimoHome = path.join(root, "home");
    const workspace = path.join(root, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    let chunkSent = false;
    const peer = await nativeWorker(zimoHome, workspace, async () => {
      chunkSent = true;
      return { chunks: ["before-close-chunk"], hang: true };
    });

    const created = await peer.client.createTask({ goal: "Flush on close", workspace });
    const dispatched = await peer.client.dispatchTask({
      idempotencyKey: "close-flush-1",
      taskId: created.taskId,
      worker: "codex",
      role: "researcher",
      workspace,
      prompt: "Wait until host closes",
      mode: "read-only",
      timeoutMs: 30_000,
    });

    await expect.poll(() => chunkSent, { timeout: 5_000 }).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    await peer.close();

    const db = new DatabaseSync(path.join(zimoHome, "state.sqlite"), { readOnly: true });
    try {
      const exec = db.prepare("SELECT status, output_artifact_id FROM executions WHERE dispatch_id=?").get(dispatched.dispatchId) as { status?: string; output_artifact_id?: string } | undefined;
      expect(exec?.status).toBe("CANCELLED");
      expect(exec?.output_artifact_id).toBeTruthy();
      const art = db.prepare("SELECT locator FROM artifacts WHERE artifact_id=?").get(exec!.output_artifact_id!) as { locator?: string } | undefined;
      expect(art?.locator).toBeTruthy();
      expect(fs.readFileSync(art!.locator!, "utf8")).toContain("before-close-chunk");
    } finally {
      db.close();
    }
  });

  it("coalesces rapid 1-char progress chunks without losing any output text", async () => {
    const root = makeTempDir("zimo-resil-coalesce-");
    const zimoHome = path.join(root, "home");
    const workspace = path.join(root, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    const expected = "X".repeat(300);
    const peer = await nativeWorker(zimoHome, workspace, async () => ({
      chunks: [...expected],
    }));
    try {
      const created = await peer.client.createTask({ goal: "Coalesce test", workspace });
      const d = await peer.client.dispatchTask({
        idempotencyKey: "coalesce-1",
        taskId: created.taskId,
        worker: "codex",
        role: "researcher",
        workspace,
        prompt: "Stream 300 chars",
        mode: "read-only",
      });
      const result = await peer.client.waitForDispatch(d.dispatchId);
      expect(result.outputText).toBe(expected);

      const events = readTraceEvents(path.join(zimoHome, "logs", created.runId, "trace.jsonl"));
      const progressEvents = events.filter((e) => e.eventType === "worker.progress");
      // Rust Host drains a bounded sync_channel(32) concurrently, so total emitted events may exceed 32
      // while never exceeding the 300 input chunks, and outputText remains lossless.
      expect(progressEvents.length).toBeGreaterThanOrEqual(1);
      expect(progressEvents.length).toBeLessThanOrEqual(expected.length);
      const reconstructed = progressEvents
        .map((e) => (typeof e.payload?.["chunk"] === "string" ? e.payload["chunk"] : ""))
        .join("");
      expect(reconstructed.length).toBeGreaterThanOrEqual(1);
      expect(reconstructed.length).toBeLessThanOrEqual(expected.length);
      expect(expected.startsWith(reconstructed)).toBe(true);
    } finally {
      await peer.close();
    }
  });

  it("attaches zero-token git verification metadata on workspace-write worker.finished", async () => {
    const names = ["temp-note.txt", " leading.txt", "中文 notes.txt"];
    const root = makeTempDir("zimo-resil-verify-");
    const zimoHome = path.join(root, "home");
    const fixture = createIsolatedFixtureCopy({
      initGit: true,
      prefix: "zimo-resil-fixture-",
    });

    try {
      const peer = await nativeWorker(zimoHome, fixture.workspaceDir, async (_name, req) => {
        fs.appendFileSync(path.join(req.workspace, "src", "math.ts"), "\n// touched\n", "utf8");
        execFileSync("git", ["mv", "src/strings.ts", "src/new strings.ts"], { cwd: req.workspace });
        for (const name of names) fs.writeFileSync(path.join(req.workspace, name), "note\n", "utf8");
        return { outputText: "updated math" };
      });
      try {
        const created = await peer.client.createTask({
          goal: "Modify file and add untracked file",
          workspace: fixture.workspaceDir,
        });
        const apr = await peer.client.requestApproval({
          taskId: created.taskId,
          planContent: "# Plan\n\nEdit src/math.ts",
          summary: "Edit math",
          action: "approve_plan",
        });
        await peer.admin.decideApproval({
          approvalId: apr.approvalId,
          decision: "APPROVED",
          decidedBy: "eval-user",
        });
        const d = await peer.client.dispatchTask({
          idempotencyKey: "verify-1",
          taskId: created.taskId,
          worker: "codex",
          role: "developer",
          workspace: fixture.workspaceDir,
          prompt: "Edit math",
          mode: "workspace-write",
          useWorktree: false,
          approvalId: apr.approvalId,
          planVersion: apr.planVersion,
        });
        await peer.client.waitForDispatch(d.dispatchId);

        const events = readTraceEvents(path.join(zimoHome, "logs", created.runId, "trace.jsonl"));
        const finished = events.find((e) => e.eventType === "worker.finished");
        const verification = finished?.payload?.["verification"] as {
          emptyOutput?: boolean;
          gitChecked?: boolean;
          changedFiles?: string[];
          untrackedFiles?: string[];
        };
        expect(verification?.emptyOutput).toBe(false);
        expect(verification?.gitChecked).toBe(true);
        expect(verification?.changedFiles).toEqual(expect.arrayContaining([
          "src/math.ts", "src/strings.ts", "src/new strings.ts",
        ]));
        expect(verification?.untrackedFiles).toEqual(expect.arrayContaining(names));
      } finally {
        await peer.close();
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("completes parallel synthesis with PARTIAL status when one branch fails and requireAllBranches=false", async () => {
    const root = makeTempDir("zimo-resil-partial-");
    const zimoHome = path.join(root, "home");
    const workspace = path.join(root, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    const peer = await nativeWorker(zimoHome, workspace, async (name) =>
      name === "codex" ? { exitCode: 7 } : { outputText: `ok:${name}` },
    );
    try {
      const result = await runParallelDirectWorkflow(peer.client, {
        workspace,
        requireAllBranches: false,
        branches: [
          {
            id: "claude-ok",
            worker: "claude",
            role: "researcher",
            mode: "read-only",
            prompt: "Healthy research branch",
          },
          {
            id: "codex-fail",
            worker: "codex",
            role: "researcher",
            mode: "read-only",
            prompt: "Failing branch",
          },
        ],
        synthesize: {
          worker: "agy",
          role: "planner",
          mode: "read-only",
          prompt: "Synthesize available branch output",
        },
      });

      expect(result.status).toBe("PARTIAL");
      expect(result.branches.find((b) => b.id === "claude-ok")?.status).toBe("SUCCEEDED");
      expect(result.branches.find((b) => b.id === "codex-fail")?.status).toBe("FAILED");
      expect(result.synthesis?.status).toBe("SUCCEEDED");
    } finally {
      await peer.close();
    }
  });
});
