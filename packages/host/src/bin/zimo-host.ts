#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ZimoConfigSchema, type ZimoConfig } from "@zimo/protocol";
import { createMockWorkerAdapters } from "../adapters/mock-adapter.js";
import {
  createHostService,
  type WorkerAdapterCollection,
} from "../control/host-service.js";
import { StdioRpcServer } from "../rpc/stdio-server.js";

// Strict stdout hygiene: redirect accidental console output to stderr so stdout
// carries ONLY single-line NDJSON JSON-RPC 2.0 frames.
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

export interface HostCliArgs {
  zimoHome: string;
  allowedWorkspaces: string[];
  privilegedCli: boolean;
  mockWorkers: boolean;
}

export function parseHostCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): HostCliArgs {
  let zimoHome = env.ZIMO_HOME ?? path.join(os.homedir(), ".zimo");
  const allowedWorkspaces: string[] = [];
  let privilegedCli = false;
  let mockWorkers = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--zimo-home") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --zimo-home");
      }
      zimoHome = next;
      i += 1;
    } else if (arg?.startsWith("--zimo-home=")) {
      zimoHome = arg.slice("--zimo-home=".length);
    } else if (arg === "--allowed-workspace") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --allowed-workspace");
      }
      allowedWorkspaces.push(next);
      i += 1;
    } else if (arg?.startsWith("--allowed-workspace=")) {
      allowedWorkspaces.push(arg.slice("--allowed-workspace=".length));
    } else if (arg === "--privileged-cli") {
      privilegedCli = true;
    } else if (arg === "--mock-workers") {
      mockWorkers = true;
    }
  }

  return {
    zimoHome: path.resolve(zimoHome),
    allowedWorkspaces,
    privilegedCli,
    mockWorkers,
  };
}

function loadConfigIfPresent(zimoHome: string, strict = false): ZimoConfig | null {
  const configPath = path.join(zimoHome, "config.json");
  if (!fs.existsSync(configPath)) {
    return null;
  }
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const parsed = ZimoConfigSchema.safeParse(raw);
    if (parsed.success) {
      return parsed.data;
    }
    if (strict) throw parsed.error;
    process.stderr.write(
      `[zimo-host] Ignoring invalid config.json at ${configPath}: ${parsed.error.message}\n`,
    );
    return null;
  } catch (err) {
    if (strict) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[zimo-host] Failed to read config.json at ${configPath}: ${msg}\n`,
    );
    return null;
  }
}

async function loadRealWorkerAdapters(
  zimoHome: string,
  config: ZimoConfig | null,
): Promise<WorkerAdapterCollection> {
  // Dynamic variable specifier avoids compile-time coupling before Phase 3 merge.
  const registrySpecifier = "../adapters/registry.js";
  try {
    const mod = (await import(registrySpecifier)) as {
      createDefaultWorkerAdapters?: (options?: {
        zimoHome?: string;
        config?: ZimoConfig | null;
      }) => WorkerAdapterCollection | Promise<WorkerAdapterCollection>;
    };
    if (typeof mod.createDefaultWorkerAdapters === "function") {
      return await mod.createDefaultWorkerAdapters({ zimoHome, config });
    }
    process.stderr.write(
      "[zimo-host] adapters/registry.js loaded without createDefaultWorkerAdapters export; starting with empty worker registry.\n",
    );
    return [];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[zimo-host] Real worker registry not available (${msg}); starting with empty worker registry. Pass --mock-workers for mock adapters.\n`,
    );
    return [];
  }
}

async function main(): Promise<void> {
  redirectConsoleToStderr();

  const args = parseHostCliArgs(process.argv.slice(2));
  const config = loadConfigIfPresent(args.zimoHome);

  const envAllowed = process.env.ZIMO_ALLOWED_WORKSPACES
    ? process.env.ZIMO_ALLOWED_WORKSPACES.split(path.delimiter)
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : [];

  const mergedAllowedWorkspaces = [
    ...(config?.allowedWorkspaces ?? []),
    ...envAllowed,
    ...args.allowedWorkspaces,
  ];

  const adapters = args.mockWorkers
    ? createMockWorkerAdapters()
    : await loadRealWorkerAdapters(args.zimoHome, config);

  const hostService = createHostService({
    zimoHome: args.zimoHome,
    allowedWorkspaces: mergedAllowedWorkspaces,
    adapters,
    readWorkerConfig: (name) => loadConfigIfPresent(args.zimoHome, true)?.workers?.[name],
    tokenOptimizer: args.mockWorkers ? false : config?.tokenOptimizer,
    ...(config?.defaults?.timeoutMs !== undefined
      ? { defaultTimeoutMs: config.defaults.timeoutMs }
      : {}),
    ...(config?.defaults?.cancelGracePeriodMs !== undefined
      ? { defaultCancelGracePeriodMs: config.defaults.cancelGracePeriodMs }
      : {}),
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
    void shutdown().finally(() => {
      process.exit(0);
    });
  });

  process.on("SIGTERM", () => {
    void shutdown().finally(() => {
      process.exit(0);
    });
  });

  server.start();
  await server.waitUntilClosed();
  await shutdown();
}

void main().catch((err: unknown) => {
  const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
  process.stderr.write(`[zimo-host] Fatal error: ${msg}\n`);
  process.exit(1);
});
