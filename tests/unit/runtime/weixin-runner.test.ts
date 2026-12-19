import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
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
import {
  MessageItemType,
  WEIXIN_CAPABILITIES,
  type WeixinAccount,
  type WeixinChannelPort,
  type WeixinInboundMessage,
  type WeixinTypingHandle,
} from '../../../src/channel/weixin';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { ScheduleStore, schedulesFileFor } from '../../../src/schedule/store';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { normalizeMemo } from '../../../src/memo/config';
import type { ProfileRuntime } from '../../../src/runtime/profile-runtime';
import type { WeixinAttachmentLoader } from '../../../src/runtime/weixin-attachments';
import {
  RunOutboundBudget,
  WEIXIN_MAX_RUN_OUTBOUND_MESSAGES,
  WEIXIN_MAX_SESSION_TURNS,
  WEIXIN_TURN_LONG_NOTICE,
  WEIXIN_TURN_REPEATED_NOTICE,
  WeixinTurnCounter,
  createWeixinRunner,
  extractInboundText,
  formatDuration,
  formatFooter,
  weixinTurnSoftNotice,
  weixinTurnsPath,
  type WeixinRunner,
} from '../../../src/runtime/weixin-runner';

const ACCOUNT: WeixinAccount = {
  id: 'example-account',
  token: 'super-secret-token',
  baseUrl: 'https://example.invalid',
  userId: 'owner-1',
  name: 'WeChat Bot',
  loggedInAt: new Date(0).toISOString(),
};

const roots: string[] = [];
const runners: WeixinRunner[] = [];
let clock = 1_700_000_000_000;
let messageSeq = 0;

afterEach(async () => {
  await Promise.allSettled(runners.splice(0).map((runner) => stopRunner(runner)));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** A test that fails while a run is gated must not hang the hook forever. */
async function stopRunner(runner: WeixinRunner): Promise<void> {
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

class FakePort implements WeixinChannelPort {
  readonly kind = 'weixin' as const;
  readonly capabilities = WEIXIN_CAPABILITIES;
  readonly identity = { id: ACCOUNT.id, name: ACCOUNT.name };
  readonly sent: SentMessage[] = [];
  readonly typingStarts: string[] = [];
  readonly typingStops: string[] = [];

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
    throw new Error('weixin does not support streaming');
  }

  async recall(): Promise<void> {
    throw new Error('weixin does not support recall');
  }

  async addReaction(): Promise<string | undefined> {
    throw new Error('weixin does not support reactions');
  }

  async removeReaction(): Promise<void> {
    throw new Error('weixin does not support reactions');
  }

  async startTyping(peer: string): Promise<WeixinTypingHandle> {
    this.typingStarts.push(peer);
    return {
      stop: async (): Promise<void> => {
        this.typingStops.push(peer);
      },
    };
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
  readonly id: 'dsh' | 'codex';
  readonly displayName = 'Scripted DSH';
  readonly runs: AgentRunOptions[] = [];
  readonly stops: number[] = [];
  private readonly scripts: AgentScript[];

  constructor(scripts: AgentScript[] = [], id: 'dsh' | 'codex' = 'dsh') {
    this.id = id;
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
  runner: WeixinRunner;
  port: FakePort;
  agent: ScriptedAgent;
  runtime: ProfileRuntime;
  appPaths: ReturnType<typeof resolveAppPaths>;
  /** Root of the daily memo tree when the harness enabled "随手记". */
  memoDir?: string;
}

async function makeHarness(options: {
  scriptMode?: boolean;
  scriptArgs?: string[];
  scripts?: AgentScript[];
  agentKind?: 'dsh' | 'codex';
  ownerId?: string;
  allowedUsers?: string[];
  progressDelaysMs?: readonly number[];
  maxSessionTurns?: number;
  mergeDebounceMs?: number;
  scheduleTickMs?: number;
  loadAttachments?: WeixinAttachmentLoader;
  memo?: { enabled?: boolean; dir?: string; trigger?: string; ack?: boolean };
} = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'bridge-weixin-runner-'));
  roots.push(root);
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  const appPaths = resolveAppPaths({ rootDir: root, profile: 'wx' });
  await mkdir(appPaths.profileDir, { recursive: true });

  const profileConfig = createDefaultProfileConfig({
    agentKind: options.agentKind ?? 'dsh',
    channel: { kind: 'weixin' },
    weixin: {
      accounts: [{ id: ACCOUNT.id }],
      ownerId: options.ownerId ?? 'owner-1',
      ...(options.allowedUsers ? { allowedUsers: options.allowedUsers } : {}),
    },
    ...(options.agentKind === 'codex' ? { codex: { binaryPath: '/bin/echo' } } : { dsh: { binaryPath: '/bin/echo' } }),
  });
  profileConfig.workspaces.default = await realpath(workspace);
  const memoDir = options.memo ? (options.memo.dir ?? join(root, 'memos')) : undefined;
  if (options.memo && memoDir) {
    profileConfig.memo = normalizeMemo({
      enabled: options.memo.enabled ?? true,
      dir: memoDir,
      trigger: options.memo.trigger ?? '随手记',
      timezone: 'Asia/Shanghai',
      ack: options.memo.ack ?? true,
    });
  }
  if (options.scriptMode) profileConfig.handler = {
    kind: 'script', executable: process.execPath,
    args: options.scriptArgs ?? ['-e', 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>console.log(JSON.stringify({status:"ok",reply:JSON.parse(s).text})))'],
  };

  const runtime: ProfileRuntime = {
    profileConfig,
    configPath: join(root, 'config.json'),
    appPaths,
    profile: 'wx',
  };
  const port = new FakePort();
  const agent = new ScriptedAgent(options.scripts, options.agentKind);
  const runner = createWeixinRunner({
    runtime,
    account: ACCOUNT,
    port,
    createAgent: () => { if (options.scriptMode) throw new Error("Agent initialized"); return agent; },
    now: () => clock,
    ...(options.loadAttachments ? { loadAttachments: options.loadAttachments } : {}),
    ...(options.progressDelaysMs ? { progressDelaysMs: options.progressDelaysMs } : {}),
    ...(options.maxSessionTurns !== undefined
      ? { maxSessionTurns: options.maxSessionTurns }
      : {}),
    // Keep runs immediate in tests unless a test wants the real merge window.
    mergeDebounceMs: options.mergeDebounceMs ?? 5,
    scheduleTickMs: options.scheduleTickMs ?? 3_600_000,
  });
  runners.push(runner);
  return { runner, port, agent, runtime, appPaths, ...(memoDir ? { memoDir } : {}) };
}

function inbound(peer: string, text: string, contextToken = 'ctx-1'): WeixinInboundMessage {
  messageSeq += 1;
  return {
    message: {
      message_id: String(messageSeq),
      from_user_id: peer,
      message_type: 1,
      item_list: [{ type: MessageItemType.TEXT, text_item: { text } }],
      context_token: contextToken,
    },
    peer,
    contextToken,
    receivedAt: clock,
  };
}

function nonTextInbound(peer: string): WeixinInboundMessage {
  messageSeq += 1;
  return {
    message: {
      message_id: String(messageSeq),
      from_user_id: peer,
      message_type: 1,
      item_list: [{ type: MessageItemType.IMAGE }],
    },
    peer,
    receivedAt: clock,
  };
}

/** Build a message from raw item objects, optionally with a leading text item. */
function attachmentInbound(
  peer: string,
  items: Array<Record<string, unknown>>,
  text?: string,
): WeixinInboundMessage {
  messageSeq += 1;
  return {
    message: {
      message_id: String(messageSeq),
      from_user_id: peer,
      message_type: 1,
      item_list: [
        ...(text !== undefined
          ? [{ type: MessageItemType.TEXT, text_item: { text } }]
          : []),
        ...items,
      ],
    },
    peer,
    receivedAt: clock,
  };
}

interface AttachmentFileSpec {
  kind: string;
  name: string;
  content: string;
}

/** Loader that writes deterministic files into the directory the runner passes. */
function fileLoader(
  specs: readonly AttachmentFileSpec[],
  extras: { error?: string; name?: string; kind?: string }[] = [],
): { loader: WeixinAttachmentLoader; paths: string[] } {
  const paths: string[] = [];
  const loader: WeixinAttachmentLoader = async (_msg, directory) => {
    await mkdir(directory, { recursive: true });
    const result = [];
    for (const spec of specs) {
      const path = join(directory, spec.name);
      await writeFile(path, spec.content);
      paths.push(path);
      result.push({
        kind: spec.kind,
        name: spec.name,
        path,
        size: Buffer.byteLength(spec.content),
      });
    }
    for (const extra of extras) {
      result.push({
        kind: extra.kind ?? 'file',
        name: extra.name ?? 'missing.bin',
        ...(extra.error ? { error: extra.error } : {}),
      });
    }
    return result;
  };
  return { loader, paths };
}

function promptAttachmentEntries(prompt: string): Array<Record<string, unknown>> {
  const match = prompt.match(/<attachments[^>]*>\n([\s\S]*?)\n<\/attachments>/);
  if (!match) throw new Error('prompt has no attachments block');
  return JSON.parse(match[1]!) as Array<Record<string, unknown>>;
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

describe('weixin run helpers', () => {
  it('extracts text items and ignores non-text ones', () => {
    const msg = inbound('owner-1', 'hello');
    msg.message.item_list = [
      { type: MessageItemType.TEXT, text_item: { text: ' first ' } },
      { type: MessageItemType.IMAGE },
      { type: MessageItemType.TEXT, text_item: { text: 'second' } },
    ];
    expect(extractInboundText(msg)).toBe('first\nsecond');
    expect(extractInboundText(nonTextInbound('owner-1'))).toBe('');
  });

  it('formats durations and run footers', () => {
    expect(formatDuration(500)).toBe('500ms');
    expect(formatDuration(1500)).toBe('1.5s');
    expect(formatDuration(65_000)).toBe('1m5s');
    expect(formatFooter(1200, 2)).toContain('耗时 1.2s');
    expect(formatFooter(1200, 2)).toContain('工具 2 次');
    expect(formatFooter(1200, 0)).not.toContain('工具');
  });
});

describe('weixin runner access control', () => {
  it('silently ignores a sender that is neither owner nor allow-listed', async () => {
    const { runner, port, agent } = await makeHarness({ ownerId: 'owner-1' });

    await runner.handleInbound(inbound('stranger', 'hi'));

    expect(port.sent).toHaveLength(0);
    expect(agent.runs).toHaveLength(0);
  });

  it('accepts an allow-listed user even when they are not the owner', async () => {
    const { runner, port, agent } = await makeHarness({
      ownerId: 'owner-1',
      allowedUsers: ['friend-1'],
      scripts: [{ events: [{ type: 'final_text', content: 'friend reply' }, doneEvent] }],
    });

    await runner.handleInbound(inbound('friend-1', 'hi'));
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(1);
    expect(port.textAt(0)).toContain('friend reply');
  });

  it('runs the agent for a non-text item instead of replying with a text-only hint', async () => {
    const { runner, port, agent } = await makeHarness({ ownerId: 'owner-1' });

    await runner.handleInbound(nonTextInbound('owner-1'));
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(1);
    expect(promptAttachmentEntries(agent.runs[0]!.prompt)).toEqual([
      {
        index: 1,
        kind: 'image',
        name: 'image.jpg',
        result: 'failed',
        error: '微信未提供媒体下载信息',
      },
    ]);
    expect(port.textAt(0)).not.toContain('只支持文本消息');
  });
});

describe('weixin runner agent attachments', () => {
  it('gives the agent a readable path and keeps the temp file until the run ends', async () => {
    const gate = deferred();
    const { loader, paths } = fileLoader([
      { kind: 'image', name: 'photo.jpg', content: 'jpeg' },
    ]);
    const { runner, port, agent } = await makeHarness({
      scripts: [{ gate, events: [{ type: 'final_text', content: '看到了图片' }, doneEvent] }],
      loadAttachments: loader,
    });

    await runner.handleInbound(
      attachmentInbound('owner-1', [{ type: MessageItemType.IMAGE, image_item: {} }]),
    );
    await waitFor(() => agent.runs.length === 1);
    const path = paths[0]!;

    // The run is still gated open: the file must be readable right now.
    await expect(stat(path)).resolves.toBeTruthy();
    const prompt = agent.runs[0]?.prompt ?? '';
    expect(prompt).toContain('<attachments');
    expect(prompt).toContain('请看下面的附件');
    expect(prompt).not.toContain('只支持文本消息');
    expect(promptAttachmentEntries(prompt)).toEqual([
      {
        index: 1,
        kind: 'image',
        name: 'photo.jpg',
        path,
        size: 4,
        result: 'ok',
      },
    ]);
    expect(port.sent).toHaveLength(0);

    gate.resolve();
    await runner.whenIdle();

    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(port.textAt(0)).toContain('看到了图片');
  });

  it('accepts text plus attachments and keeps their received order', async () => {
    const { loader } = fileLoader([
      { kind: 'image', name: 'one.png', content: '1' },
      { kind: 'image', name: 'two.png', content: '2' },
      { kind: 'video', name: 'clip.mp4', content: 'video' },
      { kind: 'file', name: 'report.pdf', content: '%PDF' },
    ]);
    const { runner, agent } = await makeHarness({
      scripts: [{ events: [{ type: 'final_text', content: '按顺序看完了' }, doneEvent] }],
      loadAttachments: loader,
    });

    await runner.handleInbound(
      attachmentInbound(
        'owner-1',
        [
          { type: MessageItemType.IMAGE, image_item: {} },
          { type: MessageItemType.IMAGE, image_item: {} },
          { type: MessageItemType.VIDEO, video_item: {} },
          { type: MessageItemType.FILE, file_item: { file_name: 'report.pdf' } },
        ],
        '请按顺序看这些附件',
      ),
    );
    await runner.whenIdle();

    const prompt = agent.runs[0]?.prompt ?? '';
    expect(prompt).toContain('请按顺序看这些附件');
    const entries = promptAttachmentEntries(prompt);
    expect(entries.map((entry) => entry.name)).toEqual([
      'one.png',
      'two.png',
      'clip.mp4',
      'report.pdf',
    ]);
    expect(entries.map((entry) => entry.index)).toEqual([1, 2, 3, 4]);
    expect(entries.map((entry) => entry.kind)).toEqual(['image', 'image', 'video', 'file']);
    expect(entries.map((entry) => entry.result)).toEqual(['ok', 'ok', 'ok', 'ok']);
  });

  it('reports per-item download failures next to successful attachments', async () => {
    const { loader, paths } = fileLoader(
      [{ kind: 'image', name: 'ok.png', content: 'x' }],
      [{ kind: 'file', name: 'broken.pdf', error: '媒体下载 HTTP 403' }],
    );
    const { runner, agent } = await makeHarness({
      scripts: [{ events: [{ type: 'final_text', content: '有附件失败' }, doneEvent] }],
      loadAttachments: loader,
    });

    await runner.handleInbound(
      attachmentInbound(
        'owner-1',
        [
          { type: MessageItemType.IMAGE, image_item: {} },
          { type: MessageItemType.FILE, file_item: { file_name: 'broken.pdf' } },
        ],
        '附件收到了吗',
      ),
    );
    await runner.whenIdle();

    expect(promptAttachmentEntries(agent.runs[0]?.prompt ?? '')).toEqual([
      {
        index: 1,
        kind: 'image',
        name: 'ok.png',
        path: paths[0],
        size: 1,
        result: 'ok',
      },
      {
        index: 2,
        kind: 'file',
        name: 'broken.pdf',
        result: 'failed',
        error: '媒体下载 HTTP 403',
      },
    ]);
    // Successful files are still cleaned up after the run.
    await expect(stat(paths[0]!)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('cleans up temp files when the user stops the run', async () => {
    const gate = deferred();
    const { loader, paths } = fileLoader([
      { kind: 'video', name: 'clip.mp4', content: 'video' },
    ]);
    const { runner, port, agent } = await makeHarness({
      scripts: [{ gate, events: [{ type: 'final_text', content: 'never' }, doneEvent] }],
      loadAttachments: loader,
    });

    await runner.handleInbound(
      attachmentInbound('owner-1', [{ type: MessageItemType.VIDEO, video_item: {} }]),
    );
    await waitFor(() => agent.runs.length === 1);
    await expect(stat(paths[0]!)).resolves.toBeTruthy();

    await runner.handleInbound(inbound('owner-1', '/stop'));
    await runner.whenIdle();

    await expect(stat(paths[0]!)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(port.textAt(0)).toContain('已请求停止当前运行');
  });

  it('uses the shared WeChat downloader by default for a PDF attachment', async () => {
    const key = randomBytes(16);
    const raw = Buffer.from('%PDF-1.7 example');
    const cipher = createCipheriv('aes-128-ecb', key, null);
    const encrypted = Buffer.concat([cipher.update(raw), cipher.final()]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(encrypted))));
    const gate = deferred();
    const { runner, agent } = await makeHarness({
      scripts: [{ gate, events: [{ type: 'final_text', content: 'PDF 已读' }, doneEvent] }],
    });

    await runner.handleInbound(
      attachmentInbound('owner-1', [
        {
          type: MessageItemType.FILE,
          file_item: {
            file_name: 'report.pdf',
            media: {
              full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/download',
              aes_key: key.toString('base64'),
            },
          },
        },
      ]),
    );
    await waitFor(() => agent.runs.length === 1);

    const [entry] = promptAttachmentEntries(agent.runs[0]?.prompt ?? '');
    expect(entry).toMatchObject({
      index: 1,
      kind: 'file',
      name: 'report.pdf',
      result: 'ok',
    });
    const path = String(entry?.path);
    expect(path).toMatch(/-report\.pdf$/);
    expect(await readFile(path)).toEqual(raw);

    gate.resolve();
    await runner.whenIdle();
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('weixin runner plain-text runs', () => {
  it('shows typing, sends the final text with contextToken and a footer', async () => {
    const { runner, port, appPaths } = await makeHarness({
      ownerId: 'owner-1',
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

    await runner.handleInbound(inbound('owner-1', 'hello', 'ctx-42'));
    await runner.whenIdle();

    expect(port.typingStarts).toEqual(['owner-1']);
    expect(port.typingStops).toEqual(['owner-1']);
    expect(port.sent).toHaveLength(1);
    const reply = port.textAt(0);
    expect(reply).toContain('Hello!');
    expect(reply).not.toContain('hmm');
    expect(reply).toContain('工具 1 次');
    expect(port.sent[0]?.opts?.contextToken).toBe('ctx-42');
    expect(port.sent[0]?.peer).toBe('owner-1');

    await runner.stop();
    const sessions = JSON.parse(await readFile(appPaths.sessionsFile, 'utf8')) as Record<
      string,
      { sessionId?: string }
    >;
    expect(sessions['wx:dm:owner-1']?.sessionId).toBe('sess-1');
  });

  it('falls back to streamed text when no final_text event arrives', async () => {
    const { runner, port } = await makeHarness({
      scripts: [{ events: [{ type: 'text', delta: 'streamed answer' }, doneEvent] }],
    });

    await runner.handleInbound(inbound('owner-1', 'hello'));
    await runner.whenIdle();

    expect(port.textAt(0)).toContain('streamed answer');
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

    await runner.handleInbound(inbound('owner-1', 'first'));
    await runner.whenIdle();
    await runner.handleInbound(inbound('owner-1', 'second'));
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(2);
    expect(agent.runs[1]?.sessionId).toBe('sess-9');
  });

  it('resumes a Codex thread and starts a fresh thread after /new', async () => {
    const { runner, agent, appPaths } = await makeHarness({
      agentKind: 'codex',
      scripts: [
        { events: [{ type: 'system', threadId: 'thread-1' }, doneEvent] },
        { events: [{ type: 'system', threadId: 'thread-1' }, doneEvent] },
        { events: [{ type: 'system', threadId: 'thread-2' }, doneEvent] },
      ],
    });
    await runner.handleInbound(inbound('owner-1', 'first'));
    await runner.whenIdle();
    await runner.handleInbound(inbound('owner-1', 'second'));
    await runner.whenIdle();
    expect(agent.runs[1]?.threadId).toBe('thread-1');
    await runner.handleInbound(inbound('owner-1', '/new'));
    await runner.handleInbound(inbound('owner-1', 'third'));
    await runner.whenIdle();
    expect(agent.runs[2]?.threadId).toBeUndefined();
    const catalog = JSON.parse(await readFile(appPaths.sessionsFile + '.catalog.json', 'utf8'));
    expect(catalog[0]?.threadId).toBe('thread-2');
  });

  it('reports an empty run without dropping the typing lifecycle', async () => {
    const { runner, port } = await makeHarness({
      scripts: [{ events: [{ type: 'system', sessionId: 'sess-1' }, doneEvent] }],
    });

    await runner.handleInbound(inbound('owner-1', 'hello'));
    await runner.whenIdle();

    expect(port.textAt(0)).toContain('本轮没有输出');
    expect(port.typingStarts).toHaveLength(1);
    expect(port.typingStops).toHaveLength(1);
  });

  it('sends a failure message and stops typing when the agent errors', async () => {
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

    await runner.handleInbound(inbound('owner-1', 'hello', 'ctx-err'));
    await runner.whenIdle();

    expect(port.textAt(0)).toContain('⚠️ 运行失败：boom');
    expect(port.sent[0]?.opts?.contextToken).toBe('ctx-err');
    expect(port.typingStops).toEqual(['owner-1']);
  });

  it('returns from handleInbound immediately while the run is still active', async () => {
    const gate = deferred();
    const { runner, port, agent } = await makeHarness({
      scripts: [{ gate, events: [{ type: 'final_text', content: 'late reply' }, doneEvent] }],
    });

    // The run cannot finish before the gate opens, so resolving here proves the
    // transport is not blocked by it (otherwise `/stop` would queue behind the run).
    await runner.handleInbound(inbound('owner-1', 'sleep 20'));
    await waitFor(() => agent.runs.length === 1);
    expect(port.sent).toHaveLength(0);

    gate.resolve();
    await runner.whenIdle();
    expect(port.sent).toHaveLength(1);
    expect(port.textAt(0)).toContain('late reply');
  });

  it('whenIdle resolves only after the queued run finishes', async () => {
    const gate = deferred();
    const { runner, agent } = await makeHarness({
      scripts: [{ gate, events: [{ type: 'final_text', content: 'ok' }, doneEvent] }],
    });

    await runner.handleInbound(inbound('owner-1', 'hi'));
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

    await runner.handleInbound(inbound('owner-1', 'one'));
    await waitFor(() => agent.runs.length === 1);
    await runner.handleInbound(inbound('owner-1', 'two'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(agent.runs).toHaveLength(1);
    expect(agent.runs[0]?.prompt).toBe('one');

    gate.resolve();
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(2);
    expect(agent.runs[1]?.prompt).toBe('two');
    expect(port.sent).toHaveLength(2);
    expect(port.textAt(0)).toContain('first reply');
    expect(port.textAt(1)).toContain('second reply');
  });

  it('interrupts the active run on /stop while queued work still settles', async () => {
    const gate = deferred();
    const { runner, port, agent } = await makeHarness({
      scripts: [{ gate, events: [doneEvent] }],
    });

    await runner.handleInbound(inbound('owner-1', 'long task'));
    await waitFor(() => agent.runs.length === 1);

    await runner.handleInbound(inbound('owner-1', '/stop'));

    expect(port.sent).toHaveLength(1);
    expect(port.textAt(0)).toContain('已请求停止当前运行');
    expect(agent.stops).toHaveLength(1);

    await runner.whenIdle();
    // The interrupted run must not append its trailing reply after /stop.
    expect(port.sent).toHaveLength(1);
  });
});

describe('weixin runner memo route', () => {
  const MEMO_CLOCK = Date.parse('2026-12-18T01:47:12.000Z');
  const dayFile = (memoDir: string): string => join(memoDir, '2026', '1218.md');

  it('saves a triggered message verbatim without running the agent', async () => {
    clock = MEMO_CLOCK;
    const { runner, port, agent, memoDir } = await makeHarness({ memo: {} });

    await runner.handleInbound(inbound('owner-1', '随手记：今天想到一件事\n第二行不动'));

    expect(agent.runs).toHaveLength(0);
    expect(port.textAt(0)).toBe('✓ 09:47:12');
    const body = await readFile(dayFile(memoDir!), 'utf8');
    expect(body).toContain('今天想到一件事\n第二行不动');
    expect(body).toContain('at:2026-12-18T09:47:12+08:00');
  });

  it('asks for content when only the trigger was sent', async () => {
    const { runner, port, agent, memoDir } = await makeHarness({ memo: {} });

    await runner.handleInbound(inbound('owner-1', '随手记：'));

    expect(agent.runs).toHaveLength(0);
    expect(port.textAt(0)).toContain('后面接要记的内容');
    await expect(stat(dayFile(memoDir!))).rejects.toThrow();
  });

  it('keeps attachments on the agent path instead of silently dropping them', async () => {
    const { runner, port, agent, memoDir } = await makeHarness({ memo: {} });

    await runner.handleInbound(
      attachmentInbound(
        'owner-1',
        [{ type: MessageItemType.IMAGE, image_item: {} }],
        '随手记：看这张图',
      ),
    );

    expect(agent.runs).toHaveLength(0);
    expect(port.textAt(0)).toContain('只记文字');
    await expect(stat(dayFile(memoDir!))).rejects.toThrow();
  });

  it('leaves ordinary conversation to the agent', async () => {
    const { runner, agent } = await makeHarness({
      memo: {},
      scripts: [{ events: [{ type: 'final_text', content: 'ok' }, doneEvent] }],
    });

    await runner.handleInbound(inbound('owner-1', '今天天气不错'));
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(1);
  });

  it('is off for a profile without a memo block', async () => {
    const { runner, agent } = await makeHarness({
      scripts: [{ events: [{ type: 'final_text', content: 'ok' }, doneEvent] }],
    });

    await runner.handleInbound(inbound('owner-1', '随手记：这条应该给模型'));
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(1);
  });

  it('drops a re-delivered message instead of appending twice', async () => {
    const { runner, port, memoDir } = await makeHarness({ memo: {} });
    const message = inbound('owner-1', '随手记：只该出现一次');

    await runner.handleInbound(message);
    await runner.handleInbound(message);

    expect(port.textAt(1)).toBe('✓ 已记过');
    const body = await readFile(dayFile(memoDir!), 'utf8');
    expect(body.match(/只该出现一次/g)).toHaveLength(1);
  });

  it('stays silent when the acknowledgement is turned off', async () => {
    const { runner, port, memoDir } = await makeHarness({ memo: { ack: false } });

    await runner.handleInbound(inbound('owner-1', '随手记：安静地落盘'));

    expect(port.sent).toHaveLength(0);
    expect(await readFile(dayFile(memoDir!), 'utf8')).toContain('安静地落盘');
  });

  it('lists the trigger in /help only when the route is on', async () => {
    const on = await makeHarness({ memo: {} });
    await on.runner.handleInbound(inbound('owner-1', '/help'));
    expect(on.port.textAt(0)).toContain('「随手记」开头：只记录，不对话');

    const off = await makeHarness();
    await off.runner.handleInbound(inbound('owner-1', '/help'));
    expect(off.port.textAt(0)).not.toContain('只记录，不对话');
  });
});

describe('weixin runner commands', () => {
  it('/help lists the minimal command set', async () => {
    const { runner, port } = await makeHarness();

    await runner.handleInbound(inbound('owner-1', '/help'));

    const reply = port.textAt(0);
    expect(reply).toContain('/new');
    expect(reply).toContain('/stop');
    expect(reply).toContain('/status');
  });

  it('/status reports agent, model, cwd and run state without the token', async () => {
    const { runner, port, runtime } = await makeHarness();

    await runner.handleInbound(inbound('owner-1', '/status'));

    const reply = port.textAt(0);
    expect(reply).toContain('agent: dsh');
    expect(reply).toContain('cwd: …/workspace');
    expect(reply).not.toContain(runtime.profileConfig.workspaces.default);
    expect(reply).toContain('会话: 无');
    expect(reply).toContain('运行中: 否');
    expect(reply).toContain('运行时长:');
    expect(reply).not.toContain(ACCOUNT.token);
  });

  it('/new clears the stored session', async () => {
    const { runner, port, appPaths } = await makeHarness({
      scripts: [
        { events: [{ type: 'system', sessionId: 'sess-1' }, doneEvent] },
      ],
    });

    await runner.handleInbound(inbound('owner-1', 'remember me'));
    await runner.whenIdle();
    await runner.handleInbound(inbound('owner-1', '/new'));

    expect(port.textAt(1)).toContain('已开始新会话');
    await runner.stop();
    const sessions = JSON.parse(await readFile(appPaths.sessionsFile, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(sessions['wx:dm:owner-1']).toBeUndefined();
  });

  it('forwards unknown slash commands to the agent like Feishu does', async () => {
    const { runner, port, agent } = await makeHarness({
      scripts: [{ events: [{ type: 'final_text', content: 'handled' }, doneEvent] }],
    });

    await runner.handleInbound(inbound('owner-1', '/wat'));
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(1);
    expect(agent.runs[0]?.prompt).toBe('/wat');
    expect(port.textAt(0)).toContain('handled');
  });

  it('stop() aborts the active run and skips queued messages', async () => {
    const gate = deferred();
    const { runner, port, agent } = await makeHarness({
      scripts: [{ gate, events: [doneEvent] }],
    });

    await runner.handleInbound(inbound('owner-1', 'one'));
    await waitFor(() => agent.runs.length === 1);
    await runner.handleInbound(inbound('owner-1', 'two'));

    await runner.stop();
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(1);
    expect(port.sent).toHaveLength(0);
  });

  it('merges consecutive messages from one peer into a single run', async () => {
    const { runner, port, agent } = await makeHarness({
      mergeDebounceMs: 50,
      scripts: [{ events: [{ type: 'final_text', content: 'merged' }, doneEvent] }],
    });

    await runner.handleInbound(inbound('owner-1', '第一段'));
    await runner.handleInbound(inbound('owner-1', '第二段'));
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(1);
    expect(agent.runs[0]?.prompt).toBe('第一段\n\n第二段');
    expect(port.sent).toHaveLength(1);
    // The reply goes out with the latest context token of the burst.
    expect(port.textAt(0)).toContain('merged');
  });

  it('keeps different peers in separate merges', async () => {
    const { runner, agent } = await makeHarness({
      ownerId: 'owner-1',
      allowedUsers: ['friend-1'],
      mergeDebounceMs: 50,
      scripts: quickScripts(2, 'peer'),
    });

    await runner.handleInbound(inbound('owner-1', 'a'));
    await runner.handleInbound(inbound('friend-1', 'b'));
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(2);
    expect(agent.runs.map((run) => run.prompt).sort()).toEqual(['a', 'b']);
  });

  it('/new drops text still waiting in the merge window', async () => {
    const { runner, port, agent } = await makeHarness({ mergeDebounceMs: 50 });

    await runner.handleInbound(inbound('owner-1', '草稿'));
    await runner.handleInbound(inbound('owner-1', '/new'));
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(0);
    expect(port.textAt(0)).toContain('已开始新会话');
  });
});

// ── P1.4: quote context, progress, rate/turn limits ───────────────────────

function refQuote(
  msg: WeixinInboundMessage,
  refId: string,
  extras: { title?: string; inlineText?: string } = {},
): WeixinInboundMessage {
  const first = msg.message.item_list?.[0] ?? { type: MessageItemType.TEXT };
  msg.message.item_list = [
    {
      ...first,
      ref_msg: {
        message_item: {
          ...(extras.inlineText ? { text_item: { text: extras.inlineText } } : {}),
          msg_id: refId,
        },
        ...(extras.title ? { title: extras.title } : {}),
      },
    },
  ];
  return msg;
}

function quickScripts(count: number, prefix = 'ok'): AgentScript[] {
  return Array.from({ length: count }, (_, index) => ({
    events: [
      { type: 'final_text' as const, content: `${prefix} ${index + 1}` },
      doneEvent,
    ],
  }));
}

describe('weixin runner quote context', () => {
  it('injects a quoted bot message into the next prompt by message id', async () => {
    const { runner, port, agent } = await makeHarness({ scripts: quickScripts(2) });

    await runner.handleInbound(inbound('owner-1', 'first question'));
    await runner.whenIdle();
    expect(port.sent).toHaveLength(1);
    const replyId = 'msg-1'; // FakePort's first outbound id

    await runner.handleInbound(refQuote(inbound('owner-1', 'quote that'), replyId));
    await runner.whenIdle();

    const prompt = agent.runs[1]?.prompt ?? '';
    expect(prompt).toContain(`<quoted_message id="${replyId}" from="bot">`);
    expect(prompt).toContain('ok 1');
    expect(prompt).toContain('quote that');
  });

  it('falls back to inline quote text, then to an unavailable marker', async () => {
    const { runner, agent } = await makeHarness({ scripts: quickScripts(2) });

    await runner.handleInbound(
      refQuote(inbound('owner-1', 'a'), 'unknown-1', { inlineText: 'inline old text' }),
    );
    await runner.whenIdle();
    expect(agent.runs[0]?.prompt).toContain('<quoted_message id="unknown-1" from="unknown">');
    expect(agent.runs[0]?.prompt).toContain('inline old text');

    await runner.handleInbound(refQuote(inbound('owner-1', 'b'), 'unknown-2'));
    await runner.whenIdle();
    expect(agent.runs[1]?.prompt).toContain('引用了某条消息（内容不可用）');
  });
});

describe('weixin runner progress messages', () => {
  it('sends one progress line per new tool burst and stays quiet when nothing changed', async () => {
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

    await runner.handleInbound(inbound('owner-1', 'long task'));
    await waitFor(() => port.sent.length >= 1, 3000);

    expect(port.textAt(0)).toContain('⏳ 仍在执行');
    // The tool counter was dropped on purpose: it read as "nothing happened".
    expect(port.textAt(0)).not.toContain('工具');
    expect(port.typingStops).toHaveLength(0);

    // Second threshold: no new tool call since the first line, so silence.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(port.sent).toHaveLength(1);
    expect(port.typingStops).toHaveLength(0);

    hold.resolve();
    await runner.whenIdle();
    expect(port.typingStops).toEqual(['owner-1']);
    expect(port.textAt(1)).toContain('done later');
  });

  it('sends nothing when the run only waits on the model', async () => {
    const hold = deferred();
    const { runner, port } = await makeHarness({
      scripts: [{ events: [{ type: 'final_text', content: 'done later' }], hold }],
      progressDelaysMs: [20, 60],
    });

    await runner.handleInbound(inbound('owner-1', 'slow answer'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(port.sent).toHaveLength(0);

    hold.resolve();
    await runner.whenIdle();
    expect(port.sent).toHaveLength(1);
    expect(port.textAt(0)).toContain('done later');
  });
});

describe('weixin runner soft turn hints', () => {
  it('adds the long hint once at round 25 and repeated hints from round 50, never blocking DSH', async () => {
    const { runner, port, agent } = await makeHarness({
      scripts: quickScripts(WEIXIN_MAX_SESSION_TURNS + 1),
    });
    const replies: string[] = [];
    for (let turn = 1; turn <= WEIXIN_MAX_SESSION_TURNS; turn += 1) {
      await runner.handleInbound(inbound('owner-1', `turn ${turn}`));
      await runner.whenIdle();
      replies.push(port.textAt(port.sent.length - 1));
    }

    expect(WEIXIN_MAX_SESSION_TURNS).toBe(50);
    expect(agent.runs).toHaveLength(50);
    // ceil(50/2)=25 → the one-shot hint appears at round 25 only.
    expect(replies[23]).not.toContain('当前会话较长');
    expect(replies[24]).toContain('当前会话较长');
    expect(replies[25]).not.toContain('当前会话较长');
    expect(replies[48]).not.toContain('消息交互次数较多');
    expect(replies[49]).toContain('消息交互次数较多');
    expect(replies[49]).not.toContain('当前会话较长');

    // Round 51 is still answered by DSH, with the repeated hint appended.
    await runner.handleInbound(inbound('owner-1', 'turn 51'));
    await runner.whenIdle();
    expect(agent.runs).toHaveLength(51);
    const last = port.textAt(port.sent.length - 1);
    expect(last).toContain('ok 51');
    expect(last).toContain('消息交互次数较多');
  });

  it('derives hint rounds from maxSessionTurns (limit 4: once at round 2, every reply from round 4)', async () => {
    const { runner, port, agent } = await makeHarness({
      scripts: quickScripts(5),
      maxSessionTurns: 4,
    });
    const replies: string[] = [];
    for (let turn = 1; turn <= 5; turn += 1) {
      await runner.handleInbound(inbound('owner-1', `turn ${turn}`));
      await runner.whenIdle();
      replies.push(port.textAt(port.sent.length - 1));
    }

    expect(agent.runs).toHaveLength(5); // no turn is ever blocked
    expect(replies[0]).not.toContain('当前会话较长');
    expect(replies[1]).toContain('当前会话较长');
    expect(replies[2]).not.toContain('当前会话较长');
    expect(replies[3]).toContain('消息交互次数较多');
    expect(replies[4]).toContain('消息交互次数较多');
    expect(replies[4]).toContain('ok 5');
  });

  it('resets the counter and the one-shot hint on /new', async () => {
    const { runner, port, agent, appPaths } = await makeHarness({
      scripts: quickScripts(6),
      maxSessionTurns: 4,
    });
    for (let turn = 1; turn <= 4; turn += 1) {
      await runner.handleInbound(inbound('owner-1', `turn ${turn}`));
      await runner.whenIdle();
    }
    expect(port.textAt(port.sent.length - 1)).toContain('消息交互次数较多');

    await runner.handleInbound(inbound('owner-1', '/new'));
    await runner.handleInbound(inbound('owner-1', 'fresh start'));
    await runner.whenIdle();
    expect(agent.runs).toHaveLength(5);
    expect(port.textAt(port.sent.length - 1)).toContain('ok 5');
    expect(port.textAt(port.sent.length - 1)).not.toContain('当前会话较长');
    expect(port.textAt(port.sent.length - 1)).not.toContain('消息交互次数较多');

    // The one-shot hint fires again after the reset once the count reaches half.
    await runner.handleInbound(inbound('owner-1', 'second turn'));
    await runner.whenIdle();
    expect(port.textAt(port.sent.length - 1)).toContain('当前会话较长');

    await runner.stop();
    const persisted = JSON.parse(
      await readFile(weixinTurnsPath(appPaths.profileDir), 'utf8'),
    ) as { turns: Record<string, number> };
    expect(persisted.turns[`${ACCOUNT.id}|owner-1`]).toBe(2);
  });
});

describe('weixin runner turn store helpers', () => {
  it('persists per-peer counts as 0600 and resumes them after restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-weixin-turns-'));
    roots.push(root);
    const profileDir = join(root, 'profiles', 'wx');
    await mkdir(join(profileDir, 'weixin'), { recursive: true });

    const first = new WeixinTurnCounter(profileDir, ACCOUNT.id);
    await first.load();
    first.increment('owner-1');
    first.increment('owner-1');
    first.increment('owner-1');
    first.increment('other-peer');
    await first.flush();

    const file = weixinTurnsPath(profileDir);
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }

    const second = new WeixinTurnCounter(profileDir, ACCOUNT.id);
    await second.load();
    expect(second.get('owner-1')).toBe(3);
    expect(second.get('other-peer')).toBe(1);
    second.reset('owner-1');
    await second.flush();

    const third = new WeixinTurnCounter(profileDir, ACCOUNT.id);
    await third.load();
    expect(third.get('owner-1')).toBe(0);
  });

  it('maps used turns to the soft hint copy and caps a run at five outbound messages', () => {
    expect(WEIXIN_MAX_SESSION_TURNS).toBe(50);
    expect(WEIXIN_TURN_LONG_NOTICE).toContain('当前会话较长');
    expect(WEIXIN_TURN_REPEATED_NOTICE).toContain('消息交互次数较多');

    expect(weixinTurnSoftNotice(24)).toBeUndefined();
    expect(weixinTurnSoftNotice(25)).toBe('long');
    expect(weixinTurnSoftNotice(49)).toBe('long');
    expect(weixinTurnSoftNotice(50)).toBe('repeated');
    expect(weixinTurnSoftNotice(51)).toBe('repeated');
    // Custom threshold 4: half at round 2, repeated from round 4.
    expect(weixinTurnSoftNotice(1, 4)).toBeUndefined();
    expect(weixinTurnSoftNotice(2, 4)).toBe('long');
    expect(weixinTurnSoftNotice(4, 4)).toBe('repeated');

    const budget = new RunOutboundBudget();
    for (let index = 0; index < WEIXIN_MAX_RUN_OUTBOUND_MESSAGES; index += 1) {
      expect(budget.take()).toBe(true);
    }
    expect(budget.take()).toBe(false);
    expect(budget.usedCount).toBe(WEIXIN_MAX_RUN_OUTBOUND_MESSAGES);
  });
});

function textOf(entry: SentMessage): string {
  return entry.payload.kind === 'text' ? entry.payload.text : '';
}

it('routes script messages without initializing an agent and keeps the access gate', async () => {
  const { runner, port, agent } = await makeHarness({ scriptMode: true });
  await runner.handleInbound(inbound('unlisted', 'unlisted'));
  await runner.handleInbound(inbound('owner-1', '  original  '));
  await runner.whenIdle();
  expect(agent.runs).toHaveLength(0);
  expect(port.sent).toHaveLength(1);
  expect(port.textAt(0)).toBe('  original  ');
  expect(port.sent[0]?.opts?.contextToken).toBe('ctx-1');
  expect(port.typingStarts).toEqual(['owner-1']);
  expect(port.typingStops).toEqual(['owner-1']);
});

it('keeps Script-mode typing active through the last queued receipt in the same chat', async () => {
  const { runner, port } = await makeHarness({ scriptMode: true });
  const firstReply = deferred();
  const secondReply = deferred();
  const send = port.send.bind(port);
  vi.spyOn(port, 'send').mockImplementation(async (peer, payload, opts) => {
    const result = await send(peer, payload, opts);
    await (port.sent.length === 1 ? firstReply.promise : secondReply.promise);
    return result;
  });

  try {
    await runner.handleInbound(inbound('owner-1', 'first'));
    await waitFor(() => port.sent.length === 1);
    expect(port.typingStarts).toEqual(['owner-1']);
    expect(port.typingStops).toEqual([]);

    await runner.handleInbound(inbound('owner-1', 'second'));
    firstReply.resolve();
    await waitFor(() => port.sent.length === 2);
    expect(port.typingStarts).toEqual(['owner-1']);
    expect(port.typingStops).toEqual([]);
  } finally {
    firstReply.resolve();
    secondReply.resolve();
  }

  await runner.whenIdle();
  expect(port.typingStops).toEqual(['owner-1']);
});

it('clears Script-mode typing after a failed script and a failed receipt', async () => {
  const { runner, port } = await makeHarness({ scriptMode: true, scriptArgs: ['-e', 'process.exit(1)'] });
  const send = vi.spyOn(port, 'send').mockRejectedValue(new Error('send failed'));

  await runner.handleInbound(inbound('owner-1', 'example'));
  await runner.whenIdle();

  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[1]).toEqual({ kind: 'text', text: '处理失败，任务已保留，可由管理员重试。' });
  expect(port.typingStarts).toEqual(['owner-1']);
  expect(port.typingStops).toEqual(['owner-1']);
});

it('still sends the Script-mode receipt when typing is unavailable', async () => {
  const { runner, port } = await makeHarness({ scriptMode: true });
  vi.spyOn(port, 'startTyping').mockRejectedValue(new Error('typing ticket unavailable'));

  await runner.handleInbound(inbound('owner-1', 'record this'));
  await runner.whenIdle();

  expect(port.textAt(0)).toBe('record this');
});

describe('weixin runner schedules', () => {
  it('runs a due schedule in the same conversation and reuses its session', async () => {
    const { runner, port, agent, appPaths } = await makeHarness({
      scheduleTickMs: 5,
      scripts: [
        {
          events: [
            { type: 'system', sessionId: 'sess-sched' },
            { type: 'final_text', content: 'first reply' },
            doneEvent,
          ],
        },
        { events: [{ type: 'final_text', content: 'scheduled report' }, doneEvent] },
      ],
    });

    // A normal turn establishes the session and the reply context token.
    await runner.handleInbound(inbound('owner-1', 'hello'));
    await runner.whenIdle();
    expect(agent.runs).toHaveLength(1);

    const store = new ScheduleStore(schedulesFileFor(appPaths.profileDir));
    await store.load();
    await store.add({
      cron: '* * * * *',
      prompt: '整理今天的账目',
      scope: 'wx:dm:owner-1',
      title: '每日账目',
    });

    await runner.ready?.();
    await runner.whenIdle();

    expect(agent.runs).toHaveLength(2);
    expect(agent.runs[1]?.prompt).toContain('[定时任务');
    expect(agent.runs[1]?.prompt).toContain('整理今天的账目');
    expect(agent.runs[1]?.sessionId).toBe('sess-sched');
    expect(port.textAt(1)).toContain('scheduled report');
  });
});
