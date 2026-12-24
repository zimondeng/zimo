import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import {
  DEFAULT_CANCEL_GRACE_PERIOD_MS,
  type AcpCapabilities,
  type ExecutionMode,
  type Usage,
  type WorkerDispatchRequest,
  type WorkerExecutionResult,
  type WorkerHooks,
  type WorkerName,
  type WorkerRunHandle,
} from "@zimo/protocol";
import {
  assertPathInsideWorkspace,
  extractUsageFromObject,
  finalizeUsage,
  isPathInsideWorkspace,
  mergeUsage,
  spawnProcess,
  terminateProcessTree,
} from "./process-utils.js";

export interface AcpPermissionPolicy {
  mode: ExecutionMode;
  workspace: string;
}

export interface AcpPermissionDecision {
  allowed: boolean;
  reason: string;
  response: acp.RequestPermissionResponse;
}

export interface AcpProbeOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface AcpProbeOutcome {
  ok: boolean;
  protocolVersion: number | string | null;
  agentName: string | null;
  agentVersion: string | null;
  capabilities?: AcpCapabilities;
  authMethods?: Array<{ id: string; name: string }>;
  stderr: string;
  error?: string;
}

export interface AcpRunConfig {
  worker: WorkerName;
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  selectSessionMode?: (
    modes: acp.SessionModeState,
    executionMode: ExecutionMode,
  ) => string | null;
}

const READ_ONLY_SAFE_KINDS = new Set<acp.ToolKind>([
  "read",
  "search",
  "think",
  "fetch",
]);

const MUTATING_KINDS = new Set<acp.ToolKind>([
  "edit",
  "delete",
  "move",
  "execute",
  "switch_mode",
]);

const FORBIDDEN_COMMAND_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  reason: string;
}> = [
  { pattern: /\bgit\s+push\b/i, reason: "git_push_forbidden" },
  {
    pattern: /\bgit\s+merge\b.*\b(main|master)\b/i,
    reason: "main_branch_merge_forbidden",
  },
  {
    pattern: /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f)/i,
    reason: "destructive_git_operation_forbidden",
  },
  {
    pattern: /\brm\s+-[a-z]*r[a-z]*f\s+(\/|~|\$HOME|[A-Za-z]:\\)/i,
    reason: "destructive_rm_forbidden",
  },
  {
    pattern: /\b(remove-item|del|rmdir|rd)\b.*(\/s|\/q|-recurse|-force)/i,
    reason: "destructive_delete_command_forbidden",
  },
  {
    pattern: /\b(format|diskpart|shutdown|reboot)\b/i,
    reason: "destructive_system_command_forbidden",
  },
  {
    pattern: /(~\/|\$HOME|%USERPROFILE%|\\Users\\[^\\]+\\)\.(zimo|codex|claude|grok|gitconfig|ssh)\b/i,
    reason: "global_config_modification_forbidden",
  },
];

const READ_ONLY_TOOL_NAME_ALLOW =
  /\b(read|view|list|ls|find|glob|grep|search|inspect|stat|tree|cat|head|tail|think|plan)\b/i;
const MUTATING_TOOL_NAME_DENY =
  /\b(write|edit|patch|replace|create|delete|remove|rm|move|mv|rename|exec|execute|bash|shell|terminal|command|run|apply)\b/i;

function collectCandidatePaths(
  toolCall: acp.ToolCallUpdate,
): string[] {
  const paths: string[] = [];

  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (typeof loc.path === "string" && loc.path.trim().length > 0) {
        paths.push(loc.path.trim());
      }
    }
  }

  const raw = toolCall.rawInput;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const pathKeys = [
      "path",
      "file_path",
      "filePath",
      "target_path",
      "targetPath",
      "source_path",
      "dest_path",
      "cwd",
      "workdir",
      "directory",
      "dir",
    ];
    for (const key of pathKeys) {
      const value = rec[key];
      if (typeof value === "string" && value.trim().length > 0) {
        paths.push(value.trim());
      }
    }
  }

  return paths;
}

function extractCommandText(toolCall: acp.ToolCallUpdate): string {
  const parts: string[] = [];
  if (toolCall.title) parts.push(toolCall.title);

  const raw = toolCall.rawInput;
  if (typeof raw === "string") {
    parts.push(raw);
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    for (const key of ["command", "cmd", "script", "shell_command", "args"]) {
      const val = rec[key];
      if (typeof val === "string") {
        parts.push(val);
      } else if (Array.isArray(val)) {
        parts.push(val.map(String).join(" "));
      }
    }
  }
  return parts.join(" ");
}

function selectOption(
  options: acp.PermissionOption[],
  allow: boolean,
): acp.RequestPermissionResponse {
  const preferredKinds: acp.PermissionOptionKind[] = allow
    ? ["allow_once", "allow_always"]
    : ["reject_once", "reject_always"];

  for (const kind of preferredKinds) {
    const match = options.find((opt) => opt.kind === kind);
    if (match) {
      return {
        outcome: {
          outcome: "selected",
          optionId: match.optionId,
        },
      };
    }
  }

  return {
    outcome: {
      outcome: "cancelled",
    },
  };
}

export function evaluateAcpPermission(
  params: acp.RequestPermissionRequest,
  policy: AcpPermissionPolicy,
): AcpPermissionDecision {
  const { toolCall, options } = params;
  const kind = toolCall.kind ?? null;
  const candidatePaths = collectCandidatePaths(toolCall);
  const commandText = extractCommandText(toolCall);
  const descriptor = `${toolCall.name ?? ""} ${toolCall.title ?? ""}`.trim();

  // 1. Always enforce workspace path containment on every referenced path.
  for (const candidatePath of candidatePaths) {
    if (!isPathInsideWorkspace(candidatePath, policy.workspace)) {
      return {
        allowed: false,
        reason: `path_outside_workspace:${candidatePath}`,
        response: selectOption(options, false),
      };
    }
  }

  // 2. Always block forbidden destructive / git-push / global-config commands.
  for (const rule of FORBIDDEN_COMMAND_PATTERNS) {
    if (rule.pattern.test(commandText)) {
      return {
        allowed: false,
        reason: rule.reason,
        response: selectOption(options, false),
      };
    }
  }

  // 3. Enforce execution mode rules.
  if (policy.mode === "read-only") {
    if (kind && READ_ONLY_SAFE_KINDS.has(kind)) {
      return {
        allowed: true,
        reason: `read_only_allowed_kind:${kind}`,
        response: selectOption(options, true),
      };
    }
    if (kind && MUTATING_KINDS.has(kind)) {
      return {
        allowed: false,
        reason: `read_only_rejected_kind:${kind}`,
        response: selectOption(options, false),
      };
    }
    if (
      descriptor.length > 0 &&
      READ_ONLY_TOOL_NAME_ALLOW.test(descriptor) &&
      !MUTATING_TOOL_NAME_DENY.test(descriptor)
    ) {
      return {
        allowed: true,
        reason: "read_only_allowed_descriptor",
        response: selectOption(options, true),
      };
    }
    return {
      allowed: false,
      reason: "read_only_default_deny",
      response: selectOption(options, false),
    };
  }

  // workspace-write mode: allow scoped reads/writes/edits/tests inside workspace.
  return {
    allowed: true,
    reason: `workspace_write_allowed:${kind ?? "other"}`,
    response: selectOption(options, true),
  };
}

export function selectDefaultAcpMode(
  modes: acp.SessionModeState,
  executionMode: ExecutionMode,
): string | null {
  const candidates = modes.availableModes ?? [];
  if (candidates.length === 0) return null;

  const isUnsafe = (mode: acp.SessionMode) => {
    const text = `${mode.id} ${mode.name}`.toLowerCase();
    return (
      text.includes("bypass") ||
      text.includes("danger") ||
      text.includes("yolo") ||
      text.includes("full-access")
    );
  };

  if (executionMode === "read-only") {
    const readOnlyPatterns = [
      /\bplan\b/i,
      /read[-_ ]?only/i,
      /\bask\b/i,
      /\barchitect\b/i,
    ];
    for (const pattern of readOnlyPatterns) {
      const match = candidates.find(
        (m) => !isUnsafe(m) && pattern.test(`${m.id} ${m.name}`),
      );
      if (match) return match.id;
    }
    return null;
  }

  const writePatterns = [
    /accept[-_ ]?edits?/i,
    /workspace[-_ ]?write/i,
    /\bedit\b/i,
    /\bcode\b/i,
    /\bdefault\b/i,
  ];
  for (const pattern of writePatterns) {
    const match = candidates.find(
      (m) => !isUnsafe(m) && pattern.test(`${m.id} ${m.name}`),
    );
    if (match) return match.id;
  }
  return null;
}

export function mapInitializeCapabilities(
  init: acp.InitializeResponse,
): AcpCapabilities {
  const caps = init.agentCapabilities;
  const promptCaps: Record<string, boolean> | undefined = caps?.promptCapabilities
    ? Object.fromEntries(
        Object.entries(caps.promptCapabilities).filter(
          (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
        ),
      )
    : undefined;
  const mcpCaps: Record<string, boolean> | undefined = caps?.mcpCapabilities
    ? Object.fromEntries(
        Object.entries(caps.mcpCapabilities).filter(
          (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
        ),
      )
    : undefined;

  return {
    protocolVersion: init.protocolVersion ?? null,
    loadSession: Boolean(caps?.loadSession),
    resumeSession: Boolean(caps?.sessionCapabilities?.resume),
    forkSession: Boolean(
      (caps?.sessionCapabilities as Record<string, unknown> | undefined)?.["fork"],
    ),
    promptCapabilities: promptCaps,
    mcpCapabilities: mcpCaps,
    raw: caps ? (caps as unknown as Record<string, unknown>) : undefined,
  };
}

function createChildAcpStream(child: ChildProcess): acp.Stream {
  if (!child.stdin || !child.stdout) {
    throw new Error("ACP child process must be spawned with piped stdin/stdout");
  }
  child.stdin.on("error", () => {
    // Prevent unhandled EPIPE on abrupt child exit
  });
  child.stdout.on("error", () => {
    // Prevent unhandled stream errors on abrupt child exit
  });
  const output = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
  const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  return acp.ndJsonStream(output, input);
}

export async function probeAcpAgent(
  options: AcpProbeOptions,
): Promise<AcpProbeOutcome> {
  const timeoutMs = options.timeoutMs ?? 12_000;
  let stderr = "";
  let child: ChildProcess | null = null;
  let connection: acp.ClientConnection | null = null;

  try {
    child = spawnProcess(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });

    const stream = createChildAcpStream(child);
    const clientApp = acp.client({ name: "zimo-host-probe" });
    connection = clientApp.connect(stream);

    const initResponse = await Promise.race([
      connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {
          fs: {
            readTextFile: true,
            writeTextFile: false,
          },
        },
        clientInfo: {
          name: "zimo-host",
          version: "0.1.0",
        },
      }),
      new Promise<never>((_, reject) => {
        setTimeout(() => {
          reject(new Error(`ACP initialize timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
      new Promise<never>((_, reject) => {
        child?.once("exit", (code, signal) => {
          reject(
            new Error(
              `ACP process exited during initialize (code=${String(code)}, signal=${String(signal)})`,
            ),
          );
        });
        child?.once("error", (err) => reject(err));
      }),
    ]);

    return {
      ok: true,
      protocolVersion: initResponse.protocolVersion ?? null,
      agentName: initResponse.agentInfo?.name ?? null,
      agentVersion: initResponse.agentInfo?.version ?? null,
      capabilities: mapInitializeCapabilities(initResponse),
      authMethods: initResponse.authMethods?.map((m) => ({
        id: m.id,
        name: m.name,
      })),
      stderr,
    };
  } catch (err) {
    return {
      ok: false,
      protocolVersion: null,
      agentName: null,
      agentVersion: null,
      stderr,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      connection?.close();
    } catch {
      // Ignore close errors
    }
    try {
      child?.stdin?.end();
    } catch {
      // Ignore
    }
    await terminateProcessTree(child?.pid, child, 1_000);
  }
}

export interface ActiveAcpRunController {
  cancel(gracePeriodMs?: number): Promise<void>;
}

export class AcpRunner {
  private readonly activeControllers = new Map<string, ActiveAcpRunController>();

  async dispatch(
    config: AcpRunConfig,
    req: WorkerDispatchRequest,
    hooks: WorkerHooks,
  ): Promise<WorkerRunHandle> {
    const startedAt = Date.now();
    const realWorkspace = fs.realpathSync(path.resolve(req.workspace));

    const child = spawnProcess(config.command, config.args, {
      cwd: realWorkspace,
      env: config.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const pid = child.pid ?? null;
    hooks.onStarted(pid);

    let stderr = "";
    const transcriptLines: string[] = [];
    let outputText = "";
    let observedUsage: Usage | null = null;
    let sessionId: string | null = req.nativeSessionId ?? null;
    let agentVersion: string | null = null;
    let model: string | null = null;
    let timedOut = false;
    let cancelled = false;
    let cancelRequested = false;
    let connection: acp.ClientConnection | null = null;

    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });

    const recordTranscript = (event: Record<string, unknown>) => {
      try {
        transcriptLines.push(JSON.stringify(event));
      } catch {
        // Best-effort diagnostics only
      }
    };

    const performCancel = async (gracePeriodMs: number, isTimeout: boolean) => {
      if (cancelRequested) return;
      cancelRequested = true;
      if (isTimeout) {
        timedOut = true;
      } else {
        cancelled = true;
      }

      if (connection && sessionId) {
        try {
          await connection.agent.notify(acp.methods.agent.session.cancel, {
            sessionId,
          });
        } catch {
          // Best-effort cancellation notification
        }
      }

      try {
        connection?.close();
      } catch {
        // Ignore
      }
      await terminateProcessTree(pid, child, gracePeriodMs);
    };

    this.activeControllers.set(req.dispatchId, {
      cancel: async (gracePeriodMs = DEFAULT_CANCEL_GRACE_PERIOD_MS) => {
        await performCancel(gracePeriodMs, false);
      },
    });

    const timeoutTimer = setTimeout(() => {
      void performCancel(DEFAULT_CANCEL_GRACE_PERIOD_MS, true);
    }, req.timeoutMs);

    const done: Promise<WorkerExecutionResult> = (async () => {
      try {
        const stream = createChildAcpStream(child);
        const clientApp = acp
          .client({ name: "zimo-host" })
          .onRequest(
            acp.methods.client.session.requestPermission,
            async ({ params }) => {
              const decision = evaluateAcpPermission(params, {
                mode: req.mode,
                workspace: realWorkspace,
              });
              recordTranscript({
                type: "permission_decision",
                toolCallId: params.toolCall.toolCallId,
                kind: params.toolCall.kind ?? null,
                title: params.toolCall.title ?? null,
                allowed: decision.allowed,
                reason: decision.reason,
              });
              return decision.response;
            },
          )
          .onRequest(
            acp.methods.client.fs.readTextFile,
            async ({ params }) => {
              let safePath: string;
              try {
                safePath = assertPathInsideWorkspace(
                  params.path,
                  realWorkspace,
                );
              } catch (err) {
                throw acp.RequestError.invalidParams(
                  undefined,
                  err instanceof Error ? err.message : String(err),
                );
              }
              const rawContent = await fs.promises.readFile(safePath, "utf8");
              if (params.line != null || params.limit != null) {
                const lines = rawContent.split(/\r?\n/);
                const startIndex = Math.max(0, (params.line ?? 1) - 1);
                const sliced =
                  params.limit != null
                    ? lines.slice(startIndex, startIndex + params.limit)
                    : lines.slice(startIndex);
                return { content: sliced.join("\n") };
              }
              return { content: rawContent };
            },
          )
          .onRequest(
            acp.methods.client.fs.writeTextFile,
            async ({ params }) => {
              if (req.mode !== "workspace-write") {
                throw acp.RequestError.invalidRequest(
                  undefined,
                  "fs/write_text_file is forbidden in read-only mode",
                );
              }
              let safePath: string;
              try {
                safePath = assertPathInsideWorkspace(
                  params.path,
                  realWorkspace,
                );
              } catch (err) {
                throw acp.RequestError.invalidParams(
                  undefined,
                  err instanceof Error ? err.message : String(err),
                );
              }
              await fs.promises.mkdir(path.dirname(safePath), {
                recursive: true,
              });
              await fs.promises.writeFile(safePath, params.content, "utf8");
              return {};
            },
          )
          .onNotification(
            acp.methods.client.session.update,
            async ({ params }) => {
              const update = params.update;
              recordTranscript({
                type: "session_update",
                sessionId: params.sessionId,
                sessionUpdate: update.sessionUpdate,
              });

              if (
                update.sessionUpdate === "agent_message_chunk" &&
                update.content.type === "text"
              ) {
                const chunkText = update.content.text;
                outputText += chunkText;
                hooks.onProgress(chunkText);
              } else if (update.sessionUpdate === "usage_update") {
                const fromMeta = extractUsageFromObject(
                  update._meta,
                  "worker_cli",
                );
                observedUsage = mergeUsage(observedUsage, fromMeta);
                if (
                  update.cost &&
                  typeof update.cost.amount === "number" &&
                  Number.isFinite(update.cost.amount) &&
                  update.cost.amount >= 0 &&
                  update.cost.currency.toUpperCase() === "USD"
                ) {
                  observedUsage = mergeUsage(observedUsage, {
                    inputTokens: null,
                    outputTokens: null,
                    cacheTokens: null,
                    costUsd: update.cost.amount,
                    source: "worker_cli",
                    reason: null,
                  });
                }
              } else if ("_meta" in update && update._meta) {
                const metaUsage = extractUsageFromObject(
                  update._meta,
                  "worker_cli",
                );
                observedUsage = mergeUsage(observedUsage, metaUsage);
                const metaModel = update._meta["model"];
                if (typeof metaModel === "string" && metaModel.length > 0) {
                  model = metaModel;
                }
              }
            },
          );

        connection = clientApp.connect(stream);

        const initResp = await connection.agent.request(
          acp.methods.agent.initialize,
          {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {
              fs: {
                readTextFile: true,
                writeTextFile: req.mode === "workspace-write",
              },
            },
            clientInfo: {
              name: "zimo-host",
              version: "0.1.0",
            },
          },
        );

        agentVersion = initResp.agentInfo?.version ?? null;
        recordTranscript({
          type: "initialize",
          protocolVersion: initResp.protocolVersion,
          agentInfo: initResp.agentInfo ?? null,
        });

        let sessionModes: acp.SessionModeState | null | undefined;
        let sessionConfigOptions:
          | acp.SessionConfigOption[]
          | null
          | undefined;

        if (req.nativeSessionId) {
          if (initResp.agentCapabilities?.sessionCapabilities?.resume) {
            const resumed = await connection.agent.request(
              acp.methods.agent.session.resume,
              {
                sessionId: req.nativeSessionId,
                cwd: realWorkspace,
                mcpServers: [],
              },
            );
            sessionId = req.nativeSessionId;
            sessionModes = resumed.modes;
            sessionConfigOptions = resumed.configOptions;
          } else if (initResp.agentCapabilities?.loadSession) {
            const loaded = await connection.agent.request(
              acp.methods.agent.session.load,
              {
                sessionId: req.nativeSessionId,
                cwd: realWorkspace,
                mcpServers: [],
              },
            );
            sessionId = req.nativeSessionId;
            if (loaded) {
              sessionModes = loaded.modes;
              sessionConfigOptions = loaded.configOptions;
            }
          } else {
            throw new Error(
              `ACP agent "${config.worker}" does not advertise session/resume or session/load`,
            );
          }
        } else {
          const created = await connection.agent.request(
            acp.methods.agent.session.new,
            {
              cwd: realWorkspace,
              mcpServers: [],
            },
          );
          sessionId = created.sessionId;
          sessionModes = created.modes;
          sessionConfigOptions = created.configOptions;
        }

        if (sessionConfigOptions) {
          const modelOpt = sessionConfigOptions.find(
            (opt) =>
              opt.category === "model" ||
              opt.id.toLowerCase().includes("model"),
          );
          if (
            modelOpt &&
            "currentValue" in modelOpt &&
            typeof modelOpt.currentValue === "string"
          ) {
            model = modelOpt.currentValue;
          }
        }

        if (sessionModes) {
          recordTranscript({
            type: "session_modes",
            currentModeId: sessionModes.currentModeId,
            availableModes: sessionModes.availableModes.map((m) => m.id),
          });
          const selector = config.selectSessionMode ?? selectDefaultAcpMode;
          const desiredMode = selector(sessionModes, req.mode);
          if (desiredMode && desiredMode !== sessionModes.currentModeId) {
            try {
              await connection.agent.request(
                acp.methods.agent.session.setMode,
                {
                  sessionId,
                  modeId: desiredMode,
                },
              );
              recordTranscript({
                type: "session_set_mode",
                modeId: desiredMode,
              });
            } catch (modeErr) {
              recordTranscript({
                type: "session_set_mode_ignored",
                modeId: desiredMode,
                error:
                  modeErr instanceof Error ? modeErr.message : String(modeErr),
              });
            }
          }
        }

        const promptResp = await connection.agent.request(
          acp.methods.agent.session.prompt,
          {
            sessionId,
            prompt: [{ type: "text", text: req.prompt }],
          },
        );

        recordTranscript({
          type: "prompt_response",
          stopReason: promptResp.stopReason,
        });

        const respUsage = mergeUsage(
          extractUsageFromObject(promptResp, "worker_cli"),
          extractUsageFromObject(promptResp._meta, "worker_cli"),
        );
        observedUsage = mergeUsage(observedUsage, respUsage);

        const isCancelledStop = promptResp.stopReason === "cancelled";
        const isSuccessStop =
          promptResp.stopReason === "end_turn" ||
          promptResp.stopReason === "max_tokens" ||
          promptResp.stopReason === "max_turn_requests";

        return {
          dispatchId: req.dispatchId,
          worker: config.worker,
          transport: "acp",
          status: cancelled || isCancelledStop
            ? "CANCELLED"
            : timedOut
              ? "FAILED"
              : isSuccessStop
                ? "SUCCEEDED"
                : "FAILED",
          nativeSessionId: sessionId,
          stdout: transcriptLines.join("\n"),
          stderr,
          outputText: outputText.trim(),
          outcome: promptResp.stopReason,
          usage: finalizeUsage(observedUsage, "acp_usage_not_exposed"),
          exitCode: child.exitCode ?? 0,
          timedOut,
          cancelled: cancelled || isCancelledStop,
          durationMs: Date.now() - startedAt,
          agentVersion,
          model,
          errorMessage:
            promptResp.stopReason === "refusal"
              ? "Agent refused the prompt"
              : null,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          dispatchId: req.dispatchId,
          worker: config.worker,
          transport: "acp",
          status: cancelled ? "CANCELLED" : "FAILED",
          nativeSessionId: sessionId,
          stdout: transcriptLines.join("\n"),
          stderr,
          outputText: outputText.trim(),
          outcome: timedOut ? "timeout" : cancelled ? "cancelled" : "error",
          usage: finalizeUsage(observedUsage, "acp_usage_not_exposed"),
          exitCode: child.exitCode,
          timedOut,
          cancelled,
          durationMs: Date.now() - startedAt,
          agentVersion,
          model,
          errorMessage: timedOut
            ? `ACP execution timed out after ${req.timeoutMs}ms`
            : message,
        };
      } finally {
        clearTimeout(timeoutTimer);
        this.activeControllers.delete(req.dispatchId);
        try {
          connection?.close();
        } catch {
          // Ignore
        }
        try {
          child.stdin?.end();
        } catch {
          // Ignore
        }
        await terminateProcessTree(pid, child, 1_500);
      }
    })();

    return {
      dispatchId: req.dispatchId,
      pid,
      done,
    };
  }

  async cancel(handle: WorkerRunHandle, gracePeriodMs?: number): Promise<void> {
    const controller = this.activeControllers.get(handle.dispatchId);
    if (controller) {
      await controller.cancel(gracePeriodMs ?? DEFAULT_CANCEL_GRACE_PERIOD_MS);
    } else if (handle.pid) {
      await terminateProcessTree(
        handle.pid,
        null,
        gracePeriodMs ?? DEFAULT_CANCEL_GRACE_PERIOD_MS,
      );
    }
  }
}
