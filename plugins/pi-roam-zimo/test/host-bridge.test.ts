// Unit & stdio integration tests for `ZimoHostBridge` against real `zimo-host --mock-workers`.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ZimoBridgeError, ZimoHostBridge } from "../own.server.ts";

const HOST_ENTRY = fileURLToPath(new URL("../../../packages/host/dist/bin/zimo-host.js", import.meta.url));

let tmpDir: string;
let zimoHome: string;
let workspace: string;
let evalReportsDir: string;
let bridge: ZimoHostBridge;

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-roam-bridge-"));
	zimoHome = path.join(tmpDir, "zimo-home");
	workspace = path.join(tmpDir, "repo");
	evalReportsDir = path.join(tmpDir, "eval-reports");
	fs.mkdirSync(zimoHome, { recursive: true });
	fs.mkdirSync(workspace, { recursive: true });
	fs.mkdirSync(evalReportsDir, { recursive: true });

	bridge = new ZimoHostBridge({
		zimoHome,
		hostEntryPath: HOST_ENTRY,
		allowedWorkspaces: [workspace],
		evalReportsDir,
		mockWorkers: true,
	});
});

afterEach(async () => {
	await bridge.close();
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

it("completes host.info -> list_workers -> plan -> WAITING_USER -> unprivileged block -> privileged approve -> codex write -> trace", async () => {
	const info = (await bridge.call("host.info")) as { hostImpl: string; protocolVersion: number };
	assert.equal(info.hostImpl, "ts");
	assert.equal(info.protocolVersion, 1);

	const workersRes = (await bridge.call("list_workers")) as { workers: Array<{ name: string; available: boolean }> };
	assert.equal(workersRes.workers.length, 4);
	assert.ok(workersRes.workers.every((w) => w.available));

	const created = (await bridge.call("create_task", {
		goal: "Add clamp helper and unit tests",
		workspace,
	})) as { runId: string; taskId: string; status: string };
	assert.equal(created.status, "READY");

	const planDisp = (await bridge.call("dispatch_task", {
		idempotencyKey: "bridge-plan-1",
		taskId: created.taskId,
		worker: "agy",
		role: "planner",
		workspace,
		mode: "read-only",
		prompt: "Plan clamp implementation",
	})) as { dispatchId: string };
	const planResult = (await bridge.waitForDispatch(planDisp.dispatchId, 15_000)) as { status: string };
	assert.equal(planResult.status, "SUCCEEDED");

	const approval = (await bridge.call("request_approval", {
		taskId: created.taskId,
		planContent: "# Clamp Plan\nAdd clamp(v, min, max) in src/math.ts.",
		summary: "Add clamp helper",
	})) as { approvalId: string; planVersion: number; planPath: string; taskStatus: string };
	assert.equal(approval.taskStatus, "WAITING_USER");

	// Safe artifact read inside <zimoHome>/artifacts succeeds; escape outside is rejected.
	const planFile = bridge.readPlanFile(approval.planPath);
	assert.match(planFile.content, /Clamp Plan/);
	const outsidePath = path.join(tmpDir, "outside.txt");
	fs.writeFileSync(outsidePath, "secret", "utf8");
	assert.throws(
		() => bridge.readPlanFile(outsidePath),
		(err: unknown) => err instanceof ZimoBridgeError && err.errorCode === "WORKSPACE_NOT_ALLOWED",
	);
	assert.throws(
		() => bridge.readPlanFile(path.join(tmpDir, "missing.txt")),
		(err: unknown) => err instanceof ZimoBridgeError && err.errorCode === "WORKSPACE_NOT_ALLOWED",
	);

	// Unprivileged bridge call MUST block decide_approval.
	await assert.rejects(
		() => bridge.call("decide_approval", { approvalId: approval.approvalId, decision: "APPROVED" }),
		(err: unknown) => err instanceof ZimoBridgeError && err.errorCode === "APPROVAL_MISMATCH",
	);

	// Unapproved workspace-write dispatch MUST be blocked by Host gate.
	await assert.rejects(
		() =>
			bridge.call("dispatch_task", {
				idempotencyKey: "bridge-code-unapproved",
				taskId: created.taskId,
				worker: "codex",
				role: "developer",
				workspace,
				mode: "workspace-write",
				prompt: "Implement clamp",
			}),
		(err: unknown) => err instanceof ZimoBridgeError && err.errorCode === "APPROVAL_REQUIRED",
	);

	// Privileged one-shot approval succeeds and unblocks Codex write dispatch.
	const decided = (await bridge.decideApprovalPrivileged({
		approvalId: approval.approvalId,
		taskId: created.taskId,
		planVersion: approval.planVersion,
		decision: "APPROVED",
		decidedBy: "pi-roam:owner",
		comment: "Approved in test",
	})) as { status: string; taskStatus: string };
	assert.equal(decided.status, "APPROVED");
	assert.equal(decided.taskStatus, "READY");

	const codeDisp = (await bridge.call("dispatch_task", {
		idempotencyKey: "bridge-code-approved",
		taskId: created.taskId,
		worker: "codex",
		role: "developer",
		workspace,
		mode: "workspace-write",
		approvalId: approval.approvalId,
		planVersion: approval.planVersion,
		prompt: "Implement clamp per approved plan v1",
	})) as { dispatchId: string };
	const codeResult = (await bridge.waitForDispatch(codeDisp.dispatchId, 15_000)) as {
		status: string;
		usage: { inputTokens: number | null; source: string };
	};
	assert.equal(codeResult.status, "SUCCEEDED");
	assert.equal(codeResult.usage.source, "unavailable");
	assert.equal(codeResult.usage.inputTokens, null);

	// Trace aggregation links both dispatches under one runId without coercing null tokens to 0.
	const trace = bridge.readTraceSummary(created.runId) as {
		runId: string;
		usageCoverage: { totalExecutions: number; withTokens: number; totalInputTokens: number | null };
	};
	assert.equal(trace.runId, created.runId);
	assert.equal(trace.usageCoverage.totalExecutions, 2);
	assert.equal(trace.usageCoverage.withTokens, 0);
	assert.equal(trace.usageCoverage.totalInputTokens, null);

	// usage_summary RPC works over the stdio bridge and disables token-optimizer under --mock-workers.
	const summary = (await bridge.call("usage_summary", { limit: 20 })) as {
		engine: { available: boolean; enabled: boolean };
		totals: { executions: number; costUsd: number | null };
		byWorker: Array<{ worker: string; dashboardPort: number }>;
	};
	assert.equal(summary.engine.available, false);
	assert.equal(summary.engine.enabled, false);
	assert.equal(summary.totals.executions, 2);
	assert.equal(summary.totals.costUsd, null);
	assert.equal(summary.byWorker.length, 4);
	assert.equal(summary.byWorker.find((w) => w.worker === "grok")?.dashboardPort, 24848);
});

it("reads eval reports from evalReportsDir cleanly", () => {
	const mockReport = { reportId: "live-eval-report", mode: "live", summary: { passed: 1, total: 1 } };
	fs.writeFileSync(path.join(evalReportsDir, "live-eval-report.json"), JSON.stringify(mockReport), "utf8");
	const res = bridge.readEvalReports();
	assert.equal(res.reports.length, 1);
	assert.equal(res.reports[0]?.file, "live-eval-report.json");
});
