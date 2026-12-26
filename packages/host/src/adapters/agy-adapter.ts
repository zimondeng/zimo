import { WorkerTransportAdapter } from "./worker-transport.js";
import fs from "node:fs";
import path from "node:path";
import type {
  AcpCapabilities,
  AuthStatus,
  WorkerAdapter,
  WorkerDispatchRequest,
  WorkerHooks,
  WorkerProbeResult,
  WorkerRole,
  WorkerRunHandle,
  WorkerTransport,
} from "@zimo/protocol";
import { probeAcpAgent } from "./acp-client.js";
import {
  extractUsageFromObject,
  resolveExecutable,
  runCommandCapture,
} from "./process-utils.js";

export interface AgyAdapterOptions {
  preferAcp?: boolean;
  binaryPath?: string;
  defaultModel?: string;
  env?: NodeJS.ProcessEnv;
}

export function buildAgyAcpArgs(workspace: string): string[] {
  return ["acp", "--stdio", "--add-dir", workspace];
}

export function buildAgyNativeArgs(
  req: WorkerDispatchRequest,
  defaultModel?: string,
): string[] {
  const args: string[] = [
    "--print",
    "--output-format",
    "stream-json",
    "--no-server",
    "--mode",
    req.mode === "workspace-write" ? "accept-edits" : "plan",
    "--add-dir",
    req.workspace,
  ];
  if (defaultModel) {
    args.push("--model", defaultModel);
  }
  if (req.nativeSessionId) {
    args.push("--resume", req.nativeSessionId);
  }
  args.push(req.prompt);
  return args;
}

function extractAgyStreamText(obj: Record<string, unknown>): string | null {
  const type = typeof obj["type"] === "string" ? obj["type"] : "";
  if (type === "assistant" || type === "message" || type === "content_block_delta") {
    const delta = obj["delta"];
    if (delta && typeof delta === "object") {
      const text = (delta as Record<string, unknown>)["text"];
      if (typeof text === "string") return text;
    }
    const content = obj["content"];
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      const parts = content
        .filter(
          (b): b is { type?: string; text?: string } =>
            Boolean(b && typeof b === "object"),
        )
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text ?? "");
      if (parts.length > 0) return parts.join("");
    }
    const message = obj["message"];
    if (message && typeof message === "object") {
      const msgContent = (message as Record<string, unknown>)["content"];
      if (typeof msgContent === "string") return msgContent;
      if (Array.isArray(msgContent)) {
        const parts = msgContent
          .filter(
            (b): b is { type?: string; text?: string } =>
              Boolean(b && typeof b === "object"),
          )
          .filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text ?? "");
        if (parts.length > 0) return parts.join("");
      }
    }
  }
  if (type === "result" && typeof obj["result"] === "string") {
    return obj["result"];
  }
  return null;
}

export class AgyWorkerAdapter extends WorkerTransportAdapter implements WorkerAdapter {
  readonly name = "agy" as const;
  readonly defaultRoles: WorkerRole[] = ["planner", "reviewer", "researcher"];

  constructor(options: AgyAdapterOptions = {}) {
    super(options);
  }

  private resolveBinary(): string | null {
    const candidates = this.binaryOverride
      ? [this.binaryOverride]
      : process.platform === "win32"
        ? ["agy.exe", "agy"]
        : ["agy"];
    return resolveExecutable(candidates);
  }

  async probe(): Promise<WorkerProbeResult> {
    const binaryPath = this.resolveBinary();
    if (!binaryPath) {
      this.activeTransport = "native-cli";
      return {
        name: this.name,
        available: false,
        version: null,
        authStatus: "unknown",
        roles: [...this.defaultRoles],
        supportsResume: false,
        binaryPath: null,
        transport: "native-cli",
        reason: "agy binary not found on PATH",
      };
    }

    const versionRes = await runCommandCapture(binaryPath, ["--version"], {
      env: this.env,
      timeoutMs: 8_000,
    });
    const versionText = (versionRes.stdout || versionRes.stderr).trim();
    const version =
      versionRes.exitCode === 0 && versionText.length > 0
        ? versionText.split(/\r?\n/)[0]?.trim() ?? null
        : null;
    this.cachedVersion = version;

    const modelsRes = await runCommandCapture(binaryPath, ["models"], {
      env: this.env,
      timeoutMs: 12_000,
    });
    const modelsOut = `${modelsRes.stdout}\n${modelsRes.stderr}`.trim();
    let authStatus: AuthStatus = "unknown";
    if (modelsRes.exitCode === 0 && modelsOut.length > 0) {
      authStatus = "authenticated";
    } else if (/login|unauth|not authenticated|sign in/i.test(modelsOut)) {
      authStatus = "unauthenticated";
    }

    let acpCapabilities: AcpCapabilities | undefined;
    let transport: WorkerTransport = "native-cli";
    let supportsResume = true;
    let reason: string | undefined;

    if (this.preferAcp) {
      const acpProbe = await probeAcpAgent({
        command: binaryPath,
        args: ["acp", "--stdio"],
        env: this.env,
        timeoutMs: 12_000,
      });
      if (acpProbe.ok) {
        this.cachedAcpVerified = true;
        transport = "acp";
        acpCapabilities = acpProbe.capabilities;
        supportsResume = Boolean(
          acpProbe.capabilities?.resumeSession ||
            acpProbe.capabilities?.loadSession,
        );
      } else {
        this.cachedAcpVerified = false;
        transport = "native-cli";
        reason = `acp_unavailable_fallback_native_cli: ${acpProbe.error ?? "handshake failed"}`;
      }
    } else {
      this.cachedAcpVerified = false;
      transport = "native-cli";
    }

    this.activeTransport = transport;

    return {
      name: this.name,
      available: version !== null && authStatus !== "unauthenticated",
      version,
      authStatus,
      roles: [...this.defaultRoles],
      supportsResume,
      binaryPath,
      transport,
      acpCapabilities,
      reason:
        authStatus === "unauthenticated"
          ? "agy is not authenticated"
          : reason,
    };
  }

  async dispatch(
    req: WorkerDispatchRequest,
    hooks: WorkerHooks,
  ): Promise<WorkerRunHandle> {
    const binaryPath = this.resolveBinary();
    if (!binaryPath) {
      throw new Error("agy binary not found on PATH");
    }

    const realWorkspace = fs.realpathSync(path.resolve(req.workspace));
    const useAcp = this.preferAcp && this.cachedAcpVerified !== false;

    if (useAcp) {
      this.activeTransport = "acp";
      const handle = await this.acpRunner.dispatch(
        {
          worker: this.name,
          command: binaryPath,
          args: buildAgyAcpArgs(realWorkspace),
          env: this.env,
        },
        { ...req, workspace: realWorkspace },
        hooks,
      );
      return this.track(handle, this.acpRunner);
    }

    this.activeTransport = "native-cli";
    const nativeArgs = buildAgyNativeArgs(
      { ...req, workspace: realWorkspace },
      this.defaultModel,
    );
    const handle = await this.nativeRunner.dispatch(
      {
        dispatchId: req.dispatchId,
        worker: this.name,
        command: binaryPath,
        args: nativeArgs,
        cwd: realWorkspace,
        env: this.env,
        timeoutMs: req.timeoutMs,
        agentVersion: this.cachedVersion,
        unavailableUsageReason: "agy_cli_usage_not_exposed",
        onJsonEvent: (obj, _raw, ctx) => {
          const text = extractAgyStreamText(obj);
          if (text) {
            if (obj["type"] === "result") {
              ctx.setFinalOutput(text);
            } else {
              ctx.appendOutput(text);
            }
          }
          const usage = extractUsageFromObject(obj, "worker_cli");
          if (usage) ctx.recordUsage(usage);
          if (typeof obj["model"] === "string") ctx.setModel(obj["model"]);
          if (obj["is_error"] === true && typeof obj["result"] === "string") {
            ctx.setErrorMessage(obj["result"]);
          }
        },
      },
      hooks,
    );

    return this.track(handle, this.nativeRunner);
  }
}
