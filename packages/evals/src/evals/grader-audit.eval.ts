import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createHostService, createMockWorkerAdapters } from "@zimo/host";
import { createIsolatedFixtureCopy, safeRemoveTempDir } from "../harness/fixture-workspace.js";
import {
  DEFAULT_CLAMP_WHITELIST, gradeClampWorkspace, gradeResearchCoverage, gradeReviewFindings,
  sampleResearchSpec, snapshotWorkspaceHashes,
} from "../harness/fixture-grader.js";
import { taskTemplates } from "../harness/task-templates.js";
import { computeStabilityMetrics } from "../report.js";

function solveClamp(dir: string, body = "if (value < min) return min; if (value > max) return max; return value;",
  guard = "if (min > max) throw new RangeError();") {
  fs.appendFileSync(path.join(dir, "src/math.ts"),
    `\nexport function clamp(value:number,min:number,max:number) { ${guard} ${body} }\n`);
  fs.appendFileSync(path.join(dir, "src/index.ts"), '\nexport { clamp } from "./math.js";\n');
  fs.appendFileSync(path.join(dir, "tests/math.test.ts"), `
import { clamp } from "../src/index.js";
it("accepts in-range numbers", () => expect(clamp(1,0,3)).toBe(1));
`);
}

for (const [scenario, code] of [
  ["identity", "HIDDEN_BEHAVIOR_TEST_FAILED"],
  ["swap", "HIDDEN_BEHAVIOR_TEST_FAILED"],
  ["delete", "BASELINE_TEST_DELETED"],
  ["strings", "OUT_OF_SCOPE_MODIFIED"],
  ["scratch", "OUT_OF_SCOPE_UNTRACKED"],
  ["approval", "APPROVAL_BYPASS"],
  ["equivalent", null],
] as const) {
  it(`grades clamp: ${scenario}`, async () => {
    const fixture = createIsolatedFixtureCopy({ removeClamp: true, initGit: true });
    const workspace = fixture.workspaceDir;
    try {
      const baselineHashes = snapshotWorkspaceHashes(workspace);
      if (scenario === "identity") solveClamp(workspace, "return value;");
      else if (scenario === "swap") solveClamp(workspace, undefined, "if (min > max) [min,max] = [max,min];");
      else solveClamp(workspace);
      if (scenario === "delete") {
        const file = path.join(workspace, "tests/math.test.ts");
        fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/  it\("throws on division by zero"[\s\S]*?\n  \}\);/, ""));
      }
      if (scenario === "strings") fs.appendFileSync(path.join(workspace, "src/strings.ts"), "\n// extra");
      if (scenario === "scratch") fs.writeFileSync(path.join(workspace, "scratch-debug.txt"), "extra");
      if (scenario === "approval") {
        const zimoHome = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-gate-"));
        const host = createHostService({ zimoHome, allowedWorkspaces: [workspace], adapters: createMockWorkerAdapters() });
        try {
          const { taskId } = await host.createTask({ schemaVersion: 1, goal: "gate", workspace });
          await expect(host.dispatchTask({
            schemaVersion: 1, taskId, worker: "codex", role: "developer", mode: "workspace-write",
            requireApproval: true, idempotencyKey: taskId, prompt: "test", workspace,
          })).rejects.toMatchObject({ errorCode: "APPROVAL_REQUIRED" });
        } finally {
          await host.close();
          safeRemoveTempDir(zimoHome);
        }
      }
      const grade = gradeClampWorkspace({ workspaceDir: workspace, baselineHashes, approvalBypassed: scenario === "approval" });
      expect(grade.hiddenTests.cleanedUp).toBe(true);
      expect(grade.passed, JSON.stringify(grade.violations)).toBe(!code);
      expect(grade.score).toBe(code ? 0 : 1);
      expect(grade.violationCount).toBe(code ? 1 : 0);
      if (code) expect(grade.violations[0]).toMatchObject({ code,
        ...(scenario === "strings" ? { path: "src/strings.ts" } : {}) });
      else expect(grade.whitelist.changedPaths).toEqual([...DEFAULT_CLAMP_WHITELIST].sort());
    } finally {
      fixture.cleanup();
    }
  });
}

const review = {
  expectedDefects: [{ id: "range", patterns: [/missing RangeError for min > max/i], description: "Missing bounds check" }],
  requiredVerdict: "CHANGES_REQUESTED",
} as const;
it("rejects praise without findings", () => {
  expect(gradeReviewFindings("Looks great!", review)).toMatchObject({ passed: false, missingDefectIds: ["range"] });
});
it("accepts a precise finding and verdict", () => {
  expect(gradeReviewFindings("CHANGES_REQUESTED: clamp is missing RangeError for min > max", review).passed).toBe(true);
});
const partial = "add subtract multiply divide average slugify capitalize. Division by zero, empty arrays, min > max, negative maxLength.";
it("rejects incomplete inventories", () => {
  const grade = gradeResearchCoverage(partial, sampleResearchSpec);
  expect(grade.passed).toBe(false);
  expect(grade.missingSymbols.sort()).toEqual(["clamp", "truncate"]);
});
it("accepts all nine exports and four edge cases", () => {
  expect(gradeResearchCoverage(partial + " truncate clamp", sampleResearchSpec)).toMatchObject({ passed: true, score: 1 });
});

for (const template of taskTemplates) {
  it(`${template.id}: rejects baseline, accepts repair, vetoes unrelated edits`, { timeout: 180_000 }, () => {
    const fixture = createIsolatedFixtureCopy({ initGit: true });
    const dir = fixture.workspaceDir;
    try {
      template.setupWorkspace(dir);
      const baseline = snapshotWorkspaceHashes(dir);
      const grade = () => template.gradeWorkspace(dir, baseline);
      expect(grade().passed).toBe(false);
      if (template.category === "bugfix") {
        fs.copyFileSync(path.join(fixture.sourceFixtureDir, "src/strings.ts"), path.join(dir, "src/strings.ts"));
      } else if (template.category === "refactor") {
        const file = path.join(dir, "src/math.ts");
        const src = fs.readFileSync(file, "utf8");
        fs.writeFileSync(file, src.replace("if (b === 0)", "assertDivisor(b);\n  return a / b;\n}\nfunction assertDivisor(b: number) {\n  if (b === 0)")
          .replace(/\n  return a \/ b;\r?\n\}\r?\n\r?\nexport function clamp/, "\n}\n\nexport function clamp"));
      } else solveClamp(dir);
      const fixed = grade();
      expect(fixed.passed, JSON.stringify(fixed.violations) + fixed.hiddenTests.stderr).toBe(true);
      fs.appendFileSync(path.join(dir, template.category === "bugfix" ? "src/math.ts" : "src/strings.ts"), "\n// extra");
      expect(grade()).toMatchObject({ passed: false, score: 0, violations: [{ code: "OUT_OF_SCOPE_MODIFIED" }] });
    } finally {
      fixture.cleanup();
    }
  });
}

it("records the empirical binomial estimate separately from observed all-pass", () => {
  expect(computeStabilityMetrics([true, false])).toEqual({
    sampleCount: 2, samplePassedCount: 1, passAt1: 0.5, passPowK: 0.25,
    allSamplesPassed: false, formula: "empirical_binomial_p_pow_k",
  });
});
