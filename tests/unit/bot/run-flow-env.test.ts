import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeCapability } from '../../../src/agent/capability';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { ProcessPool } from '../../../src/bot/process-pool';
import { startRunFlow } from '../../../src/bot/run-flow';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { RunExecutor } from '../../../src/runtime/run-executor';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

/**
 * Agent kits resolve `data/` from the directory the run actually uses, so the
 * bridge has to export it. This guards the env every tool inside a session sees.
 */
describe('agent run environment', () => {
  it('exports the resolved workspace to the agent process', async () => {
    const harness = await createHarness();
    const workspaceRealpath = await realpath(harness.tmp.workspace);
    harness.workspaces.setCwd('chat-1', workspaceRealpath);

    const result = await startRunFlow({
      scopeId: 'chat-1',
      scope: { source: 'im', chatId: 'chat-1', actorId: 'ou_user' },
      prompt: 'hello',
      attachments: [],
      access: { ok: true, reason: 'allowed-user' },
      capability: claudeCapability(harness.profileConfig),
      profileConfig: harness.profileConfig,
      sessions: harness.sessions,
      workspaces: harness.workspaces,
      executor: harness.executor,
      now: 1_700_000_000_000,
    });
    expect(result.ok).toBe(true);

    const opts = harness.agent.runs[0]?.opts;
    expect(opts?.env?.LARK_CHANNEL_WORKSPACE).toBe(workspaceRealpath);
    if (result.ok) await drain(result.execution.subscribe());
  });
});

async function createHarness(): Promise<{
  tmp: TmpProfile;
  agent: FakeAgentAdapter;
  executor: RunExecutor;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
}> {
  const tmp = await createTmpProfile('bridge-run-env-');
  const agent = new FakeAgentAdapter({ events: [{ type: 'done', terminationReason: 'normal' }] });
  const executor = new RunExecutor({
    agent,
    pool: new ProcessPool(() => 1),
    activeRuns: new ActiveRuns(),
    createRunId: () => 'run-1',
    now: () => 1_700_000_000_000,
    postDoneExitGraceMs: 1,
  });
  const base = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: { app: { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' } },
  });
  const profileConfig = { ...base, workspaces: { ...base.workspaces, default: tmp.workspace } };
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  cleanups.push(async () => {
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  return { tmp, agent, executor, sessions, workspaces, profileConfig };
}

async function drain(events: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of events) void _event;
}
