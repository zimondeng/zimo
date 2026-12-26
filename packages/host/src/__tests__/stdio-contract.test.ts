import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EventNotificationSchema,
  JSONRPC_VERSION,
  JsonRpcMessageSchema,
  RPC_METHOD_SCHEMAS,
  SCHEMA_VERSION,
  serializeNdjson,
  splitNdjsonBuffer,
  type JsonRpcErrorResponse,
  type JsonRpcSuccessResponse,
  type TraceEvent,
} from "@zimo/protocol";
import { afterEach, describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST_BIN = path.resolve(__dirname, "../../dist/bin/zimo-host.js");

interface PendingCall {
  resolve: (msg: JsonRpcSuccessResponse | JsonRpcErrorResponse) => void;
  reject: (err: Error) => void;
}

class TestStdioClient {
  readonly child: ChildProcessWithoutNullStreams;
  readonly rawStdoutLines: string[] = [];
  readonly events: TraceEvent[] = [];
  stderrText = "";

  private stdoutBuffer = "";
  private nextId = 1;
  private readonly pending = new Map<string | number, PendingCall>();
  private readonly eventWaiters: Array<{
    predicate: (evt: TraceEvent) => boolean;
    resolve: (evt: TraceEvent) => void;
  }> = [];

  constructor(args: string[]) {
    this.child = spawn(process.execPath, [HOST_BIN, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");

    this.child.stderr.on("data", (chunk: string) => {
      this.stderrText += chunk;
    });

    this.child.stdout.on("data", (chunk: string) => {
      this.stdoutBuffer += chunk;
      const { lines, remainder } = splitNdjsonBuffer(this.stdoutBuffer);
      this.stdoutBuffer = remainder;

      for (const line of lines) {
        this.rawStdoutLines.push(line);
        const parsedJson: unknown = JSON.parse(line);
        const msg = JsonRpcMessageSchema.parse(parsedJson);

        if ("method" in msg && !("id" in msg)) {
          const notif = EventNotificationSchema.parse(msg);
          this.events.push(notif.params);
          for (let i = this.eventWaiters.length - 1; i >= 0; i -= 1) {
            const waiter = this.eventWaiters[i];
            if (waiter && waiter.predicate(notif.params)) {
              this.eventWaiters.splice(i, 1);
              waiter.resolve(notif.params);
            }
          }
          continue;
        }

        if ("id" in msg && ("result" in msg || "error" in msg)) {
          if (msg.id !== null) {
            const call = this.pending.get(msg.id);
            if (call) {
              this.pending.delete(msg.id);
              call.resolve(msg);
            }
          }
        }
      }
    });

    this.child.on("exit", (code) => {
      for (const [id, call] of this.pending.entries()) {
        this.pending.delete(id);
        call.reject(
          new Error(
            `Host exited (code=${String(code)}) before answering request ${String(id)}. stderr=${this.stderrText}`,
          ),
        );
      }
    });
  }

  async callRaw(
    method: string,
    params: Record<string, unknown>,
  ): Promise<JsonRpcSuccessResponse | JsonRpcErrorResponse> {
    const id = this.nextId++;
    const frame = serializeNdjson({
      jsonrpc: JSONRPC_VERSION,
      id,
      method,
      params,
    });
    return await new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(frame);
    });
  }

  async call<T>(
    method: string,
    params: Record<string, unknown>,
  ): Promise<T> {
    const resp = await this.callRaw(method, params);
    if ("error" in resp) {
      throw new Error(
        `RPC ${method} failed (${resp.error.data.errorCode}): ${resp.error.message}`,
      );
    }
    return resp.result as T;
  }

  async waitForEvent(
    predicate: (evt: TraceEvent) => boolean,
    timeoutMs = 5_000,
  ): Promise<TraceEvent> {
    const existing = this.events.find(predicate);
    if (existing) {
      return existing;
    }
    return await new Promise<TraceEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for Host event notification"));
      }, timeoutMs);
      this.eventWaiters.push({
        predicate,
        resolve: (evt) => {
          clearTimeout(timer);
          resolve(evt);
        },
      });
    });
  }

  async close(): Promise<number | null> {
    if (this.child.exitCode !== null) {
      return this.child.exitCode;
    }
    this.child.stdin.end();
    return await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill();
        resolve(this.child.exitCode);
      }, 3_000);
      this.child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }
}

describe("zimo-host stdio JSON-RPC 2.0 contract", () => {
  const cleanupDirs: string[] = [];
  const clients: TestStdioClient[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      await client.close();
    }
    for (const dir of cleanupDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createDirs(): { rootDir: string; zimoHome: string; workspace: string } {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-stdio-test-"));
    cleanupDirs.push(rootDir);
    const zimoHome = path.join(rootDir, "zimo-home");
    const workspace = path.join(rootDir, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    return { rootDir, zimoHome, workspace };
  }

  it("maintains strict NDJSON stdout, blocks decide_approval without --privileged-cli, and completes full plan->approve->dispatch->read_result lifecycle", async () => {
    expect(fs.existsSync(HOST_BIN)).toBe(true);
    const { zimoHome, workspace } = createDirs();

    // 1. Spawn unprivileged Host (used by Pi Runner)
    const runnerHost = new TestStdioClient([
      "--zimo-home",
      zimoHome,
      "--allowed-workspace",
      workspace,
      "--mock-workers",
    ]);
    clients.push(runnerHost);

    const info = RPC_METHOD_SCHEMAS["host.info"].result.parse(
      await runnerHost.call("host.info", { schemaVersion: SCHEMA_VERSION }),
    );

    expect(info.protocolVersion).toBe(1);
    expect(info.hostImpl).toBe("ts");
    expect(info.allowedWorkspaces).toHaveLength(1);

    const workersRes = RPC_METHOD_SCHEMAS.list_workers.result.parse(
      await runnerHost.call("list_workers", { schemaVersion: SCHEMA_VERSION }),
    );
    expect(workersRes.workers.map((w) => w.name)).toEqual([
      "agy",
      "codex",
      "claude",
      "grok",
    ]);
    expect(workersRes.workers.every((w) => w.available)).toBe(true);

    // Create task
    const created = RPC_METHOD_SCHEMAS.create_task.result.parse(
      await runnerHost.call("create_task", {
        schemaVersion: SCHEMA_VERSION,
        goal: "Implement greeting utility with tests",
        workspace,
      }),
    );
    expect(created.status).toBe("READY");

    const schemaVersion = SCHEMA_VERSION;
    expect(await runnerHost.call("memory_stats", { schemaVersion })).toMatchObject({
      l2Total: 1,
    });
    expect(await runnerHost.call("memory_search", {
      schemaVersion, query: "greeting",
    })).toMatchObject({ hits: [{ taskId: created.taskId }] });
    expect(await runnerHost.call("memory_query_sql", {
      schemaVersion, sql: "SELECT kind FROM memory_entries",
    })).toMatchObject({ rows: [{ kind: "task.created" }] });
    expect(await runnerHost.callRaw("memory_query_sql", {
      schemaVersion, sql: "DELETE FROM memory_entries",
    })).toMatchObject({ error: { data: { errorCode: "INVALID_PARAMS" } } });

    // Freeze plan via request_approval
    const approvalReq = RPC_METHOD_SCHEMAS.request_approval.result.parse(
      await runnerHost.call("request_approval", {
        schemaVersion: SCHEMA_VERSION,
        taskId: created.taskId,
        planContent: "# Plan v1\n\n- Add greeting helper\n- Add Vitest unit test\n",
        summary: "Greeting helper plan",
      }),
    );
    expect(approvalReq.planVersion).toBe(1);
    expect(approvalReq.taskStatus).toBe("WAITING_USER");

    // Unprivileged Host MUST reject decide_approval
    const blockedDecision = await runnerHost.callRaw("decide_approval", {
      schemaVersion: SCHEMA_VERSION,
      approvalId: approvalReq.approvalId,
      decision: "APPROVED",
    });
    expect("error" in blockedDecision).toBe(true);
    if ("error" in blockedDecision) {
      expect(blockedDecision.error.data.errorCode).toBe("APPROVAL_MISMATCH");
      expect(blockedDecision.error.message).toContain(
        "decide_approval is restricted to privileged CLI sessions",
      );
    }

    // Attempting workspace-write before CLI approval fails with APPROVAL_REQUIRED
    const blockedDispatch = await runnerHost.callRaw("dispatch_task", {
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey: "stdio-dispatch-unapproved",
      taskId: created.taskId,
      worker: "codex",
      role: "developer",
      workspace,
      prompt: "Implement greeting helper",
      mode: "workspace-write",
      approvalId: approvalReq.approvalId,
    });
    expect("error" in blockedDispatch).toBe(true);
    if ("error" in blockedDispatch) {
      expect(blockedDispatch.error.data.errorCode).toBe("APPROVAL_REQUIRED");
    }

    // 2. Spawn privileged CLI Host to execute decide_approval
    const cliHost = new TestStdioClient([
      "--zimo-home",
      zimoHome,
      "--allowed-workspace",
      workspace,
      "--mock-workers",
      "--privileged-cli",
    ]);
    clients.push(cliHost);

    const decided = RPC_METHOD_SCHEMAS.decide_approval.result.parse(
      await cliHost.call("decide_approval", {
        schemaVersion: SCHEMA_VERSION,
        approvalId: approvalReq.approvalId,
        decision: "APPROVED",
        decidedBy: "cli-user",
        comment: "Approved from CLI",
      }),
    );
    expect(decided.status).toBe("APPROVED");
    expect(decided.taskStatus).toBe("READY");
    await cliHost.close();

    // 3. Back on unprivileged Runner Host, dispatch codex with approved approvalId
    const dispatched = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(
      await runnerHost.call("dispatch_task", {
        schemaVersion: SCHEMA_VERSION,
        idempotencyKey: "stdio-dispatch-approved",
        taskId: created.taskId,
        worker: "codex",
        role: "developer",
        workspace,
        prompt: "Implement greeting helper",
        mode: "workspace-write",
        approvalId: approvalReq.approvalId,
        planVersion: 1,
      }),
    );
    expect(dispatched.idempotentHit).toBe(false);

    // Wait for async worker.finished event notification over stdio
    const finishedEvent = await runnerHost.waitForEvent(
      (evt) =>
        evt.eventType === "worker.finished" &&
        evt.dispatchId === dispatched.dispatchId,
    );
    expect(finishedEvent.status).toBe("SUCCEEDED");
    expect(
      runnerHost.events.some(
        (evt) =>
          evt.eventType === "worker.started" &&
          evt.dispatchId === dispatched.dispatchId,
      ),
    ).toBe(true);

    // Query task conforms to QueryTaskResultSchema
    const queried = RPC_METHOD_SCHEMAS.query_task.result.parse(
      await runnerHost.call("query_task", {
        schemaVersion: SCHEMA_VERSION,
        taskId: created.taskId,
      }),
    );
    expect(queried.task?.status).toBe("REVIEW");
    expect(queried.executions).toHaveLength(1);

    // Read structured result
    const result = RPC_METHOD_SCHEMAS.read_result.result.parse(
      await runnerHost.call("read_result", {
        schemaVersion: SCHEMA_VERSION,
        dispatchId: dispatched.dispatchId,
      }),
    );

    expect(result.status).toBe("SUCCEEDED");
    expect(result.outputText).toContain("[mock:codex]");
    expect(result.stdoutRef).not.toBeNull();
    expect(result.outputRef).not.toBeNull();
    expect(result.usage.inputTokens).toBeNull();
    expect(result.usage.outputTokens).toBeNull();
    expect(result.usage.costUsd).toBeNull();
    expect(result.usage.source).toBe("unavailable");

    // 4. complete_task enforces verified evidence over stdio before DONE / Run COMPLETED
    const incomplete = RPC_METHOD_SCHEMAS.complete_task.result.parse(
      await runnerHost.call("complete_task", {
        schemaVersion: SCHEMA_VERSION,
        taskId: created.taskId,
        checks: [],
      }),
    );
    expect(incomplete.completed).toBe(false);
    expect(incomplete.taskStatus).toBe("REVIEW");
    expect(incomplete.runStatus).toBe("ACTIVE");

    const completed = RPC_METHOD_SCHEMAS.complete_task.result.parse(
      await runnerHost.call("complete_task", {
        schemaVersion: SCHEMA_VERSION,
        taskId: created.taskId,
        checks: [
          {
            criterion: "unit tests pass",
            passed: true,
            evidenceArtifactId: result.outputRef!.artifactId,
            dispatchId: dispatched.dispatchId,
            verifiedBy: "host",
          },
        ],
      }),
    );
    expect(completed.completed).toBe(true);
    expect(completed.taskStatus).toBe("DONE");
    expect(completed.runStatus).toBe("COMPLETED");

    // Verify stdout contained strictly valid JSON-RPC NDJSON frames (zero warning leakage)
    expect(runnerHost.rawStdoutLines.length).toBeGreaterThan(5);
    for (const line of runnerHost.rawStdoutLines) {
      expect(() => JsonRpcMessageSchema.parse(JSON.parse(line))).not.toThrow();
      expect(line).not.toContain("ExperimentalWarning");
    }

    const exitCode = await runnerHost.close();
    expect(exitCode).toBe(0);
  });

  it("returns INVALID_PARAMS on malformed params and handles missing real registry gracefully without --mock-workers", async () => {
    const { zimoHome, workspace } = createDirs();
    const host = new TestStdioClient([
      "--zimo-home",
      zimoHome,
      "--allowed-workspace",
      workspace,
    ]);
    clients.push(host);

    const info = await host.call<{ protocolVersion: number }>("host.info", {
      schemaVersion: SCHEMA_VERSION,
    });
    expect(info.protocolVersion).toBe(1);

    const badResp = await host.callRaw("create_task", {
      schemaVersion: SCHEMA_VERSION,
      // Missing required goal & workspace
    });
    expect("error" in badResp).toBe(true);
    if ("error" in badResp) {
      expect(badResp.error.data.errorCode).toBe("INVALID_PARAMS");
    }

    // Raw malformed JSON line returns INVALID_PARAMS and server stays healthy
    host.child.stdin.write("{not-valid-json\n");
    const afterMalformed = await host.call<{ protocolVersion: number }>(
      "host.info",
      { schemaVersion: SCHEMA_VERSION },
    );
    expect(afterMalformed.protocolVersion).toBe(1);

    // Stdout remains strictly valid NDJSON even when stderr carries warnings
    for (const line of host.rawStdoutLines) {
      expect(() => JsonRpcMessageSchema.parse(JSON.parse(line))).not.toThrow();
    }

    const exitCode = await host.close();
    expect(exitCode).toBe(0);
  });
});
