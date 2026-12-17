/**
 * `createWecomKfRunner` unit tests.
 *
 * The runner is exercised end-to-end through the real `RunExecutor`/run-flow
 * kernel with a scripted fake agent and a fake port, exactly like the WeChat
 * runner tests. Nothing here touches the network, and every temp profile dir is
 * removed in `afterEach`.
 */
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentAdapter, AgentEvent, AgentRun, AgentRunOptions } from '../../../src/agent/types';
import type {
  ChannelPayload,
  ChannelSendOptions,
  ChannelSendResult,
  ChannelStreamRequest,
} from '../../../src/channel/port';
import type { WecomKfAccount } from '../../../src/channel/wecom-kf/credentials';
import {
  WECOM_KF_CAPABILITIES,
  createWecomKfChannelPort,
  splitWecomKfText,
  type WecomKfChannelPort,
} from '../../../src/channel/wecom-kf/port';
import type {
  WecomKfClient,
  WecomKfInboundMessage,
  WecomKfSendMsgResponse,
  WecomKfServiceStateTransResponse,
  WecomKfSyncMsgResponse,
} from '../../../src/channel/wecom-kf/protocol/types';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import type { AccessDecision } from '../../../src/policy/access';
import { normalizeWecomKfChannelConfig } from '../../../src/channel/wecom-kf/config';
import { WecomKfAccessPolicy } from '../../../src/runtime/wecom-kf-access';
import type { ProfileRuntime } from '../../../src/runtime/profile-runtime';
import {
  RunOutboundBudget,
  WECOM_KF_DEFAULT_WELCOME,
  WECOM_KF_RECEIVED_ACK,
  WECOM_KF_MAX_RUN_OUTBOUND_MESSAGES,
  WECOM_KF_TEXT_ONLY_HINT,
  WECOM_KF_TRUNCATION_NOTE,
  createWecomKfRunner,
  formatDuration,
  formatFooter,
  planWecomKfRunText,
  wecomKfDmScope,
  type WecomKfRunner,
} from '../../../src/runtime/wecom-kf-runner';

const ACCOUNT: WecomKfAccount = {
  corpId: 'corp-test',
  openKfId: 'kf-acct-test',
  secret: 'super-secret-kf-secret',
};

const OWNER = 'wmExternalOwner_test';
const SCOPE = `kf:dm:${ACCOUNT.openKfId}:${OWNER}`;

const ALLOW: AccessDecision = { ok: true, reason: 'owner' };
const DENY: AccessDecision = { ok: false, reason: 'denied-user' };

const roots: string[] = [];
const runners: WecomKfRunner[] = [];
let clock = 1_700_000_000_000;
let messageSeq = 0;

afterEach(async () => {
  await Promise.allSettled(runners.splice(0).map((runner) => stopRunner(runner)));
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** A test that fails while a run is gated must not hang the hook forever. */
async function stopRunner(runner: WecomKfRunner): Promise<void> {
  await Promise.race([
    runner.stop(),
    new Promise<void>((resolve) => setTimeout(resolve, 2000)),
  ]);
}

// ── fakes ──────────────────────────────────────────────────────────────────

interface Gate {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Gate {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface SentMessage {
  peer: string;
  payload: ChannelPayload;
  opts?: ChannelSendOptions;
}

class FakePort implements WecomKfChannelPort {
  readonly kind = 'wecom-kf' as const;
  readonly capabilities = WECOM_KF_CAPABILITIES;
  readonly identity = { id: ACCOUNT.openKfId };
  readonly sent: SentMessage[] = [];
  readonly welcomes: Array<{ code: string; text: string }> = [];
  readonly sessionActivations: string[] = [];

  async send(
    peer: string,
    payload: ChannelPayload,
    opts?: ChannelSendOptions,
  ): Promise<ChannelSendResult> {
    this.sent.push({ peer, payload, ...(opts ? { opts } : {}) });
    return { messageId: `msg-${this.sent.length}` };
  }

  async openStream(
    _peer: string,
    _request: ChannelStreamRequest,
    _opts?: ChannelSendOptions,
  ): Promise<ChannelSendResult> {
    throw new Error('wecom-kf does not support streaming');
  }

  async recall(): Promise<void> {
    throw new Error('not used');
  }

  async addReaction(): Promise<string | undefined> {
    throw new Error('wecom-kf does not support reactions');
  }

  async removeReaction(): Promise<void> {
    throw new Error('wecom-kf does not support reactions');
  }

  async sendWelcome(code: string, text: string): Promise<void> {
    this.welcomes.push({ code, text });
  }

  async ensureSessionActive(peer: string): Promise<void> {
    this.sessionActivations.push(peer);
  }

  textAt(index: number): string {
    const payload = this.sent[index]?.payload;
    return payload?.kind === 'text' ? payload.text : '';
  }
}

interface AgentScript {
  events: AgentEvent[];
  /** Awaited before the first event; lets a test keep one run in flight. */
  gate?: Gate;
  /** Awaited after the last event; keeps the run open without new tools. */
  hold?: Gate;
}

class ScriptedAgent implements AgentAdapter {
  readonly id = 'dsh';
  readonly displayName = 'Scripted DSH';
  readonly runs: AgentRunOptions[] = [];
  readonly stops: number[] = [];
  private readonly scripts: AgentScript[];

  constructor(scripts: AgentScript[] = []) {
    this.scripts = [...scripts];
  }

  async isAvailable(): Promise<boolean> {
    return true;
  }

  run(opts: AgentRunOptions): AgentRun {
    const index = this.runs.length;
    this.runs.push(opts);
    const script = this.scripts.shift() ?? { events: [] };
    let stopped = false;
    const events = (async function* (): AsyncGenerator<AgentEvent> {
      if (script.gate) await script.gate.promise;
      if (stopped) return;
      for (const event of script.events) {
        if (stopped) return;
        yield event;
      }
      if (script.hold) await script.hold.promise;
    })();
    return {
      runId: opts.runId,
      events,
      stop: async (): Promise<void> => {
        stopped = true;
        this.stops.push(index);
        script.gate?.resolve();
        script.hold?.resolve();
      },
      waitForExit: async (): Promise<boolean> => true,
    };
  }
}

interface Harness {
  runner: WecomKfRunner;
  port: FakePort;
  agent: ScriptedAgent;
  runtime: ProfileRuntime;
  appPaths: ReturnType<typeof resolveAppPaths>;
}

/** Wire messages (chunks) the port would emit for every recorded send. */
function wireMessages(port: FakePort): number {
  return port.sent.reduce((total, entry) => total + splitWecomKfText(textOf(entry)).length, 0);
}

function textOf(entry: SentMessage): string {
  return entry.payload.kind === 'text' ? entry.payload.text : '';
}

/** Build the temp profile runtime shared by the fake-port and real-port harnesses. */
async function makeRunnerRuntime(workspaceDefault?: string): Promise<{
  root: string;
  runtime: ProfileRuntime;
  appPaths: ReturnType<typeof resolveAppPaths>;
}> {
  const root = await mkdtemp(join(tmpdir(), 'bridge-wecom-kf-runner-'));
  roots.push(root);
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  const appPaths = resolveAppPaths({ rootDir: root, profile: 'kf' });
  await mkdir(appPaths.profileDir, { recursive: true });

  const profileConfig = createDefaultProfileConfig({
    agentKind: 'dsh',
    channel: { kind: 'wecom-kf' },
    dsh: { binaryPath: '/bin/echo' },
  });
  profileConfig.workspaces.default = workspaceDefault ?? (await realpath(workspace));

  const runtime: ProfileRuntime = {
    profileConfig,
    configPath: join(root, 'config.json'),
    appPaths,
    profile: 'kf',
  };
  return { root, runtime, appPaths };
}

async function makeHarness(
  options: {
    scripts?: AgentScript[];
    progressDelaysMs?: readonly number[];
    maxSessionTurns?: number;
    accessFor?: (externalUserId: string) => AccessDecision | undefined;
    /** Start the runner without any access callback (deny everything). */
    omitAccessFor?: boolean;
    welcomeText?: string;
    /** Default workspace override; a missing path makes run-flow reject. */
    workspaceDefault?: string;
  } = {},
): Promise<Harness> {
  const { runtime, appPaths } = await makeRunnerRuntime(options.workspaceDefault);
  const port = new FakePort();
  const agent = new ScriptedAgent(options.scripts);
  const runner = createWecomKfRunner({
    runtime,
    account: ACCOUNT,
    port,
    createAgent: () => agent,
    now: () => clock,
    ...(options.omitAccessFor
      ? {}
      : { accessFor: options.accessFor ?? ((): AccessDecision => ALLOW) }),
    ...(options.progressDelaysMs ? { progressDelaysMs: options.progressDelaysMs } : {}),
    ...(options.maxSessionTurns !== undefined
      ? { maxSessionTurns: options.maxSessionTurns }
      : {}),
    ...(options.welcomeText !== undefined ? { welcomeText: options.welcomeText } : {}),
  });
  runners.push(runner);
  return { runner, port, agent, runtime, appPaths };
}

/**
 * Fake `WecomKfClient` used behind the real `createWecomKfChannelPort` in the
 * seam tests: it records the wire-level `kf/send_msg` calls (one per chunk).
 */
class FakeWireClient implements WecomKfClient {
  readonly sendTextCalls: Array<{ openKfId: string; touser: string; content: string }> = [];

  async getAccessToken(): Promise<string> {
    return 'test-access-token';
  }

  async syncMsg(): Promise<WecomKfSyncMsgResponse> {
    return { errcode: 0 };
  }

  async sendText(input: {
    openKfId: string;
    touser: string;
    content: string;
  }): Promise<WecomKfSendMsgResponse> {
    this.sendTextCalls.push(input);
    return { errcode: 0, msgid: `wire-msgid-${this.sendTextCalls.length}` };
  }

  async sendTextOnEvent(): Promise<WecomKfSendMsgResponse> {
    return { errcode: 0 };
  }

  async recallMsg(): Promise<void> {
    // Not used by the seam tests.
  }

  async transServiceState(): Promise<WecomKfServiceStateTransResponse> {
    return { errcode: 0 };
  }

  async customerBatchGet(): Promise<never> {
    throw new Error('not used in these tests');
  }
}

/**
 * Runner + the REAL `createWecomKfChannelPort` backed by a fake wire client, so
 * the runner→port chunking contract is covered end to end (still no network).
 */
async function makeSeamHarness(
  options: { scripts?: AgentScript[] } = {},
): Promise<{
  runner: WecomKfRunner;
  client: FakeWireClient;
  appPaths: ReturnType<typeof resolveAppPaths>;
}> {
  const { runtime, appPaths } = await makeRunnerRuntime();
  const client = new FakeWireClient();
  const port = createWecomKfChannelPort(ACCOUNT, client);
  const agent = new ScriptedAgent(options.scripts);
  const runner = createWecomKfRunner({
    runtime,
    account: ACCOUNT,
    port,
    createAgent: () => agent,
    now: () => clock,
    accessFor: () => ALLOW,
  });
  runners.push(runner);
  return { runner, client, appPaths };
}

function nextMsgId(): string {
  messageSeq += 1;
  return String(messageSeq);
}

function inbound(
  peer: string,
  text: string,
  msgType = 'text',
): WecomKfInboundMessage {
  const msgid = nextMsgId();
  return {
    msgid,
    openKfId: ACCOUNT.openKfId,
    externalUserId: peer,
    receivedAt: clock,
    msgType,
    text,
    raw: {
      msgid,
      open_kfid: ACCOUNT.openKfId,
      external_userid: peer,
      msgtype: msgType,
      ...(msgType === 'text' ? { text: { content: text } } : {}),
    },
  };
}

function nonTextInbound(peer: string, msgType = 'image'): WecomKfInboundMessage {
  return inbound(peer, '', msgType);
}

function enterSession(peer: string, welcomeCode = 'welcome-code-1'): WecomKfInboundMessage {
  const msgid = nextMsgId();
  const event = {
    event_type: 'enter_session',
    open_kfid: ACCOUNT.openKfId,
    external_userid: peer,
    welcome_code: welcomeCode,
  };
  return {
    msgid,
    openKfId: ACCOUNT.openKfId,
    externalUserId: peer,
    receivedAt: clock,
    msgType: 'event',
    text: '',
    event,
    raw: {
      msgid,
      open_kfid: ACCOUNT.openKfId,
      external_userid: peer,
      msgtype: 'event',
      event,
    },
  };
}

function otherEvent(peer: string, eventType = 'msg_send_fail'): WecomKfInboundMessage {
  const msgid = nextMsgId();
  const event = {
    event_type: eventType,
    open_kfid: ACCOUNT.openKfId,
    external_userid: peer,
    fail_msgid: 'msgid-1',
    fail_type: 1,
  };
  return {
    msgid,
    openKfId: ACCOUNT.openKfId,
    externalUserId: peer,
    receivedAt: clock,
    msgType: 'event',
    text: '',
    event,
    raw: {
      msgid,
      open_kfid: ACCOUNT.openKfId,
      external_userid: peer,
      msgtype: 'event',
      event,
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

const doneEvent: AgentEvent = { type: 'done', terminationReason: 'normal' };

// ── tests ──────────────────────────────────────────────────────────────────

describe('wecom-kf runner helpers', () => {
  it('builds the namespaced DM scope and formats durations/footers', () => {
    expect(wecomKfDmScope('kf-1', 'peer-1')).toBe('kf:dm:kf-1:peer-1');
    expect(formatDuration(500)).toBe('500ms');
    expect(formatDuration(1500)).toBe('1.5s');
    expect(formatDuration(65_000)).toBe('1m5s');
    expect(formatFooter(1200, 2)).toContain('耗时 1.2s');
    expect(formatFooter(1200, 2)).toContain('工具 2 次');
    expect(formatFooter(1200, 0)).not.toContain('工具');
  });

  it('caps a run at four WIRE messages (chunks) and advertises the KF capabilities', () => {
    expect(WECOM_KF_MAX_RUN_OUTBOUND_MESSAGES).toBe(4);
    expect(WECOM_KF_CAPABILITIES.outbound.recall).toBe(true);
    expect(WECOM_KF_CAPABILITIES.outbound.typing).toBe(false);
    expect(WECOM_KF_CAPABILITIES.maxTextLength).toBe(2048);

    const budget = new RunOutboundBudget();
    expect(budget.remaining).toBe(WECOM_KF_MAX_RUN_OUTBOUND_MESSAGES);
    // All-or-nothing for n=1, and partial grants are capped by `remaining`.
    for (let index = 0; index < WECOM_KF_MAX_RUN_OUTBOUND_MESSAGES; index += 1) {
      expect(budget.takeUpTo(1)).toBe(1);
    }
    expect(budget.remaining).toBe(0);
    expect(budget.takeUpTo(3)).toBe(0);
    expect(budget.usedCount).toBe(WECOM_KF_MAX_RUN_OUTBOUND_MESSAGES);

    // A partial grant returns exactly the remaining wire slots.
    const partial = new RunOutboundBudget(4);
    expect(partial.takeUpTo(3)).toBe(3);
    expect(partial.remaining).toBe(1);
    expect(partial.takeUpTo(2)).toBe(1);
    expect(partial.remaining).toBe(0);
  });
});

describe('wecom-kf runner access control', () => {
  it('handles public customers separately and prevents stopping another customer run', async () => {
    const policy = new WecomKfAccessPolicy('/unused', normalizeWecomKfChannelConfig({
      accessMode: 'public', ownerId: OWNER,
    }));
    const gate = deferred();
    const { runner, port, agent, appPaths, runtime } = await makeHarness({
      accessFor: (peer) => policy.decide(peer),
      scripts: [
        { gate, events: [{ type: 'system', sessionId: 'session-a' }, { type: 'final_text', content: 'reply-a' }, doneEvent] },
        { events: [{ type: 'system', sessionId: 'session-b' }, { type: 'final_text', content: 'reply-b' }, doneEvent] },
      ],
    });
    runtime.profileConfig.permissions.defaultAccess = 'read-only';
    runtime.profileConfig.permissions.maxAccess = 'read-only';
    await runner.handleInbound(inbound('customer-a', 'hello'));
    await waitFor(() => agent.runs.length === 1);
    await runner.handleInbound(inbound('customer-b', '/stop'));
    expect(agent.stops).toHaveLength(0);
    expect(port.textAt(1)).toContain('当前没有正在运行的任务');
    await runner.handleInbound(inbound('customer-b', '/status'));
    expect(port.textAt(2)).toContain('运行中: 否');
    await runner.handleInbound(inbound('customer-b', 'hello'));
    gate.resolve();
    await runner.whenIdle();
    expect(agent.runs).toHaveLength(2);
    expect(agent.runs.every((run) => run.sandbox === 'read-only')).toBe(true);
    expect(port.sent.filter((entry) => textOf(entry).includes('reply-a')).map((entry) => entry.peer)).toEqual(['customer-a']);
    expect(port.sent.filter((entry) => textOf(entry).includes('reply-b')).map((entry) => entry.peer)).toEqual(['customer-b']);
    await runner.stop();
    const sessions = JSON.parse(await readFile(appPaths.sessionsFile, 'utf8'));
    expect(sessions[wecomKfDmScope(ACCOUNT.openKfId, 'customer-a')].sessionId).toBe('session-a');
    expect(sessions[wecomKfDmScope(ACCOUNT.openKfId, 'customer-b')].sessionId).toBe('session-b');
  });

  it('silently drops a sender the access callback denies', async () => {
    const { runner, port, agent } = await makeHarness({
      accessFor: () => undefined,
    });

    await runner.handleInbound(inbound('stranger', 'hi'));

    expect(port.sent).toHaveLength(0);
    expect(agent.runs).toHaveLength(0);
  });

  it('also drops an explicit deny decision (fail closed)', async () => {
    const { runner, port, agent } = await makeHarness({ accessFor: () => DENY });

    await runner.handleInbound(inbound('stranger', 'hi'));

    expect(port.sent).toHaveLength(0);
    expect(agent.runs).toHaveLength(0);
  });

  it('denies everyone when no access callback was injected', async () => {
    const { runner, port, agent } = await makeHarness({ omitAccessFor: true });

    await runner.handleInbound(inbound(OWNER, 'hi'));

    expect(port.sent).toHaveLength(0);
    expect(agent.runs).toHaveLength(0);
  });

  it('replies with the text-only hint for unsupported message types', async () => {
    const { runner, port, agent } = await makeHarness();

    await runner.handleInbound(nonTextInbound(OWNER, 'image'));

    expect(agent.runs).toHaveLength(0);
    expect(port.textAt(0)).toBe(WECOM_KF_TEXT_ONLY_HINT);
  });
});

describe('wecom-kf runner events', () => {
  it('answers an enter_session event with the welcome message', async () => {
    const { runner, port, agent } = await makeHarness({
      // Welcome is sent before (and without) the DM access check.
      accessFor: () => undefined,
    });

    await runner.handleInbound(enterSession(OWNER, 'welcome-code-42'));

    expect(port.welcomes).toEqual([
      { code: 'welcome-code-42', text: WECOM_KF_DEFAULT_WELCOME },
    ]);
    expect(agent.runs).toHaveLength(0);
    expect(port.sent).toHaveLength(0);
  });

  it('uses the configured welcome text', async () => {
    const { runner, port } = await makeHarness({ welcomeText: '欢迎光临 👋' });

    await runner.handleInbound(enterSession(OWNER, 'welcome-code-2'));

    expect(port.welcomes).toEqual([{ code: 'welcome-code-2', text: '欢迎光临 👋' }]);
  });

  it('ignores other events without sending anything', async () => {
    const { runner, port, agent } = await makeHarness();

    await runner.handleInbound(otherEvent(OWNER, 'msg_send_fail'));

    expect(port.welcomes).toHaveLength(0);
    expect(port.sent).toHaveLength(0);
    expect(agent.runs).toHaveLength(0);
  });

  it('ignores an enter_session event whose welcome code was already used', async () => {
    const { runner, port } = await makeHarness();
    const msg = enterSession(OWNER);
    if (msg.event) delete msg.event.welcome_code;

    await runner.handleInbound(msg);

    expect(port.welcomes).toHaveLength(0);
  });
});

describe('wecom-kf runner plain-text runs', () => {
  it('runs the agent, sends the final text with a footer and persists the session', async () => {
    const { runner, port, agent, appPaths } = await makeHarness({
      scripts: [
        {
          events: [
            { type: 'system', sessionId: 'sess-1' },
            { type: 'text', delta: 'Hel' },
            { type: 'text', delta: 'lo' },
            { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
            { type: 'thinking', delta: 'hmm' },
            { type: 'final_text', content: 'Hello!' },
            doneEvent,
          ],
        },
      ],
    });

    await runner.handleInbound(inbound(OWNER, 'hello'));
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(1);
    expect(agent.runs[0]?.prompt).toBe('hello');
    expect(port.sent).toHaveLength(2);
    expect(port.sent[1]?.peer).toBe(OWNER);
    const reply = port.textAt(1);
    expect(reply).toContain('Hello!');
    expect(reply).not.toContain('hmm');
    expect(reply).toContain('工具 1 次');
    expect(reply).toContain('耗时');
    // No context token / typing on this channel.
    expect(port.sent[1]?.opts).toBeUndefined();

    await runner.stop();
    const sessions = JSON.parse(await readFile(appPaths.sessionsFile, 'utf8')) as Record<
      string,
      { sessionId?: string }
    >;
    expect(sessions[SCOPE]?.sessionId).toBe('sess-1');
  });

  it('falls back to streamed text when no final_text event arrives', async () => {
    const { runner, port } = await makeHarness({
      scripts: [{ events: [{ type: 'text', delta: 'streamed answer' }, doneEvent] }],
    });

    await runner.handleInbound(inbound(OWNER, 'hello'));
    await runner.whenIdle();

    expect(port.textAt(1)).toContain('streamed answer');
  });

  it('resumes the recorded DSH session on the next message', async () => {
    const { runner, agent } = await makeHarness({
      scripts: [
        {
          events: [
            { type: 'system', sessionId: 'sess-9' },
            { type: 'final_text', content: 'first' },
            doneEvent,
          ],
        },
        { events: [{ type: 'final_text', content: 'second' }, doneEvent] },
      ],
    });

    await runner.handleInbound(inbound(OWNER, 'first'));
    await runner.whenIdle();
    await runner.handleInbound(inbound(OWNER, 'second'));
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(2);
    expect(agent.runs[1]?.sessionId).toBe('sess-9');
  });

  it('reports an empty run as 本轮没有输出', async () => {
    const { runner, port } = await makeHarness({
      scripts: [{ events: [{ type: 'system', sessionId: 'sess-1' }, doneEvent] }],
    });

    await runner.handleInbound(inbound(OWNER, 'hello'));
    await runner.whenIdle();

    expect(port.textAt(1)).toContain('本轮没有输出');
  });

  it('sends a failure message when the agent errors', async () => {
    const { runner, port } = await makeHarness({
      scripts: [
        {
          events: [
            { type: 'system', sessionId: 'sess-1' },
            { type: 'error', message: 'boom', terminationReason: 'failed' },
          ],
        },
      ],
    });

    await runner.handleInbound(inbound(OWNER, 'hello'));
    await runner.whenIdle();

    expect(port.textAt(1)).toContain('⚠️ 运行失败：boom');
  });

  it('surfaces a run-flow rejection (bad workspace) instead of dropping it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-wecom-kf-reject-'));
    roots.push(root);
    const { runner, port, agent } = await makeHarness({
      workspaceDefault: join(root, 'does-not-exist'),
    });

    await runner.handleInbound(inbound(OWNER, 'hello'));
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(0);
    expect(port.textAt(1)).toContain('⚠️');
    expect(port.textAt(1)).toContain('工作目录不存在');
  });

  it('returns from handleInbound immediately while the run is still active', async () => {
    const gate = deferred();
    const { runner, port, agent } = await makeHarness({
      scripts: [{ gate, events: [{ type: 'final_text', content: 'late reply' }, doneEvent] }],
    });

    // The run cannot finish before the gate opens, so resolving here proves the
    // callback/poll transport is not blocked by it (otherwise `/stop` would
    // queue behind the run).
    await runner.handleInbound(inbound(OWNER, 'sleep 20'));
    await waitFor(() => agent.runs.length === 1);
    expect(port.sent).toHaveLength(1);

    gate.resolve();
    await runner.whenIdle();
    expect(port.sent).toHaveLength(2);
    expect(port.textAt(1)).toContain('late reply');
  });

  it('whenIdle resolves only after the queued run finishes', async () => {
    const gate = deferred();
    const { runner, agent } = await makeHarness({
      scripts: [{ gate, events: [{ type: 'final_text', content: 'ok' }, doneEvent] }],
    });

    await runner.handleInbound(inbound(OWNER, 'hi'));
    await waitFor(() => agent.runs.length === 1);
    let idle = false;
    const idlePromise = runner.whenIdle().then(() => {
      idle = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(idle).toBe(false);

    gate.resolve();
    await idlePromise;
    expect(idle).toBe(true);
  });

  it('serializes a second message until the first run completes', async () => {
    const gate = deferred();
    const { runner, port, agent } = await makeHarness({
      scripts: [
        { gate, events: [{ type: 'final_text', content: 'first reply' }, doneEvent] },
        { events: [{ type: 'final_text', content: 'second reply' }, doneEvent] },
      ],
    });

    await runner.handleInbound(inbound(OWNER, 'one'));
    await waitFor(() => agent.runs.length === 1);
    await runner.handleInbound(inbound(OWNER, 'two'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(agent.runs).toHaveLength(1);
    expect(agent.runs[0]?.prompt).toBe('one');

    gate.resolve();
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(2);
    expect(agent.runs[1]?.prompt).toBe('two');
    expect(port.sent).toHaveLength(3);
    expect(port.textAt(1)).toContain('first reply');
    expect(port.textAt(2)).toContain('second reply');
  });
});

describe('wecom-kf runner commands', () => {
  it('/help lists the minimal command set', async () => {
    const { runner, port } = await makeHarness();

    await runner.handleInbound(inbound(OWNER, '/help'));

    const reply = port.textAt(0);
    expect(reply).toContain('/new');
    expect(reply).toContain('/stop');
    expect(reply).toContain('/status');
    expect(reply).toContain('/help');
  });

  it('/status reports agent, model, cwd, session and run state without the secret', async () => {
    const { runner, port, runtime } = await makeHarness();

    await runner.handleInbound(inbound(OWNER, '/status'));

    const reply = port.textAt(0);
    expect(reply).toContain('agent: dsh');
    expect(reply).toContain('cwd: …/workspace');
    expect(reply).not.toContain(runtime.profileConfig.workspaces.default);
    expect(reply).toContain('会话: 无');
    expect(reply).toContain('运行中: 否');
    expect(reply).toContain('轮次: 0/');
    expect(reply).toContain('运行时长:');
    expect(reply).not.toContain(ACCOUNT.secret);
  });

  it('/new clears the stored session and the turn counter', async () => {
    const { runner, port, appPaths } = await makeHarness({
      scripts: [{ events: [{ type: 'system', sessionId: 'sess-1' }, doneEvent] }],
    });

    await runner.handleInbound(inbound(OWNER, 'remember me'));
    await runner.whenIdle();
    await runner.handleInbound(inbound(OWNER, '/new'));

    expect(port.textAt(2)).toContain('已开始新会话');
    await runner.stop();
    const sessions = JSON.parse(await readFile(appPaths.sessionsFile, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(sessions[SCOPE]).toBeUndefined();
  });

  it('/reset behaves like /new', async () => {
    const { runner, port } = await makeHarness();

    await runner.handleInbound(inbound(OWNER, '/reset'));

    expect(port.textAt(0)).toContain('已开始新会话');
  });

  it('answers unknown slash commands with the usage hint', async () => {
    const { runner, port } = await makeHarness();

    await runner.handleInbound(inbound(OWNER, '/wat'));

    expect(port.textAt(0)).toContain('未知命令');
    expect(port.textAt(0)).toContain('/help');
  });

  it('/stop with no active run just says so', async () => {
    const { runner, port } = await makeHarness();

    await runner.handleInbound(inbound(OWNER, '/stop'));

    expect(port.textAt(0)).toContain('当前没有正在运行的任务');
  });

  it('/stop interrupts the active run and the interrupted run stays silent', async () => {
    const gate = deferred();
    const { runner, port, agent } = await makeHarness({
      scripts: [{ gate, events: [doneEvent] }],
    });

    await runner.handleInbound(inbound(OWNER, 'long task'));
    await waitFor(() => agent.runs.length === 1);

    await runner.handleInbound(inbound(OWNER, '/stop'));

    expect(port.sent).toHaveLength(2);
    expect(port.textAt(1)).toContain('已请求停止当前运行');
    expect(agent.stops).toHaveLength(1);

    await runner.whenIdle();
    // The interrupted run must not append its trailing reply after /stop.
    expect(port.sent).toHaveLength(2);
  });

  it('stop() aborts the active run and skips queued messages', async () => {
    const gate = deferred();
    const { runner, port, agent } = await makeHarness({
      scripts: [{ gate, events: [doneEvent] }],
    });

    await runner.handleInbound(inbound(OWNER, 'one'));
    await waitFor(() => agent.runs.length === 1);
    await runner.handleInbound(inbound(OWNER, 'two'));

    await runner.stop();
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(1);
    expect(port.sent).toHaveLength(1);
  });
});

describe('wecom-kf runner receipt acknowledgement', () => {
  it('acknowledges before the agent finishes, with both Chinese and English text', async () => {
    const gate = deferred();
    const { runner, port } = await makeHarness({ scripts: [{ gate, events: [doneEvent] }] });
    await runner.handleInbound(inbound(OWNER, 'hello'));
    expect(port.sent).toHaveLength(1);
    expect(port.textAt(0)).toBe(WECOM_KF_RECEIVED_ACK);
    expect(port.textAt(0)).toContain('收到');
    expect(port.textAt(0)).toContain('Message received');
    gate.resolve();
    await runner.whenIdle();
    expect(port.sent).toHaveLength(2);
  });

  it('uses a sliding 24-hour idle window, including the exact boundary', async () => {
    const { runner, port } = await makeHarness();
    const ackCount = (): number => port.sent.filter((m) => textOf(m) === WECOM_KF_RECEIVED_ACK).length;
    const send = async (): Promise<void> => {
      await runner.handleInbound(inbound(OWNER, 'hello'));
      await runner.whenIdle();
    };
    await send();
    expect(ackCount()).toBe(1);
    clock += 23 * 60 * 60 * 1000;
    await send();
    clock += 23 * 60 * 60 * 1000;
    await send();
    expect(ackCount()).toBe(1);
    clock += 24 * 60 * 60 * 1000;
    await send();
    expect(ackCount()).toBe(1);
    clock += 24 * 60 * 60 * 1000 + 1;
    await send();
    expect(ackCount()).toBe(2);
  });

  it('persists across restart and /reset while separating customers and accounts', async () => {
    const { runner, port, runtime } = await makeHarness();
    await runner.handleInbound(inbound(OWNER, 'hello'));
    await runner.whenIdle();
    await runner.stop();
    const persisted = await readFile(join(runtime.appPaths.profileDir, 'wecom-kf', `activity-${ACCOUNT.openKfId}.json`), 'utf8');
    expect(persisted).not.toContain(OWNER);
    expect(Object.keys(JSON.parse(persisted))).toHaveLength(1);
    const restarted = createWecomKfRunner({
      runtime, account: ACCOUNT, port, now: () => clock,
      createAgent: () => new ScriptedAgent(), accessFor: () => ALLOW,
    });
    runners.push(restarted);
    await restarted.handleInbound(inbound(OWNER, '/reset'));
    await restarted.handleInbound(inbound(OWNER, 'hello again'));
    await restarted.whenIdle();
    expect(port.sent.filter((m) => textOf(m) === WECOM_KF_RECEIVED_ACK)).toHaveLength(1);
    await restarted.handleInbound(inbound('customer-other', 'hello'));
    await restarted.whenIdle();
    expect(port.sent.filter((m) => textOf(m) === WECOM_KF_RECEIVED_ACK)).toHaveLength(2);
    await restarted.stop();
    const otherAccount = createWecomKfRunner({
      runtime, account: { ...ACCOUNT, openKfId: 'kf-other' }, port, now: () => clock,
      createAgent: () => new ScriptedAgent(), accessFor: () => ALLOW,
    });
    runners.push(otherAccount);
    await otherAccount.handleInbound(inbound(OWNER, 'hello'));
    await otherAccount.whenIdle();
    expect(port.sent.filter((m) => textOf(m) === WECOM_KF_RECEIVED_ACK)).toHaveLength(3);
  });

  it('acknowledges a new customer immediately even while another run is busy', async () => {
    const gate = deferred();
    const { runner, port, agent } = await makeHarness({ scripts: [{ gate, events: [doneEvent] }] });
    await Promise.all([
      runner.handleInbound(inbound(OWNER, 'one')),
      runner.handleInbound(inbound(OWNER, 'two')),
      runner.handleInbound(inbound('customer-other', 'three')),
    ]);
    await waitFor(() => agent.runs.length === 1);
    expect(port.sent.map((m) => [m.peer, textOf(m)])).toEqual([
      [OWNER, WECOM_KF_RECEIVED_ACK], ['customer-other', WECOM_KF_RECEIVED_ACK],
    ]);
    gate.resolve();
    await runner.whenIdle();
  });

  it('counts a late final reply as recent communication', async () => {
    const gate = deferred();
    const { runner, port, agent } = await makeHarness({ scripts: [{ gate, events: [doneEvent] }] });
    await runner.handleInbound(inbound(OWNER, 'hello'));
    await waitFor(() => agent.runs.length === 1);
    clock += 60_000;
    gate.resolve();
    await runner.whenIdle();
    clock += 24 * 60 * 60 * 1000;
    await runner.handleInbound(inbound(OWNER, 'again'));
    await runner.whenIdle();
    expect(port.sent.filter((m) => textOf(m) === WECOM_KF_RECEIVED_ACK)).toHaveLength(1);
  });

  it('still delivers the answer if the acknowledgement fails to send', async () => {
    const { runner, port } = await makeHarness({
      scripts: [{ events: [{ type: 'final_text', content: 'answer after send failure' }, doneEvent] }],
    });
    vi.spyOn(port, 'send').mockRejectedValueOnce(new Error('test send failure'));
    await runner.handleInbound(inbound(OWNER, 'hello'));
    await runner.whenIdle();
    expect(port.sent).toHaveLength(1);
    expect(port.textAt(0)).toContain('answer after send failure');
  });
});

describe('wecom-kf runner progress messages', () => {
  it('acknowledges once by default and keeps the final reply within the outbound budget', async () => {
    const gate = deferred();
    const { runner, port } = await makeHarness({
      scripts: [{ gate, events: [{ type: 'final_text', content: 'done later' }, doneEvent] }],
    });

    await runner.handleInbound(inbound(OWNER, 'long task'));
    await new Promise((resolve) => setTimeout(resolve, 40));
    // Only the acknowledgement is sent while the agent is working.
    expect(port.sent).toHaveLength(1);

    gate.resolve();
    await runner.whenIdle();
    expect(port.sent).toHaveLength(2);
    expect(port.textAt(1)).toContain('done later');
    expect(wireMessages(port)).toBe(2);
  });

  it('emits one progress line per new tool burst when explicitly enabled', async () => {
    const hold = deferred();
    const { runner, port } = await makeHarness({
      scripts: [
        {
          events: [
            { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
            { type: 'final_text', content: 'done later' },
          ],
          hold,
        },
      ],
      progressDelaysMs: [20, 60],
    });

    await runner.handleInbound(inbound(OWNER, 'long task'));
    await waitFor(() => port.sent.length >= 2, 3000);

    expect(port.sent).toHaveLength(2);
    expect(port.textAt(1)).toContain('⏳ 仍在执行');

    // Second threshold: no new tool call, so the channel stays quiet.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(port.sent).toHaveLength(2);

    hold.resolve();
    await runner.whenIdle();
    expect(port.sent).toHaveLength(3);
    expect(port.textAt(2)).toContain('done later');
    // Acknowledgement + one progress chunk + one final chunk.
    expect(wireMessages(port)).toBe(3);
    expect(wireMessages(port)).toBeLessThanOrEqual(WECOM_KF_MAX_RUN_OUTBOUND_MESSAGES);
  });

  it('counts progress and a long final answer in WIRE messages, never above four', async () => {
    const hold = deferred();
    const answer = '中'.repeat(3000); // 9000 bytes: 5 chunks before budgeting
    const { runner, port } = await makeHarness({
      scripts: [
        {
          events: [
            { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
            { type: 'final_text', content: answer },
          ],
          hold,
        },
      ],
      progressDelaysMs: [20, 60],
    });

    await runner.handleInbound(inbound(OWNER, 'long task'));
    await waitFor(() => port.sent.length >= 2, 3000);

    hold.resolve();
    await runner.whenIdle();

    // Acknowledgement + one progress chunk leave two chunks for the answer.
    expect(wireMessages(port)).toBeLessThanOrEqual(WECOM_KF_MAX_RUN_OUTBOUND_MESSAGES);
    expect(port.sent.length).toBeGreaterThanOrEqual(2);
    const finalText = port.textAt(port.sent.length - 1);
    expect(finalText).toContain(WECOM_KF_TRUNCATION_NOTE);
    expect(splitWecomKfText(finalText).length).toBeLessThanOrEqual(2);
  });
});

// ── wire-message budget (the 5-message quota is per chunk, not per send) ────

describe('wecom-kf runner wire-message budget', () => {
  it('truncates a five-chunk answer to at most four wire messages with a note', async () => {
    const answer = '中'.repeat(3000); // 9000 UTF-8 bytes → 5 chunks unbudgeted
    const { runner, port } = await makeHarness({
      scripts: [{ events: [{ type: 'final_text', content: answer }, doneEvent] }],
    });

    await runner.handleInbound(inbound(OWNER, 'long answer'));
    await runner.whenIdle();

    expect(port.sent).toHaveLength(2); // acknowledgement + final answer
    const payload = port.textAt(1);
    const chunks = splitWecomKfText(payload);
    expect(chunks.length).toBeLessThanOrEqual(WECOM_KF_MAX_RUN_OUTBOUND_MESSAGES);
    expect(chunks.length).toBeLessThanOrEqual(3);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(2048);
    }
    expect(payload).toContain(WECOM_KF_TRUNCATION_NOTE);
    expect(payload).toContain('内容过长，已截断');
    // The kept prefix is real answer content, not just the note.
    expect(payload.startsWith('中')).toBe(true);
    expect(wireMessages(port)).toBe(chunks.length + 1);
  });

  it('keeps a short answer at exactly one wire message and keeps the footer', async () => {
    const { runner, port } = await makeHarness({
      scripts: [{ events: [{ type: 'final_text', content: 'short answer' }, doneEvent] }],
    });

    await runner.handleInbound(inbound(OWNER, 'hi'));
    await runner.whenIdle();

    const payload = port.textAt(1);
    expect(splitWecomKfText(payload)).toHaveLength(1);
    expect(wireMessages(port)).toBe(2);
    expect(payload).toContain('short answer');
    expect(payload).toContain('耗时');
    expect(payload).not.toContain(WECOM_KF_TRUNCATION_NOTE);
  });

  it('plans against the real chunk count and charges the budget before sending', () => {
    // Short text: one chunk, no truncation.
    const shortBudget = new RunOutboundBudget();
    expect(planWecomKfRunText('short', shortBudget)).toEqual({
      ok: true,
      text: 'short',
      chunks: 1,
      truncated: false,
    });
    expect(shortBudget.usedCount).toBe(1);

    // A 5-chunk text under a 4-chunk budget is cut and noted.
    const budget = new RunOutboundBudget();
    const plan = planWecomKfRunText('中'.repeat(3000), budget);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.truncated).toBe(true);
    expect(plan.chunks).toBeLessThanOrEqual(WECOM_KF_MAX_RUN_OUTBOUND_MESSAGES);
    expect(splitWecomKfText(plan.text)).toHaveLength(plan.chunks);
    expect(plan.text).toContain(WECOM_KF_TRUNCATION_NOTE);
    expect(budget.usedCount).toBe(WECOM_KF_MAX_RUN_OUTBOUND_MESSAGES);

    // Empty text is never sent.
    expect(planWecomKfRunText('', new RunOutboundBudget())).toEqual({
      ok: false,
      reason: 'empty',
    });
  });

  it('returns no plan when the budget is already exhausted (nothing to send)', () => {
    const budget = new RunOutboundBudget(1);
    expect(budget.takeUpTo(1)).toBe(1);
    expect(budget.remaining).toBe(0);
    expect(planWecomKfRunText('hello', budget)).toEqual({
      ok: false,
      reason: 'budget-exhausted',
    });
    expect(budget.usedCount).toBe(1);
  });

  it('partially grants the remaining chunks and still sends a truncated payload', () => {
    const budget = new RunOutboundBudget(4);
    expect(budget.takeUpTo(2)).toBe(2); // e.g. two progress messages
    const plan = planWecomKfRunText('中'.repeat(3000), budget);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.truncated).toBe(true);
    expect(plan.chunks).toBeLessThanOrEqual(2);
    expect(splitWecomKfText(plan.text)).toHaveLength(plan.chunks);
    expect(plan.text).toContain(WECOM_KF_TRUNCATION_NOTE);
    expect(budget.remaining).toBe(0);
  });
});

// ── seam: runner + the REAL port (fake wire client, no network) ────────────

describe('wecom-kf runner ↔ real port seam', () => {
  it('never emits more than four kf/send_msg wire messages for one long run', async () => {
    const answer = '中'.repeat(3000); // 9000 bytes → 5 chunks unbudgeted
    const { runner, client } = await makeSeamHarness({
      scripts: [{ events: [{ type: 'final_text', content: answer }, doneEvent] }],
    });

    await runner.handleInbound(inbound(OWNER, 'seam long answer'));
    await runner.whenIdle();

    expect(client.sendTextCalls.length).toBeGreaterThan(0);
    expect(client.sendTextCalls.length).toBeLessThanOrEqual(
      WECOM_KF_MAX_RUN_OUTBOUND_MESSAGES,
    );
    expect(client.sendTextCalls.length).toBeLessThanOrEqual(4);
    expect(client.sendTextCalls[0]?.content).toBe(WECOM_KF_RECEIVED_ACK);
    for (const call of client.sendTextCalls) {
      expect(call.openKfId).toBe(ACCOUNT.openKfId);
      expect(call.touser).toBe(OWNER);
      expect(Buffer.byteLength(call.content, 'utf8')).toBeLessThanOrEqual(2048);
    }
    const wireText = client.sendTextCalls.map((call) => call.content).join('');
    expect(client.sendTextCalls[1]?.content.startsWith('中')).toBe(true);
    // Wire-level chunks are separate messages, so a newline that lands exactly
    // on a chunk boundary is implied by the message break rather than carried;
    // the note text itself must still arrive.
    expect(wireText).toContain(WECOM_KF_TRUNCATION_NOTE.trim());
    expect(wireText).toContain('内容过长，已截断');
  });

  it('emits exactly one wire message for a short answer through the real port', async () => {
    const { runner, client } = await makeSeamHarness({
      scripts: [{ events: [{ type: 'final_text', content: 'seam short' }, doneEvent] }],
    });

    await runner.handleInbound(inbound(OWNER, 'hi'));
    await runner.whenIdle();

    expect(client.sendTextCalls).toHaveLength(2);
    expect(client.sendTextCalls[0]?.content).toBe(WECOM_KF_RECEIVED_ACK);
    expect(client.sendTextCalls[1]?.content).toContain('seam short');
    expect(client.sendTextCalls[1]?.content).toContain('耗时');
  });
});

it('dispatches script mode without creating the agent and preserves access checks', async () => {
  const { runtime } = await makeRunnerRuntime();
  runtime.profileConfig.handler = {
    kind: 'script', executable: process.execPath,
    args: ['-e', 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>console.log(JSON.stringify({status:"ok",reply:JSON.parse(s).text})))'],
  };
  const port = new FakePort();
  const runner = createWecomKfRunner({ runtime, account: ACCOUNT, port,
    createAgent: () => { throw new Error('Agent initialized'); },
    accessFor: peer => peer === OWNER ? ALLOW : DENY,
  });
  runners.push(runner);
  await runner.handleInbound(inbound('unlisted', 'denied'));
  await runner.handleInbound(inbound(OWNER, '  original  '));
  await runner.whenIdle();
  expect(port.sent).toHaveLength(1);
  expect(textOf(port.sent[0]!)).toBe('  original  ');
});
