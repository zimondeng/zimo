#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createHostService,
  createMockWorkerAdapters,
  StdioRpcServer,
  type MockWorkerBehavior,
} from "@zimo/host";
import type { WorkerName } from "@zimo/protocol";

function redirectConsoleToStderr(): void {
  const writeStderr = (...args: unknown[]): void => {
    const line = args
      .map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))
      .join(" ");
    process.stderr.write(`${line}\n`);
  };
  console.log = writeStderr;
  console.info = writeStderr;
  console.debug = writeStderr;
  console.warn = writeStderr;
}

const VALID_WORKERS = new Set<WorkerName>(["agy", "codex", "claude", "grok"]);

function isWorkerName(value: string): value is WorkerName {
  return VALID_WORKERS.has(value as WorkerName);
}

function parseArgs(argv: readonly string[]): {
  zimoHome: string;
  allowedWorkspaces: string[];
  privilegedCli: boolean;
  unavailableWorkers: WorkerName[];
  failingWorkers: WorkerName[];
  timing: Partial<Record<WorkerName, Partial<MockWorkerBehavior>>>;
  progressChunks: string[];
} {
  let zimoHome = process.env["ZIMO_HOME"] ?? path.join(os.homedir(), ".zimo");
  const allowedWorkspaces: string[] = [];
  let privilegedCli = false;
  const unavailableWorkers: WorkerName[] = [];
  const failingWorkers: WorkerName[] = [];
  const timing: Partial<Record<WorkerName, Partial<MockWorkerBehavior>>> = {};
  const progressChunks: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--zimo-home" && argv[i + 1]) {
      zimoHome = argv[i + 1]!;
      i += 1;
    } else if (arg === "--allowed-workspace" && argv[i + 1]) {
      allowedWorkspaces.push(argv[i + 1]!);
      i += 1;
    } else if (arg === "--privileged-cli") {
      privilegedCli = true;
    } else if (arg === "--unavailable-worker" && argv[i + 1]) {
      const w = argv[i + 1]!;
      if (isWorkerName(w)) {
        unavailableWorkers.push(w);
      }
      i += 1;
    } else if (arg === "--timeout-worker" || arg === "--delay-worker") {
      const [w, delay] = (argv[++i] ?? "").split(":");
      if (!w || !isWorkerName(w)) throw new Error("Invalid mock worker");
      const behavior = timing[w] ??= {};
      if (arg === "--timeout-worker") behavior.shouldTimeout = true;
      else if (delay && /^\d+$/.test(delay)) behavior.delayMs = Number(delay);
      else throw new Error("Invalid worker delay");
    } else if (arg === "--progress-chunk" && argv[i + 1] !== undefined) {
      progressChunks.push(argv[i + 1]!);
      i += 1;
    } else if (arg === "--fail-worker" && argv[i + 1]) {
      const w = argv[i + 1]!;
      if (isWorkerName(w)) {
        failingWorkers.push(w);
      }
      i += 1;
    }
  }

  return {
    zimoHome: path.resolve(zimoHome),
    allowedWorkspaces,
    privilegedCli,
    unavailableWorkers,
    failingWorkers,
    timing,
    progressChunks,
  };
}

async function main(): Promise<void> {
  redirectConsoleToStderr();
  const args = parseArgs(process.argv.slice(2));
  fs.mkdirSync(args.zimoHome, { recursive: true });

  const overrides = args.timing;
  if (args.progressChunks.length > 0) {
    for (const behavior of Object.values(overrides)) {
      if (behavior) {
        behavior.progressChunks = [...args.progressChunks];
      }
    }
  }
  for (const w of args.unavailableWorkers) {
    overrides[w] = {
      ...(overrides[w] ?? {}),
      available: false,
      authStatus: "unauthenticated",
      reason: `mock_${w}_unavailable_for_eval`,
    };
  }
  for (const w of args.failingWorkers) {
    overrides[w] = {
      ...(overrides[w] ?? {}),
      shouldFail: true,
      errorMessage: `mock_${w}_failed_for_eval`,
    };
  }

  const adapters = createMockWorkerAdapters(overrides);
  const hostService = createHostService({
    zimoHome: args.zimoHome,
    allowedWorkspaces: args.allowedWorkspaces,
    adapters,
  });

  const server = new StdioRpcServer({
    hostService,
    privilegedCli: args.privilegedCli,
    input: process.stdin,
    output: process.stdout,
    stderr: process.stderr,
  });

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await server.stop();
    await hostService.close();
  };

  process.on("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });

  server.start();
  await server.waitUntilClosed();
  await shutdown();
}

void main().catch((err: unknown) => {
  const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
  process.stderr.write(`[mock-host-entry] Fatal error: ${msg}\n`);
  process.exit(1);
});
