import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_SCHEDULES, ScheduleStore, schedulesFileFor } from '../../../src/schedule/store';

const dirs: string[] = [];

async function makeStore(): Promise<{ dir: string; store: ScheduleStore }> {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-schedule-store-'));
  dirs.push(dir);
  const store = new ScheduleStore(schedulesFileFor(dir));
  await store.load();
  return { dir, store };
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('schedule store', () => {
  it('adds, lists and persists entries', async () => {
    const { dir, store } = await makeStore();
    const entry = await store.add({
      cron: '0 20 * * 0',
      prompt: '回顾本周想法',
      scope: 'wx:dm:owner-1',
      title: '周回顾',
      now: 1_700_000_000_000,
    });

    expect(entry.id).toMatch(/^sch_[0-9a-f]{8}$/);
    expect(entry.enabled).toBe(true);
    expect(store.list()).toHaveLength(1);

    const raw = JSON.parse(await readFile(schedulesFileFor(dir), 'utf8')) as {
      schedules: { cron: string }[];
    };
    expect(raw.schedules[0]?.cron).toBe('0 20 * * 0');

    // A fresh store sees the same entry from disk.
    const reloaded = new ScheduleStore(schedulesFileFor(dir));
    await reloaded.load();
    expect(reloaded.list()[0]?.prompt).toBe('回顾本周想法');
  });

  it('removes and toggles entries', async () => {
    const { store } = await makeStore();
    const entry = await store.add({ cron: '0 9 * * *', prompt: '早报', scope: 'wx:dm:owner-1' });

    expect((await store.setEnabled(entry.id, false))?.enabled).toBe(false);
    expect(store.list()[0]?.enabled).toBe(false);
    expect(await store.remove(entry.id)).toBe(true);
    expect(await store.remove(entry.id)).toBe(false);
    expect(store.list()).toHaveLength(0);
  });

  it('rejects invalid input', async () => {
    const { store } = await makeStore();
    await expect(
      store.add({ cron: 'nope', prompt: 'x', scope: 'wx:dm:owner-1' }),
    ).rejects.toThrow(/cron/);
    await expect(
      store.add({ cron: '0 9 * * *', prompt: '  ', scope: 'wx:dm:owner-1' }),
    ).rejects.toThrow(/prompt/);
    await expect(
      store.add({ cron: '0 9 * * *', prompt: 'x', scope: '' }),
    ).rejects.toThrow(/scope/);
  });

  it('caps the number of schedules per profile', async () => {
    const { store } = await makeStore();
    for (let i = 0; i < MAX_SCHEDULES; i += 1) {
      await store.add({ cron: '0 9 * * *', prompt: `task ${i}`, scope: 'wx:dm:owner-1' });
    }
    await expect(
      store.add({ cron: '0 9 * * *', prompt: 'one too many', scope: 'wx:dm:owner-1' }),
    ).rejects.toThrow(/at most/);
  });

  it('skips malformed entries instead of failing the whole file', async () => {
    const { dir } = await makeStore();
    await writeFile(
      schedulesFileFor(dir),
      JSON.stringify({
        version: 1,
        schedules: [
          { id: 'ok', cron: '0 9 * * *', prompt: 'keep', scope: 's', enabled: true, createdAt: 1 },
          { id: 'bad', cron: 'not a cron', prompt: 'drop', scope: 's', enabled: true, createdAt: 1 },
          { nope: true },
        ],
      }),
    );
    const store = new ScheduleStore(schedulesFileFor(dir));
    await store.load();
    expect(store.list().map((entry) => entry.id)).toEqual(['ok']);
  });

  it('refuses a file that is not JSON', async () => {
    const { dir } = await makeStore();
    await writeFile(schedulesFileFor(dir), '{ nope');
    const store = new ScheduleStore(schedulesFileFor(dir));
    await expect(store.load()).rejects.toThrow(/not valid JSON/);
  });
});
