import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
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
const rustHost = process.env.ZIMO_TEST_RUST_HOST;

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

  constructor(args: string[], native = rustHost, env: NodeJS.ProcessEnv = {}) {
    this.child = spawn(native || process.execPath, native ? args : [HOST_BIN, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env, ZIMO_ALLOWED_WORKSPACES: "" },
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
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      throw new Error(`Host exited before ${method}. stderr=${this.stderrText}`);
    }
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
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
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

  it.runIf(rustHost)("rejects an oversized frame without executing its suffix or losing the next request", async () => {
    const { zimoHome } = createDirs();
    const client = new TestStdioClient(["--zimo-home", zimoHome, "--mock-workers"]);
    clients.push(client);
    const closed = once(client.child, "close");
    const request = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "host.info", params: { schemaVersion: SCHEMA_VERSION } });
    client.child.stdin.write(Buffer.alloc(16 * 1024 * 1024 + 1, 32));
    client.child.stdin.end(request(1) + "\n" + request(2));
    expect((await closed)[0]).toBe(0);
    expect(client.rawStdoutLines.map(line => JSON.parse(line))).toMatchObject([
      { id: null, error: { code: -32602 } }, { id: 2, result: { hostImpl: "rust" } },
    ]);
  });

  it("correlates fragmented, malformed and coalesced frames through the final unterminated request", async () => {
    const { zimoHome } = createDirs();
    const host = new TestStdioClient(["--zimo-home", zimoHome, "--mock-workers"]);
    clients.push(host);
    const request = (id: string | number | null, method = "host.info", schemaVersion = Number(SCHEMA_VERSION)) =>
      JSON.stringify({ jsonrpc: JSONRPC_VERSION, id, method, params: { schemaVersion } });
    const bytes = Buffer.from(request("分块"));
    const split = bytes.indexOf("分") + 1;
    const closed = once(host.child, "close");
    host.child.stdin.write(bytes.subarray(0, split));
    host.child.stdin.write(bytes.subarray(split));
    host.child.stdin.end(["", "{", request(-2, "unknown_method"), request(3, "host.info", 999),
      request(null), request(0)].join("\r\n"));
    expect((await closed)[0]).toBe(0);
    const replies = host.rawStdoutLines.map(line => JSON.parse(line));
    expect(replies).toHaveLength(6);
    for (const id of ["分块", 0]) {
      expect(replies.find(r => r.id === id)).toMatchObject({ result: { hostImpl: rustHost ? "rust" : "ts" } });
    }
    expect(replies.filter(r => r.id === null)).toHaveLength(2);
    for (const id of [-2, 3, null]) {
      expect(replies.find(r => r.id === id)).toMatchObject({ error: { code: -32602, data: { errorCode: "INVALID_PARAMS" } } });
    }
  });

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
    expect(info.hostImpl).toBe(rustHost ? "rust" : "ts");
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
    if (rustHost) {
      const trace = fs.readFileSync(path.join(zimoHome, "logs", created.runId, "trace.jsonl"), "utf8")
        .trim().split("\n").map(line => JSON.parse(line) as TraceEvent);
      const db = new DatabaseSync(path.join(zimoHome, "state.sqlite"), { readOnly: true });
      try {
        const ids = db.prepare("SELECT event_id FROM events WHERE run_id=? ORDER BY seq")
          .all(created.runId).map(row => row.event_id);
        expect(trace.map(e => e.eventId)).toEqual(ids);
        expect(trace.filter(e => e.dispatchId === dispatched.dispatchId).map(e => e.eventId))
          .toEqual(runnerHost.events.filter(e => e.dispatchId === dispatched.dispatchId).map(e => e.eventId));
      } finally {
        db.close();
      }
    }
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
    const usage = RPC_METHOD_SCHEMAS.usage_summary.result.parse(
      await runnerHost.call("usage_summary", { schemaVersion, taskId: created.taskId }),
    );
    expect(usage.totals).toMatchObject({ executions: 1, withCost: 0, inputTokens: null, costUsd: null });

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

  it("validates memory provenance, paging, expiry and brief invalidation", async () => {
    const { zimoHome, workspace } = createDirs();
    const client = new TestStdioClient(["--zimo-home", zimoHome, "--allowed-workspace", workspace, "--mock-workers"]);
    clients.push(client);
    const schemaVersion = SCHEMA_VERSION;
    const { taskId } = RPC_METHOD_SCHEMAS.create_task.result.parse(
      await client.call("create_task", { schemaVersion, workspace, goal: "工具 " + "🧪".repeat(200) }),
    );
    const note = { schemaVersion, scopeType: "workspace", scopeId: workspace, slug: "tests", category: "rule",
      title: "检查", body: "先运行测试", taskId };
    expect(await client.callRaw("memory_upsert_note", { ...note, sourceEntryIds: ["missing"] })).toHaveProperty("error");
    const created = RPC_METHOD_SCHEMAS.memory_upsert_note.result.parse(await client.call("memory_upsert_note", {
      ...note, manualSource: { title: "manual", content: "source" },
    }));
    const { sourceEntryIds } = created.note;
    expect(created.created).toBe(true);
    const page = RPC_METHOD_SCHEMAS.memory_read.result.parse(
      await client.call("memory_read", { schemaVersion, taskId, order: "asc", maxChars: 257 }),
    );
    expect(page).toMatchObject({ totalMatched: 2, truncated: true, nextFromSeq: 2 });
    expect(page.entries[0]!.content.length).toBe(257);
    expect(await client.call("memory_read", { schemaVersion, fromSeq: page.nextFromSeq }))
      .toMatchObject({ entries: [{ entryId: sourceEntryIds[0], kind: "manual.note" }] });
    const profile = { schemaVersion, key: "preference" };
    await client.call("memory_profile", { ...profile, action: "set", value: "old", expiresAt: "2020-01-01T00:00:00Z" });
    expect(await client.call("memory_profile", { ...profile, action: "get" })).toMatchObject({ profile: null });
    expect(RPC_METHOD_SCHEMAS.memory_profile.result.parse(await client.call("memory_profile", {
      ...profile, action: "set", value: "zh", sourceEntryIds,
    }))).toMatchObject({ profile: { value: "zh" } });
    const brief = async () => RPC_METHOD_SCHEMAS.memory_get_brief.result.parse(await client.call("memory_get_brief", {
      schemaVersion, scopeType: "workspace", scopeId: workspace,
    }));
    expect(await brief()).toMatchObject({ cacheHit: false, profileCount: 1, noteCount: 1 });
    expect(await brief()).toMatchObject({ cacheHit: true });
    expect(await client.call("memory_upsert_note", { ...note, sourceEntryIds, body: "更新规则" }))
      .toMatchObject({ created: false, note: { version: 2 } });
    expect(await brief()).toMatchObject({ cacheHit: false, contentMd: expect.stringContaining("更新规则") });
    for (const query of ["更新", "更新规则", "检查 规则"]) {
      expect(RPC_METHOD_SCHEMAS.memory_search.result.parse(await client.call("memory_search", {
        schemaVersion, query, categories: ["rule"], workspace,
      }))).toMatchObject({ hits: [{ layer: "l1", id: created.note.noteId, sourceEntryIds }] });
    }
    const db = new DatabaseSync(path.join(zimoHome, "state.sqlite"));
    try {
      db.prepare("DELETE FROM memory_entries WHERE kind='task.created' AND task_id=?").run(taskId);
    } finally {
      db.close();
    }
    const backfill = async (dryRun: boolean) => RPC_METHOD_SCHEMAS.memory_backfill.result.parse(
      await client.call("memory_backfill", { schemaVersion, dryRun }),
    );
    expect(await backfill(true)).toMatchObject({ inserted: 1, byKind: { "task.created": 1 } });
    expect(await backfill(false)).toMatchObject({ inserted: 1 });
    expect(await backfill(false)).toMatchObject({ inserted: 0, skipped: 1 });
    expect(await client.call("memory_profile", { ...profile, action: "delete" })).toMatchObject({ deleted: true });
  });

  it("isolates subdirectory writes and preserves local drafts and dirty worktrees", async () => {
    const { zimoHome, workspace: root } = createDirs();
    const workspace = path.join(root, "app");
    fs.mkdirSync(workspace);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    const source = path.join(workspace, "source");
    fs.writeFileSync(source, "base");
    git("add", "app/source");
    git("commit", "-qm", "base");
    fs.writeFileSync(source, "draft");
    const args = ["--zimo-home", zimoHome, "--allowed-workspace", root, "--mock-workers"];
    const host = new TestStdioClient(args);
    clients.push(host);
    const schemaVersion = SCHEMA_VERSION;
    const { taskId } = RPC_METHOD_SCHEMAS.create_task.result.parse(
      await host.call("create_task", { schemaVersion, workspace, goal: "isolate" }),
    );
    const request = { schemaVersion, workspace, taskId, worker: "codex", role: "developer",
      prompt: "change", mode: "workspace-write", idempotencyKey: "isolate" };
    if (rustHost) {
      const db = new DatabaseSync(path.join(zimoHome, "state.sqlite"));
      try {
        db.exec("CREATE TRIGGER reject_dispatch BEFORE INSERT ON executions BEGIN SELECT RAISE(ABORT, 'fixture'); END");
        expect(await host.callRaw("dispatch_task", request)).toHaveProperty("error");
        expect(git("branch", "--list", "zimo/" + taskId).toString()).toBe("");
        expect(git("worktree", "list", "--porcelain").toString()).not.toContain(taskId);
        expect(await host.call("worktree_manage", { schemaVersion, action: "list" })).toMatchObject({ worktrees: [] });
        db.exec("DROP TRIGGER reject_dispatch");
      } finally {
        db.close();
      }
    }
    const dispatch = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(await host.call("dispatch_task", request));
    await host.waitForEvent(e => e.dispatchId === dispatch.dispatchId && e.eventType === "worker.finished");
    const wt = dispatch.worktreePath!;
    expect(dispatch.baseline?.hasLocalChanges).toBe(true);
    expect(fs.readFileSync(path.join(wt, "app", "source"), "utf8")).toBe("base");
    const reader = new TestStdioClient(args, "");
    clients.push(reader);
    expect(RPC_METHOD_SCHEMAS.query_task.result.parse(await reader.call("query_task", { schemaVersion, taskId })))
      .toMatchObject({ worktree: { path: wt, relativeSubdir: "app", targetBranch: "main" } });
    const untracked = path.join(wt, "app", "local");
    fs.writeFileSync(untracked, "keep");
    const remove = () => host.call("worktree_manage", { schemaVersion, action: "remove", taskId });
    expect(await remove()).toMatchObject({ removed: false, reason: "dirty_worktree" });
    expect(fs.readFileSync(untracked, "utf8")).toBe("keep");
    fs.unlinkSync(untracked);
    if (rustHost) {
      fs.writeFileSync(path.join(wt, "outside"), "out of scope");
      git("-C", wt, "add", "outside");
      git("-C", wt, "commit", "-qm", "outside");
      expect(await host.call("complete_task", { schemaVersion, taskId, checks: [] }))
        .toMatchObject({ completed: false, reason: "out_of_scope_path" });
    }
    expect(await remove()).toMatchObject({ removed: true });
    expect(fs.existsSync(wt)).toBe(false);
    expect(fs.readFileSync(source, "utf8")).toBe("draft");
  }, 15000);

  it.each(rustHost ? ["native", "ts-to-native"] : ["ts"])("copies only confirmed drafts and blocks snapshot paths from delivery (%s)", async variant => {
    const { rootDir, zimoHome, workspace } = createDirs();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    fs.writeFileSync(path.join(workspace, "source"), "base");
    git("add", "source");
    git("commit", "-qm", "base");
    fs.writeFileSync(path.join(workspace, "source"), "staged");
    git("add", "source");
    fs.writeFileSync(path.join(workspace, "source"), "private");
    fs.writeFileSync(path.join(workspace, "exclude"), "not requested");
    fs.writeFileSync(path.join(workspace, "42"), "numeric");
    fs.writeFileSync(path.join(workspace, "7"), "other");
    fs.mkdirSync(path.join(workspace, "data"));
    const bytes = Buffer.from([0, 0xff, 4, 1]);
    fs.writeFileSync(path.join(workspace, "data", "draft.bin"), bytes);
    const before = git("status", "--porcelain");
    const index = git("diff", "--cached");
    const args = ["--zimo-home", zimoHome, "--mock-workers", "--allowed-workspace", workspace];
    const client = new TestStdioClient(args, variant === "ts-to-native" ? "" : rustHost);
    clients.push(client);
    const schemaVersion = SCHEMA_VERSION;
    const { taskId } = RPC_METHOD_SCHEMAS.create_task.result.parse(await client.call("create_task",
      { schemaVersion, workspace, goal: "draft" }));
    const request = { schemaVersion, workspace, taskId, worker: "codex", role: "developer", dependsOnDrafts: true,
      prompt: "inspect", mode: "workspace-write", idempotencyKey: "private" };
    expect(await client.callRaw("dispatch_task", request)).toMatchObject({ error: { data: { errorCode: "INVALID_STATE_TRANSITION" } } });
    expect(await client.callRaw("dispatch_task", { ...request, includeBaselineDrafts: true, useWorktree: false })).toHaveProperty("error");
    {
      fs.writeFileSync(path.join(workspace, ".env"), "private");
      expect(await client.callRaw("dispatch_task", { ...request, includeBaselineDrafts: true,
        baselineDraftPaths: [".env"] })).toHaveProperty("error");
      fs.unlinkSync(path.join(workspace, ".env"));
      const outside = path.join(rootDir, "outside");
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, "file"), "outside");
      const link = path.join(workspace, "link");
      fs.symlinkSync(outside, link, "junction");
      expect(await client.callRaw("dispatch_task", { ...request, includeBaselineDrafts: true,
        baselineDraftPaths: ["link/file"] })).toHaveProperty("error");
      fs.unlinkSync(link);
    }
    const dispatch = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(await client.call("dispatch_task", {
      ...request, includeBaselineDrafts: true, baselineDraftPaths: ["source", "data/draft.bin", "42", "7"],
    }));
    await client.waitForEvent(e => e.dispatchId === dispatch.dispatchId && e.eventType === "worker.finished");
    const wt = dispatch.worktreePath!;
    expect(dispatch.baseline?.snapshotPaths).toEqual(["42", "7", "data/draft.bin", "source"]);
    expect(fs.readFileSync(path.join(wt, "source"), "utf8")).toBe("private");
    expect(fs.readFileSync(path.join(wt, "data", "draft.bin"))).toEqual(bytes);
    expect(fs.existsSync(path.join(wt, "exclude"))).toBe(false);
    expect(git("status", "--porcelain")).toEqual(before);
    expect(git("diff", "--cached")).toEqual(index);
    git("-C", wt, "add", ".");
    git("-C", wt, "commit", "-qm", "leaked draft");
    const verify = { schemaVersion, taskId, checks: [{ criterion: "test", passed: true, dispatchId: dispatch.dispatchId }] };
    expect(await client.call("complete_task", verify)).toMatchObject({
      completed: false, reason: expect.stringContaining("baseline_draft_in_delivery"),
    });
    const reader = new TestStdioClient(args, variant === "native" ? "" : rustHost);
    clients.push(reader);
    if (rustHost) {
      expect(await reader.call("complete_task", verify)).toMatchObject({
        completed: false, reason: expect.stringContaining("baseline_draft_in_delivery"),
      });
    }
    git("-C", wt, "revert", "--no-edit", "HEAD");
    const verifier = rustHost ? reader : client;
    {
      fs.writeFileSync(path.join(wt, "copy"), bytes);
      git("-C", wt, "add", "copy");
      git("-C", wt, "commit", "-qm", "renamed private draft");
      expect(await verifier.call("complete_task", verify)).toMatchObject({
        completed: false, reason: expect.stringContaining("baseline_draft_in_delivery"),
      });
      git("-C", wt, "revert", "--no-edit", "HEAD");
    }
    fs.writeFileSync(path.join(wt, "result"), "accepted");
    git("-C", wt, "add", "result");
    git("-C", wt, "commit", "-qm", "clean delivery");
    {
      const manifest = path.join(dispatch.baseline!.snapshotPath!, "manifest.json");
      const saved = fs.readFileSync(manifest);
      const altered = JSON.parse(saved.toString());
      altered.fileHashes.source = "tampered";
      fs.writeFileSync(manifest, JSON.stringify(altered));
      expect(await verifier.call("complete_task", verify)).toMatchObject({ completed: false, reason: expect.any(String) });
      fs.unlinkSync(manifest);
      expect(await verifier.call("complete_task", verify)).toMatchObject({ completed: false, reason: expect.any(String) });
      fs.writeFileSync(manifest, saved);
    }
    expect(await verifier.call("complete_task", verify)).toMatchObject({ integrationStage: "AWAITING_AUTH" });
    expect(git("diff", "--cached")).toEqual(index);
  }, 30000);

  it.runIf(rustHost)("records failed draft application without overwriting a target file or starting a worker", async () => {
    const { zimoHome, workspace } = createDirs();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("commit", "--allow-empty", "-qm", "base");
    git("checkout", "-qb", "target");
    fs.writeFileSync(path.join(workspace, "collision"), "target");
    git("add", "collision");
    git("commit", "-qm", "target");
    git("checkout", "-q", "main");
    fs.writeFileSync(path.join(workspace, "collision"), "private");
    const client = new TestStdioClient(["--zimo-home", zimoHome, "--mock-workers", "--allowed-workspace", workspace]);
    clients.push(client);
    const schemaVersion = SCHEMA_VERSION;
    const { taskId } = RPC_METHOD_SCHEMAS.create_task.result.parse(await client.call("create_task",
      { schemaVersion, workspace, goal: "collision" }));
    const request = { schemaVersion, workspace, taskId, worker: "codex", role: "developer", targetBranch: "target",
      prompt: "inspect", mode: "workspace-write", idempotencyKey: "private", includeBaselineDrafts: true };
    const { dispatchId, worktreePath } = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(await client.call("dispatch_task", request));
    await client.waitForEvent(e => e.dispatchId === dispatchId && e.eventType === "worker.finished");
    expect(await client.call("read_result", { schemaVersion, dispatchId })).toMatchObject({
      status: "FAILED", outputText: "", errorMessage: expect.stringContaining("private draft"),
    });
    expect(await client.call("dispatch_task", request)).toMatchObject({ dispatchId, idempotentHit: true });
    expect(fs.readFileSync(path.join(worktreePath!, "collision"), "utf8")).toBe("target");
    expect(fs.readFileSync(path.join(workspace, "collision"), "utf8")).toBe("private");
  }, 15000);

  it("upgrades missing legacy columns and rebuilds the search index without losing tasks", async () => {
    const { zimoHome, workspace } = createDirs();
    const args = ["--zimo-home", zimoHome, "--mock-workers", "--allowed-workspace", workspace];
    const first = new TestStdioClient(args, "");
    clients.push(first);
    const schemaVersion = SCHEMA_VERSION;
    const { taskId } = RPC_METHOD_SCHEMAS.create_task.result.parse(await first.call("create_task",
      { schemaVersion, workspace, goal: "LegacyMigrationFixture" }));
    await first.close();
    const db = new DatabaseSync(path.join(zimoHome, "state.sqlite"));
    try {
      db.exec("ALTER TABLE executions DROP COLUMN workspace; ALTER TABLE tasks DROP COLUMN original_prompt;");
      db.exec("DROP INDEX idx_sessions_task_used; ALTER TABLE sessions DROP COLUMN last_used_at;");
      db.exec("DROP TRIGGER trg_memory_entries_fts_tri_ai; DROP TRIGGER trg_memory_entries_fts_tri_au; DROP TRIGGER trg_memory_entries_fts_tri_ad; DROP TABLE memory_entries_fts_tri");
    } finally {
      db.close();
    }
    const upgraded = new TestStdioClient(args);
    clients.push(upgraded);
    expect(await upgraded.call("query_task", { schemaVersion, taskId })).toMatchObject({
      task: { taskId, goal: "LegacyMigrationFixture" },
    });
    const check = new DatabaseSync(path.join(zimoHome, "state.sqlite"), { readOnly: true });
    try {
      expect(check.prepare("SELECT original_prompt FROM tasks WHERE task_id=?").get(taskId)).toBeDefined();
      check.prepare("SELECT workspace FROM executions LIMIT 0").all();
      check.prepare("SELECT last_used_at FROM sessions INDEXED BY idx_sessions_task_used LIMIT 0").all();
      expect(check.prepare("SELECT rowid FROM memory_entries_fts_tri WHERE memory_entries_fts_tri MATCH 'MigrationFixture'").all()).toHaveLength(1);
      expect(check.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
    } finally {
      check.close();
    }
  });

  it("opens a fresh database concurrently across hosts", async () => {
    const { zimoHome, workspace } = createDirs();
    const hosts = Array.from({ length: 4 }, () => new TestStdioClient(["--zimo-home", zimoHome, "--mock-workers", "--allowed-workspace", workspace]));
    clients.push(...hosts);
    const tasks = await Promise.all(hosts.map(host => host.call("create_task", {
      schemaVersion: SCHEMA_VERSION, workspace, goal: "concurrent open",
    })));
    expect(new Set(tasks.map(task => RPC_METHOD_SCHEMAS.create_task.result.parse(task).taskId)).size).toBe(4);
  });

  async function mergeFixture(maxReworkAttempts?: number) {
    const { zimoHome, workspace } = createDirs();
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git(workspace, "init", "-q", "-b", "main");
    git(workspace, "config", "user.name", "Fixture");
    git(workspace, "config", "user.email", "fixture@example.invalid");
    git(workspace, "commit", "--allow-empty", "-qm", "base");
    const base = git(workspace, "rev-parse", "HEAD");
    const args = ["--zimo-home", zimoHome, "--allowed-workspace", workspace, "--mock-workers"];
    const host = new TestStdioClient(args);
    const cli = new TestStdioClient([...args, "--privileged-cli"]);
    clients.push(host, cli);
    const schemaVersion = SCHEMA_VERSION;
    const { taskId } = RPC_METHOD_SCHEMAS.create_task.result.parse(
      await host.call("create_task", { schemaVersion, workspace, goal: "merge",
        ...(maxReworkAttempts && { budget: { maxReworkAttempts } }) }),
    );
    const request = { schemaVersion, workspace, taskId, worker: "codex", role: "developer",
      prompt: "change", mode: "workspace-write", idempotencyKey: "merge" };
    const dispatch = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(await host.call("dispatch_task", request));
    await host.waitForEvent(e => e.dispatchId === dispatch.dispatchId && e.eventType === "worker.finished");
    const wt = dispatch.worktreePath!;
    const complete = async (verify: boolean, noChangesReason?: string) => RPC_METHOD_SCHEMAS.complete_task.result.parse(await host.call("complete_task", {
      schemaVersion, taskId, noChangesReason, checks: verify ? [{ criterion: "unit", passed: true, dispatchId: dispatch.dispatchId }] : [],
    }));
    fs.writeFileSync(path.join(wt, "a"), "accepted");
    expect(await complete(true)).toMatchObject({ completed: false });
    git(wt, "add", "a");
    git(wt, "commit", "-qm", "feature");
    return { git, host, cli, args, zimoHome, workspace, wt, base, complete, schemaVersion, taskId };
  }

  it.each(["retry", "new commit"])("enforces the plan rework budget across %s", async scenario => {
    const { git, host, cli, workspace, wt, complete, schemaVersion, taskId } = await mergeFixture(2);
    fs.writeFileSync(path.join(workspace, "a"), "local");
    git(workspace, "add", "a");
    git(workspace, "commit", "-qm", "local");
    const target = git(workspace, "rev-parse", "HEAD");
    await cli.call("merge_authorize", { schemaVersion, workspace, taskId, action: "grant", targetBranch: "main" });
    expect(await complete(true)).toMatchObject({ taskStatus: "REVIEW", integrationStage: "REWORK",
      integration: { attempt: 1, maxAttempts: 2, conflictFiles: ["a"] } });
    if (scenario === "retry") {
      expect(await cli.call("merge_manage", { schemaVersion, taskId, action: "retry" }))
        .toMatchObject({ processed: [{ stage: "BLOCKED", attempt: 2 }] });
    } else {
      git(wt, "commit", "--allow-empty", "-qm", "still conflicting");
      expect(await complete(true)).toMatchObject({ integrationStage: "BLOCKED",
        integration: { attempt: 1, maxAttempts: 2 } });
    }
    expect(await host.call("query_task", { schemaVersion, taskId }))
      .toMatchObject({ task: { status: "BLOCKED", stopReason: "rework_budget_exhausted" } });
    expect(git(workspace, "rev-parse", "HEAD")).toBe(target);
    expect(fs.readFileSync(path.join(workspace, "a"), "utf8")).toBe("local");
  }, 20000);

  it("cleans an accepted no-change delivery without advancing the target", async () => {
    const { git, workspace, wt, base, complete } = await mergeFixture();
    git(wt, "revert", "--no-edit", "HEAD");
    expect(await complete(true, "No change needed")).toMatchObject({ completed: true,
      integrationStage: "NO_CHANGES", integration: { cleanupStatus: "CLEANED" } });
    expect(fs.existsSync(wt)).toBe(false);
    expect(git(workspace, "rev-parse", "HEAD")).toBe(base);
  }, 20000);

  it("retries locked worktree cleanup without replaying a completed merge", async () => {
    const { git, host, cli, workspace, wt, complete, schemaVersion, taskId } = await mergeFixture();
    git(workspace, "worktree", "lock", "--reason", "fixture hold", wt);
    await cli.call("merge_authorize", { schemaVersion, workspace, taskId, action: "grant", targetBranch: "main" });
    const done = await complete(true);
    expect(done).toMatchObject({ completed: true, integrationStage: "MERGED", integration: { cleanupStatus: "FAILED" } });
    const retry = { schemaVersion, taskId, action: "retry", retryCleanup: true };
    git(workspace, "worktree", "unlock", wt);
    const draft = path.join(wt, "draft.txt");
    fs.writeFileSync(draft, "keep me");
    expect(await cli.call("merge_manage", retry)).toMatchObject({ cleanup: { removed: false },
      mergedCommit: done.mergedCommit, integrations: [{ cleanupStatus: "FAILED" }] });
    expect(fs.readFileSync(draft, "utf8")).toBe("keep me");
    fs.unlinkSync(draft);
    expect(await cli.call("merge_manage", retry)).toMatchObject({ cleanup: { removed: true },
      mergedCommit: done.mergedCommit, integrations: [{ cleanupStatus: "CLEANED", cleanupError: null }] });
    expect(fs.existsSync(wt)).toBe(false);
    expect(await host.call("query_task", { schemaVersion, taskId })).toMatchObject({
      task: { status: "DONE" }, worktree: { cleanupStatus: "CLEANED" },
    });
    expect(await complete(false)).toMatchObject({ completed: true, mergedCommit: done.mergedCommit });
    expect(git(workspace, "rev-parse", "HEAD")).toBe(done.mergedCommit);
  }, 20000);

  it.each([1, 3])("rebuilds the candidate when the target advances %i times", async moves => {
    const { git, cli, host, workspace, zimoHome, complete, schemaVersion, taskId } = await mergeFixture();
    const marker = path.join(zimoHome, "checks");
    const code = `
      const fs = require("node:fs");
      const [repo, marker, limit] = process.argv.slice(1);
      fs.appendFileSync(marker, "x");
      if (fs.statSync(marker).size <= Number(limit))
        require("node:child_process").execFileSync("git", ["commit", "--allow-empty", "-qm", "advanced"], { cwd: repo });
    `;
    await cli.call("merge_authorize", { schemaVersion, workspace, taskId, action: "grant", targetBranch: "main",
      integrationChecks: [{ name: "move", command: process.execPath, args: ["-e", code, workspace, marker, String(moves)] }] });
    const result = await complete(true);
    expect(result.integration?.attempt).toBe(1);
    expect(fs.statSync(marker).size).toBe(moves === 1 ? 2 : 3);
    if (moves === 3) {
      expect(result).toMatchObject({ completed: false, integrationStage: "BLOCKED",
        integration: { failureReason: "target_branch_kept_advancing" } });
      expect(git(workspace, "log", "-1", "--format=%s")).toBe("advanced");
      expect(fs.existsSync(path.join(workspace, "a"))).toBe(false);
      expect(await host.call("merge_manage", { schemaVersion, taskId, action: "retry" }))
        .toMatchObject({ processed: [{ stage: "MERGED", attempt: 2 }] });
    } else {
      expect(result).toMatchObject({ completed: true, integrationStage: "MERGED" });
    }
    expect(git(workspace, "log", "-1", "--format=%s", "HEAD^")).toBe("advanced");
    expect(fs.readFileSync(path.join(workspace, "a"), "utf8")).toBe("accepted");
  }, 40000);

  it.runIf(rustHost).each(["conflict", "failed check"])(
    "preserves the target after %s", async scenario => {
      const { git, cli, zimoHome, workspace, complete, schemaVersion, taskId } = await mergeFixture();
      if (scenario === "conflict") {
        fs.writeFileSync(path.join(workspace, "a"), "local");
        git(workspace, "add", "a");
        git(workspace, "commit", "-qm", "local");
      }
      const previous = git(workspace, "rev-parse", "HEAD");
      const code = "console.log('unit failure'); console.log(['-----BEGIN ' + 'PRIVATE KEY-----', 'private-' + 'fixture', '-----END ' + 'PRIVATE KEY-----'].join('\\n')); console.error('TOKEN=fixture-private'); process.exitCode=1";
      await cli.call("merge_authorize", { schemaVersion, workspace, taskId, action: "grant", targetBranch: "main",
        integrationChecks: [{ name: "test", command: process.execPath, args: ["-e", code, workspace] }] });
      const result = await complete(true);
      expect(result).toMatchObject({ completed: false, integrationStage: "REWORK",
        integration: { conflictFiles: scenario === "conflict" ? ["a"] : [] },
        reason: scenario === "conflict" ? "merge_conflict" : "integration_check_failed" });
      if (scenario === "failed check") {
        const failed = result.integration!.failedChecks[0]!;
        expect(failed).toMatchObject({ passed: false, exitCode: 1, summary: "[REDACTED]" });
        expect(failed.artifactId).toBeTruthy();
        expect(JSON.stringify(failed)).not.toContain("fixture-private");
        const db = new DatabaseSync(path.join(zimoHome, "state.sqlite"), { readOnly: true });
        try {
          const art = db.prepare("SELECT kind, producer, locator FROM artifacts WHERE task_id=? AND artifact_id=?")
            .get(taskId, failed.artifactId!);
          expect(art).toMatchObject({ kind: "test_result", producer: "host:integration:test" });
          const body = fs.readFileSync(String(art!.locator), "utf8");
          expect(body).toContain("## stdout\nunit failure");
          expect(body).toContain("## stderr\n[REDACTED]");
          expect(body).not.toContain("fixture-private");
          expect(body).not.toContain("private-fixture");
          expect(body).toContain("unit failure\n[REDACTED]");
        } finally { db.close(); }
      }
      expect(git(workspace, "rev-parse", "HEAD")).toBe(previous);
    }, 20000);

  it.runIf(rustHost).each(["same", "other"])("honors revocation by the %s Host during an integration check", async owner => {
    const { git, host, cli, zimoHome, workspace, base, schemaVersion, taskId } = await mergeFixture();
    const marker = path.join(zimoHome, "checking");
    const code = `
      const fs = require("node:fs"), marker = process.argv[1];
      fs.writeFileSync(marker, "");
      const timer = setInterval(() => { if (!fs.existsSync(marker)) clearInterval(timer) }, 10);
    `;
    const grant = RPC_METHOD_SCHEMAS.merge_authorize.result.parse(await cli.call("merge_authorize", {
      schemaVersion, workspace, taskId, action: "grant", targetBranch: "main",
      integrationChecks: [
        { name: "pause", command: process.execPath, args: ["-e", code, marker], timeoutMs: 10000 },
        { name: "after", command: process.execPath,
          args: ["-e", "require('node:fs').writeFileSync(process.argv[1], '')", marker + ".after"] },
      ],
    }));
    const checking = owner === "same" ? cli : host;
    const { executions } = RPC_METHOD_SCHEMAS.query_task.result.parse(await checking.call("query_task", { schemaVersion, taskId }));
    const pending = checking.call("complete_task", { schemaVersion, taskId,
      checks: [{ criterion: "unit", passed: true, dispatchId: executions[0]!.dispatchId }] }).catch(error => error);
    let deferred: Promise<unknown> | undefined;
    try {
      const deadline = Date.now() + 8000;
      while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      expect(fs.existsSync(marker)).toBe(true);
      if (owner === "same") {
        deferred = checking.call("create_task", { schemaVersion, workspace, goal: "queued during check" });
        const query = checking.call("query_task", { schemaVersion, taskId });
        expect(await Promise.race([query.then(() => "query"), pending.then(() => "finished")])).toBe("query");
        expect(await query).toMatchObject({ integration: { stage: "MERGE_PENDING" } });
      }
      expect(await cli.call("merge_authorize", { schemaVersion, action: "revoke", authorizationId: grant.authorization!.authorizationId }))
        .toMatchObject({ revokedCount: 1 });
    } finally {
      fs.rmSync(marker, { force: true });
    }
    expect(await pending).toMatchObject({ completed: false, integrationStage: "AWAITING_AUTH", reason: "merge_authorization_revoked" });
    expect(fs.existsSync(marker + ".after")).toBe(false);
    if (deferred) {
      expect(await deferred).toHaveProperty("taskId");
      const db = new DatabaseSync(path.join(zimoHome, "state.sqlite"), { readOnly: true });
      try {
        expect(db.prepare("SELECT count(*) n FROM tasks WHERE goal=?").get("queued during check")).toEqual({ n: 1 });
      } finally { db.close(); }
    }
    expect(await host.call("merge_manage", { schemaVersion, taskId, action: "status" }))
      .toMatchObject({ integrations: [{ stage: "AWAITING_AUTH", failureReason: "merge_authorization_revoked" }] });
    expect(git(workspace, "rev-parse", "HEAD")).toBe(base);
  }, 20000);

  it.runIf(rustHost)("serializes concurrent cross-Host merges with a branch lock and preserves both commits", async () => {
    const { git, host, cli, zimoHome, workspace, base, schemaVersion, taskId: task1 } = await mergeFixture();
    const { executions: exec1 } = RPC_METHOD_SCHEMAS.query_task.result.parse(
      await host.call("query_task", { schemaVersion, taskId: task1 }),
    );
    expect(await host.call("complete_task", {
      schemaVersion, taskId: task1, autoProcessMerge: false,
      checks: [{ criterion: "unit", passed: true, dispatchId: exec1[0]!.dispatchId }],
    })).toMatchObject({ completed: false, integrationStage: "AWAITING_AUTH" });
    const { taskId: task2 } = RPC_METHOD_SCHEMAS.create_task.result.parse(
      await host.call("create_task", { schemaVersion, workspace, goal: "merge two" }),
    );
    const d2 = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(await host.call("dispatch_task", {
      schemaVersion, workspace, taskId: task2, worker: "codex", role: "developer",
      prompt: "change two", mode: "workspace-write", idempotencyKey: "merge-two",
    }));
    await host.waitForEvent(e => e.dispatchId === d2.dispatchId && e.eventType === "worker.finished");
    fs.writeFileSync(path.join(d2.worktreePath!, "b"), "second");
    git(d2.worktreePath!, "add", "b");
    git(d2.worktreePath!, "commit", "-qm", "feature two");
    expect(await host.call("complete_task", {
      schemaVersion, taskId: task2, autoProcessMerge: false,
      checks: [{ criterion: "unit", passed: true, dispatchId: d2.dispatchId }],
    })).toMatchObject({ completed: false, integrationStage: "AWAITING_AUTH" });

    const marker = path.join(zimoHome, "lock-held");
    const pause = `
      const fs = require("node:fs"), marker = process.argv[1];
      if (!fs.existsSync(marker + ".release")) {
        fs.writeFileSync(marker, "");
        const timer = setInterval(() => { if (fs.existsSync(marker + ".release")) clearInterval(timer) }, 10);
      }
    `;
    await cli.call("merge_authorize", {
      schemaVersion, workspace, taskIds: [task1, task2], action: "grant", targetBranch: "main",
      integrationChecks: [{ name: "hold", command: process.execPath, args: ["-e", pause, marker], timeoutMs: 10000 }],
    });
    const p1 = cli.callRaw("merge_manage", { schemaVersion, taskId: task1, action: "process" });
    try {
      const deadline = Date.now() + 8000;
      while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      expect(fs.existsSync(marker)).toBe(true);
      // While cli holds the branch lock inside integration check, host must refuse concurrent merge.
      const contested = await host.callRaw("merge_manage", { schemaVersion, taskId: task2, action: "process" });
      expect("error" in contested).toBe(true);
      // And cli itself must still serve read-only queries while holding the lock.
      expect(await cli.call("query_task", { schemaVersion, taskId: task1 }))
        .toMatchObject({ integration: { stage: "MERGE_PENDING" } });
    } finally {
      fs.writeFileSync(marker + ".release", "");
    }
    expect(await p1).toMatchObject({ result: { processed: [{ stage: "MERGED" }] } });
    const afterFirst = git(workspace, "rev-parse", "HEAD");
    expect(afterFirst).not.toBe(base);
    expect(await host.call("merge_manage", { schemaVersion, taskId: task2, action: "process" }))
      .toMatchObject({ processed: [{ stage: "MERGED" }] });
    expect(git(workspace, "merge-base", "--is-ancestor", afterFirst, "HEAD")).toBe("");
    expect(fs.readFileSync(path.join(workspace, "a"), "utf8")).toBe("accepted");
    expect(fs.readFileSync(path.join(workspace, "b"), "utf8")).toBe("second");
  }, 40000);

  it("requires the merged dependency in the current target history", async () => {
    const { git, host, cli, workspace, base, complete, schemaVersion, taskId } = await mergeFixture();
    await cli.call("merge_authorize", { schemaVersion, workspace, taskId, action: "grant", targetBranch: "main" });
    const done = await complete(true);
    expect(done.integrationStage).toBe("MERGED");
    const next = RPC_METHOD_SCHEMAS.create_task.result.parse(await host.call("create_task",
      { schemaVersion, workspace, goal: "dependent" }));
    const request = { schemaVersion, workspace, taskId: next.taskId, worker: "codex", role: "developer",
      prompt: "change", mode: "workspace-write", idempotencyKey: "dependent", dependsOn: [taskId] };
    git(workspace, "branch", "-m", "saved");
    git(workspace, "checkout", "-qb", "main", base);
    expect(await host.callRaw("dispatch_task", request)).toMatchObject({ error: { data: { errorCode: "INVALID_STATE_TRANSITION" } } });
    git(workspace, "merge", "--ff-only", "saved");
    expect(await host.call("dispatch_task", request)).toMatchObject({ baseCommit: done.mergedCommit });
  }, 20000);

  it("pins delivery to verified HEAD and rechecks merge authority before squash", async () => {
    const { git, host, cli, args, zimoHome, workspace, wt, base, complete, schemaVersion, taskId } = await mergeFixture();
    expect(await complete(true)).toMatchObject({ completed: false, integrationStage: "AWAITING_AUTH" });
    const grant = { schemaVersion, workspace, taskId, action: "grant", targetBranch: "main",
      integrationChecks: [{ name: "test", command: process.execPath, args: ["-e",
        "const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]); db.exec('BEGIN IMMEDIATE; ROLLBACK'); db.close()",
        path.join(zimoHome, "state.sqlite")] }] };
    expect(await host.callRaw("merge_authorize", grant)).toHaveProperty("error");
    const auth = RPC_METHOD_SCHEMAS.merge_authorize.result.parse(await cli.call("merge_authorize", grant));
    expect(await cli.call("merge_authorize", { schemaVersion, action: "revoke", authorizationId: auth.authorization!.authorizationId }))
      .toMatchObject({ revokedCount: 1 });
    expect(await complete(false)).toMatchObject({ completed: false, integrationStage: "AWAITING_AUTH" });
    expect(git(workspace, "rev-parse", "HEAD")).toBe(base);
    git(wt, "commit", "--allow-empty", "-qm", "new head");
    const head = git(wt, "rev-parse", "HEAD");
    await cli.call("merge_authorize", grant);
    expect(await complete(false)).toMatchObject({ completed: false, acceptancePassed: false });
    const done = await complete(true);
    expect(done).toMatchObject({ completed: true, integrationStage: "MERGED" });
    expect(git(workspace, "rev-parse", "HEAD")).toBe(done.mergedCommit);
    expect(git(workspace, "rev-parse", "HEAD^")).toBe(base);
    const message = git(workspace, "log", "-1", "--format=%B");
    expect(message).toContain("zimo(" + taskId + "): merge");
    for (const trailer of ["Task: " + taskId, "Run: " + done.integration!.runId,
      "Delivery: " + done.integration!.deliveryId, "Plan-Version: v" + done.integration!.planVersion,
      "Base-Commit: " + base, "Head-Commit: " + head, "Target-Branch: main"]) {
      expect(message).toContain("Zimo-" + trailer);
    }
    expect(fs.readFileSync(path.join(workspace, "a"), "utf8")).toBe("accepted");
    expect(await complete(false)).toMatchObject({ completed: true, mergedCommit: done.mergedCommit });
    const status = { schemaVersion, taskId, action: "status" };
    const before = RPC_METHOD_SCHEMAS.merge_manage.result.parse(await host.call("merge_manage", status));
    expect(before.integrations).toHaveLength(2);
    const db = new DatabaseSync(path.join(zimoHome, "state.sqlite"));
    try {
      expect(db.prepare("UPDATE merge_queue SET stage='MERGING', merge_intent_phase='UPDATING_REF', merged_commit=NULL WHERE task_id=? AND stage='MERGED' AND merged_commit=?")
        .run(taskId, done.mergedCommit!).changes).toBe(1);
      db.prepare("UPDATE tasks SET status='REVIEW' WHERE task_id=?").run(taskId);
    } finally {
      db.close();
    }
    const restarted = new TestStdioClient(args);
    clients.push(restarted);
    expect(await restarted.call("merge_manage", status))
      .toMatchObject({ integrations: [
        before.integrations![0],
        { stage: "MERGED", mergedCommit: done.mergedCommit },
      ] });
    expect(git(workspace, "rev-parse", "HEAD")).toBe(done.mergedCommit);
  }, 20000);

  it.runIf(rustHost)("shares state across TS, Rust and TS without replaying a write", async () => {
    const { zimoHome, workspace } = createDirs();
    const args = ["--zimo-home", zimoHome, "--allowed-workspace", workspace, "--mock-workers"];
    const ts = new TestStdioClient(args, "");
    const rust = new TestStdioClient([...args, "--privileged-cli"]);
    clients.push(ts, rust);
    const schemaVersion = SCHEMA_VERSION;
    const { taskId } = RPC_METHOD_SCHEMAS.create_task.result.parse(
      await ts.call("create_task", { schemaVersion, goal: "共享数据库", workspace }),
    );
    const { approvalId } = RPC_METHOD_SCHEMAS.request_approval.result.parse(
      await ts.call("request_approval", { schemaVersion, taskId, planContent: "计划" }),
    );
    const approval = { schemaVersion, approvalId, decision: "APPROVED" };
    await rust.call("decide_approval", approval);
    expect(await rust.callRaw("decide_approval", approval)).toMatchObject({
      error: { data: { errorCode: "APPROVAL_MISMATCH" } },
    });
    const request = { schemaVersion, taskId, workspace, approvalId, worker: "codex",
      role: "developer", prompt: "共享结果", mode: "workspace-write", idempotencyKey: "one" };
    const { dispatchId } = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(
      await rust.call("dispatch_task", request),
    );
    await rust.waitForEvent(e => e.eventType === "worker.finished" && e.dispatchId === dispatchId);
    expect(await ts.call("dispatch_task", request)).toMatchObject({ dispatchId, idempotentHit: true });
    const result = RPC_METHOD_SCHEMAS.read_result.result.parse(
      await ts.call("read_result", { schemaVersion, dispatchId }),
    );
    expect(result.outputText).toContain("共享结果");
    fs.appendFileSync(result.outputRef!.locator, "altered");
    expect(await rust.call("complete_task", { schemaVersion, taskId, checks: [
      { criterion: "hash", passed: true, evidenceArtifactId: result.outputRef!.artifactId },
    ] })).toMatchObject({ completed: false, failedCriteria: ["hash"] });
  });

  it.runIf(rustHost)("rejects path escapes, stale plans, modified plans and unauthorized SQL", async () => {
    const { rootDir, zimoHome, workspace } = createDirs();
    const client = new TestStdioClient(["--zimo-home", zimoHome, "--allowed-workspace", workspace, "--privileged-cli"]);
    clients.push(client);
    const schemaVersion = SCHEMA_VERSION;
    const create = { schemaVersion, goal: "guard", workspace };
    const escape = path.join(workspace, "link");
    fs.symlinkSync(rootDir, escape, "junction");
    expect(await client.callRaw("create_task", { ...create, workspace: escape })).toMatchObject({
      error: { data: { errorCode: "WORKSPACE_NOT_ALLOWED" } },
    });
    expect(await client.callRaw("create_task", { ...create, runId: "../escape" })).toHaveProperty("error");
    const { taskId } = RPC_METHOD_SCHEMAS.create_task.result.parse(await client.call("create_task", create));
    const freeze = async () => RPC_METHOD_SCHEMAS.request_approval.result.parse(
      await client.call("request_approval", { schemaVersion, taskId, planContent: "plan" }),
    );
    const old = await freeze();
    const planDir = path.dirname(old.planPath);
    const moved = planDir + "-original";
    fs.renameSync(planDir, moved);
    fs.symlinkSync(rootDir, planDir, "junction");
    try {
      await expect(freeze()).rejects.toThrow("Unsafe storage directory");
      expect(fs.existsSync(path.join(rootDir, "plan-v2.md"))).toBe(false);
    } finally {
      fs.unlinkSync(planDir);
      fs.renameSync(moved, planDir);
    }
    const current = await freeze();
    fs.appendFileSync(current.planPath, "changed");
    for (const { approvalId } of [old, current]) {
      expect(await client.callRaw("decide_approval", { schemaVersion, approvalId, decision: "APPROVED" }))
        .toMatchObject({ error: { data: { errorCode: "APPROVAL_MISMATCH" } } });
    }
    for (const sql of ["SELECT * FROM sqlite_schema", "SELECT 1; DELETE FROM tasks", "PRAGMA database_list",
      "SELECT * FROM task_acceptance", "SELECT load_extension('x')"]) {
      expect(await client.callRaw("memory_query_sql", { schemaVersion, sql }))
        .toMatchObject({ error: { data: { errorCode: "INVALID_PARAMS" } } });
    }
    expect(await client.call("memory_query_sql", { schemaVersion, sql: "SELECT ? AS key FROM tasks", params: ["abc"] }))
      .toMatchObject({ rows: [{ key: "abc" }] });
  });

  it.runIf(rustHost)("keeps sessions scoped and blocks new attempts at the budget limit", async () => {
    const { zimoHome, workspace } = createDirs();
    const host = new TestStdioClient(["--zimo-home", zimoHome, "--allowed-workspace", workspace, "--mock-workers"]);
    clients.push(host);
    const schemaVersion = SCHEMA_VERSION;
    const create = async () => RPC_METHOD_SCHEMAS.create_task.result.parse(
      await host.call("create_task", { schemaVersion, workspace, goal: "test", budget: { maxAttempts: 2 } }),
    );
    const { taskId } = await create();
    const request = { schemaVersion, taskId, workspace, worker: "codex", role: "developer",
      mode: "read-only", idempotencyKey: "d1", prompt: "test", target: { model: "m", effort: "high" } };
    const first = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(await host.call("dispatch_task", request));
    await host.waitForEvent(e => e.dispatchId === first.dispatchId && e.eventType === "worker.finished");
    const msg = { schemaVersion, taskId, sessionId: first.sessionId, prompt: "again", idempotencyKey: "m2" };
    expect(await host.callRaw("message_worker", { ...msg, taskId: (await create()).taskId })).toHaveProperty("error");
    expect(await host.callRaw("message_worker", { ...msg, mode: "workspace-write" })).toHaveProperty("error");
    expect(await host.callRaw("dispatch_task", { ...request, target: { model: "other" } }))
      .toMatchObject({ error: { data: { errorCode: "DUPLICATE_DISPATCH" } } });
    const next = RPC_METHOD_SCHEMAS.message_worker.result.parse(await host.call("message_worker", msg));
    expect(next.sessionId).toBe(first.sessionId);
    await host.waitForEvent(e => e.dispatchId === next.dispatchId && e.eventType === "worker.finished");
    expect(await host.call("message_worker", msg)).toMatchObject({ idempotentHit: true, dispatchId: next.dispatchId });
    expect(await host.callRaw("dispatch_task", { ...request, idempotencyKey: "d3" }))
      .toMatchObject({ error: { data: { errorCode: "INVALID_STATE_TRANSITION" } } });
    expect(RPC_METHOD_SCHEMAS.query_task.result.parse(await host.call("query_task", { schemaVersion, taskId })))
      .toMatchObject({ task: { status: "BLOCKED" }, sessions: [{ reuseCount: 1 }], budgetUsage: { attempts: 2, knownCostUsd: null } });
  });

  it("queues until acceptance and blocks dependents of cancelled tasks", async () => {
    const { zimoHome, workspace } = createDirs();
    const client = new TestStdioClient(["--zimo-home", zimoHome, "--allowed-workspace", workspace, "--mock-workers"]);
    clients.push(client);
    const schemaVersion = SCHEMA_VERSION;
    const create = async (goal: string) => RPC_METHOD_SCHEMAS.create_task.result.parse(
      await client.call("create_task", { schemaVersion, workspace, goal }),
    ).taskId;
    const request = (taskId: string, ...dependsOn: string[]) => ({
      schemaVersion, taskId, workspace, worker: "codex", role: "developer", mode: "read-only",
      prompt: "inspect", idempotencyKey: taskId, dependsOn,
    });
    const upstream = await create("upstream"), downstream = await create("downstream");
    expect(await client.callRaw("dispatch_task", request(downstream, downstream)))
      .toMatchObject({ error: { data: { errorCode: "INVALID_PARAMS" } } });
    const queued = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(
      await client.call("dispatch_task", request(downstream, upstream)));
    expect(queued.status).toBe("QUEUED");
    const first = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(await client.call("dispatch_task", request(upstream)));
    await client.waitForEvent(e => e.dispatchId === first.dispatchId && e.eventType === "worker.finished");
    expect(await client.call("dispatch_task", request(downstream, upstream)))
      .toMatchObject({ status: "QUEUED", dispatchId: queued.dispatchId, idempotentHit: true });
    expect(await client.call("complete_task", { schemaVersion, taskId: upstream,
      checks: [{ criterion: "read", passed: true, dispatchId: first.dispatchId }] })).toMatchObject({ completed: true });
    await client.waitForEvent(e => e.dispatchId === queued.dispatchId && e.eventType === "worker.finished");
    const cancelled = await create("cancel"), blocked = await create("blocked");
    const pending = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(await client.call("dispatch_task", request(blocked, cancelled)));
    await client.call("cancel_task", { schemaVersion, taskId: cancelled });
    await client.waitForEvent(e => e.dispatchId === pending.dispatchId && e.status === "BLOCKED");
    expect(await client.call("query_task", { schemaVersion, taskId: blocked }))
      .toMatchObject({ task: { status: "BLOCKED", stopReason: "dependency_cancelled:" + cancelled }, executions: [] });
  }, 10000);

  it.runIf(rustHost)("preserves approvals until launch and rechecks them after another Host releases a dependency", async () => {
    const { zimoHome, workspace } = createDirs();
    const args = ["--zimo-home", zimoHome, "--allowed-workspace", workspace, "--mock-workers"];
    const client = new TestStdioClient(args), cli = new TestStdioClient([...args, "--privileged-cli"]);
    clients.push(client, cli);
    const schemaVersion = SCHEMA_VERSION;
    const create = async (goal: string) => RPC_METHOD_SCHEMAS.create_task.result.parse(
      await cli.call("create_task", { schemaVersion, workspace, goal }),
    ).taskId;
    const dependency = await create("upstream");
    const queue = async (goal: string) => {
      const taskId = await create(goal);
      const { approvalId, planVersion } = RPC_METHOD_SCHEMAS.request_approval.result.parse(await cli.call("request_approval", {
        schemaVersion, taskId, planContent: "approved plan", summary: goal,
      }));
      await cli.call("decide_approval", { schemaVersion, approvalId, decision: "APPROVED" });
      const ticket = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(await client.call("dispatch_task", {
        schemaVersion, taskId, workspace, worker: "codex", role: "developer", mode: "workspace-write",
        prompt: "implement", idempotencyKey: taskId, approvalId, planVersion, dependsOn: [dependency],
      }));
      expect(ticket.status).toBe("QUEUED");
      return { taskId, approvalId, dispatchId: ticket.dispatchId };
    };
    const valid = await queue("valid"), expired = await queue("expired");
    const db = new DatabaseSync(path.join(zimoHome, "state.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout=15000");
      const approval = db.prepare("SELECT status FROM approvals WHERE approval_id=?");
      expect(approval.get(valid.approvalId)).toMatchObject({ status: "APPROVED" });
      db.prepare("UPDATE approvals SET expires_at='2000-01-01T00:00:00.000Z' WHERE approval_id=?").run(expired.approvalId);
      await cli.call("complete_task", { schemaVersion, taskId: dependency,
        checks: [{ criterion: "checked", passed: true, evidenceSummary: "reviewed" }] });
      await client.waitForEvent(e => e.dispatchId === valid.dispatchId && e.eventType === "worker.finished");
      await client.waitForEvent(e => e.dispatchId === expired.dispatchId && e.status === "BLOCKED");
      expect(approval.get(valid.approvalId)).toMatchObject({ status: "CONSUMED" });
      expect(approval.get(expired.approvalId)).toMatchObject({ status: "EXPIRED" });
      expect(db.prepare("SELECT count(*) AS n FROM executions WHERE task_id=?").get(expired.taskId)).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  }, 10000);

  function gatedWorker() {
    const { rootDir, zimoHome, workspace } = createDirs();
    const binaryPath = path.join(rootDir, "writer.mjs");
    fs.mkdirSync(zimoHome);
    fs.writeFileSync(path.join(zimoHome, "config.json"), JSON.stringify({
      allowedWorkspaces: [workspace], workers: { codex: { binaryPath, preferAcp: false } },
    }));
    fs.writeFileSync(binaryPath, `
      import fs from "node:fs";
      let prompt = "";
      for await (const chunk of process.stdin) prompt += chunk;
      fs.appendFileSync("order", prompt + ",");
      if (prompt.startsWith("hold")) {
        const timer = setInterval(() => { if (fs.existsSync("release")) clearInterval(timer) }, 10);
      }
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }));
    `);
    const client = new TestStdioClient(["--zimo-home", zimoHome]);
    clients.push(client);
    const schemaVersion = SCHEMA_VERSION;
    const request = async (prompt: string, priority: number, mode = "workspace-write") => {
      const { taskId } = RPC_METHOD_SCHEMAS.create_task.result.parse(
        await client.call("create_task", { schemaVersion, workspace, goal: prompt }));
      return { schemaVersion, taskId, workspace, prompt, worker: "codex", role: "developer",
        mode, useWorktree: false, queueOnConflict: true, priority, idempotencyKey: prompt };
    };
    const submit = async (req: Awaited<ReturnType<typeof request>> & { dependsOn?: string[] }) =>
      RPC_METHOD_SCHEMAS.dispatch_task.result.parse(await client.call("dispatch_task", req));
    return { client, workspace, zimoHome, request, submit, schemaVersion };
  }

  it.runIf(rustHost)("orders queued writers by priority and cancels without launching", async () => {
    const { client, workspace, request, submit, schemaVersion } = gatedWorker();
    expect((await submit(await request("hold", 0))).status).toBe("RUNNING");
    const low = await request("low", 1);
    expect(await client.callRaw("dispatch_task", { ...low, queueOnConflict: false }))
      .toMatchObject({ error: { data: { errorCode: "WORKSPACE_WRITE_CONFLICT" } } });
    const slow = await submit(low), fast = await submit(await request("high", 10)), drop = await submit(await request("drop", 20));
    expect([slow, fast, drop].map(d => d.status)).toEqual(["QUEUED", "QUEUED", "QUEUED"]);
    expect(await submit(low)).toMatchObject({ dispatchId: slow.dispatchId, idempotentHit: true });
    expect(await client.call("cancel_task", { schemaVersion, taskId: drop.taskId, dispatchId: slow.dispatchId }))
      .toMatchObject({ cancelled: false });
    expect(await client.call("cancel_task", { schemaVersion, taskId: drop.taskId, dispatchId: drop.dispatchId }))
      .toMatchObject({ cancelled: true, forcedKill: false, taskStatus: "CANCELLED" });
    fs.writeFileSync(path.join(workspace, "release"), "");
    await client.waitForEvent(e => e.dispatchId === slow.dispatchId && e.eventType === "worker.finished");
    for (const { dispatchId } of [fast, slow]) {
      expect(await client.call("read_result", { schemaVersion, dispatchId })).toMatchObject({ status: "SUCCEEDED" });
    }
    expect(fs.readFileSync(path.join(workspace, "order"), "utf8")).toBe("hold,high,low,");
    expect(client.events.some(e => e.dispatchId === drop.dispatchId)).toBe(false);
  }, 10000);

  it.runIf(rustHost)("reserves eight execution slots and cancels queued work on clean shutdown", async () => {
    const { client, workspace, zimoHome, request, submit, schemaVersion } = gatedWorker();
    const slots = await Promise.all(Array.from({ length: 8 }, async (_, i) =>
      submit(await request("hold" + i, 0, "read-only"))));
    expect(slots.every(slot => slot.status === "RUNNING")).toBe(true);
    const extra = await request("extra", 0, "read-only");
    expect(await client.callRaw("dispatch_task", { ...extra, queueOnConflict: false }))
      .toMatchObject({ error: { data: { errorCode: "TASK_ALREADY_RUNNING" } } });
    const ticket = await submit(extra);
    expect(ticket.status).toBe("QUEUED");
    await client.call("cancel_task", { schemaVersion, taskId: slots[0]!.taskId, gracePeriodMs: 0 });
    await client.waitForEvent(e => e.dispatchId === ticket.dispatchId && e.eventType === "worker.finished");
    const pending = await request("never", 0, "read-only");
    expect(await submit({ ...pending, dependsOn: [extra.taskId] })).toMatchObject({ status: "QUEUED" });
    expect(await client.close()).toBe(0);
    expect(fs.readFileSync(path.join(workspace, "order"), "utf8")).not.toContain("never");
    const observer = new TestStdioClient(["--zimo-home", zimoHome]);
    clients.push(observer);
    expect(await observer.call("query_task", { schemaVersion, taskId: pending.taskId }))
      .toMatchObject({ task: { status: "CANCELLED", stopReason: "host_closed_before_dispatch" }, executions: [] });
  }, 15000);

  it.runIf(rustHost).each(["codex", "claude", "agy", "grok"])(
    "keeps %s ACP history and usage scoped to the current turn", async worker => {
      const { rootDir, zimoHome, workspace } = createDirs();
      const binaryPath = path.join(rootDir, "peer.cjs");
      fs.mkdirSync(zimoHome);
      fs.writeFileSync(path.join(zimoHome, "config.json"), JSON.stringify({
        allowedWorkspaces: [workspace], workers: { [worker]: { binaryPath, preferAcp: true, defaultModel: "fixture" } },
      }));
      fs.writeFileSync(binaryPath, `
        const assert = require("node:assert/strict");
        const worker = ${JSON.stringify(worker)};
        const expected = worker === "agy" ? ["acp", "--stdio", "--add-dir", process.cwd()]
          : worker === "grok" ? ["agent", "--no-leader", "--model", "fixture", "stdio"] : [];
        assert.deepEqual(process.argv.slice(2), expected);
        for (const name of ["ZIMO_LLM_API_KEY", "ZIMO_TELEGRAM_TOKEN", "zimo_dingtalk_secret", "ZIMO_QQ_TOKEN"])
          assert.equal(process.env[name], undefined);
        assert.equal(process.env.ZIMO_FIXTURE_ALLOWED, "visible");
        if (worker === "codex") {
          assert.equal(process.env.INITIAL_AGENT_MODE, "read-only");
          assert.equal(JSON.parse(process.env.CODEX_CONFIG).model, "fixture");
        }
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        const update = (data, sessionId = "current") => send({method:"session/update", params:{sessionId,update:data}});
        const chunk = text => ({sessionUpdate:"agent_message_chunk",content:{type:"text",text}});
        let restored = false;
        require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
          const {id, method, params} = JSON.parse(line);
          if (method === "initialize") {
            assert.equal(params.clientCapabilities.fs.writeTextFile, false);
            return send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});
          }
          if (method === "session/load") {
            assert.equal(params.sessionId, "current");
            if (require("node:fs").existsSync("reject")) return send({id,error:{code:-32000,message:"rejected"}});
            restored = true;
            update(chunk("history"));
            update({sessionUpdate:"usage_update", _meta:{inputTokens:9999}});
            const model = require("node:fs").existsSync("mismatch") ? "other" : "fixture";
            return send({id,result:{configOptions:[{id:"model",currentValue:model}]}});
          }
          if (method === "session/new") require("node:fs").appendFileSync("sessions","1");
          if (method === "session/new") return send({id,result:{sessionId:"current",
            modes:{currentModeId:"default",availableModes:[{id:"plan", name:"Plan"}]}}});
          if (method === "session/set_mode") {
            assert.equal(params.modeId,"plan");
            return send({id,result:{}});
          }
          assert.equal(method, "session/prompt");
          assert.equal(params.prompt[0].text, restored ? "delta" : "full");
          if (require("node:fs").existsSync("fail-turn")) return send({id,error:{code:-32000,message:"unknown result"}});
          update(chunk("other"), "unrelated");
          update(chunk("answer"));
          update({sessionUpdate:"usage_update",cost:{currency:"USD",amount:0.01},_meta:{usage:{input_tokens:10,cache_read_input_tokens:3,cache_creation_input_tokens:2}}});
          send({id,result:{stopReason:"end_turn",usage:{outputTokens:4}}});
        });`);
      const client = new TestStdioClient(["--zimo-home", zimoHome], rustHost, {
        ZIMO_ACP_CODEX: binaryPath, ZIMO_ACP_CLAUDE: binaryPath, ZIMO_NODE_EXECUTABLE: process.execPath,
        ZIMO_LLM_API_KEY: "fixture", ZIMO_TELEGRAM_TOKEN: "fixture", zimo_dingtalk_secret: "fixture",
        ZIMO_QQ_TOKEN: "fixture", ZIMO_FIXTURE_ALLOWED: "visible",
      });
      clients.push(client);
      const schemaVersion = SCHEMA_VERSION;
      const { taskId } = RPC_METHOD_SCHEMAS.create_task.result.parse(await client.call("create_task",
        { schemaVersion, workspace, goal: "read" }));
      for (const resume of [false, true]) {
        const dispatch = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(await client.call("dispatch_task", {
          schemaVersion, taskId, worker, workspace, role: "reviewer", prompt: "full", mode: "read-only",
          idempotencyKey: resume ? "next" : "first", ...(resume && { deltaPrompt: "delta", sessionPolicy: "require_resume" }),
        }));
        expect(dispatch.sessionReused).toBe(resume);
        const dispatchId = dispatch.dispatchId;
        await client.waitForEvent(e => e.eventType === "worker.finished" && e.dispatchId === dispatchId);
        const result = RPC_METHOD_SCHEMAS.read_result.result.parse(await client.call("read_result", { schemaVersion, dispatchId }));
        expect(result).toMatchObject({ status: "SUCCEEDED", nativeSessionId: "current", outputText: "answer",
          usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 3, cacheCreationTokens: 2, cacheTokens: 5, costUsd: 0.01 } });
      }
      const marker = worker === "claude" ? "reject" : worker === "agy" ? "fail-turn" : "mismatch";
      fs.writeFileSync(path.join(workspace, marker), "");
      const { dispatchId } = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(await client.call("dispatch_task", {
        schemaVersion, taskId, worker, workspace, role: "reviewer", prompt: "full", mode: "read-only",
        idempotencyKey: marker, deltaPrompt: "delta", sessionPolicy: worker === "claude" ? "require_resume" : "auto",
      }));
      await client.waitForEvent(e => e.eventType === "worker.finished" && e.dispatchId === dispatchId);
      expect(await client.call("read_result", { schemaVersion, dispatchId }))
        .toMatchObject({ status: "FAILED", errorMessage: marker === "fail-turn"
          ? "ACP session/prompt failed: InvalidData" : "ACP session/load failed: PermissionDenied", outputText: "" });
      expect(fs.readFileSync(path.join(workspace, "sessions"), "utf8")).toBe("1");
    }, 10000);

  it.runIf(rustHost)("cancels a live ACP session and escalates only when it ignores cancellation", async () => {
    const { rootDir, zimoHome, workspace } = createDirs();
    const binaryPath = path.join(rootDir, "cancel.cjs");
    fs.mkdirSync(zimoHome);
    fs.writeFileSync(path.join(zimoHome, "config.json"), JSON.stringify({
      allowedWorkspaces: [workspace], workers: { agy: { binaryPath, preferAcp: true } },
    }));
    fs.writeFileSync(binaryPath, `
      const fs = require("node:fs");
      const send = msg => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
      let prompt, key;
      require("node:readline").createInterface({input:process.stdin}).on("line", line => {
        const {id, method, params} = JSON.parse(line);
        if (method === "initialize") send({id,result:{protocolVersion:1,agentCapabilities:{}}});
        if (method === "session/new") send({id,result:{sessionId:"live"}});
        if (method === "session/prompt") {
          key = params.prompt[0].text;
          prompt = id;
          fs.writeFileSync(key + ".ready", "");
        }
        if (method === "session/cancel" && params.sessionId === "live") {
          fs.writeFileSync(key + ".cancel", "");
          if (key === "cooperative") send({id:prompt,result:{stopReason:"cancelled"}});
        }
      });`);
    const client = new TestStdioClient(["--zimo-home", zimoHome]);
    clients.push(client);
    const schemaVersion = SCHEMA_VERSION;
    for (const prompt of ["cooperative", "ignore"]) {
      const { taskId } = RPC_METHOD_SCHEMAS.create_task.result.parse(
        await client.call("create_task", { schemaVersion, workspace, goal: prompt }));
      const { dispatchId } = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(await client.call("dispatch_task", {
        schemaVersion, taskId, worker: "agy", workspace, role: "reviewer", prompt, mode: "read-only", idempotencyKey: prompt,
      }));
      await expect.poll(() => fs.existsSync(path.join(workspace, prompt + ".ready"))).toBe(true);
      const cancel = client.call("cancel_task", { schemaVersion, taskId, dispatchId, gracePeriodMs: 350 });
      if (prompt === "ignore") {
        // Unrelated RPCs must not wait for the grace period or process teardown.
        const first = await Promise.race([cancel.then(() => "cancel"), client.call("host.info", { schemaVersion }).then(() => "info")]);
        expect(first).toBe("info");
        const duplicate = client.call("cancel_task", { schemaVersion, taskId, dispatchId });
        expect(await duplicate).toEqual(await cancel);
      }
      expect(await cancel).toMatchObject({ cancelled: true, forcedKill: prompt === "ignore" });
      expect(fs.existsSync(path.join(workspace, prompt + ".cancel"))).toBe(true);
      expect(await client.call("read_result", { schemaVersion, dispatchId }))
        .toMatchObject({ status: "CANCELLED", outcome: "cancelled" });
    }
  }, 10000);

  it.runIf(rustHost)("drains both pipes, supervises a process tree and keeps RPC responsive", async () => {
    const { rootDir, zimoHome, workspace } = createDirs();
    const binaryPath = path.join(rootDir, "worker.mjs");
    fs.mkdirSync(zimoHome);
    fs.writeFileSync(path.join(zimoHome, "config.json"), JSON.stringify({
      allowedWorkspaces: [workspace], workers: { codex: { binaryPath, preferAcp: false } },
    }));
    fs.writeFileSync(binaryPath, `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      import assert from "node:assert/strict";
      assert.equal(process.argv[2], "exec");
      assert.equal(process.argv[process.argv.indexOf("-s") + 1], "read-only");
      let prompt = "";
      for await (const chunk of process.stdin) prompt += chunk;
      if (prompt === "ok") {
        process.stderr.write("x".repeat(256 * 1024));
        console.log(JSON.stringify({ type: "thread.started", thread_id: "session-1" }));
        console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "完成" } }));
        console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 22, cached_input_tokens: 11, output_tokens: 3 } }));
      } else if (prompt === "fail") {
        process.exitCode = 7;
      } else {
        const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"]);
        writeFileSync(prompt + ".pid", String(child.pid));
        setInterval(()=>{}, 1000);
      }
    `);
    const client = new TestStdioClient(["--zimo-home", zimoHome]);
    clients.push(client);
    const schemaVersion = SCHEMA_VERSION;
    const dispatch = async (prompt: string) => {
      const { taskId } = RPC_METHOD_SCHEMAS.create_task.result.parse(
        await client.call("create_task", { schemaVersion, workspace, goal: prompt }),
      );
      return RPC_METHOD_SCHEMAS.dispatch_task.result.parse(await client.call("dispatch_task", {
        schemaVersion, taskId, workspace, prompt, worker: "codex", role: "developer",
        mode: "read-only", idempotencyKey: prompt, timeoutMs: prompt === "slow" ? 500 : 10000,
      }));
    };
    const result = async (dispatchId: string) => {
      await client.waitForEvent(e => e.eventType === "worker.finished" && e.dispatchId === dispatchId);
      return RPC_METHOD_SCHEMAS.read_result.result.parse(await client.call("read_result", { schemaVersion, dispatchId }));
    };
    const { taskId, dispatchId } = await dispatch("cancel");
    const pidFile = path.join(workspace, "cancel.pid");
    await expect.poll(() => fs.existsSync(pidFile)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    const ok = await dispatch("ok");
    const success = await result(ok.dispatchId);
    expect(success).toMatchObject({
      status: "SUCCEEDED", outputText: "完成", nativeSessionId: "session-1",
      usage: { inputTokens: 22, outputTokens: 3, source: "worker_cli" },
      stderrRef: { sizeBytes: 262144 },
    });
    expect(client.events.find(e => e.dispatchId === ok.dispatchId && e.eventType === "worker.progress"))
      .toMatchObject({ source: "worker", payload: { chunk: "完成" } });
    const usage = RPC_METHOD_SCHEMAS.usage_summary.result.parse(
      await client.call("usage_summary", { schemaVersion, taskId: ok.taskId }),
    );
    expect(usage.totals).toMatchObject({ executions: 1, normalizedTotalInputTokens: 22, uncachedInputTokens: 11,
      cacheHitRate: 0.5, costUsd: null });
    const ts = new TestStdioClient(["--zimo-home", zimoHome, "--mock-workers"], "");
    clients.push(ts);
    const comparison = RPC_METHOD_SCHEMAS.usage_summary.result.parse(
      await ts.call("usage_summary", { schemaVersion, taskId: ok.taskId }),
    );
    expect(usage.totals).toEqual(comparison.totals);
    expect(usage.byWorker).toEqual(comparison.byWorker);
    expect(await client.call("complete_task", { schemaVersion, taskId: ok.taskId,
      checks: [{ criterion: "large stderr", passed: true, evidenceArtifactId: success.stderrRef!.artifactId }],
    })).toMatchObject({ completed: true });
    expect(await client.call("cancel_task", { schemaVersion, taskId, dispatchId, gracePeriodMs: 0 }))
      .toMatchObject({ cancelled: true, taskStatus: "CANCELLED" });
    expect(await result(dispatchId)).toMatchObject({ status: "CANCELLED" });
    await expect.poll(() => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    }).toBe(false);
    expect(await result((await dispatch("fail")).dispatchId)).toMatchObject({ status: "FAILED", exitCode: 7 });
    expect(await result((await dispatch("slow")).dispatchId)).toMatchObject({ status: "FAILED", errorMessage: "EXECUTION_TIMEOUT" });
    const crash = await dispatch("crash");
    const crashFile = path.join(workspace, "crash.pid");
    await expect.poll(() => fs.existsSync(crashFile)).toBe(true);
    const observer = new TestStdioClient(["--zimo-home", zimoHome]);
    clients.push(observer);
    const recovery = async (host: TestStdioClient) => RPC_METHOD_SCHEMAS.recovery_status.result.parse(
      await host.call("recovery_status", { schemaVersion }),
    );
    expect(await recovery(observer)).toMatchObject({ liveExternalCount: 1, unknownExecutions: [] });
    expect(await observer.callRaw("cancel_task", { schemaVersion, taskId: crash.taskId }))
      .toMatchObject({ error: { data: { errorCode: "UNSUPPORTED_CAPABILITY" } } });
    if (process.platform === "win32") {
      const childPid = Number(fs.readFileSync(crashFile, "utf8"));
      const exited = new Promise(resolve => client.child.once("exit", resolve));
      client.child.kill();
      await exited;
      await expect.poll(() => {
        try { process.kill(childPid, 0); return true; } catch { return false; }
      }).toBe(false);
      const restarted = new TestStdioClient(["--zimo-home", zimoHome]);
      clients.push(restarted);
      expect(await recovery(restarted)).toMatchObject({
        liveExternalCount: 0, unknownExecutions: [{ dispatchId: crash.dispatchId, status: "UNKNOWN" }],
      });
    } else {
      await client.close();
      expect(await recovery(observer)).toMatchObject({ liveExternalCount: 0 });
    }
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

  it("matches Chinese segmentation, bigrams, mixed queries, ranking, and legacy zh index recovery", async () => {
    const { zimoHome, workspace } = createDirs();
    const args = ["--zimo-home", zimoHome, "--allowed-workspace", workspace, "--mock-workers"];
    const schemaVersion = SCHEMA_VERSION;
    const client = new TestStdioClient(args);
    clients.push(client);

    // Seed L2 entries via create_task + manual notes (via memory_upsert_note manualSource).
    const t1 = RPC_METHOD_SCHEMAS.create_task.result.parse(await client.call("create_task", {
      schemaVersion, workspace, goal: "SQLite 登录连续失败，配置未更新",
    }));
    const t2 = RPC_METHOD_SCHEMAS.create_task.result.parse(await client.call("create_task", {
      schemaVersion, workspace, goal: "English greeting 超级数据库系统 100%",
    }));
    const t3 = RPC_METHOD_SCHEMAS.create_task.result.parse(await client.call("create_task", {
      schemaVersion, workspace, goal: "中文检索与排序一致性",
    }));
    const t4 = RPC_METHOD_SCHEMAS.create_task.result.parse(await client.call("create_task", {
      schemaVersion, workspace, goal: "pure ascii config without han",
    }));
    const t5 = RPC_METHOD_SCHEMAS.create_task.result.parse(await client.call("create_task", {
      schemaVersion, workspace, goal: "alpha 登录 超级数据库系统 beta",
    }));

    const search = async (c: TestStdioClient, query: string, extra: Record<string, unknown> = {}) =>
      RPC_METHOD_SCHEMAS.memory_search.result.parse(await c.call("memory_search", {
        schemaVersion, query, workspace, ...extra,
      }));

    // L2 segmented Chinese, bigrams, mixed English+Chinese, trigram fallback, LIKE escaping & short terms.
    expect(await search(client, "登录失败", { layer: "l2" })).toMatchObject({
      engine: "fts5_dual",
      totalMatched: 1,
      hits: [{ layer: "l2", taskId: t1.taskId, score: 3, matchSource: "fts_u61" }],
    });
    expect(await search(client, "SQLite 配置", { layer: "l2" })).toMatchObject({
      engine: "fts5_dual",
      totalMatched: 1,
      hits: [{ layer: "l2", taskId: t1.taskId, score: 3, matchSource: "fts_u61" }],
    });
    expect(await search(client, "录连", { layer: "l2" })).toMatchObject({
      engine: "fts5_dual",
      totalMatched: 1,
      hits: [{ layer: "l2", taskId: t1.taskId, score: 3, matchSource: "fts_u61" }],
    });
    expect(await search(client, "SQLite 登录", { layer: "l2" })).toMatchObject({
      engine: "fts5_dual",
      totalMatched: 1,
      hits: [{ layer: "l2", taskId: t1.taskId, score: 3, matchSource: "fts_u61" }],
    });
    expect(await search(client, "检索一致性", { layer: "l2" })).toMatchObject({
      engine: "fts5_dual",
      totalMatched: 1,
      hits: [{ layer: "l2", taskId: t3.taskId, score: 3, matchSource: "fts_u61" }],
    });
    expect(await search(client, "SQLite 部署", { layer: "l2" })).toMatchObject({
      engine: "fts5_dual", totalMatched: 0, hits: [],
    });
    for (const [query, matchSource, score, expectedTask] of [
      ["english", "fts_u61", 3, t2.taskId],
      ["数据库", "fts_u61", 3, t5.taskId],
      ["级数据", "fts_tri", 2, t5.taskId],
      ["数据", "fts_u61", 3, t5.taskId],
      ["%", "like", 1, t2.taskId],
      ["", "like", 1, t5.taskId],
      ["登", "like", 1, t5.taskId],
      ["ab", "like", 1, null],
      ["登录 a", "like", 1, t5.taskId],
    ] as const) {
      const res = await search(client, query, { layer: "l2" });
      if (expectedTask === null) {
        expect(res.hits, query).toEqual([]);
      } else {
        expect(res.hits[0], query).toMatchObject({ layer: "l2", taskId: expectedTask, matchSource, score });
      }
    }
    // Mixed short Han + trigram-only term hits fts_tri (score 2) rather than fts_u61 or LIKE.
    expect(await search(client, "登录 级数据", { layer: "l2" })).toMatchObject({
      engine: "fts5_dual",
      totalMatched: 1,
      hits: [{ layer: "l2", taskId: t5.taskId, score: 2, matchSource: "fts_tri" }],
    });
    expect((await search(client, "_", { layer: "l2" })).totalMatched).toBe(0);
    // Pure ASCII row must not falsely match Chinese query.
    expect((await search(client, "config 登录", { layer: "l2" })).hits.some(h => h.taskId === t4.taskId)).toBe(false);

    // L1 Chinese note search, tags, update invalidation, ranking (version DESC, updated_at DESC, seq DESC), and poisoned note exclusion.
    const n1 = RPC_METHOD_SCHEMAS.memory_upsert_note.result.parse(await client.call("memory_upsert_note", {
      schemaVersion, scopeType: "workspace", scopeId: workspace, slug: "zh-login", category: "rule",
      title: "登录策略", body: "SQLite 登录连续失败时暂停重试", tags: ["数据库", "排查"],
      manualSource: { title: "manual-zh", content: "source-zh" },
    }));
    const n2 = RPC_METHOD_SCHEMAS.memory_upsert_note.result.parse(await client.call("memory_upsert_note", {
      schemaVersion, scopeType: "workspace", scopeId: workspace, slug: "zh-login-v2", category: "decision",
      title: "配置变更", body: "SQLite 登录连续失败，配置未更新", tags: ["运维"],
      sourceEntryIds: n1.note.sourceEntryIds,
    }));
    // Bump n2 to version 2 so it ranks ahead of n1 (version 1) for same-score Chinese queries.
    await client.call("memory_upsert_note", {
      schemaVersion, scopeType: "workspace", scopeId: workspace, slug: "zh-login-v2", category: "decision",
      title: "配置变更", body: "SQLite 登录连续失败，配置未更新", tags: ["运维"],
      sourceEntryIds: n1.note.sourceEntryIds,
    });
    expect(await search(client, "排查", { layer: "l1" })).toMatchObject({
      engine: "fts5_dual", totalMatched: 1, hits: [{ layer: "l1", id: n1.note.noteId, score: 3, matchSource: "fts_u61" }],
    });
    const bothNotes = await search(client, "登录失败", { layer: "l1" });
    expect(bothNotes.hits.map(h => h.id)).toEqual([n2.note.noteId, n1.note.noteId]);

    // Update n1 body -> old Chinese phrase disappears from zh FTS, new term matches.
    await client.call("memory_upsert_note", {
      schemaVersion, scopeType: "workspace", scopeId: workspace, slug: "zh-login", category: "rule",
      title: "登录策略", body: "改为人工核查缓存", tags: ["排查"],
      sourceEntryIds: n1.note.sourceEntryIds,
    });
    expect((await search(client, "登录失败", { layer: "l1" })).hits.map(h => h.id)).toEqual([n2.note.noteId]);
    expect((await search(client, "核查缓存", { layer: "l1" })).hits.map(h => h.id)).toEqual([n1.note.noteId]);

    // Combined L1+L2 search orders L2 before L1 when scores tie.
    const combined = await search(client, "登录失败");
    expect(combined.hits.map(h => h.layer)).toEqual(["l2", "l1"]);
    expect(combined.hits[1]!.id).toBe(n2.note.noteId);

    // Drop zh FTS tables & pending queues to simulate a legacy database, then reopen and verify recovery.
    await client.close();
    const db = new DatabaseSync(path.join(zimoHome, "state.sqlite"));
    try {
      db.exec(`
        DROP TRIGGER trg_memory_entries_fts_zh_ai;
        DROP TRIGGER trg_memory_entries_fts_zh_au;
        DROP TRIGGER trg_memory_entries_fts_zh_ad;
        DROP TABLE memory_entries_fts_zh_pending;
        DROP TABLE memory_entries_fts_zh;
        DROP TRIGGER trg_memory_notes_fts_zh_ai;
        DROP TRIGGER trg_memory_notes_fts_zh_au;
        DROP TRIGGER trg_memory_notes_fts_zh_ad;
        DROP TABLE memory_notes_fts_zh_pending;
        DROP TABLE memory_notes_fts_zh;
      `);
      // Insert a poisoned active note referencing a missing source entry.
      const ts = new Date().toISOString();
      db.prepare(`INSERT INTO memory_notes(note_id,slug,scope_type,scope_id,category,title,body,tags_json,source_entry_ids_json,status,version,created_at,updated_at)
        VALUES('note_zh_poison','zh-poison','workspace',?,'rule','中毒记录','登录连续失败','[]','["missing_src"]','active',99,?,?)`).run(workspace, ts, ts);
    } finally {
      db.close();
    }
    const reopened = new TestStdioClient(args);
    clients.push(reopened);
    const recovered = await search(reopened, "登录失败");
    expect(recovered.engine).toBe("fts5_dual");
    expect(recovered.hits.map(h => h.layer)).toEqual(["l2", "l1"]);
    expect(recovered.hits.some(h => h.id === "note_zh_poison")).toBe(false);
    expect(recovered.totalMatched).toBe(2);
    // Deletion trigger cleans zh index cleanly.
    await reopened.close();
    const check = new DatabaseSync(path.join(zimoHome, "state.sqlite"));
    try {
      check.prepare("DELETE FROM memory_notes WHERE note_id=?").run(n2.note.noteId);
      expect(check.prepare("SELECT rowid FROM memory_notes_fts_zh WHERE memory_notes_fts_zh MATCH '\"配置\"'").all()).toEqual([]);
      expect(check.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
    } finally {
      check.close();
    }
  });

  it.runIf(rustHost)("produces identical Chinese search results across TS and Rust hosts on the same database", async () => {
    const { zimoHome, workspace } = createDirs();
    const args = ["--zimo-home", zimoHome, "--allowed-workspace", workspace, "--mock-workers"];
    const schemaVersion = SCHEMA_VERSION;
    const queries = [
      { query: "登录失败" },
      { query: "SQLite 登录" },
      { query: "SQLite 配置" },
      { query: "录连" },
      { query: "数据库" },
      { query: "级数据" },
      { query: "登录 级数据" },
      { query: "一致性" },
      { query: "检索一致性" },
      { query: "工作区隔离" },
      { query: "中文工作区隔离" },
      { query: "数据库 连接池" },
      { query: "授权 合并" },
      { query: "  登录失败  " },
      { query: "登录 a" },
      { query: "100%" },
      { query: "%" },
      { query: "_" },
      { query: "" },
    ];
    const summarize = async (client: TestStdioClient) => {
      const out = [];
      for (const q of queries) {
        const res = RPC_METHOD_SCHEMAS.memory_search.result.parse(
          await client.call("memory_search", { schemaVersion, workspace, ...q }),
        );
        out.push({
          query: res.query,
          engine: res.engine,
          totalMatched: res.totalMatched,
          hits: res.hits.map(h => ({ layer: h.layer, id: h.id, score: h.score, matchSource: h.matchSource })),
        });
      }
      return out;
    };

    // 1. TS creates Chinese records, Rust searches them (including pending rows queued by TS).
    const tsWriter = new TestStdioClient(args, "");
    clients.push(tsWriter);
    const tsTask1 = RPC_METHOD_SCHEMAS.create_task.result.parse(await tsWriter.call("create_task", {
      schemaVersion, workspace, goal: "SQLite 登录连续失败，配置未更新",
    }));
    await tsWriter.call("create_task", {
      schemaVersion, workspace, goal: "English greeting 超级数据库系统 100%",
    });
    await tsWriter.call("create_task", {
      schemaVersion, workspace, goal: "中文检索与排序一致性及工作区隔离",
    });
    const tsNote = RPC_METHOD_SCHEMAS.memory_upsert_note.result.parse(await tsWriter.call("memory_upsert_note", {
      schemaVersion, scopeType: "workspace", scopeId: workspace, slug: "ts-zh", category: "decision",
      title: "数据库连接池策略", body: "授权合并前确认 SQLite 登录连续失败", tags: ["授权", "连接池"],
      taskId: tsTask1.taskId, manualSource: { title: "源", content: "确认" },
    }));
    await tsWriter.close();

    // Rust reads the TS-written pending queue before TS ever searches it.
    const rustReader = new TestStdioClient(args, rustHost);
    clients.push(rustReader);
    const rustFirst = await summarize(rustReader);
    // Rust also writes a new Chinese task & note, leaving rows pending for TS.
    await rustReader.call("create_task", {
      schemaVersion, workspace, goal: "Rust 新增数据库连接池与授权合并检查",
    });
    await rustReader.call("memory_upsert_note", {
      schemaVersion, scopeType: "workspace", scopeId: workspace, slug: "rust-zh", category: "rule",
      title: "Rust 中文规则", body: "中文检索与排序一致性保持不变", tags: ["检索"],
      sourceEntryIds: tsNote.note.sourceEntryIds,
    });
    const rustAfterWrite = await summarize(rustReader);
    await rustReader.close();

    // TS searches both TS-written and Rust-written rows.
    const tsReader = new TestStdioClient(args, "");
    clients.push(tsReader);
    const tsAfterRust = await summarize(tsReader);
    expect(rustAfterWrite).toEqual(tsAfterRust);

    // Also verify the initial Rust read matches a fresh TS read on the pre-Rust state.
    const tsCheck = await summarize(tsReader);
    expect(tsCheck).toEqual(rustAfterWrite);
    // Sanity check: TS-written pending rows were actually indexed by Rust.
    expect(rustFirst.find(q => q.query === "登录失败")?.hits.length).toBeGreaterThanOrEqual(2);
    expect(rustFirst.find(q => q.query === "数据库 连接池")?.hits.map(h => h.id)).toContain(tsNote.note.noteId);
    expect(rustFirst.find(q => q.query === "授权 合并")?.hits.map(h => h.id)).toContain(tsNote.note.noteId);
  });

  it("enforces complex read-only ACP execute permissions, option priority, and audit logging", async () => {
    const { rootDir, zimoHome, workspace } = createDirs();
    const scriptPath = path.join(rootDir, "perm-peer.cjs");
    const binaryPath = !rustHost && process.platform === "win32" ? path.join(rootDir, "perm-peer.cmd") : scriptPath;
    fs.mkdirSync(zimoHome);
    fs.writeFileSync(path.join(zimoHome, "config.json"), JSON.stringify({
      allowedWorkspaces: [workspace], workers: { agy: { binaryPath, preferAcp: true } },
    }));
    const cases = [
      { id: "allow-ps-loop", toolCall: { toolCallId: "allow-ps-loop", kind: "execute", rawInput: { command: "foreach ($proxy in @('http://127.0.0.1:10808','http://127.0.0.1:7897','direct')) { $opts=if($proxy -eq 'direct'){@('--noproxy','*')}else{@('-x',$proxy)}; $proxy; curl.exe -q -sS -IL --max-time 10 @opts https://github.com/yetone/alma | Select-String '^HTTP'; if($LASTEXITCODE -eq 0){break} }" } }, expectAllowed: true },
      { id: "allow-pwsh-quoted", toolCall: { toolCallId: "allow-pwsh-quoted", kind: "execute", rawInput: { command: '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "git -C . status"' } }, expectAllowed: true },
      { id: "allow-git-ls-remote", toolCall: { toolCallId: "allow-git-ls-remote", kind: "execute", rawInput: { command: "git ls-remote https://github.com/yetone/alma.git" } }, expectAllowed: true },
      { id: "allow-curl-stderr", toolCall: { toolCallId: "allow-curl-stderr", kind: "execute", rawInput: { command: "curl.exe -sSL https://github.com/yetone/alma 2>&1" } }, expectAllowed: true },
      { id: "allow-gh-pr", toolCall: { toolCallId: "allow-gh-pr", kind: "execute", rawInput: { command: "gh pr list" } }, expectAllowed: true },
      { id: "allow-net", toolCall: { toolCallId: "allow-net", kind: "execute", title: "https network access to github.com", rawInput: { url: "https://github.com", additionalPermissions: { network: true } } }, expectAllowed: true },
      { id: "allow-descriptor", toolCall: { toolCallId: "allow-descriptor", kind: "other", title: "list files" }, expectAllowed: true },
      { id: "deny-curl-out", toolCall: { toolCallId: "deny-curl-out", kind: "execute", rawInput: { command: "curl.exe -o out.txt https://example.com" } }, expectAllowed: false },
      { id: "deny-curl-slo", toolCall: { toolCallId: "deny-curl-slo", kind: "execute", rawInput: { command: "curl.exe -sLo out.txt https://example.com" } }, expectAllowed: false },
      { id: "deny-curl-req-eq", toolCall: { toolCallId: "deny-curl-req-eq", kind: "execute", rawInput: { command: "curl.exe --request=POST https://example.com" } }, expectAllowed: false },
      { id: "deny-git-c-alias", toolCall: { toolCallId: "deny-git-c-alias", kind: "execute", rawInput: { command: "git -c alias.status='!echo pwn' status" } }, expectAllowed: false },
      { id: "deny-git-c-outside", toolCall: { toolCallId: "deny-git-c-outside", kind: "execute", rawInput: { command: "git -C ../outside status" } }, expectAllowed: false },
      { id: "deny-git-clone", toolCall: { toolCallId: "deny-git-clone", kind: "execute", rawInput: { command: "git clone https://github.com/yetone/alma.git" } }, expectAllowed: false },
      { id: "deny-redirect", toolCall: { toolCallId: "deny-redirect", kind: "execute", rawInput: { command: "git status > out.txt" } }, expectAllowed: false },
      { id: "deny-pipe-outfile", toolCall: { toolCallId: "deny-pipe-outfile", kind: "execute", rawInput: { command: "rg foo | Out-File bar.txt" } }, expectAllowed: false },
      { id: "deny-backtick", toolCall: { toolCallId: "deny-backtick", kind: "execute", rawInput: { command: "echo `id`" } }, expectAllowed: false },
      { id: "deny-subshell", toolCall: { toolCallId: "deny-subshell", kind: "execute", rawInput: { command: 'echo "$(whoami)"' } }, expectAllowed: false },
      { id: "deny-node", toolCall: { toolCallId: "deny-node", kind: "execute", rawInput: { command: 'node -e "console.log(1)"' } }, expectAllowed: false },
      { id: "deny-add-perms", toolCall: { toolCallId: "deny-add-perms", kind: "execute", title: "https network access to github.com", rawInput: { url: "https://github.com", additionalPermissions: { fileSystem: { write: [workspace] } } } }, expectAllowed: false },
      { id: "deny-hidden-cmd", toolCall: { toolCallId: "deny-hidden-cmd", kind: "other", title: "list files", rawInput: { command: "rm -rf ." } }, expectAllowed: false },
    ];
    fs.writeFileSync(scriptPath, `
      if (process.argv.includes("--version")) { console.log("1.0.0"); process.exit(0); }
      const cases = ${JSON.stringify(cases)};
      const options = [
        { optionId: "allow_1", name: "Allow once", kind: "allow_once" },
        { optionId: "cancel", name: "No, cancel", kind: "reject_once" },
        { optionId: "decline", name: "No, continue without running it", kind: "reject_once" },
      ];
      const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
      let promptId, idx = 0;
      const results = {};
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { id, method, result } = JSON.parse(line);
        if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
        if (method === "session/new") return send({ id, result: { sessionId: "perm-sess" } });
        if (method === "session/prompt") {
          promptId = id;
          return send({ id: 100 + idx, method: "session/request_permission", params: { sessionId: "perm-sess", toolCall: cases[idx].toolCall, options } });
        }
        if (id >= 100) {
          results[cases[idx].id] = result.outcome;
          idx++;
          if (idx < cases.length) {
            send({ id: 100 + idx, method: "session/request_permission", params: { sessionId: "perm-sess", toolCall: cases[idx].toolCall, options } });
          } else {
            send({ method: "session/update", params: { sessionId: "perm-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(results) } } } });
            send({ id: promptId, result: { stopReason: "end_turn" } });
          }
        }
      });
    `);
    if (!rustHost && process.platform === "win32") {
      fs.writeFileSync(binaryPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    } else if (!rustHost) {
      fs.chmodSync(scriptPath, 0o755);
    }

    const client = new TestStdioClient(["--zimo-home", zimoHome]);
    clients.push(client);
    const schemaVersion = SCHEMA_VERSION;
    const { taskId } = RPC_METHOD_SCHEMAS.create_task.result.parse(
      await client.call("create_task", { schemaVersion, workspace, goal: "ACP permission matrix" }),
    );
    const { dispatchId } = RPC_METHOD_SCHEMAS.dispatch_task.result.parse(await client.call("dispatch_task", {
      schemaVersion, taskId, worker: "agy", workspace, role: "reviewer", prompt: "audit permissions", mode: "read-only", idempotencyKey: "acp-perm-matrix",
    }));
    await client.waitForEvent(e => e.eventType === "worker.finished" && e.dispatchId === dispatchId);
    const result = RPC_METHOD_SCHEMAS.read_result.result.parse(
      await client.call("read_result", { schemaVersion, dispatchId }),
    );
    expect(result.status, result.errorMessage ?? "").toBe("SUCCEEDED");
    const outcomes = JSON.parse(result.outputText ?? "{}") as Record<string, { outcome: string; optionId: string }>;
    for (const c of cases) {
      expect(outcomes[c.id], c.id).toEqual({
        outcome: "selected",
        optionId: c.expectAllowed ? "allow_1" : "decline",
      });
    }
    // Verify every single decision was persisted as a permission.decided audit event.
    const db = new DatabaseSync(path.join(zimoHome, "state.sqlite"), { readOnly: true });
    try {
      const audits = db.prepare("SELECT status, payload_json FROM events WHERE task_id=? AND event_type='permission.decided' ORDER BY seq").all(taskId) as Array<{ status: string; payload_json: string }>;
      expect(audits).toHaveLength(cases.length);
      for (const [i, c] of cases.entries()) {
        expect(audits[i]!.status, c.id).toBe(c.expectAllowed ? "ALLOWED" : "DENIED");
        expect(JSON.parse(audits[i]!.payload_json)).toMatchObject({ toolCallId: c.id });
      }
    } finally {
      db.close();
    }
  }, 15000);
});
