import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizePersona } from '../../../src/persona/config';
import {
  buildPersonaInjection,
  isPrivatePersonaContext,
  PersonaInjectionTracker,
} from '../../../src/persona/inject';
import { scaffoldPersonaFiles, writePersonaFile } from '../../../src/persona/store';

const roots: string[] = [];

async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-persona-inject-'));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('persona injection', () => {
  it('enforces fail-closed privacy boundaries for personal vs team/group contexts', () => {
    expect(isPrivatePersonaContext({ mode: 'personal' }, { chatType: 'p2p' })).toBe(true);
    expect(isPrivatePersonaContext({ mode: 'personal' }, { chatType: 'group' })).toBe(false);
    expect(isPrivatePersonaContext({ mode: 'personal' }, {})).toBe(false);
    expect(isPrivatePersonaContext({ mode: 'team' }, { chatType: 'p2p' })).toBe(false);
  });

  it('injects SOUL.md always, and injects USER.md + MEMORY.md incrementally in private sessions', async () => {
    const ws = await makeWorkspace();
    await scaffoldPersonaFiles(ws);
    await writePersonaFile(ws, 'user', '# USER\n\n## 基本画像与偏好\n- 喜欢极简回答\n\n## 记忆边界\n- 不记密码\n');
    await writePersonaFile(ws, 'memory', '# MEMORY\n\n## 长期记忆\n- [2026-12-19] 正在做桥接项目\n');

    const cfg = normalizePersona({ enabled: true });
    const tracker = new PersonaInjectionTracker();

    // Turn 1: fresh private session -> injects both system SOUL and context USER + MEMORY.
    const turn1 = await buildPersonaInjection({
      workspace: ws,
      config: cfg,
      isPrivate: true,
      scopeId: 'dm:user1',
      isFreshSession: true,
      tracker,
    });
    expect(turn1.extraSystemPrompt).toContain('SOUL.md');
    expect(turn1.extraSystemPrompt).toContain('记忆准入四门');
    expect(turn1.contextPrefix).toContain('喜欢极简回答');
    expect(turn1.contextPrefix).toContain('正在做桥接项目');

    // Turn 2: resumed session, no file change -> skips redundant context prefix.
    const turn2 = await buildPersonaInjection({
      workspace: ws,
      config: cfg,
      isPrivate: true,
      scopeId: 'dm:user1',
      isFreshSession: false,
      tracker,
    });
    expect(turn2.extraSystemPrompt).toContain('SOUL.md');
    expect(turn2.contextPrefix).toBeUndefined();

    // Turn 3: MEMORY.md updated on disk -> hot-reloads context prefix even mid-session.
    await writePersonaFile(ws, 'memory', '# MEMORY\n\n## 长期记忆\n- [2026-12-19] 记忆已更新\n');
    const turn3 = await buildPersonaInjection({
      workspace: ws,
      config: cfg,
      isPrivate: true,
      scopeId: 'dm:user1',
      isFreshSession: false,
      tracker,
    });
    expect(turn3.contextPrefix).toContain('记忆已更新');
  });

  it('never leaks USER.md or MEMORY.md into group/team sessions', async () => {
    const ws = await makeWorkspace();
    await scaffoldPersonaFiles(ws);
    await writePersonaFile(ws, 'memory', '# MEMORY\n\n## 长期记忆\n- 极度私密个人近况\n');

    const cfg = normalizePersona({ enabled: true });
    const groupRes = await buildPersonaInjection({
      workspace: ws,
      config: cfg,
      isPrivate: false,
      scopeId: 'group:g1',
      isFreshSession: true,
    });
    expect(groupRes.extraSystemPrompt).toContain('SOUL.md');
    expect(groupRes.extraSystemPrompt).toContain('共享会话边界');
    expect(groupRes.extraSystemPrompt).not.toContain('极度私密个人近况');
    expect(groupRes.contextPrefix).toBeUndefined();
  });

  it('adds a one-shot SOUL.md watermark notice for user confirmation when SOUL exceeds threshold', async () => {
    const ws = await makeWorkspace();
    const cfg = normalizePersona({
      budgets: { soul: 500, user: 500, memory: 500 },
      compactThreshold: 0.8,
      compactTarget: 0.55,
    });
    await writeFile(join(ws, 'SOUL.md'), `# SOUL\n\n${'魂'.repeat(430)}\n`, 'utf8');
    const tracker = new PersonaInjectionTracker();

    const first = await buildPersonaInjection({
      workspace: ws,
      config: cfg,
      isPrivate: true,
      scopeId: 'dm:u1',
      isFreshSession: false,
      tracker,
    });
    expect(first.contextPrefix).toContain('SOUL.md 水位提醒');
    expect(first.contextPrefix).toContain('不要自行静默修改 SOUL.md');

    // Second turn with same SOUL hash does not repeat the reminder.
    const second = await buildPersonaInjection({
      workspace: ws,
      config: cfg,
      isPrivate: true,
      scopeId: 'dm:u1',
      isFreshSession: false,
      tracker,
    });
    expect(second.contextPrefix).toBeUndefined();
  });
});
