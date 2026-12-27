import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import type { WorkerDispatchRequest, WorkerExecutionResult, WorkerName } from "@zimo/protocol";
import { HostClient, resolveDefaultRustHostPath } from "@zimo/runner";

export type FixturePeerResponse = Partial<WorkerExecutionResult> & {
  chunks?: string[];
  delayMs?: number;
  hang?: boolean;
};

export type FixtureRequest = Pick<WorkerDispatchRequest,
  "workspace" | "mode" | "prompt" | "nativeSessionId" | "dispatchId" | "artifactDir">;

export async function nativeWorker(home: string, workspace: string,
  handle: (name: WorkerName, req: FixtureRequest) => Promise<FixturePeerResponse>,
  rejectResume = false) {
  const pipe = process.platform === "win32" ? "\\\\.\\pipe\\zimo-" + randomUUID() : path.join(home, "peer.sock");
  const peer = path.join(import.meta.dirname, "fixture-peer.cjs");
  fs.mkdirSync(home, { recursive: true });
  const config = { binaryPath: peer, preferAcp: true, defaultModel: "fixture" };
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    workers: { codex: config, claude: config, agy: config, grok: { enabled: false } },
  }));
  const hostCommand = process.env["ZIMO_RUST_HOST"]?.trim() || resolveDefaultRustHostPath();
  const options = { zimoHome: home, hostCommand,
    hostArgs: ["--zimo-home", home, "--allowed-workspace", workspace],
    env: { ZIMO_ACP_CODEX: peer, ZIMO_ACP_CLAUDE: peer, ZIMO_NODE_EXECUTABLE: process.execPath,
      FIXTURE_PIPE: pipe, REJECT_RESUME: rejectResume ? "1" : "0" } };
  const client = new HostClient(options);
  const admin = new HostClient({ ...options, hostArgs: [...options.hostArgs, "--privileged-cli"] });
  const server = net.createServer(socket => {
    createInterface({ input: socket }).once("line", async line => {
      try {
        const req = JSON.parse(line);
        const db = new DatabaseSync(path.join(home, "state.sqlite"), { readOnly: true });
        const row = db.prepare("SELECT e.*,t.run_id FROM executions e JOIN tasks t USING(task_id) WHERE e.pid=? AND e.status='RUNNING'").get(req.pid);
        db.close();
        if (!row || row["workspace"] !== req.workspace) throw new Error("Unknown fixture process");
        const result = await handle(row["worker"] as WorkerName, { ...req, mode: row["mode"], dispatchId: row["dispatch_id"],
          artifactDir: path.join(home, "artifacts", String(row["run_id"]), String(row["task_id"]), String(row["dispatch_id"])) });
        socket.end(JSON.stringify(result) + "\n");
      } catch (error) {
        console.error(error);
        socket.destroy();
      }
    });
  });
  const close = async () => {
    await Promise.all([client.close(), admin.close()]);
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  };
  try {
    server.listen(pipe);
    await once(server, "listening");
    if ((await client.hostInfo()).hostImpl !== "rust") throw new Error("Expected Rust Host");
    return { client, admin, close };
  } catch (error) {
    await close();
    throw error;
  }
}
