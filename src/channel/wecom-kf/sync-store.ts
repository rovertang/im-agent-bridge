/**
 * Persisted inbound cursor + dedupe ring for one 微信客服 account.
 *
 * `kf/sync_msg` is cursor-based: the transport must send back the `next_cursor`
 * from the previous call or it would replay the whole history on every
 * restart. This module stores that cursor next to the ids of recently delivered
 * messages, so a crash between "sync page fetched" and "cursor persisted" can
 * only replay messages, never silently drop them.
 *
 * File: `<profileDir>/wecom-kf/sync-<safeOpenKfId>.json` (mode 0600):
 *
 *   {
 *     "version": 1,
 *     "cursor": "<next_cursor from the last successful sync>",
 *     "seenMsgIds": ["…", "…"],   // oldest first, at most 500 entries
 *     "updatedAt": 1730000000000
 *   }
 *
 * The file is per KF account because one corp can have several 客服账号, and
 * their sync cursors are independent.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomic } from '../../platform/atomic-write';
import { wecomKfStateDir } from './credentials';

/** Maximum number of remembered message ids (ring buffer size). */
export const WECOM_KF_SYNC_SEEN_LIMIT = 500;

/** Schema version of the persisted state; bump if the layout changes. */
export const WECOM_KF_SYNC_VERSION = 1 as const;

/** Same file mode as credentials: this file must not be world-readable. */
const SYNC_FILE_MODE = 0o600;

/** Persisted transport state for one KF account. */
export interface WecomKfSyncState {
  version: typeof WECOM_KF_SYNC_VERSION;
  /** Latest `next_cursor`; empty string means "start from scratch". */
  cursor: string;
  /** Recently delivered message ids, oldest first (≤ {@link WECOM_KF_SYNC_SEEN_LIMIT}). */
  seenMsgIds: string[];
  /** Epoch ms of the last successful save. */
  updatedAt: number;
}

/**
 * Sanitise an `open_kfid` for use as a file name.
 *
 * Real ids are `kfc…` strings, but they come from the wire, so restrict the
 * character set rather than trusting them (no separators, no `..`).
 */
export function safeWecomKfOpenKfId(openKfId: string): string {
  const trimmed = openKfId.trim();
  if (!trimmed) return 'unknown';
  const safe = trimmed
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    // No `..` sequences at all, even without path separators.
    .replace(/\.{2,}/g, '-')
    .replace(/^[.-]+/, '-');
  return safe.slice(0, 96) || 'unknown';
}

/** Path of the sync state file for one KF account. */
export function wecomKfSyncPath(profileDir: string, openKfId: string): string {
  return join(
    wecomKfStateDir(profileDir),
    `sync-${safeWecomKfOpenKfId(openKfId)}.json`,
  );
}

function normalizeSyncState(raw: unknown): WecomKfSyncState | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  // Tolerate older/unversioned files but never a future schema.
  if (
    record.version !== undefined &&
    record.version !== WECOM_KF_SYNC_VERSION
  ) {
    return undefined;
  }
  const rawCursor = record.cursor ?? record.next_cursor;
  if (typeof rawCursor !== 'string') return undefined;
  const rawSeen = record.seenMsgIds ?? record.seen_msg_ids ?? record.seenMessageIds;
  const seenMsgIds = Array.isArray(rawSeen)
    ? rawSeen
        .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
        .map((id) => id.trim())
    : [];
  const updatedAt =
    typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : 0;
  return {
    version: WECOM_KF_SYNC_VERSION,
    cursor: rawCursor,
    seenMsgIds: dedupe(seenMsgIds).slice(-WECOM_KF_SYNC_SEEN_LIMIT),
    updatedAt,
  };
}

function dedupe(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

/**
 * Load the persisted state, or `undefined` when absent/corrupt.
 *
 * A corrupt cursor must never prevent the transport from starting: the worst
 * case is replaying a window of messages, which the dedupe ring and the
 * downstream handler tolerate.
 */
export async function loadWecomKfSync(
  profileDir: string,
  openKfId: string,
): Promise<WecomKfSyncState | undefined> {
  try {
    const raw = await readFile(wecomKfSyncPath(profileDir, openKfId), 'utf8');
    return normalizeSyncState(JSON.parse(raw) as unknown);
  } catch {
    return undefined;
  }
}

/**
 * Persist the cursor + dedupe ring atomically (0600).
 *
 * The ring is deduped and trimmed to {@link WECOM_KF_SYNC_SEEN_LIMIT} entries
 * here so callers can just append.
 */
export async function saveWecomKfSync(
  profileDir: string,
  openKfId: string,
  state: { cursor: string; seenMsgIds: readonly string[]; updatedAt?: number },
): Promise<WecomKfSyncState> {
  const normalized: WecomKfSyncState = {
    version: WECOM_KF_SYNC_VERSION,
    cursor: state.cursor,
    seenMsgIds: dedupe(
      state.seenMsgIds.filter((id) => id.trim() !== '').map((id) => id.trim()),
    ).slice(-WECOM_KF_SYNC_SEEN_LIMIT),
    updatedAt: state.updatedAt ?? Date.now(),
  };
  await writeFileAtomic(
    wecomKfSyncPath(profileDir, openKfId),
    `${JSON.stringify(normalized, null, 2)}\n`,
    { mode: SYNC_FILE_MODE },
  );
  return normalized;
}

/**
 * Append one message id to a bounded ring (mutates `seen`), returning it.
 * Consecutive duplicates are ignored; older entries fall off the front.
 */
export function rememberWecomKfMsgId(
  seen: string[],
  msgId: string,
  limit = WECOM_KF_SYNC_SEEN_LIMIT,
): string[] {
  if (msgId.trim() === '') return seen;
  if (seen[seen.length - 1] === msgId) return seen;
  seen.push(msgId);
  if (seen.length > limit) seen.splice(0, seen.length - limit);
  return seen;
}
