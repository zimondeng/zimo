import type { StoredTurn, SuperagentSessionStore } from "./session-store.js";

/** Soft compaction threshold (MiniMax Bunny 0.6E rule). */
export const SOFT_COMPACT_RATIO = 0.6;
/** Hard trim guard threshold. */
export const HARD_GUARD_RATIO = 0.95;
export const TARGET_POST_COMPACT_RATIO = 0.35;
/** Legacy export. Automatic retention now follows group boundaries and token budget. */
export const DEFAULT_KEEP_RECENT_TURNS = 6;
const MAX_CHECKPOINT_CHARS = 3_200;

export interface ContextFillStatus {
  usedTokens: number;
  contextWindow: number;
  fillRatio: number;
  shouldSoftCompact: boolean;
  shouldHardTrim: boolean;
}

export interface CompactionResult {
  compacted: boolean;
  compactedTurnCount: number;
  remainingTurnCount: number;
  checkpoint: string | null;
  fillRatioBefore: number;
  fillRatioAfter: number;
}

/**
 * Conservative token estimator: CJK runes ~1.5 tokens/char, ASCII/other ~0.28 tokens/char.
 */
export function estimateTextTokens(text: string): number {
  if (!text) {
    return 0;
  }
  let cjkCount = 0;
  let otherCount = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjkCount += 1;
    } else {
      otherCount += 1;
    }
  }
  return Math.max(1, Math.ceil(cjkCount * 1.5 + otherCount * 0.28));
}

export function extractReportedInputTokens(message: {
  usage?: { input?: number; cacheRead?: number; cacheWrite?: number };
}): number | null {
  const usage = message?.usage;
  const total = (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
  return Number.isFinite(total) && total > 0 ? total : null;
}

export function restoreLastReportedInputTokens(turns: readonly StoredTurn[]): number | null {
  return restoreReportedInput(turns)?.tokens ?? null;
}

export interface ReportedInput {
  tokens: number;
  assistantTurnId: number;
}

export function restoreReportedInput(turns: readonly StoredTurn[], afterTurnId = 0): ReportedInput | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    if (turn.id <= afterTurnId) break;
    if (turn.role !== "assistant") continue;
    try {
      const tokens = extractReportedInputTokens(JSON.parse(turn.messageJson));
      if (tokens !== null) return { tokens, assistantTurnId: turn.id };
    } catch {
      // Older imports may lack a valid usage record.
    }
  }
  return null;
}

export function estimateMessageTokens(message: { content?: unknown }): number {
  if (typeof message.content === "string") return estimateTextTokens(message.content);
  if (!Array.isArray(message.content)) return 0;
  return message.content.reduce((sum, block) => {
    if (block?.type === "toolCall") {
      return sum + estimateTextTokens(block.name) + estimateTextTokens(JSON.stringify(block.arguments ?? {}));
    }
    return sum + estimateTextTokens(block?.thinking ?? block?.text ?? "");
  }, 0);
}

export function estimateTurnTokens(turn: StoredTurn): number {
  const stored = Math.max(turn.estTokens, estimateTextTokens(turn.content));
  try {
    return Math.max(stored, estimateMessageTokens(JSON.parse(turn.messageJson)));
  } catch {
    return stored;
  }
}

export function estimateToolsTokens(tools: readonly {
  name: string; description: string; parameters: unknown;
}[]): number {
  return tools.reduce((sum, { name, description, parameters }) =>
    sum + estimateTextTokens(JSON.stringify({ name, description, parameters })), 0);
}

export function estimateContextFill(input: {
  softCompactRatio?: number;
  toolsTokens?: number;
  pendingInputTokens?: number;
  systemPromptTokens: number;
  checkpointTokens: number;
  turns: readonly StoredTurn[];
  lastReportedInputTokens?: number | null;
  reportedAssistantTurnId?: number;
  contextWindow: number;
}): ContextFillStatus {
  const safeWindow = Math.max(1_024, Math.round(input.contextWindow));
  let turnTokens = 0;
  let addedTokens = 0;
  for (const turn of input.turns) {
    const tokens = estimateTurnTokens(turn);
    turnTokens += tokens;
    // Usage covers the request up to, but excluding, this assistant reply.
    if (input.reportedAssistantTurnId !== undefined && turn.id >= input.reportedAssistantTurnId) {
      addedTokens += tokens;
    }
  }
  const estimated = Math.max(
    0,
    input.systemPromptTokens + input.checkpointTokens + (input.toolsTokens ?? 0) + turnTokens,
  );
  const reported =
    input.lastReportedInputTokens && input.lastReportedInputTokens > 0
      ? input.lastReportedInputTokens + addedTokens
      : 0;
  const usedTokens = Math.max(estimated, reported) + (input.pendingInputTokens ?? 0);
  const fillRatio = usedTokens / safeWindow;
  return {
    usedTokens,
    contextWindow: safeWindow,
    fillRatio,
    shouldSoftCompact: fillRatio >= (input.softCompactRatio ?? SOFT_COMPACT_RATIO),
    shouldHardTrim: fillRatio >= HARD_GUARD_RATIO,
  };
}

function truncateLine(text: string, maxLen: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) {
    return single;
  }
  return `${single.slice(0, Math.max(0, maxLen - 1))}…`;
}

function extractMatches(text: string, pattern: RegExp): string[] {
  const found = new Set<string>();
  const matches = text.match(pattern);
  if (matches) {
    for (const m of matches) {
      found.add(m);
    }
  }
  return Array.from(found);
}

/**
 * Deterministic structured checkpoint builder for 0.6E soft compaction.
 * Preserves prior highlights, user goals/decisions, task/approval IDs, and
 * reminds the Superagent that verbatim history stays immutable in SQLite.
 */
export function buildCompactionCheckpoint(
  existingCheckpoint: string | null,
  evictedTurns: readonly StoredTurn[],
): string {
  const userPoints: string[] = [];
  const assistantPoints: string[] = [];
  const refs = new Set<string>();

  for (const turn of evictedTurns) {
    const content = turn.content.trim();
    const references = turn.role === "assistant"
      ? content + " " + turn.messageJson.replaceAll("\\\\", "/")
      : content;
    for (const id of extractMatches(
      references,
      /\b(?:run|task|disp|apr|appr|sess|call)_[\w-]+\b/gi,
    )) {
      refs.add(id);
    }
    for (const p of extractMatches(
      references,
      /(?<![\w.-])(?:[A-Za-z]:|[\w.-]+)?\/[A-Za-z0-9._/-]+/g,
    )) {
      refs.add(p);
    }
    if (!content) continue;
    if (turn.role === "user") {
      userPoints.push(`- ${truncateLine(content, 160)}`);
    } else if (turn.role === "assistant") {
      assistantPoints.push(`- ${truncateLine(content, 140)}`);
    }
  }

  const sections: string[] = [];
  if (existingCheckpoint?.trim()) {
    const cleanedPrior = existingCheckpoint
      .replace(/\n*Note: Full verbatim history.*$/s, "")
      .trim();
    if (cleanedPrior) {
      sections.push(`Prior Summary:\n${truncateLine(cleanedPrior, 1_100)}`);
    }
  }
  if (userPoints.length > 0) {
    sections.push(
      `Earlier User Goals & Decisions (${evictedTurns.length} turns compacted):\n${userPoints.slice(-10).join("\n")}`,
    );
  }
  if (assistantPoints.length > 0) {
    sections.push(`Earlier Outcomes:\n${assistantPoints.slice(-8).join("\n")}`);
  }
  if (refs.size > 0) {
    sections.unshift(`Referenced IDs/Paths: ${Array.from(refs).slice(-20).join(", ")}`);
  }
  sections.push(
    "Note: Full verbatim history is preserved in SQLite; use memory_search / memory_read if exact details are needed.",
  );

  const combined = sections.join("\n\n");
  if (combined.length <= MAX_CHECKPOINT_CHARS) {
    return combined;
  }
  const footer =
    "\n\nNote: Full verbatim history is preserved in SQLite; use memory_search / memory_read if exact details are needed.";
  return `${combined.slice(0, MAX_CHECKPOINT_CHARS - footer.length - 1)}…${footer}`;
}

export function compactConversationIfNeeded(
  store: SuperagentSessionStore,
  conversationId: string,
  options: {
    systemPromptTokens: number;
    contextWindow: number;
    lastReportedInputTokens?: number | null;
    reportedAssistantTurnId?: number;
    softCompactRatio?: number;
    turnNumber?: number;
    lastCompactTurn?: number;
    keepRecentTurns?: number;
    toolsTokens?: number;
    pendingInputTokens?: number;
    force?: boolean;
  },
): CompactionResult {
  const conv = store.getConversation(conversationId);
  if (!conv) {
    return {
      compacted: false,
      compactedTurnCount: 0,
      remainingTurnCount: 0,
      checkpoint: null,
      fillRatioBefore: 0,
      fillRatioAfter: 0,
    };
  }

  const activeTurns = store.getActiveTurns(conversationId);
  const before = estimateContextFill({
    ...options,
    checkpointTokens: estimateTextTokens(conv.summaryCheckpoint ?? ""),
    turns: activeTurns,
  });

  // Keep a user and its response together. Within a tool loop only split
  // after the entire batch of results has arrived.
  const starts: number[] = [];
  for (const [index, turn] of activeTurns.entries()) {
    if (index === 0 || turn.role === "user" ||
        (turn.role === "assistant" && activeTurns[index - 1]?.role === "toolResult")) {
      starts.push(index);
    }
  }
  const unchanged = (): CompactionResult => ({
    compacted: false,
    compactedTurnCount: 0,
    remainingTurnCount: activeTurns.length,
    checkpoint: conv.summaryCheckpoint,
    fillRatioBefore: before.fillRatio,
    fillRatioAfter: before.fillRatio,
  });
  if (!options.force && before.fillRatio < 0.8 && options.turnNumber != null &&
      options.lastCompactTurn != null && options.turnNumber - options.lastCompactTurn < 3) return unchanged();
  if ((!options.force && !before.shouldSoftCompact) || starts.length < 2) {
    return unchanged();
  }

  let splitIndex = starts.at(-1)!;

  const checkpointAt = (index: number) =>
    buildCompactionCheckpoint(conv.summaryCheckpoint, activeTurns.slice(0, index));
  const fillAfter = (index: number, checkpoint: string) => estimateContextFill({
    ...options,
    lastReportedInputTokens: null,
    checkpointTokens: estimateTextTokens(checkpoint),
    turns: activeTurns.slice(index),
  });
  // Keep at least the latest complete exchange (two messages), never split a tool batch.
  for (let i = starts.length - 2; i > 0; i--) {
    const candidate = starts[i]!;
    if (options.keepRecentTurns != null && activeTurns.length - candidate > options.keepRecentTurns) break;
    if (fillAfter(candidate, checkpointAt(candidate)).fillRatio > TARGET_POST_COMPACT_RATIO) break;
    splitIndex = candidate;
  }
  const beforeTurnId = activeTurns[splitIndex - 1]!.id;
  const checkpoint = checkpointAt(splitIndex);

  const after = fillAfter(splitIndex, checkpoint);
  if (after.fillRatio >= 1) return unchanged();
  store.saveCheckpoint(conversationId, checkpoint, beforeTurnId);

  return {
    compacted: true,
    compactedTurnCount: splitIndex,
    remainingTurnCount: activeTurns.length - splitIndex,
    checkpoint,
    fillRatioBefore: before.fillRatio,
    fillRatioAfter: after.fillRatio,
  };
}
