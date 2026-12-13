import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../platform/atomic-write';
import { parseCron } from './cron';

/**
 * A recurring prompt for one conversation.
 *
 * Schedules are profile-scoped (`<profileDir>/schedules.json`) and always
 * deliver to the conversation that created them: a schedule belongs to the
 * profile/channel it was defined in, never to another agent or transport.
 */
export interface ScheduleEntry {
  id: string;
  /** Five-field cron in the host's local timezone. */
  cron: string;
  prompt: string;
  /** Conversation scope, e.g. `wx:dm:<peer>` or a Lark chat id. */
  scope: string;
  enabled: boolean;
  createdAt: number;
  /** Optional free-form note for the user ("每周日回顾"). */
  title?: string;
}

export interface ScheduleFile {
  version: 1;
  schedules: ScheduleEntry[];
}

export interface ScheduleInput {
  cron: string;
  prompt: string;
  scope: string;
  title?: string;
  enabled?: boolean;
  now?: number;
}

export const MAX_SCHEDULES = 50;
export const MAX_PROMPT_CHARS = 4000;
const MAX_TITLE_CHARS = 80;

export function schedulesFileFor(profileDir: string): string {
  return join(profileDir, 'schedules.json');
}

function newScheduleId(): string {
  return `sch_${randomBytes(4).toString('hex')}`;
}

export class ScheduleStore {
  private data: ScheduleFile = { version: 1, schedules: [] };
  private loaded = false;

  constructor(readonly file: string) {}

  async load(): Promise<void> {
    await this.reload();
    this.loaded = true;
  }

  /** Re-read from disk; a missing file means "no schedules", not an error. */
  async reload(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.data = { version: 1, schedules: [] };
        return;
      }
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`schedules file is not valid JSON: ${this.file}`);
    }
    this.data = normalizeScheduleFile(parsed);
  }

  list(): ScheduleEntry[] {
    return this.data.schedules.map((entry) => ({ ...entry }));
  }

  get(id: string): ScheduleEntry | undefined {
    const entry = this.data.schedules.find((item) => item.id === id);
    return entry ? { ...entry } : undefined;
  }

  async add(input: ScheduleInput): Promise<ScheduleEntry> {
    if (!this.loaded) await this.load();
    else await this.reload();

    const cron = input.cron.trim();
    parseCron(cron);
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error('prompt must not be empty');
    if (prompt.length > MAX_PROMPT_CHARS) {
      throw new Error(`prompt must be at most ${MAX_PROMPT_CHARS} characters`);
    }
    const scope = input.scope.trim();
    if (!scope) throw new Error('scope must not be empty');
    const title = input.title?.trim();
    if (title && title.length > MAX_TITLE_CHARS) {
      throw new Error(`title must be at most ${MAX_TITLE_CHARS} characters`);
    }
    if (this.data.schedules.length >= MAX_SCHEDULES) {
      throw new Error(`at most ${MAX_SCHEDULES} schedules are supported per profile`);
    }

    const entry: ScheduleEntry = {
      id: newScheduleId(),
      cron,
      prompt,
      scope,
      enabled: input.enabled !== false,
      createdAt: input.now ?? Date.now(),
      ...(title ? { title } : {}),
    };
    this.data.schedules.push(entry);
    await this.persist();
    return { ...entry };
  }

  async remove(id: string): Promise<boolean> {
    if (!this.loaded) await this.load();
    else await this.reload();
    const before = this.data.schedules.length;
    this.data.schedules = this.data.schedules.filter((entry) => entry.id !== id);
    if (this.data.schedules.length === before) return false;
    await this.persist();
    return true;
  }

  async setEnabled(id: string, enabled: boolean): Promise<ScheduleEntry | undefined> {
    if (!this.loaded) await this.load();
    else await this.reload();
    const entry = this.data.schedules.find((item) => item.id === id);
    if (!entry) return undefined;
    entry.enabled = enabled;
    await this.persist();
    return { ...entry };
  }

  private async persist(): Promise<void> {
    const body: ScheduleFile = { version: 1, schedules: this.data.schedules };
    await writeFileAtomic(this.file, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  }
}

function normalizeScheduleFile(raw: unknown): ScheduleFile {
  if (!raw || typeof raw !== 'object') return { version: 1, schedules: [] };
  const value = raw as { schedules?: unknown };
  if (!Array.isArray(value.schedules)) return { version: 1, schedules: [] };

  const schedules: ScheduleEntry[] = [];
  for (const item of value.schedules) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Partial<ScheduleEntry>;
    if (
      typeof entry.id !== 'string' ||
      typeof entry.cron !== 'string' ||
      typeof entry.prompt !== 'string' ||
      typeof entry.scope !== 'string' ||
      typeof entry.createdAt !== 'number'
    ) {
      continue;
    }
    try {
      parseCron(entry.cron);
    } catch {
      continue;
    }
    schedules.push({
      id: entry.id,
      cron: entry.cron,
      prompt: entry.prompt,
      scope: entry.scope,
      enabled: entry.enabled !== false,
      createdAt: entry.createdAt,
      ...(typeof entry.title === 'string' ? { title: entry.title } : {}),
    });
  }
  return { version: 1, schedules };
}
