import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { ZimoCliDependencies } from "./zimo.js";

function readFastPackageVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // Fall back to default package version when package.json is unreadable.
  }
  return "0.1.0";
}

export interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string[]>;
  booleans: Set<string>;
}

export const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "workspace",
  "zimo-home",
  "allowed-workspace",
  "provider",
  "model",
  "api",
  "context-window",
  "base-url",
  "api-key-env",
  "ccswitch-provider",
  "ccswitch-app",
  "ccswitch-db",
  "sync",
  "worker",
  "role",
  "complexity",
  "candidate",
  "workflow",
  "plan-file",
  "prompt-file",
  "continue-task",
  "approval",
  "comment",
  "reason",
  "task",
  "plan-version",
  "next-status",
  "dispatch",
  "run",
  "limit",
  "days",
  "timeout",
  "constraint",
  "acceptance",
  "target-branch",
  "depends-on",
  "priority",
  "merge-scope",
  "merge-task",
  "no-changes-reason",
  "evidence-artifact",
  "evidence-summary",
  "criterion",
  "authorization-id",
  "host-cmd",
  "session",
  "layer", "kind", "category", "status", "entry", "session", "from-seq", "to-seq",
  "order", "max-chars", "scope", "scope-id", "slug", "title", "body", "body-file",
  "source", "tag", "superseded-by", "key", "value", "expires-at", "param", "max-rows",
  "chat-id", "conversation", "label", "ttl", "platform",
  "to", "auto", "repo", "manifest-url", "install-dir",
]);

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        const name = token.slice(2, eqIdx);
        const value = token.slice(eqIdx + 1);
        const list = flags.get(name) ?? [];
        list.push(value);
        flags.set(name, list);
        continue;
      }
      const name = token.slice(2);
      if (VALUE_FLAGS.has(name) && !(positionals[0] === "update" && name === "status")) {
        const next = argv[i + 1];
        if (next === undefined || (positionals[0] === "memory" && next.startsWith("--"))) {
          throw new Error(`Missing value for flag --${name}`);
        }
        const list = flags.get(name) ?? [];
        list.push(next);
        flags.set(name, list);
        i += 1;
      } else {
        booleans.add(name);
      }
      continue;
    }
    positionals.push(token);
  }

  return { positionals, flags, booleans };
}

function printHelp(stdout: Pick<NodeJS.WriteStream, "write">): number {
  stdout.write(
    [
      "zimo — Local CLI for Zimo Agent Orchestration",
      "",
      "Usage:",
      "  zimo [--workspace <dir>] [--new | --continue | --session <conversationId>] [--plain]   Start a new conversation by default. --continue resumes the latest workspace conversation.",
      "  zimo init [--interactive] [--workspace <dir>] [--provider <name>] [--model <id>] [--api <openai-completions|openai-responses|anthropic-messages>] [--context-window <n>] [--base-url <url>] [--api-key-env <ENV>] [--overwrite] [--json]",
      "  zimo init --list-ccswitch [--ccswitch-app <pi|claude|codex>] [--ccswitch-db <path>] [--json]",
      "  zimo init --from-ccswitch [--ccswitch-app <pi|claude|codex>] [--ccswitch-provider <id>] [--model <id>] [--ccswitch-db <path>] [--sync-all | --sync <mcp,skills,plugins,prompt,sessions,profiles>] [--workspace <dir>] [--overwrite] [--json]",
      "  zimo doctor [--zimo-home <dir>] [--json]",
      "  zimo chat|superagent|tui [--workspace <dir>] [--new | --continue | --session <conversationId>] [--plain] [--zimo-home <dir>]",
      '  zimo run "<prompt>" --workspace <dir> [--no-plan] [--worker <agy|codex|claude|grok>] [--role <role>] [--complexity simple|complex] [--candidate <n>] [--worktree|--no-worktree] [--target-branch <branch>] [--include-drafts] [--depends-on <taskId>] [--priority <n>] [--queue-on-conflict] [--workflow <plan-then-code|single|parallel>] [--prompt-file <path>] [--plan-file <spec.json>] [--direct] [--json]',
      "  zimo run --direct --continue-task <taskId> --approval <approvalId> --workspace <dir>",
      "  zimo status [taskId] [--run <runId>] [--recovery] [--limit <n>] [--json]",
      '  zimo approve <approvalId> [--task <taskId>] [--plan-version <n>] [--comment "..."] [--authorize-merge] [--target-branch <branch>] [--merge-scope task|run] [--merge-task <taskId>] [--json]',
      '  zimo reject <approvalId> [--task <taskId>] [--plan-version <n>] [--reason "..."] [--json]',
      "  zimo cancel <taskId> [--dispatch <dispatchId>] [--reason \"...\"] [--json]",
      '  zimo complete <taskId> [--criterion <c>] [--evidence-artifact <id>] [--evidence-summary <s>] [--dispatch <id>] [--no-changes-reason "..."] [--no-auto-merge] [--json]',
      "  zimo merge status [--task <taskId>] [--run <runId>] [--workspace <dir>] [--target-branch <branch>] [--json]",
      "  zimo merge authorize [--workspace <dir>] [--target-branch <branch>] [--scope task|run] [--task <taskId>] [--run <runId>] [--json]",
      "  zimo merge revoke [--authorization-id <id>] [--task <taskId>] [--run <runId>] [--workspace <dir>] [--target-branch <branch>] [--reason \"...\"] [--json]",
      "  zimo merge process | retry | cancel [--task <taskId>] [--run <runId>] [--workspace <dir>] [--target-branch <branch>] [--retry-cleanup] [--reason \"...\"] [--json]",
      "  zimo worktree list | remove <taskId> [--json]",
      "  zimo channel pair <telegram|dingtalk|qq> [--workspace <dir>] [--conversation <id>] [--label <name>] [--ttl <sec>] [--json]",
      "  zimo channel bind <telegram|dingtalk|qq> <externalUserId> [--chat-id <id>] [--workspace <dir>] [--conversation <id>] [--label <name>] [--json]",
      "  zimo channel list [--all] [--json]",
      "  zimo channel revoke <bindingId> [--json]",
      "  zimo channel status [--json]",
      "  zimo channel start [--workspace <dir>] [--platform <telegram|dingtalk|qq>]",
      "  zimo trace <runId> [--zimo-home <dir>] [--raw] [--json]",
      "  zimo memory stats | backfill [--dry-run] [--limit <n>]",
      "  zimo memory search <query> [--layer all|l1|l2] [--kind <k>] [--category <c>] [--status <s>] [--limit <n>]",
      "  zimo memory read [--entry <id>] [--dispatch <id>] [--session <id>] [--kind <k>] [--from-seq <n>] [--to-seq <n>] [--order asc|desc] [--limit <n>] [--max-chars <n>]",
      "  zimo memory brief [--scope global|workspace|run|task] [--scope-id <id>] [--max-chars <n>] [--refresh] [--no-global]",
      "    search/read/brief accept --workspace, --run and --task. search/read also accept --worker.",
      "  zimo memory note upsert --slug <slug> --category <cat> --title <t> (--body <b> | --body-file <path>) (--source <id>... | --from-manual) [--scope <scope>] [--scope-id <id>] [--tag <t>...] [--status <s>] [--superseded-by <id>]",
      "  zimo memory profile list|get|set|delete [--scope <scope>] [--key <k>] [--value <v>] [--source <id>...] [--expires-at <iso>] [--include-expired]",
      "  zimo memory sql <SELECT> [--param <val>...] [--max-rows <n>] [--timeout <ms>]",
      "    All memory commands accept --zimo-home <dir> and --json.",
      "  zimo usage [--worker <agy|codex|claude|grok>] [--run <runId>] [--task <taskId>] [--days <n>] [--limit <n>] [--backfill] [--json]",
      "  zimo usage dashboard [--worker <agy|codex|claude|grok>] [--no-open] [--grant-consent] [--json]",
      "  zimo update [version] [--to <version>] [--check] [--status] [--rollback] [--auto <on|off>] [--force] [--repo <owner/repo>] [--json]",
      "",
      "Global flags:",
      "  -v, --version               Print installed zimo version",
      "  --zimo-home <dir>           Override ZIMO_HOME (default ~/.zimo)",
      "  --allowed-workspace <dir>   Add authorized workspace (repeatable)",
      "  --mock-workers              Use Host mock workers (offline testing)",
      "  --json                      Output structured JSON",
    ].join("\n") + "\n",
  );
  return 0;
}

export async function runZimoCli(
  argv: readonly string[],
  deps: ZimoCliDependencies = {},
): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  if (argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    return printHelp(stdout);
  }
  if (argv[0] === "-v" || argv[0] === "--version") {
    stdout.write(`zimo ${readFastPackageVersion()}\n`);
    return 0;
  }

  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    (deps.stderr ?? process.stderr).write(`Argument error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  if (parsed.booleans.has("help")) {
    return printHelp(stdout);
  }

  const { runCommand } = await import("./zimo.js");
  return runCommand(parsed, deps);
}
