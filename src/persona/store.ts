import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { writeFileAtomic } from '../platform/atomic-write';
import type { PersonaConfig, PersonaFileKind } from './config';
import { PERSONA_TEMPLATES } from './templates';

export const PERSONA_FILENAMES: Readonly<Record<PersonaFileKind, string>> = {
  soul: 'SOUL.md',
  user: 'USER.md',
  memory: 'MEMORY.md',
};

export const PERSONA_KINDS: readonly PersonaFileKind[] = ['soul', 'user', 'memory'];

export const USER_BOUNDARY_HEADING = '## 记忆边界';
export const MEMORY_RECENT_HEADING = '## 近期动态';

const PERSONA_STATE_DIR = '.persona';
const PERSONA_HISTORY_DIR = 'history';
const PERSONA_STATE_FILE = 'state.json';
const MAX_SNAPSHOTS_PER_KIND = 10;

export interface PersonaFileStats {
  kind: PersonaFileKind;
  filename: string;
  path: string;
  exists: boolean;
  content: string;
  effectiveChars: number;
  budget: number;
  ratio: number;
  hash: string;
  overThreshold: boolean;
}

export interface PersonaWorkspaceStats {
  workspace: string;
  soul: PersonaFileStats;
  user: PersonaFileStats;
  memory: PersonaFileStats;
}

export interface PersonaScaffoldResult {
  workspace: string;
  created: string[];
}

export interface PersonaWriteResult {
  kind: PersonaFileKind;
  path: string;
  changed: boolean;
  effectiveChars: number;
  hash: string;
  snapshotPath?: string;
}

export interface PersonaSnapshotInfo {
  name: string;
  path: string;
  kind: PersonaFileKind;
}

export interface PersonaRollbackResult {
  kind: PersonaFileKind;
  path: string;
  restoredFrom: string;
  backupPath?: string;
  effectiveChars: number;
  hash: string;
}

export interface PersonaCompactionRecord {
  lastCompactedAt: number;
  lastCompactedHash: string;
  lastCompactedChars: number;
}

export interface PersonaState {
  compactions: Partial<Record<PersonaFileKind, PersonaCompactionRecord>>;
}

export function isPersonaFileKind(value: string): value is PersonaFileKind {
  return value === 'soul' || value === 'user' || value === 'memory';
}

export function personaFilePath(workspace: string, kind: PersonaFileKind): string {
  return join(workspace, PERSONA_FILENAMES[kind]);
}

export function personaHistoryDir(workspace: string): string {
  return join(workspace, PERSONA_STATE_DIR, PERSONA_HISTORY_DIR);
}

export function personaStatePath(workspace: string): string {
  return join(workspace, PERSONA_STATE_DIR, PERSONA_STATE_FILE);
}

/**
 * Count effective content characters: strips HTML guidance comments and
 * collapses consecutive blank lines/whitespace runs so starter templates do
 * not artificially inflate the budget meter.
 */
export function countEffectiveChars(text: string): number {
  const withoutComments = text.replace(/<!--[\s\S]*?-->/g, '');
  const normalized = withoutComments
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (normalized === '') return 0;
  return Array.from(normalized).length;
}

export function stripHtmlComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function hashPersonaContent(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Extract the normalized body of a level-2 Markdown section (`## Heading`),
 * up to the next level-1/2 heading or end of file. Returns undefined when the
 * heading is absent.
 */
export function extractMarkdownSection(markdown: string, heading: string): string | undefined {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const target = heading.trim();
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]?.trim() === target) {
      start = i + 1;
      break;
    }
  }
  if (start === -1) return undefined;
  let end = lines.length;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]?.trim() ?? '';
    if (line.startsWith('# ') || line.startsWith('## ')) {
      end = i;
      break;
    }
  }
  return lines
    .slice(start, end)
    .join('\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
}

/**
 * Truncate content cleanly to fit a character budget during prompt injection.
 *
 * For `memory`, drops oldest entries from `## 近期动态` first so stable
 * long-term memories stay intact as long as possible.
 */
export function truncateForBudget(
  content: string,
  budget: number,
  kind: PersonaFileKind,
): { text: string; truncated: boolean } {
  const cleaned = stripHtmlComments(content);
  if (Array.from(cleaned).length <= budget) {
    return { text: cleaned, truncated: false };
  }

  const notice = '\n\n[…超出预算，已截断]';
  const maxBodyChars = Math.max(100, budget - Array.from(notice).length);

  if (kind === 'memory') {
    const idx = cleaned.indexOf(MEMORY_RECENT_HEADING);
    if (idx !== -1) {
      const longTermPart = cleaned.slice(0, idx).trimEnd();
      const recentPart = cleaned.slice(idx);
      const longTermChars = Array.from(longTermPart).length;
      if (longTermChars < maxBodyChars - 40) {
        const recentLines = recentPart.split('\n');
        const headingLine = recentLines[0] ?? MEMORY_RECENT_HEADING;
        const bodyLines = recentLines.slice(1).filter((line) => line.trim() !== '');
        const kept: string[] = [];
        let used = longTermChars + 2 + Array.from(headingLine).length;
        // Keep newest lines from the bottom or top? Users/agents may append
        // newest at bottom or prepend at top; keep from top-down up to limit
        // after trimming middle/oldest lines is ambiguous, so prefer the
        // tail (most recently appended entries).
        for (let i = bodyLines.length - 1; i >= 0; i--) {
          const line = bodyLines[i]!;
          const cost = Array.from(line).length + 1;
          if (used + cost > maxBodyChars) break;
          kept.unshift(line);
          used += cost;
        }
        const rebuilt = [longTermPart, '', headingLine, ...kept].join('\n').trim();
        return { text: `${rebuilt}${notice}`, truncated: true };
      }
    }
  }

  const chars = Array.from(cleaned).slice(0, maxBodyChars).join('').trimEnd();
  return { text: `${chars}${notice}`, truncated: true };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Seed starter `SOUL.md`, `USER.md`, and `MEMORY.md` in `workspace`.
 * Never overwrites existing files.
 */
export async function scaffoldPersonaFiles(workspace: string): Promise<PersonaScaffoldResult> {
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  const created: string[] = [];
  for (const kind of PERSONA_KINDS) {
    const file = personaFilePath(workspace, kind);
    if (!(await fileExists(file))) {
      await writeFileAtomic(file, PERSONA_TEMPLATES[kind], { mode: 0o600 });
      created.push(PERSONA_FILENAMES[kind]);
    }
  }
  return { workspace, created };
}

async function readFileStats(
  workspace: string,
  kind: PersonaFileKind,
  config: PersonaConfig,
): Promise<PersonaFileStats> {
  const filename = PERSONA_FILENAMES[kind];
  const path = personaFilePath(workspace, kind);
  const budget = config.budgets[kind];
  let content = '';
  let exists = false;
  try {
    content = await readFile(path, 'utf8');
    exists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const effectiveChars = countEffectiveChars(content);
  const ratio = budget > 0 ? Math.round((effectiveChars / budget) * 1000) / 1000 : 0;
  return {
    kind,
    filename,
    path,
    exists,
    content,
    effectiveChars,
    budget,
    ratio,
    hash: hashPersonaContent(content),
    overThreshold: exists && ratio >= config.compactThreshold,
  };
}

export async function inspectPersonaWorkspace(
  workspace: string,
  config: PersonaConfig,
): Promise<PersonaWorkspaceStats> {
  const [soul, user, memory] = await Promise.all([
    readFileStats(workspace, 'soul', config),
    readFileStats(workspace, 'user', config),
    readFileStats(workspace, 'memory', config),
  ]);
  return { workspace, soul, user, memory };
}

// Per-file write serialization so concurrent writes/compactions cannot race.
const writeTails = new Map<string, Promise<void>>();

function serializeWrite<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = writeTails.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const guard = run.then(
    () => undefined,
    () => undefined,
  );
  writeTails.set(key, guard);
  void guard.then(() => {
    if (writeTails.get(key) === guard) writeTails.delete(key);
  });
  return run;
}

function snapshotTimestamp(at: Date): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return [
    at.getUTCFullYear(),
    pad(at.getUTCMonth() + 1),
    pad(at.getUTCDate()),
    'T',
    pad(at.getUTCHours()),
    pad(at.getUTCMinutes()),
    pad(at.getUTCSeconds()),
    pad(at.getUTCMilliseconds(), 3),
    'Z',
  ].join('');
}

async function saveSnapshot(
  workspace: string,
  kind: PersonaFileKind,
  previousContent: string,
  now: Date,
): Promise<string> {
  const dir = personaHistoryDir(workspace);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const name = `${kind}-${snapshotTimestamp(now)}-${hashPersonaContent(previousContent).slice(0, 8)}.md`;
  const path = join(dir, name);
  await writeFileAtomic(path, previousContent, { mode: 0o600 });
  await pruneSnapshots(dir, kind);
  return path;
}

async function pruneSnapshots(dir: string, kind: PersonaFileKind): Promise<void> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  const matching = entries
    .filter((name) => name.startsWith(`${kind}-`) && name.endsWith('.md'))
    .sort()
    .reverse();
  for (const stale of matching.slice(MAX_SNAPSHOTS_PER_KIND)) {
    await unlink(join(dir, stale)).catch(() => undefined);
  }
}

export interface WritePersonaFileOptions {
  /** Reject writes to USER.md that alter or drop the existing `## 记忆边界` section. */
  preserveUserBoundaries?: boolean;
  /** Clock seam for tests. */
  now?: Date;
}

export async function writePersonaFile(
  workspace: string,
  kind: PersonaFileKind,
  content: string,
  opts: WritePersonaFileOptions = {},
): Promise<PersonaWriteResult> {
  const path = personaFilePath(workspace, kind);
  const now = opts.now ?? new Date();
  const normalized = content.endsWith('\n') ? content : `${content}\n`;

  return serializeWrite(path, async () => {
    const existing = await readFile(path, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    });

    if (opts.preserveUserBoundaries && kind === 'user' && existing !== undefined) {
      const prevBoundary = extractMarkdownSection(existing, USER_BOUNDARY_HEADING);
      if (prevBoundary !== undefined) {
        const nextBoundary = extractMarkdownSection(normalized, USER_BOUNDARY_HEADING);
        if (nextBoundary !== prevBoundary) {
          throw new Error(
            `Refused to modify "${USER_BOUNDARY_HEADING}" in USER.md while preserveUserBoundaries is enabled`,
          );
        }
      }
    }

    const hash = hashPersonaContent(normalized);
    const effectiveChars = countEffectiveChars(normalized);
    if (existing !== undefined && existing === normalized) {
      return { kind, path, changed: false, effectiveChars, hash };
    }

    let snapshotPath: string | undefined;
    if (existing !== undefined) {
      snapshotPath = await saveSnapshot(workspace, kind, existing, now);
    }

    await writeFileAtomic(path, normalized, { mode: 0o600 });
    return { kind, path, changed: true, effectiveChars, hash, snapshotPath };
  });
}

export async function listPersonaSnapshots(
  workspace: string,
  kind: PersonaFileKind,
): Promise<PersonaSnapshotInfo[]> {
  const dir = personaHistoryDir(workspace);
  const entries = await readdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [] as string[];
    throw err;
  });
  return entries
    .filter((name) => name.startsWith(`${kind}-`) && name.endsWith('.md'))
    .sort()
    .reverse()
    .map((name) => ({ name, path: join(dir, name), kind }));
}

export async function rollbackPersonaFile(
  workspace: string,
  kind: PersonaFileKind,
  snapshotName?: string,
  now: Date = new Date(),
): Promise<PersonaRollbackResult> {
  const path = personaFilePath(workspace, kind);
  return serializeWrite(path, async () => {
    const snapshots = await listPersonaSnapshots(workspace, kind);
    if (snapshots.length === 0) {
      throw new Error(`No snapshots available for ${PERSONA_FILENAMES[kind]}`);
    }
    const target = snapshotName
      ? snapshots.find((s) => s.name === basename(snapshotName))
      : snapshots[0];
    if (!target) {
      throw new Error(`Snapshot not found for ${PERSONA_FILENAMES[kind]}: ${snapshotName}`);
    }

    const targetContent = await readFile(target.path, 'utf8');
    const current = await readFile(path, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    });

    let backupPath: string | undefined;
    if (current !== undefined && current !== targetContent) {
      backupPath = await saveSnapshot(workspace, kind, current, now);
    }

    await writeFileAtomic(path, targetContent, { mode: 0o600 });
    return {
      kind,
      path,
      restoredFrom: target.name,
      backupPath,
      effectiveChars: countEffectiveChars(targetContent),
      hash: hashPersonaContent(targetContent),
    };
  });
}

export async function readPersonaState(workspace: string): Promise<PersonaState> {
  const path = personaStatePath(workspace);
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersonaState>;
    const compactions =
      parsed && typeof parsed.compactions === 'object' && parsed.compactions !== null
        ? parsed.compactions
        : {};
    return { compactions };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { compactions: {} };
    return { compactions: {} };
  }
}

export async function writePersonaState(workspace: string, state: PersonaState): Promise<void> {
  const path = personaStatePath(workspace);
  await serializeWrite(path, async () => {
    await mkdir(join(workspace, PERSONA_STATE_DIR), { recursive: true, mode: 0o700 });
    await writeFileAtomic(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  });
}
