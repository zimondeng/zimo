import type { StoredTurn, SuperagentSessionStore } from "./session-store.js";

/** Soft compaction threshold (MiniMax Bunny 0.6E rule). */
export const SOFT_COMPACT_RATIO = 0.6;
/** Hard trim guard threshold. */
export const HARD_GUARD_RATIO = 0.95;
/** Number of newest turns kept verbatim after compaction. */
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

export function estimateContextFill(input: {
  systemPromptTokens: number;
  checkpointTokens: number;
  turns: readonly StoredTurn[];
  lastReportedInputTokens?: number | null;
  contextWindow: number;
}): ContextFillStatus {
  const safeWindow = Math.max(1_024, Math.round(input.contextWindow));
  const turnTokens = input.turns.reduce((acc, t) => acc + t.estTokens, 0);
  const estimated = Math.max(
    0,
    input.systemPromptTokens + input.checkpointTokens + turnTokens,
  );
  const reported =
    input.lastReportedInputTokens && input.lastReportedInputTokens > 0
      ? input.lastReportedInputTokens
      : 0;
  const usedTokens = Math.max(estimated, reported);
  const fillRatio = usedTokens / safeWindow;
  return {
    usedTokens,
    contextWindow: safeWindow,
    fillRatio,
    shouldSoftCompact: fillRatio >= SOFT_COMPACT_RATIO,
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
    if (!content) {
      continue;
    }
    for (const id of extractMatches(
      content,
      /\b(?:run|task|disp|appr|sess)_[a-f0-9]{6,}\b/gi,
    )) {
      refs.add(id);
    }
    for (const p of extractMatches(
      content,
      /(?:packages|docs|fixtures)\/[A-Za-z0-9._/-]+/g,
    )) {
      refs.add(p);
    }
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
    sections.push(`Referenced IDs/Paths: ${Array.from(refs).slice(-20).join(", ")}`);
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
    keepRecentTurns?: number;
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
  const keepRecent = Math.max(0, options.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS);
  const checkpointTokens = conv.summaryCheckpoint
    ? estimateTextTokens(conv.summaryCheckpoint)
    : 0;

  const before = estimateContextFill({
    systemPromptTokens: options.systemPromptTokens,
    checkpointTokens,
    turns: activeTurns,
    ...(options.lastReportedInputTokens !== undefined
      ? { lastReportedInputTokens: options.lastReportedInputTokens }
      : {}),
    contextWindow: options.contextWindow,
  });

  if (
    (!options.force && !before.shouldSoftCompact) ||
    activeTurns.length <= (options.force ? Math.min(2, keepRecent) : keepRecent)
  ) {
    return {
      compacted: false,
      compactedTurnCount: 0,
      remainingTurnCount: activeTurns.length,
      checkpoint: conv.summaryCheckpoint,
      fillRatioBefore: before.fillRatio,
      fillRatioAfter: before.fillRatio,
    };
  }

  const effectiveKeep = options.force
    ? Math.min(keepRecent, Math.max(0, activeTurns.length - 1))
    : keepRecent;
  const splitIndex = activeTurns.length - effectiveKeep;
  if (splitIndex <= 0) {
    return {
      compacted: false,
      compactedTurnCount: 0,
      remainingTurnCount: activeTurns.length,
      checkpoint: conv.summaryCheckpoint,
      fillRatioBefore: before.fillRatio,
      fillRatioAfter: before.fillRatio,
    };
  }

  const evicted = activeTurns.slice(0, splitIndex);
  const retained = activeTurns.slice(splitIndex);
  const beforeTurnId = evicted[evicted.length - 1]!.id;
  const checkpoint = buildCompactionCheckpoint(conv.summaryCheckpoint, evicted);

  store.saveCheckpoint(conversationId, checkpoint, beforeTurnId);

  const after = estimateContextFill({
    systemPromptTokens: options.systemPromptTokens,
    checkpointTokens: estimateTextTokens(checkpoint),
    turns: retained,
    contextWindow: options.contextWindow,
  });

  return {
    compacted: true,
    compactedTurnCount: evicted.length,
    remainingTurnCount: retained.length,
    checkpoint,
    fillRatioBefore: before.fillRatio,
    fillRatioAfter: after.fillRatio,
  };
}
