// Worker facet: registers the 8 safe Zimo orchestration tools (plus `make`) under `ZimoHubKind`.
// Security invariant: `decide-approval` and `update-settings` are NEVER registered as agent tools.
import {
	agentTool,
	arr,
	bool,
	defineFacet,
	int,
	lit,
	obj,
	opt,
	str,
	ThingId,
	union,
	unknown,
	Workspace,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	getThingWith,
	MAKER_NOTE,
	makeAsAgents,
	type SessionObjects,
	thingTools,
	WORKSPACE_FROM,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ZimoHubKind } from "./contract.ts";

const HUB_FROM = `\`hub\` from ${agentTool(Workspace.name, "things")} or a make's answer`;

const INSTRUCTIONS = [
	"Zimo Hub orchestrates 4 ACP v1 worker agents through zimo-host:",
	"- agy: planner (read-only design & architecture proposals)",
	"- codex: developer (implementation & unit tests)",
	"- claude: reviewer / supplementary developer",
	"- grok: researcher (bounded read-only information gathering)",
	"",
	"Workflow rules:",
	"1. Always call `list-workers` before routing tasks; report unavailable workers honestly.",
	"2. Do NOT fan out to all 4 workers unnecessarily — pick the single best-suited worker per task.",
	"3. Before any `workspace-write` dispatch in a planned task, freeze the plan with `request-approval` and STOP when taskStatus is `WAITING_USER`. Ask the human to approve the plan in the Zimo Hub UI.",
	"4. NEVER try to approve a plan yourself (there is no approval tool for agents).",
	"5. Pass `wait: true` on `dispatch-task` or `message-worker` when you want the host result immediately, or poll with `query-task` / `read-result`.",
].join("\n");

const WorkerNameParam = union([lit("agy"), lit("codex"), lit("claude"), lit("grok")]);
const WorkerRoleParam = union([lit("planner"), lit("developer"), lit("reviewer"), lit("researcher")]);
const ExecutionModeParam = union([lit("read-only"), lit("workspace-write")]);

export default defineFacet((_host, self) => {
	thingTools(self, ZimoHubKind, {
		description:
			"Zimo Hub: orchestrate AGY, Codex, Claude Code, and Grok via ACP v1 with plan approval gates, traces, and evals.",
		instructions: INSTRUCTIONS,
		tools: ({ here }) => [
			makeTool(here),
			listWorkersTool(),
			createTaskTool(),
			requestApprovalTool(),
			dispatchTaskTool(),
			queryTaskTool(),
			messageWorkerTool(),
			cancelTaskTool(),
			readResultTool(),
		],
	});
});

function makeTool(here: SessionObjects["here"]) {
	return defineTool({
		name: "make",
		description: `Creates a Zimo Hub in this session or in \`workspace\` (${WORKSPACE_FROM}). Answers \`{ hub }\`. ${MAKER_NOTE}`,
		parameters: obj({
			workspace: opt(WorkspaceId),
			name: str({ min: 1, max: 200 }),
			zimoHome: opt(str()),
			hostEntryPath: opt(str()),
			allowedWorkspaces: opt(arr(str())),
			evalReportsDir: opt(str()),
			mockWorkers: opt(bool()),
		}),
		structuredOutputSchema: obj({ hub: ThingId }),
		execute: async ({ workspace, name, ...input }, _api, context) =>
			answered({
				hub: await chord((ctx) => makeAsAgents(here, workspace, ZimoHubKind, { name, input }, ctx), context),
			}),
	});
}

function listWorkersTool() {
	return defineTool({
		name: "list-workers",
		description: `Lists availability, auth status, transport (acp/native-cli), resume support, and versions for agy, codex, claude, and grok (${HUB_FROM}).`,
		parameters: obj({
			hub: ThingId,
			refresh: opt(bool()),
		}),
		structuredOutputSchema: unknown(),
		replay: "safe",
		execute: async ({ hub, refresh }, _api, context) =>
			answered(
				await chord(
					async (ctx) => (await getThingWith(ZimoHubKind, hub, "read", ctx)).listWorkers({ refresh }, ctx),
					context,
				),
			),
	});
}

function createTaskTool() {
	return defineTool({
		name: "create-task",
		description: `Creates a tracked task (and optional runId) inside an allowed workspace (${HUB_FROM}).`,
		parameters: obj({
			hub: ThingId,
			goal: str({ min: 1 }),
			workspace: str({ min: 1 }),
			runId: opt(str()),
			parentTaskId: opt(str()),
			constraints: opt(arr(str())),
			acceptance: opt(arr(str())),
		}),
		structuredOutputSchema: unknown(),
		execute: async ({ hub, ...args }, _api, context) =>
			answered(
				await chord(
					async (ctx) => (await getThingWith(ZimoHubKind, hub, "operate", ctx)).createTask(args, ctx),
					context,
				),
			),
	});
}

function requestApprovalTool() {
	return defineTool({
		name: "request-approval",
		description: `Freezes an immutable plan artifact (plan-vN.md with sha256) and transitions the task to WAITING_USER so a human can approve or reject it in the Zimo Hub UI (${HUB_FROM}).`,
		parameters: obj({
			hub: ThingId,
			taskId: str({ min: 1 }),
			planContent: str({ min: 1 }),
			summary: opt(str()),
			action: opt(str()),
			expiresInMs: opt(int({ min: 1 })),
		}),
		structuredOutputSchema: unknown(),
		execute: async ({ hub, ...args }, _api, context) =>
			answered(
				await chord(
					async (ctx) => (await getThingWith(ZimoHubKind, hub, "operate", ctx)).requestApproval(args, ctx),
					context,
				),
			),
	});
}

function dispatchTaskTool() {
	return defineTool({
		name: "dispatch-task",
		description: `Dispatches a bounded task to one worker (agy/codex/claude/grok). Always pass a unique \`idempotencyKey\`. Write-mode tasks in planned flows require an approved \`approvalId\` + matching \`planVersion\` (${HUB_FROM}).`,
		parameters: obj({
			hub: ThingId,
			idempotencyKey: str({ min: 1 }),
			taskId: str({ min: 1 }),
			worker: WorkerNameParam,
			role: WorkerRoleParam,
			workspace: str({ min: 1 }),
			mode: ExecutionModeParam,
			prompt: opt(str()),
			approvalId: opt(str()),
			planVersion: opt(int({ min: 1 })),
			requireApproval: opt(bool()),
			timeoutMs: opt(int({ min: 1 })),
			wait: opt(bool()),
		}),
		structuredOutputSchema: unknown(),
		execute: async ({ hub, ...args }, _api, context) =>
			answered(
				await chord(
					async (ctx) => (await getThingWith(ZimoHubKind, hub, "operate", ctx)).dispatchTask(args, ctx),
					context,
				),
			),
	});
}

function queryTaskTool() {
	return defineTool({
		name: "query-task",
		description: `Queries task status, execution attempts, approvals, and artifact references (${HUB_FROM}).`,
		parameters: obj({
			hub: ThingId,
			taskId: opt(str()),
			runId: opt(str()),
			limit: opt(int({ min: 1, max: 200 })),
		}),
		structuredOutputSchema: unknown(),
		replay: "safe",
		execute: async ({ hub, ...args }, _api, context) =>
			answered(
				await chord(
					async (ctx) => (await getThingWith(ZimoHubKind, hub, "read", ctx)).queryTask(args, ctx),
					context,
				),
			),
	});
}

function messageWorkerTool() {
	return defineTool({
		name: "message-worker",
		description: `Resumes an existing worker native session with a follow-up prompt (${HUB_FROM}). Fails honestly if the worker does not support resume.`,
		parameters: obj({
			hub: ThingId,
			idempotencyKey: str({ min: 1 }),
			taskId: str({ min: 1 }),
			sessionId: str({ min: 1 }),
			prompt: str({ min: 1 }),
			mode: opt(ExecutionModeParam),
			approvalId: opt(str()),
			planVersion: opt(int({ min: 1 })),
			timeoutMs: opt(int({ min: 1 })),
			wait: opt(bool()),
		}),
		structuredOutputSchema: unknown(),
		execute: async ({ hub, ...args }, _api, context) =>
			answered(
				await chord(
					async (ctx) => (await getThingWith(ZimoHubKind, hub, "operate", ctx)).messageWorker(args, ctx),
					context,
				),
			),
	});
}

function cancelTaskTool() {
	return defineTool({
		name: "cancel-task",
		description: `Cancels a running task/dispatch and cleans up its worker process tree (${HUB_FROM}).`,
		parameters: obj({
			hub: ThingId,
			taskId: str({ min: 1 }),
			dispatchId: opt(str()),
			gracePeriodMs: opt(int({ min: 0 })),
			reason: opt(str()),
		}),
		structuredOutputSchema: unknown(),
		execute: async ({ hub, ...args }, _api, context) =>
			answered(
				await chord(
					async (ctx) => (await getThingWith(ZimoHubKind, hub, "operate", ctx)).cancelTask(args, ctx),
					context,
				),
			),
	});
}

function readResultTool() {
	return defineTool({
		name: "read-result",
		description: `Reads the structured execution result, nativeSessionId, artifact references, and honest token/cost usage (${HUB_FROM}).`,
		parameters: obj({
			hub: ThingId,
			taskId: opt(str()),
			dispatchId: opt(str()),
		}),
		structuredOutputSchema: unknown(),
		replay: "safe",
		execute: async ({ hub, ...args }, _api, context) =>
			answered(
				await chord(
					async (ctx) => (await getThingWith(ZimoHubKind, hub, "read", ctx)).readResult(args, ctx),
					context,
				),
			),
	});
}
