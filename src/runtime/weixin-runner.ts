import { displayLocalPath } from '../core/path-privacy';
import { rm as removeTemporaryMedia } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { weixinAttachments } from '../plugins/inbound-media';
import { ScriptDispatcher } from '../plugins/dispatcher';
/**
 * WeChat DM → DSH session orchestration.
 *
 * This is the WeChat counterpart of the Lark bridge loop in `src/bot/channel.ts`,
 * kept deliberately small: one private conversation per peer, fail-closed
 * allow-list, a minimal slash-command set, and one serial run at a time. It
 * reuses the channel-neutral kernel (run-flow / run-executor / session /
 * workspace stores) and only owns the parts that are specific to WeChat:
 * inbound text extraction, typing heartbeat, append-only final reply and the
 * `context_token` echo.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { capabilityFor, type AgentCapability } from '../agent/capability';
import type { AgentAdapter } from '../agent/types';
import { ActiveRuns } from '../bot/active-runs';
import { ProcessPool } from '../bot/process-pool';
import { recordRunSessionEvent, startRunFlow } from '../bot/run-flow';
import { PersonaInjectionTracker } from '../persona/inject';
import { runPersonaCompactionIfNeeded } from '../persona/compact';
import {
  MessageItemType,
  WeixinQuoteStore,
  type WeixinAccount,
  type WeixinChannelPort,
  type WeixinInboundMessage,
} from '../channel/weixin';
import { log } from '../core/logger';
import {
  DEFAULT_PROGRESS_DELAYS_MS,
  formatStillRunning,
  MAX_PROGRESS_MESSAGES,
  RunProgressGate,
} from '../core/run-progress';
import type { AccessDecision } from '../policy/access';
import type { RunPolicyAllow } from '../policy/run-policy';
import { writeFileAtomic } from '../platform/atomic-write';
import { appendMemo } from '../memo/store';
import { matchMemoTrigger } from '../memo/trigger';
import { SessionCatalog } from '../session/catalog';
import { SessionStore } from '../session/store';
import { WorkspaceStore } from '../workspace/store';
import { scheduleRunEnv } from '../schedule/context';
import { Scheduler } from '../schedule/scheduler';
import { ScheduleStore, schedulesFileFor, type ScheduleEntry } from '../schedule/store';
import { createRuntimeAgent } from './agent-runtime';
import type { ProfileRuntime } from './profile-runtime';
import { RunExecutor, type RunExecution } from './run-executor';
import {
  buildWeixinAgentPrompt,
  hasWeixinAttachments,
  removeWeixinAttachmentFiles,
  toPolicyAttachments,
  toPromptAttachments,
  type WeixinAttachmentLoader,
  type WeixinPromptAttachment,
} from './weixin-attachments';

export interface WeixinRunnerDeps {
  runtime: ProfileRuntime;
  account: WeixinAccount;
  port: WeixinChannelPort;
  /** Injectable agent factory (tests pass a fake agent). */
  createAgent?: () => AgentAdapter;
  /**
   * Test seam: download inbound media. Defaults to the shared WeChat
   * downloader (`weixinAttachments`), the same pipeline Script mode uses.
   */
  loadAttachments?: WeixinAttachmentLoader;
  /** Injectable clock (tests pass a deterministic one). */
  now?: () => number;
  /** Test seam: progress-message thresholds (ms). Defaults to [60s, 180s]. */
  progressDelaysMs?: readonly number[];
  /** User↔bot rounds allowed per conversation before new DSH runs are blocked. */
  maxSessionTurns?: number;
  /**
   * Merge consecutive text messages from one peer into a single run when they
   * arrive within this window (ms). Commands (`/stop`, ...) stay immediate.
   */
  mergeDebounceMs?: number;
  /** Upper bound on how long the first message of a burst may wait (ms). */
  mergeMaxWaitMs?: number;
  /** Scheduler tick interval (ms); tests use a small value. */
  scheduleTickMs?: number;
}

export interface WeixinRunner {
  /**
   * Consume one inbound DM.
   *
   * Commands are handled inline (so `/stop` can interrupt a run), plain text is
   * queued and this resolves as soon as it is scheduled — NOT when the run
   * finishes. The transport awaits this method per message; blocking it for the
   * duration of a long run would stop the long-poll loop from reading `/stop`.
   * Use {@link whenIdle} to wait for queued work.
   */
  ready?(): Promise<void>;
  handleInbound(msg: WeixinInboundMessage): Promise<void>;
  /** Resolve once the queue has drained and no run is active. */
  whenIdle(): Promise<void>;
  /** Stop accepting work, interrupt the active run and flush stores. */
  stop(): Promise<void>;
}

interface Stores {
  sessions: SessionStore;
  sessionCatalog: SessionCatalog;
  workspaces: WorkspaceStore;
}

interface CollectedRun {
  text: string;
  errorMessage?: string;
}

type TypingHandle = Awaited<ReturnType<WeixinChannelPort['startTyping']>>;

interface ScriptTyping {
  pending: number;
  started: Promise<TypingHandle | undefined>;
  stopping?: Promise<void>;
}

/** Text from one peer waiting out the merge window before it becomes a run. */
interface PendingMerge {
  parts: Array<{ text: string; quoted?: string }>;
  /** Latest message of the burst; its context token is the one to answer with. */
  msg: WeixinInboundMessage;
  access: AccessDecision;
  firstAt: number;
  timer: NodeJS.Timeout;
}

// Typing should only add a short wait to a fast Script-mode receipt.
const WEIXIN_SCRIPT_TYPING_TIMEOUT_MS = 1_500;

const COMMAND_HELP = [
  '微信桥接可用命令：',
  '/new 或 /reset  开始新会话',
  '/stop           停止当前运行',
  '/status         查看当前状态',
  '/help           查看本帮助',
  '直接发送文字即可与 Agent 对话；不认识的 /命令 也会交给 Agent。',
].join('\n');

function commandHelp(memoTrigger?: string): string {
  if (!memoTrigger) return COMMAND_HELP;
  return COMMAND_HELP.replace(
    '直接发送文字即可与 Agent 对话',
    `以「${memoTrigger}」开头：只记录，不对话\n直接发送文字即可与 Agent 对话`,
  );
}

/**
 * Consecutive DMs from one peer inside this window are merged into one run.
 * Matches the Feishu intake debounce (600 ms) so a multi-paragraph thought
 * arrives as one prompt instead of one run per message.
 */
export const WEIXIN_MERGE_DEBOUNCE_MS = 600;

/** Cap so a steady stream of short messages cannot postpone the run forever. */
export const WEIXIN_MERGE_MAX_WAIT_MS = 2_000;

const TEXT_ONLY_HINT = '目前只能处理文字、图片、语音、视频和文件消息。';

const MEMO_SAVE_FAILED = '没存上，稍后再试一次。';
const memoEmptyHint = (trigger: string): string => `${trigger}：后面接要记的内容。`;
const memoAttachmentHint = (trigger: string): string =>
  `${trigger}只记文字；图片、语音、链接直接发过来就行。`;

/**
 * Soft-guidance threshold, in user↔bot rounds, for suggesting `/new`.
 *
 * Live testing showed the WeChat server has no hard 10-round cap (16
 * consecutive messages delivered fine), so this is a UX hint only: no turn is
 * ever blocked and every user message still reaches DSH. TODO(P1.5): expose as
 * `weixin.maxSessionTurns` in ProfileConfig instead of a runner constant.
 */
export const WEIXIN_MAX_SESSION_TURNS = 50;

/** Hard cap on outbound messages one run may emit (progress + final + errors). */
export const WEIXIN_MAX_RUN_OUTBOUND_MESSAGES = 5;

/** Appended once when the conversation reaches half of the threshold. */
export const WEIXIN_TURN_LONG_NOTICE = '（当前会话较长，如需重新开始可发送 /new）';

export const WEIXIN_TURN_REPEATED_NOTICE =
  '（消息交互次数较多，建议使用 /new 命令重新开启新会话）';

/**
 * Which soft hint (if any) is due for a 1-based used-turn count.
 *
 *   - usedTurns >= maxTurns              → `repeated` (every reply from then on)
 *   - usedTurns >= ceil(maxTurns / 2)    → `long` (first time only, caller flags)
 * For the default 50 that means round 25 (once) and round 50 onward.
 */
export function weixinTurnSoftNotice(
  usedTurns: number,
  maxTurns: number = WEIXIN_MAX_SESSION_TURNS,
): 'long' | 'repeated' | undefined {
  if (usedTurns >= maxTurns) return 'repeated';
  if (usedTurns >= Math.ceil(maxTurns / 2)) return 'long';
  return undefined;
}

export const WEIXIN_TURNS_FILE = 'turns.json';

/** `<profileDir>/weixin/turns.json` — persisted per-conversation turn counts. */
export function weixinTurnsPath(profileDir: string): string {
  return join(profileDir, 'weixin', WEIXIN_TURNS_FILE);
}

/** Stable bucket key for one account's conversation with one peer. */
export function weixinTurnBucketKey(accountId: string, peer: string): string {
  return `${accountId}|${peer}`;
}

interface TurnsFile {
  version: 1;
  turns: Record<string, number>;
}

/**
 * Persisted user↔bot turn counts (mode 0600).
 *
 * Counting semantics: one "turn" is a user message that gets accepted for a
 * DSH run — the counter is incremented when the message is accepted, so it
 * reads as "user message → bot reply" once the reply completes. `/new` and
 * `/reset` clear the peer's count; the value survives restarts via
 * `<profileDir>/weixin/turns.json`. The soft `/new` hints are derived from
 * {@link weixinTurnSoftNotice} / `maxSessionTurns`; turns are never blocked.
 */
export class WeixinTurnCounter {
  private readonly turns = new Map<string, number>();
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly profileDir: string,
    private readonly accountId: string,
  ) {}

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(
        await readFile(weixinTurnsPath(this.profileDir), 'utf8'),
      ) as Partial<TurnsFile> | undefined;
      if (!raw || typeof raw !== 'object' || raw.version !== 1) return;
      if (!raw.turns || typeof raw.turns !== 'object') return;
      for (const [key, value] of Object.entries(raw.turns)) {
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          this.turns.set(key, Math.floor(value));
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      log.warn('weixin', 'turns-load-failed', { err: errorMessage(err) });
    }
  }

  get(peer: string): number {
    return this.turns.get(weixinTurnBucketKey(this.accountId, peer)) ?? 0;
  }

  increment(peer: string): number {
    const key = weixinTurnBucketKey(this.accountId, peer);
    const next = (this.turns.get(key) ?? 0) + 1;
    this.turns.set(key, next);
    this.schedulePersist();
    return next;
  }

  reset(peer: string): void {
    this.turns.delete(weixinTurnBucketKey(this.accountId, peer));
    this.schedulePersist();
  }

  async flush(): Promise<void> {
    await this.saving;
  }

  private schedulePersist(): void {
    this.saving = this.saving
      .then(async () => {
        const file: TurnsFile = {
          version: 1,
          turns: Object.fromEntries([...this.turns.entries()]),
        };
        await writeFileAtomic(
          weixinTurnsPath(this.profileDir),
          `${JSON.stringify(file, null, 2)}\n`,
          { mode: 0o600 },
        );
      })
      .catch((err: unknown) => {
        log.fail('weixin', err, { step: 'turns-persist' });
      });
  }
}

/** Per-run outbound budget so progress chatter can never crowd out the reply. */
export class RunOutboundBudget {
  private used = 0;

  constructor(readonly limit: number = WEIXIN_MAX_RUN_OUTBOUND_MESSAGES) {}

  take(): boolean {
    if (this.used >= this.limit) return false;
    this.used += 1;
    return true;
  }

  get usedCount(): number {
    return this.used;
  }
}

/** One WeChat peer's private scope, namespaced away from Lark open_ids. */
export function weixinDmScope(peer: string): string {
  return `wx:dm:${peer}`;
}

/** Inverse of {@link weixinDmScope}; undefined for any other scope namespace. */
export function weixinPeerFromScope(scope: string): string | undefined {
  const prefix = 'wx:dm:';
  if (!scope.startsWith(prefix)) return undefined;
  const peer = scope.slice(prefix.length);
  return peer || undefined;
}

/** Prompt prefix that tells the agent this run was triggered by a schedule. */
export function schedulePrompt(entry: ScheduleEntry): string {
  const label = entry.title ? `${entry.title}（${entry.id}）` : entry.id;
  return `[定时任务 ${label}]\n${entry.prompt}\n\n（这是按计划自动触发的任务，不是用户刚发来的消息。请直接执行并汇报结果；如果缺少信息，按工作区约定里的默认做法处理，不要反问用户或等待确认。）`;
}

export function createWeixinRunner(deps: WeixinRunnerDeps): WeixinRunner {
  return new WeixinRunnerImpl(deps);
}

class WeixinRunnerImpl implements WeixinRunner {
  private readonly runtime: ProfileRuntime;
  private readonly port: WeixinChannelPort;
  private readonly now: () => number;
  private readonly agent!: AgentAdapter;
  private readonly loadAttachments: WeixinAttachmentLoader;
  private script?: ScriptDispatcher;
  private scriptReady?: Promise<void>;
  private readonly scriptTyping = new Map<string, ScriptTyping>();
  private readonly capability: AgentCapability;
  private readonly executor!: RunExecutor;
  private readonly startedAt: number;

  private storesPromise: Promise<Stores> | undefined;
  private current: RunExecution | undefined;
  private tail: Promise<void> = Promise.resolve();
  private stopped = false;
  private readonly quotes: WeixinQuoteStore;
  private readonly turns: WeixinTurnCounter;
  private readonly progressDelaysMs: readonly number[];
  private readonly maxSessionTurns: number;
  private readonly mergeDebounceMs: number;
  private readonly mergeMaxWaitMs: number;
  /** Per-peer buffered text and its debounce timer. */
  private readonly pendingMerges = new Map<string, PendingMerge>();
  /** Serialises merge flushes so a flush can never race the run tail. */
  private mergeTail: Promise<void> = Promise.resolve();
  private readonly scheduler?: Scheduler;
  private schedulerReady?: Promise<void>;
  /** Latest context token per peer, used for proactive scheduled replies. */
  private readonly lastContextTokens = new Map<string, string>();
  private quotesReady: Promise<void> | undefined;
  private turnsReady: Promise<void> | undefined;
  /** Peers that already received the one-shot "long conversation" hint. */
  private readonly longTurnNoticeSent = new Set<string>();
  private readonly personaTracker = new PersonaInjectionTracker();

  constructor(deps: WeixinRunnerDeps) {
    this.runtime = deps.runtime;
    this.port = deps.port;
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
    this.loadAttachments = deps.loadAttachments ?? weixinAttachments;
    this.maxSessionTurns = Math.max(1, deps.maxSessionTurns ?? WEIXIN_MAX_SESSION_TURNS);
    this.progressDelaysMs = deps.progressDelaysMs ?? DEFAULT_PROGRESS_DELAYS_MS;
    this.mergeDebounceMs = Math.max(0, deps.mergeDebounceMs ?? WEIXIN_MERGE_DEBOUNCE_MS);
    this.mergeMaxWaitMs = Math.max(this.mergeDebounceMs, deps.mergeMaxWaitMs ?? WEIXIN_MERGE_MAX_WAIT_MS);
    this.quotes = new WeixinQuoteStore(deps.runtime.appPaths.profileDir, deps.account.id, {
      now: this.now,
    });
    this.turns = new WeixinTurnCounter(deps.runtime.appPaths.profileDir, deps.account.id);
    this.capability = capabilityFor(deps.runtime.profileConfig);
    const handler = deps.runtime.profileConfig.handler;
    if (handler?.kind === 'script') {
      this.script = new ScriptDispatcher(deps.runtime.appPaths.rootDir,
        join(deps.runtime.appPaths.profileDir, 'script-jobs'), handler,
        async (message, route, text) => {
          await this.scriptTyping.get(message.scope)?.started;
          if (this.stopped) return;
          await this.port.send(message.scope, { kind: 'text', text }, { contextToken: route });
        }, {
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
    this.scheduler = new Scheduler({
      store: new ScheduleStore(schedulesFileFor(deps.runtime.appPaths.profileDir)),
      now: this.now,
      enqueue: (entry) => this.enqueueScheduled(entry),
      ...(deps.scheduleTickMs !== undefined ? { tickMs: deps.scheduleTickMs } : {}),
    });
  }

  async ready(): Promise<void> {
    await this.scriptReady;
    this.schedulerReady ??= this.scheduler?.start() ?? Promise.resolve();
    await this.schedulerReady;
  }

  async handleInbound(msg: WeixinInboundMessage): Promise<void> {
    if (this.stopped) return;
    const access = this.accessFor(msg.peer);
    if (!access) {
      log.info('weixin', 'inbound-denied', { peerFingerprint: fingerprint(msg.peer) });
      return;
    }
    if (msg.contextToken) this.lastContextTokens.set(msg.peer, msg.contextToken);
    if (this.script) {
      await this.scriptReady;
      if (this.stopped) throw new Error('Weixin runner stopped');
      const finishTyping = this.beginScriptTyping(msg.peer);
      let queued = false;
      try {
        const attachments = await this.loadAttachments(msg, this.runtime.appPaths.mediaDir, this.runtime.profileConfig.attachments);
        try {
          queued = await this.script.accept({
            protocolVersion: 1, channel: 'weixin', profile: this.runtime.profile,
            id: msg.message.message_id ?? '', scope: msg.peer, receivedAt: msg.receivedAt,
            sentAt: msg.message.create_time_ms,
            text: (msg.message.item_list ?? []).map(i => i.text_item?.text ?? '').filter(Boolean).join('\n'),
            quote: (msg.message.item_list ?? []).map(i => i.ref_msg?.message_item?.text_item?.text ?? i.ref_msg?.title ?? '').filter(Boolean).join('\n'),
            attachments,
          }, msg.contextToken, finishTyping);
        } finally {
          await Promise.all(attachments.map(a => a.path ? removeTemporaryMedia(a.path, { force: true }) : Promise.resolve()));
        }
      } finally {
        if (!queued) await finishTyping();
      }
      return;
    }
    const text = extractInboundText(msg);
    const attachmentsPresent = hasWeixinAttachments(msg);
    if (!text && !attachmentsPresent) {
      await this.send(msg.peer, TEXT_ONLY_HINT, msg.contextToken);
      return;
    }
    if (await this.handleMemoIfTriggered(msg, text, attachmentsPresent)) return;
    if (text.startsWith('/')) {
      const handled = await this.handleCommand(msg, text);
      if (handled) return;
    }

    await this.ensureQuotes();
    const messageId = msg.message.message_id?.trim();
    if (messageId && text) {
      this.quotes.record(msg.peer, { id: messageId, text, kind: 'user' });
    }
    if (attachmentsPresent) {
      // Attachments are downloaded inside the run so the long-poll loop is not
      // blocked by a slow CDN; the temp files stay put until the run ends.
      this.enqueueAttachmentRun(msg, text, access);
      return;
    }
    this.enqueueText(msg, text, access);
  }

  private ensureQuotes(): Promise<void> {
    this.quotesReady ??= this.quotes.load();
    return this.quotesReady;
  }

  private ensureTurns(): Promise<void> {
    this.turnsReady ??= this.turns.load();
    return this.turnsReady;
  }

  /**
   * Resolve a quoted message (`item.ref_msg.message_item.msg_id`) from the
   * local quote ring, falling back to the inline text the client sent (or an
   * explicit "unavailable" marker when neither exists).
   */
  private buildQuotedContext(msg: WeixinInboundMessage): string | undefined {
    for (const item of msg.message.item_list ?? []) {
      const ref = item.ref_msg;
      const refId = ref?.message_item?.msg_id?.trim();
      if (!refId) continue;
      const known = this.quotes.find(msg.peer, refId);
      const inline =
        ref?.message_item?.text_item?.text?.trim() || ref?.title?.trim() || undefined;
      const content = known?.text ?? inline;
      const from = known?.kind ?? 'unknown';
      const body = content ?? '引用了某条消息（内容不可用）';
      return `<quoted_message id="${refId}" from="${from}">\n${body}\n</quoted_message>`;
    }
    return undefined;
  }

  /**
   * Buffer one text message and arm the merge timer.
   *
   * A burst from the same peer becomes a single run: the timer is re-armed on
   * every message but never past {@link WEIXIN_MERGE_MAX_WAIT_MS} from the
   * first one, so a long dictation cannot be postponed forever.
   */
  private enqueueText(
    msg: WeixinInboundMessage,
    text: string,
    access: AccessDecision,
  ): void {
    if (this.stopped) return;
    const quoted = this.buildQuotedContext(msg);
    const part = quoted ? { text, quoted } : { text };
    const existing = this.pendingMerges.get(msg.peer);
    if (existing) {
      existing.parts.push(part);
      existing.msg = msg;
      existing.access = access;
      clearTimeout(existing.timer);
      const remaining = Math.max(0, existing.firstAt + this.mergeMaxWaitMs - this.now());
      existing.timer = setTimeout(
        () => this.flushMerge(msg.peer),
        Math.min(this.mergeDebounceMs, remaining),
      );
      existing.timer.unref?.();
      return;
    }
    const timer = setTimeout(() => this.flushMerge(msg.peer), this.mergeDebounceMs);
    timer.unref?.();
    this.pendingMerges.set(msg.peer, {
      parts: [part],
      msg,
      access,
      firstAt: this.now(),
      timer,
    });
  }

  /**
   * Queue one message that carries attachments.
   *
   * Attachment messages are never merged into a text burst: the files have to
   * stay associated with this exact message and in its item order. Any text
   * still inside the debounce window is submitted first so the conversation
   * still runs in arrival order.
   */
  private enqueueAttachmentRun(
    msg: WeixinInboundMessage,
    text: string,
    access: AccessDecision,
  ): void {
    if (this.stopped) return;
    const quoted = this.buildQuotedContext(msg);
    const prompt = quoted ? `${quoted}\n\n${text}` : text;
    this.flushPendingMergeBefore(msg.peer);
    const task = async (): Promise<void> => {
      if (this.stopped) return;
      await this.ensureTurns();
      const turn = this.turns.increment(msg.peer);
      this.scheduleRun(msg, prompt, access, turn);
    };
    this.mergeTail = this.mergeTail.then(task, task).catch((err: unknown) => {
      log.fail('weixin', err, { step: 'attachment-enqueue', profile: this.runtime.profile });
    });
  }

  /** Flush a peer's debounce buffer immediately, before another message. */
  private flushPendingMergeBefore(peer: string): void {
    const merge = this.pendingMerges.get(peer);
    if (!merge) return;
    this.pendingMerges.delete(peer);
    clearTimeout(merge.timer);
    this.chainMerge(merge, 'merge-flush-before-attachment');
  }

  private chainMerge(merge: PendingMerge, step: string): void {
    this.mergeTail = this.mergeTail
      .then(() => this.submitMerge(merge))
      .catch((err: unknown) => {
        log.fail('weixin', err, { step, profile: this.runtime.profile });
      });
  }

  private flushMerge(peer: string): void {
    const merge = this.pendingMerges.get(peer);
    if (!merge) return;
    this.pendingMerges.delete(peer);
    clearTimeout(merge.timer);
    this.chainMerge(merge, 'merge-flush');
  }

  private flushAllMerges(): void {
    for (const peer of [...this.pendingMerges.keys()]) this.flushMerge(peer);
  }

  /** Drop buffered text for one peer (`/new`, shutdown). */
  private dropPendingMerge(peer: string, reason: string): boolean {
    const merge = this.pendingMerges.get(peer);
    if (!merge) return false;
    clearTimeout(merge.timer);
    this.pendingMerges.delete(peer);
    log.info('weixin', 'merge-dropped', { reason, parts: merge.parts.length });
    return true;
  }

  private async submitMerge(merge: PendingMerge): Promise<void> {
    if (this.stopped) return;
    await this.ensureTurns();
    const turn = this.turns.increment(merge.msg.peer);
    const prompt = merge.parts
      .map((part) => (part.quoted ? `${part.quoted}\n\n${part.text}` : part.text))
      .join('\n\n');
    this.scheduleRun(merge.msg, prompt, merge.access, turn);
  }

  async whenIdle(): Promise<void> {
    await this.scriptReady;
    await this.script?.whenIdle();
    // Flush buffered text first, then loop until the tail stops moving: tasks
    // enqueued while we were awaiting the previous tail must also settle.
    for (;;) {
      this.flushAllMerges();
      const mergeTail = this.mergeTail;
      await mergeTail;
      const tail = this.tail;
      await tail.catch(() => undefined);
      if (
        tail === this.tail &&
        mergeTail === this.mergeTail &&
        this.pendingMerges.size === 0
      ) return;
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const peer of [...this.pendingMerges.keys()]) {
      this.dropPendingMerge(peer, 'shutdown');
    }
    await this.scheduler?.stop();
    await this.scriptReady?.catch(() => undefined);
    await this.script?.stop();
    await Promise.all([...this.scriptTyping].map(([peer, typing]) => this.stopScriptTyping(peer, typing)));
    const current = this.current;
    if (current) {
      await current.stop().catch((err) => {
        log.warn('weixin', 'runner-stop-run-failed', { err: errorMessage(err) });
      });
    }
    // Queued tasks observe `stopped` and return immediately, so this settles fast.
    // `mergeTail` owns attachment enqueue work before it reaches `tail`.
    await this.mergeTail.catch(() => undefined);
    await this.tail.catch(() => undefined);
    if (this.storesPromise) {
      const stores = await this.storesPromise.catch(() => undefined);
      if (stores) {
        await Promise.allSettled([stores.sessions.flush(), stores.sessionCatalog.flush(), stores.workspaces.flush()]);
      }
    }
    await Promise.allSettled([this.quotes.flush(), this.turns.flush()]);
    log.info('weixin', 'runner-stopped', { profile: this.runtime.profile });
  }

  // ── access ───────────────────────────────────────────────────────────────

  /** Fail-closed: only the login owner or an explicit allow-list entry may DM. */
  private accessFor(peer: string): AccessDecision | undefined {
    const weixin = this.runtime.profileConfig.weixin;
    const ownerId = weixin?.ownerId;
    if (ownerId !== undefined && ownerId !== '' && peer === ownerId) {
      return { ok: true, reason: 'owner' };
    }
    if (weixin?.allowedUsers?.includes(peer)) {
      return { ok: true, reason: 'allowed-user' };
    }
    return undefined;
  }

  // ── commands ─────────────────────────────────────────────────────────────

  /**
   * Prefix-routed quick notes ("随手记").
   *
   * Matched before the merge window and before the agent, so a note costs no
   * model turn, cannot be paraphrased on the way to disk, and still lands when
   * the agent is slow or unavailable. Returns true when the message was
   * consumed here.
   */
  private async handleMemoIfTriggered(
    msg: WeixinInboundMessage,
    text: string,
    attachmentsPresent: boolean,
  ): Promise<boolean> {
    const memo = this.runtime.profileConfig.memo;
    if (!memo?.enabled) return false;
    const hit = matchMemoTrigger(text, memo.trigger);
    if (!hit) return false;

    if (attachmentsPresent) {
      await this.send(msg.peer, memoAttachmentHint(memo.trigger), msg.contextToken);
      return true;
    }
    const body = hit.rest.trim();
    if (body === '') {
      await this.send(msg.peer, memoEmptyHint(memo.trigger), msg.contextToken);
      return true;
    }

    // Anything still inside the debounce window belongs to the conversation
    // and must reach the agent in arrival order.
    this.flushPendingMergeBefore(msg.peer);
    const messageId = msg.message.message_id?.trim() || randomUUID();
    try {
      const result = await appendMemo({
        dir: memo.dir,
        text: body,
        key: `${this.runtime.profile}:weixin:${messageId}`,
        now: new Date(this.now()),
        timezone: memo.timezone,
      });
      log.info('weixin', 'memo-saved', { created: result.created, bytes: Buffer.byteLength(body) });
      if (memo.ack) {
        await this.send(
          msg.peer,
          result.created ? `✓ ${result.time}` : '✓ 已记过',
          msg.contextToken,
        );
      }
    } catch (err) {
      log.fail('weixin', err, { step: 'memo-save', profile: this.runtime.profile });
      await this.send(msg.peer, MEMO_SAVE_FAILED, msg.contextToken);
    }
    return true;
  }

  /**
   * Run one inline command. Returns false for anything this runner does not
   * own, so the caller can hand it to the agent (same behaviour as Feishu).
   */
  private async handleCommand(msg: WeixinInboundMessage, text: string): Promise<boolean> {
    const command = (text.trim().split(/\s+/, 1)[0] ?? '').toLowerCase();
    switch (command) {
      case '/help':
        await this.send(
          msg.peer,
          commandHelp(this.runtime.profileConfig.memo?.enabled
            ? this.runtime.profileConfig.memo.trigger
            : undefined),
          msg.contextToken,
        );
        return true;
      case '/new':
      case '/reset':
        await this.resetSession(msg);
        return true;
      case '/stop':
        await this.stopCurrentRun(msg);
        return true;
      case '/status':
        await this.sendStatus(msg);
        return true;
      default:
        // Not ours: treat it as ordinary text so a workspace AGENTS.md can
        // define its own `/command` triggers. The merge window still applies.
        return false;
    }
  }

  private async resetSession(msg: WeixinInboundMessage): Promise<void> {
    // `/new` starts from zero: text still waiting in the merge window belongs
    // to the old conversation and must not run afterwards.
    this.dropPendingMerge(msg.peer, 'session-reset');
    const { sessions, sessionCatalog } = await this.ensureStores();
    const scopeId = weixinDmScope(msg.peer);
    sessions.clear(scopeId);
    for (const entry of sessionCatalog.entries()) {
      if (entry.scopeId === scopeId) sessionCatalog.archiveActive(entry);
    }
    await Promise.all([sessions.flush(), sessionCatalog.flush()]);
    // A new DSH session also starts a fresh server-side conversation budget.
    await this.ensureTurns();
    this.turns.reset(msg.peer);
    this.longTurnNoticeSent.delete(msg.peer);
    this.personaTracker.clear(scopeId);
    await this.send(
      msg.peer,
      '已开始新会话，下一条消息会新建 Agent 会话（会话轮次计数已重置）。',
      msg.contextToken,
    );
  }

  private async stopCurrentRun(msg: WeixinInboundMessage): Promise<void> {
    const current = this.current;
    if (!current) {
      await this.send(msg.peer, '当前没有正在运行的任务。', msg.contextToken);
      return;
    }
    await current.stop().catch((err) => {
      log.warn('weixin', 'stop-run-failed', { err: errorMessage(err) });
    });
    await this.send(msg.peer, '已请求停止当前运行。', msg.contextToken);
  }

  private async sendStatus(msg: WeixinInboundMessage): Promise<void> {
    const { sessions, sessionCatalog } = await this.ensureStores();
    await this.ensureTurns();
    const profileConfig = this.runtime.profileConfig;
    const scopeId = weixinDmScope(msg.peer);
    const session = sessions.getRaw(scopeId);
    const thread = sessionCatalog.entries().find((entry) =>
      entry.scopeId === scopeId && entry.agentId === profileConfig.agentKind && entry.status === 'active');
    const model = profileConfig.preferences.model ?? '默认（未指定）';
    const cwd = profileConfig.workspaces.default ?? '（未设置）';
    const lines = [
      '微信私聊状态',
      `- agent: ${profileConfig.agentKind}`,
      `- model: ${model}`,
      `- cwd: ${displayLocalPath(cwd)}`,
      `- 会话: ${(session?.sessionId || thread?.threadId) ? '有' : '无'}`,
      `- 运行中: ${this.current ? '是' : '否'}`,
      `- 轮次: ${this.turns.get(msg.peer)}/${this.maxSessionTurns}`,
      `- 运行时长: ${formatDuration(this.now() - this.startedAt)}`,
    ];
    await this.send(msg.peer, lines.join('\n'), msg.contextToken);
  }

  // ── run ──────────────────────────────────────────────────────────────────

  /** Append the derived `/new` hint to a reply; never blocks the run. */
  private decorateTurnNotice(peer: string, text: string, turn: number): string {
    const notice = weixinTurnSoftNotice(turn, this.maxSessionTurns);
    if (notice === 'repeated') return `${text}\n\n${WEIXIN_TURN_REPEATED_NOTICE}`;
    if (notice === 'long' && !this.longTurnNoticeSent.has(peer)) {
      this.longTurnNoticeSent.add(peer);
      return `${text}\n\n${WEIXIN_TURN_LONG_NOTICE}`;
    }
    return text;
  }

  /**
   * Enqueue one scheduled prompt into its conversation.
   *
   * The run is appended to the serial tail, so it waits behind an active user
   * run instead of interrupting it, and it reuses the conversation's session —
   * a schedule never opens a new session or a new channel.
   */
  private async enqueueScheduled(entry: ScheduleEntry): Promise<void> {
    if (this.stopped) return;
    const peer = weixinPeerFromScope(entry.scope);
    if (!peer) {
      log.warn('weixin', 'schedule-scope-unsupported', { scope: entry.scope });
      return;
    }
    const access = this.accessFor(peer);
    if (!access) {
      log.warn('weixin', 'schedule-access-denied', { scope: entry.scope });
      return;
    }
    const at = this.now();
    const contextToken = this.lastContextTokens.get(peer);
    const msg: WeixinInboundMessage = {
      message: {
        message_id: `schedule-${entry.id}-${at}`,
        from_user_id: peer,
        message_type: 1,
        item_list: [],
      },
      peer,
      ...(contextToken ? { contextToken } : {}),
      receivedAt: at,
    };
    this.scheduleRun(msg, schedulePrompt(entry), access, 0);
  }

  /**
   * Queue a run without making the transport wait for it. The previous tail
   * settles first (serial runs), and every rejection is observed here so a
   * failed run can never surface as an unhandled rejection.
   */
  private scheduleRun(
    msg: WeixinInboundMessage,
    prompt: string,
    access: AccessDecision,
    turn: number,
  ): void {
    const task = async (): Promise<void> => {
      if (this.stopped) return;
      await this.runPrompt(msg, prompt, access, turn);
    };
    const next = this.tail.then(task, task);
    next.catch((err: unknown) => {
      log.fail('weixin', err, { step: 'inbound-run', profile: this.runtime.profile });
    });
    this.tail = next.catch(() => undefined);
  }

  private enqueuePersonaCompaction(
    msg: WeixinInboundMessage,
    workspace: string,
    scopeId: string,
    access: AccessDecision,
  ): void {
    const task = async (): Promise<void> => {
      if (this.stopped) return;
      const res = await runPersonaCompactionIfNeeded({
        workspace,
        scopeId,
        scope: { source: 'im', chatId: msg.peer, chatType: 'p2p', actorId: msg.peer },
        access,
        capability: this.capability,
        profileConfig: this.runtime.profileConfig,
        executor: this.executor,
        profileName: this.runtime.profile,
        env: scheduleRunEnv({ profile: this.runtime.profile, scope: scopeId }),
        now: this.now,
      });
      if (res.changed && res.summary && !this.stopped) {
        await this.send(msg.peer, res.summary, msg.contextToken);
      }
    };
    const next = this.tail.then(task, task);
    next.catch((err: unknown) => {
      log.fail('weixin', err, { step: 'persona-compact', profile: this.runtime.profile });
    });
    this.tail = next.catch(() => undefined);
  }

  private async runPrompt(
    msg: WeixinInboundMessage,
    prompt: string,
    access: AccessDecision,
    turn: number,
  ): Promise<void> {
    const { sessions, sessionCatalog, workspaces } = await this.ensureStores();
    const scopeId = weixinDmScope(msg.peer);
    let typing: TypingHandle | undefined = await this.startTyping(msg.peer);
    const startedAt = this.now();
    const budget = new RunOutboundBudget();
    const toolNames = new Map<string, number>();
    const progressTimers: NodeJS.Timeout[] = [];
    let execution: RunExecution | undefined;
    let promptAttachments: WeixinPromptAttachment[] = [];
    try {
      promptAttachments = await this.downloadAttachments(msg);
      const agentPrompt =
        promptAttachments.length > 0
          ? buildWeixinAgentPrompt(prompt, promptAttachments)
          : prompt;
      const result = await startRunFlow({
        scopeId,
        scope: { source: 'im', chatId: msg.peer, chatType: 'p2p', actorId: msg.peer },
        prompt: agentPrompt,
        attachments: toPolicyAttachments(promptAttachments),
        access,
        capability: this.capability,
        profileConfig: this.runtime.profileConfig,
        sessions,
        sessionCatalog,
        workspaces,
        executor: this.executor,
        now: this.now(),
        personaTracker: this.personaTracker,
        env: scheduleRunEnv({ profile: this.runtime.profile, scope: scopeId }),
        observability: {
          profile: this.runtime.profile,
          agent: this.agent.id,
          source: 'weixin',
          stage: 'dm',
        },
      });
      if (!result.ok) {
        await this.sendRunText(msg, `⚠️ ${result.rejectReason.userVisible}`, budget);
        return;
      }
      execution = result.execution;
      this.current = execution;
      progressTimers.push(...this.startProgress(msg, startedAt, toolNames, budget));
      const collected = await this.collect(execution, result.policy, sessions, sessionCatalog, scopeId, toolNames);
      await Promise.all([sessions.flush(), sessionCatalog.flush()]);
      // Stop the progress timers before the final reply: otherwise a timer that
      // fires while the answer is being sent appends "still running" after it.
      for (const timer of progressTimers) clearTimeout(timer);
      progressTimers.length = 0;
      await this.stopTyping(typing);
      typing = undefined;
      // `/stop` already replied; an interrupted run must not append a stale
      // "no output" / "failed" message after the user asked it to stop.
      if (execution.handle.interrupted) return;

      const elapsedMs = this.now() - startedAt;
      const footer = formatFooter(elapsedMs, totalTools(toolNames));
      if (collected.errorMessage) {
        await this.sendRunText(
          msg,
          this.decorateTurnNotice(
            msg.peer,
            `⚠️ 运行失败：${collected.errorMessage}`,
            turn,
          ),
          budget,
        );
        return;
      }
      const body = collected.text.trim();
      if (body === '') {
        await this.sendRunText(
          msg,
          this.decorateTurnNotice(msg.peer, `本轮没有输出。${footer}`, turn),
          budget,
        );
        return;
      }
      await this.sendRunText(
        msg,
        this.decorateTurnNotice(msg.peer, `${body}${footer}`, turn),
        budget,
      );
      if (this.runtime.profileConfig.persona?.enabled && !this.stopped) {
        this.enqueuePersonaCompaction(msg, result.cwdRealpath, scopeId, access);
      }
    } catch (err) {
      log.fail('weixin', err, { step: 'run', profile: this.runtime.profile });
      await this.sendRunText(msg, `⚠️ 运行失败：${errorMessage(err)}`, budget);
    } finally {
      for (const timer of progressTimers) clearTimeout(timer);
      if (this.current === execution) this.current = undefined;
      await this.stopTyping(typing);
      // The agent event stream has ended (normal, error or interrupted), so
      // the prompt's temp files are no longer needed.
      await removeWeixinAttachmentFiles(promptAttachments);
    }
  }

  /**
   * Download this message's attachments through the shared WeChat pipeline.
   *
   * Failures are kept as ordered entries with `result: 'failed'`, so the agent
   * still receives a per-item outcome instead of the message being dropped.
   */
  private async downloadAttachments(
    msg: WeixinInboundMessage,
  ): Promise<WeixinPromptAttachment[]> {
    if (!hasWeixinAttachments(msg)) return [];
    try {
      const downloaded = await this.loadAttachments(
        msg,
        this.runtime.appPaths.mediaDir,
        this.runtime.profileConfig.attachments,
      );
      const entries = toPromptAttachments(downloaded);
      // A pure-attachment run must still carry an explicit outcome; an empty
      // list would otherwise degrade to an empty prompt.
      return entries.length > 0
        ? entries
        : [
            {
              index: 1,
              kind: 'unknown',
              name: 'attachment',
              result: 'failed',
              error: '未取得附件',
            },
          ];
    } catch (err) {
      log.fail('weixin', err, { step: 'attachment-download', profile: this.runtime.profile });
      return [
        {
          index: 1,
          kind: 'unknown',
          name: 'attachment',
          result: 'failed',
          error: '附件下载失败',
        },
      ];
    }
  }

  /**
   * Emit at most two progress lines at the configured thresholds.
   *
   * Typing already signals "working", so a line only fires when the run did
   * something new since the previous one (`RunProgressGate`); a run that is
   * just slow to produce text stays quiet.
   */
  private startProgress(
    msg: WeixinInboundMessage,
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
        void this.sendRunText(msg, formatStillRunning(seconds), budget);
      }, delay);
      timer.unref?.();
      timers.push(timer);
    }
    return timers;
  }

  /** Send one run-lifecycle message, enforcing the per-run outbound budget. */
  private async sendRunText(
    msg: WeixinInboundMessage,
    text: string,
    budget: RunOutboundBudget,
  ): Promise<void> {
    if (!budget.take()) {
      log.warn('weixin', 'run-outbound-budget-exhausted', {
        limit: budget.limit,
        profile: this.runtime.profile,
      });
      return;
    }
    await this.send(msg.peer, text, msg.contextToken);
  }

  private async collect(
    execution: RunExecution,
    policy: RunPolicyAllow,
    sessions: SessionStore,
    sessionCatalog: SessionCatalog,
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
            sessionCatalog,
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

  private async send(peer: string, text: string, contextToken?: string): Promise<void> {
    // During shutdown the transport may already be going away; a late reply is
    // dropped rather than logged as a send failure.
    if (this.stopped) return;
    try {
      const result = await this.port.send(
        peer,
        { kind: 'text', text },
        contextToken ? { contextToken } : undefined,
      );
      // Remember the bot side too, so a later quoted reply resolves to it.
      await this.ensureQuotes();
      for (const id of [result.messageId, ...(result.chunkIds ?? [])]) {
        if (id) this.quotes.record(peer, { id, text, kind: 'bot' });
      }
    } catch (err) {
      log.fail('weixin', err, { step: 'send', profile: this.runtime.profile });
    }
  }

  private beginScriptTyping(peer: string): () => Promise<void> {
    let typing = this.scriptTyping.get(peer);
    if (!typing || typing.stopping) {
      // A previous CANCEL must finish before a new indicator can take over.
      const started = Promise.resolve(typing?.stopping).then(() =>
        this.stopped ? undefined : this.startTyping(peer, WEIXIN_SCRIPT_TYPING_TIMEOUT_MS),
      );
      typing = { pending: 0, started };
      this.scriptTyping.set(peer, typing);
    }
    const active = typing;
    active.pending++;
    return async () => {
      if (--active.pending === 0) await this.stopScriptTyping(peer, active);
    };
  }

  private async stopScriptTyping(peer: string, typing: ScriptTyping): Promise<void> {
    typing.stopping ??= typing.started.then((handle) => this.stopTyping(handle));
    await typing.stopping;
    if (this.scriptTyping.get(peer) === typing) this.scriptTyping.delete(peer);
  }

  private async startTyping(peer: string, timeoutMs?: number): Promise<TypingHandle | undefined> {
    try {
      return await this.port.startTyping(peer, timeoutMs);
    } catch (err) {
      // Typing is cosmetic: a missing ticket must never block the reply.
      log.warn('weixin', 'typing-start-failed', { err: errorMessage(err) });
      return undefined;
    }
  }

  private async stopTyping(typing: TypingHandle | undefined): Promise<void> {
    if (!typing) return;
    await typing.stop().catch((err) => {
      log.warn('weixin', 'typing-stop-failed', { err: errorMessage(err) });
    });
  }

  private ensureStores(): Promise<Stores> {
    this.storesPromise ??= (async (): Promise<Stores> => {
      const sessions = new SessionStore(this.runtime.appPaths.sessionsFile);
      const sessionCatalog = new SessionCatalog(`${this.runtime.appPaths.sessionsFile}.catalog.json`);
      const workspaces = new WorkspaceStore(this.runtime.appPaths.workspacesFile);
      await Promise.all([sessions.load(), sessionCatalog.load(), workspaces.load()]);
      return { sessions, sessionCatalog, workspaces };
    })();
    return this.storesPromise;
  }
}

/** Extract the plain text of an inbound message (attachments are handled separately). */
export function extractInboundText(msg: WeixinInboundMessage): string {
  const parts: string[] = [];
  for (const item of msg.message.item_list ?? []) {
    if (item.type !== MessageItemType.TEXT) continue;
    const text = item.text_item?.text?.trim();
    if (text) parts.push(text);
  }
  return parts.join('\n').trim();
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

/** Log-safe peer reference: never log the raw WeChat user id. */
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
