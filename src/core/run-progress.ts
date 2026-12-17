/**
 * Shared "still running" progress policy for the text-only IM channels
 * (微信 iLink / 微信客服).
 *
 * Typing already tells the user the bot is working, so these lines exist only
 * for runs long enough that silence looks like a hang. Hence: fire late, twice
 * at most, and only when the run produced a *new* tool call since the previous
 * line — a run that is merely slow to answer stays quiet.
 */

/** Thresholds (ms) used when a channel has no explicit progress setting. */
export const DEFAULT_PROGRESS_DELAYS_MS: readonly number[] = [60_000, 180_000];

/** Hard cap on "still running" lines per run. */
export const MAX_PROGRESS_MESSAGES = 2;

/**
 * Text sent at a threshold. Deliberately short: the tool counter was dropped
 * because it reads as "nothing is happening" right when it matters least.
 */
export function formatStillRunning(seconds: number): string {
  return `⏳ 仍在执行（已 ${seconds}s）`;
}

/**
 * Per-run gate for progress lines.
 *
 * `allow()` is called at each threshold with the current tool count and only
 * returns true when that count grew since the last emitted line, so a stalled
 * run cannot fill the chat with regular heartbeats.
 */
export class RunProgressGate {
  private lastTools = 0;

  allow(tools: number): boolean {
    if (tools <= this.lastTools) return false;
    this.lastTools = tools;
    return true;
  }
}

/**
 * Resolve the effective thresholds from a channel config.
 *
 * `enabled: false` silences progress; a missing list falls back to the
 * defaults so a half-written config never disables the lines by accident.
 */
export function resolveProgressDelays(
  config: { enabled: boolean; delaysMs: readonly number[] } | undefined,
): readonly number[] {
  if (config === undefined) return DEFAULT_PROGRESS_DELAYS_MS;
  if (!config.enabled) return [];
  return config.delaysMs.length > 0 ? config.delaysMs : DEFAULT_PROGRESS_DELAYS_MS;
}

/**
 * Normalise an operator-supplied threshold list.
 *
 * Values are floored to whole milliseconds, sorted ascending and capped at
 * {@link MAX_PROGRESS_MESSAGES}; `undefined` means "not configured".
 */
export function normalizeProgressDelays(
  input: unknown,
  field = 'progress.delaysMs',
): number[] | undefined {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input)) {
    throw new Error(`${field} must be an array of milliseconds`);
  }
  const delays: number[] = [];
  for (const entry of input) {
    const ms = typeof entry === 'number' ? entry : Number(entry);
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error(`${field} must contain non-negative milliseconds`);
    }
    delays.push(Math.floor(ms));
  }
  return delays.sort((a, b) => a - b).slice(0, MAX_PROGRESS_MESSAGES);
}
