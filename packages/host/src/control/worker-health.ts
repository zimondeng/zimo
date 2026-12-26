import type { WorkerName } from "@zimo/protocol";

export interface QuotaCooldownDetection {
  retryAfterMs: number;
  cooldownUntilMs: number;
  cooldownUntilIso: string;
  reason: string;
}

export interface ActiveWorkerCooldown {
  model?: string;
  worker: WorkerName;
  cooldownUntilMs: number;
  cooldownUntilIso: string;
  reason: string;
}

const MIN_COOLDOWN_MS = 10_000;
const DEFAULT_COOLDOWN_MS = 120_000;
const MAX_COOLDOWN_MS = 30 * 60_000;
const MAX_UTC_CLOCK_DELTA_MS = 6 * 60 * 60_000;

const QUOTA_SIGNAL_RE =
  /usage_limit_reached|usage limit|quota exceeded|insufficient_quota|rate limit|too many requests|status 429|rejected \(429\)|cooling down/i;

function clampCooldownMs(ms: number): number {
  return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(ms)));
}

function parseRetryAfterMs(text: string, nowMs: number): number {
  const retryAfterMatch =
    /retry after\s+(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i.exec(text);
  if (retryAfterMatch && (retryAfterMatch[1] || retryAfterMatch[2])) {
    const mins = Number(retryAfterMatch[1] ?? "0");
    const secs = Number(retryAfterMatch[2] ?? "0");
    const parsedMs = (mins * 60 + secs) * 1_000;
    if (parsedMs > 0) {
      return clampCooldownMs(parsedMs);
    }
  }

  const utcMatch = /until\s+(\d{1,2}):(\d{2}):(\d{2})\s*UTC/i.exec(text);
  if (utcMatch) {
    const hours = Number(utcMatch[1]);
    const minutes = Number(utcMatch[2]);
    const seconds = Number(utcMatch[3]);
    if (
      hours >= 0 &&
      hours <= 23 &&
      minutes >= 0 &&
      minutes <= 59 &&
      seconds >= 0 &&
      seconds <= 59
    ) {
      const now = new Date(nowMs);
      let targetMs = Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate(),
        hours,
        minutes,
        seconds,
      );
      if (targetMs < nowMs) {
        targetMs += 24 * 60 * 60_000;
      }
      const deltaMs = targetMs - nowMs;
      if (deltaMs > 0 && deltaMs <= MAX_UTC_CLOCK_DELTA_MS) {
        return clampCooldownMs(deltaMs);
      }
    }
  }

  return DEFAULT_COOLDOWN_MS;
}

function sanitizeCooldownReason(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
}

/**
 * Detects upstream quota / 429 cooldown errors and computes a bounded cooldown
 * window so Host can fail fast without consuming approvals and steer retries
 * toward healthy workers.
 */
export function detectQuotaCooldown(
  errorText: string | null | undefined,
  nowMs = Date.now(),
): QuotaCooldownDetection | null {
  if (!errorText || !QUOTA_SIGNAL_RE.test(errorText)) {
    return null;
  }
  const retryAfterMs = parseRetryAfterMs(errorText, nowMs);
  const cooldownUntilMs = nowMs + retryAfterMs;
  return {
    retryAfterMs,
    cooldownUntilMs,
    cooldownUntilIso: new Date(cooldownUntilMs).toISOString(),
    reason: sanitizeCooldownReason(errorText),
  };
}

export class WorkerCooldownTracker {
  private readonly cooldowns = new Map<string, ActiveWorkerCooldown>();

  recordFailure(
    worker: WorkerName,
    errorText: string | null | undefined,
    nowMs = Date.now(),
    model?: string,
  ): ActiveWorkerCooldown | null {
    const detected = detectQuotaCooldown(errorText, nowMs);
    if (!detected) {
      return null;
    }
    const entry: ActiveWorkerCooldown = {
      worker,
      model,
      cooldownUntilMs: detected.cooldownUntilMs,
      cooldownUntilIso: detected.cooldownUntilIso,
      reason: detected.reason,
    };
    this.cooldowns.set(worker + ":" + (model ?? ""), entry);
    return entry;
  }

  recordSuccess(worker: WorkerName, model?: string): void {
    this.cooldowns.delete(worker + ":" + (model ?? ""));
  }

  getActiveCooldown(
    worker: WorkerName,
    nowMs = Date.now(),
    model?: string,
  ): ActiveWorkerCooldown | null {
    const key = worker + ":" + (model ?? "");
    const entry = this.cooldowns.get(key);
    if (!entry) {
      return null;
    }
    if (nowMs >= entry.cooldownUntilMs) {
      this.cooldowns.delete(key);
      return null;
    }
    return entry;
  }

  listActiveCooldowns(nowMs = Date.now()): ActiveWorkerCooldown[] {
    const active: ActiveWorkerCooldown[] = [];
    for (const { worker, model } of this.cooldowns.values()) {
      const entry = this.getActiveCooldown(worker, nowMs, model);
      if (entry) {
        active.push(entry);
      }
    }
    return active;
  }
}
