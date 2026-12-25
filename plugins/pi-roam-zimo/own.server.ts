// Server-only NDJSON JSON-RPC 2.0 stdio bridge to `zimo-host` + safe local readers.
// Uses ONLY Node built-ins so the plugin has zero external runtime dependencies and
// remains 100% compatible when `zimo-host` migrates from TypeScript to Rust.
import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { ZimoSettings } from "./contract.ts";

export const ZIMO_SCHEMA_VERSION = 1;
const MAX_READ_FILE_BYTES = 256 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 45_000;
const DEFAULT_WAIT_DISPATCH_MS = 180_000;

export class ZimoBridgeError extends Error {
	readonly errorCode: string;
	readonly details?: unknown;

	constructor(errorCode: string, message: string, details?: unknown) {
		super(message);
		this.name = "ZimoBridgeError";
		this.errorCode = errorCode;
		this.details = details;
	}
}

type JsonObject = Record<string, unknown>;

type PendingRpc = {
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	timer: NodeJS.Timeout;
};

export type RpcEventPayload = {
	eventType?: string;
	runId?: string | null;
	taskId?: string | null;
	dispatchId?: string | null;
	status?: string | null;
	[key: string]: unknown;
};

function expandHome(input: string): string {
	const trimmed = input.trim();
	if (trimmed === "~") return os.homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return path.join(os.homedir(), trimmed.slice(2));
	}
	return trimmed;
}

export function resolveEffectiveZimoHome(settings: ZimoSettings, env: NodeJS.ProcessEnv = process.env): string {
	const candidate = settings.zimoHome.trim() || env.ZIMO_HOME?.trim() || "";
	return candidate ? path.resolve(expandHome(candidate)) : path.join(os.homedir(), ".zimo");
}

function cwdRelativeCandidate(...segments: string[]): string | null {
	try {
		const candidate = path.resolve(process.cwd(), ...segments);
		return fs.existsSync(candidate) ? candidate : null;
	} catch {
		return null;
	}
}

export function resolveHostEntryPath(settings: ZimoSettings, env: NodeJS.ProcessEnv = process.env): string {
	const explicit = settings.hostEntryPath.trim();
	if (explicit) {
		return path.resolve(expandHome(explicit));
	}
	const fromEnv = env.ZIMO_HOST_ENTRY?.trim();
	if (fromEnv) {
		return path.resolve(expandHome(fromEnv));
	}
	const fromCwd = cwdRelativeCandidate("packages", "host", "dist", "bin", "zimo-host.js");
	if (fromCwd) {
		return fromCwd;
	}
	throw new ZimoBridgeError(
		"WORKER_UNAVAILABLE",
		"Could not locate zimo-host entrypoint. Set `hostEntryPath` in Zimo Hub Settings or ZIMO_HOST_ENTRY env var.",
	);
}

export function resolveEvalReportsDir(settings: ZimoSettings, env: NodeJS.ProcessEnv = process.env): string | null {
	const explicit = settings.evalReportsDir.trim();
	if (explicit) {
		return path.resolve(expandHome(explicit));
	}
	const fromEnv = env.ZIMO_EVAL_REPORTS_DIR?.trim();
	if (fromEnv) {
		return path.resolve(expandHome(fromEnv));
	}
	const fromCwd = cwdRelativeCandidate("eval-reports");
	if (fromCwd) {
		return fromCwd;
	}
	const zimoHome = resolveEffectiveZimoHome(settings, env);
	const inHome = path.join(zimoHome, "eval-reports");
	return fs.existsSync(inHome) ? inHome : null;
}

function normalizePathForCompare(p: string): string {
	const norm = path.normalize(p);
	return process.platform === "win32" ? norm.toLowerCase() : norm;
}

export function assertContainedPath(targetPath: string, rootDir: string): string {
	const realRoot = fs.realpathSync(path.resolve(rootDir));
	const resolvedCandidate = path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(realRoot, targetPath);
	let realTarget: string;
	try {
		realTarget = fs.realpathSync(resolvedCandidate);
	} catch {
		throw new ZimoBridgeError("WORKSPACE_NOT_ALLOWED", `Path "${targetPath}" does not exist or cannot be accessed inside "${realRoot}".`);
	}
	const normRoot = normalizePathForCompare(realRoot);
	const normTarget = normalizePathForCompare(realTarget);
	const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
	if (normTarget !== normRoot && !normTarget.startsWith(prefix)) {
		throw new ZimoBridgeError("WORKSPACE_NOT_ALLOWED", `Path "${targetPath}" escapes allowed root "${realRoot}".`);
	}
	return realTarget;
}

function buildHostChildEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...baseEnv };
	const hasProxy = Boolean(env.HTTP_PROXY || env.HTTPS_PROXY || env.http_proxy || env.https_proxy);
	if (hasProxy && !env.NODE_USE_ENV_PROXY) {
		env.NODE_USE_ENV_PROXY = "1";
	}
	return env;
}

function isHarmlessSqliteWarning(line: string): boolean {
	return (
		line.includes("ExperimentalWarning: SQLite is an experimental feature") ||
		line.includes("node --trace-warnings")
	);
}

function settingsFingerprint(settings: ZimoSettings, zimoHome: string, hostEntry: string): string {
	return JSON.stringify({
		zimoHome,
		hostEntry,
		allowedWorkspaces: settings.allowedWorkspaces,
		mockWorkers: settings.mockWorkers,
	});
}

function buildHostArgs(settings: ZimoSettings, zimoHome: string, hostEntry: string, privilegedCli: boolean): string[] {
	const args: string[] = ["--disable-warning=ExperimentalWarning", hostEntry, "--zimo-home", zimoHome];
	for (const ws of settings.allowedWorkspaces) {
		const trimmed = ws.trim();
		if (trimmed) {
			args.push("--allowed-workspace", path.resolve(expandHome(trimmed)));
		}
	}
	if (settings.mockWorkers) {
		args.push("--mock-workers");
	}
	if (privilegedCli) {
		args.push("--privileged-cli");
	}
	return args;
}

/**
 * Low-level stdio NDJSON JSON-RPC 2.0 connection to a single `zimo-host` child process.
 */
class StdioHostConnection {
	private child: ChildProcessWithoutNullStreams | null = null;
	private rl: readline.Interface | null = null;
	private nextId = 1;
	private readonly pending = new Map<string, PendingRpc>();
	private readonly eventListeners = new Set<(evt: RpcEventPayload) => void>();
	private stderrTail: string[] = [];
	private closed = false;

	readonly command: string;
	readonly args: string[];
	readonly env: NodeJS.ProcessEnv;

	constructor(command: string, args: string[], env: NodeJS.ProcessEnv) {
		this.command = command;
		this.args = args;
		this.env = env;
	}

	isAlive(): boolean {
		return !this.closed && this.child !== null && this.child.exitCode === null && !this.child.killed;
	}

	onEvent(listener: (evt: RpcEventPayload) => void): () => void {
		this.eventListeners.add(listener);
		return () => {
			this.eventListeners.delete(listener);
		};
	}

	private ensureStarted(): void {
		if (this.isAlive()) return;
		if (this.closed) {
			throw new ZimoBridgeError("INTERNAL_ERROR", "StdioHostConnection is closed.");
		}
		this.stderrTail = [];
		const child = spawn(this.command, this.args, {
			stdio: ["pipe", "pipe", "pipe"],
			env: buildHostChildEnv(this.env),
			windowsHide: true,
		});
		this.child = child;

		const rl = readline.createInterface({
			input: child.stdout,
			crlfDelay: Number.POSITIVE_INFINITY,
		});
		this.rl = rl;

		rl.on("line", (line) => {
			const trimmed = line.trim();
			if (!trimmed) return;
			let msg: JsonObject;
			try {
				msg = JSON.parse(trimmed) as JsonObject;
			} catch {
				this.recordStderr(`Invalid JSON on host stdout: ${trimmed.slice(0, 200)}`);
				return;
			}

			if (msg.method === "event" && msg.params && typeof msg.params === "object") {
				const evt = msg.params as RpcEventPayload;
				for (const listener of this.eventListeners) {
					try {
						listener(evt);
					} catch {
						// Ignore listener failures so IPC stays healthy.
					}
				}
				return;
			}

			const id = typeof msg.id === "string" || typeof msg.id === "number" ? String(msg.id) : null;
			if (!id) return;
			const entry = this.pending.get(id);
			if (!entry) return;
			this.pending.delete(id);
			clearTimeout(entry.timer);

			if (msg.error && typeof msg.error === "object") {
				const errObj = msg.error as JsonObject;
				const data = errObj.data && typeof errObj.data === "object" ? (errObj.data as JsonObject) : {};
				const code = typeof data.errorCode === "string" ? data.errorCode : "INTERNAL_ERROR";
				const message = typeof errObj.message === "string" ? errObj.message : "Host RPC error";
				entry.reject(new ZimoBridgeError(code, message, data.details));
				return;
			}
			entry.resolve(msg.result);
		});

		const errRl = readline.createInterface({
			input: child.stderr,
			crlfDelay: Number.POSITIVE_INFINITY,
		});
		errRl.on("line", (line) => {
			const trimmed = line.trim();
			if (!trimmed || isHarmlessSqliteWarning(trimmed)) return;
			this.recordStderr(trimmed);
		});

		child.once("error", (err) => {
			this.rejectAll(new ZimoBridgeError("INTERNAL_ERROR", `Failed to spawn zimo-host: ${err.message}`));
		});

		child.once("exit", (code, signal) => {
			const detail = this.stderrTail.length > 0 ? ` stderr=${this.stderrTail.join(" | ")}` : "";
			this.rejectAll(
				new ZimoBridgeError(
					"INTERNAL_ERROR",
					`zimo-host exited (code=${String(code)}, signal=${String(signal)}).${detail}`,
				),
			);
			this.child = null;
			this.rl?.close();
			this.rl = null;
		});
	}

	private recordStderr(line: string): void {
		this.stderrTail.push(line);
		if (this.stderrTail.length > 20) {
			this.stderrTail.shift();
		}
	}

	private rejectAll(err: Error): void {
		for (const [id, entry] of this.pending.entries()) {
			this.pending.delete(id);
			clearTimeout(entry.timer);
			entry.reject(err);
		}
	}

	async call(method: string, params: JsonObject = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<unknown> {
		this.ensureStarted();
		const child = this.child;
		if (!child || !child.stdin.writable) {
			throw new ZimoBridgeError("INTERNAL_ERROR", "zimo-host stdin is not writable.");
		}
		const id = `req_${this.nextId}`;
		this.nextId += 1;

		const envelope = JSON.stringify({
			jsonrpc: "2.0",
			id,
			method,
			params: { schemaVersion: ZIMO_SCHEMA_VERSION, ...params },
		});

		return await new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new ZimoBridgeError("EXECUTION_TIMEOUT", `Host RPC "${method}" timed out after ${timeoutMs}ms.`));
			}, timeoutMs);
			timer.unref?.();

			this.pending.set(id, { resolve, reject, timer });
			child.stdin.write(`${envelope}\n`, (err) => {
				if (err) {
					this.pending.delete(id);
					clearTimeout(timer);
					reject(new ZimoBridgeError("INTERNAL_ERROR", `Failed to write to zimo-host stdin: ${err.message}`));
				}
			});
		});
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		const child = this.child;
		this.rejectAll(new ZimoBridgeError("INTERNAL_ERROR", "StdioHostConnection closed."));
		this.rl?.close();
		this.rl = null;
		if (!child) return;

		await new Promise<void>((resolve) => {
			if (child.exitCode !== null || child.signalCode !== null) {
				resolve();
				return;
			}
			const killer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// Already gone
				}
				resolve();
			}, 3_000);
			killer.unref?.();
			child.once("exit", () => {
				clearTimeout(killer);
				resolve();
			});
			try {
				child.stdin.end();
			} catch {
				// Ignore
			}
		});
		this.child = null;
	}
}

export type ZimoHostBridgeOptions = {
	nodeExecPath?: string;
	env?: NodeJS.ProcessEnv;
};

/**
 * Manages an unprivileged persistent `zimo-host` child for `read`/`operate` calls,
 * and spawns a short-lived `--privileged-cli` child strictly for human `decideApproval` calls.
 */
export class ZimoHostBridge {
	private settings: ZimoSettings;
	private readonly nodeExecPath: string;
	private readonly env: NodeJS.ProcessEnv;
	private conn: StdioHostConnection | null = null;
	private activeFingerprint: string | null = null;

	constructor(settings: ZimoSettings, options: ZimoHostBridgeOptions = {}) {
		this.settings = settings;
		this.nodeExecPath = options.nodeExecPath ?? process.execPath;
		this.env = options.env ?? process.env;
	}

	updateSettings(next: ZimoSettings): void {
		this.settings = next;
		// Next call compares fingerprint and cleanly restarts if host args changed.
	}

	private async getConnection(): Promise<StdioHostConnection> {
		const zimoHome = resolveEffectiveZimoHome(this.settings, this.env);
		const hostEntry = resolveHostEntryPath(this.settings, this.env);
		const fp = settingsFingerprint(this.settings, zimoHome, hostEntry);

		if (this.conn && this.activeFingerprint === fp && this.conn.isAlive()) {
			return this.conn;
		}
		if (this.conn) {
			await this.conn.close();
			this.conn = null;
		}
		const args = buildHostArgs(this.settings, zimoHome, hostEntry, false);
		this.conn = new StdioHostConnection(this.nodeExecPath, args, this.env);
		this.activeFingerprint = fp;
		return this.conn;
	}

	async call(method: string, params: JsonObject = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<unknown> {
		if (method === "decide_approval") {
			throw new ZimoBridgeError(
				"APPROVAL_MISMATCH",
				"decide_approval must go through decideApprovalPrivileged() only.",
			);
		}
		const conn = await this.getConnection();
		return await conn.call(method, params, timeoutMs);
	}

	/**
	 * Spawns a dedicated one-shot `--privileged-cli` host child ONLY for human approval decisions,
	 * then closes it immediately so no privileged child ever lingers.
	 */
	async decideApprovalPrivileged(params: {
		approvalId: string;
		taskId?: string;
		planVersion?: number;
		decision: "APPROVED" | "REJECTED";
		decidedBy: string;
		comment?: string;
	}): Promise<unknown> {
		const zimoHome = resolveEffectiveZimoHome(this.settings, this.env);
		const hostEntry = resolveHostEntryPath(this.settings, this.env);
		const args = buildHostArgs(this.settings, zimoHome, hostEntry, true);
		const privConn = new StdioHostConnection(this.nodeExecPath, args, this.env);
		try {
			return await privConn.call("decide_approval", params);
		} finally {
			await privConn.close();
		}
	}

	async waitForDispatch(dispatchId: string, timeoutMs = DEFAULT_WAIT_DISPATCH_MS): Promise<unknown> {
		const conn = await this.getConnection();
		const terminal = new Set(["SUCCEEDED", "FAILED", "CANCELLED", "UNKNOWN"]);

		// Check immediately in case dispatch already finished before listener attached.
		try {
			const current = (await conn.call("read_result", { dispatchId })) as JsonObject | null;
			if (current && typeof current.status === "string" && terminal.has(current.status)) {
				return current;
			}
		} catch {
			// Fall through to event wait + final query.
		}

		await new Promise<void>((resolve) => {
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				unsubscribe();
				resolve();
			};
			const timer = setTimeout(finish, timeoutMs);
			timer.unref?.();
			const unsubscribe = conn.onEvent((evt) => {
				if (evt.eventType === "worker.finished" && evt.dispatchId === dispatchId) {
					finish();
				}
			});
		});

		return await conn.call("read_result", { dispatchId });
	}

	readPlanFile(locator: string): { locator: string; content: string; truncated: boolean } {
		const zimoHome = resolveEffectiveZimoHome(this.settings, this.env);
		const artifactsRoot = path.join(zimoHome, "artifacts");
		if (!fs.existsSync(artifactsRoot)) {
			throw new ZimoBridgeError("INVALID_PARAMS", `Artifacts directory does not exist: ${artifactsRoot}`);
		}
		const safePath = assertContainedPath(locator, artifactsRoot);
		const buf = fs.readFileSync(safePath);
		const truncated = buf.byteLength > MAX_READ_FILE_BYTES;
		const content = truncated ? buf.subarray(0, MAX_READ_FILE_BYTES).toString("utf8") : buf.toString("utf8");
		return { locator: safePath, content, truncated };
	}

	readTraceSummary(runId: string): JsonObject {
		const safeRunId = runId.trim();
		if (!/^[A-Za-z0-9._-]+$/.test(safeRunId)) {
			throw new ZimoBridgeError("INVALID_PARAMS", `Invalid runId: ${runId}`);
		}
		const zimoHome = resolveEffectiveZimoHome(this.settings, this.env);
		const logsRoot = path.join(zimoHome, "logs");
		const tracePath = assertContainedPath(path.join(safeRunId, "trace.jsonl"), logsRoot);
		const lines = fs
			.readFileSync(tracePath, "utf8")
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter((l) => l.length > 0);

		const byEventType: Record<string, number> = {};
		const byWorker: Record<
			string,
			{ requests: number; succeeded: number; activeMs: number; transports: string[]; sessions: string[] }
		> = {};
		let activeMs = 0;
		let waitMs = 0;
		const approvalStarts = new Map<string, number>();
		let totalExecutions = 0;
		let withTokens = 0;
		let withCost = 0;
		let inputSum = 0;
		let outputSum = 0;
		let costSum = 0;
		const sources: Record<string, number> = {};
		const events: JsonObject[] = [];

		for (const line of lines) {
			const evt = JSON.parse(line) as JsonObject;
			events.push(evt);
			const type = typeof evt.eventType === "string" ? evt.eventType : "unknown";
			byEventType[type] = (byEventType[type] ?? 0) + 1;

			const ts = typeof evt.timestamp === "string" ? Date.parse(evt.timestamp) : Number.NaN;
			const payload = evt.payload && typeof evt.payload === "object" ? (evt.payload as JsonObject) : {};

			if (type === "approval.requested") {
				const key = typeof payload.approvalId === "string" ? payload.approvalId : String(evt.taskId ?? evt.eventId ?? "");
				if (!Number.isNaN(ts)) approvalStarts.set(key, ts);
			} else if (type === "approval.decided") {
				const key = typeof payload.approvalId === "string" ? payload.approvalId : String(evt.taskId ?? "");
				const start = approvalStarts.get(key);
				if (start !== undefined && !Number.isNaN(ts) && ts >= start) {
					waitMs += ts - start;
				}
			} else if (type === "worker.finished") {
				totalExecutions += 1;
				const dur = typeof evt.durationMs === "number" ? evt.durationMs : 0;
				activeMs += dur;

				const worker = typeof payload.worker === "string" ? payload.worker : "unknown";
				const transport = typeof payload.transport === "string" ? payload.transport : "unknown";
				const entry = byWorker[worker] ?? {
					requests: 0,
					succeeded: 0,
					activeMs: 0,
					transports: [],
					sessions: [],
				};
				entry.requests += 1;
				if (evt.status === "SUCCEEDED") entry.succeeded += 1;
				entry.activeMs += dur;
				if (!entry.transports.includes(transport)) entry.transports.push(transport);
				if (typeof evt.sessionId === "string" && !entry.sessions.includes(evt.sessionId)) {
					entry.sessions.push(evt.sessionId);
				}
				byWorker[worker] = entry;

				const usage = evt.usage && typeof evt.usage === "object" ? (evt.usage as JsonObject) : null;
				const src = usage && typeof usage.source === "string" ? usage.source : "unavailable";
				sources[src] = (sources[src] ?? 0) + 1;
				if (usage && (typeof usage.inputTokens === "number" || typeof usage.outputTokens === "number")) {
					withTokens += 1;
					inputSum += typeof usage.inputTokens === "number" ? usage.inputTokens : 0;
					outputSum += typeof usage.outputTokens === "number" ? usage.outputTokens : 0;
				}
				if (usage && typeof usage.costUsd === "number") {
					withCost += 1;
					costSum += usage.costUsd;
				}
			}
		}

		return {
			runId: safeRunId,
			tracePath,
			eventCount: events.length,
			byEventType,
			byWorker,
			activeMs,
			waitMs,
			usageCoverage: {
				totalExecutions,
				withTokens,
				withCost,
				tokenCoverageRate: totalExecutions > 0 ? withTokens / totalExecutions : 0,
				costCoverageRate: totalExecutions > 0 ? withCost / totalExecutions : 0,
				bySource: sources,
				totalInputTokens: withTokens > 0 ? inputSum : null,
				totalOutputTokens: withTokens > 0 ? outputSum : null,
				totalCostUsd: withCost > 0 ? costSum : null,
			},
			recentEvents: events.slice(-30),
		};
	}

	readEvalReports(): { dir: string | null; reports: Array<{ file: string; report: JsonObject }> } {
		const dir = resolveEvalReportsDir(this.settings, this.env);
		if (!dir || !fs.existsSync(dir)) {
			return { dir: null, reports: [] };
		}
		const reports: Array<{ file: string; report: JsonObject }> = [];
		for (const name of ["live-eval-report.json", "offline-eval-report.json"]) {
			const full = path.join(dir, name);
			if (!fs.existsSync(full)) continue;
			try {
				const parsed = JSON.parse(fs.readFileSync(full, "utf8")) as JsonObject;
				reports.push({ file: name, report: parsed });
			} catch {
				// Skip unreadable report files.
			}
		}
		return { dir, reports };
	}

	async launchTokenOptimizerDashboard(
		worker: "agy" | "codex" | "claude" | "grok",
		options?: { grantAntigravityConsent?: boolean },
	): Promise<{
		ok: boolean;
		worker: string;
		runtime: string;
		port: number;
		url: string;
		alreadyRunning: boolean;
		started: boolean;
		requiresConsent: boolean;
		message: string;
	}> {
		const metaByWorker: Record<
			"agy" | "codex" | "claude" | "grok",
			{ runtime: string; port: number; rollup: string }
		> = {
			agy: { runtime: "antigravity", port: 24847, rollup: "antigravity-rollup" },
			codex: { runtime: "codex", port: 24843, rollup: "collect" },
			claude: { runtime: "claude", port: 24842, rollup: "collect" },
			grok: { runtime: "grok", port: 24848, rollup: "grok-rollup" },
		};
		const meta = metaByWorker[worker];
		const url = `http://127.0.0.1:${meta.port}/token-optimizer`;

		const isReachable = (): Promise<boolean> =>
			new Promise((resolve) => {
				const socket = net.createConnection({ port: meta.port, host: "127.0.0.1" });
				const finish = (ok: boolean) => {
					socket.destroy();
					resolve(ok);
				};
				socket.setTimeout(400);
				socket.once("connect", () => finish(true));
				socket.once("timeout", () => finish(false));
				socket.once("error", () => finish(false));
			});

		if (await isReachable()) {
			return {
				ok: true,
				worker,
				runtime: meta.runtime,
				port: meta.port,
				url,
				alreadyRunning: true,
				started: false,
				requiresConsent: false,
				message: `Dashboard for ${worker} (${meta.runtime}) is already running at ${url}`,
			};
		}

		const zimoHome = resolveEffectiveZimoHome(this.settings, this.env);
		const repoCandidates = [
			this.env.TOKEN_OPTIMIZER_DIR?.trim() ? path.resolve(expandHome(this.env.TOKEN_OPTIMIZER_DIR)) : "",
			path.join(zimoHome, "tools", "token-optimizer"),
			path.join(os.homedir(), ".claude", "token-optimizer"),
			path.join(os.homedir(), ".claude", "skills", "token-optimizer"),
		].filter(Boolean);

		let measurePath: string | null = null;
		for (const repo of repoCandidates) {
			for (const rel of [
				path.join(repo, "skills", "token-optimizer", "scripts", "measure.py"),
				path.join(repo, "scripts", "measure.py"),
			]) {
				if (fs.existsSync(rel)) {
					measurePath = rel;
					break;
				}
			}
			if (measurePath) break;
		}
		if (!measurePath) {
			return {
				ok: false,
				worker,
				runtime: meta.runtime,
				port: meta.port,
				url,
				alreadyRunning: false,
				started: false,
				requiresConsent: false,
				message: "token-optimizer repo not found (expected ~/.zimo/tools/token-optimizer or TOKEN_OPTIMIZER_DIR).",
			};
		}

		const isUsablePython = (binPath: string): boolean => {
			if (binPath.replace(/\//g, "\\").toLowerCase().includes("\\windowsapps\\python")) {
				return false;
			}
			try {
				const out = execFileSync(binPath, ["--version"], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
					timeout: 3_000,
				});
				return /Python 3\./i.test(out);
			} catch {
				return false;
			}
		};

		let pythonPath: string | null = null;
		const envPython = this.env.TOKEN_OPTIMIZER_PYTHON?.trim();
		if (envPython && isUsablePython(envPython)) {
			pythonPath = envPython;
		}
		if (!pythonPath) {
			const locator = process.platform === "win32" ? "where.exe" : "which";
			for (const name of ["python", "python3"]) {
				try {
					const raw = execFileSync(locator, [name], {
						encoding: "utf8",
						stdio: ["ignore", "pipe", "ignore"],
						windowsHide: true,
						timeout: 3_000,
					});
					for (const line of raw.split(/\r?\n/)) {
						const match = line.trim();
						if (match && fs.existsSync(match) && isUsablePython(match)) {
							pythonPath = match;
							break;
						}
					}
					if (pythonPath) break;
				} catch {
					// Continue.
				}
			}
		}
		if (!pythonPath) {
			return {
				ok: false,
				worker,
				runtime: meta.runtime,
				port: meta.port,
				url,
				alreadyRunning: false,
				started: false,
				requiresConsent: false,
				message: "Python 3 executable not found (set TOKEN_OPTIMIZER_PYTHON).",
			};
		}

		const childEnv: NodeJS.ProcessEnv = {
			...this.env,
			TOKEN_OPTIMIZER_RUNTIME: meta.runtime,
			PYTHONUTF8: "1",
			PYTHONIOENCODING: "utf-8",
		};

		if (worker === "agy") {
			const agyHome = this.env.TOKEN_OPTIMIZER_ANTIGRAVITY_HOME?.trim()
				? path.resolve(expandHome(this.env.TOKEN_OPTIMIZER_ANTIGRAVITY_HOME))
				: path.join(os.homedir(), ".gemini");
			const cfgPath = path.join(agyHome, "token-optimizer", "config.json");
			let consented = false;
			if (fs.existsSync(cfgPath)) {
				try {
					const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
					consented = Boolean(parsed.antigravity_consent && parsed.enterprise_consent_shown !== false);
				} catch {
					consented = false;
				}
			}
			if (!consented) {
				if (!options?.grantAntigravityConsent) {
					return {
						ok: false,
						worker,
						runtime: meta.runtime,
						port: meta.port,
						url,
						alreadyRunning: false,
						started: false,
						requiresConsent: true,
						message:
							"Antigravity dashboard rollup requires R20 consent in ~/.gemini/token-optimizer/config.json. Click Grant Consent & Launch to authorize (no global CLI hooks installed).",
					};
				}
				try {
					execFileSync(pythonPath, [measurePath, "consent", "--grant"], {
						env: childEnv,
						stdio: "ignore",
						windowsHide: true,
						timeout: 15_000,
					});
				} catch (err) {
					return {
						ok: false,
						worker,
						runtime: meta.runtime,
						port: meta.port,
						url,
						alreadyRunning: false,
						started: false,
						requiresConsent: true,
						message: `Failed to grant Antigravity consent: ${err instanceof Error ? err.message : String(err)}`,
					};
				}
			}
		}

		try {
			execFileSync(pythonPath, [measurePath, meta.rollup, "--quiet"], {
				env: childEnv,
				stdio: "ignore",
				windowsHide: true,
				timeout: 60_000,
			});
		} catch {
			// Non-fatal rollup failure.
		}

		const child = spawn(
			pythonPath,
			[measurePath, "dashboard", "--serve", "--port", String(meta.port), "--host", "127.0.0.1"],
			{
				env: childEnv,
				detached: true,
				stdio: "ignore",
				windowsHide: true,
			},
		);
		child.unref();

		let live = false;
		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline) {
			if (await isReachable()) {
				live = true;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 250));
		}

		return {
			ok: live,
			worker,
			runtime: meta.runtime,
			port: meta.port,
			url,
			alreadyRunning: false,
			started: live,
			requiresConsent: false,
			message: live
				? `Started ${worker} (${meta.runtime}) dashboard at ${url}`
				: `Spawned ${worker} dashboard process, waiting for port ${meta.port} timed out.`,
		};
	}

	async close(): Promise<void> {
		if (this.conn) {
			const active = this.conn;
			this.conn = null;
			this.activeFingerprint = null;
			await active.close();
		}
	}
}
