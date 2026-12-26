import { BuiltinAcpAdapter } from "./worker-transport.js";
import fs from "node:fs";
import path from "node:path";
import type {
  WorkerAdapter,
  WorkerDispatchRequest,
  WorkerHooks,
  WorkerRole,
  WorkerRunHandle,
} from "@zimo/protocol";
import {
  extractUsageFromObject,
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
  const model = req.target?.model ?? defaultModel;
  const effort = req.target?.effort;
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
  if (model) {
    args.push("--model", model);
  }
  if (effort) args.push("--effort", effort);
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

export class AgyWorkerAdapter extends BuiltinAcpAdapter implements WorkerAdapter {
  readonly name = "agy" as const;
  readonly defaultRoles: WorkerRole[] = ["planner", "reviewer", "researcher"];

  constructor(options: AgyAdapterOptions = {}) {
    super(options);
  }

  probe() {
    return this.probeModels(["acp", "--stdio"], /login|unauth|not authenticated|sign in/i);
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
    const useAcp = !req.target && this.preferAcp && this.cachedAcpVerified !== false;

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
