import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runProfileCreate } from '../../../src/cli/commands/profile';
import { runProfileMemo } from '../../../src/cli/commands/memo';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { loadRootConfig } from '../../../src/config/profile-store';

const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'bridge-memo-cli-'));
  roots.push(root);
  await runProfileCreate('wx', { rootDir: root, agent: 'claude', channel: 'weixin' });
  return root;
}

describe('memo CLI', () => {
  it('saves the memo block for a profile', async () => {
    const root = await makeRoot();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await runProfileMemo('wx', {
      rootDir: root,
      dir: '/notes/memos',
      trigger: '随手记',
      timezone: 'Asia/Shanghai',
      enable: true,
    });

    const configFile = resolveAppPaths({ rootDir: root, profile: 'wx' }).configFile;
    const rootConfig = await loadRootConfig(configFile);
    expect(rootConfig?.profiles.wx?.memo).toEqual({
      enabled: true,
      trigger: '随手记',
      dir: '/notes/memos',
      timezone: 'Asia/Shanghai',
      ack: true,
    });
  });

  it('disables the route and turns the acknowledgement off', async () => {
    const root = await makeRoot();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await runProfileMemo('wx', { rootDir: root, dir: '/notes/memos' });

    await runProfileMemo('wx', { rootDir: root, disable: true, quiet: true });

    const configFile = resolveAppPaths({ rootDir: root, profile: 'wx' }).configFile;
    const rootConfig = await loadRootConfig(configFile);
    expect(rootConfig?.profiles.wx?.memo).toMatchObject({
      enabled: false,
      ack: false,
      dir: '/notes/memos',
    });
  });

  it('refuses to enable the route without a directory', async () => {
    const root = await makeRoot();
    await expect(runProfileMemo('wx', { rootDir: root, enable: true }))
      .rejects.toThrow(/memo\.dir/);
  });

  it('prints the current block with --show', async () => {
    const root = await makeRoot();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await runProfileMemo('wx', { rootDir: root, dir: '/notes/memos' });

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.join(' '));
    });
    await runProfileMemo('wx', { rootDir: root, show: true });

    expect(JSON.parse(logs[0]!)).toMatchObject({ dir: '/notes/memos', enabled: true });
  });
});
