import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../platform/atomic-write';

export interface AppendMemoInput {
  /** Root of the daily-note tree; files land in `<dir>/YYYY/MMDD.md`. */
  dir: string;
  /** Note body, already stripped of the trigger. Written verbatim. */
  text: string;
  /**
   * Stable identity of the source message (`<profile>:<channel>:<message id>`).
   * Retries of the same message must not append a second copy.
   */
  key: string;
  /** Clock seam for tests. */
  now?: Date;
  /** IANA time zone that decides both the day file and the printed time. */
  timezone?: string;
}

export interface AppendMemoResult {
  path: string;
  /** `HH:MM:SS` local time printed in the entry heading. */
  time: string;
  /** False when this message id was already recorded. */
  created: boolean;
}

interface LocalStamp {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
}

/**
 * Format `at` in `timezone` without pulling in a date library.
 *
 * `h23` matters: some locales render midnight as `24:00:00`, which would file
 * a note under the wrong heading.
 */
function localStamp(at: Date, timezone: string): LocalStamp {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? '';
  return {
    year: pick('year'),
    month: pick('month'),
    day: pick('day'),
    hour: pick('hour'),
    minute: pick('minute'),
    second: pick('second'),
  };
}

/**
 * Same instant as an ISO string carrying the *local* offset, e.g.
 * `2026-12-18T09:47:12+08:00`. Keeps the marker readable in Obsidian and
 * unambiguous across DST, which a bare local timestamp would not be.
 */
export function isoWithOffset(at: Date, timezone: string): string {
  const stamp = localStamp(at, timezone);
  const asUtc = Date.UTC(
    Number(stamp.year),
    Number(stamp.month) - 1,
    Number(stamp.day),
    Number(stamp.hour),
    Number(stamp.minute),
    Number(stamp.second),
  );
  const offsetMinutes = Math.round((asUtc - at.getTime()) / 60_000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const offset = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  return `${stamp.year}-${stamp.month}-${stamp.day}T${stamp.hour}:${stamp.minute}:${stamp.second}${offset}`;
}

/** Identity written into the block, short enough to scan by eye. */
export function memoId(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export function memoFilePath(dir: string, at: Date, timezone: string): string {
  const stamp = localStamp(at, timezone);
  return join(dir, stamp.year, `${stamp.month}${stamp.day}.md`);
}

export function renderMemoBlock(input: {
  text: string;
  id: string;
  at: Date;
  time: string;
  timezone: string;
}): string {
  return [
    `<!-- memo:${input.id} at:${isoWithOffset(input.at, input.timezone)} -->`,
    `## ${input.time}`,
    '',
    input.text.trim(),
    '',
    `<!-- /memo:${input.id} -->`,
    '',
    '',
  ].join('\n');
}

/**
 * Per-file write queue.
 *
 * Entries are prepended (newest first), so two concurrent saves would
 * read-modify-write the same file and one block would vanish. The queue keeps
 * a single profile's bursts in order; the atomic rename keeps a crash from
 * leaving a half file behind.
 */
const tails = new Map<string, Promise<void>>();

function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const guard = run.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, guard);
  void guard.then(() => {
    if (tails.get(key) === guard) tails.delete(key);
  });
  return run;
}

/** Prepend one note to its day file. Newest entry first, trigger removed. */
export async function appendMemo(input: AppendMemoInput): Promise<AppendMemoResult> {
  const at = input.now ?? new Date();
  const timezone = input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
  const text = input.text.trim();
  if (text === '') throw new Error('memo text is empty');

  const path = memoFilePath(input.dir, at, timezone);
  const id = memoId(input.key);
  const stamp = localStamp(at, timezone);
  const time = `${stamp.hour}:${stamp.minute}:${stamp.second}`;
  const marker = `<!-- memo:${id}`;

  return serialize(path, async () => {
    const existing = await readFile(path, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return '';
      throw err;
    });
    if (existing.includes(marker)) return { path, time, created: false };

    const block = renderMemoBlock({ text, id, at, time, timezone });
    await writeFileAtomic(path, block + existing, { mode: 0o644 });
    return { path, time, created: true };
  });
}
