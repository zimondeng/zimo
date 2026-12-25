// Pi Roam KindServer + worker tools tests for `zimo.orchestrator` (`ZimoHubKind`).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, Workspace } from "@earendil-works/pi-roam/v1";
import {
	ids,
	type KindServer,
	kindServer,
	runTool,
	toolNames,
} from "@earendil-works/pi-roam/v1/testing";
import { withChordHost } from "@earendil-works/pi-roam/v1/worker";
import { KindTools } from "@earendil-works/pi-roam/v1/worker/harness";
import { ZimoHubKind } from "../contract.ts";
import { zimoPlugin } from "../plugin.ts";
import zimoServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const HOST_ENTRY = fileURLToPath(new URL("../../../packages/host/dist/bin/zimo-host.js", import.meta.url));

let k: KindServer<typeof ZimoHubKind>;
let tmpDir: string;
let zimoHome: string;
let workspace: string;

beforeEach(async () => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-roam-server-"));
	zimoHome = path.join(tmpDir, "zimo-home");
	workspace = path.join(tmpDir, "repo");
	fs.mkdirSync(zimoHome, { recursive: true });
	fs.mkdirSync(workspace, { recursive: true });
	k = await kindServer({ name: zimoPlugin.name, root: ROOT, server: zimoServer }, ZimoHubKind, context);
});

afterEach(async () => {
	await k.close();
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

it("enforces read / operate / approve ticks across Viewer, Participant, and Editor", async () => {
	const viewer = await k.person("ViewerUser");
	const participant = await k.person("ParticipantUser");
	const editor = await k.person("EditorUser");
	const hub = await k.thingIn(k.pi, "Zimo", {
		zimoHome,
		hostEntryPath: HOST_ENTRY,
		allowedWorkspaces: [workspace],
		mockWorkers: true,
	});

	await k.role(k.pi, hub, { kind: "person", person: viewer.person }, "viewer");
	await k.role(k.pi, hub, { kind: "person", person: participant.person }, "participant");
	await k.role(k.pi, hub, { kind: "person", person: editor.person }, "editor");

	// Viewer: read only
	await k.holding(viewer, k.pi, hub, async (ref, ctx) => {
		assert.equal(ref.createTask, undefined);
		assert.equal(ref.decideApproval, undefined);
		const snap = (await ref.getSnapshot!({ refreshWorkers: false }, ctx)) as {
			workers: unknown[];
			memoryStats: { l2Total: number };
			usageSummary: { totals: { executions: number }; byWorker: unknown[] } | null;
			error: string | null;
		};
		assert.equal(snap.error, null);
		assert.equal(snap.workers.length, 4);
		assert.equal(snap.memoryStats.l2Total, 0);
		assert.deepEqual(await ref.getMemoryStats!({}, ctx), snap.memoryStats);
		assert.equal(ref.backfillMemory, undefined);
		assert.equal(ref.upsertMemoryNote, undefined);
		assert.ok(snap.usageSummary);
		assert.equal(snap.usageSummary.byWorker.length, 4);
		const usage = (await ref.getUsageSummary!({ limit: 10 }, ctx)) as {
			totals: { executions: number };
			byWorker: unknown[];
		};
		assert.equal(usage.totals.executions, 0);
		assert.equal(usage.byWorker.length, 4);
	});

	// Participant: operate allowed, approve forbidden
	await k.holding(participant, k.pi, hub, async (ref, ctx) => {
		const backfill = await ref.backfillMemory!({ dryRun: true }, ctx) as { dryRun: boolean };
		assert.equal(backfill.dryRun, true);
		const { note } = await ref.upsertMemoryNote!({
			slug: "checks", title: "Tests", category: "rule", scopeType: "global", body: "Run vitest",
			manualSource: { title: "Guide", content: "Use vitest" },
		}, ctx) as { note: { createdBy: string; sourceEntryIds: string[] } };
		assert.equal(note.createdBy, "pi-roam:" + participant.person);
		assert.equal(note.sourceEntryIds.length, 1);
		assert.ok(ref.createTask);
		assert.ok(ref.requestApproval);
		assert.ok(ref.dispatchTask);
		assert.equal(ref.decideApproval, undefined);
		assert.equal(ref.updateSettings, undefined);
	});

	await k.holding(viewer, k.pi, hub, async (ref, ctx) => {
		const { hits } = await ref.searchMemory!({ query: "vitest", layer: "l1" }, ctx) as {
			hits: { sourceEntryIds: string[] }[];
		};
		const { entries } = await ref.readMemory!({ entryId: hits[0]!.sourceEntryIds[0]! }, ctx) as {
			entries: { content: string }[];
		};
		assert.equal(entries[0]!.content, "Use vitest");
		const brief = await ref.getMemoryBrief!({}, ctx) as { contentMd: string };
		assert.match(brief.contentMd, /Run vitest/);
	});

	// Editor: full lifecycle including human decideApproval
	await k.holding(editor, k.pi, hub, async (ref, ctx) => {
		const task = (await ref.createTask!({ goal: "Test approval via Pi Roam", workspace }, ctx)) as {
			taskId: string;
			runId: string;
		};
		const approval = (await ref.requestApproval!(
			{ taskId: task.taskId, planContent: "# Approved Plan\nProceed." },
			ctx,
		)) as { approvalId: string; planVersion: number; taskStatus: string };
		assert.equal(approval.taskStatus, "WAITING_USER");

		const decided = (await ref.decideApproval!(
			{
				approvalId: approval.approvalId,
				taskId: task.taskId,
				planVersion: approval.planVersion,
				decision: "APPROVED",
				comment: "LGTM from Editor",
			},
			ctx,
		)) as { status: string; taskStatus: string };
		assert.equal(decided.status, "APPROVED");
		assert.equal(decided.taskStatus, "READY");

		const disp = (await ref.dispatchTask!(
			{
				idempotencyKey: "roam-editor-dispatch-1",
				taskId: task.taskId,
				worker: "codex",
				role: "developer",
				workspace,
				mode: "workspace-write",
				approvalId: approval.approvalId,
				planVersion: approval.planVersion,
				prompt: "Implement feature",
				wait: true,
			},
			ctx,
		)) as { result: { status: string } };
		assert.equal(disp.result.status, "SUCCEEDED");
	});
});

it("exposes ONLY the 8 safe orchestration tools (plus make) in worker.ts and NEVER decide-approval", async () => {
	const session = ids.session("zimo-tools-check");
	const ws = await k.workspace(session);
	const hub = await k.thingIn(ws, "Zimo", {
		zimoHome,
		hostEntryPath: HOST_ENTRY,
		allowedWorkspaces: [workspace],
		mockWorkers: true,
	});

	const w = await k.worker(session);
	const contributed = w.contributions(KindTools);
	const entry = contributed.flatMap(({ value }) => value).find((each) => each.kind === ZimoHubKind.name);
	assert.ok(entry, `Expected KindTools entry for ${ZimoHubKind.name}`);

	const workerPrincipal = { kind: "worker" as const, session };
	await k.host.root(
		async (ctx) => {
			const here = await ctx.get(Workspace, { workspace: ws });
			const tools = entry.tools({
				here,
				get agent() {
					throw new Error("no agent thing in kindServer test");
				},
				given: () => {
					throw new Error("no harness in kindServer test");
				},
			});
			const part = { tools };
			const names = toolNames(part);
			assert.deepEqual(names, [
				"cancel-task",
				"create-task",
				"dispatch-task",
				"list-workers",
				"make",
				"message-worker",
				"query-task",
				"read-result",
				"request-approval",
			]);
			assert.ok(!names.includes("decide-approval"));
			assert.ok(!names.includes("decide_approval"));
			assert.ok(!names.includes("update-settings"));

			const workerHost = Object.create(k.host) as typeof k.host;
			workerHost.root = (fn, rootCtx, opts) =>
				k.host.root(fn, rootCtx, { ...opts, principal: workerPrincipal });
			const toolCtx = withChordHost(workerHost, ctx);
			const listText = await runTool(part, "list-workers", { hub, refresh: false }, toolCtx);
			const listJson = JSON.parse(listText) as { workers: Array<{ name: string }> };
			assert.equal(listJson.workers.length, 4);

			const createdText = await runTool(part, "create-task", { hub, goal: "Agent task", workspace }, toolCtx);
			const created = JSON.parse(createdText) as { taskId: string };
			assert.ok(created.taskId);
		},
		context,
		{ principal: workerPrincipal },
	);

	// Even as an Editor in its own workspace, a worker principal MUST be refused by requireHumanDecidedBy.
	await k.holding(workerPrincipal, ws, hub, async (ref, callCtx) => {
		if (ref.decideApproval) {
			await assert.rejects(
				() => ref.decideApproval!({ approvalId: "apr_fake", decision: "APPROVED" }, callCtx),
				/restricted to human Pi Roam users/,
			);
		} else {
			assert.equal(ref.decideApproval, undefined);
		}
	});
});
