import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { createRootConfig, loadRootConfig, saveRootConfig } from '../../../src/config/profile-store';
import {
  runPersonaRollback,
  runPersonaWrite,
  runProfilePersona,
} from '../../../src/cli/commands/persona';

const roots: string[] = [];

async function makeRoot(): Promise<{ rootDir: string; workspace: string }> {
  const rootDir = await mkdtemp(join(tmpdir(), 'bridge-persona-cli-'));
  roots.push(rootDir);
  const workspace = join(rootDir, 'ws');
  const paths = resolveAppPaths({ rootDir, profile: 'wx' });
  const profile = createDefaultProfileConfig({
    agentKind: 'claude',
    channel: { kind: 'weixin' },
    weixin: { accounts: [] },
  });
  profile.workspaces.default = workspace;
  const root = createRootConfig('wx', profile);
  await saveRootConfig(root, paths.configFile);
  return { rootDir, workspace };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('persona CLI commands', () => {
  it('enables persona on a profile, scaffolds workspace files, and supports disable without deleting files', async () => {
    const { rootDir, workspace } = await makeRoot();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runProfilePersona('wx', { enable: true, rootDir });

    const paths = resolveAppPaths({ rootDir, profile: 'wx' });
    const loaded = await loadRootConfig(paths.configFile);
    expect(loaded?.profiles.wx?.persona?.enabled).toBe(true);
    expect(await readFile(join(workspace, 'SOUL.md'), 'utf8')).toContain('# SOUL');
    expect(await readFile(join(workspace, 'USER.md'), 'utf8')).toContain('## 记忆边界');
    expect(await readFile(join(workspace, 'MEMORY.md'), 'utf8')).toContain('## 长期记忆');

    await runProfilePersona('wx', { disable: true, rootDir });
    const disabled = await loadRootConfig(paths.configFile);
    expect(disabled?.profiles.wx?.persona?.enabled).toBe(false);
    // Files stay intact after disable.
    expect(await readFile(join(workspace, 'SOUL.md'), 'utf8')).toContain('# SOUL');
    expect(logSpy).toHaveBeenCalled();
  });

  it('writes atomically with snapshots and rolls back cleanly', async () => {
    const { rootDir, workspace } = await makeRoot();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await runProfilePersona('wx', { enable: true, rootDir });
    await runPersonaWrite('memory', {
      workspace,
      rootDir,
      profile: 'wx',
      content: '# MEMORY\n\n## 长期记忆\n- 第一版记忆\n',
      reason: 'test-v1',
    });
    await runPersonaWrite('memory', {
      workspace,
      rootDir,
      profile: 'wx',
      content: '# MEMORY\n\n## 长期记忆\n- 第二版记忆\n',
      reason: 'test-v2',
    });
    expect(await readFile(join(workspace, 'MEMORY.md'), 'utf8')).toContain('第二版记忆');

    await runPersonaRollback('memory', { workspace, rootDir, profile: 'wx' });
    expect(await readFile(join(workspace, 'MEMORY.md'), 'utf8')).toContain('第一版记忆');
  });
});
