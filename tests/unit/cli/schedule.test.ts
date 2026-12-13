import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runProfileCreate } from '../../../src/cli/commands/profile';
import {
  runScheduleAdd,
  runScheduleList,
  runScheduleRemove,
} from '../../../src/cli/commands/schedule';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { ScheduleStore, schedulesFileFor } from '../../../src/schedule/store';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('schedule CLI', () => {
  it('creates, lists and removes a schedule for a profile', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-schedule-cli-'));
    roots.push(root);
    await runProfileCreate('wx', { rootDir: root, agent: 'claude', channel: 'weixin' });

    await runScheduleAdd({
      rootDir: root,
      profile: 'wx',
      cron: '0 20 * * 0',
      prompt: '回顾本周的想法',
      title: '周回顾',
      scope: 'wx:dm:owner-1',
    });

    const profileDir = resolveAppPaths({ rootDir: root, profile: 'wx' }).profileDir;
    const store = new ScheduleStore(schedulesFileFor(profileDir));
    await store.load();
    const [entry] = store.list();
    expect(entry?.cron).toBe('0 20 * * 0');
    expect(entry?.scope).toBe('wx:dm:owner-1');
    expect(entry?.title).toBe('周回顾');

    const logs: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.join(' '));
    });
    await runScheduleList({ rootDir: root, profile: 'wx' });
    log.mockRestore();
    expect(logs.join('\n')).toContain(entry!.id);
    expect(logs.join('\n')).toContain('每周日 20:00');

    await runScheduleRemove(entry!.id, { rootDir: root, profile: 'wx' });
    await store.load();
    expect(store.list()).toHaveLength(0);
  });

  it('requires a scope when the profile has no WeChat owner', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-schedule-cli-'));
    roots.push(root);
    await runProfileCreate('wx', { rootDir: root, agent: 'claude', channel: 'weixin' });

    await expect(
      runScheduleAdd({
        rootDir: root,
        profile: 'wx',
        cron: '0 20 * * 0',
        prompt: '回顾',
      }),
    ).rejects.toThrow(/ownerId/);
  });
});
