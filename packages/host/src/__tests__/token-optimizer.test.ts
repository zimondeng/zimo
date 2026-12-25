import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkerAdapter, WorkerExecutionResult } from "@zimo/protocol";
import {
  createHostService,
  mergeEnrichedUsage,
  resolveTokenOptimizerRepoDir,
  TokenOptimizerTelemetry,
} from "../index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("TokenOptimizerTelemetry", () => {
  it("resolves repoDir from explicit option or ~/.zimo/tools/token-optimizer", () => {
    const zimoHome = makeTempDir("zimo-to-home-");
    const repo = path.join(zimoHome, "tools", "token-optimizer");
    const scripts = path.join(repo, "skills", "token-optimizer", "scripts");
    fs.mkdirSync(scripts, { recursive: true });
    fs.writeFileSync(path.join(scripts, "measure.py"), "# stub\n", "utf8");

    expect(resolveTokenOptimizerRepoDir(zimoHome, { env: {} })).toBe(repo);
    expect(resolveTokenOptimizerRepoDir(makeTempDir("zimo-other-"), { repoDir: repo, env: {} })).toBe(repo);
  });

  it("merges enriched metrics without fabricating $0 or clobbering ACP cost", () => {
    const unpriced = mergeEnrichedUsage(
      {
        inputTokens: 1000,
        outputTokens: 200,
        cacheTokens: null,
        costUsd: null,
        source: "worker_cli",
        reason: null,
      },
      {
        ok: true,
        worker: "agy",
        nativeSessionId: "sid-1",
        inputTokens: 1500,
        outputTokens: 200,
        cacheReadTokens: 500,
        cacheCreationTokens: 0,
        reasoningTokens: 80,
        costUsd: 0,
        costSource: "antigravity_no_cost_data",
        costEstimated: false,
        model: "gemini-4-neon",
        qualityScore: 92,
        qualityGrade: "S",
      },
    );
    expect(unpriced.costUsd).toBeNull();
    expect(unpriced.inputTokens).toBe(1000);
    expect(unpriced.cacheReadTokens).toBe(500);
    expect(unpriced.cacheTokens).toBe(500);
    expect(unpriced.reasoningTokens).toBe(80);
    expect(unpriced.qualityGrade).toBe("S");
    expect(unpriced.enrichedBy).toBe("token_optimizer");

    const preserveAcpCost = mergeEnrichedUsage(
      {
        inputTokens: 2000,
        outputTokens: 300,
        cacheTokens: null,
        costUsd: 0.25,
        source: "worker_cli",
        reason: null,
      },
      {
        ok: true,
        worker: "codex",
        nativeSessionId: "sid-2",
        costUsd: 0.99,
        costSource: "codex_list_price_estimate",
        costEstimated: true,
      },
    );
    expect(preserveAcpCost.costUsd).toBe(0.25);
    expect(preserveAcpCost.costSource).toBe("acp_reported");
    expect(preserveAcpCost.costEstimated).toBe(false);

    const upgradeUnavailable = mergeEnrichedUsage(
      {
        inputTokens: null,
        outputTokens: null,
        cacheTokens: null,
        costUsd: null,
        source: "unavailable",
        reason: "acp_usage_not_exposed",
      },
      {
        ok: true,
        worker: "grok",
        nativeSessionId: "sid-3",
        inputTokens: 25519,
        outputTokens: 10621,
        cacheReadTokens: 1152,
        cacheCreationTokens: 0,
        reasoningTokens: 5359,
        costUsd: 0.03843224,
        costSource: "grok_cost_usd_ticks",
        costEstimated: false,
        model: "grok/grok-4.7@500k",
      },
    );
    expect(upgradeUnavailable.source).toBe("token_optimizer");
    expect(upgradeUnavailable.costUsd).toBeCloseTo(0.03843224, 8);
    expect(upgradeUnavailable.costEstimated).toBe(false);
    expect(upgradeUnavailable.reason).toBeNull();
  });

  it("enriches ACP execution on finish, awaits completion on close(), and aggregates usage_summary", async () => {
    const zimoHome = makeTempDir("zimo-host-to-");
    const workspace = makeTempDir("zimo-ws-to-");

    const fakeTelemetry = {
      isEnabled: () => true,
      enrichOnFinish: true,
      getEngineStatus: () => ({
        available: true,
        enabled: true,
        repoDir: "/fake/token-optimizer",
        pythonPath: "python",
        reason: null,
      }),
      enrichExecution: async (input: { dispatchId: string; nativeSessionId: string; baseUsage: unknown }) => {
        await new Promise((r) => setTimeout(r, 40));
        return mergeEnrichedUsage(input.baseUsage as Parameters<typeof mergeEnrichedUsage>[0], {
          ok: true,
          worker: "grok",
          nativeSessionId: input.nativeSessionId,
          inputTokens: 25519,
          outputTokens: 10621,
          cacheReadTokens: 1152,
          cacheCreationTokens: 0,
          reasoningTokens: 5359,
          costUsd: 0.03843224,
          costSource: "grok_cost_usd_ticks",
          costEstimated: false,
          model: "grok/grok-4.7@500k",
          qualityScore: 92,
          qualityGrade: "S",
        });
      },
      inspectSessions: async () => new Map(),
    } as unknown as TokenOptimizerTelemetry;

    const grokAdapter: WorkerAdapter = {
      name: "grok",
      defaultRoles: ["researcher"],
      transport: "acp",
      async probe() {
        return {
          name: "grok",
          available: true,
          version: "1.0.116",
          authStatus: "authenticated",
          roles: ["researcher"],
          supportsResume: true,
          binaryPath: "grok",
          transport: "acp",
        };
      },
      async dispatch(req) {
        const res: WorkerExecutionResult = {
          dispatchId: req.dispatchId,
          worker: "grok",
          transport: "acp",
          status: "SUCCEEDED",
          nativeSessionId: "grok-sid-1",
          stdout: "",
          stderr: "",
          outputText: "ok",
          usage: {
            inputTokens: 25519,
            outputTokens: 10621,
            cacheTokens: null,
            costUsd: null,
            source: "worker_cli",
            reason: null,
          },
          exitCode: 0,
          timedOut: false,
          cancelled: false,
          durationMs: 1200,
          model: "magpie",
        };
        return {
          dispatchId: req.dispatchId,
          pid: null,
          done: Promise.resolve(res),
        };
      },
      async cancel() {},
    };

    const host = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters: [grokAdapter],
      tokenOptimizer: fakeTelemetry,
    });

    try {
      const task = await host.createTask({
        schemaVersion: 1,
        goal: "Test enrichment",
        workspace,
      });
      await host.dispatchTask({
        schemaVersion: 1,
        idempotencyKey: "idem_to_1",
        taskId: task.taskId,
        worker: "grok",
        role: "researcher",
        workspace,
        prompt: "inspect",
        mode: "read-only",
      });
      await host.waitForAllActive();

      const summary = await host.invoke("usage_summary", {
        schemaVersion: 1,
      });
      expect(summary.engine.available).toBe(true);
      expect(summary.totals.executions).toBe(1);
      expect(summary.totals.withCost).toBe(1);
      expect(summary.totals.withMeasuredCost).toBe(1);
      expect(summary.totals.measuredCostUsd).toBeCloseTo(0.03843224, 8);
      expect(summary.totals.cacheReadTokens).toBe(1152);
      expect(summary.totals.reasoningTokens).toBe(5359);
      expect(summary.totals.cacheHitRate).toBeCloseTo(1152 / 25519, 5);
      expect(summary.totals.avgQualityScore).toBe(92);

      const grokRow = summary.byWorker.find((w) => w.worker === "grok")!;
      expect(grokRow.dashboardPort).toBe(24848);
      expect(grokRow.latestGrade).toBe("S");
      expect(grokRow.models).toContain("grok/grok-4.7@500k");
    } finally {
      await host.close();
    }
  });

  it("supports usage_summary backfill and disables telemetry automatically for mock-only hosts", async () => {
    const zimoHome = makeTempDir("zimo-host-bf-");
    const workspace = makeTempDir("zimo-ws-bf-");

    const mockOnlyHost = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters: [
        {
          name: "codex",
          defaultRoles: ["developer"],
          transport: "mock",
          async probe() {
            return {
              name: "codex",
              available: true,
              version: "mock",
              authStatus: "authenticated",
              roles: ["developer"],
              supportsResume: true,
              binaryPath: "mock",
              transport: "mock",
            };
          },
          async dispatch(req) {
            return {
              dispatchId: req.dispatchId,
              pid: null,
              done: Promise.resolve({
                dispatchId: req.dispatchId,
                worker: "codex",
                transport: "mock",
                status: "SUCCEEDED",
                nativeSessionId: "m-1",
                stdout: "",
                stderr: "",
                outputText: "ok",
                usage: {
                  inputTokens: 100,
                  outputTokens: 50,
                  cacheTokens: null,
                  costUsd: null,
                  source: "worker_cli",
                  reason: null,
                },
                exitCode: 0,
                timedOut: false,
                cancelled: false,
                durationMs: 10,
              }),
            };
          },
          async cancel() {},
        },
      ],
    });
    try {
      const res = await mockOnlyHost.usageSummary({ schemaVersion: 1 });
      expect(res.engine.enabled).toBe(false);
    } finally {
      await mockOnlyHost.close();
    }

    const backfillHost = createHostService({
      zimoHome,
      allowedWorkspaces: [workspace],
      adapters: [
        {
          name: "agy",
          defaultRoles: ["planner"],
          transport: "acp",
          async probe() {
            return {
              name: "agy",
              available: true,
              version: "1.6.4",
              authStatus: "authenticated",
              roles: ["planner"],
              supportsResume: true,
              binaryPath: "agy",
              transport: "acp",
            };
          },
          async dispatch(req) {
            return {
              dispatchId: req.dispatchId,
              pid: null,
              done: Promise.resolve({
                dispatchId: req.dispatchId,
                worker: "agy",
                transport: "acp",
                status: "SUCCEEDED",
                nativeSessionId: "agy-bf-1",
                stdout: "",
                stderr: "",
                outputText: "plan",
                usage: {
                  inputTokens: 1000,
                  outputTokens: 200,
                  cacheTokens: null,
                  costUsd: null,
                  source: "worker_cli",
                  reason: null,
                },
                exitCode: 0,
                timedOut: false,
                cancelled: false,
                durationMs: 500,
                model: "gemini-4-neon",
              }),
            };
          },
          async cancel() {},
        },
      ],
      tokenOptimizer: {
        isEnabled: () => true,
        enrichOnFinish: false,
        getEngineStatus: () => ({
          available: true,
          enabled: true,
          repoDir: "/fake/to",
          pythonPath: "python",
          reason: null,
        }),
        inspectSessions: async (items: readonly { dispatchId: string; worker: "agy" | "codex" | "claude" | "grok"; nativeSessionId: string }[]) => {
          const m = new Map();
          for (const item of items) {
            m.set(item.dispatchId, {
              ok: true,
              worker: item.worker,
              nativeSessionId: item.nativeSessionId,
              inputTokens: 3000,
              outputTokens: 200,
              cacheReadTokens: 2000,
              cacheCreationTokens: 0,
              reasoningTokens: 50,
              costUsd: 0.12,
              costSource: "antigravity_list_price_estimate",
              costEstimated: true,
              model: "gemini-4-neon",
              qualityScore: 90,
              qualityGrade: "S",
            });
          }
          return m;
        },
      } as unknown as TokenOptimizerTelemetry,
    });

    try {
      const task = await backfillHost.createTask({
        schemaVersion: 1,
        goal: "Backfill test",
        workspace,
      });
      await backfillHost.dispatchTask({
        schemaVersion: 1,
        idempotencyKey: "idem_bf_1",
        taskId: task.taskId,
        worker: "agy",
        role: "planner",
        workspace,
        prompt: "plan",
        mode: "read-only",
      });
      await backfillHost.waitForAllActive();

      const before = await backfillHost.usageSummary({ schemaVersion: 1 });
      expect(before.totals.withCost).toBe(0);
      expect(before.backfilledCount).toBe(0);

      const after = await backfillHost.usageSummary({
        schemaVersion: 1,
        backfill: true,
      });
      expect(after.backfilledCount).toBe(1);
      expect(after.totals.withEstimatedCost).toBe(1);
      expect(after.totals.estimatedCostUsd).toBeCloseTo(0.12, 6);
      expect(after.totals.cacheHitRate).toBeCloseTo(2000 / 3000, 5);
      expect(after.byWorker.find((w) => w.worker === "agy")?.latestGrade).toBe("S");
    } finally {
      await backfillHost.close();
    }
  });
});
