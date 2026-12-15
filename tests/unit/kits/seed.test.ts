import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { kitsCatalogueDir, listBundledKits } from '../../../src/kits/catalogue';
import { describeSeed, seedWorkspace, seedWorkspaceIfUninitialized } from '../../../src/kits/seed';
import { listInstalledKits, uninstallKit } from '../../../src/kits/store';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'bridge-kit-seed-'));
  roots.push(root);
  return root;
}

describe('bundled kits', () => {
  it('resolves the catalogue that ships with the repository and lists every built-in kit', async () => {
    const directory = await kitsCatalogueDir();
    expect(directory).toBeTruthy();
    const kits = await listBundledKits();
    expect(kits.map((kit) => kit.id)).toEqual(
      expect.arrayContaining(['collect', 'ideas', 'ledger', 'schedules', 'todos']),
    );
  });
});

describe('workspace seeding', () => {
  it('writes the starter contract and installs every bundled kit on a fresh workspace', async () => {
    const directory = await workspace();
    const result = await seedWorkspace(directory, 'claude');

    expect(result.scaffold.created).toEqual(['AGENTS.md', 'CLAUDE.md']);
    const kits = await listInstalledKits(directory);
    expect(kits.map((kit) => kit.id)).toEqual(
      expect.arrayContaining(['collect', 'ideas', 'ledger', 'schedules', 'todos']),
    );
    const agents = await readFile(join(directory, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('## 已安装能力（kits）');
    expect(describeSeed(result)).toContain('安装能力包');
  });

  it('is idempotent and never restores a kit removed with kit uninstall', async () => {
    const directory = await workspace();
    await seedWorkspace(directory, 'claude');
    await uninstallKit(directory, 'ideas', { purgeData: true });

    const second = await seedWorkspace(directory, 'claude');
    expect(second.kits?.installed).toEqual([]);
    expect(second.scaffold.created).toEqual([]);
    await expect(readFile(join(directory, 'kits', 'ideas', 'kit.json'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('repairs a kit directory that was deleted by hand', async () => {
    const directory = await workspace();
    await seedWorkspace(directory, 'claude');
    await rm(join(directory, 'kits', 'ideas'), { recursive: true, force: true });

    const second = await seedWorkspace(directory, 'claude');
    expect(second.kits?.installed.map((kit) => kit.id)).toEqual(['ideas']);
  });

  it('leaves an already initialised workspace alone on start', async () => {
    const directory = await workspace();
    await writeFile(join(directory, 'AGENTS.md'), '# 自己的约定\n');
    await expect(seedWorkspaceIfUninitialized(directory, 'claude')).resolves.toBeUndefined();
    await expect(readFile(join(directory, 'AGENTS.md'), 'utf8')).resolves.toBe('# 自己的约定\n');
  });

  it('seeds a workspace that exists but was never initialised', async () => {
    const directory = await workspace();
    await mkdir(join(directory, 'notes'), { recursive: true });
    const result = await seedWorkspaceIfUninitialized(directory, 'claude');
    expect(result?.scaffold.created).toContain('AGENTS.md');
    await expect(readFile(join(directory, 'AGENTS.md'), 'utf8')).resolves.toContain('工作区约定');
  });
});
