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

const memoryContext = { workspace: opt(str()), runId: opt(str()), taskId: opt(str()) };
const memoryFilters = { ...memoryContext, worker: opt(WorkerNameSchema), limit: opt(int({ min: 1, max: 100 })) };
const memoryScope = union([lit("global"), lit("workspace"), lit("run"), lit("task")]);
const memoryStatus = union([lit("active"), lit("superseded"), lit("archived")]);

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
		getMemoryStats: method(obj({}), unknown()),
		searchMemory: method(obj({
			...memoryFilters, query: str(), layer: opt(union([lit("all"), lit("l1"), lit("l2")])),
			kinds: opt(arr(str())), categories: opt(arr(str())), status: opt(memoryStatus), since: opt(str()),
		}), unknown()),
		readMemory: method(obj({
			...memoryFilters, entryId: opt(str()), entryIds: opt(arr(str())), dispatchId: opt(str()),
			sessionId: opt(str()), kind: opt(str()), fromSeq: opt(int()), toSeq: opt(int()),
			order: opt(union([lit("asc"), lit("desc")])), maxChars: opt(int()),
		}), unknown()),
		getMemoryBrief: method(obj({
			...memoryContext, scopeType: opt(memoryScope), scopeId: opt(str()), maxChars: opt(int()),
			forceRefresh: opt(bool()), includeGlobalRules: opt(bool()),
		}), unknown()),
		getUsageSummary: method(
			obj({
				worker: opt(WorkerNameSchema),
				runId: opt(str({ min: 1 })),
				sinceDays: opt(int({ min: 1, max: 365 })),
				limit: opt(int({ min: 1, max: 500 })),
				backfill: opt(bool()),
			}),
			unknown(),
		),

		// Operate tick (participant+, memory methods are Hub-only)
		backfillMemory: method(obj({ dryRun: opt(bool()), limit: opt(int({ min: 1, max: 50000 })) }), unknown()),
		upsertMemoryNote: method(obj({
			noteId: opt(str()), slug: str(), scopeType: memoryScope, scopeId: opt(str()), category: str(),
			title: str(), body: str(), tags: opt(arr(str())), sourceEntryIds: opt(arr(str())),
			manualSource: opt(obj({ title: str(), content: str(), ...memoryContext })),
			runId: opt(str()), taskId: opt(str()), status: opt(memoryStatus), supersededBy: opt(str()),
		}), unknown()),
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
		launchTokenOptimizerDashboard: method(
			obj({
				worker: WorkerNameSchema,
				grantAntigravityConsent: opt(bool()),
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
				"getUsageSummary",
				"getMemoryStats",
				"searchMemory",
				"readMemory",
				"getMemoryBrief",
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
				"launchTokenOptimizerDashboard",
				"backfillMemory",
				"upsertMemoryNote",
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
