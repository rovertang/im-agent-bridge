import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveKitWorkspace, runKitInstall, runKitList, runKitSync } from '../../../src/cli/commands/kit';
import { runProfileCreate } from '../../../src/cli/commands/profile';
import { loadRootConfig } from '../../../src/config/profile-store';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function root(prefix = 'bridge-kit-cli-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

async function fakeKit(directory: string): Promise<string> {
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(join(directory, 'scripts'), { recursive: true });
  await writeFile(
    join(directory, 'kit.json'),
    JSON.stringify({
      id: 'notes', name: '笔记', version: '1.0.0', protocolVersion: 1,
      kind: 'agent-kit', description: '存笔记', entry: 'scripts/notes.py',
    }),
  );
  await writeFile(join(directory, 'AGENTS.md'), '# 笔记\n');
  await writeFile(join(directory, 'scripts', 'notes.py'), 'print(1)\n');
  return directory;
}

describe('kit CLI', () => {
  it('installs into the profile default workspace and scaffolds AGENTS.md first', async () => {
    const dir = await root();
    await runProfileCreate('wx', { rootDir: dir, agent: 'claude', channel: 'weixin' });
    const loaded = await loadRootConfig(join(dir, 'config.json'));
    const workspace = loaded?.profiles.wx?.workspaces.default;
    expect(workspace).toBeTruthy();

    const source = await fakeKit(join(dir, 'source'));
    const result = await runKitInstall(source, { rootDir: dir, profile: 'wx' });

    expect(result.id).toBe('notes');
    const agents = await readFile(join(workspace!, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('## 已安装能力（kits）');
    expect(agents).toContain('kits/notes/');
    await expect(readFile(join(workspace!, 'kits', 'notes', 'scripts', 'notes.py'), 'utf8')).resolves.toContain('print(1)');
  });

  it('falls back to the single configured profile and supports an explicit workspace', async () => {
    const dir = await root();
    await runProfileCreate('only', { rootDir: dir, agent: 'claude', channel: 'weixin' });
    const resolved = await resolveKitWorkspace({ rootDir: dir });
    expect(resolved.profile).toBe('only');

    const standalone = join(dir, 'standalone');
    const explicit = await resolveKitWorkspace({ rootDir: dir, workspace: standalone });
    expect(explicit.workspace).toBe(standalone);
    expect(explicit.profile).toBe('only');
  });

  it('rejects a root without any way to pick a workspace', async () => {
    const dir = await root();
    await expect(resolveKitWorkspace({ rootDir: dir })).rejects.toThrow(/--profile/);
  });

  it('lists installed kits and reports sync state', async () => {
    const dir = await root();
    await runProfileCreate('wx', { rootDir: dir, agent: 'claude', channel: 'weixin' });
    const source = await fakeKit(join(dir, 'source'));
    await runKitInstall(source, { rootDir: dir, profile: 'wx' });

    // A new profile already carries the bundled kits, so assert membership
    // rather than an exact list.
    const kits = await runKitList({ rootDir: dir, profile: 'wx', json: true });
    expect(kits.map((kit) => kit.id)).toEqual(expect.arrayContaining(['notes']));
    await expect(runKitSync({ rootDir: dir, profile: 'wx' })).resolves.toMatchObject({ changed: false });
  });
});
