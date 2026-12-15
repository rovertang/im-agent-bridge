import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readKitManifest } from '../../../src/kits/manifest';
import {
  KitError,
  installKit,
  kitDataDirectory,
  listInstalledKits,
  readKitLock,
  syncWorkspaceAgents,
  uninstallKit,
  updateKit,
} from '../../../src/kits/store';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function writeKit(
  directory: string,
  options: { version?: string; description?: string; entry?: string } = {},
): Promise<void> {
  await mkdir(join(directory, 'scripts'), { recursive: true });
  await writeFile(
    join(directory, 'kit.json'),
    JSON.stringify({
      id: 'notes',
      name: '笔记',
      version: options.version ?? '1.0.0',
      protocolVersion: 1,
      kind: 'agent-kit',
      description: options.description ?? '把确认后的笔记存成 Markdown',
      entry: 'scripts/notes.py',
      requires: { python: '3.10' },
      provides: ['notes.records'],
    }),
  );
  await writeFile(join(directory, 'AGENTS.md'), '# 笔记\n\n规则 v' + (options.version ?? '1.0.0') + '\n');
  await writeFile(join(directory, 'scripts', 'notes.py'), 'print("v' + (options.version ?? '1.0.0') + '")\n');
  await writeFile(join(directory, 'scripts', 'config.json'), '{"template":"seed"}\n');
}

async function workspaceWithAgents(): Promise<string> {
  const workspace = await tempRoot('bridge-kit-ws-');
  await writeFile(join(workspace, 'AGENTS.md'), '# 我的约定\n\n用户自己写的内容。\n');
  return workspace;
}

describe('kit manifest', () => {
  it('rejects an entry that escapes the kit directory', async () => {
    const kit = await tempRoot('bridge-kit-src-');
    await writeKit(kit);
    await writeFile(
      join(kit, 'kit.json'),
      JSON.stringify({
        id: 'notes', name: '笔记', version: '1.0.0', protocolVersion: 1,
        kind: 'agent-kit', description: 'x', entry: '../outside.py',
      }),
    );
    await expect(readKitManifest(kit)).rejects.toThrow(/inside the kit/);
  });

  it('rejects a manifest that is not an agent kit', async () => {
    const kit = await tempRoot('bridge-kit-src-');
    await writeKit(kit);
    await writeFile(
      join(kit, 'kit.json'),
      JSON.stringify({ id: 'notes', name: 'n', version: '1.0.0', protocolVersion: 1, kind: 'script', description: 'x' }),
    );
    await expect(readKitManifest(kit)).rejects.toThrow(/agent-kit/);
  });
});

describe('kit store', () => {
  it('installs a kit, records it, and routes it from AGENTS.md without touching user text', async () => {
    const workspace = await workspaceWithAgents();
    const source = await tempRoot('bridge-kit-src-');
    await writeKit(source);

    const { manifest, replaced } = await installKit(workspace, source);

    expect(manifest.id).toBe('notes');
    expect(replaced).toBe(false);
    await expect(readFile(join(workspace, 'kits', 'notes', 'kit.json'), 'utf8')).resolves.toContain('"notes"');
    await expect(readFile(join(workspace, 'kits', 'notes', 'scripts', 'notes.py'), 'utf8')).resolves.toContain('v1.0.0');

    const agents = await readFile(join(workspace, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('用户自己写的内容。');
    expect(agents).toContain('## 已安装能力（kits）');
    expect(agents).toContain('`kits/notes/`（笔记 v1.0.0');
    expect(agents.match(/已安装能力/g)).toHaveLength(1);

    const lock = await readKitLock(workspace);
    expect(lock.kits.notes).toMatchObject({ id: 'notes', version: '1.0.0', name: '笔记' });

    // Re-running the sync must be a no-op: the block is regenerated, not appended twice.
    await expect(syncWorkspaceAgents(workspace)).resolves.toEqual({ changed: false });
  });

  it('refuses a second install and keeps data when forced', async () => {
    const workspace = await workspaceWithAgents();
    const source = await tempRoot('bridge-kit-src-');
    await writeKit(source);
    await installKit(workspace, source);
    await mkdir(kitDataDirectory(workspace, 'notes'), { recursive: true });
    await writeFile(join(kitDataDirectory(workspace, 'notes'), '2026.md'), '# 我的笔记\n');

    await expect(installKit(workspace, source)).rejects.toThrow(KitError);
    const { replaced } = await installKit(workspace, source, { force: true });
    expect(replaced).toBe(true);
    await expect(readFile(join(kitDataDirectory(workspace, 'notes'), '2026.md'), 'utf8')).resolves.toContain('我的笔记');
  });

  it('updates code and docs but preserves the data directory', async () => {
    const workspace = await workspaceWithAgents();
    const source = await tempRoot('bridge-kit-src-');
    await writeKit(source);
    await installKit(workspace, source);
    await mkdir(kitDataDirectory(workspace, 'notes'), { recursive: true });
    await writeFile(join(kitDataDirectory(workspace, 'notes'), 'keep.md'), 'keep\n');

    const next = await tempRoot('bridge-kit-src2-');
    await writeKit(next, { version: '1.1.0', description: '改过的说明' });
    const { manifest } = await updateKit(workspace, next);

    expect(manifest.version).toBe('1.1.0');
    await expect(readFile(join(workspace, 'kits', 'notes', 'scripts', 'notes.py'), 'utf8')).resolves.toContain('v1.1.0');
    await expect(readFile(join(kitDataDirectory(workspace, 'notes'), 'keep.md'), 'utf8')).resolves.toBe('keep\n');
    const agents = await readFile(join(workspace, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('v1.1.0');
    expect(agents).not.toContain('v1.0.0');
    const kits = await listInstalledKits(workspace);
    expect(kits.map((kit) => kit.version)).toEqual(['1.1.0']);
  });

  it('refuses to delete data without --purge-data and cleans the AGENTS block afterwards', async () => {
    const workspace = await workspaceWithAgents();
    const source = await tempRoot('bridge-kit-src-');
    await writeKit(source);
    await installKit(workspace, source);
    await mkdir(kitDataDirectory(workspace, 'notes'), { recursive: true });
    await writeFile(join(kitDataDirectory(workspace, 'notes'), 'keep.md'), 'keep\n');

    await expect(uninstallKit(workspace, 'notes')).rejects.toThrow(/--purge-data/);
    await uninstallKit(workspace, 'notes', { purgeData: true });

    const agents = await readFile(join(workspace, 'AGENTS.md'), 'utf8');
    expect(agents).toBe('# 我的约定\n\n用户自己写的内容。\n');
    await expect(readKitLock(workspace).then((lock) => lock.kits)).resolves.toEqual({});
    await expect(readFile(join(workspace, 'kits', 'notes', 'kit.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('merges a local AGENTS.md edit with the new version instead of overwriting it', async () => {
    const workspace = await workspaceWithAgents();
    const source = await tempRoot('bridge-kit-src-');
    await writeKit(source);
    await installKit(workspace, source);

    const kitAgents = join(workspace, 'kits', 'notes', 'AGENTS.md');
    // Local edit at the top, upstream edit at the bottom: a clean merge.
    await writeFile(kitAgents, '# 笔记（我加的标题）\n\n规则 v1.0.0\n\n本地补充一行。\n');

    const next = await tempRoot('bridge-kit-src2-');
    await writeKit(next, { version: '1.1.0' });
    await writeFile(join(next, 'AGENTS.md'), '# 笔记\n\n规则 v1.1.0\n');

    const { report } = await updateKit(workspace, next);
    const merged = await readFile(kitAgents, 'utf8');
    expect(report.merged).toEqual(['AGENTS.md']);
    expect(merged).toContain('我加的标题');
    expect(merged).toContain('本地补充一行。');
    expect(merged).toContain('v1.1.0');
    expect(report.conflicts).toEqual([]);
  });

  it('keeps the local version and writes a conflict file when both sides edit the same line', async () => {
    const workspace = await workspaceWithAgents();
    const source = await tempRoot('bridge-kit-src-');
    await writeKit(source);
    await installKit(workspace, source);

    const kitAgents = join(workspace, 'kits', 'notes', 'AGENTS.md');
    await writeFile(kitAgents, '# 笔记\n\n本地规则\n');

    const next = await tempRoot('bridge-kit-src2-');
    await writeKit(next, { version: '1.1.0' });
    await writeFile(join(next, 'AGENTS.md'), '# 笔记\n\n上游规则\n');

    const { report } = await updateKit(workspace, next);
    expect(report.conflicts).toEqual([{ file: 'AGENTS.md', newFile: 'AGENTS.md.new' }]);
    await expect(readFile(kitAgents, 'utf8')).resolves.toBe('# 笔记\n\n本地规则\n');
    const conflictFile = await readFile(`${kitAgents}.new`, 'utf8');
    expect(conflictFile).toContain('<<<<<<< 本地修改');
    expect(conflictFile).toContain('上游规则');
  });

  it('keeps a hand-edited script and drops the new version next to it', async () => {
    const workspace = await workspaceWithAgents();
    const source = await tempRoot('bridge-kit-src-');
    await writeKit(source);
    await installKit(workspace, source);

    const script = join(workspace, 'kits', 'notes', 'scripts', 'notes.py');
    await writeFile(script, 'print("my local patch")\n');

    const next = await tempRoot('bridge-kit-src2-');
    await writeKit(next, { version: '1.1.0' });
    const { report } = await updateKit(workspace, next);
    expect(report.kept).toEqual(['scripts/notes.py']);
    await expect(readFile(script, 'utf8')).resolves.toBe('print("my local patch")\n');
    await expect(readFile(`${script}.new`, 'utf8')).resolves.toContain('v1.1.0');
  });

  it('overwrites local edits with --force', async () => {
    const workspace = await workspaceWithAgents();
    const source = await tempRoot('bridge-kit-src-');
    await writeKit(source);
    await installKit(workspace, source);
    const kitAgents = join(workspace, 'kits', 'notes', 'AGENTS.md');
    await writeFile(kitAgents, '# 本地版本\n');

    const next = await tempRoot('bridge-kit-src2-');
    await writeKit(next, { version: '1.1.0' });
    await updateKit(workspace, next, { force: true });
    await expect(readFile(kitAgents, 'utf8')).resolves.toContain('v1.1.0');
  });

  it('skips VCS caches when copying sources', async () => {
    const workspace = await workspaceWithAgents();
    const source = await tempRoot('bridge-kit-src-');
    await writeKit(source);
    await mkdir(join(source, '__pycache__'), { recursive: true });
    await writeFile(join(source, '__pycache__', 'x.pyc'), 'x');
    await installKit(workspace, source);
    await expect(readFile(join(workspace, 'kits', 'notes', '__pycache__', 'x.pyc'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
