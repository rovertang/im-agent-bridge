import { redactLocalPaths } from '../../core/path-privacy';
/**
 * 微信客服 (WeCom Kefu) implementation of {@link ChannelPort}.
 *
 * The WeCom KF server API is append-only and deliberately austere compared to
 * Lark: no message editing, no typing indicator, no cards, no markdown. It does
 * support recalling a message (`kf/recall_msg`) and sending a welcome message
 * bound to the one-time `welcome_code` of an `enter_session` event.
 *
 * Three server constraints shape this module:
 *
 *  1. `text.content` is capped at **2048 UTF-8 bytes** (not characters), so all
 *     outbound text is split byte-accurately at code-point boundaries — a
 *     Chinese character costs three bytes and an emoji four, so a
 *     character-based split would overflow the cap.
 *  2. At most **5 messages per user interaction** (48 h window). The port never
 *     sends progress chatter itself; the runner owns a stricter per-run budget.
 *  3. The API only accepts messages while the conversation is being handled by
 *     the smart assistant (`service_state = 1`). A conversation that slipped
 *     back into the "待接入池排队中" state (2) rejects the send with a state
 *     error, so one best-effort `service_state/trans` to 1 + one retry is
 *     attempted before surfacing the failure.
 *
 * Message ids: `kf/send_msg` returns the server `msgid`, which is what callers
 * need for {@link WecomKfChannelPort.recall}. A response without a `msgid` is
 * treated as a failure rather than invented client-side.
 */
import { log } from '../../core/logger';
import {
  ChannelUnsupportedError,
  type ChannelCapabilities,
  type ChannelIdentity,
  type ChannelPayload,
  type ChannelPort,
  type ChannelSendOptions,
  type ChannelSendResult,
} from '../port';
import type { WecomKfAccount } from './credentials';
import { createWecomKfClient, WecomKfApiError } from './protocol/api';
import { WecomKfServiceState, type WecomKfClient } from './protocol/types';

/**
 * Server cap for one `text.content` payload, in UTF-8 **bytes**.
 *
 * This is the one channel where {@link ChannelCapabilities.maxTextLength} is
 * measured in bytes: `Buffer.byteLength(text, 'utf8') <= 2048`.
 */
export const WECOM_KF_MAX_TEXT_BYTES = 2048;

/**
 * Minimum gap between two outbound messages. WeCom KF rate-limits per customer
 * and drops/penalises tight bursts, and one agent run can emit several chunks.
 */
export const WECOM_KF_MIN_SEND_INTERVAL_MS = 300;

/** `errcode`s that mean "the conversation is not in a sendable service state". */
const SERVICE_STATE_RETRYABLE_CODES: readonly number[] = [95008, 95009];

/** Capabilities of the 微信客服 channel. */
export const WECOM_KF_CAPABILITIES: ChannelCapabilities = {
  inbound: {
    // Media is not wired yet; the runner answers non-text messages with a hint.
    media: true,
    mentions: false,
    // The KF server does not expose quote/reply metadata for customer messages.
    quotes: false,
    threads: false,
    reactions: false,
  },
  outbound: {
    markdown: false,
    card: false,
    media: false,
    // Append-only: there is no edit / in-place update API.
    streaming: 'none',
    // `kf/recall_msg` exists, unlike the WeChat iLink bot channel.
    recall: true,
    // WeCom KF has no typing indicator API.
    typing: false,
  },
  features: {
    chatManagement: false,
    managedCards: false,
    appCredentials: false,
    meetings: false,
    comments: false,
  },
  // Note: bytes, not characters — see WECOM_KF_MAX_TEXT_BYTES.
  maxTextLength: WECOM_KF_MAX_TEXT_BYTES,
};

/** Serializes outbound messages and enforces a minimum gap between them. */
export interface WecomKfOutboundThrottle {
  /** Run `task` after the previous scheduled sends, at least `minInterval` later. */
  schedule<T>(task: () => Promise<T>): Promise<T>;
}

/**
 * FIFO outbound queue used by the port. Exported (with injectable clock) so the
 * rate limit can be unit-tested without real HTTP.
 */
export function createWecomKfOutboundThrottle(
  minIntervalMs: number = WECOM_KF_MIN_SEND_INTERVAL_MS,
  now: () => number = Date.now,
): WecomKfOutboundThrottle {
  const interval = Math.max(0, minIntervalMs);
  let tail: Promise<void> = Promise.resolve();
  // `undefined` until the first message: the first send goes out immediately,
  // only subsequent messages wait for the interval.
  let lastSentAt: number | undefined;

  return {
    schedule<T>(task: () => Promise<T>): Promise<T> {
      const run = async (): Promise<T> => {
        if (lastSentAt !== undefined) {
          const waitMs = lastSentAt + interval - now();
          if (waitMs > 0) await sleep(waitMs);
        }
        try {
          return await task();
        } finally {
          lastSentAt = now();
        }
      };
      const result = tail.then(run, run);
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Best-effort markdown → plain text for a channel that renders text only.
 *
 * Same spirit as the weixin port: fences/code/links/headings/quotes/emphasis
 * are stripped, list bullets become a printable dot. Deliberately naive —
 * enough to keep raw `**`/backticks out of the customer's chat.
 */
export function markdownToWecomKfText(markdown: string): string {
  return markdown
    // Fenced code blocks: keep the code, drop the fence markers.
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1')
    .replace(/^[ \t]*```.*$/gm, '')
    // Inline code, images and links.
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // Headings, block quotes, horizontal rules.
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]{0,3}>[ \t]?/gm, '')
    .replace(/^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, '')
    // Emphasis / strikethrough (keep single `*`/`_` untouched: snake_case!).
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/~~(.+?)~~/g, '$1')
    // List bullets become a printable dot; ordered markers are kept.
    .replace(/^([ \t]*)[-*+][ \t]+/gm, '$1• ');
}

/**
 * Split text into chunks of at most `maxBytes` UTF-8 bytes, preferring line
 * boundaries; a single over-long line is hard-split at code-point boundaries.
 *
 * Splitting is done over Unicode code points (`for..of`), never over UTF-16
 * code units, so a surrogate pair (emoji, rare CJK) is never cut in half and
 * no lone high byte can be produced.
 *
 * Joining the chunks with `\n` reconstructs the line-boundary splits; a hard
 * split of one over-long line produces chunks that concatenate directly. When
 * the text ends exactly on a chunk boundary the trailing newline is dropped
 * (the boundary itself is the separator).
 */
export function splitWecomKfText(
  text: string,
  maxBytes: number = WECOM_KF_MAX_TEXT_BYTES,
): string[] {
  if (text === '') return [];
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('wecom-kf: maxBytes must be a positive integer');
  }
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text];

  // Pre-compute each code point's UTF-8 size once; the split itself is a single
  // linear pass.
  const points: Array<{ ch: string; bytes: number }> = [];
  for (const ch of text) {
    points.push({ ch, bytes: Buffer.byteLength(ch, 'utf8') });
  }

  const chunks: string[] = [];
  let current: string[] = [];
  let currentBytes = 0;
  // Index in `current` of the most recent newline; -1 when the chunk has none.
  let lastBreak = -1;

  const flushBreak = (): void => {
    // Split at the newest newline: the newline itself is the boundary and is
    // dropped, so `chunks.join('\n')` reproduces the original text.
    const head = current.slice(0, lastBreak);
    const tail = current.slice(lastBreak + 1);
    if (head.length > 0) chunks.push(head.join(''));
    current = tail;
    currentBytes = Buffer.byteLength(tail.join(''), 'utf8');
    lastBreak = -1;
    for (let index = 0; index < tail.length; index += 1) {
      if (tail[index] === '\n') lastBreak = index;
    }
  };

  for (const point of points) {
    while (currentBytes + point.bytes > maxBytes) {
      if (lastBreak >= 0) {
        flushBreak();
        continue;
      }
      if (current.length > 0) {
        chunks.push(current.join(''));
        current = [];
        currentBytes = 0;
        lastBreak = -1;
        continue;
      }
      // Nothing in the current chunk and the code point alone exceeds the cap:
      // send it by itself (a cap below 4 bytes cannot fit every code point).
      break;
    }
    if (current.length === 0 && point.bytes > maxBytes) {
      chunks.push(point.ch);
      continue;
    }
    if (point.ch === '\n') lastBreak = current.length;
    current.push(point.ch);
    currentBytes += point.bytes;
  }
  if (current.length > 0) chunks.push(current.join(''));

  return chunks;
}

/**
 * The 微信客服 port plus its channel-specific extensions.
 *
 * `sendWelcome` and `ensureSessionActive` are not on {@link ChannelPort}: the
 * former is bound to a one-time event code, the latter is a service-state
 * transition the transport may need before sending into a fresh conversation.
 */
export interface WecomKfChannelPort extends ChannelPort {
  readonly kind: 'wecom-kf';
  /** Send the welcome message bound to an `enter_session` event's `code`. */
  sendWelcome(code: string, text: string): Promise<void>;
  /** Best-effort transition of the conversation to 智能助手接待 (`state = 1`). */
  ensureSessionActive(externalUserId: string): Promise<void>;
}

class WecomKfChannelPortImpl implements WecomKfChannelPort {
  readonly kind = 'wecom-kf' as const;
  readonly capabilities = WECOM_KF_CAPABILITIES;
  readonly identity: ChannelIdentity;

  private readonly client: WecomKfClient;
  private readonly outbound = createWecomKfOutboundThrottle();

  constructor(
    private readonly account: WecomKfAccount,
    client?: WecomKfClient,
  ) {
    this.identity = { id: account.openKfId };
    this.client =
      client ??
      createWecomKfClient({
        corpId: account.corpId,
        secret: account.secret,
        ...(account.baseUrl ? { baseUrl: account.baseUrl } : {}),
      });
  }

  async send(
    conversationId: string,
    payload: ChannelPayload,
    _opts?: ChannelSendOptions,
  ): Promise<ChannelSendResult> {
    const text = redactLocalPaths(this.toOutboundText(payload));
    if (text.trim() === '') {
      throw new Error('wecom-kf: refusing to send an empty message');
    }

    const chunks = splitWecomKfText(text);
    const messageIds: string[] = [];
    for (const chunk of chunks) {
      // Each chunk is its own outbound KF message, so it goes through the same
      // throttle as separate send() calls.
      const msgid = await this.outbound.schedule(() =>
        this.sendChunkWithStateRetry(conversationId, chunk),
      );
      messageIds.push(msgid);
    }

    const messageId = messageIds[messageIds.length - 1];
    if (messageId === undefined) throw new Error('wecom-kf: no message was sent');
    return {
      messageId,
      ...(messageIds.length > 1 ? { chunkIds: messageIds } : {}),
    };
  }

  async openStream(): Promise<ChannelSendResult> {
    // Append-only channel: callers must gate on `streaming !== 'none'`.
    throw new ChannelUnsupportedError('wecom-kf', 'message streaming');
  }

  async recall(messageId: string): Promise<void> {
    await this.client.recallMsg(messageId);
  }

  async addReaction(): Promise<string | undefined> {
    throw new ChannelUnsupportedError('wecom-kf', 'reactions');
  }

  async removeReaction(): Promise<void> {
    throw new ChannelUnsupportedError('wecom-kf', 'reactions');
  }

  async sendWelcome(code: string, text: string): Promise<void> {
    await this.client.sendTextOnEvent({ code, content: redactLocalPaths(text) });
  }

  /**
   * Best-effort `service_state/trans` to 智能助手接待.
   *
   * Swallowed on purpose: the caller only ever invokes this as a repair step
   * before retrying a send, and a failed transition must not mask the original
   * send error. No user id is logged, only the error message.
   */
  async ensureSessionActive(externalUserId: string): Promise<void> {
    try {
      await this.client.transServiceState({
        openKfId: this.account.openKfId,
        externalUserId,
        serviceState: WecomKfServiceState.SMART_ASSISTANT,
      });
    } catch (err) {
      log.warn('wecom-kf', 'service-state-transition-failed', {
        err: errorMessage(err),
      });
    }
  }

  /** Translate a semantic payload to text, or reject unsupported kinds. */
  private toOutboundText(payload: ChannelPayload): string {
    switch (payload.kind) {
      case 'text':
        return payload.text;
      case 'markdown':
        return markdownToWecomKfText(payload.markdown).trim();
      default:
        // card / cardId / image / file need the media-upload pipeline, which
        // does not exist for KF yet; capabilities advertise that.
        throw new ChannelUnsupportedError('wecom-kf', `outbound payload "${payload.kind}"`);
    }
  }

  /**
   * Send one chunk; when the server rejects it because the conversation is not
   * in the smart-assistant state, claim it and retry exactly once. Other errors
   * (bad credentials, invalid `open_kfid`, rate limit, ...) propagate.
   */
  private async sendChunkWithStateRetry(
    conversationId: string,
    content: string,
  ): Promise<string> {
    let response: { msgid?: string };
    try {
      response = await this.client.sendText({
        openKfId: this.account.openKfId,
        touser: conversationId,
        content,
      });
    } catch (err) {
      if (!isServiceStateRetryable(err)) throw err;
      log.info('wecom-kf', 'send-retry-after-state-transition');
      await this.ensureSessionActive(conversationId);
      response = await this.client.sendText({
        openKfId: this.account.openKfId,
        touser: conversationId,
        content,
      });
    }
    const msgid = response.msgid?.trim();
    if (!msgid) throw new Error('wecom-kf: send_msg returned no msgid');
    return msgid;
  }
}

/**
 * True when a `send_msg` failure looks like a conversation-service-state
 * conflict (the customer is queued / being handled by a human) rather than a
 * permanent error. Covers both the typed API error and a duck-typed `errcode`.
 */
function isServiceStateRetryable(err: unknown): boolean {
  if (err instanceof WecomKfApiError) {
    if (
      typeof err.errcode === 'number' &&
      SERVICE_STATE_RETRYABLE_CODES.includes(err.errcode)
    ) {
      return true;
    }
    return /state|接待|待接入/i.test(err.errmsg ?? '') || /state/i.test(err.message);
  }
  const candidate = err as { errcode?: unknown; errmsg?: unknown; message?: unknown };
  if (
    typeof candidate.errcode === 'number' &&
    SERVICE_STATE_RETRYABLE_CODES.includes(candidate.errcode)
  ) {
    return true;
  }
  const text =
    (typeof candidate.errmsg === 'string' ? candidate.errmsg : '') ||
    (err instanceof Error ? err.message : '');
  return /state|接待|待接入/i.test(text);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Wrap a configured WeCom KF account in its channel port. */
export function createWecomKfChannelPort(
  account: WecomKfAccount,
  client?: WecomKfClient,
): WecomKfChannelPort {
  return new WecomKfChannelPortImpl(account, client);
}
