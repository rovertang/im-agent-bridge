import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runProfileCreate, runProfileInitWorkspace } from '../../../src/cli/commands/profile';
import { WORKSPACE_CLAUDE_IMPORT } from '../../../src/workspace/scaffold';
import { loadRootConfig } from '../../../src/config/profile-store';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function profileWorkspace(root: string, name: string): Promise<string> {
  const loaded = await loadRootConfig(join(root, 'config.json'));
  const workspace = loaded?.profiles[name]?.workspaces.default;
  if (!workspace) throw new Error('profile has no workspace');
  return workspace;
}

describe('profile init-workspace', () => {
  it('seeds a workspace that predates the scaffold and never overwrites it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-init-workspace-'));
    roots.push(root);
    await runProfileCreate('wx', { rootDir: root, agent: 'claude', channel: 'weixin' });
    const workspace = await profileWorkspace(root, 'wx');

    // Simulate a workspace created before the scaffold existed.
    await rm(join(workspace, 'AGENTS.md'));
    await rm(join(workspace, 'CLAUDE.md'));

    await runProfileInitWorkspace('wx', { rootDir: root });
    await expect(readFile(join(workspace, 'AGENTS.md'), 'utf8')).resolves.toContain('工作区约定');
    await expect(readFile(join(workspace, 'CLAUDE.md'), 'utf8')).resolves.toBe(WORKSPACE_CLAUDE_IMPORT);

    // A user-edited contract must survive a second run: only the marked kit
    // routing block is ever appended, and it must not be duplicated.
    await writeFile(join(workspace, 'AGENTS.md'), 'custom\n');
    await runProfileInitWorkspace('wx', { rootDir: root });
    const once = await readFile(join(workspace, 'AGENTS.md'), 'utf8');
    expect(once.startsWith('custom\n')).toBe(true);
    expect(once).toContain('## 已安装能力（kits）');
    await runProfileInitWorkspace('wx', { rootDir: root });
    await expect(readFile(join(workspace, 'AGENTS.md'), 'utf8')).resolves.toBe(once);
  });

  it('rejects an unknown profile', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-init-workspace-'));
    roots.push(root);
    await runProfileCreate('wx', { rootDir: root, agent: 'claude', channel: 'weixin' });

    await expect(runProfileInitWorkspace('nope', { rootDir: root })).rejects.toThrow(/profile not found/);
  });
});
