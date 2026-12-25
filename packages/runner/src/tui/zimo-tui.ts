import path from "node:path";
import {
  Box,
  CombinedAutocompleteProvider,
  Container,
  Editor,
  Loader,
  Markdown,
  ProcessTerminal,
  Text,
  TuiMainScreen,
  matchesKey,
  truncateToWidth,
  type OverlayHandle,
  type SelectItem,
  type SlashCommand,
  type Terminal,
} from "@earendil-works/pi-tui";
import type { LoadedZimoConfig } from "../config/config.js";
import type { HostRpcClient } from "../rpc/host-client.js";
import type {
  ActiveWorkerSnapshot,
  PendingApprovalInfo,
} from "../superagent/attention-gate.js";
import { HARD_GUARD_RATIO, SOFT_COMPACT_RATIO } from "../superagent/compaction.js";
import type { ModelCatalogEntry } from "../superagent/model-registry.js";
import type { StoredOutboxEvent, StoredTurn } from "../superagent/session-store.js";
import { SuperagentRunner, type SuperagentRunnerOptions } from "../superagent/superagent-runner.js";
import { ApprovalOverlay, PickerOverlay, type ApprovalAction } from "./overlays.js";
import {
  createEditorTheme,
  createMarkdownTheme,
  style,
} from "./theme.js";
import { WorkerStatusPanel } from "./worker-status-panel.js";

export interface ZimoTuiOptions {
  hostClient: HostRpcClient;
  makePrivilegedClient: () => HostRpcClient;
  loadedConfig: LoadedZimoConfig;
  workspace: string;
  startNew?: boolean;
  conversationId?: string;
  env?: NodeJS.ProcessEnv;
  terminal?: Terminal;
  /** Optional test/embedding overrides forwarded to SuperagentRunner. */
  runnerOverrides?: Partial<
    Pick<
      SuperagentRunnerOptions,
      "model" | "streamFn" | "getApiKey" | "contextWindow" | "dbPath" | "ccSwitchDbPath"
    >
  >;
}

const BODY_PADDING = 1;

const BUILTIN_SLASH_COMMANDS: readonly SlashCommand[] = [
  { name: "help", description: "Show commands and shortcuts" },
  { name: "model", description: "Switch active LLM model (opens picker)" },
  { name: "fork", description: "Fork conversation from latest or earlier turn" },
  { name: "sessions", description: "List & switch saved conversations" },
  { name: "resume", description: "Resume conversation by ID", argumentHint: "<id>" },
  { name: "new", description: "Start a fresh conversation", argumentHint: "[title]" },
  { name: "skills", description: "List discovered SKILL.md skills (opens picker)" },
  { name: "extensions", description: "List loaded extensions & errors" },
  { name: "mcp", description: "List synced MCP servers (redacted)" },
  { name: "plugins", description: "List synced CLI plugins" },
  { name: "prompt", description: "Show synced SYSTEM_PROMPT.md preview" },
  { name: "reload", description: "Reload skills & extensions from disk" },
  { name: "workers", description: "List local worker CLI availability" },
  { name: "tasks", description: "List recent tasks from Host SQLite", argumentHint: "[runId]" },
  { name: "status", description: "Query task status details", argumentHint: "[taskId]" },
  { name: "inbox", description: "Show recent L2 outbox events" },
  { name: "usage", description: "Show ACP token & cost summary" },
  { name: "memory", description: "Search SQLite memory (L1/L2)", argumentHint: "<query>" },
  { name: "brief", description: "Refresh & display L0 workspace memory brief" },
  { name: "context", description: "Show context window fill vs 0.6E / 0.95E" },
  { name: "compact", description: "Compact older turns into a checkpoint now" },
  { name: "approve", description: "Approve a frozen plan", argumentHint: "<approvalId> [msg]" },
  { name: "reject", description: "Reject a frozen plan", argumentHint: "<approvalId> [msg]" },
  { name: "cancel", description: "Cancel a running task", argumentHint: "<taskId>" },
  { name: "quit", description: "Exit Zimo TUI" },
];

export class ZimoTuiApp {
  readonly tui: TuiMainScreen;
  readonly terminal: Terminal;
  readonly superagent: SuperagentRunner;

  private readonly hostClient: HostRpcClient;
  private readonly makePrivilegedClient: () => HostRpcClient;
  private readonly workspace: string;
  private readonly mdTheme = createMarkdownTheme();
  private readonly headerBox: Box;
  private readonly headerText: Text;
  private readonly transcript: Container;
  private readonly workerPanel: WorkerStatusPanel;
  private readonly loaderContainer: Container;
  private readonly editor: Editor;
  private footerText = "";
  private pageHeight = 0;
  private pageSize = "";

  private activeLoader: Loader | null = null;
  private activeOverlay: OverlayHandle | null = null;
  private activeApprovalId: string | null = null;
  private readonly resolvedApprovalIds = new Set<string>();
  private tickTimer: NodeJS.Timeout | null = null;
  private inputUnsub: (() => void) | null = null;
  private busy = false;
  private closing = false;
  private resolveExit: (() => void) | null = null;
  private exitPromise: Promise<void>;

  constructor(options: ZimoTuiOptions) {
    this.hostClient = options.hostClient;
    this.makePrivilegedClient = options.makePrivilegedClient;
    this.workspace = path.resolve(options.workspace);
    this.terminal = options.terminal ?? new ProcessTerminal();
    this.tui = new TuiMainScreen(this.terminal, true);

    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });

    this.superagent = new SuperagentRunner({
      hostClient: options.hostClient,
      config: options.loadedConfig,
      zimoHome: options.loadedConfig.zimoHome,
      workspace: this.workspace,
      ...(options.startNew ? { startNew: true } : {}),
      ...(options.conversationId ? { conversationId: options.conversationId } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...options.runnerOverrides,
      onTextDelta: (delta) => {
        this.setStreamText(this.streamText + delta);
        this.assistantEnded = false;
      },
      onAssistantEnd: (text) => {
        // Pi emits this before tool execution, even when there were no text deltas.
        if (text) this.setStreamText(text);
        this.endSegment();
        this.assistantEnded = true;
      },
      onToolStart: (toolName, _args, id) => {
        this.endSegment();
        this.toolRow(id).setText(style.dim(style.cyan(`▸ ${toolName} …`)));
        this.tui.requestRender();
      },
      onToolEnd: (toolName, isError, durationMs, id) => {
        const dur =
          durationMs !== undefined ? ` (${(durationMs / 1000).toFixed(1)}s)` : "";
        const icon = isError ? style.red("✖") : style.green("✔");
        this.toolRow(id).setText(`${icon} ${style.gray(`${toolName}${dur}`)}`);
        this.tui.requestRender();
      },
      onL1Status: (_msg, workers) => {
        this.syncWorkerPanel(workers);
      },
      onActivityChange: (workers) => {
        this.syncWorkerPanel(workers);
      },
      onL2Event: (ev: StoredOutboxEvent) => {
        this.appendL2Card(ev);
      },
      onApprovalRequested: (approval: PendingApprovalInfo) => {
        this.syncWorkerPanel(this.superagent.getActiveWorkers());
        this.openApprovalOverlay(approval);
      },
      onCompaction: (result) => {
        this.appendSystemNotice(
          `[0.6E compact] ${result.compactedTurnCount} turns compacted (${result.remainingTurnCount} active kept, ${Math.round(result.fillRatioBefore * 100)}% → ${Math.round(result.fillRatioAfter * 100)}%)`,
        );
        this.updateChrome();
      },
    });

    this.headerBox = new Box(1, 0, style.bgAccent);
    this.headerText = new Text("", 0, 0);
    this.headerBox.addChild(this.headerText);

    this.transcript = new Container();
    this.workerPanel = new WorkerStatusPanel();
    this.loaderContainer = new Container();

    this.editor = new Editor(this.tui, createEditorTheme(), {
      paddingX: BODY_PADDING,
      autocompleteMaxVisible: 8,
    });
    this.editor.onSubmit = (rawText) => {
      void this.handleSubmit(rawText);
    };

    const history = new Container();
    history.addChild(this.headerBox);
    history.addChild(this.transcript);
    const bottom = new Container();
    bottom.addChild(this.workerPanel);
    bottom.addChild(this.loaderContainer);
    bottom.addChild(this.editor);
    bottom.addChild({
      render: (width) => [truncateToWidth(` ${this.footerText}`, width)],
      invalidate() {},
    });
    let bottomTop = 0;
    this.tui.addChild({
      invalidate: () => {
        history.invalidate();
        bottom.invalidate();
      },
      handleMouse: (event) => bottom.handleMouse({
        ...event,
        y: event.y - bottomTop,
        height: event.height - bottomTop,
      }),
      render: (width) => {
        const lines = history.render(width);
        const controls = bottom.render(width);
        const size = `${width}x${this.terminal.rows}`;
        if (this.pageSize !== size) {
          this.pageSize = size;
          this.pageHeight = 0;
        }
        // Native scrollback keeps its viewport origin when controls shrink.
        // Measure unpadded content so repeated expansions reuse the same gap.
        this.pageHeight = Math.max(this.pageHeight, this.terminal.rows, lines.length + controls.length);
        bottomTop = this.pageHeight - controls.length;
        const gap = bottomTop - lines.length;
        return [...lines, ...Array<string>(gap).fill(""), ...controls];
      },
    });
    this.tui.setFocus(this.editor);
  }

  private streamMd: Markdown | null = null;
  private streamText = "";
  private assistantEnded = false;
  private readonly toolRows = new Map<string, Text>();

  private setStreamText(text: string): void {
    if (!this.streamMd) {
      this.streamMd = new Markdown("", BODY_PADDING, 0, this.mdTheme);
      this.transcript.addChild(this.streamMd);
    }
    this.streamText = text;
    this.streamMd.setText(text);
    this.tui.requestRender();
  }

  private endSegment(): void {
    this.streamMd = null;
    this.streamText = "";
  }

  private toolRow(id: string): Text {
    let row = this.toolRows.get(id);
    if (!row) {
      row = new Text("", BODY_PADDING, 0);
      this.toolRows.set(id, row);
      this.transcript.addChild(row);
    }
    return row;
  }

  async start(): Promise<void> {
    await this.superagent.init();
    this.refreshAutocomplete();
    this.replayActiveTranscript();
    this.updateChrome();
    this.installInputListener();
    this.tui.start();
    this.tui.requestRender(true);
  }

  async waitForExit(): Promise<void> {
    await this.exitPromise;
  }

  async stop(): Promise<void> {
    if (this.closing) {
      return;
    }
    this.closing = true;
    this.stopWorkerTicker();
    this.stopLoader();
    this.closeOverlay();
    this.inputUnsub?.();
    this.inputUnsub = null;
    try {
      this.tui.stop();
    } catch {
      // Ignore terminal teardown errors on synthetic terminals.
    }
    try {
      await this.terminal.drainInput(200, 30);
    } catch {
      // Ignore drain errors.
    }
    this.superagent.close();
    this.resolveExit?.();
  }

  async handleSubmit(rawText: string): Promise<void> {
    const trimmed = rawText.trim();
    if (!trimmed) {
      return;
    }
    this.editor.addToHistory(trimmed);

    if (trimmed.startsWith("/")) {
      await this.handleSlashCommand(trimmed);
      return;
    }

    await this.sendUserPrompt(trimmed);
  }

  async sendUserPrompt(input: string): Promise<void> {
    if (this.busy) {
      this.appendSystemNotice("Agent is currently streaming — press Esc to abort first.");
      return;
    }

    this.busy = true;
    this.endSegment();
    this.toolRows.clear();
    this.assistantEnded = false;
    this.appendUserCard(input);
    this.startLoader("Thinking & coordinating workers...");
    this.updateChrome();

    try {
      const result = await this.superagent.sendMessage(input);
      this.stopLoader();

      if (!this.assistantEnded && result.finalText) {
        this.setStreamText(result.finalText);
      }
      if (result.errorMessage) {
        this.appendSystemNotice(style.red(`Error: ${result.errorMessage}`));
      }
      this.transcript.addChild(new Text("", 0, 0));

      if (result.waitingForApproval) {
        const a = result.waitingForApproval;
        this.openApprovalOverlay({
          approvalId: a.approvalId,
          taskId: a.taskId,
          planVersion: a.planVersion,
          planPath: a.planPath,
          summary: null,
          createdAt: new Date().toISOString(),
        });
      }
    } catch (err) {
      this.stopLoader();
      this.appendSystemNotice(
        style.red(`Runner error: ${err instanceof Error ? err.message : String(err)}`),
      );
    } finally {
      this.busy = false;
      this.updateChrome();
      this.tui.requestRender();
    }
  }

  async handleSlashCommand(trimmed: string): Promise<void> {
    const spaceIdx = trimmed.indexOf(" ");
    const cmd = (spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)).toLowerCase();
    const arg = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

    if (cmd === "quit" || cmd === "exit") {
      await this.stop();
      return;
    }

    if (cmd === "help") {
      this.appendSystemNotice(
        [
          "Commands:",
          "  /model [id]             Switch active model (picker or direct ID)",
          "  /fork                   Fork current conversation from latest or earlier turn",
          "  /sessions               List & switch saved conversations",
          "  /resume <id>            Resume conversation by ID",
          "  /new [title]            Start a fresh conversation",
          "  /skills                 List/activate SKILL.md skills (or /skill:<name>)",
          "  /extensions             List loaded extensions & load errors",
          "  /reload                 Reload skills & extensions from disk",
          "  /workers /tasks /status /inbox /usage /memory <q> /brief",
          "  /context /compact /approve <id> [msg] /reject <id> [msg] /cancel <taskId>",
          "Shortcuts: Ctrl+P model · Alt+F fork · Ctrl+S sessions · Ctrl+O approval · Esc abort · Ctrl+C quit",
        ].join("\n"),
      );
      return;
    }

    if (cmd === "model") {
      if (arg) {
        await this.applyModelSwitch(arg);
      } else {
        this.openModelPicker();
      }
      return;
    }

    if (cmd === "fork") {
      this.openForkPicker(arg || undefined);
      return;
    }

    if (cmd === "sessions") {
      this.openSessionPicker();
      return;
    }

    if (cmd === "resume") {
      if (!arg) {
        this.openSessionPicker();
        return;
      }
      try {
        this.superagent.resumeConversation(arg);
        this.replayActiveTranscript();
        this.appendSystemNotice(`Resumed conversation ${arg}`);
        this.updateChrome();
      } catch (err) {
        this.appendSystemNotice(style.red(err instanceof Error ? err.message : String(err)));
      }
      return;
    }

    if (cmd === "new") {
      const conv = this.superagent.startNewConversation(arg || undefined);
      this.replayActiveTranscript();
      this.appendSystemNotice(`Started new conversation ${conv.conversationId}`);
      this.updateChrome();
      return;
    }

    if (cmd === "skills") {
      this.openSkillsPicker();
      return;
    }

    if (cmd.startsWith("skill:")) {
      const skillName = cmd.slice("skill:".length);
      const skill = this.superagent.activateSkill(skillName);
      if (!skill) {
        this.appendSystemNotice(style.yellow(`Skill not found: ${skillName}`));
        return;
      }
      this.appendSystemNotice(`Activated skill: ${skill.name} (${skill.source})`);
      this.updateChrome();
      if (arg) {
        await this.sendUserPrompt(arg);
      }
      return;
    }

    if (cmd === "extensions") {
      const ext = this.superagent.getExtensions();
      const lines = [`Loaded extensions: ${ext.extensions.length} (errors: ${ext.errors.length})`];
      for (const e of ext.extensions) {
        lines.push(
          `  - ${e.name} [${e.source}] cmds=[${e.commands.join(",")}] tools=[${e.tools.join(",")}] hooks=[${e.hooks.join(",")}]`,
        );
      }
      for (const er of ext.errors) {
        lines.push(style.red(`  ! ${er.filePath}: ${er.error}`));
      }
      this.appendSystemNotice(lines.join("\n"));
      return;
    }

    if (cmd === "mcp") {
      const servers = this.superagent.getMcpServers();
      if (servers.length === 0) {
        this.appendSystemNotice("No synced MCP servers. Run `zimo init` to sync from CC Switch.");
      } else {
        this.appendSystemNotice(
          [
            `Synced MCP Servers (${servers.length}):`,
            ...servers.map(
              (s) =>
                `  - ${s.name} [${s.transport}] src=${s.source}${s.secretEnvKeys.length > 0 ? ` secrets=${s.secretEnvKeys.length}(env)` : ""}${s.description ? ` — ${s.description}` : ""}`,
            ),
          ].join("\n"),
        );
      }
      return;
    }

    if (cmd === "plugins") {
      const plugins = this.superagent.getSyncedPlugins();
      if (plugins.length === 0) {
        this.appendSystemNotice("No synced plugins. Run `zimo init` to sync from CC Switch.");
      } else {
        this.appendSystemNotice(
          [
            `Synced Plugins (${plugins.length}):`,
            ...plugins.map(
              (p) =>
                `  - ${p.name} [${p.source}] enabled=${String(p.enabled)}${p.version ? ` v${p.version}` : ""}${p.hasSkillsDir ? " (skills)" : ""}`,
            ),
          ].join("\n"),
        );
      }
      return;
    }

    if (cmd === "prompt") {
      const p = this.superagent.getUserSystemPrompt();
      if (!p) {
        this.appendSystemNotice("No synced SYSTEM_PROMPT.md configured.");
      } else {
        const preview = p.length > 1_200 ? `${p.slice(0, 1_200)}\n… (${p.length} chars total)` : p;
        this.appendSystemNotice(`Synced System Prompt:\n${preview}`);
      }
      return;
    }

    if (cmd === "reload") {
      const stats = await this.superagent.reload();
      this.refreshAutocomplete();
      this.updateChrome();
      this.appendSystemNotice(
        `Reloaded: ${stats.skills} skills, ${stats.extensions} extensions, ${stats.errors} errors`,
      );
      return;
    }

    if (cmd === "workers") {
      try {
        const { workers } = await this.hostClient.listWorkers();
        const lines = workers.map(
          (w) =>
            `  ${w.name.padEnd(7)} available=${String(w.available).padEnd(5)} transport=${w.transport.padEnd(10)} auth=${w.authStatus} ver=${w.version ?? "n/a"}`,
        );
        this.appendSystemNotice(`Workers:\n${lines.join("\n")}`);
      } catch (err) {
        this.appendSystemNotice(style.red(err instanceof Error ? err.message : String(err)));
      }
      return;
    }

    if (cmd === "tasks") {
      try {
        const res = await this.hostClient.queryTask(arg ? { runId: arg, limit: 20 } : { limit: 20 });
        const tasks = res.tasks ?? (res.task ? [res.task] : []);
        if (tasks.length === 0) {
          this.appendSystemNotice("No tasks recorded yet.");
        } else {
          this.appendSystemNotice(
            tasks
              .map((t) => `  ${t.taskId} [${t.status}] v${t.planVersion} ${t.goal.slice(0, 64)}`)
              .join("\n"),
          );
        }
      } catch (err) {
        this.appendSystemNotice(style.red(err instanceof Error ? err.message : String(err)));
      }
      return;
    }

    if (cmd === "status") {
      try {
        const res = await this.hostClient.queryTask(arg ? { taskId: arg } : {});
        this.appendSystemNotice(JSON.stringify(res, null, 2));
      } catch (err) {
        this.appendSystemNotice(style.red(err instanceof Error ? err.message : String(err)));
      }
      return;
    }

    if (cmd === "inbox") {
      const items = this.superagent.attentionGate.listRecentOutbox(undefined, 20);
      if (items.length === 0) {
        this.appendSystemNotice("Inbox empty.");
      } else {
        this.appendSystemNotice(
          items
            .map((i) => `  [${i.level}] ${i.delivered ? "read" : "new "} ${i.summary}`)
            .join("\n"),
        );
      }
      return;
    }

    if (cmd === "usage") {
      try {
        const s = await this.hostClient.usageSummary({ limit: 10 });
        this.appendSystemNotice(
          `Usage: runs=${s.totals.executions} in=${s.totals.inputTokens ?? "-"} out=${s.totals.outputTokens ?? "-"} cost=${s.totals.costUsd !== null ? `$${s.totals.costUsd.toFixed(4)}` : "-"}`,
        );
      } catch (err) {
        this.appendSystemNotice(style.red(err instanceof Error ? err.message : String(err)));
      }
      return;
    }

    if (cmd === "memory") {
      if (!arg) {
        this.appendSystemNotice("Usage: /memory <query>");
        return;
      }
      try {
        const res = await this.hostClient.memorySearch({
          query: arg,
          layer: "all",
          status: "active",
          workspace: this.workspace,
          limit: 8,
        });
        if (res.hits.length === 0) {
          this.appendSystemNotice("No memory hits.");
        } else {
          this.appendSystemNotice(
            res.hits.map((h) => `  [${h.layer}] ${h.id} ${h.title}: ${h.snippet}`).join("\n"),
          );
        }
      } catch (err) {
        this.appendSystemNotice(style.red(err instanceof Error ? err.message : String(err)));
      }
      return;
    }

    if (cmd === "brief") {
      const brief = await this.superagent.refreshMemoryBrief();
      this.appendSystemNotice(brief ? `L0 Brief:\n${brief}` : "No L0 memory brief recorded yet.");
      return;
    }

    if (cmd === "context") {
      const conv = this.superagent.getConversation();
      const fill = this.superagent.getContextStatus();
      const active = this.superagent.getActiveTurns().length;
      const total = this.superagent.store.getAllTurns(conv.conversationId, 2000).length;
      this.appendSystemNotice(
        `Session ${conv.conversationId} | turns=${active}/${total} | tokens=~${fill.usedTokens}/${fill.contextWindow} (${Math.round(fill.fillRatio * 100)}%) | gates=${Math.round(SOFT_COMPACT_RATIO * 100)}%/${Math.round(HARD_GUARD_RATIO * 100)}% | checkpoint=${conv.summaryCheckpoint ? "yes" : "no"}`,
      );
      return;
    }

    if (cmd === "compact") {
      const res = this.superagent.forceCompact();
      this.appendSystemNotice(
        res.compacted
          ? `Compacted ${res.compactedTurnCount} turns (${res.remainingTurnCount} active kept; ${Math.round(res.fillRatioBefore * 100)}% → ${Math.round(res.fillRatioAfter * 100)}%).`
          : `Nothing to compact (${res.remainingTurnCount} active turns, ${Math.round(res.fillRatioBefore * 100)}%).`,
      );
      this.updateChrome();
      return;
    }

    if (cmd === "approve" || cmd === "reject") {
      const parts = arg.split(/\s+/).filter(Boolean);
      const approvalId = parts[0];
      const comment = parts.slice(1).join(" ") || undefined;
      if (!approvalId) {
        const pending = this.superagent.getPendingApprovals();
        if (pending.length > 0) {
          this.openApprovalOverlay(pending[0]!);
        } else {
          this.appendSystemNotice(`Usage: /${cmd} <approvalId> [comment]`);
        }
        return;
      }
      await this.executePrivilegedDecision(
        approvalId,
        cmd === "approve" ? "APPROVED" : "REJECTED",
        comment,
        false,
      );
      return;
    }

    if (cmd === "cancel") {
      if (!arg) {
        this.appendSystemNotice("Usage: /cancel <taskId>");
        return;
      }
      try {
        const res = await this.hostClient.cancelTask({ taskId: arg });
        this.appendSystemNotice(`Cancel ${res.taskId}: cancelled=${String(res.cancelled)}, status=${res.status}`);
      } catch (err) {
        this.appendSystemNotice(style.red(err instanceof Error ? err.message : String(err)));
      }
      return;
    }

    // Check extension commands
    const extCmd = this.superagent
      .getExtensions()
      .commands.find((c) => c.name.toLowerCase() === cmd);
    if (extCmd) {
      try {
        await extCmd.execute(arg, {
          workspace: this.workspace,
          zimoHome: this.superagent.zimoHome,
          conversationId: this.superagent.getConversation().conversationId,
          write: (text) => this.appendSystemNotice(text),
          sendMessage: async (prompt) => {
            const res = await this.superagent.sendMessage(prompt);
            return res.finalText;
          },
          getSkills: () => this.superagent.getSkills(),
        });
      } catch (err) {
        this.appendSystemNotice(
          style.red(`Extension /${extCmd.name} error: ${err instanceof Error ? err.message : String(err)}`),
        );
      }
      return;
    }

    this.appendSystemNotice(style.yellow(`Unknown command: /${cmd}. Type /help for options.`));
  }

  openModelPicker(): void {
    const models = this.superagent.listModels();
    if (models.length === 0) {
      this.appendSystemNotice("No models found. Run `zimo init` to configure a provider.");
      return;
    }
    const items: SelectItem[] = models.map((m) => ({
      value: m.id,
      label: m.label,
      description: `${m.api ?? "default"}${m.contextWindow ? ` · ctx=${m.contextWindow}` : ""} · key=${m.apiKeyConfigured ? "ok" : "missing"}`,
    }));

    this.showPickerOverlay(
      new PickerOverlay({
        title: "Switch Model",
        subtitle: "Active session switches immediately (history preserved)",
        items,
        onSelect: (item) => {
          this.closeOverlay();
          const chosen = models.find((m) => m.id === item.value);
          void this.applyModelSwitch(chosen ?? item.value);
        },
        onCancel: () => this.closeOverlay(),
      }),
    );
  }

  openSessionPicker(): void {
    const sessions = this.superagent.listConversations(30);
    const currentId = this.superagent.getConversation().conversationId;
    const items: SelectItem[] = sessions.map((s) => ({
      value: s.conversationId,
      label: `${s.conversationId}${s.conversationId === currentId ? " *active*" : ""}`,
      description: `${s.title ?? "(untitled)"}${s.externalSource ? ` [imported:${s.externalSource}]` : ""}${s.parentConversationId ? ` · fork of ${s.parentConversationId.slice(0, 10)}` : ""} · ${s.updatedAt}`,
    }));

    this.showPickerOverlay(
      new PickerOverlay({
        title: "Switch Conversation",
        subtitle: `${sessions.length} saved conversation(s) for this workspace`,
        items,
        onSelect: (item) => {
          this.closeOverlay();
          try {
            this.superagent.resumeConversation(item.value);
            this.replayActiveTranscript();
            this.appendSystemNotice(`Switched to ${item.value}`);
            this.updateChrome();
          } catch (err) {
            this.appendSystemNotice(style.red(err instanceof Error ? err.message : String(err)));
          }
        },
        onCancel: () => this.closeOverlay(),
      }),
    );
  }

  openForkPicker(titleOverride?: string): void {
    const conv = this.superagent.getConversation();
    const userTurns = this.superagent.store.listUserTurns(conv.conversationId, 20);
    const items: SelectItem[] = [
      {
        value: "__latest__",
        label: "Fork from latest turn",
        description: "Branch full current conversation into a new thread",
      },
      ...userTurns
        .slice()
        .reverse()
        .map((t) => ({
          value: String(t.id),
          label: `Turn #${t.id}: ${t.content.replace(/\s+/g, " ").slice(0, 48)}`,
          description: t.createdAt,
        })),
    ];

    this.showPickerOverlay(
      new PickerOverlay({
        title: "Fork Conversation",
        subtitle: `Source: ${conv.conversationId} (original thread remains unchanged)`,
        items,
        onSelect: (item) => {
          this.closeOverlay();
          try {
            const atTurnId =
              item.value === "__latest__" ? undefined : Number.parseInt(item.value, 10);
            const forked = this.superagent.forkConversation({
              ...(atTurnId !== undefined && Number.isFinite(atTurnId) ? { atTurnId } : {}),
              ...(titleOverride ? { title: titleOverride } : {}),
            });
            this.replayActiveTranscript();
            this.appendSystemNotice(
              `Forked into ${forked.conversationId} (from ${conv.conversationId})`,
            );
            this.updateChrome();
          } catch (err) {
            this.appendSystemNotice(style.red(err instanceof Error ? err.message : String(err)));
          }
        },
        onCancel: () => this.closeOverlay(),
      }),
    );
  }

  openSkillsPicker(): void {
    const skills = this.superagent.getSkills();
    if (skills.length === 0) {
      this.appendSystemNotice(
        "No skills discovered. Place SKILL.md under `.zimo/skills/<name>/` or `~/.zimo/skills/<name>/`.",
      );
      return;
    }
    const activeNames = new Set(
      this.superagent.getActiveSkills().map((s) => s.name.toLowerCase()),
    );
    const items: SelectItem[] = skills.map((s) => {
      const isActive = activeNames.has(s.name.toLowerCase());
      return {
        value: s.name,
        label: `${isActive ? "● " : "○ "}${s.name} [${s.source}]`,
        description: s.description,
      };
    });

    this.showPickerOverlay(
      new PickerOverlay({
        title: "Skills (Toggle Active)",
        subtitle: "Active skills are injected into the Superagent prompt",
        items,
        onSelect: (item) => {
          this.closeOverlay();
          if (activeNames.has(item.value.toLowerCase())) {
            this.superagent.deactivateSkill(item.value);
            this.appendSystemNotice(`Deactivated skill: ${item.value}`);
          } else {
            this.superagent.activateSkill(item.value);
            this.appendSystemNotice(`Activated skill: ${item.value}`);
          }
          this.updateChrome();
        },
        onCancel: () => this.closeOverlay(),
      }),
    );
  }

  openApprovalOverlay(approval: PendingApprovalInfo): void {
    if (this.resolvedApprovalIds.has(approval.approvalId)) {
      return;
    }
    if (this.activeApprovalId === approval.approvalId && this.activeOverlay) {
      return;
    }
    this.closeOverlay();
    this.activeApprovalId = approval.approvalId;

    const overlay = new ApprovalOverlay({
      approval,
      onDecision: (action: ApprovalAction) => {
        this.closeOverlay();
        this.activeApprovalId = null;
        if (action === "dismiss") {
          this.appendSystemNotice(
            `Approval ${approval.approvalId} left pending. Press Ctrl+O or run /approve ${approval.approvalId}.`,
          );
          return;
        }
        const decision = action === "reject" ? "REJECTED" : "APPROVED";
        void this.executePrivilegedDecision(
          approval.approvalId,
          decision,
          undefined,
          action === "approve-continue",
        );
      },
    });
    this.activeOverlay = this.tui.showOverlay(overlay, {
      width: "85%",
      minWidth: 50,
      maxHeight: "85%",
      anchor: "center",
    });
    this.tui.requestRender();
  }

  async executePrivilegedDecision(
    approvalId: string,
    decision: "APPROVED" | "REJECTED",
    comment: string | undefined,
    autoContinue: boolean,
  ): Promise<void> {
    const privClient = this.makePrivilegedClient();
    try {
      const res = await privClient.decideApproval({
        approvalId,
        decision,
        decidedBy: "cli-user",
        ...(comment ? { comment } : {}),
      });
      this.resolvedApprovalIds.add(approvalId);
      this.superagent.markApprovalResolved(approvalId);
      this.syncWorkerPanel(this.superagent.getActiveWorkers());
      this.appendSystemNotice(
        `Approval ${res.approvalId}: ${res.status} (task ${res.taskId} → ${res.taskStatus})`,
      );
      if (autoContinue && res.status === "APPROVED") {
        await this.sendUserPrompt(
          `Plan approval ${res.approvalId} (v${res.planVersion}) has been APPROVED by the user. Please proceed with execution.`,
        );
      }
    } catch (err) {
      this.appendSystemNotice(
        style.red(`Approval error: ${err instanceof Error ? err.message : String(err)}`),
      );
    } finally {
      await privClient.close();
    }
  }

  private async applyModelSwitch(target: ModelCatalogEntry | string): Promise<void> {
    try {
      const switched = await this.superagent.switchModel(target, { persist: true });
      this.updateChrome();
      this.appendSystemNotice(
        `Switched model to ${switched.provider}/${switched.model} (ctx=${switched.contextWindow}${switched.persisted ? ", saved to config.json" : ""})`,
      );
    } catch (err) {
      this.appendSystemNotice(style.red(err instanceof Error ? err.message : String(err)));
    }
  }

  private showPickerOverlay(overlay: PickerOverlay): void {
    this.closeOverlay();
    this.activeOverlay = this.tui.showOverlay(overlay, {
      width: "80%",
      minWidth: 48,
      maxHeight: "75%",
      anchor: "center",
    });
    this.tui.requestRender();
  }

  private closeOverlay(): void {
    if (this.activeOverlay) {
      this.activeOverlay.hide();
      this.activeOverlay = null;
      this.activeApprovalId = null;
      this.tui.setFocus(this.editor);
      this.tui.requestRender();
    }
  }

  private installInputListener(): void {
    this.inputUnsub?.();
    this.inputUnsub = this.tui.addInputListener((data) => {
      if (matchesKey(data, "ctrl+p") || matchesKey(data, "alt+m")) {
        this.openModelPicker();
        return { consume: true };
      }
      if (matchesKey(data, "alt+f")) {
        this.openForkPicker();
        return { consume: true };
      }
      if (matchesKey(data, "ctrl+s") || matchesKey(data, "alt+s")) {
        this.openSessionPicker();
        return { consume: true };
      }
      if (matchesKey(data, "ctrl+o") || matchesKey(data, "alt+a")) {
        const pending = this.superagent.getPendingApprovals();
        if (pending.length > 0) {
          this.openApprovalOverlay(pending[0]!);
        } else {
          this.appendSystemNotice("No pending approvals.");
        }
        return { consume: true };
      }
      if (matchesKey(data, "escape") && !this.tui.hasOverlay() && this.busy) {
        this.superagent.abort();
        this.appendSystemNotice(style.yellow("Aborting current turn..."));
        return { consume: true };
      }
      if (matchesKey(data, "ctrl+c")) {
        if (this.tui.hasOverlay()) {
          return undefined;
        }
        if (this.busy) {
          this.superagent.abort();
          this.appendSystemNotice(style.yellow("Aborting current turn..."));
          return { consume: true };
        }
        void this.stop();
        return { consume: true };
      }
      return undefined;
    });
  }

  private refreshAutocomplete(): void {
    const extCommands: SlashCommand[] = this.superagent
      .getExtensions()
      .commands.map((c) => ({
        name: c.name,
        description: c.description,
        ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}),
      }));
    const skillCommands: SlashCommand[] = this.superagent
      .getSkills()
      .map((s) => ({
        name: `skill:${s.name}`,
        description: `[skill] ${s.description}`,
      }));

    this.editor.setAutocompleteProvider(
      new CombinedAutocompleteProvider(
        [...BUILTIN_SLASH_COMMANDS, ...skillCommands, ...extCommands],
        this.workspace,
      ),
    );
  }

  private replayActiveTranscript(): void {
    this.pageHeight = 0;
    this.transcript.clear();
    const turns = this.superagent.getActiveTurns();
    const conv = this.superagent.getConversation();

    if (conv.summaryCheckpoint) {
      this.appendSystemNotice(
        style.dim(`[Compaction checkpoint active]\n${conv.summaryCheckpoint.slice(0, 300)}${conv.summaryCheckpoint.length > 300 ? "…" : ""}`),
      );
    }

    if (turns.length === 0) {
      this.appendSystemNotice(
        "Ready. Ask Zimo to plan, build, review, or research. Type / for commands or @ for files.",
      );
      return;
    }

    for (const turn of turns) {
      this.renderStoredTurn(turn);
    }
    this.tui.requestRender();
  }

  private renderStoredTurn(turn: StoredTurn): void {
    if (turn.role === "user") {
      this.appendUserCard(turn.content);
    } else if (turn.role === "assistant" && turn.content.trim()) {
      this.transcript.addChild(new Markdown(turn.content, BODY_PADDING, 0, this.mdTheme));
      this.transcript.addChild(new Text("", 0, 0));
    }
  }

  private appendUserCard(text: string): void {
    const box = new Box(BODY_PADDING, 0, style.bgSubtle);
    box.addChild(new Text(style.bold(style.cyan("you ›")), 0, 0));
    box.addChild(new Text(text, 0, 0));
    this.transcript.addChild(box);
    this.transcript.addChild(new Text("", 0, 0));
    this.tui.requestRender();
  }

  private appendL2Card(ev: StoredOutboxEvent): void {
    const box = new Box(BODY_PADDING, 0, style.bgWarn);
    box.addChild(new Text(style.bold(style.brightYellow("[L2]")), 0, 0));
    box.addChild(new Text(ev.summary, 0, 0));
    this.transcript.addChild(box);
    this.tui.requestRender();
  }

  private appendSystemNotice(text: string): void {
    this.transcript.addChild(new Text(style.gray(text), BODY_PADDING, 0));
    this.transcript.addChild(new Text("", 0, 0));
    this.tui.requestRender();
  }

  private startLoader(message: string): void {
    this.stopLoader();
    this.activeLoader = new Loader(
      this.tui,
      (s) => style.brightCyan(s),
      (s) => style.gray(s),
      message,
    );
    this.loaderContainer.addChild(this.activeLoader);
    this.activeLoader.start();
  }

  private stopLoader(): void {
    if (this.activeLoader) {
      this.activeLoader.stop();
      this.loaderContainer.clear();
      this.activeLoader = null;
    }
  }

  private syncWorkerPanel(workers: readonly ActiveWorkerSnapshot[]): void {
    this.workerPanel.setState(workers, this.superagent.getPendingApprovals());
    if (workers.length > 0 && !this.tickTimer) {
      this.tickTimer = setInterval(() => {
        this.workerPanel.setState(
          this.superagent.getActiveWorkers(),
          this.superagent.getPendingApprovals(),
        );
        this.updateChrome();
        this.tui.requestRender();
      }, 500);
      this.tickTimer.unref?.();
    } else if (workers.length === 0 && this.tickTimer) {
      this.stopWorkerTicker();
    }
    this.updateChrome();
    this.tui.requestRender();
  }

  private stopWorkerTicker(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private updateChrome(): void {
    const conv = this.superagent.getConversation();
    const model = this.superagent.getModelInfo();
    const fill = this.superagent.getContextStatus();
    const activeWorkers = this.superagent.getActiveWorkers().length;
    const pendingApprovals = this.superagent.getPendingApprovals().length;
    const skillsCount = this.superagent.getSkills().length;
    const activeSkillsCount = this.superagent.getActiveSkills().length;
    const extCount = this.superagent.getExtensions().extensions.length;
    const mcpCount = this.superagent.getMcpServers().length;
    const pluginCount = this.superagent.getSyncedPlugins().length;
    const extraBadges = [
      mcpCount > 0 ? `mcp:${mcpCount}` : "",
      pluginCount > 0 ? `plugins:${pluginCount}` : "",
    ]
      .filter(Boolean)
      .join("  ");
    const forkTag = conv.parentConversationId
      ? ` (fork of ${conv.parentConversationId.slice(0, 10)})`
      : "";

    this.headerText.setText(
      `${style.bold("Zimo Superagent")}  ${style.gray(this.workspace)}  ·  ${style.brightCyan(`${model.provider}/${model.model}`)}  ·  ${style.dim(`${conv.conversationId}${forkTag}`)}  ·  ${style.green("memory:on")}  ·  skills:${activeSkillsCount}/${skillsCount}  ext:${extCount}${extraBadges ? `  ${extraBadges}` : ""}`,
    );

    const fillPct = Math.round(fill.fillRatio * 100);
    const fillLabel = fill.shouldHardTrim
      ? style.red(`ctx:${fillPct}%`)
      : fill.shouldSoftCompact
        ? style.yellow(`ctx:${fillPct}%`)
        : `ctx:${fillPct}%`;

    const footerRaw = style.dim(
      `${model.provider}/${model.model} │ ${fillLabel} (0.6E) │ workers:${activeWorkers}${pendingApprovals > 0 ? style.brightYellow(` │ approvals:${pendingApprovals}`) : ""} │ Ctrl+P model · Alt+F fork · Ctrl+S sessions · Ctrl+O approve · Esc abort`,
    );
    this.footerText = footerRaw;
  }
}

export async function runZimoTui(options: ZimoTuiOptions): Promise<number> {
  const app = new ZimoTuiApp(options);
  try {
    await app.start();
    await app.waitForExit();
    return 0;
  } finally {
    await app.stop();
  }
}
