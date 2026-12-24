// Data-only contract for the Zimo Orchestrator Hub kind (`zimo.orchestrator.hub`).
// Shared by server, worker, and web facets — no Node-only or React imports here.
import {
	arr,
	bool,
	editor,
	int,
	lit,
	method,
	obj,
	opt,
	participant,
	str,
	union,
	unknown,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { zimoPlugin } from "./plugin.ts";

export const ZimoHubView = zimoPlugin.view("hub");

export const WorkerNameSchema = union([lit("agy"), lit("codex"), lit("claude"), lit("grok")]);
export const WorkerRoleSchema = union([lit("planner"), lit("developer"), lit("reviewer"), lit("researcher")]);
export const ExecutionModeSchema = union([lit("read-only"), lit("workspace-write")]);
export const ApprovalDecisionSchema = union([lit("APPROVED"), lit("REJECTED")]);

export const ZimoSettingsSchema = obj({
	zimoHome: str(),
	hostEntryPath: str(),
	allowedWorkspaces: arr(str()),
	evalReportsDir: str(),
	mockWorkers: bool(),
});

export const ZimoMakeInputSchema = obj({
	zimoHome: opt(str()),
	hostEntryPath: opt(str()),
	allowedWorkspaces: opt(arr(str())),
	evalReportsDir: opt(str()),
	mockWorkers: opt(bool()),
});

export const ZimoHubKind = zimoPlugin.thing("hub", {
	version: 1,
	make: { atLeast: editor },
	input: ZimoMakeInputSchema,
	state: {
		settings: ZimoSettingsSchema,
	},
	methods: {
		// Read tick (viewer+)
		getSnapshot: method(
			obj({
				refreshWorkers: opt(bool()),
				taskLimit: opt(int({ min: 1, max: 100 })),
			}),
			unknown(),
		),
		listWorkers: method(
			obj({
				refresh: opt(bool()),
			}),
			unknown(),
		),
		queryTask: method(
			obj({
				taskId: opt(str()),
				runId: opt(str()),
				limit: opt(int({ min: 1, max: 200 })),
			}),
			unknown(),
		),
		readResult: method(
			obj({
				taskId: opt(str()),
				dispatchId: opt(str()),
			}),
			unknown(),
		),
		readPlan: method(
			obj({
				locator: str({ min: 1 }),
			}),
			unknown(),
		),
		readTrace: method(
			obj({
				runId: str({ min: 1 }),
			}),
			unknown(),
		),
		readEvalReports: method(obj({}), unknown()),

		// Operate tick (participant+, exposed to agents via worker.ts)
		createTask: method(
			obj({
				goal: str({ min: 1 }),
				workspace: str({ min: 1 }),
				runId: opt(str()),
				parentTaskId: opt(str()),
				constraints: opt(arr(str())),
				acceptance: opt(arr(str())),
			}),
			unknown(),
		),
		requestApproval: method(
			obj({
				taskId: str({ min: 1 }),
				planContent: str({ min: 1 }),
				summary: opt(str()),
				action: opt(str()),
				expiresInMs: opt(int({ min: 1 })),
			}),
			unknown(),
		),
		dispatchTask: method(
			obj({
				idempotencyKey: str({ min: 1 }),
				taskId: str({ min: 1 }),
				worker: WorkerNameSchema,
				role: WorkerRoleSchema,
				workspace: str({ min: 1 }),
				mode: ExecutionModeSchema,
				prompt: opt(str()),
				approvalId: opt(str()),
				planVersion: opt(int({ min: 1 })),
				requireApproval: opt(bool()),
				timeoutMs: opt(int({ min: 1 })),
				wait: opt(bool()),
			}),
			unknown(),
		),
		messageWorker: method(
			obj({
				idempotencyKey: str({ min: 1 }),
				taskId: str({ min: 1 }),
				sessionId: str({ min: 1 }),
				prompt: str({ min: 1 }),
				mode: opt(ExecutionModeSchema),
				approvalId: opt(str()),
				planVersion: opt(int({ min: 1 })),
				timeoutMs: opt(int({ min: 1 })),
				wait: opt(bool()),
			}),
			unknown(),
		),
		cancelTask: method(
			obj({
				taskId: str({ min: 1 }),
				dispatchId: opt(str()),
				gracePeriodMs: opt(int({ min: 0 })),
				reason: opt(str()),
			}),
			unknown(),
		),

		// Approve tick (editor+, human UI only — NEVER registered in worker.ts)
		decideApproval: method(
			obj({
				approvalId: str({ min: 1 }),
				taskId: opt(str()),
				planVersion: opt(int({ min: 1 })),
				decision: ApprovalDecisionSchema,
				comment: opt(str()),
			}),
			unknown(),
		),
		updateSettings: method(
			obj({
				zimoHome: opt(str()),
				hostEntryPath: opt(str()),
				allowedWorkspaces: opt(arr(str())),
				evalReportsDir: opt(str()),
				mockWorkers: opt(bool()),
			}),
			ZimoSettingsSchema,
		),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: [
				"settings",
				"getSnapshot",
				"listWorkers",
				"queryTask",
				"readResult",
				"readPlan",
				"readTrace",
				"readEvalReports",
			],
			atLeast: viewer,
		},
		operate: {
			label: messages.message("tickOperate"),
			gives: [
				"read",
				"createTask",
				"requestApproval",
				"dispatchTask",
				"messageWorker",
				"cancelTask",
			],
			atLeast: participant,
		},
		approve: {
			label: messages.message("tickApprove"),
			gives: ["operate", "decideApproval", "updateSettings"],
			atLeast: editor,
		},
	},
});

export type ZimoSettings = {
	zimoHome: string;
	hostEntryPath: string;
	allowedWorkspaces: string[];
	evalReportsDir: string;
	mockWorkers: boolean;
};

export const DEFAULT_ZIMO_SETTINGS: ZimoSettings = {
	zimoHome: "",
	hostEntryPath: "",
	allowedWorkspaces: [],
	evalReportsDir: "",
	mockWorkers: false,
};
