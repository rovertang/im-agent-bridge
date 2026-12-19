import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunOptions } from '../../../src/agent/types';
import { capabilityFor } from '../../../src/agent/capability';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { ProcessPool } from '../../../src/bot/process-pool';
import { normalizeProfileConfig } from '../../../src/config/profile-schema';
import {
  buildPersonaCompactionPrompt,
  planPersonaCompaction,
  runPersonaCompactionIfNeeded,
} from '../../../src/persona/compact';
import { normalizePersona } from '../../../src/persona/config';
import { writePersonaFile } from '../../../src/persona/store';
import { RunExecutor } from '../../../src/runtime/run-executor';

const roots: string[] = [];

async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-persona-compact-'));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createFakeAdapter(
  handler: (opts: AgentRunOptions) => Promise<string>,
): { adapter: AgentAdapter; calls: AgentRunOptions[] } {
  const calls: AgentRunOptions[] = [];
  const adapter: AgentAdapter = {
    id: 'claude',
    displayName: 'FakeClaude',
    async isAvailable() {
      return true;
    },
    run(opts: AgentRunOptions): AgentRun {
      calls.push(opts);
      async function* stream(): AsyncGenerator<AgentEvent> {
        const reply = await handler(opts);
        yield { type: 'final_text', content: reply };
        yield { type: 'done', terminationReason: 'normal' };
      }
      return {
        runId: opts.runId,
        events: stream(),
        async stop() {},
        async waitForExit() {
          return true;
        },
      };
    },
  };
  return { adapter, calls };
}

describe('persona watermark compaction', () => {
  it('selects MEMORY.md and USER.md above watermark and never auto-compacts SOUL.md', async () => {
    const ws = await makeWorkspace();
    const cfg = normalizePersona({
      budgets: { soul: 500, user: 500, memory: 500 },
      compactThreshold: 0.8,
      compactTarget: 0.55,
    });
    await writeFile(join(ws, 'SOUL.md'), `# SOUL\n\n${'魂'.repeat(450)}\n`, 'utf8');
    await writeFile(join(ws, 'USER.md'), `# USER\n\n${'户'.repeat(200)}\n`, 'utf8');
    await writeFile(join(ws, 'MEMORY.md'), `# MEMORY\n\n${'忆'.repeat(420)}\n`, 'utf8');

    const plan = await planPersonaCompaction(ws, cfg, 1_700_000_000_000);
    expect(plan.targets.map((t) => t.kind)).toEqual(['memory']);

    const prompt = buildPersonaCompactionPrompt(plan.targets, cfg, new Date('2026-12-19T12:00:00Z'));
    expect(prompt).toContain('MEMORY.md');
    expect(prompt).toContain('严禁修改 `SOUL.md`');
    expect(prompt).toContain('275 字');
  });

  it('runs isolated compaction, returns summary on change, and respects cooldown afterward', async () => {
    const ws = await makeWorkspace();
    await writeFile(join(ws, 'MEMORY.md'), `# MEMORY\n\n## 近期动态\n${'忆'.repeat(420)}\n`, 'utf8');

    const profileConfig = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      mode: 'personal',
      channel: { kind: 'weixin' },
      weixin: { accounts: [] },
      workspaces: { default: ws },
      persona: {
        enabled: true,
        budgets: { soul: 500, user: 500, memory: 500 },
        compactThreshold: 0.8,
        compactTarget: 0.55,
        cooldownHours: 24,
      },
    });

    const { adapter, calls } = createFakeAdapter(async () => {
      await writePersonaFile(ws, 'memory', '# MEMORY\n\n## 长期记忆\n- 精简后的记忆\n');
      return 'MEMORY.md 已从 87% 精简至 5%，清理了冗余项。\n如需恢复，请回复「撤销上次记忆整理」。';
    });
    let now = 1_700_000_000_000;
    const executor = new RunExecutor({
      agent: adapter,
      pool: new ProcessPool(() => 1),
      activeRuns: new ActiveRuns(),
      now: () => now,
    });
    const res1 = await runPersonaCompactionIfNeeded({
      workspace: ws,
      scopeId: 'wx:peer1',
      scope: { source: 'im', chatId: 'peer1', chatType: 'p2p', actorId: 'peer1' },
      access: { ok: true, reason: 'owner' },
      capability: capabilityFor(profileConfig),
      profileConfig,
      executor,
      profileName: 'wx',
      now: () => now,
    });

    expect(res1.ran).toBe(true);
    expect(res1.changed).toBe(true);
    expect(res1.summary).toContain('精简至 5%');
    // Must run in an isolated session (never reusing user's sessionId/threadId).
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sessionId).toBeUndefined();
    expect(calls[0]!.threadId).toBeUndefined();

    // Even if MEMORY.md grows back above threshold immediately, cooldown blocks thrashing.
    await writeFile(join(ws, 'MEMORY.md'), `# MEMORY\n\n## 近期动态\n${'新'.repeat(430)}\n`, 'utf8');
    now += 60_000; // only 1 minute later
    const res2 = await runPersonaCompactionIfNeeded({
      workspace: ws,
      scopeId: 'wx:peer1',
      scope: { source: 'im', chatId: 'peer1', chatType: 'p2p', actorId: 'peer1' },
      access: { ok: true, reason: 'owner' },
      capability: capabilityFor(profileConfig),
      profileConfig,
      executor,
      profileName: 'wx',
      now: () => now,
    });
    expect(res2.ran).toBe(false);
    expect(calls).toHaveLength(1);

    // After cooldown expires (>24h), compaction runs again.
    now += 25 * 3_600_000;
    const res3 = await runPersonaCompactionIfNeeded({
      workspace: ws,
      scopeId: 'wx:peer1',
      scope: { source: 'im', chatId: 'peer1', chatType: 'p2p', actorId: 'peer1' },
      access: { ok: true, reason: 'owner' },
      capability: capabilityFor(profileConfig),
      profileConfig,
      executor,
      profileName: 'wx',
      now: () => now,
    });
    expect(res3.ran).toBe(true);
    expect(calls).toHaveLength(2);
  });
});
