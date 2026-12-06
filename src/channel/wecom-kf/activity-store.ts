import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomic } from '../../platform/atomic-write';
import { wecomKfStateDir } from './credentials';
import { safeWecomKfOpenKfId } from './sync-store';

export const WECOM_KF_ACK_IDLE_MS = 24 * 60 * 60 * 1000;

/** Sliding inactivity window, independent of agent sessions and /reset. */
export class WecomKfActivityStore {
  private readonly path: string;
  private readonly activity = new Map<string, number>();
  private tail: Promise<unknown> = Promise.resolve();
  private loaded = false;

  constructor(profileDir: string, openKfId: string) {
    this.path = join(wecomKfStateDir(profileDir), `activity-${safeWecomKfOpenKfId(openKfId)}.json`);
  }

  async flush(): Promise<void> {
    await this.tail;
  }

  /** Serialise read/modify/write, including concurrent inbound and outbound. */
  touch(peer: string, now: number): Promise<boolean> {
    const task = this.tail.then(async () => {
      if (!this.loaded) {
        try {
          const raw = JSON.parse(await readFile(this.path, 'utf8')) as unknown;
          if (raw && typeof raw === 'object') {
            for (const [key, value] of Object.entries(raw)) {
              if (/^[a-f0-9]{64}$/.test(key) && typeof value === 'number' && Number.isFinite(value)) {
                this.activity.set(key, value);
              }
            }
          }
        } catch (err) {
          if (!(err instanceof SyntaxError) && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        this.loaded = true;
      }
      // Persist only fingerprints and times, never message content or raw ids.
      const key = createHash('sha256').update(peer).digest('hex');
      const previous = this.activity.get(key);
      const idle = previous === undefined || now - previous > WECOM_KF_ACK_IDLE_MS;
      this.activity.set(key, Math.max(now, previous ?? now));
      for (const [other, time] of this.activity) {
        if (now - time > WECOM_KF_ACK_IDLE_MS) this.activity.delete(other);
      }
      await writeFileAtomic(this.path, `${JSON.stringify(Object.fromEntries(this.activity))}\n`);
      return idle;
    });
    this.tail = task.catch(() => undefined);
    return task;
  }
}
