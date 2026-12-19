import { displayLocalPath } from '../core/path-privacy';
import { rm as removeTemporaryMedia } from 'node:fs/promises';
import { ScriptDispatcher } from '../plugins/dispatcher';
import { join } from 'node:path';
/**
 * 微信客服 (WeCom Kefu) DM → DSH session orchestration.
 *
 * Transport → agent boundary for the KF channel. It mirrors the WeChat runner
 * (`runtime/weixin-runner.ts`) — one private conversation per external user,
 * fail-closed access delegated to the injected `accessFor`, a minimal slash
 * command set and one serial run at a time — and reuses the channel-neutral
 * kernel (run-flow / run-executor / session / workspace stores).
 *
 * What is different from WeChat:
 *  - `enter_session` events carry a one-time `welcome_code`; answering them is
 *    the only "proactive" message KF allows, so the runner sends the welcome
 *    before touching anything else.
 *  - There is no typing indicator, no context token and no quote support.
 *    A bilingual receipt is sent after the first message or >24 h of silence.
 *  - WeCom allows at most 5 outbound messages per user interaction (48 h), so
 *    progress messages default to OFF and one run may emit at most
 *    {@link WECOM_KF_MAX_RUN_OUTBOUND_MESSAGES} messages.
 *  - Text is capped at 2048 UTF-8 **bytes**; the port splits, the runner only
 *    counts logical messages against its budget.
 */
import { capabilityFor, type AgentCapability } from '../agent/capability';
import type { AgentAdapter } from '../agent/types';
import { ActiveRuns } from '../bot/active-runs';
import { ProcessPool } from '../bot/process-pool';
import { recordRunSessionEvent, startRunFlow } from '../bot/run-flow';
import { PersonaInjectionTracker } from '../persona/inject';
import { runPersonaCompactionIfNeeded } from '../persona/compact';
import { WecomKfActivityStore } from '../channel/wecom-kf/activity-store';
import type { WecomKfAccount } from '../channel/wecom-kf/credentials';
import {
  WECOM_KF_MAX_TEXT_BYTES,
  splitWecomKfText,
  type WecomKfChannelPort,
} from '../channel/wecom-kf/port';
import {
  WecomKfEventType,
  type WecomKfEventContent,
  type WecomKfInboundMessage,
} from '../channel/wecom-kf/protocol/types';
import { log } from '../core/logger';
import {
  formatStillRunning,
  MAX_PROGRESS_MESSAGES,
  RunProgressGate,
} from '../core/run-progress';
import type { AccessDecision } from '../policy/access';
import type { RunPolicyAllow } from '../policy/run-policy';
import { SessionStore } from '../session/store';
import { WorkspaceStore } from '../workspace/store';
import { createRuntimeAgent } from './agent-runtime';
import type { ProfileRuntime } from './profile-runtime';
import { RunExecutor, type RunExecution } from './run-executor';

export interface WecomKfRunnerDeps {
  loadMedia?: (msg: WecomKfInboundMessage) => Promise<import('../plugins/protocol').ScriptAttachment[]>;
  runtime: ProfileRuntime;
  account: WecomKfAccount;
  port: WecomKfChannelPort;
  /** Injectable agent factory (tests pass a fake agent). */
  createAgent?: () => AgentAdapter;
  /** Injectable clock (tests pass a deterministic one). */
  now?: () => number;
  /**
   * Test seam: progress-message thresholds (ms). Defaults to `[]` — progress
   * chatter is disabled because WeCom caps outbound messages per interaction.
   */
  progressDelaysMs?: readonly number[];
  /** User↔bot rounds kept for `/status` (never blocks a run; KF has no cap). */
  maxSessionTurns?: number;
  /**
   * Access control for one customer (`external_userid`). Undefined or a deny
   * decision drops the message silently (fail closed); omitted denies everyone.
   */
  accessFor?: (externalUserId: string) => AccessDecision | undefined;
  /** Welcome text for `enter_session`; defaults to {@link WECOM_KF_DEFAULT_WELCOME}. */
  welcomeText?: string;
}

export interface WecomKfRunner {
  /**
   * Consume one inbound KF item (message or event).
   *
   * Commands are handled inline (so `/stop` can interrupt a run); plain text is
   * queued and this resolves as soon as it is scheduled — NOT when the run
   * finishes. The transport awaits this method per item, and blocking it for a
   * long run would stop the callback/poll loop from reading `/stop`.
   */
  ready?(): Promise<void>;
  handleInbound(msg: WecomKfInboundMessage): Promise<void>;
  /** Resolve once the queue has drained and no run is active. */
  whenIdle(): Promise<void>;
  /** Stop accepting work, interrupt the active run and flush stores. */
  stop(): Promise<void>;
}

interface Stores {
  sessions: SessionStore;
  workspaces: WorkspaceStore;
}

interface CollectedRun {
  text: string;
  errorMessage?: string;
}

const COMMAND_HELP = [
  '微信客服桥接可用命令：',
  '/new 或 /reset  开始新会话',
  '/stop           停止当前运行',
  '/status         查看当前状态',
  '/help           查看本帮助',
  '直接发送文字即可与 DSH 对话。',
].join('\n');

const USAGE_HINT = '未知命令。发送 /help 查看可用命令；直接输入文字可与 DSH 对话。';

export const WECOM_KF_TEXT_ONLY_HINT =
  '目前只支持文本消息，图片/文件/语音等将在后续版本支持。';

export const WECOM_KF_DEFAULT_WELCOME =
  '你好，我是 AI 助手，直接发送消息即可对话（发送 /help 查看命令）。';

export const WECOM_KF_RECEIVED_ACK =
  '收到，正在为你准备回复，请稍等……\nMessage received. I’m preparing a reply. Please wait…';

/**
 * Progress messages are OFF by default: WeCom allows max 5 outbound messages
 * per user interaction, so even two "still running" lines would eat half of it.
 *
 * A profile that sets `showProgress: true` gets `DEFAULT_PROGRESS_DELAYS_MS`
 * (60s / 180s, new-tool-calls only) from `wecom-kf-profile.ts`.
 */
export const WECOM_KF_PROGRESS_DELAYS_MS: readonly number[] = [];

/** Soft turn count kept for `/status`; KF itself does not cap the window. */
export const WECOM_KF_MAX_SESSION_TURNS = 50;

/**
 * Hard cap on outbound **wire messages (chunks)** one run may emit.
 *
 * WeCom allows at most 5 outbound messages per user interaction (48 h), and one
 * logical `port.send()` can become several wire messages because the port
 * splits text at 2048 UTF-8 bytes. The budget is therefore counted in chunks,
 * not sends: 4 chunks are left for the run and 1 of WeCom's 5 is kept as
 * headroom for a following welcome/command/next reply.
 *
 * Receipt acknowledgements share this budget with progress and final replies.
 * The guarantee is scoped to one run: the event-driven welcome message and the
 * inline command replies (`/help`, `/status`, ...) are *not* charged against a
 * run's budget.
 */
export const WECOM_KF_MAX_RUN_OUTBOUND_MESSAGES = 4;

/**
 * Appended when an answer had to be cut to fit the per-run wire-message quota.
 * Chinese because it is user-facing; short enough to fit in the last granted
 * chunk.
 */
export const WECOM_KF_TRUNCATION_NOTE =
  '\n\n（内容过长，已截断；可以让我把完整结果写入文件后给出路径）';

/**
 * Per-run outbound budget, counted in the wire messages (text chunks) the port
 * will actually call `kf/send_msg` with — never in logical `port.send()` calls.
 */
export class RunOutboundBudget {
  private used = 0;

  constructor(readonly limit: number = WECOM_KF_MAX_RUN_OUTBOUND_MESSAGES) {}

  /** Wire messages still available in this run. */
  get remaining(): number {
    return Math.max(0, this.limit - this.used);
  }

  /**
   * Reserve up to `n` wire messages and return how many were granted.
   *
   * Never grants more than {@link remaining}, so the caller can split a payload
   * and trust the granted count as a hard wire-message ceiling.
   */
  takeUpTo(n = 1): number {
    const wanted = Math.max(0, Math.floor(n));
    const granted = Math.min(wanted, this.remaining);
    this.used += granted;
    return granted;
  }

  get usedCount(): number {
    return this.used;
  }
}

/** A payload that has been fitted to a granted wire-message count. */
export interface WecomKfRunPayloadPlan {
  /** Text to hand to `port.send()` (the port chunks it into exactly `chunks`). */
  text: string;
  /** Number of wire messages (chunks) the payload will occupy. */
  chunks: number;
  /** True when content was dropped and {@link WECOM_KF_TRUNCATION_NOTE} added. */
  truncated: boolean;
}

export type WecomKfRunSendPlan =
  | ({ ok: true } & WecomKfRunPayloadPlan)
  | { ok: false; reason: 'empty' | 'budget-exhausted' };

/**
 * Fit one run-lifecycle text into the run's remaining wire-message budget.
 *
 * The text is pre-split with the port's own splitter so the budget is charged
 * for the chunks the port will really send (a long Chinese answer can be 5+
 * chunks from a single `send()`). When only part of it fits, the payload is cut
 * and a truncation note is appended; the final payload is re-split and checked
 * so it can never exceed the granted chunk count.
 */
export function planWecomKfRunText(
  text: string,
  budget: RunOutboundBudget,
): WecomKfRunSendPlan {
  const chunks = splitWecomKfText(text);
  if (chunks.length === 0) return { ok: false, reason: 'empty' };

  const granted = budget.takeUpTo(chunks.length);
  if (granted === 0) return { ok: false, reason: 'budget-exhausted' };
  if (granted >= chunks.length) {
    return { ok: true, text, chunks: chunks.length, truncated: false };
  }

  const payload = fitTruncatedPayload(text, granted);
  if (payload === '') return { ok: false, reason: 'budget-exhausted' };
  return {
    ok: true,
    text: payload,
    // The fitter guarantees this; keep it derived rather than asserted so the
    // budget can never be overcharged.
    chunks: splitWecomKfText(payload).length,
    truncated: true,
  };
}

/**
 * Cut `text` so that `text + truncation note` spans at most `granted` wire
 * chunks. Trimming is byte/proportional: the note costs ~90 bytes, so at most a
 * couple of iterations are needed for the default 2048-byte cap.
 */
function fitTruncatedPayload(text: string, granted: number): string {
  const noteBytes = Buffer.byteLength(WECOM_KF_TRUNCATION_NOTE, 'utf8');
  let prefix = truncateUtf8(text, granted * WECOM_KF_MAX_TEXT_BYTES - noteBytes);
  for (;;) {
    const payload = prefix + WECOM_KF_TRUNCATION_NOTE;
    const chunkCount = splitWecomKfText(payload).length;
    if (chunkCount <= granted) return payload;
    // Drop one overflow chunk's worth of content and retry.
    const overflow = chunkCount - granted;
    const nextBytes = Buffer.byteLength(prefix, 'utf8') - overflow * WECOM_KF_MAX_TEXT_BYTES;
    if (nextBytes <= 0) {
      // The note alone does not fit (only possible for a tiny custom cap): fall
      // back to the longest plain prefix, dropping the note rather than
      // exceeding the wire quota.
      return longestPlainPrefix(text, granted);
    }
    prefix = truncateUtf8(prefix, nextBytes);
  }
}

/** Longest plain (un-noted) prefix that stays within `granted` chunks. */
function longestPlainPrefix(text: string, granted: number): string {
  let prefix = truncateUtf8(text, granted * WECOM_KF_MAX_TEXT_BYTES);
  while (prefix !== '' && splitWecomKfText(prefix).length > granted) {
    prefix = truncateUtf8(prefix, Buffer.byteLength(prefix, 'utf8') - WECOM_KF_MAX_TEXT_BYTES);
  }
  return prefix;
}

/** Cut a string to at most `maxBytes` UTF-8 bytes without splitting a code point. */
function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let used = 0;
  let end = 0;
  for (const ch of text) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (used + bytes > maxBytes) break;
    used += bytes;
    end += ch.length;
  }
  return text.slice(0, end);
}

/**
 * One KF customer's private scope.
 *
 * Namespaced by `open_kfid` too: the same WeChat customer id can exist per KF
 * account, and the Lark/WeChat scopes must stay disjoint.
 */
export function wecomKfDmScope(openKfId: string, peer: string): string {
  return `kf:dm:${openKfId}:${peer}`;
}

export function createWecomKfRunner(deps: WecomKfRunnerDeps): WecomKfRunner {
  return new WecomKfRunnerImpl(deps);
}

class WecomKfRunnerImpl implements WecomKfRunner {
  private readonly runtime: ProfileRuntime;
  private readonly port: WecomKfChannelPort;
  private readonly now: () => number;
  private readonly agent!: AgentAdapter;
  private readonly loadMedia?: WecomKfRunnerDeps['loadMedia'];
  private script?: ScriptDispatcher;
  private scriptReady?: Promise<void>;
  private readonly capability: AgentCapability;
  private readonly executor!: RunExecutor;
  private readonly startedAt: number;
  private readonly progressDelaysMs: readonly number[];
  private readonly maxSessionTurns: number;
  private readonly accessFor: ((externalUserId: string) => AccessDecision | undefined) | undefined;
  private readonly welcomeText: string;
  private readonly openKfId: string;
  private readonly activity: WecomKfActivityStore;

  private storesPromise: Promise<Stores> | undefined;
  private current: RunExecution | undefined;
  private currentPeer: string | undefined;
  private tail: Promise<void> = Promise.resolve();
  private inboundTail: Promise<void> = Promise.resolve();
  private stopped = false;
  /** In-memory round counts, only used by `/status`. */
  private readonly turns = new Map<string, number>();
  private readonly personaTracker = new PersonaInjectionTracker();

  constructor(deps: WecomKfRunnerDeps) {
    this.runtime = deps.runtime;
    this.loadMedia = deps.loadMedia;
    this.port = deps.port;
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
    this.maxSessionTurns = Math.max(1, deps.maxSessionTurns ?? WECOM_KF_MAX_SESSION_TURNS);
    this.progressDelaysMs = deps.progressDelaysMs ?? WECOM_KF_PROGRESS_DELAYS_MS;
    this.accessFor = deps.accessFor;
    this.welcomeText = deps.welcomeText ?? WECOM_KF_DEFAULT_WELCOME;
    this.openKfId = deps.account.openKfId;
    this.activity = new WecomKfActivityStore(this.runtime.appPaths.profileDir, this.openKfId);
    this.capability = capabilityFor(deps.runtime.profileConfig);
    const handler = deps.runtime.profileConfig.handler;
    if (handler?.kind === 'script') {
      this.script = new ScriptDispatcher(deps.runtime.appPaths.rootDir,
        join(deps.runtime.appPaths.profileDir, 'script-jobs'), handler,
        async (message, route, text) => { await this.port.send(message.scope, { kind: 'text', text }); }, {
          workspace: deps.runtime.profileConfig.workspaces.default ?? deps.runtime.appPaths.defaultWorkspaceDir,
          profileDir: deps.runtime.appPaths.profileDir,
        });
      this.scriptReady = this.script.start();
      return;
    }
    this.agent =
      deps.createAgent?.() ??
      createRuntimeAgent(deps.runtime.profileConfig, {
        ...deps.runtime.appPaths,
        configPath: deps.runtime.configPath,
      });
    this.executor = new RunExecutor({
      agent: this.agent,
      // The runner serializes runs itself (one DM conversation, one run), so the
      // pool only ever needs one slot.
      pool: new ProcessPool(() => 1),
      activeRuns: new ActiveRuns(),
      now: this.now,
    });
  }

  async ready(): Promise<void> { await this.scriptReady; }

  handleInbound(msg: WecomKfInboundMessage): Promise<void> {
    const task = this.inboundTail.then(() => this.acceptInbound(msg));
    this.inboundTail = task.catch(() => undefined);
    return task;
  }

  private async acceptInbound(msg: WecomKfInboundMessage): Promise<void> {
    if (this.stopped) return;

    // Events come first: `enter_session` is the only proactive message KF
    // allows and it is addressed by a one-time code, not by user content, so
    // it is deliberately not gated by the DM access list.
    if (msg.msgType === 'event' || msg.event) {
      await this.handleEvent(msg);
      return;
    }

    const peer = msg.externalUserId?.trim();
    if (!peer) {
      log.info('wecom-kf', 'inbound-missing-peer', { msgType: msg.msgType });
      return;
    }
    const access = this.accessFor?.(peer);
    if (!access?.ok) {
      log.info('wecom-kf', 'inbound-denied', { peerFingerprint: fingerprint(peer) });
      return;
    }

    if (this.script) {
      await this.scriptReady;
      const attachments = await (this.loadMedia?.(msg) ?? Promise.resolve(msg.msgType === 'text' || msg.msgType === 'link' ? [] : [{ kind: msg.msgType, name: msg.msgType, error: 'Media unavailable' }]));
      try {
        await this.script.accept({
          protocolVersion: 1, channel: 'wecom-kf', profile: this.runtime.profile,
          id: msg.msgid, scope: peer, receivedAt: msg.receivedAt,
          sentAt: msg.sendTime === undefined ? undefined : msg.sendTime * 1000,
          text: msg.raw.text?.content ?? msg.raw.link?.url ?? msg.text,
          attachments,
        });
      } finally {
        await Promise.all(attachments.map(a => 'path' in a && a.path ? removeTemporaryMedia(a.path, { force: true }) : Promise.resolve()));
      }
      return;
    }
    const idle = await this.recordActivity(peer);
    if (msg.msgType !== 'text') {
      await this.send(peer, WECOM_KF_TEXT_ONLY_HINT);
      return;
    }
    const text = msg.text.trim();
    if (text === '') {
      await this.send(peer, WECOM_KF_TEXT_ONLY_HINT);
      return;
    }
    if (text.startsWith('/')) {
      await this.handleCommand(peer, text);
      return;
    }

    // Send before queuing: another customer's slow run must not delay feedback.
    if (idle) await this.send(peer, WECOM_KF_RECEIVED_ACK);
    this.turns.set(peer, (this.turns.get(peer) ?? 0) + 1);
    this.scheduleRun(peer, text, access, idle);
  }

  async whenIdle(): Promise<void> {
    await this.scriptReady;
    await this.script?.whenIdle();
    await this.inboundTail;
    // Loop until the tail stops moving: tasks enqueued while we were awaiting
    // the previous tail must also settle before the queue counts as idle.
    for (;;) {
      const tail = this.tail;
      await tail.catch(() => undefined);
      if (tail === this.tail) return;
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.scriptReady?.catch(() => undefined);
    await this.script?.stop();
    await this.inboundTail;
    const current = this.current;
    if (current) {
      await current.stop().catch((err) => {
        log.warn('wecom-kf', 'runner-stop-run-failed', { err: errorMessage(err) });
      });
    }
    // Queued tasks observe `stopped` and return immediately, so this settles fast.
    await this.tail.catch(() => undefined);
    await this.activity.flush();
    if (this.storesPromise) {
      const stores = await this.storesPromise.catch(() => undefined);
      if (stores) {
        await Promise.allSettled([stores.sessions.flush(), stores.workspaces.flush()]);
      }
    }
    log.info('wecom-kf', 'runner-stopped', { profile: this.runtime.profile });
  }

  // ── events ───────────────────────────────────────────────────────────────

  /** Answer `enter_session` with its welcome message; stay quiet otherwise. */
  private async handleEvent(msg: WecomKfInboundMessage): Promise<void> {
    const event = msg.event ?? msg.raw.event;
    if (!event) {
      log.info('wecom-kf', 'event-missing-payload', { msgType: msg.msgType });
      return;
    }
    if (isEnterSession(event) && event.welcome_code) {
      try {
        await this.port.sendWelcome(event.welcome_code, this.welcomeText);
        log.info('wecom-kf', 'welcome-sent', { profile: this.runtime.profile });
      } catch (err) {
        // The welcome code is single-use/20 s; a failure is logged, never fatal.
        log.warn('wecom-kf', 'welcome-failed', { err: errorMessage(err) });
      }
      return;
    }
    // Other events (send-fail, recall, servicer/session status changes, ...) do
    // not need an action from the DM runner.
    log.info('wecom-kf', 'event-ignored', { eventType: event.event_type });
  }

  // ── commands ─────────────────────────────────────────────────────────────

  private async handleCommand(peer: string, text: string): Promise<void> {
    const command = (text.trim().split(/\s+/, 1)[0] ?? '').toLowerCase();
    switch (command) {
      case '/help':
        await this.send(peer, COMMAND_HELP);
        return;
      case '/new':
      case '/reset':
        await this.resetSession(peer);
        return;
      case '/stop':
        await this.stopCurrentRun(peer);
        return;
      case '/status':
        await this.sendStatus(peer);
        return;
      default:
        await this.send(peer, USAGE_HINT);
    }
  }

  private async resetSession(peer: string): Promise<void> {
    const { sessions } = await this.ensureStores();
    const scopeId = wecomKfDmScope(this.openKfId, peer);
    sessions.clear(scopeId);
    this.personaTracker.clear(scopeId);
    this.turns.delete(peer);
    await this.send(peer, '已开始新会话，下一条消息会新建 DSH session（会话轮次计数已重置）。');
  }

  private async stopCurrentRun(peer: string): Promise<void> {
    const current = this.current;
    if (!current || this.currentPeer !== peer) {
      await this.send(peer, '当前没有正在运行的任务。');
      return;
    }
    await current.stop().catch((err) => {
      log.warn('wecom-kf', 'stop-run-failed', { err: errorMessage(err) });
    });
    await this.send(peer, '已请求停止当前运行。');
  }

  private async sendStatus(peer: string): Promise<void> {
    const { sessions } = await this.ensureStores();
    const profileConfig = this.runtime.profileConfig;
    const session = sessions.getRaw(wecomKfDmScope(this.openKfId, peer));
    const model = profileConfig.preferences.model ?? '默认（未指定）';
    const cwd = profileConfig.workspaces.default ?? '（未设置）';
    const lines = [
      '微信客服私聊状态',
      `- agent: ${profileConfig.agentKind}`,
      `- model: ${model}`,
      `- cwd: ${displayLocalPath(cwd)}`,
      `- 会话: ${session?.sessionId ? '有' : '无'}`,
      `- 运行中: ${this.current && this.currentPeer === peer ? '是' : '否'}`,
      `- 轮次: ${this.turns.get(peer) ?? 0}/${this.maxSessionTurns}`,
      `- 运行时长: ${formatDuration(this.now() - this.startedAt)}`,
    ];
    await this.send(peer, lines.join('\n'));
  }

  // ── run ──────────────────────────────────────────────────────────────────

  /**
   * Queue a run without making the transport wait for it. The previous tail
   * settles first (serial runs), and every rejection is observed here so a
   * failed run can never surface as an unhandled rejection.
   */
  private scheduleRun(
    peer: string,
    prompt: string,
    access: AccessDecision,
    acknowledged: boolean,
  ): void {
    const task = async (): Promise<void> => {
      if (this.stopped) return;
      await this.runPrompt(peer, prompt, access, acknowledged);
    };
    const next = this.tail.then(task, task);
    next.catch((err: unknown) => {
      log.fail('wecom-kf', err, { step: 'inbound-run', profile: this.runtime.profile });
    });
    this.tail = next.catch(() => undefined);
  }

  private enqueuePersonaCompaction(
    peer: string,
    workspace: string,
    scopeId: string,
    access: AccessDecision,
  ): void {
    const task = async (): Promise<void> => {
      if (this.stopped) return;
      const res = await runPersonaCompactionIfNeeded({
        workspace,
        scopeId,
        scope: { source: 'im', chatId: peer, chatType: 'p2p', actorId: peer },
        access,
        capability: this.capability,
        profileConfig: this.runtime.profileConfig,
        executor: this.executor,
        profileName: this.runtime.profile,
        now: this.now,
      });
      if (res.changed && res.summary && !this.stopped) {
        await this.send(peer, res.summary);
      }
    };
    const next = this.tail.then(task, task);
    next.catch((err: unknown) => {
      log.fail('wecom-kf', err, { step: 'persona-compact', profile: this.runtime.profile });
    });
    this.tail = next.catch(() => undefined);
  }

  private async runPrompt(
    peer: string,
    prompt: string,
    access: AccessDecision,
    acknowledged: boolean,
  ): Promise<void> {
    const { sessions, workspaces } = await this.ensureStores();
    const scopeId = wecomKfDmScope(this.openKfId, peer);
    const startedAt = this.now();
    const budget = new RunOutboundBudget();
    if (acknowledged) budget.takeUpTo(1);
    const toolNames = new Map<string, number>();
    const progressTimers: NodeJS.Timeout[] = [];
    let execution: RunExecution | undefined;
    try {
      const result = await startRunFlow({
        scopeId,
        scope: { source: 'im', chatId: peer, chatType: 'p2p', actorId: peer },
        prompt,
        attachments: [],
        access,
        capability: this.capability,
        profileConfig: this.runtime.profileConfig,
        sessions,
        workspaces,
        executor: this.executor,
        now: this.now(),
        personaTracker: this.personaTracker,
        observability: {
          profile: this.runtime.profile,
          agent: this.agent.id,
          source: 'wecom-kf',
          stage: 'dm',
        },
      });
      if (!result.ok) {
        await this.sendRunText(peer, `⚠️ ${result.rejectReason.userVisible}`, budget);
        return;
      }
      execution = result.execution;
      this.current = execution;
      this.currentPeer = peer;
      progressTimers.push(...this.startProgress(peer, startedAt, toolNames, budget));
      const collected = await this.collect(execution, result.policy, sessions, scopeId, toolNames);
      // Stop the progress timers before the final reply: otherwise a timer that
      // fires while the answer is being sent appends "still running" after it.
      for (const timer of progressTimers) clearTimeout(timer);
      progressTimers.length = 0;
      // `/stop` already replied; an interrupted run must not append a stale
      // "no output" / "failed" message after the user asked it to stop.
      if (execution.handle.interrupted) return;

      const footer = formatFooter(this.now() - startedAt, totalTools(toolNames));
      if (collected.errorMessage) {
        await this.sendRunText(peer, `⚠️ 运行失败：${collected.errorMessage}`, budget);
        return;
      }
      const body = collected.text.trim();
      if (body === '') {
        await this.sendRunText(peer, `本轮没有输出。${footer}`, budget);
        return;
      }
      await this.sendRunText(peer, `${body}${footer}`, budget);
      if (this.runtime.profileConfig.persona?.enabled && !this.stopped) {
        this.enqueuePersonaCompaction(peer, result.cwdRealpath, scopeId, access);
      }
    } catch (err) {
      log.fail('wecom-kf', err, { step: 'run', profile: this.runtime.profile });
      await this.sendRunText(peer, `⚠️ 运行失败：${errorMessage(err)}`, budget);
    } finally {
      for (const timer of progressTimers) clearTimeout(timer);
      if (this.current === execution) {
        this.current = undefined;
        this.currentPeer = undefined;
      }
    }
  }

  /**
   * Emit at most two progress lines at the configured thresholds (default:
   * none, because WeCom caps outbound messages).
   *
   * Like WeChat, a line only fires when the run produced a new tool call since
   * the previous one, so a slow answer cannot turn into a heartbeat.
   */
  private startProgress(
    peer: string,
    startedAt: number,
    toolNames: Map<string, number>,
    budget: RunOutboundBudget,
  ): NodeJS.Timeout[] {
    const timers: NodeJS.Timeout[] = [];
    const gate = new RunProgressGate();
    for (const delay of this.progressDelaysMs.slice(0, MAX_PROGRESS_MESSAGES)) {
      const timer = setTimeout(() => {
        if (this.stopped) return;
        if (!gate.allow(totalTools(toolNames))) return;
        const seconds = Math.max(1, Math.round((this.now() - startedAt) / 1000));
        void this.sendRunText(peer, formatStillRunning(seconds), budget);
      }, delay);
      timer.unref?.();
      timers.push(timer);
    }
    return timers;
  }

  /**
   * Send one run-lifecycle message, enforcing the per-run wire-message budget.
   *
   * The text is pre-split (`planWecomKfRunText`) so the budget is charged for
   * the chunks the port will actually send, not for the single `send()` call.
   * If only part of it fits, the payload is truncated with a Chinese note.
   */
  private async sendRunText(peer: string, text: string, budget: RunOutboundBudget): Promise<void> {
    const plan = planWecomKfRunText(text, budget);
    if (!plan.ok) {
      if (plan.reason === 'budget-exhausted') {
        log.warn('wecom-kf', 'run-outbound-budget-exhausted', {
          limit: budget.limit,
          used: budget.usedCount,
          profile: this.runtime.profile,
        });
      }
      return;
    }
    await this.send(peer, plan.text);
  }

  private async collect(
    execution: RunExecution,
    policy: RunPolicyAllow,
    sessions: SessionStore,
    scopeId: string,
    toolNames: Map<string, number>,
  ): Promise<CollectedRun> {
    let finalText: string | undefined;
    let buffer = '';
    let errorMessage: string | undefined;
    for await (const event of execution.subscribe()) {
      switch (event.type) {
        case 'system':
          recordRunSessionEvent({
            scopeId,
            sessions,
            capability: this.capability,
            policy,
            event,
          });
          break;
        case 'text':
          buffer += event.delta;
          break;
        case 'final_text':
          finalText = event.content;
          break;
        case 'tool_use':
          toolNames.set(event.name, (toolNames.get(event.name) ?? 0) + 1);
          break;
        case 'error':
          errorMessage = event.message;
          break;
        default:
          break;
      }
    }
    return {
      text: finalText ?? buffer,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    };
  }

  // ── io helpers ───────────────────────────────────────────────────────────

  private async send(peer: string, text: string): Promise<void> {
    // During shutdown the transport may already be going away; a late reply is
    // dropped rather than logged as a send failure.
    if (this.stopped) return;
    try {
      await this.port.send(peer, { kind: 'text', text });
      await this.recordActivity(peer);
    } catch (err) {
      log.fail('wecom-kf', err, { step: 'send', profile: this.runtime.profile });
    }
  }

  private async recordActivity(peer: string): Promise<boolean> {
    try {
      return await this.activity.touch(peer, this.now());
    } catch (err) {
      log.fail('wecom-kf', err, { step: 'activity-state', profile: this.runtime.profile });
      return false;
    }
  }

  private ensureStores(): Promise<Stores> {
    this.storesPromise ??= (async (): Promise<Stores> => {
      const sessions = new SessionStore(this.runtime.appPaths.sessionsFile);
      const workspaces = new WorkspaceStore(this.runtime.appPaths.workspacesFile);
      await Promise.all([sessions.load(), workspaces.load()]);
      return { sessions, workspaces };
    })();
    return this.storesPromise;
  }
}

function isEnterSession(event: WecomKfEventContent): boolean {
  return event.event_type === WecomKfEventType.ENTER_SESSION;
}

/** One-line run footer: elapsed time plus tool-call count when any ran. */
export function formatFooter(elapsedMs: number, toolCount: number): string {
  const parts = [`耗时 ${formatDuration(elapsedMs)}`];
  if (toolCount > 0) parts.push(`工具 ${toolCount} 次`);
  return `\n\n— ${parts.join(' · ')}`;
}

export function formatDuration(ms: number): string {
  const safe = Math.max(0, Math.floor(ms));
  if (safe < 1000) return `${safe}ms`;
  const seconds = safe / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds % 60);
  return `${minutes}m${rest}s`;
}

/** Log-safe user reference: never log the raw WeChat external_userid. */
function fingerprint(peer: string): string {
  if (peer.length <= 6) return '***';
  return `${peer.slice(0, 3)}***${peer.slice(-3)}`;
}

function totalTools(toolNames: Map<string, number>): number {
  let total = 0;
  for (const count of toolNames.values()) total += count;
  return total;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
