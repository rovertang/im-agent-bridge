import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';
import { cronMatches, parseCron } from './cron';
import type { ScheduleEntry, ScheduleStore } from './store';

export const DEFAULT_TICK_MS = 20_000;

interface ScheduleState {
  version: 1;
  /** Epoch ms of the minute each schedule last fired, by schedule id. */
  lastRunAt: Record<string, number>;
}

export interface SchedulerDeps {
  store: ScheduleStore;
  /** Enqueue one run; must not throw for "profile busy" (the run queues). */
  enqueue: (entry: ScheduleEntry) => Promise<void>;
  now?: () => number;
  tickMs?: number;
  /** Defaults to `<profileDir>/schedule-state.json`. */
  stateFile?: string;
}

/**
 * Fires profile schedules on minute boundaries.
 *
 * Design rules:
 *  - A schedule never opens a new session: the runner enqueues it into the
 *    same conversation scope, behind whatever run is already executing.
 *  - Firing is marked *before* enqueueing, so a slow run or a restart cannot
 *    fire the same minute twice.
 *  - The schedule list is re-read every tick, so a CLI `schedule add` becomes
 *    active without restarting the profile.
 */
export class Scheduler {
  private readonly store: ScheduleStore;
  private readonly enqueue: (entry: ScheduleEntry) => Promise<void>;
  private readonly now: () => number;
  private readonly tickMs: number;
  private readonly stateFile: string;
  private state: ScheduleState = { version: 1, lastRunAt: {} };
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private ticking = false;

  constructor(deps: SchedulerDeps) {
    this.store = deps.store;
    this.enqueue = deps.enqueue;
    this.now = deps.now ?? Date.now;
    this.tickMs = Math.max(1_000, deps.tickMs ?? DEFAULT_TICK_MS);
    this.stateFile = deps.stateFile ?? join(dirname(deps.store.file), 'schedule-state.json');
  }

  async start(): Promise<void> {
    // A malformed schedules file must not stop the profile from booting: log
    // it, keep running with no schedules, and let the CLI surface the error.
    try {
      await this.store.load();
    } catch (err) {
      log.warn('schedule', 'store-load-failed', { err: errorMessage(err) });
    }
    await this.loadState();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickMs);
    this.timer.unref?.();
    await this.tick();
  }

  /** Fire every schedule due at `at` (default now). Exposed for tests. */
  async tick(at: number = this.now()): Promise<ScheduleEntry[]> {
    if (this.stopped || this.ticking) return [];
    this.ticking = true;
    const fired: ScheduleEntry[] = [];
    try {
      try {
        await this.store.reload();
      } catch (err) {
        log.warn('schedule', 'reload-failed', { err: errorMessage(err) });
      }
      const minute = Math.floor(at / 60_000);
      const known = new Set(this.store.list().map((entry) => entry.id));
      let stateChanged = false;
      for (const id of Object.keys(this.state.lastRunAt)) {
        if (!known.has(id)) {
          delete this.state.lastRunAt[id];
          stateChanged = true;
        }
      }

      for (const entry of this.store.list()) {
        if (!entry.enabled) continue;
        let fields;
        try {
          fields = parseCron(entry.cron);
        } catch {
          continue;
        }
        if (!cronMatches(fields, new Date(at))) continue;
        if (Math.floor((this.state.lastRunAt[entry.id] ?? 0) / 60_000) === minute) continue;

        this.state.lastRunAt[entry.id] = at;
        stateChanged = true;
        fired.push(entry);
        try {
          await this.saveState();
          stateChanged = false;
          await this.enqueue(entry);
          log.info('schedule', 'fired', {
            id: entry.id,
            scope: entry.scope,
            cron: entry.cron,
          });
        } catch (err) {
          log.warn('schedule', 'fire-failed', { id: entry.id, err: errorMessage(err) });
        }
      }
      if (stateChanged) await this.saveState();
    } finally {
      this.ticking = false;
    }
    return fired;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    // Let an in-flight tick finish writing its state.
    for (let i = 0; i < 100 && this.ticking; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  private async loadState(): Promise<void> {
    try {
      const text = await readFile(this.stateFile, 'utf8');
      const parsed = JSON.parse(text) as Partial<ScheduleState>;
      const lastRunAt: Record<string, number> = {};
      for (const [id, at] of Object.entries(parsed.lastRunAt ?? {})) {
        if (typeof at === 'number' && Number.isFinite(at)) lastRunAt[id] = at;
      }
      this.state = { version: 1, lastRunAt };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn('schedule', 'state-load-failed', { err: errorMessage(err) });
      }
      this.state = { version: 1, lastRunAt: {} };
    }
  }

  private async saveState(): Promise<void> {
    await writeFileAtomic(this.stateFile, `${JSON.stringify(this.state, null, 2)}\n`, {
      mode: 0o600,
    });
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
