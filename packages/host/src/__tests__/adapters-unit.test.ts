import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import type { WorkerDispatchRequest } from "@zimo/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as client from "../adapters/acp-client.js";
import * as processUtils from "../adapters/process-utils.js";
import {
  AcpRunner,
  evaluateAcpPermission,
  evaluateReadOnlyExecute,
  selectDefaultAcpMode,
} from "../adapters/acp-client.js";
import { AgyWorkerAdapter, buildAgyAcpArgs, buildAgyNativeArgs } from "../adapters/agy-adapter.js";
import {
  buildClaudeNativeArgs,
  ClaudeWorkerAdapter,
  parseClaudeStreamEvent,
  selectClaudeAcpMode,
} from "../adapters/claude-adapter.js";
import {
  buildCodexAcpArgs,
  buildCodexAcpEnv,
  buildCodexNativeExecArgs,
  parseCodexJsonEvent,
} from "../adapters/codex-adapter.js";
import {
  buildGrokAcpArgs,
  GrokWorkerAdapter,
  buildGrokNativeArgs,
  parseGrokStreamEvent,
} from "../adapters/grok-adapter.js";
import {
  assertPathInsideWorkspace,
  buildWindowsTaskkillArgs,
  createNdjsonLineParser,
  extractSessionIdFromObject,
  extractUsageFromObject,
  finalizeUsage,
  isPathInsideWorkspace,
  resolveClaudeCodeAcpBinary,
  resolveCodexAcpBinary,
  spawnProcess,
  terminateProcessTree,
} from "../adapters/process-utils.js";
import {
  createDefaultWorkerAdapterList,
  createDefaultWorkerAdapters,
} from "../adapters/registry.js";

const SAMPLE_OPTIONS: acp.PermissionOption[] = [
  { optionId: "allow_1", name: "Allow once", kind: "allow_once" },
  { optionId: "allow_all", name: "Allow always", kind: "allow_always" },
  { optionId: "reject_1", name: "Reject once", kind: "reject_once" },
];

function makePermReq(
  toolCall: Partial<acp.ToolCallUpdate>,
  options: acp.PermissionOption[] = SAMPLE_OPTIONS,
): acp.RequestPermissionRequest {
  return {
    sessionId: "sess_test",
    toolCall: {
      toolCallId: "tc_1",
      ...toolCall,
    },
    options,
  };
}

function makeDispatchReq(
  workspace: string,
  overrides: Partial<WorkerDispatchRequest> = {},
): WorkerDispatchRequest {
  return {
    dispatchId: "disp_unit_1",
    taskId: "task_unit_1",
    role: "developer",
    mode: "read-only",
    workspace,
    prompt: "Check repo",
    timeoutMs: 30_000,
    artifactDir: workspace,
    ...overrides,
  };
}

describe("ACP permission guard & mode selection", () => {
  let workspace: string;
  let outsideDir: string;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-ws-"));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-outside-"));
    fs.writeFileSync(path.join(workspace, "index.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "secret\n");
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it("allows read/search/think/fetch inside workspace in read-only mode", () => {
    for (const kind of ["read", "search", "think", "fetch"] as const) {
      const decision = evaluateAcpPermission(
        makePermReq({
          kind,
          title: `Tool ${kind}`,
          locations: [{ path: path.join(workspace, "index.ts") }],
        }),
        { mode: "read-only", workspace },
      );
      expect(decision.allowed).toBe(true);
      expect(decision.response.outcome).toEqual({
        outcome: "selected",
        optionId: "allow_1",
      });
    }
  });

  it("rejects edit, delete, move, execute, switch_mode in read-only mode", () => {
    for (const kind of [
      "edit",
      "delete",
      "move",
      "execute",
      "switch_mode",
    ] as const) {
      const decision = evaluateAcpPermission(
        makePermReq({
          kind,
          title: `Tool ${kind}`,
          locations: [{ path: path.join(workspace, "index.ts") }],
        }),
        { mode: "read-only", workspace },
      );
      expect(decision.allowed).toBe(false);
      expect(decision.response.outcome).toEqual({
        outcome: "selected",
        optionId: "reject_1",
      });
    }
  });

  it("rejects paths outside workspace even in read-only or workspace-write mode", () => {
    const outsideFile = path.join(outsideDir, "secret.txt");
    const readDecision = evaluateAcpPermission(
      makePermReq({
        kind: "read",
        locations: [{ path: outsideFile }],
      }),
      { mode: "read-only", workspace },
    );
    expect(readDecision.allowed).toBe(false);
    expect(readDecision.reason).toContain("path_outside_workspace");

    const writeDecision = evaluateAcpPermission(
      makePermReq({
        kind: "edit",
        rawInput: { file_path: path.join(workspace, "..", path.basename(outsideDir), "secret.txt") },
      }),
      { mode: "workspace-write", workspace },
    );
    expect(writeDecision.allowed).toBe(false);
    expect(writeDecision.reason).toContain("path_outside_workspace");
  });

  it("allows scoped edits and tests inside workspace in workspace-write mode", () => {
    const editDecision = evaluateAcpPermission(
      makePermReq({
        kind: "edit",
        locations: [{ path: path.join(workspace, "index.ts") }],
      }),
      { mode: "workspace-write", workspace },
    );
    expect(editDecision.allowed).toBe(true);

    const execDecision = evaluateAcpPermission(
      makePermReq({
        kind: "execute",
        title: "Run tests",
        rawInput: { command: "pnpm test", cwd: workspace },
      }),
      { mode: "workspace-write", workspace },
    );
    expect(execDecision.allowed).toBe(true);
  });

  it("rejects git push, destructive commands, and global config writes in workspace-write mode", () => {
    const forbiddenCommands = [
      "git push origin main",
      "git merge main",
      "git reset --hard HEAD~1",
      "rm -rf /tmp/foo",
      "Remove-Item -Recurse -Force C:\\temp",
      "echo x >> ~/.codex/config.toml",
    ];
    for (const command of forbiddenCommands) {
      const decision = evaluateAcpPermission(
        makePermReq({
          kind: "execute",
          rawInput: { command, cwd: workspace },
        }),
        { mode: "workspace-write", workspace },
      );
      expect(decision.allowed, `Expected "${command}" to be blocked`).toBe(false);
      expect(decision.response.outcome).toEqual({
        outcome: "selected",
        optionId: "reject_1",
      });
    }
  });

  it("returns cancelled outcome when no reject option exists", () => {
    const decision = evaluateAcpPermission(
      makePermReq(
        { kind: "edit" },
        [{ optionId: "only_allow", name: "Allow", kind: "allow_once" }],
      ),
      { mode: "read-only", workspace },
    );
    expect(decision.allowed).toBe(false);
    expect(decision.response.outcome).toEqual({ outcome: "cancelled" });
  });

  it("selects safe ACP session modes and avoids bypass/danger modes", () => {
    const modes: acp.SessionModeState = {
      currentModeId: "default",
      availableModes: [
        { id: "bypassPermissions", name: "Bypass Permissions" },
        { id: "plan", name: "Plan Mode" },
        { id: "acceptEdits", name: "Accept Edits" },
      ],
    };
    expect(selectDefaultAcpMode(modes, "read-only")).toBe("plan");
    expect(selectDefaultAcpMode(modes, "workspace-write")).toBe("acceptEdits");
  });

  it("allows strictly safe read-only execute commands and network access checks", () => {
    const allowedCalls: acp.ToolCallUpdate[] = [
      {
        toolCallId: "tc-ps-loop",
        kind: "execute",
        title:
          "foreach ($proxy in @('http://127.0.0.1:10808','http://127.0.0.1:7897','direct')) { $opts=if($proxy -eq 'direct'){@('--noproxy','*')}else{@('-x',$proxy)}; $proxy; curl.exe -q -sS -IL --max-time 10 @opts https://github.com/yetone/alma | Select-String '^HTTP'; if($LASTEXITCODE -eq 0){break} }",
        rawInput: {
          command:
            "foreach ($proxy in @('http://127.0.0.1:10808','http://127.0.0.1:7897','direct')) { $opts=if($proxy -eq 'direct'){@('--noproxy','*')}else{@('-x',$proxy)}; $proxy; curl.exe -q -sS -IL --max-time 10 @opts https://github.com/yetone/alma | Select-String '^HTTP'; if($LASTEXITCODE -eq 0){break} }",
        },
      },
      {
        toolCallId: "tc-ps-wrapped",
        kind: "execute",
        rawInput: {
          command:
            'powershell.exe -NoProfile -Command "curl.exe -sSL -x http://127.0.0.1:10808 https://raw.githubusercontent.com/yetone/alma/main/README.md"',
        },
      },
      {
        toolCallId: "tc-pwsh-quoted-path",
        kind: "execute",
        rawInput: {
          command:
            "\"C:\\\\Users\\\\Administrator\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe\" -Command 'curl.exe -sSL -x http://127.0.0.1:10808 https://raw.githubusercontent.com/yetone/alma/main/README.md | Select-Object -First 3'",
        },
      },
      {
        toolCallId: "tc-pwsh-quoted-spaces",
        kind: "execute",
        rawInput: {
          command:
            '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "git status"',
        },
      },
      {
        toolCallId: "tc-irm",
        kind: "execute",
        rawInput: {
          command: "Invoke-RestMethod -Uri https://api.github.com/repos/yetone/alma",
        },
      },
      {
        toolCallId: "tc-git-status",
        kind: "execute",
        rawInput: { command: "git status" },
      },
      {
        toolCallId: "tc-git-ls-remote",
        kind: "execute",
        rawInput: { command: "git ls-remote https://github.com/yetone/alma.git" },
      },
      {
        toolCallId: "tc-rg",
        kind: "execute",
        rawInput: { command: "rg evaluateAcpPermission packages/host/src" },
      },
      {
        toolCallId: "tc-curl-stderr",
        kind: "execute",
        rawInput: {
          command: "curl.exe -sSL https://github.com/yetone/alma 2>&1",
        },
      },
      {
        toolCallId: "tc-net",
        kind: "execute",
        title: "https network access to github.com",
        rawInput: { url: "https://github.com" },
      },
    ];

    for (const tc of allowedCalls) {
      const res = evaluateReadOnlyExecute(tc);
      expect(res.allowed, `Expected allowed for ${tc.toolCallId} (${res.reason})`).toBe(true);
      const decision = evaluateAcpPermission(makePermReq(tc), {
        mode: "read-only",
        workspace,
      });
      expect(decision.allowed).toBe(true);
    }
  });

  it("blocks unsafe execute commands and privilege escalations in read-only mode", () => {
    const blockedCalls: acp.ToolCallUpdate[] = [
      {
        toolCallId: "blk-curl-out",
        kind: "execute",
        rawInput: { command: "curl.exe -o out.txt https://example.com" },
      },
      {
        toolCallId: "blk-curl-post",
        kind: "execute",
        rawInput: { command: "curl.exe -X POST https://example.com" },
      },
      {
        toolCallId: "blk-curl-data",
        kind: "execute",
        rawInput: { command: "curl.exe -d 'a=1' https://example.com" },
      },
      {
        toolCallId: "blk-iwr-out",
        kind: "execute",
        rawInput: {
          command: "Invoke-WebRequest https://example.com -OutFile out.txt",
        },
      },
      {
        toolCallId: "blk-git-clone",
        kind: "execute",
        rawInput: { command: "git clone https://github.com/yetone/alma.git" },
      },
      {
        toolCallId: "blk-redirect",
        kind: "execute",
        rawInput: { command: "git status > out.txt" },
      },
      {
        toolCallId: "blk-pipe-outfile",
        kind: "execute",
        rawInput: { command: "rg foo | Out-File bar.txt" },
      },
      {
        toolCallId: "blk-node",
        kind: "execute",
        rawInput: { command: 'node -e "console.log(1)"' },
      },
      {
        toolCallId: "blk-if-evil",
        kind: "execute",
        rawInput: { command: "if (evil.exe) { curl.exe https://x.com }" },
      },
      {
        toolCallId: "blk-additional-perms",
        kind: "execute",
        title: "https network access to github.com",
        rawInput: {
          url: "https://github.com",
          additionalPermissions: { fileSystem: { write: [workspace] } },
        },
      },
      {
        toolCallId: "blk-git-c-alias",
        kind: "execute",
        rawInput: { command: "git -c alias.status='!echo pwn' status" },
      },
      {
        toolCallId: "blk-git-c-fsmonitor",
        kind: "execute",
        rawInput: { command: "git -c core.fsmonitor=evil status" },
      },
      {
        toolCallId: "blk-git-dir",
        kind: "execute",
        rawInput: { command: "git --git-dir=/tmp/evil status" },
      },
      {
        toolCallId: "blk-git-c-outside",
        kind: "execute",
        rawInput: { command: "git -C ../outside status" },
      },
      {
        toolCallId: "blk-git-grep-open",
        kind: "execute",
        rawInput: { command: "git grep -O cat foo" },
      },
      {
        toolCallId: "blk-curl-combined-short-out",
        kind: "execute",
        rawInput: { command: "curl.exe -sLo out.txt https://example.com" },
      },
      {
        toolCallId: "blk-curl-cookie-jar",
        kind: "execute",
        rawInput: { command: "curl.exe -sLc jar.txt https://example.com" },
      },
      {
        toolCallId: "blk-curl-request-eq-post",
        kind: "execute",
        rawInput: { command: "curl.exe --request=POST https://example.com" },
      },
    ];

    for (const tc of blockedCalls) {
      const res = evaluateReadOnlyExecute(tc, workspace);
      expect(res.allowed, `Expected blocked for ${tc.toolCallId}`).toBe(false);
    }
  });

  it("prefers non-cancelling decline option over cancel when rejecting permission", () => {
    const options: acp.PermissionOption[] = [
      { optionId: "allow_once", name: "Yes, proceed", kind: "allow_once" },
      { optionId: "cancel", name: "No, and tell Codex what to do differently", kind: "reject_once" },
      { optionId: "decline", name: "No, continue without running it", kind: "reject_once" },
    ];
    for (const first of options) {
      const rest = options.filter(option => option !== first);
      for (const order of [[first, ...rest], [first, ...rest.reverse()]]) {
        const decision = evaluateAcpPermission(
          makePermReq({ kind: "edit", locations: [{ path: path.join(workspace, "index.ts") }] }, order),
          { mode: "read-only", workspace },
        );
        expect(decision.allowed).toBe(false);
        expect(decision.response.outcome).toEqual({ outcome: "selected", optionId: "decline" });
      }
    }
  });

  it("configures codex-acp via INITIAL_AGENT_MODE/CODEX_CONFIG without legacy -c flags for Node binary", () => {
    const nodeEnv = buildCodexAcpEnv(
      "read-only",
      { EXISTING: "1", CODEX_CONFIG: '{"foo":"bar"}' },
      "gpt-5.4",
    );
    expect(nodeEnv["INITIAL_AGENT_MODE"]).toBe("read-only");
    expect(nodeEnv["EXISTING"]).toBe("1");
    expect(JSON.parse(nodeEnv["CODEX_CONFIG"]!)).toEqual({
      foo: "bar",
      model: "gpt-5.4",
    });

    const nodeArgs = buildCodexAcpArgs(
      {
        command: process.execPath,
        argsPrefix: ["/fake/codex-acp/dist/index.js"],
        resolvedPath: "/fake/codex-acp/dist/index.js",
      },
      "read-only",
      "gpt-5.4",
    );
    expect(nodeArgs).toEqual(["/fake/codex-acp/dist/index.js"]);

    const customArgs = buildCodexAcpArgs(
      {
        command: "/custom/codex-acp",
        argsPrefix: [],
        resolvedPath: "/custom/codex-acp",
      },
      "workspace-write",
      "gpt-5.4",
    );
    expect(customArgs).toEqual([
      "-c",
      'sandbox_mode="workspace-write"',
      "-c",
      'model="gpt-5.4"',
    ]);
  });
});

describe("Workspace path containment", () => {
  let root: string;
  let sibling: string;

  beforeEach(() => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-path-"));
    root = path.join(base, "repo");
    sibling = path.join(base, "repo-evil");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
  });

  it("allows existing and not-yet-created files inside workspace and blocks escapes", () => {
    expect(isPathInsideWorkspace(path.join(root, "src", "new.ts"), root)).toBe(true);
    expect(assertPathInsideWorkspace(path.join(root, "a.txt"), root)).toContain("a.txt");

    expect(isPathInsideWorkspace(path.join(sibling, "pwn.txt"), root)).toBe(false);
    expect(isPathInsideWorkspace(path.join(root, "..", "repo-evil", "pwn.txt"), root)).toBe(false);
    expect(() =>
      assertPathInsideWorkspace(path.join(sibling, "pwn.txt"), root),
    ).toThrow(/escapes allowed workspace/i);
  });
});

describe("NDJSON, usage, and event parsing", () => {
  it("parses chunked NDJSON safely without crashing on non-JSON lines", () => {
    const objects: Record<string, unknown>[] = [];
    const rawNonJson: string[] = [];
    const parser = createNdjsonLineParser(
      (obj) => objects.push(obj),
      (line) => rawNonJson.push(line),
    );

    parser.push('{"type":"init","session_id":"s1"}\r\nnot-json-warning\n{"type":"do');
    parser.push('ne","ok":true}\n');
    parser.flush();

    expect(objects).toHaveLength(2);
    expect(extractSessionIdFromObject(objects[0])).toBe("s1");
    expect(rawNonJson).toEqual(["not-json-warning"]);
  });

  it("extracts real usage without fabricating zero values when absent", () => {
    const codexUsage = extractUsageFromObject({
      type: "turn.completed",
      usage: {
        input_tokens: 17948,
        cached_input_tokens: 3840,
        cache_write_input_tokens: 0,
        output_tokens: 9,
      },
    });
    expect(codexUsage).toEqual({
      inputTokens: 17948,
      outputTokens: 9,
      cacheTokens: 3840,
      cacheReadTokens: 3840,
      cacheCreationTokens: 0,
      costUsd: null,
      source: "worker_cli",
      reason: null,
    });

    const claudeUsage = extractUsageFromObject({
      type: "result",
      total_cost_usd: 0.0125,
      usage: {
        input_tokens: 1200,
        output_tokens: 350,
        cache_read_input_tokens: 800,
        cache_creation_input_tokens: 200,
      },
    });
    expect(claudeUsage).toEqual({
      inputTokens: 1200,
      outputTokens: 350,
      cacheTokens: 1000,
      cacheReadTokens: 800,
      cacheCreationTokens: 200,
      costUsd: 0.0125,
      source: "worker_cli",
      reason: null,
    });

    expect(extractUsageFromObject({ type: "ping" })).toBeNull();
    expect(finalizeUsage(null, "acp_usage_not_exposed")).toEqual({
      inputTokens: null,
      outputTokens: null,
      cacheTokens: null,
      costUsd: null,
      source: "unavailable",
      reason: "acp_usage_not_exposed",
    });
  });

  it("parses Codex, Claude, and Grok native CLI events accurately", () => {
    expect(
      parseCodexJsonEvent({ type: "thread.started", thread_id: "thr_123" }),
    ).toEqual({ sessionId: "thr_123" });
    expect(
      parseCodexJsonEvent({
        type: "item.completed",
        item: { type: "agent_message", text: "ZIMO_SMOKE_OK", phase: "final_answer" },
      }),
    ).toEqual({ outputText: "ZIMO_SMOKE_OK", isFinal: true });

    expect(
      parseClaudeStreamEvent({
        type: "assistant",
        session_id: "cl_1",
        message: {
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "ZIMO_SMOKE_OK" }],
        },
      }),
    ).toMatchObject({
      sessionId: "cl_1",
      model: "claude-sonnet-4-6",
      chunkText: "ZIMO_SMOKE_OK",
    });

    // Grok thinking deltas must NOT leak into outputText
    expect(
      parseGrokStreamEvent({
        type: "thinking",
        subtype: "delta",
        text: "internal chain of thought",
        session_id: "gk_1",
      }),
    ).toEqual({ sessionId: "gk_1" });
    expect(
      parseGrokStreamEvent({
        type: "result",
        session_id: "gk_1",
        result: "ZIMO_SMOKE_OK",
      }),
    ).toMatchObject({
      sessionId: "gk_1",
      finalOutput: "ZIMO_SMOKE_OK",
    });
  });
});

describe("Command builders & registry", () => {
  it("recomputes transport and resume support on every probe", async () => {
    const capture = vi.spyOn(processUtils, "runCommandCapture").mockResolvedValue({
      exitCode: 0, stdout: "v1", stderr: "", timedOut: false, error: null,
    });
    const handshake = vi.spyOn(client, "probeAcpAgent");
    try {
      for (const Adapter of [AgyWorkerAdapter, GrokWorkerAdapter, ClaudeWorkerAdapter]) {
        for (const preferAcp of [true, false]) {
          const adapter = new Adapter({ binaryPath: process.execPath, acpBinaryPath: process.execPath, preferAcp });
          for (let bits = 0; bits < 8; bits++) {
            const ok = Boolean(bits & 1);
            const capabilities = { loadSession: Boolean(bits & 2), resumeSession: Boolean(bits & 4) };
            handshake.mockClear().mockResolvedValue({
              ok, capabilities, protocolVersion: 1, agentName: null, agentVersion: null, stderr: "",
            });
            const result = await adapter.probe();
            expect(handshake).toHaveBeenCalledTimes(preferAcp ? 1 : 0);
            expect(result.transport).toBe(preferAcp && ok ? "acp" : "native-cli");
            expect(adapter.transport).toBe(result.transport);
            expect(result.supportsResume).toBe(!preferAcp || !ok || Boolean(bits & 6));
            expect(result.acpCapabilities).toEqual(preferAcp && ok ? capabilities : undefined);
          }
        }
      }
    } finally {
      handshake.mockRestore();
      capture.mockRestore();
    }
  });

  it("applies per-dispatch model and effort ahead of worker defaults", () => {
    const req = makeDispatchReq("/repo", { target: { model: "custom", effort: "high" } });
    for (const build of [buildAgyNativeArgs, buildClaudeNativeArgs, buildGrokNativeArgs]) {
      const args = build(req, "old");
      expect(args).toContain("custom");
      expect(args).not.toContain("old");
      expect(args[args.indexOf(build === buildGrokNativeArgs ? "--reasoning-effort" : "--effort") + 1]).toBe("high");
    }
    for (const nativeSessionId of [undefined, "sess"]) {
      const args = buildCodexNativeExecArgs({ ...req, nativeSessionId }, "/tmp/out", "old");
      expect(args).toContain('model_reasoning_effort="high"');
      expect(args[args.indexOf("-m") + 1]).toBe("custom");
    }
  });

  it("builds safe args for all 4 adapters", () => {
    const reqRo = makeDispatchReq("/repo", { mode: "read-only" });
    const reqRw = makeDispatchReq("/repo", {
      mode: "workspace-write",
      nativeSessionId: "sess_42",
    });

    expect(buildAgyAcpArgs("/repo")).toEqual(["acp", "--stdio", "--add-dir", "/repo"]);
    expect(buildAgyNativeArgs(reqRo)).toContain("--no-server");
    expect(buildAgyNativeArgs(reqRo)).toContain("plan");
    expect(buildAgyNativeArgs(reqRw)).toContain("accept-edits");
    expect(buildAgyNativeArgs(reqRw)).toContain("--resume");

    const codexRo = buildCodexNativeExecArgs(reqRo, "/tmp/last.txt");
    expect(codexRo).toContain("read-only");
    expect(codexRo).not.toContain("danger-full-access");
    expect(codexRo.at(-1)).toBe("-");

    const codexResume = buildCodexNativeExecArgs(reqRw, "/tmp/last.txt");
    expect(codexResume.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(codexResume).toContain("sess_42");

    const claudeRo = buildClaudeNativeArgs(reqRo);
    expect(claudeRo).toContain("--verbose");
    expect(claudeRo).toContain("--permission-prompts");
    expect(claudeRo).toContain("none");
    expect(claudeRo).toContain("plan");

    const claudeRw = buildClaudeNativeArgs(reqRw);
    expect(claudeRw).toContain("acceptEdits");
    expect(claudeRw).toContain("--resume");

    expect(buildGrokAcpArgs()).toEqual(["agent", "--no-leader", "stdio"]);
    expect(buildGrokNativeArgs(reqRo)).toContain("--no-memory");
    expect(buildGrokNativeArgs(reqRw)).toContain("-r");
  });

  it("cancels on the original transport even after a probe changes the default", async () => {
    const adapter = new AgyWorkerAdapter({ binaryPath: process.execPath });
    const hooks = { onStarted() {}, onProgress() {} };
    const acp = adapter["acpRunner"];
    const native = adapter["nativeRunner"];
    const cancelAcp = vi.spyOn(acp, "cancel").mockResolvedValue();
    const cancelNative = vi.spyOn(native, "cancel").mockResolvedValue();
    const done = Promise.withResolvers<never>();
    vi.spyOn(acp, "dispatch").mockResolvedValue({ dispatchId: "a", pid: null, done: done.promise });
    vi.spyOn(native, "dispatch").mockResolvedValue({ dispatchId: "b", pid: null, done: done.promise });
    const a = await adapter.dispatch(makeDispatchReq(process.cwd(), { dispatchId: "a" }), hooks);
    adapter["cachedAcpVerified"] = false;
    const b = await adapter.resume({ ...makeDispatchReq(process.cwd(), { dispatchId: "b" }),
      nativeSessionId: "resume" }, hooks);
    for (const handle of [a, b, b, a]) await adapter.cancel(handle, 123);
    expect(cancelAcp.mock.calls).toEqual([[a, 123], [a, 123]]);
    expect(cancelNative.mock.calls).toEqual([[b, 123], [b, 123]]);
    done.reject(new Error("stopped"));
    await Promise.allSettled([a.done, b.done]);
    expect(adapter["running"].size).toBe(0);
  });

  it("creates all 4 default adapters from registry", () => {
    const map = createDefaultWorkerAdapters({ preferAcp: false });
    expect(Object.keys(map).sort()).toEqual(["agy", "claude", "codex", "grok"]);
    expect(map.agy.transport).toBe("native-cli");
    expect(map.codex.transport).toBe("native-cli");
    expect(map.claude.transport).toBe("native-cli");
    expect(map.grok.transport).toBe("native-cli");

    const list = createDefaultWorkerAdapterList();
    expect(list.map((a) => a.name)).toEqual(["agy", "codex", "claude", "grok"]);
  });
});

describe("Windows process kill helper & real AcpRunner stdio loop", () => {
  it("formats taskkill arguments correctly and terminates a live child process cleanly", async () => {
    expect(buildWindowsTaskkillArgs(9876)).toEqual(["/PID", "9876", "/T", "/F"]);

    const sleeper = spawnProcess(process.execPath, [
      "-e",
      "setInterval(() => {}, 1000);",
    ]);
    expect(sleeper.pid).toBeTruthy();

    await terminateProcessTree(sleeper.pid, sleeper, 200);
    expect(sleeper.exitCode !== null || sleeper.signalCode !== null).toBe(true);
  });

  it("executes full ACP stdio session with permission guard and fs containment", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-acp-fake-"));
    const sampleFile = path.join(tmpDir, "data.txt");
    fs.writeFileSync(sampleFile, "hello from workspace\n", "utf8");

    const fakeAgentScript = path.join(tmpDir, "fake-acp-agent.mjs");
    fs.writeFileSync(
      fakeAgentScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let nextId = 100;
const pending = new Map();

function askClient(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pending.get(msg.id);
    if (resolver) {
      pending.delete(msg.id);
      resolver(msg);
    }
    return;
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-acp", version: "1.0.0" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      },
    });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "fake_sess_1" },
    });
  } else if (msg.method === "session/prompt") {
    const readResp = await askClient("fs/read_text_file", {
      sessionId: "fake_sess_1",
      path: ${JSON.stringify(sampleFile)},
    });
    const denyWrite = await askClient("session/request_permission", {
      sessionId: "fake_sess_1",
      toolCall: { toolCallId: "tc_edit", kind: "edit", title: "Edit file" },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "fake_sess_1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: readResp.result.content.trim() + "|" + denyWrite.result.outcome.optionId,
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    });
  }
});
`,
      "utf8",
    );

    try {
      const runner = new AcpRunner();
      const chunks: string[] = [];
      const handle = await runner.dispatch(
        {
          worker: "agy",
          command: process.execPath,
          args: [fakeAgentScript],
        },
        makeDispatchReq(tmpDir, { mode: "read-only" }),
        {
          onStarted: () => {},
          onProgress: (c) => chunks.push(c),
        },
      );
      const res = await handle.done;
      expect(res.status).toBe("SUCCEEDED");
      expect(res.transport).toBe("acp");
      expect(res.nativeSessionId).toBe("fake_sess_1");
      expect(res.outputText).toBe("hello from workspace|deny");
      expect(chunks.join("")).toBe("hello from workspace|deny");
      expect(res.usage).toEqual({
        inputTokens: null,
        outputTokens: null,
        cacheTokens: null,
        costUsd: null,
        source: "unavailable",
        reason: "acp_usage_not_exposed",
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("selects 'default' mode for Claude ACP in read-only mode to avoid ExitPlanMode cancel loop", () => {
    const modes = {
      currentModeId: "bypassPermissions",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "acceptEdits", name: "Accept Edits" },
        { id: "plan", name: "Plan" },
        { id: "bypassPermissions", name: "Bypass Permissions" },
      ],
    };
    expect(selectClaudeAcpMode(modes, "read-only")).toBe("default");
    expect(selectClaudeAcpMode(modes, "workspace-write")).toBe("acceptEdits");
  });

  it("resolves official @agentclientprotocol codex-acp and claude-agent-acp entrypoints", () => {
    const codexAcp = resolveCodexAcpBinary();
    const claudeAcp = resolveClaudeCodeAcpBinary();
    expect(codexAcp?.resolvedPath).toContain("@agentclientprotocol");
    expect(codexAcp?.resolvedPath).toContain("codex-acp");
    expect(claudeAcp?.resolvedPath).toContain("@agentclientprotocol");
    expect(claudeAcp?.resolvedPath).toContain("claude-agent-acp");
  });

  it("extracts Grok cachedReadTokens, cacheCreationTokens, reasoningTokens, and costUsdTicks with incomplete scrubbing", async () => {
    const { extractUsageFromObject, mergeUsage } = await import("../adapters/process-utils.js");
    const complete = extractUsageFromObject(
      {
        usage: {
          inputTokens: 25519,
          outputTokens: 10621,
          cachedReadTokens: 1152,
          cacheCreationTokens: 64,
          reasoningTokens: 5359,
          costUsdTicks: 384322400,
        },
      },
      "worker_cli",
    );
    expect(complete).toMatchObject({
      inputTokens: 25519,
      outputTokens: 10621,
      cacheReadTokens: 1152,
      cacheCreationTokens: 64,
      cacheTokens: 1216,
      reasoningTokens: 5359,
      costSource: "grok_cost_usd_ticks",
      costEstimated: false,
    });
    expect(complete?.costUsd).toBeCloseTo(0.03843224, 8);

    const incomplete = extractUsageFromObject(
      {
        usage: {
          inputTokens: 1000,
          outputTokens: 200,
          costUsdTicks: 999999999,
          usageIsIncomplete: true,
        },
      },
      "worker_cli",
    );
    expect(incomplete?.costUsd).toBeNull();
    expect(incomplete?.costSource).toBeUndefined();

    const merged = mergeUsage(complete, {
      inputTokens: null,
      outputTokens: null,
      cacheTokens: null,
      costUsd: null,
      source: "token_optimizer",
      reason: null,
      qualityScore: 92,
      qualityGrade: "S",
    });
    expect(merged?.costUsd).toBeCloseTo(0.03843224, 8);
    expect(merged?.reasoningTokens).toBe(5359);
    expect(merged?.qualityGrade).toBe("S");
  });

  it("strips Runner LLM keys and mobile bot secrets from worker subprocess env while keeping proxies", async () => {
    const { buildChildEnv } = await import("../adapters/process-utils.js");
    const env = buildChildEnv({
      ZIMO_LLM_API_KEY: "secret-llm",
      ZIMO_TELEGRAM_BOT_TOKEN: "secret-tg",
      ZIMO_DINGTALK_CLIENT_SECRET: "secret-dt",
      ZIMO_QQ_CLIENT_SECRET: "secret-qq",
      HTTPS_PROXY: "http://127.0.0.1:10808",
      KEEP_ME: "ok",
    });
    expect(env["ZIMO_LLM_API_KEY"]).toBeUndefined();
    expect(env["ZIMO_TELEGRAM_BOT_TOKEN"]).toBeUndefined();
    expect(env["ZIMO_DINGTALK_CLIENT_SECRET"]).toBeUndefined();
    expect(env["ZIMO_QQ_CLIENT_SECRET"]).toBeUndefined();
    expect(env["HTTPS_PROXY"]).toBe("http://127.0.0.1:10808");
    expect(env["KEEP_ME"]).toBe("ok");
  });
});
