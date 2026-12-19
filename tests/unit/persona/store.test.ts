import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizePersona } from '../../../src/persona/config';
import {
  countEffectiveChars,
  extractMarkdownSection,
  inspectPersonaWorkspace,
  listPersonaSnapshots,
  rollbackPersonaFile,
  scaffoldPersonaFiles,
  truncateForBudget,
  USER_BOUNDARY_HEADING,
  writePersonaFile,
} from '../../../src/persona/store';

const roots: string[] = [];

async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-persona-store-'));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('persona store', () => {
  it('counts effective characters excluding HTML comments and extra blank lines', () => {
    const md = '# 标题\n\n<!-- 这里是很多很多引导注释，不该算进字数预算 -->\n\n\n正文内容\n';
    expect(countEffectiveChars(md)).toBe(Array.from('# 标题\n\n正文内容').length);
  });

  it('scaffolds missing files idempotently without overwriting existing edits', async () => {
    const ws = await makeWorkspace();
    const first = await scaffoldPersonaFiles(ws);
    expect(first.created).toEqual(['SOUL.md', 'USER.md', 'MEMORY.md']);

    await writeFile(join(ws, 'SOUL.md'), '# 自定义人设\n', 'utf8');
    const second = await scaffoldPersonaFiles(ws);
    expect(second.created).toEqual([]);
    expect(await readFile(join(ws, 'SOUL.md'), 'utf8')).toBe('# 自定义人设\n');
  });

  it('creates snapshots on write, prunes old snapshots, and supports rollback', async () => {
    const ws = await makeWorkspace();
    await scaffoldPersonaFiles(ws);

    for (let i = 1; i <= 12; i++) {
      await writePersonaFile(ws, 'memory', `# MEMORY\n\n## 长期记忆\n- version ${i}\n`, {
        now: new Date(Date.UTC(2026, 11, 19, 10, 0, i)),
      });
    }

    const snapshots = await listPersonaSnapshots(ws, 'memory');
    expect(snapshots.length).toBe(10);

    // Latest snapshot should contain version 11 (backed up when version 12 was written).
    const rolled = await rollbackPersonaFile(ws, 'memory');
    expect(rolled.restoredFrom).toBe(snapshots[0]!.name);
    expect(await readFile(join(ws, 'MEMORY.md'), 'utf8')).toContain('version 11');
  });

  it('protects USER.md memory boundaries when preserveUserBoundaries is enabled', async () => {
    const ws = await makeWorkspace();
    await scaffoldPersonaFiles(ws);

    const original = await readFile(join(ws, 'USER.md'), 'utf8');
    const boundary = extractMarkdownSection(original, USER_BOUNDARY_HEADING);
    expect(boundary).toBeTruthy();

    // Editing the profile section while keeping boundaries intact succeeds.
    const validUpdate = original.replace(
      '<!-- 称呼、沟通偏好、作息、常用工具或关注领域等 -->',
      '- 偏好简洁直接的回复',
    );
    const res = await writePersonaFile(ws, 'user', validUpdate, { preserveUserBoundaries: true });
    expect(res.changed).toBe(true);

    // Altering or relaxing the boundary section is rejected.
    const weakened = validUpdate.replace('L0 绝不记录', '什么都可以记录');
    await expect(
      writePersonaFile(ws, 'user', weakened, { preserveUserBoundaries: true }),
    ).rejects.toThrow(/记忆边界/);
  });

  it('truncates MEMORY.md by preserving long-term memories before trimming recent items', () => {
    const longTerm = '# MEMORY\n\n## 长期记忆\n- 核心长期事实 A\n- 核心长期事实 B';
    const recent = Array.from({ length: 40 }, (_, i) => `- [2026-12-${String((i % 28) + 1).padStart(2, '0')}] 近期动态条目编号 ${i + 1}`).join('\n');
    const full = `${longTerm}\n\n## 近期动态\n${recent}`;

    const truncated = truncateForBudget(full, 220, 'memory');
    expect(truncated.truncated).toBe(true);
    expect(truncated.text).toContain('核心长期事实 A');
    expect(truncated.text).toContain('核心长期事实 B');
    expect(truncated.text).toContain('近期动态条目编号 40');
    expect(truncated.text).not.toContain('近期动态条目编号 1\n');
  });

  it('inspects workspace watermarks accurately', async () => {
    const ws = await makeWorkspace();
    const cfg = normalizePersona({
      budgets: { soul: 500, user: 500, memory: 500 },
      compactThreshold: 0.8,
    });
    await writeFile(join(ws, 'MEMORY.md'), `# MEMORY\n\n${'记'.repeat(420)}\n`, 'utf8');

    const stats = await inspectPersonaWorkspace(ws, cfg);
    expect(stats.memory.exists).toBe(true);
    expect(stats.memory.overThreshold).toBe(true);
    expect(stats.soul.exists).toBe(false);
    expect(stats.soul.overThreshold).toBe(false);
  });
});
