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

export const FORBIDDEN_COMMAND_PATTERNS: ReadonlyArray<{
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

export const READ_ONLY_TOOL_NAME_ALLOW =
  /\b(read|view|list|ls|find|glob|grep|search|inspect|stat|tree|cat|head|tail|think|plan)\b/i;
export const MUTATING_TOOL_NAME_DENY =
  /\b(write|edit|patch|replace|create|delete|remove|rm|move|mv|rename|exec|execute|bash|shell|terminal|command|run|apply)\b/i;

export const READ_ONLY_DENYLIST_PATTERNS: readonly RegExp[] = [
  /(?:^|\s)(?:-o|--output|-O|--remote-name|-T|--upload-file|-d|--data|--data-raw|--data-binary|--data-urlencode|--data-ascii|-F|--form|--json|-OutFile)(?:\s|=|$)/i,
  /(?:^|\s)(?:-X|--request)\s+(?:POST|PUT|PATCH|DELETE|MKCOL|MOVE|COPY)\b/i,
  /(?:^|\s)-Method\s+(?:Post|Put|Patch|Delete)\b/i,
  /(?:-EncodedCommand\b|-enc\b|\bInvoke-Expression\b|\biex\b|\bInvoke-Command\b|\bStart-Process\b|\bStart-Job\b|\beval\b)/i,
  /\bsed\s+(?:-[a-z]*i|--in-place)\b/i,
  /\bfind\b.*\s-(?:exec|execdir|delete|ok|okdir)\b/i,
];

export const READ_ONLY_FORBIDDEN_VERBS = new Set([
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "cmd",
  "cmd.exe",
  "bash",
  "sh",
  "zsh",
  "wsl",
  "node",
  "node.exe",
  "python",
  "python.exe",
  "python3",
  "python3.exe",
  "py",
  "py.exe",
  "perl",
  "ruby",
  "php",
  "rm",
  "rmdir",
  "rd",
  "del",
  "erase",
  "mv",
  "move",
  "cp",
  "copy",
  "xcopy",
  "robocopy",
  "mkdir",
  "md",
  "touch",
  "tee",
  "chmod",
  "chown",
  "chgrp",
  "ln",
  "dd",
  "truncate",
  "mkfs",
  "attrib",
  "icacls",
  "tar",
  "unzip",
  "7z",
  "expand-archive",
  "compress-archive",
  "out-file",
  "set-content",
  "add-content",
  "clear-content",
  "new-item",
  "remove-item",
  "move-item",
  "copy-item",
  "rename-item",
  "set-item",
  "clear-item",
  "tee-object",
  "export-csv",
  "export-clixml",
  "import-module",
  "install-module",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "npx",
  "pip",
  "pip3",
  "uv",
  "poetry",
  "cargo",
  "rustup",
  "winget",
  "choco",
  "scoop",
  "apt",
  "apt-get",
  "brew",
  "yum",
  "dnf",
  "pacman",
  "msiexec",
  "patch",
]);

export const SAFE_READ_ONLY_VERBS = new Set([
  // Read-only network GET/HEAD
  "curl",
  "curl.exe",
  "invoke-webrequest",
  "iwr",
  "invoke-restmethod",
  "irm",
  // Read-only git / gh (validated further by subcommand rules)
  "git",
  "git.exe",
  "gh",
  "gh.exe",
  // Read-only local inspection & formatting
  "rg",
  "rg.exe",
  "grep",
  "findstr",
  "findstr.exe",
  "select-string",
  "sls",
  "get-content",
  "gc",
  "cat",
  "type",
  "head",
  "tail",
  "wc",
  "ls",
  "dir",
  "get-childitem",
  "gci",
  "tree",
  "find",
  "pwd",
  "get-location",
  "gl",
  "which",
  "where",
  "where.exe",
  "get-command",
  "gcm",
  "get-item",
  "gi",
  "test-path",
  "stat",
  "file",
  "echo",
  "write-output",
  "write-host",
  "printf",
  "sort",
  "sort-object",
  "uniq",
  "cut",
  "tr",
  "sed",
  "select-object",
  "select",
  "where-object",
  "measure-object",
  "measure",
  "format-table",
  "ft",
  "format-list",
  "fl",
  "out-string",
  "convertfrom-json",
  "convertto-json",
  "jq",
  "jq.exe",
  "env",
  "printenv",
]);

export const SAFE_GIT_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "ls-remote",
  "ls-tree",
  "ls-files",
  "rev-parse",
  "describe",
  "shortlog",
  "blame",
  "grep",
  "cat-file",
  "for-each-ref",
  "remote",
  "branch",
]);

function extractPrimaryCommandString(toolCall: acp.ToolCallUpdate): string {
  const raw = toolCall.rawInput;
  if (typeof raw === "string") {
    return raw.trim();
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    for (const key of ["command", "cmd", "shell_command"]) {
      const val = rec[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return val.trim();
      }
      if (Array.isArray(val) && val.length > 0) {
        const items = val.map(String);
        const flagIdx = items.findIndex((tok) =>
          /^(?:-command|-c|\/c|-lc)$/i.test(tok),
        );
        if (flagIdx !== -1 && flagIdx + 1 < items.length) {
          const rest = items.slice(flagIdx + 1).join(" ").trim();
          if (rest.length > 0) return rest;
        }
        return items.join(" ").trim();
      }
    }
  }
  return (toolCall.title ?? "").trim();
}

function hasOuterMatchingQuotes(input: string): boolean {
  if (input.length < 2) return false;
  const quote = input[0];
  if (quote !== '"' && quote !== "'") return false;
  if (input[input.length - 1] !== quote) return false;
  for (let i = 1; i < input.length - 1; i += 1) {
    if (quote === '"' && input[i] === "\\" && i + 1 < input.length - 1) {
      i += 1;
      continue;
    }
    if (input[i] === quote) {
      return false;
    }
  }
  return true;
}

function stripSingleShellWrapper(command: string): string {
  let body = command.trim();
  const patterns: readonly RegExp[] = [
    /^(?:"(?:(?:[A-Za-z]:)?[^"]*[\\/])?(?:powershell|pwsh)(?:\.exe)?"|'(?:(?:[A-Za-z]:)?[^']*[\\/])?(?:powershell|pwsh)(?:\.exe)?'|(?:(?:[A-Za-z]:)?[^\s]*[\\/])?(?:powershell|pwsh)(?:\.exe)?)(?:\s+(?:-noprofile|-noninteractive|-nologo|-sta|-mta|-executionpolicy\s+\S+))*\s+(?:-command|-c)\s+([\s\S]+)$/i,
    /^(?:"(?:(?:[A-Za-z]:)?[^"]*[\\/])?cmd(?:\.exe)?"|'(?:(?:[A-Za-z]:)?[^']*[\\/])?cmd(?:\.exe)?'|(?:(?:[A-Za-z]:)?[^\s]*[\\/])?cmd(?:\.exe)?)(?:\s+(?:\/d|\/s|\/q))*\s+\/c\s+([\s\S]+)$/i,
    /^(?:"(?:[^"]*[\\/])?(?:bash|sh|zsh)"|'(?:[^']*[\\/])?(?:bash|sh|zsh)'|(?:[^\s]*[\\/])?(?:bash|sh|zsh))\s+-(?:l)?c\s+([\s\S]+)$/i,
  ];
  for (const pattern of patterns) {
    const match = body.match(pattern);
    if (match?.[1]) {
      body = match[1].trim();
      break;
    }
  }
  if (hasOuterMatchingQuotes(body)) {
    body = body.slice(1, -1).trim();
  }
  return body;
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < segment.length) {
        current += segment[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function normalizeVerb(rawToken: string): string {
  const stripped = rawToken.replace(/^['"]|['"]$/g, "");
  const parts = stripped.split(/[\\/]/);
  return (parts[parts.length - 1] ?? stripped).toLowerCase();
}

function isSafePsExpr(expr: string): boolean {
  const trimmed = expr.trim();
  if (!trimmed) return false;
  // Strip single- and double-quoted literals (already validated free of ` and $( )
  const stripped = trimmed
    .replace(/'[^']*'/g, " '' ")
    .replace(/"(?:\\.|[^"\\])*"/g, ' "" ');
  // Remove safe PowerShell array wrapper `@(` ... `)` and simple grouping parens
  const tokens = stripped
    .replace(/@\(/g, " ")
    .replace(/[(),]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return true;
  for (const tok of tokens) {
    if (
      tok === "''" ||
      tok === '""' ||
      tok === "in" ||
      tok === "*" ||
      /^\$[A-Za-z_][A-Za-z0-9_?:]*$/.test(tok) ||
      /^-?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|and|or|not)$/i.test(
        tok,
      ) ||
      /^-?\d+(?:\.\d+)?$/.test(tok) ||
      /^\$(?:true|false|null)$/i.test(tok)
    ) {
      continue;
    }
    return false;
  }
  return true;
}

function isSafeControlOrLiteralSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return true;
  if (/^(?:break|continue|else)$/i.test(trimmed)) return true;
  if (/^\$[A-Za-z_][A-Za-z0-9_?:]*$/.test(trimmed)) return true;
  if (/^@\([\s\S]*\)$/.test(trimmed) && isSafePsExpr(trimmed)) return true;
  if (hasOuterMatchingQuotes(trimmed)) return true;

  const controlMatch = trimmed.match(/^(?:foreach|if|elseif)\s*\(([\s\S]*)\)$/i);
  if (controlMatch?.[1] && isSafePsExpr(controlMatch[1])) {
    return true;
  }

  const assignMatch = trimmed.match(
    /^\$[A-Za-z_][A-Za-z0-9_?:]*\s*=\s*([\s\S]+)$/,
  );
  if (assignMatch?.[1]) {
    const rhs = assignMatch[1].trim();
    const rhsIf = rhs.match(/^if\s*\(([\s\S]*)\)$/i);
    if (rhsIf?.[1] && isSafePsExpr(rhsIf[1])) return true;
    if (isSafePsExpr(rhs)) return true;
  }

  return false;
}

function isSafeCurlArgs(tokens: readonly string[]): boolean {
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (
      /^--(?:config|cookie|cookie-jar|dump-header|output-dir|next|upload-file|data|data-raw|data-binary|data-urlencode|data-ascii|form|json|output|remote-name)\b/.test(tok)
    ) {
      return false;
    }
    if (/^-[A-Za-z]*[oOTdFXKcbD]/.test(tok)) {
      return false;
    }
    if (tok === "--request") {
      const method = tokens[i + 1]?.toUpperCase();
      if (method && method !== "GET" && method !== "HEAD") return false;
      i += 1;
      continue;
    }
    if (tok.startsWith("--request=")) {
      const method = tok.slice("--request=".length).toUpperCase();
      if (method !== "GET" && method !== "HEAD") return false;
    }
  }
  return true;
}

function isSafeGitArgs(tokens: readonly string[], workspace?: string): boolean {
  let i = 1;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok === "-C") {
      const target = tokens[i + 1];
      if (!target || !workspace) return false;
      const resolved = path.isAbsolute(target) ? target : path.resolve(workspace, target);
      if (!isPathInsideWorkspace(resolved, workspace)) return false;
      i += 2;
      continue;
    }
    if (tok === "--no-pager" || tok === "-p" || tok === "--paginate") {
      i += 1;
      continue;
    }
    // Reject -c, --git-dir, --work-tree and unknown global flags (can execute arbitrary commands).
    if (tok.startsWith("-")) {
      return false;
    }
    break;
  }
  const sub = tokens[i]?.toLowerCase();
  if (!sub || !SAFE_GIT_SUBCOMMANDS.has(sub)) {
    return false;
  }
  const rest = tokens.slice(i + 1);
  if (
    rest.some(
      (arg) =>
        arg === "--ext-diff" ||
        arg === "--textconv" ||
        arg === "--open-files-in-pager" ||
        arg.startsWith("--output") ||
        (sub === "grep" && (arg === "-O" || arg.startsWith("-O"))),
    )
  ) {
    return false;
  }
  if (sub === "remote") {
    if (rest.length === 0) return true;
    const arg0 = rest[0]!.toLowerCase();
    return arg0 === "-v" || arg0 === "--verbose" || arg0 === "show" || arg0 === "get-url";
  }
  if (sub === "branch") {
    const mutatingFlags = new Set([
      "-d",
      "-D",
      "-m",
      "-M",
      "-c",
      "-C",
      "-f",
      "--delete",
      "--move",
      "--copy",
      "--force",
      "--set-upstream-to",
      "-u",
      "--unset-upstream",
    ]);
    for (const arg of rest) {
      if (mutatingFlags.has(arg)) return false;
      if (!arg.startsWith("-")) return false;
    }
    return true;
  }
  return true;
}

function isSafeGhArgs(tokens: readonly string[]): boolean {
  const s1 = tokens[1]?.toLowerCase();
  const s2 = tokens[2]?.toLowerCase();
  if (!s1) return false;
  if (s1 === "status") return true;
  if (s1 === "repo" && s2 === "view") return true;
  if (s1 === "pr" && (s2 === "view" || s2 === "list" || s2 === "diff")) return true;
  if (s1 === "issue" && (s2 === "view" || s2 === "list")) return true;
  if (s1 === "release" && (s2 === "view" || s2 === "list")) return true;
  if (s1 === "api") {
    for (let i = 2; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (
        tok === "-f" ||
        tok === "-F" ||
        tok === "--field" ||
        tok === "--raw-field" ||
        tok === "--input" ||
        tok.startsWith("--field=") ||
        tok.startsWith("--raw-field=") ||
        tok.startsWith("--input=")
      ) {
        return false;
      }
      if (tok === "-X" || tok === "--method") {
        const method = tokens[i + 1]?.toUpperCase();
        if (method && method !== "GET" && method !== "HEAD") return false;
      }
    }
    return true;
  }
  return false;
}

function scanAndSplitShellSegments(body: string): {
  segments: string[];
  rejectedReason: string | null;
} {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed.length > 0) {
      segments.push(trimmed);
    }
    current = "";
  };

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    const next = body[i + 1] ?? "";
    const prev = i > 0 ? body[i - 1]! : "";

    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }

    if (quote === '"') {
      if (ch === "`") {
        return { segments: [], rejectedReason: "read_only_rejected_backtick" };
      }
      if (ch === "$" && next === "(") {
        return { segments: [], rejectedReason: "read_only_rejected_substitution" };
      }
      current += ch;
      if (ch === "\\" && i + 1 < body.length) {
        current += next;
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === "`") {
      return { segments: [], rejectedReason: "read_only_rejected_backtick" };
    }
    if ((ch === "$" || ch === "<") && next === "(") {
      return { segments: [], rejectedReason: "read_only_rejected_substitution" };
    }

    // Allow harmless fd duplication: 2>&1, 1>&2, >&2
    if (ch === ">" && next === "&") {
      const rest = body.slice(i);
      const fdDup = rest.match(/^>&[12](?=$|[\s;|)&}])/);
      if (fdDup) {
        if ((prev === "1" || prev === "2") && /(?:^|\s)$/.test(body.slice(0, i - 1))) {
          current = current.slice(0, -1).trimEnd();
        }
        i += fdDup[0].length - 1;
        continue;
      }
      return { segments: [], rejectedReason: "read_only_rejected_redirect" };
    }

    if (ch === ">") {
      return { segments: [], rejectedReason: "read_only_rejected_redirect" };
    }

    if (ch === "&" && next === "&") {
      flush();
      i += 1;
      continue;
    }
    if (ch === "|") {
      flush();
      if (next === "|") i += 1;
      continue;
    }
    if (ch === "&") {
      return { segments: [], rejectedReason: "read_only_rejected_background" };
    }
    if (ch === ";" || ch === "\n" || ch === "\r" || ch === "{" || ch === "}") {
      flush();
      continue;
    }

    current += ch;
  }

  flush();
  return { segments, rejectedReason: null };
}

export function evaluateReadOnlyExecute(
  toolCall: acp.ToolCallUpdate,
  workspace?: string,
): {
  allowed: boolean;
  reason: string;
} {
  const raw =
    toolCall.rawInput &&
    typeof toolCall.rawInput === "object" &&
    !Array.isArray(toolCall.rawInput)
      ? (toolCall.rawInput as Record<string, unknown>)
      : null;

  // 1. Reject additionalPermissions escalation (e.g. filesystem write)
  if (raw && raw["additionalPermissions"] != null) {
    const ap = raw["additionalPermissions"];
    if (typeof ap === "object" && !Array.isArray(ap)) {
      const entries = Object.entries(ap as Record<string, unknown>);
      const hasDisallowed = entries.some(([key, value]) => {
        if (value == null || value === false) return false;
        if (key === "network") return false;
        if (Array.isArray(value)) return value.length > 0;
        if (typeof value === "object") {
          return Object.keys(value as Record<string, unknown>).length > 0;
        }
        return true;
      });
      if (hasDisallowed) {
        return {
          allowed: false,
          reason: "read_only_rejected_additional_permissions",
        };
      }
    } else if (ap) {
      return {
        allowed: false,
        reason: "read_only_rejected_additional_permissions",
      };
    }
  }

  // 2. Check Codex network-access permission request shape
  const isNetworkRequest =
    /^https?\s+network\s+access\s+to\s+/i.test(toolCall.title ?? "") &&
    typeof raw?.["url"] === "string" &&
    /^https?:\/\//i.test(String(raw["url"]));

  const hasExplicitCommand =
    typeof raw?.["command"] === "string" ||
    Array.isArray(raw?.["command"]) ||
    typeof raw?.["cmd"] === "string" ||
    Array.isArray(raw?.["cmd"]) ||
    typeof raw?.["shell_command"] === "string";

  if (isNetworkRequest && !hasExplicitCommand) {
    return { allowed: true, reason: "read_only_allowed_network_access" };
  }

  // 3. Extract and unwrap at most ONE outer shell wrapper
  const rawCommand = extractPrimaryCommandString(toolCall);
  const body = stripSingleShellWrapper(rawCommand);
  if (!body) {
    return { allowed: false, reason: "read_only_rejected_kind:execute" };
  }

  // 4. Hard denylist checks (HTTP write flags, mutating methods, dynamic eval, sed -i, find -exec)
  for (const rule of READ_ONLY_DENYLIST_PATTERNS) {
    if (rule.test(body)) {
      return { allowed: false, reason: "read_only_rejected_kind:execute" };
    }
  }

  const { segments, rejectedReason } = scanAndSplitShellSegments(body);
  if (rejectedReason) {
    return { allowed: false, reason: rejectedReason };
  }
  if (segments.length === 0) {
    return { allowed: false, reason: "read_only_rejected_kind:execute" };
  }

  // 5. Strict positive allowlist across EVERY segment
  let hasAllowlistedCommand = false;
  for (const segment of segments) {
    if (isSafeControlOrLiteralSegment(segment)) {
      continue;
    }
    const tokens = tokenizeSegment(segment);
    if (tokens.length === 0) continue;

    const verb = normalizeVerb(tokens[0]!);
    if (READ_ONLY_FORBIDDEN_VERBS.has(verb) || !SAFE_READ_ONLY_VERBS.has(verb)) {
      return { allowed: false, reason: "read_only_rejected_kind:execute" };
    }
    if ((verb === "git" || verb === "git.exe") && !isSafeGitArgs(tokens, workspace)) {
      return { allowed: false, reason: "read_only_rejected_kind:execute" };
    }
    if ((verb === "gh" || verb === "gh.exe") && !isSafeGhArgs(tokens)) {
      return { allowed: false, reason: "read_only_rejected_kind:execute" };
    }
    if ((verb === "curl" || verb === "curl.exe") && !isSafeCurlArgs(tokens)) {
      return { allowed: false, reason: "read_only_rejected_kind:execute" };
    }
    hasAllowlistedCommand = true;
  }

  if (!hasAllowlistedCommand) {
    return { allowed: false, reason: "read_only_rejected_kind:execute" };
  }

  return {
    allowed: true,
    reason: isNetworkRequest
      ? "read_only_allowed_network_access"
      : "read_only_allowed_safe_execute",
  };
}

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
  if (allow) {
    const preferredKinds: acp.PermissionOptionKind[] = [
      "allow_once",
      "allow_always",
    ];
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

  // Prefer non-cancelling decline options before cancel options so codex-acp
  // continues the turn instead of aborting with stopReason: "cancelled".
  const rejectPriority: Array<(opt: acp.PermissionOption) => boolean> = [
    (opt) =>
      opt.kind === "reject_once" &&
      (/\bdecline\b/i.test(opt.optionId) || /continue without/i.test(opt.name)),
    (opt) => opt.kind === "reject_once" && !/\bcancel\b/i.test(opt.optionId),
    (opt) => opt.kind === "reject_always" && !/\bcancel\b/i.test(opt.optionId),
    (opt) => opt.kind === "reject_once",
    (opt) => opt.kind === "reject_always",
  ];
  for (const predicate of rejectPriority) {
    const match = options.find(predicate);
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
    if (kind === "execute") {
      const execDecision = evaluateReadOnlyExecute(toolCall, policy.workspace);
      return {
        allowed: execDecision.allowed,
        reason: execDecision.reason,
        response: selectOption(options, execDecision.allowed),
      };
    }
    if (kind && MUTATING_KINDS.has(kind)) {
      return {
        allowed: false,
        reason: `read_only_rejected_kind:${kind}`,
        response: selectOption(options, false),
      };
    }
    const hasEmbeddedCommand =
      typeof toolCall.rawInput === "string" ||
      Boolean(
        toolCall.rawInput &&
          typeof toolCall.rawInput === "object" &&
          !Array.isArray(toolCall.rawInput) &&
          ["command", "cmd", "script", "shell_command", "args"].some(
            (key) => (toolCall.rawInput as Record<string, unknown>)[key] != null,
          ),
      );
    if (
      !hasEmbeddedCommand &&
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
  let timer: ReturnType<typeof setTimeout> | undefined;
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
        timer = setTimeout(() => {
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
    clearTimeout(timer);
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
    let loadingHistory = !!req.nativeSessionId;
    let sessionId: string | null = req.nativeSessionId ?? null;
    let agentVersion: string | null = null;
    let model: string | null = null;
    let timedOut = false;
    let cancelled = false;
    let cancelRequested = false;
    let cancelPromise: Promise<void> | null = null;
    let connection: acp.ClientConnection | null = null;
    const lastActivityKeyByTool = new Map<string, string>();
    let lastThoughtActivityMs = 0;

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

    const performCancel = (gracePeriodMs: number, isTimeout: boolean): Promise<void> => {
      if (isTimeout) {
        timedOut = true;
      } else {
        cancelled = true;
      }
      if (cancelPromise) {
        return cancelPromise;
      }
      cancelRequested = true;
      cancelPromise = (async () => {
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
      })();
      return cancelPromise;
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
                rawInput: params.toolCall.rawInput ?? null,
                options: params.options.map((o) => ({
                  optionId: o.optionId,
                  kind: o.kind,
                  name: o.name,
                })),
                allowed: decision.allowed,
                reason: decision.reason,
                selected: decision.response.outcome,
              });
              const { outcome } = decision.response;
              hooks.onPermissionDecision?.({
                toolCallId: params.toolCall.toolCallId,
                kind: params.toolCall.kind ?? null,
                title: params.toolCall.title ?? null,
                allowed: decision.allowed,
                reason: decision.reason,
                selectedOutcome: outcome.outcome,
                selectedOptionId: outcome.outcome === "selected" ? outcome.optionId : null,
                sourceChannel: "request_permission",
                paths: collectCandidatePaths(params.toolCall),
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
                hooks.onPermissionDecision?.({
                  kind: "read", title: "fs/read_text_file", allowed: false,
                  reason: `path_outside_workspace:${params.path}`,
                  sourceChannel: "fs_read", paths: [params.path],
                });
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
              if (loadingHistory)
                throw acp.RequestError.invalidRequest(undefined, "No writes during session restore");
              if (req.mode !== "workspace-write") {
                hooks.onPermissionDecision?.({
                  kind: "edit", title: "fs/write_text_file", allowed: false,
                  reason: "read_only_rejected_fs_write",
                  sourceChannel: "fs_write", paths: [params.path],
                });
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
                hooks.onPermissionDecision?.({
                  kind: "edit", title: "fs/write_text_file", allowed: false,
                  reason: `path_outside_workspace:${params.path}`,
                  sourceChannel: "fs_write", paths: [params.path],
                });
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
              // session/load may replay old messages, usage and tool events.
              if (loadingHistory) return;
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
              } else if (
                update.sessionUpdate === "tool_call" ||
                update.sessionUpdate === "tool_call_update"
              ) {
                const u = update as Record<string, unknown>;
                const toolCallId =
                  typeof u["toolCallId"] === "string" ? u["toolCallId"] : null;
                const title =
                  typeof u["title"] === "string" ? u["title"] : null;
                const status =
                  typeof u["status"] === "string" ? u["status"] : null;
                const toolKind =
                  typeof u["kind"] === "string" ? u["kind"] : null;
                const key = toolCallId ?? title ?? update.sessionUpdate;
                const activitySig = `${status ?? ""}|${title ?? ""}`;
                if (lastActivityKeyByTool.get(key) !== activitySig) {
                  lastActivityKeyByTool.set(key, activitySig);
                  hooks.onActivity?.({
                    kind: update.sessionUpdate,
                    toolCallId,
                    title,
                    status,
                    toolKind,
                  });
                }
              } else if (update.sessionUpdate === "agent_thought_chunk") {
                const nowMs = Date.now();
                if (nowMs - lastThoughtActivityMs >= 10_000) {
                  lastThoughtActivityMs = nowMs;
                  hooks.onActivity?.({
                    kind: "thought",
                    title: "reasoning",
                  });
                }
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

        const selectedModel = (options?: acp.SessionConfigOption[] | null) => {
          const option = options?.find(opt =>
            opt.category === "model" || opt.id.toLowerCase().includes("model"));
          return option && "currentValue" in option && typeof option.currentValue === "string"
            ? option.currentValue : null;
        };
        let prompt = req.prompt;
        if (req.nativeSessionId) {
          try {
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
            const restoredModel = selectedModel(sessionConfigOptions);
            if (req.expectedSessionModel && restoredModel && restoredModel !== req.expectedSessionModel)
              throw new Error("Restored ACP model differs from the recorded session model");
          } catch (err) {
            if (!hooks.onResumeFailed || cancelled || timedOut) throw err;
            prompt = hooks.onResumeFailed();
            sessionId = null;
          }
        }
        loadingHistory = false;
        if (!sessionId) {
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

        model = selectedModel(sessionConfigOptions) ?? model;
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
            prompt: [{ type: "text", text: prompt }],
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
          status: timedOut
            ? "FAILED"
            : cancelled || isCancelledStop
              ? "CANCELLED"
              : isSuccessStop
                ? "SUCCEEDED"
                : "FAILED",
          nativeSessionId: sessionId,
          stdout: transcriptLines.join("\n"),
          stderr,
          outputText: outputText.trim(),
          outcome: timedOut ? "timeout" : promptResp.stopReason,
          usage: finalizeUsage(observedUsage, "acp_usage_not_exposed"),
          exitCode: child.exitCode ?? 0,
          timedOut,
          cancelled: !timedOut && (cancelled || isCancelledStop),
          durationMs: Date.now() - startedAt,
          agentVersion,
          model,
          errorMessage: timedOut
            ? `ACP execution timed out after ${req.timeoutMs}ms`
            : promptResp.stopReason === "refusal"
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
