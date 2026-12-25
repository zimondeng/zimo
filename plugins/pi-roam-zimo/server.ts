// Server facet for Zimo Hub: persists per-Hub settings via `thingValue` and bridges
// RPC calls over NDJSON JSON-RPC 2.0 stdio to `zimo-host`.
import { defineFacet, type JsonValue } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import {
	DEFAULT_ZIMO_SETTINGS,
	ZimoHubKind,
	type ZimoSettings,
	ZimoSettingsSchema,
} from "./contract.ts";
import { ZimoHostBridge } from "./own.server.ts";
import { zimoPlugin } from "./plugin.ts";

const Settings = zimoPlugin.thingValue(ZimoHubKind, "settings", {
	version: 1,
	schema: ZimoSettingsSchema,
	empty: DEFAULT_ZIMO_SETTINGS,
});

function mergeSettings(base: ZimoSettings, patch: Partial<ZimoSettings>): ZimoSettings {
	return {
		zimoHome: patch.zimoHome ?? base.zimoHome,
		hostEntryPath: patch.hostEntryPath ?? base.hostEntryPath,
		allowedWorkspaces: patch.allowedWorkspaces ? [...patch.allowedWorkspaces] : [...base.allowedWorkspaces],
		evalReportsDir: patch.evalReportsDir ?? base.evalReportsDir,
		mockWorkers: patch.mockWorkers ?? base.mockWorkers,
	};
}

function asJson(value: unknown): JsonValue {
	return value as JsonValue;
}

function requireHumanDecidedBy(caller: { kind: string; person?: string; session?: string }): string {
	if (caller.kind !== "person") {
		throw new Error("decideApproval is restricted to human Pi Roam users; agents may never approve plans.");
	}
	return `pi-roam:${caller.person ?? "person"}`;
}

export default defineFacet((host) => {
	const bridges = new Map<string, { bridge: ZimoHostBridge; refs: number }>();

	const acquireBridge = (thingId: string, currentSettings: ZimoSettings): ZimoHostBridge => {
		const existing = bridges.get(thingId);
		if (existing) {
			existing.refs += 1;
			existing.bridge.updateSettings(currentSettings);
			return existing.bridge;
		}
		const created = new ZimoHostBridge(currentSettings);
		bridges.set(thingId, { bridge: created, refs: 1 });
		return created;
	};

	const getBridge = (thingId: string, currentSettings: ZimoSettings): ZimoHostBridge => {
		const existing = bridges.get(thingId);
		if (existing) {
			existing.bridge.updateSettings(currentSettings);
			return existing.bridge;
		}
		const created = new ZimoHostBridge(currentSettings);
		bridges.set(thingId, { bridge: created, refs: 0 });
		return created;
	};

	const releaseBridge = async (thingId: string): Promise<void> => {
		const existing = bridges.get(thingId);
		if (!existing) return;
		existing.refs = Math.max(0, existing.refs - 1);
		if (existing.refs === 0) {
			bridges.delete(thingId);
			await existing.bridge.close();
		}
	};

	const forceCloseBridge = async (thingId: string): Promise<void> => {
		const existing = bridges.get(thingId);
		if (!existing) return;
		bridges.delete(thingId);
		await existing.bridge.close();
	};

	thingServer(host, ZimoHubKind, {
		values: [Settings],
		making: async ({ thing, input }, ctx) => {
			await Settings.start(thing, mergeSettings(DEFAULT_ZIMO_SETTINGS, input), ctx);
		},
		deleted: async (thing) => {
			await forceCloseBridge(thing);
		},
		implement: ({ thing, caller, self }) => {
			const settings = Settings.at(self, thing);
			const bridge = (): ZimoHostBridge => getBridge(thing, settings.value.value);
			self.open(
				async () => acquireBridge(thing, settings.value.value),
				async () => {
					await releaseBridge(thing);
				},
			);

			const runReadSnapshot = async (refreshWorkers?: boolean, taskLimit?: number): Promise<JsonValue> => {
				const b = bridge();
				let hostInfo: Record<string, unknown> | null = null;
				let workers: unknown[] = [];
				let tasks: unknown[] = [];
				let executions: unknown[] = [];
				let approvals: unknown[] = [];
				let artifacts: unknown[] = [];
				let error: string | null = null;

				try {
					hostInfo = (await b.call("host.info")) as Record<string, unknown>;
					const workersRes = (await b.call("list_workers", {
						...(refreshWorkers !== undefined ? { refresh: refreshWorkers } : {}),
					})) as { workers?: unknown[] };
					workers = Array.isArray(workersRes.workers) ? workersRes.workers : [];

					const queryRes = (await b.call("query_task", {
						limit: taskLimit ?? 40,
					})) as {
						task?: Record<string, unknown> | null;
						tasks?: unknown[];
						executions?: unknown[];
						approvals?: unknown[];
						artifacts?: unknown[];
					};
					tasks = Array.isArray(queryRes.tasks) ? queryRes.tasks : queryRes.task ? [queryRes.task] : [];
					executions = Array.isArray(queryRes.executions) ? queryRes.executions : [];
					approvals = Array.isArray(queryRes.approvals) ? queryRes.approvals : [];
					artifacts = Array.isArray(queryRes.artifacts) ? queryRes.artifacts : [];
				} catch (err) {
					error = err instanceof Error ? err.message : String(err);
				}

				const evalReports = b.readEvalReports();
				let memoryStats: unknown;
				try {
					memoryStats = await b.call("memory_stats", {});
				} catch {
					memoryStats = null;
				}
				let usageSummary: unknown = null;
				try {
					usageSummary = await b.call("usage_summary", { limit: 100 });
				} catch {
					usageSummary = null;
				}
				return asJson({
					hostInfo,
					workers,
					tasks,
					executions,
					approvals,
					artifacts,
					evalReports,
					memoryStats,
					usageSummary,
					error,
				});
			};

			return {
				settings: () => settings.value,

				// Read tick
				getSnapshot: async ({ refreshWorkers, taskLimit }) => runReadSnapshot(refreshWorkers, taskLimit),
				listWorkers: async ({ refresh }) =>
					asJson(
						await bridge().call("list_workers", {
							...(refresh !== undefined ? { refresh } : {}),
						}),
					),
				queryTask: async ({ taskId, runId, limit }) =>
					asJson(
						await bridge().call("query_task", {
							...(taskId ? { taskId } : {}),
							...(runId ? { runId } : {}),
							...(limit !== undefined ? { limit } : {}),
						}),
					),
				readResult: async ({ taskId, dispatchId }) =>
					asJson(
						await bridge().call("read_result", {
							...(taskId ? { taskId } : {}),
							...(dispatchId ? { dispatchId } : {}),
						}),
					),
				readPlan: async ({ locator }) => asJson(bridge().readPlanFile(locator)),
				readTrace: async ({ runId }) => asJson(bridge().readTraceSummary(runId)),
				readEvalReports: async () => asJson(bridge().readEvalReports()),
				getMemoryStats: async () => asJson(await bridge().call("memory_stats", {})),
				searchMemory: async (params) => asJson(await bridge().call("memory_search", params)),
				readMemory: async (params) => asJson(await bridge().call("memory_read", params)),
				getMemoryBrief: async (params) => asJson(await bridge().call("memory_get_brief", params)),
				getUsageSummary: async ({ worker, runId, sinceDays, limit, backfill }) =>
					asJson(
						await bridge().call("usage_summary", {
							...(worker ? { worker } : {}),
							...(runId ? { runId } : {}),
							...(sinceDays !== undefined ? { sinceDays } : {}),
							...(limit !== undefined ? { limit } : {}),
							...(backfill !== undefined ? { backfill } : {}),
						}),
					),

				// Operate tick
				backfillMemory: async (params) => asJson(await bridge().call("memory_backfill", params)),
				upsertMemoryNote: async (params) => asJson(await bridge().call("memory_upsert_note", {
					...params,
					createdBy: "pi-roam:" + (caller.kind === "person" ? caller.person : caller.kind === "agent" ? caller.session : caller.kind),
				})),
				createTask: async ({ goal, workspace, runId, parentTaskId, constraints, acceptance }) =>
					asJson(
						await bridge().call("create_task", {
							goal,
							workspace,
							...(runId ? { runId } : {}),
							...(parentTaskId ? { parentTaskId } : {}),
							...(constraints ? { constraints } : {}),
							...(acceptance ? { acceptance } : {}),
						}),
					),
				requestApproval: async ({ taskId, planContent, summary, action, expiresInMs }) =>
					asJson(
						await bridge().call("request_approval", {
							taskId,
							planContent,
							...(summary ? { summary } : {}),
							...(action ? { action } : {}),
							...(expiresInMs !== undefined ? { expiresInMs } : {}),
						}),
					),
				dispatchTask: async ({
					idempotencyKey,
					taskId,
					worker,
					role,
					workspace,
					mode,
					prompt,
					approvalId,
					planVersion,
					requireApproval,
					timeoutMs,
					wait,
				}) => {
					const b = bridge();
					const dispatched = (await b.call("dispatch_task", {
						idempotencyKey,
						taskId,
						worker,
						role,
						workspace,
						mode,
						...(prompt ? { prompt } : {}),
						...(approvalId ? { approvalId } : {}),
						...(planVersion !== undefined ? { planVersion } : {}),
						...(requireApproval !== undefined ? { requireApproval } : {}),
						...(timeoutMs !== undefined ? { timeoutMs } : {}),
					})) as { dispatchId?: string };
					if (wait && dispatched.dispatchId) {
						const result = await b.waitForDispatch(dispatched.dispatchId, timeoutMs ?? 180_000);
						return asJson({ dispatch: dispatched, result });
					}
					return asJson(dispatched);
				},
				messageWorker: async ({
					idempotencyKey,
					taskId,
					sessionId,
					prompt,
					mode,
					approvalId,
					planVersion,
					timeoutMs,
					wait,
				}) => {
					const b = bridge();
					const dispatched = (await b.call("message_worker", {
						idempotencyKey,
						taskId,
						sessionId,
						prompt,
						...(mode ? { mode } : {}),
						...(approvalId ? { approvalId } : {}),
						...(planVersion !== undefined ? { planVersion } : {}),
						...(timeoutMs !== undefined ? { timeoutMs } : {}),
					})) as { dispatchId?: string };
					if (wait && dispatched.dispatchId) {
						const result = await b.waitForDispatch(dispatched.dispatchId, timeoutMs ?? 180_000);
						return asJson({ dispatch: dispatched, result });
					}
					return asJson(dispatched);
				},
				cancelTask: async ({ taskId, dispatchId, gracePeriodMs, reason }) =>
					asJson(
						await bridge().call("cancel_task", {
							taskId,
							...(dispatchId ? { dispatchId } : {}),
							...(gracePeriodMs !== undefined ? { gracePeriodMs } : {}),
							...(reason ? { reason } : {}),
						}),
					),
				launchTokenOptimizerDashboard: async ({ worker, grantAntigravityConsent }) =>
					asJson(
						await bridge().launchTokenOptimizerDashboard(worker, {
							grantAntigravityConsent,
						}),
					),

				// Approve tick (human UI only — privileged one-shot zimo-host child)
				decideApproval: async ({ approvalId, taskId, planVersion, decision, comment }) => {
					const decidedBy = requireHumanDecidedBy(caller);
					return asJson(
						await bridge().decideApprovalPrivileged({
							approvalId,
							decision,
							decidedBy,
							...(taskId ? { taskId } : {}),
							...(planVersion !== undefined ? { planVersion } : {}),
							...(comment ? { comment } : {}),
						}),
					);
				},
				updateSettings: async (patch, ctx) => {
					let updated = DEFAULT_ZIMO_SETTINGS;
					await settings.update((cur) => {
						updated = mergeSettings(cur, patch);
						return updated;
					}, ctx);
					const existing = bridges.get(thing);
					if (existing) {
						existing.bridge.updateSettings(updated);
					}
					return updated;
				},
			};
		},
	});
});
