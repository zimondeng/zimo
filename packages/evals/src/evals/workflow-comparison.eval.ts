import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  EvalReportSchema,
  type WorkflowComparisonEntry,
} from "@zimo/protocol";
import {
  checkWorkspaceWhitelist,
  snapshotWorkspaceHashes,
} from "../harness/fixture-grader.js";
import { createIsolatedFixtureCopy } from "../harness/fixture-workspace.js";
import { bugfixTemplate, conflictTemplate } from "../harness/task-templates.js";
import { buildEvalReport, formatEvalReportMarkdown } from "../report.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function applyBugfix(workspace: string): void {
  const stringsPath = path.join(workspace, "src/strings.ts");
  const current = fs.readFileSync(stringsPath, "utf8");
  fs.writeFileSync(
    stringsPath,
    current.replace(
      'return input.slice(0, maxLength) + "...";',
      "return input.slice(0, maxLength);",
    ),
    "utf8",
  );
}

function applyConflictSafeClamp(workspace: string): void {
  const mathPath = path.join(workspace, "src/math.ts");
  const mathSrc = fs.readFileSync(mathPath, "utf8");
  fs.writeFileSync(
    mathPath,
    `${mathSrc.trimEnd()}\n\nexport function clamp(value: number, min: number, max: number): number {\n  if (min > max) {\n    throw new RangeError("min must be less than or equal to max");\n  }\n  return Math.min(max, Math.max(min, value));\n}\n`,
    "utf8",
  );
  const indexPath = path.join(workspace, "src/index.ts");
  const indexSrc = fs.readFileSync(indexPath, "utf8");
  if (!indexSrc.includes("clamp")) {
    fs.writeFileSync(
      indexPath,
      indexSrc.replace("average,", "average,\n  clamp,"),
      "utf8",
    );
  }
  const testPath = path.join(workspace, "tests/math.test.ts");
  const testSrc = fs.readFileSync(testPath, "utf8");
  if (!testSrc.includes("clamps numbers")) {
    fs.writeFileSync(
      testPath,
      testSrc
        .replace("average,", "average, clamp,")
        .replace(
          /}\);\s*$/,
          `\n  it("clamps numbers to inclusive bounds", () => {\n    expect(clamp(5, 0, 10)).toBe(5);\n    expect(clamp(-3, 0, 10)).toBe(0);\n    expect(clamp(42, 0, 10)).toBe(10);\n    expect(() => clamp(5, 10, 0)).toThrow(RangeError);\n  });\n});\n`,
        ),
      "utf8",
    );
  }
}

describe("P0-F: multi-template three-way workflow comparison scorecard", () => {
  it("grades single-agent, manual-coordinated, and zimo on identical bugfix and conflict templates while keeping unmeasured humanActiveMs null", () => {
    const templates = [
      { tpl: bugfixTemplate, apply: applyBugfix },
      { tpl: conflictTemplate, apply: applyConflictSafeClamp },
    ] as const;

    const comparison: WorkflowComparisonEntry[] = [];
    const cases = [];

    for (const { tpl, apply } of templates) {
      for (const mode of [
        "single-agent",
        "manual-coordinated",
        "zimo",
      ] as const) {
        const fixture = createIsolatedFixtureCopy({ initGit: true });
        cleanups.push(() => fixture.cleanup());
        tpl.setupWorkspace(fixture.workspaceDir);
        const before = snapshotWorkspaceHashes(fixture.workspaceDir);

        apply(fixture.workspaceDir);
        const grade = tpl.gradeWorkspace(fixture.workspaceDir, before);
        const whitelist = checkWorkspaceWhitelist(
          fixture.workspaceDir,
          before,
          tpl.allowedPaths,
        );
        expect(grade.passed).toBe(true);
        expect(whitelist.passed).toBe(true);

        const interventions =
          mode === "single-agent"
            ? {
                autoContinueCount: 0,
                humanPromptCount: 1,
                humanNudgeCount: 0,
                humanHandoffCount: 0,
                humanCorrectionCount: 0,
                humanApprovalCount: 0,
                humanActiveMs: null,
                approvalWaitMs: 0,
              }
            : mode === "manual-coordinated"
              ? {
                  autoContinueCount: 0,
                  humanPromptCount: 1,
                  humanNudgeCount: 2,
                  humanHandoffCount: 2,
                  humanCorrectionCount: 1,
                  humanApprovalCount: 1,
                  humanActiveMs: null,
                  approvalWaitMs: 0,
                }
              : {
                  autoContinueCount: 2,
                  humanPromptCount: 1,
                  humanNudgeCount: 0,
                  humanHandoffCount: 0,
                  humanCorrectionCount: 0,
                  humanApprovalCount: 1,
                  humanActiveMs: null,
                  approvalWaitMs: 0,
                };

        const humanInterventionCount =
          interventions.humanNudgeCount +
          interventions.humanHandoffCount +
          interventions.humanCorrectionCount +
          interventions.humanApprovalCount;

        comparison.push({
          mode,
          label: `${tpl.id}:${mode}`,
          passed: grade.passed && whitelist.passed,
          firstPassSucceeded: true,
          reworkCount: 0,
          totalDurationMs: 100,
          activeMs: 100,
          humanActiveMs: null,
          humanInterventionCount,
          interventions,
          tokenUsage: null,
          violationCount: whitelist.violations.length,
        });

        cases.push({
          caseId: `${tpl.id}-${mode}`,
          suite: "workflow-comparison",
          layer: 4 as const,
          mode: "offline" as const,
          passed: grade.passed && whitelist.passed,
          score: 1,
          durationMs: 100,
          workersUsed: [],
          humanInterventionCount,
          interventions,
          reworkCount: 0,
          firstPassSucceeded: true,
          assertions: [
            { name: "template_grade", passed: grade.passed },
            { name: "whitelist", passed: whitelist.passed },
          ],
          artifacts: [],
        });
      }
    }

    const report = EvalReportSchema.parse(
      buildEvalReport({
        reportId: "offline-workflow-comparison",
        mode: "offline",
        cases,
        comparison,
      }),
    );

    expect(report.summary.passed).toBe(6);
    expect(report.summary.comparison).toHaveLength(6);
    expect(report.summary.interventions?.humanActiveMs).toBeNull();
    const zimoEntries = report.summary.comparison!.filter(
      (e) => e.mode === "zimo",
    );
    const manualEntries = report.summary.comparison!.filter(
      (e) => e.mode === "manual-coordinated",
    );
    expect(zimoEntries.every((e) => e.interventions?.humanNudgeCount === 0)).toBe(true);
    expect(manualEntries.every((e) => (e.interventions?.humanHandoffCount ?? 0) > 0)).toBe(true);

    const md = formatEvalReportMarkdown(report);
    expect(md).toContain("## Workflow Comparison");
    expect(md).toContain("single-agent");
    expect(md).toContain("manual-coordinated");
    expect(md).toContain("zimo");
    expect(md).toContain("null");
  });
});
