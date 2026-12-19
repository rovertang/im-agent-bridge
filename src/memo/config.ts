import { isAbsolute } from 'node:path';

/** Trigger accepted at the start of a message when a profile leaves it unset. */
export const DEFAULT_MEMO_TRIGGER = '随手记';

/**
 * Prefix-routed quick notes ("随手记").
 *
 * One message whose text starts with {@link MemoConfig.trigger} is written to
 * a daily Markdown file **before** the agent sees it: no model call, no
 * summary, no reply beyond a one-line acknowledgement. This is deliberately
 * separate from the Ideas flow, which is meant to be distilled and confirmed.
 *
 * The block is opt-in per profile: an absent `memo` block means the profile
 * keeps its current behaviour.
 */
export interface MemoConfig {
  /** Master switch. A present block with no explicit value counts as on. */
  enabled: boolean;
  /** Leading word(s) that route a message to the memo writer. */
  trigger: string;
  /** Absolute root of the daily-note tree (`<dir>/YYYY/MMDD.md`). */
  dir: string;
  /** IANA time zone used to pick the day file and print the entry time. */
  timezone: string;
  /** Send the one-line acknowledgement (`✓ 09:47`) after a note is saved. */
  ack: boolean;
}

const MAX_TRIGGER_LENGTH = 20;

function stringOr(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed === '' ? fallback : trimmed;
}

function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** True when `zone` is an IANA time zone this runtime understands. */
export function isValidTimeZone(zone: string): boolean {
  if (zone.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function normalizeMemo(input: unknown): MemoConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('memo must be an object');
  }
  const raw = input as Record<string, unknown>;

  const trigger = stringOr(raw.trigger, DEFAULT_MEMO_TRIGGER);
  if (trigger.length > MAX_TRIGGER_LENGTH) {
    throw new Error(`memo.trigger must be at most ${MAX_TRIGGER_LENGTH} characters`);
  }
  if (trigger.startsWith('/') || /\s/.test(trigger)) {
    throw new Error('memo.trigger must not start with "/" or contain whitespace');
  }

  const dir = typeof raw.dir === 'string' ? raw.dir.trim() : '';
  if (dir !== '' && !isAbsolute(dir)) {
    throw new Error('memo.dir must be an absolute path');
  }

  const timezone = stringOr(raw.timezone, systemTimeZone());
  if (!isValidTimeZone(timezone)) {
    throw new Error(`memo.timezone is not a known IANA time zone: ${timezone}`);
  }

  // A present block means "on" unless it says otherwise, so a hand-written
  // `"memo": { "dir": "..." }` does what it looks like it does.
  const enabled = raw.enabled === undefined ? true : raw.enabled === true;
  if (enabled && dir === '') {
    throw new Error('memo.dir is required when memo is enabled');
  }

  return {
    enabled,
    trigger,
    dir,
    timezone,
    ack: raw.ack === undefined ? true : raw.ack !== false,
  };
}
