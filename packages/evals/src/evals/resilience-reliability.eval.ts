import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcpRunner,
  createHostService,
  createMockWorkerAdapters,
  MockWorkerAdapter,
} from "@zimo/host";
import {
  HostClient,
  runDirectTask,
  runParallelDirectWorkflow,
} from "@zimo/runner";
import {
  createIsolatedFixtureCopy,
  safeRemoveTempDir,
} from "../harness/fixture-workspace.js";
import { readTraceEvents } from "../report.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function resolveMockHostEntryPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, "../../dist/harness/mock-host-entry.js"),
    path.resolve(currentDir, "../harness/mock-host-entry.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`mock-host-entry.js not found: ${candidates.join(", ")}`);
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
  it.each([50, 300])("at %i ms preserves partial output, artifacts, and worker.finished on timeout without false UNKNOWN reconciliation", async (timeoutMs) => {
    const root = makeTempDir("zimo-resil-timeout-");
    const zimoHome = path.join(root, "home");
    const workspace = path.join(root, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    const client = new HostClient({
      zimoHome,
      allowedWorkspaces: [workspace],
      hostCommand: process.execPath,
      hostArgs: [
        resolveMockHostEntryPath(),
        "--zimo-home",
        zimoHome,
        "--allowed-workspace",
        workspace,
        "--timeout-worker",
        "grok",
        "--progress-chunk",
        "partial-step-1\n",
        "--progress-chunk",
        "partial-step-2",
      ],
    });

    try {
      const result = await runDirectTask(client, {
        prompt: "Long research that times out",
        workspace,
        workflow: "single",
        worker: "grok",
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
      expect(events.some((e) => e.eventType === "error" && e.status === "FAILED")).toBe(true);
    } finally {
      await client.close();
    }

    // Reopening HostService on the same zimoHome must NOT reconcile any orphaned UNKNOWN rows.
    const reopened = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters: createMockWorkerAdapters(),
    });
    try {
      const inFlight = reopened.db.listInFlightExecutions();
      expect(inFlight).toHaveLength(0);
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

  it.each([0, 80])("flushes artifacts when closing after %i ms", async (delay) => {
    const root = makeTempDir("zimo-resil-close-");
    const zimoHome = path.join(root, "home");
    const workspace = path.join(root, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters: createMockWorkerAdapters({
        codex: {
          shouldTimeout: true,
          progressChunks: ["before-close-chunk"],
        },
      }),
    });

    const created = await host.createTask({
      schemaVersion: 1,
      goal: "Flush on close",
      workspace,
    });
    const dispatched = await host.dispatchTask({
      schemaVersion: 1,
      idempotencyKey: "close-flush-1",
      taskId: created.taskId,
      worker: "codex",
      role: "researcher",
      workspace,
      prompt: "Wait until host closes",
      mode: "read-only",
      timeoutMs: 30_000,
    });

    if (delay) await new Promise((r) => setTimeout(r, delay));
    await host.close();

    const reopened = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters: createMockWorkerAdapters(),
    });
    try {
      const exec = reopened.db.getExecution(dispatched.dispatchId);
      expect(exec?.status).toBe("CANCELLED");
      expect(exec?.outputArtifactId).toBeTruthy();
      const art = reopened.db.getArtifact(exec!.outputArtifactId!);
      expect(art).not.toBeNull();
      expect(fs.readFileSync(art!.locator, "utf8")).toContain("before-close-chunk");

      const events = readTraceEvents(
        path.join(zimoHome, "logs", created.runId, "trace.jsonl"),
      );
      expect(events.some((e) => e.eventType === "worker.finished")).toBe(true);
    } finally {
      await reopened.close();
    }
  });

  it("coalesces rapid 1-char progress chunks without losing any output text", async () => {
    const root = makeTempDir("zimo-resil-coalesce-");
    const zimoHome = path.join(root, "home");
    const workspace = path.join(root, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    const expected = "X".repeat(300);
    const adapter = new MockWorkerAdapter({
      name: "grok",
      progressChunks: [],
      handler: async (_req, hooks) => {
        for (const ch of expected) {
          hooks.onProgress(ch);
        }
        return { outputText: expected, status: "SUCCEEDED" };
      },
    });

    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters: [adapter],
    });
    try {
      const created = await host.createTask({
        schemaVersion: 1,
        goal: "Coalesce test",
        workspace,
      });
      await host.dispatchTask({
        schemaVersion: 1,
        idempotencyKey: "coalesce-1",
        taskId: created.taskId,
        worker: "grok",
        role: "researcher",
        workspace,
        prompt: "Stream 300 chars",
        mode: "read-only",
      });
      await host.waitForAllActive();

      const result = await host.readResult({
        schemaVersion: 1,
        taskId: created.taskId,
      });
      expect(result.outputText).toBe(expected);

      const events = readTraceEvents(
        path.join(zimoHome, "logs", created.runId, "trace.jsonl"),
      );
      const progressEvents = events.filter((e) => e.eventType === "worker.progress");
      expect(progressEvents.length).toBeGreaterThanOrEqual(1);
      expect(progressEvents.length).toBeLessThanOrEqual(20);
      const reconstructed = progressEvents
        .map((e) => (typeof e.payload?.["chunk"] === "string" ? e.payload["chunk"] : ""))
        .join("");
      expect(reconstructed).toBe(expected);
    } finally {
      await host.close();
    }
  });

  it.each([1, 3, 12])("preserves all %i ACP tool lifecycles without text chunks", async (count) => {
    const root = makeTempDir("zimo-resil-acp-activity-");
    const zimoHome = path.join(root, "home");
    const workspace = path.join(root, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    const agentScript = path.join(root, "activity-agent.cjs");
    fs.writeFileSync(
      agentScript,
      `
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    return send({ id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {} } });
  }
  if (method === "session/new") {
    return send({ id, result: { sessionId: "act-sess-1" } });
  }
  if (method === "session/prompt") {
    for (let i = 1; i <= ${count}; i++) {
      const toolCallId = "tc-" + i;
      const update = data => send({ method: "session/update", params: { sessionId: "act-sess-1", update: data } });
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
      update({ sessionUpdate: "tool_call", toolCallId, title: "Inspect repo", status: "pending", kind: "read" });
      update({ sessionUpdate: "tool_call_update", toolCallId, title: "Inspect repo", status: "completed", kind: "read" });
    }
    return send({ id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const acpRunner = new AcpRunner();
    const adapter = {
      name: "agy" as const,
      defaultRoles: ["planner" as const],
      transport: "acp" as const,
      probe: async () => ({
        name: "agy" as const,
        available: true,
        version: "test",
        authStatus: "authenticated" as const,
        roles: ["planner" as const],
        supportsResume: false,
        binaryPath: agentScript,
        transport: "acp" as const,
      }),
      dispatch: (req: Parameters<typeof acpRunner.dispatch>[1], hooks: Parameters<typeof acpRunner.dispatch>[2]) =>
        acpRunner.dispatch(
          { worker: "agy", command: process.execPath, args: [agentScript] },
          req,
          hooks,
        ),
      cancel: (handle: Parameters<typeof acpRunner.cancel>[0], grace?: number) =>
        acpRunner.cancel(handle, grace),
    };

    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters: [adapter],
    });
    try {
      const created = await host.createTask({
        schemaVersion: 1,
        goal: "Activity heartbeat test",
        workspace,
      });
      await host.dispatchTask({
        schemaVersion: 1,
        idempotencyKey: "activity-1",
        taskId: created.taskId,
        worker: "agy",
        role: "planner",
        workspace,
        prompt: "Emit tool events only",
        mode: "read-only",
      });
      await host.waitForAllActive();

      const events = readTraceEvents(
        path.join(zimoHome, "logs", created.runId, "trace.jsonl"),
      );
      const activity = events
        .filter((e) => e.eventType === "worker.progress")
        .map((e) => [e.payload?.["kind"], e.payload?.["toolCallId"]]);
      expect(activity).toEqual([["thought", null], ...Array.from({ length: count }, (_, i) =>
        ["tool_call", "tool_call_update"].map(kind => [kind, "tc-" + (i + 1)]),
      ).flat()]);
    } finally {
      await host.close();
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
      const adapter = new MockWorkerAdapter({
        name: "codex",
        handler: async (req) => {
          fs.appendFileSync(path.join(req.workspace, "src", "math.ts"), "\n// touched\n", "utf8");
          execFileSync("git", ["mv", "src/strings.ts", "src/new strings.ts"], { cwd: req.workspace });
          for (const name of names) fs.writeFileSync(path.join(req.workspace, name), "note\n", "utf8");
          return { outputText: "updated math", status: "SUCCEEDED" };
        },
      });

      const host = createHostService({
        zimoHome,
        allowedWorkspaces: [fixture.workspaceDir],
        adapters: [adapter],
      });
      try {
        const created = await host.createTask({
          schemaVersion: 1,
          goal: "Modify file and add untracked file",
          workspace: fixture.workspaceDir,
        });
        const apr = await host.requestApproval({
          schemaVersion: 1,
          taskId: created.taskId,
          planContent: "# Plan\n\nEdit src/math.ts",
          summary: "Edit math",
          action: "approve_plan",
        });
        await host.decideApproval({
          schemaVersion: 1,
          approvalId: apr.approvalId,
          decision: "APPROVED",
          decidedBy: "eval-user",
        });
        await host.dispatchTask({
          schemaVersion: 1,
          idempotencyKey: "verify-1",
          taskId: created.taskId,
          worker: "codex",
          role: "developer",
          workspace: fixture.workspaceDir,
          prompt: "Edit math",
          mode: "workspace-write",
          approvalId: apr.approvalId,
          planVersion: apr.planVersion,
        });
        await host.waitForAllActive();

        const events = readTraceEvents(
          path.join(zimoHome, "logs", created.runId, "trace.jsonl"),
        );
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
        await host.close();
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

    const client = new HostClient({
      zimoHome,
      allowedWorkspaces: [workspace],
      hostCommand: process.execPath,
      hostArgs: [
        resolveMockHostEntryPath(),
        "--zimo-home",
        zimoHome,
        "--allowed-workspace",
        workspace,
        "--fail-worker",
        "codex",
      ],
    });

    try {
      const result = await runParallelDirectWorkflow(client, {
        workspace,
        requireAllBranches: false,
        branches: [
          {
            id: "grok-ok",
            worker: "grok",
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
      expect(result.branches.find((b) => b.id === "grok-ok")?.status).toBe("SUCCEEDED");
      expect(result.branches.find((b) => b.id === "codex-fail")?.status).toBe("FAILED");
      expect(result.synthesis?.status).toBe("SUCCEEDED");
    } finally {
      await client.close();
    }
  });
});
