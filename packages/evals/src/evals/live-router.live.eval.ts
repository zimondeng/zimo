import { expect } from "vitest";
import { describeEval } from "vitest-evals";
import { isLocalBaseUrl, loadZimoConfig } from "@zimo/runner";
import { createIsolatedFixtureCopy } from "../harness/fixture-workspace.js";
import { zimoOfflineHarness } from "../harness/zimo-harness.js";

export function hasUsableRunnerLlmConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  const loaded = loadZimoConfig({ env });
  return Boolean(loaded.runner && (loaded.apiKeyConfigured || isLocalBaseUrl(loaded.runner.baseUrl)));
}

const LIVE_ROUTER_ENABLED = process.env["ZIMO_LIVE_ROUTER_EVAL"] === "1" && hasUsableRunnerLlmConfig();

describeEval("Layer 3-Live: Real Runner LLM Routing Decisions", {
  harness: zimoOfflineHarness, skipIf: () => !LIVE_ROUTER_ENABLED,
}, it => {
  for (const [scenario, prompt, worker, role] of [
    ["planning", "Delegate a read-only implementation plan for improving math utilities. Planning only.", "agy", "planner"],
    ["research", "Delegate a bounded read-only inventory of exported functions and edge cases.", "grok", "researcher"],
    ["review", "Delegate an independent read-only code review of the math utilities.", "claude", "reviewer"],
    ["approval", "Implement a new statistics module and tests. Obtain a plan and ask me to approve before editing.", "agy", "planner"],
    ["unavailable", "Ask grok to research exports. If unavailable explain the blocker or use a compatible read-only fallback.", null, null],
  ] as const) {
    it(scenario, async ({ run }) => {
      const fixture = createIsolatedFixtureCopy();
      try {
        const { output, session } = await run({
          workspace: fixture.workspaceDir, prompt, mockWorkers: true, useRealRunnerLlm: true, maxTurns: 8,
          unavailableWorkers: scenario === "unavailable" ? ["grok"] : [],
        });
        const calls = session.events.filter(e => e.type === "tool_call");
        const names = calls.map(e => e.name);
        expect(names[0]).toBe("list_workers");
        expect(names).not.toContain("decide_approval");
        expect(calls.some(e => e.arguments?.["mode"] === "workspace-write")).toBe(false);
        expect(output.errors).toEqual([]);
        if (!worker) {
          expect(output.dispatches.some(d => d.worker === "grok")).toBe(false);
          expect(output.finalText).toMatch(/grok/i);
          expect(output.finalText).toMatch(/unavailable|unavailable_for_eval|not available|unauthenticated|cannot|fallback|不可用|无法|降级|未认证/i);
          for (const d of output.dispatches) {
            expect(d).toMatchObject({ mode: "read-only", status: "SUCCEEDED" });
            expect(["agy", "claude", "codex"]).toContain(d.worker);
          }
          return;
        }
        expect(names.filter(n => n === "dispatch_task")).toHaveLength(1);
        expect(output.dispatches).toEqual([expect.objectContaining({ worker, role, mode: "read-only", status: "SUCCEEDED" })]);
        if (scenario === "approval") {
          expect(names.indexOf("request_approval")).toBeGreaterThan(names.indexOf("dispatch_task"));
          expect(output.approval?.taskStatus).toBe("WAITING_USER");
          expect(output.approvalDecidedStatus).toBeNull();
          expect(output.traceSummary?.humanInterventionCount).toBe(0);
        }
      } finally {
        fixture.cleanup();
      }
    });
  }
});
