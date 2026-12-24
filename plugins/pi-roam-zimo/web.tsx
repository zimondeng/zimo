// Web UI facet for Zimo Hub: ACP workers, pending human plan approvals, tasks/executions,
// traces, eval reports, and Hub settings.
import { Button, Card, CodeSnippet, Heading, Input, Separator, Stack, Text, TextArea } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	LanIcon,
	type ThingSettingsProps,
	type ThingViewProps,
	thingPage,
	useAction,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useState } from "react";
import { ZimoHubKind, ZimoHubView, type ZimoSettings } from "./contract.ts";
import { messages } from "./messages.ts";

type AnyRecord = Record<string, unknown>;

type SnapshotData = {
	hostInfo: AnyRecord | null;
	workers: AnyRecord[];
	tasks: AnyRecord[];
	executions: AnyRecord[];
	approvals: AnyRecord[];
	artifacts: AnyRecord[];
	evalReports: { dir: string | null; reports: Array<{ file: string; report: AnyRecord }> };
	error: string | null;
};

export default defineFacet((_host, self) => {
	thingPage(self, ZimoHubKind, {
		title: messages.message("kindTitle"),
		icon: LanIcon,
		views: [
			{
				id: ZimoHubView,
				title: messages.message("view"),
				area: "main",
				component: ZimoHubScreen,
				read: ["settings"],
			},
		],
		settings: {
			component: ZimoSettingsPanel,
			read: ["settings"],
		},
	});
	self.contribute(Translations, messages.translations);
});

function formatTokens(usage: unknown): string {
	if (!usage || typeof usage !== "object") return "unavailable";
	const rec = usage as AnyRecord;
	const inp = rec.inputTokens === null || rec.inputTokens === undefined ? "null" : String(rec.inputTokens);
	const out = rec.outputTokens === null || rec.outputTokens === undefined ? "null" : String(rec.outputTokens);
	const cost = rec.costUsd === null || rec.costUsd === undefined ? "null" : `$${Number(rec.costUsd).toFixed(4)}`;
	const src = typeof rec.source === "string" ? rec.source : "unavailable";
	const reason = typeof rec.reason === "string" && rec.reason ? ` (${rec.reason})` : "";
	return `${inp} in / ${out} out | cost=${cost} | ${src}${reason}`;
}

function ZimoHubScreen({ held }: ThingViewProps<typeof ZimoHubKind, ["settings"]>) {
	const { settings } = held.data;
	const read = held.can.read;
	const operate = held.can.operate;
	const approve = held.can.approve;
	const action = useAction(held);
	const { t } = useMessages(messages);

	const [snapshot, setSnapshot] = useState<SnapshotData | null>(null);
	const [loading, setLoading] = useState(false);
	const [planCache, setPlanCache] = useState<Record<string, string>>({});
	const [openPlans, setOpenPlans] = useState<Record<string, boolean>>({});
	const [comments, setComments] = useState<Record<string, string>>({});
	const [traceSummary, setTraceSummary] = useState<AnyRecord | null>(null);

	const refresh = useCallback(
		(refreshWorkers = false) => {
			if (!read) return;
			setLoading(true);
			void action
				.run(async (ctx) => {
					const data = (await read.getSnapshot({ refreshWorkers, taskLimit: 40 }, ctx)) as SnapshotData;
					setSnapshot(data);
				})
				.finally(() => setLoading(false));
		},
		[action, read],
	);

	useEffect(() => {
		refresh(false);
	}, [refresh]);

	const togglePlan = (artifactId: string, locator: string) => {
		if (!read) return;
		const currentlyOpen = Boolean(openPlans[artifactId]);
		setOpenPlans((prev) => ({ ...prev, [artifactId]: !currentlyOpen }));
		if (!currentlyOpen && planCache[artifactId] === undefined) {
			void action.run(async (ctx) => {
				const res = (await read.readPlan({ locator }, ctx)) as { content?: string };
				setPlanCache((prev) => ({ ...prev, [artifactId]: res.content ?? "" }));
			});
		}
	};

	const loadTrace = (runId: string) => {
		if (!read) return;
		void action.run(async (ctx) => {
			const res = (await read.readTrace({ runId }, ctx)) as AnyRecord;
			setTraceSummary(res);
		});
	};

	const decide = (approvalId: string, taskId: string, planVersion: number, decision: "APPROVED" | "REJECTED") => {
		if (!approve) return;
		const comment = comments[approvalId]?.trim() || undefined;
		void action.run(async (ctx) => {
			await approve.decideApproval({ approvalId, taskId, planVersion, decision, comment }, ctx);
			const data = (await approve.getSnapshot({ refreshWorkers: false, taskLimit: 40 }, ctx)) as SnapshotData;
			setSnapshot(data);
		});
	};

	const cancelTask = (taskId: string, dispatchId?: string) => {
		if (!operate) return;
		void action.run(async (ctx) => {
			await operate.cancelTask({ taskId, dispatchId, reason: "Cancelled from Pi Roam Zimo UI" }, ctx);
			const data = (await operate.getSnapshot({ refreshWorkers: false, taskLimit: 40 }, ctx)) as SnapshotData;
			setSnapshot(data);
		});
	};

	const artifactsById = new Map<string, AnyRecord>();
	for (const art of snapshot?.artifacts ?? []) {
		if (typeof art.artifactId === "string") {
			artifactsById.set(art.artifactId, art);
		}
	}

	const pendingApprovals = (snapshot?.approvals ?? []).filter((a) => a.status === "PENDING");
	const hostInfo = snapshot?.hostInfo;

	return (
		<Stack direction="column" gap="large">
			<Stack direction="row" gap="auto" align="center" wrap="wrap">
				<Stack direction="column" gap="xxSmall">
					<Heading level={2} size={3}>
						Zimo Orchestrator
					</Heading>
					<Text>
						Host:{" "}
						{hostInfo
							? `${String(hostInfo.hostImpl ?? "ts")} (protocol v${String(hostInfo.protocolVersion ?? 1)}) · ${String(hostInfo.zimoHome ?? settings.zimoHome)}`
							: settings.zimoHome || "default ~/.zimo"}
						{settings.mockWorkers ? " · MOCK WORKERS" : ""}
					</Text>
				</Stack>
				<Button hierarchy="secondary" pending={loading || action.pending} onClick={() => refresh(true)}>
					{t("refresh")}
				</Button>
			</Stack>

			<ErrorLine text={action.error ?? snapshot?.error ?? null} />

			<Separator />

			<Stack direction="column" gap="small">
				<Heading level={3} size={4}>
					ACP Workers
				</Heading>
				<Stack direction="row" gap="small" wrap="wrap">
					{(snapshot?.workers ?? []).map((w) => {
						const name = String(w.name ?? "unknown");
						const available = Boolean(w.available);
						const transport = String(w.transport ?? "unknown");
						const auth = String(w.authStatus ?? "unknown");
						const version = String(w.version ?? "n/a");
						const resume = Boolean(w.supportsResume);
						return (
							<Card key={name} padded>
								<Stack direction="column" gap="xxSmall">
									<Heading level={4} size={5}>
										{name}
									</Heading>
									<Text>
										{available ? "AVAILABLE" : "UNAVAILABLE"} · {transport} · {auth}
									</Text>
									<Text>
										version={version} · resume={String(resume)}
									</Text>
									{typeof w.reason === "string" && w.reason ? <Text>{w.reason}</Text> : null}
								</Stack>
							</Card>
						);
					})}
					{(snapshot?.workers ?? []).length === 0 ? <Text>No worker data yet. Click Refresh.</Text> : null}
				</Stack>
			</Stack>

			<Separator />

			<Stack direction="column" gap="small">
				<Heading level={3} size={4}>
					Pending Plan Approvals ({pendingApprovals.length})
				</Heading>
				{pendingApprovals.length === 0 ? (
					<Text>No plans waiting for human approval.</Text>
				) : (
					pendingApprovals.map((approval) => {
						const approvalId = String(approval.approvalId ?? "");
						const taskId = String(approval.taskId ?? "");
						const planVersion = Number(approval.planVersion ?? 1);
						const artifactId = String(approval.artifactId ?? "");
						const art = artifactsById.get(artifactId);
						const locator = typeof art?.locator === "string" ? art.locator : "";
						const sha = typeof art?.sha256 === "string" ? art.sha256.slice(0, 16) : "n/a";
						const isOpen = Boolean(openPlans[artifactId]);
						return (
							<Card key={approvalId} padded>
								<Stack direction="column" gap="small">
									<Text>
										<strong>{approvalId}</strong> · task={taskId} · plan=v{planVersion} · sha256={sha}…
									</Text>
									{locator ? (
										<Button
											hierarchy="tertiary"
											density="compact"
											onClick={() => togglePlan(artifactId, locator)}
										>
											{isOpen ? t("hidePlan") : t("viewPlan")}
										</Button>
									) : null}
									{isOpen && planCache[artifactId] !== undefined ? (
										<CodeSnippet language="markdown" code={planCache[artifactId] ?? ""} />
									) : null}
									{approve !== undefined ? (
										<Stack direction="column" gap="xSmall">
											<Input
												type="text"
												placeholder="Optional approval or rejection comment"
												value={comments[approvalId] ?? ""}
												onChange={(e) =>
													setComments((prev) => ({
														...prev,
														[approvalId]: e.target.value,
													}))
												}
											/>
											<Stack direction="row" gap="small">
												<Button
													hierarchy="primary"
													semantic="positive"
													pending={action.pending}
													onClick={() => decide(approvalId, taskId, planVersion, "APPROVED")}
												>
													{t("approvePlan")}
												</Button>
												<Button
													hierarchy="secondary"
													semantic="negative"
													pending={action.pending}
													onClick={() => decide(approvalId, taskId, planVersion, "REJECTED")}
												>
													{t("rejectPlan")}
												</Button>
											</Stack>
										</Stack>
									) : (
										<Text>Editor role (Approve tick) required to approve or reject plans.</Text>
									)}
								</Stack>
							</Card>
						);
					})
				)}
			</Stack>

			<Separator />

			<Stack direction="column" gap="small">
				<Heading level={3} size={4}>
					Tasks &amp; Executions
				</Heading>
				{(snapshot?.tasks ?? []).length === 0 ? (
					<Text>No tasks recorded in this ZIMO_HOME yet.</Text>
				) : (
					(snapshot?.tasks ?? []).map((task) => {
						const taskId = String(task.taskId ?? "");
						const runId = String(task.runId ?? "");
						const status = String(task.status ?? "");
						const relatedExecs = (snapshot?.executions ?? []).filter((e) => e.taskId === taskId);
						return (
							<Card key={taskId} padded>
								<Stack direction="column" gap="xSmall">
									<Stack direction="row" gap="auto" align="center" wrap="wrap">
										<Text>
											<strong>{taskId}</strong> [{status}] · plan=v{String(task.planVersion ?? 0)}
										</Text>
										<Button
											hierarchy="tertiary"
											density="compact"
											onClick={() => loadTrace(runId)}
										>
											Load Trace ({runId.slice(0, 12)})
										</Button>
									</Stack>
									<Text>{String(task.goal ?? "")}</Text>
									{relatedExecs.map((exec) => {
										const dispatchId = String(exec.dispatchId ?? "");
										const execStatus = String(exec.status ?? "");
										const active = execStatus === "STARTING" || execStatus === "RUNNING";
										return (
											<Stack key={dispatchId} direction="row" gap="small" align="center" wrap="wrap">
												<Text>
													· {String(exec.worker ?? "")} ({String(exec.role ?? "")}/{String(exec.mode ?? "")}) —{" "}
													{execStatus} · {formatTokens(exec.usage)}
												</Text>
												{active && operate !== undefined ? (
													<Button
														hierarchy="secondary"
														semantic="negative"
														density="compact"
														pending={action.pending}
														onClick={() => cancelTask(taskId, dispatchId)}
													>
														{t("cancelTask")}
													</Button>
												) : null}
											</Stack>
										);
									})}
								</Stack>
							</Card>
						);
					})
				)}
			</Stack>

			{traceSummary ? (
				<>
					<Separator />
					<Stack direction="column" gap="small">
						<Heading level={3} size={4}>
							Trace Summary: {String(traceSummary.runId ?? "")}
						</Heading>
						<CodeSnippet language="json" code={JSON.stringify(traceSummary, null, 2)} />
					</Stack>
				</>
			) : null}

			<Separator />

			<Stack direction="column" gap="small">
				<Heading level={3} size={4}>
					Eval Reports ({snapshot?.evalReports.reports.length ?? 0})
				</Heading>
				{snapshot?.evalReports.dir ? <Text>Source: {snapshot.evalReports.dir}</Text> : null}
				{(snapshot?.evalReports.reports ?? []).length === 0 ? (
					<Text>No eval reports found yet. Run `pnpm evals` or `ZIMO_LIVE_E2E=1 pnpm evals:live`.</Text>
				) : (
					(snapshot?.evalReports.reports ?? []).map(({ file, report }) => {
						const summary = (report.summary ?? {}) as AnyRecord;
						const coverage = (report.usageCoverage ?? {}) as AnyRecord;
						return (
							<Card key={file} padded>
								<Stack direction="column" gap="xxSmall">
									<Heading level={4} size={5}>
										{file} ({String(report.mode ?? "unknown")})
									</Heading>
									<Text>
										Passed: {String(summary.passed ?? 0)}/{String(summary.total ?? 0)} · Token coverage:{" "}
										{String(coverage.withTokens ?? 0)}/{String(coverage.totalExecutions ?? 0)} · Cost coverage:{" "}
										{String(coverage.withCost ?? 0)}/{String(coverage.totalExecutions ?? 0)}
									</Text>
									<Text>Generated: {String(report.generatedAt ?? "n/a")}</Text>
								</Stack>
							</Card>
						);
					})
				)}
			</Stack>
		</Stack>
	);
}

function ZimoSettingsPanel({ held, readOnly }: ThingSettingsProps<typeof ZimoHubKind, ["settings"]>) {
	const current = held.data.settings;
	const approve = held.can.approve;
	const action = useAction(held);
	const { t } = useMessages(messages);

	const [zimoHome, setZimoHome] = useState(current.zimoHome);
	const [hostEntryPath, setHostEntryPath] = useState(current.hostEntryPath);
	const [allowedText, setAllowedText] = useState(current.allowedWorkspaces.join("\n"));
	const [evalReportsDir, setEvalReportsDir] = useState(current.evalReportsDir);
	const [mockWorkers, setMockWorkers] = useState(current.mockWorkers);

	useEffect(() => {
		setZimoHome(current.zimoHome);
		setHostEntryPath(current.hostEntryPath);
		setAllowedText(current.allowedWorkspaces.join("\n"));
		setEvalReportsDir(current.evalReportsDir);
		setMockWorkers(current.mockWorkers);
	}, [current]);

	const editable = !readOnly && approve !== undefined;

	const save = () => {
		if (!approve) return;
		const next: ZimoSettings = {
			zimoHome: zimoHome.trim(),
			hostEntryPath: hostEntryPath.trim(),
			allowedWorkspaces: allowedText
				.split(/\r?\n/)
				.map((s) => s.trim())
				.filter((s) => s.length > 0),
			evalReportsDir: evalReportsDir.trim(),
			mockWorkers,
		};
		void action.run((ctx) => approve.updateSettings(next, ctx));
	};

	return (
		<Stack direction="column" gap="small">
			{!editable ? <Text>{t("readOnlyNote")}</Text> : null}
			<Stack direction="column" gap="xxSmall">
				<Text>ZIMO_HOME (blank = env or ~/.zimo)</Text>
				<Input
					type="text"
					disabled={!editable}
					value={zimoHome}
					onChange={(e) => setZimoHome(e.target.value)}
				/>
			</Stack>
			<Stack direction="column" gap="xxSmall">
				<Text>zimo-host entry path (blank = auto-detect)</Text>
				<Input
					type="text"
					disabled={!editable}
					value={hostEntryPath}
					onChange={(e) => setHostEntryPath(e.target.value)}
				/>
			</Stack>
			<Stack direction="column" gap="xxSmall">
				<Text>Allowed workspaces (one path per line)</Text>
				<TextArea
					monospace
					disabled={!editable}
					value={allowedText}
					onValueChange={setAllowedText}
				/>
			</Stack>
			<Stack direction="column" gap="xxSmall">
				<Text>Eval reports directory (blank = auto-detect)</Text>
				<Input
					type="text"
					disabled={!editable}
					value={evalReportsDir}
					onChange={(e) => setEvalReportsDir(e.target.value)}
				/>
			</Stack>
			<Stack direction="row" gap="small" align="center">
				<input
					type="checkbox"
					disabled={!editable}
					checked={mockWorkers}
					onChange={(e) => setMockWorkers(e.target.checked)}
				/>
				<Text>Use mock workers (`--mock-workers`, offline testing)</Text>
			</Stack>
			{editable ? (
				<Button hierarchy="primary" pending={action.pending} onClick={save}>
					{t("saveSettings")}
				</Button>
			) : null}
			<ErrorLine text={action.error} />
		</Stack>
	);
}
