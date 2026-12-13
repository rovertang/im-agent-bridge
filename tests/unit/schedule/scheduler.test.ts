import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Scheduler } from '../../../src/schedule/scheduler';
import { ScheduleStore, schedulesFileFor, type ScheduleEntry } from '../../../src/schedule/store';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeStore(): Promise<{ dir: string; store: ScheduleStore }> {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-scheduler-'));
  dirs.push(dir);
  const store = new ScheduleStore(schedulesFileFor(dir));
  await store.load();
  return { dir, store };
}

const sunday2000 = new Date(2026, 11, 13, 20, 0, 10).getTime();

describe('scheduler', () => {
  it('fires a due schedule once per minute', async () => {
    const { store } = await makeStore();
    const fired: ScheduleEntry[] = [];
    await store.add({ cron: '* * * * *', prompt: 'ping', scope: 'wx:dm:owner-1' });

    const scheduler = new Scheduler({
      store,
      now: () => sunday2000,
      enqueue: async (entry) => {
        fired.push(entry);
      },
      tickMs: 3_600_000,
    });
    await scheduler.start();

    expect(fired).toHaveLength(1);
    expect(fired[0]?.prompt).toBe('ping');

    // Same minute: no duplicate.
    await scheduler.tick(sunday2000 + 30_000);
    expect(fired).toHaveLength(1);

    // Next minute: fires again.
    await scheduler.tick(sunday2000 + 60_000);
    expect(fired).toHaveLength(2);
    await scheduler.stop();
  });

  it('skips disabled schedules and supports re-enabling', async () => {
    const { store } = await makeStore();
    const fired: string[] = [];
    const entry = await store.add({ cron: '* * * * *', prompt: 'paused', scope: 's' });
    await store.setEnabled(entry.id, false);

    const scheduler = new Scheduler({
      store,
      now: () => sunday2000,
      enqueue: async (item) => {
        fired.push(item.id);
      },
      tickMs: 3_600_000,
    });
    await scheduler.start();
    expect(fired).toHaveLength(0);

    await store.setEnabled(entry.id, true);
    await scheduler.tick(sunday2000 + 60_000);
    expect(fired).toHaveLength(1);
    await scheduler.stop();
  });

  it('picks up schedules created after start without a restart', async () => {
    const { store } = await makeStore();
    const fired: string[] = [];
    const scheduler = new Scheduler({
      store,
      now: () => sunday2000,
      enqueue: async (item) => {
        fired.push(item.prompt);
      },
      tickMs: 3_600_000,
    });
    await scheduler.start();
    expect(fired).toHaveLength(0);

    await store.add({ cron: '* * * * *', prompt: 'late add', scope: 's' });
    await scheduler.tick(sunday2000 + 30_000);
    expect(fired).toEqual(['late add']);
    await scheduler.stop();
  });

  it('does not re-fire the same minute after a restart', async () => {
    const { dir, store } = await makeStore();
    await store.add({ cron: '* * * * *', prompt: 'once', scope: 's' });

    const first: string[] = [];
    const a = new Scheduler({
      store,
      now: () => sunday2000,
      enqueue: async (item) => {
        first.push(item.id);
      },
      tickMs: 3_600_000,
    });
    await a.start();
    await a.stop();
    expect(first).toHaveLength(1);

    const reloaded = new ScheduleStore(schedulesFileFor(dir));
    const second: string[] = [];
    const b = new Scheduler({
      store: reloaded,
      now: () => sunday2000 + 5_000,
      enqueue: async (item) => {
        second.push(item.id);
      },
      tickMs: 3_600_000,
    });
    await b.start();
    expect(second).toHaveLength(0);
    await b.stop();
  });

  it('survives an enqueue failure and still marks the minute', async () => {
    const { store } = await makeStore();
    await store.add({ cron: '* * * * *', prompt: 'boom', scope: 's' });
    let calls = 0;
    const scheduler = new Scheduler({
      store,
      now: () => sunday2000,
      enqueue: async () => {
        calls += 1;
        throw new Error('runner busy');
      },
      tickMs: 3_600_000,
    });
    await scheduler.start();
    await scheduler.tick(sunday2000 + 10_000);
    expect(calls).toBe(1);
    await scheduler.stop();
  });
});
