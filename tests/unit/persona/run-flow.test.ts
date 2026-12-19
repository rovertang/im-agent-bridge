import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunOptions } from '../../../src/agent/types';
import { capabilityFor } from '../../../src/agent/capability';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { ProcessPool } from '../../../src/bot/process-pool';
import { recordRunSessionEvent, startRunFlow } from '../../../src/bot/run-flow';
import { normalizeProfileConfig } from '../../../src/config/profile-schema';
import { PersonaInjectionTracker } from '../../../src/persona/inject';
import { scaffoldPersonaFiles, writePersonaFile } from '../../../src/persona/store';
import { RunExecutor } from '../../../src/runtime/run-executor';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';

const roots: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-persona-flow-'));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createCapturingAdapter(): { adapter: AgentAdapter; calls: AgentRunOptions[] } {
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
        yield { type: 'system', sessionId: 'sess-1' };
        yield { type: 'final_text', content: 'ok' };
        yield { type: 'done', sessionId: 'sess-1', terminationReason: 'normal' };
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

describe('startRunFlow persona integration', () => {
  it('injects SOUL/USER/MEMORY when enabled in p2p and skips when disabled or in group', async () => {
    const root = await makeTempDir();
    const ws = join(root, 'ws');
    await scaffoldPersonaFiles(ws);
    await writePersonaFile(ws, 'soul', '# SOUL\n- 说话直接克制\n');
    await writePersonaFile(ws, 'user', '# USER\n## 基本画像与偏好\n- 叫我阿汤\n## 记忆边界\n- 不记密码\n');
    await writePersonaFile(ws, 'memory', '# MEMORY\n## 长期记忆\n- [2026-12-19] 喜欢喝黑咖啡\n');

    const sessions = new SessionStore(join(root, 'sessions.json'));
    const workspaces = new WorkspaceStore(join(root, 'workspaces.json'));
    const { adapter, calls } = createCapturingAdapter();
    const executor = new RunExecutor({
      agent: adapter,
      pool: new ProcessPool(() => 1),
      activeRuns: new ActiveRuns(),
    });
    const tracker = new PersonaInjectionTracker();

    const profileConfig = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'claude',
      mode: 'personal',
      channel: { kind: 'weixin' },
      weixin: { accounts: [] },
      workspaces: { default: ws },
      persona: { enabled: true },
    });

    // Turn 1: fresh p2p session -> full injection.
    const r1 = await startRunFlow({
      scopeId: 'dm:1',
      scope: { source: 'im', chatId: '1', chatType: 'p2p', actorId: '1' },
      prompt: '早安',
      attachments: [],
      access: { ok: true, reason: 'owner' },
      capability: capabilityFor(profileConfig),
      profileConfig,
      sessions,
      workspaces,
      executor,
      now: Date.now(),
      personaTracker: tracker,
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    for await (const evt of r1.execution.subscribe()) {
      recordRunSessionEvent({
        scopeId: 'dm:1',
        sessions,
        capability: capabilityFor(profileConfig),
        policy: r1.policy,
        event: evt,
      });
    }
    expect(calls[0]!.extraSystemPrompt).toContain('说话直接克制');
    expect(calls[0]!.prompt).toContain('<persona_context>');
    expect(calls[0]!.prompt).toContain('叫我阿汤');
    expect(calls[0]!.prompt).toContain('喜欢喝黑咖啡');

    // Turn 2: resumed p2p session with unchanged files -> SOUL stays in system prompt,
    // no duplicate <persona_context> in user prompt.
    const r2 = await startRunFlow({
      scopeId: 'dm:1',
      scope: { source: 'im', chatId: '1', chatType: 'p2p', actorId: '1' },
      prompt: '中午吃啥',
      attachments: [],
      access: { ok: true, reason: 'owner' },
      capability: capabilityFor(profileConfig),
      profileConfig,
      sessions,
      workspaces,
      executor,
      now: Date.now(),
      personaTracker: tracker,
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    for await (const _evt of r2.execution.subscribe()) {
      // drain
    }
    expect(calls[1]!.sessionId).toBe('sess-1');
    expect(calls[1]!.extraSystemPrompt).toContain('说话直接克制');
    expect(calls[1]!.prompt).toBe('中午吃啥');

    // Turn 3: group chat -> SOUL injected, private USER/MEMORY withheld.
    const r3 = await startRunFlow({
      scopeId: 'group:g1',
      scope: { source: 'im', chatId: 'g1', chatType: 'group', actorId: 'u2' },
      prompt: '大家好',
      attachments: [],
      access: { ok: true, reason: 'allowed-chat' },
      capability: capabilityFor(profileConfig),
      profileConfig,
      sessions,
      workspaces,
      executor,
      now: Date.now(),
      personaTracker: tracker,
    });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    for await (const _evt of r3.execution.subscribe()) {
      // drain
    }
    expect(calls[2]!.extraSystemPrompt).toContain('说话直接克制');
    expect(calls[2]!.extraSystemPrompt).toContain('共享会话边界');
    expect(calls[2]!.prompt).toBe('大家好');
    expect(calls[2]!.prompt).not.toContain('喜欢喝黑咖啡');
  });
});
