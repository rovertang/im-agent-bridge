/**
 * `WecomKfChannelPort` unit tests.
 *
 * A fake `WecomKfClient` captures every call (no network); the fake's
 * `sendText` can throw queued errors to exercise the service-state retry path.
 * Byte-accurate text splitting gets extra attention: 2048 is a *bytes* cap, so
 * Chinese text and emoji must never overflow a chunk or lose half a surrogate
 * pair.
 */
import { describe, expect, it } from 'vitest';

import {
  ChannelUnsupportedError,
  type ChannelCapabilities,
  type ChannelPort,
} from '../../../src/channel/port';
import type { WecomKfAccount } from '../../../src/channel/wecom-kf/credentials';
import {
  WECOM_KF_CAPABILITIES,
  WECOM_KF_MAX_TEXT_BYTES,
  createWecomKfChannelPort,
  createWecomKfOutboundThrottle,
  markdownToWecomKfText,
  splitWecomKfText,
} from '../../../src/channel/wecom-kf/port';
import { WecomKfApiError } from '../../../src/channel/wecom-kf/protocol/api';
import {
  WecomKfServiceState,
  type WecomKfClient,
  type WecomKfSendMsgResponse,
  type WecomKfServiceStateTransResponse,
  type WecomKfSyncMsgResponse,
} from '../../../src/channel/wecom-kf/protocol/types';

const ACCOUNT: WecomKfAccount = {
  corpId: 'corp-test',
  openKfId: 'kf-test',
  secret: 'test-secret',
};

const PEER = 'wmExternalUser_test';

interface SendTextCall {
  openKfId: string;
  touser: string;
  content: string;
}

interface SendTextOnEventCall {
  code: string;
  content: string;
}

interface TransStateCall {
  openKfId: string;
  externalUserId: string;
  serviceState: number;
  servicerUserId?: string;
}

/** Fake client: records calls, replays queued send results/errors. */
class FakeClient implements WecomKfClient {
  readonly sendTextCalls: SendTextCall[] = [];
  readonly sendTextOnEventCalls: SendTextOnEventCall[] = [];
  readonly recallCalls: string[] = [];
  readonly transStateCalls: TransStateCall[] = [];
  /** Each entry is consumed by one `sendText` call: an Error is thrown. */
  readonly sendResults: Array<{ msgid?: string } | Error> = [];
  transStateError: Error | undefined;

  async getAccessToken(): Promise<string> {
    return 'test-access-token';
  }

  async syncMsg(): Promise<WecomKfSyncMsgResponse> {
    return { errcode: 0 };
  }

  async sendText(input: SendTextCall): Promise<WecomKfSendMsgResponse> {
    this.sendTextCalls.push(input);
    const next = this.sendResults.shift();
    if (next instanceof Error) throw next;
    if (next !== undefined) {
      return { errcode: 0, ...(next.msgid !== undefined ? { msgid: next.msgid } : {}) };
    }
    return { errcode: 0, msgid: `msgid-${this.sendTextCalls.length}` };
  }

  async sendTextOnEvent(input: SendTextOnEventCall): Promise<WecomKfSendMsgResponse> {
    this.sendTextOnEventCalls.push(input);
    return { errcode: 0 };
  }

  async recallMsg(msgid: string): Promise<void> {
    this.recallCalls.push(msgid);
  }

  async transServiceState(input: TransStateCall): Promise<WecomKfServiceStateTransResponse> {
    this.transStateCalls.push(input);
    if (this.transStateError) throw this.transStateError;
    return { errcode: 0 };
  }

  async customerBatchGet(): Promise<never> {
    throw new Error('not used in these tests');
  }
}

function makePort(client: FakeClient): ReturnType<typeof createWecomKfChannelPort> {
  return createWecomKfChannelPort(ACCOUNT, client);
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

// ---------------------------------------------------------------------------
// capabilities + identity
// ---------------------------------------------------------------------------

describe('WecomKfChannelPort capabilities', () => {
  it('advertises the WeCom KF capability table exactly', () => {
    const expected: ChannelCapabilities = {
      inbound: {
        media: false,
        mentions: false,
        quotes: false,
        threads: false,
        reactions: false,
      },
      outbound: {
        markdown: false,
        card: false,
        media: false,
        streaming: 'none',
        recall: true,
        typing: false,
      },
      features: {
        chatManagement: false,
        managedCards: false,
        appCredentials: false,
        meetings: false,
        comments: false,
      },
      maxTextLength: 2048,
    };
    expect(WECOM_KF_CAPABILITIES).toEqual(expected);
    expect(WECOM_KF_MAX_TEXT_BYTES).toBe(2048);
    // The single channel where maxTextLength is bytes, not characters.
    expect(WECOM_KF_CAPABILITIES.maxTextLength).toBe(WECOM_KF_MAX_TEXT_BYTES);
  });

  it('exposes the KF account id as its identity', () => {
    const port: ChannelPort = makePort(new FakeClient());
    expect(port.kind).toBe('wecom-kf');
    expect(port.capabilities).toBe(WECOM_KF_CAPABILITIES);
    expect(port.identity).toEqual({ id: ACCOUNT.openKfId });
  });
});

// ---------------------------------------------------------------------------
// splitWecomKfText — the 2048 *byte* cap
// ---------------------------------------------------------------------------

describe('splitWecomKfText', () => {
  it('returns [] for empty input and one chunk when the text fits', () => {
    expect(splitWecomKfText('')).toEqual([]);
    expect(splitWecomKfText('hello')).toEqual(['hello']);
    expect(splitWecomKfText('你'.repeat(100))).toEqual(['你'.repeat(100)]);
  });

  it('rejects a non-positive or non-integer byte cap', () => {
    expect(() => splitWecomKfText('abc', 0)).toThrow();
    expect(() => splitWecomKfText('abc', -1)).toThrow();
    expect(() => splitWecomKfText('abc', 1.5)).toThrow();
  });

  it('splits Chinese text by bytes, never by characters', () => {
    // 2000 CJK characters = 6000 UTF-8 bytes: a character-based split would
    // produce chunks of 2048 *characters* (6144 bytes) and overflow.
    const text = '中'.repeat(2000);
    const chunks = splitWecomKfText(text);

    expect(chunks.length).toBe(3);
    for (const chunk of chunks) expect(byteLength(chunk)).toBeLessThanOrEqual(2048);
    expect(chunks.join('')).toBe(text);
    // Byte lengths: 2048 is not a multiple of 3, so the split lands on the
    // largest whole-character prefix (682 × 3 = 2046 bytes), not on 2048.
    expect(chunks.map(byteLength)).toEqual([2046, 2046, 1908]);
    expect(chunks.map((chunk) => chunk.length)).toEqual([682, 682, 636]);
  });

  it('splits emoji at code-point boundaries without corrupting surrogate pairs', () => {
    const text = '😀'.repeat(1000); // 4000 bytes
    const chunks = splitWecomKfText(text);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(byteLength(chunk)).toBeLessThanOrEqual(2048);
      // A split surrogate pair would round-trip through a replacement char.
      expect(Buffer.from(chunk, 'utf8').toString('utf8')).toBe(chunk);
      expect(chunk).not.toContain('\uFFFD');
    }
    expect(chunks.join('')).toBe(text);
  });

  it('prefers newline boundaries when a multi-line text overflows', () => {
    const lines = Array.from({ length: 40 }, (_, index) => `line ${index} ${'x'.repeat(55)}`);
    const text = lines.join('\n');
    expect(byteLength(text)).toBeGreaterThan(2048);

    const chunks = splitWecomKfText(text);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(byteLength(chunk)).toBeLessThanOrEqual(2048);
    // Line-boundary splits drop the separating newline; joining restores it.
    expect(chunks.join('\n')).toBe(text);
    // Every chunk boundary falls on a newline in this fixture, so each chunk
    // starts with a complete `line …`.
    for (const chunk of chunks) expect(chunk.startsWith('line ')).toBe(true);
  });

  it('hard-splits one over-long line into exact byte-sized pieces', () => {
    expect(splitWecomKfText('x'.repeat(5000))).toEqual([
      'x'.repeat(2048),
      'x'.repeat(2048),
      'x'.repeat(904),
    ]);
  });

  it('keeps a code point intact even when the cap is tiny', () => {
    expect(splitWecomKfText('中中', 3)).toEqual(['中', '中']);
    // 4-byte code points only fit alone; a cap below one code point forces the
    // code point out by itself rather than splitting it.
    expect(splitWecomKfText('👍'.repeat(10), 4)).toEqual(Array.from({ length: 10 }, () => '👍'));
    expect(splitWecomKfText('👍', 1)).toEqual(['👍']);
  });

  it('handles mixed long lines and newlines without losing characters', () => {
    const text = `${'a'.repeat(10)}\n${'b'.repeat(5000)}\n${'c'.repeat(10)}`;
    const chunks = splitWecomKfText(text);

    for (const chunk of chunks) expect(byteLength(chunk)).toBeLessThanOrEqual(2048);
    // Reconstructing a hard-split line means concatenating; every 'b' survives.
    const bCount = chunks.reduce((total, chunk) => total + (chunk.match(/b/g)?.length ?? 0), 0);
    expect(bCount).toBe(5000);
    expect(chunks[0]).toBe('a'.repeat(10));
    expect(chunks[chunks.length - 1]?.endsWith('c'.repeat(10))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// markdown degradation
// ---------------------------------------------------------------------------

describe('markdownToWecomKfText', () => {
  it('strips common markdown constructs', () => {
    expect(
      markdownToWecomKfText('# H1\n\n**b** ~~s~~ `c`\n> q\n\n![alt](a.png)\n- item'),
    ).toBe('H1\n\nb s c\nq\n\nalt\n• item');
    expect(markdownToWecomKfText('```ts\nconst a = 1;\n```')).toBe('const a = 1;\n');
  });

  it('keeps snake_case intact', () => {
    expect(markdownToWecomKfText('some_snake_case and *italic*')).toBe(
      'some_snake_case and *italic*',
    );
  });
});

// ---------------------------------------------------------------------------
// send
// ---------------------------------------------------------------------------

describe('WecomKfChannelPort.send', () => {
  it('sends text to the customer through send_msg', async () => {
    const client = new FakeClient();
    const port = makePort(client);

    const result = await port.send(PEER, { kind: 'text', text: 'hello' });

    expect(client.sendTextCalls).toEqual([
      { openKfId: ACCOUNT.openKfId, touser: PEER, content: 'hello' },
    ]);
    expect(result).toEqual({ messageId: 'msgid-1' });
  });

  it('degrades markdown to plain text', async () => {
    const client = new FakeClient();
    const port = makePort(client);

    await port.send(PEER, {
      kind: 'markdown',
      markdown: '## Title\n\n**bold** and `code` and [link](https://example.com)\n- item',
    });

    expect(client.sendTextCalls[0]?.content).toBe('Title\n\nbold and code and link\n• item');
  });

  it('splits an over-long reply into byte-safe chunks and returns every msgid', async () => {
    const client = new FakeClient();
    const port = makePort(client);
    const text = 'x'.repeat(5000);

    const result = await port.send(PEER, { kind: 'text', text });

    expect(client.sendTextCalls).toHaveLength(3);
    const contents = client.sendTextCalls.map((call) => call.content);
    expect(contents.join('')).toBe(text);
    for (const content of contents) expect(byteLength(content)).toBeLessThanOrEqual(2048);
    expect(result.messageId).toBe('msgid-3');
    expect(result.chunkIds).toEqual(['msgid-1', 'msgid-2', 'msgid-3']);
  });

  it('rejects payload kinds WeCom KF cannot deliver', async () => {
    const client = new FakeClient();
    const port = makePort(client);

    for (const payload of [
      { kind: 'card', card: { schema: '2.0' } },
      { kind: 'cardId', cardId: 'card_1' },
      { kind: 'image', source: '/tmp/a.png' },
      { kind: 'file', source: '/tmp/a.txt', fileName: 'a.txt' },
    ] as const) {
      await expect(port.send(PEER, payload)).rejects.toBeInstanceOf(ChannelUnsupportedError);
    }
    expect(client.sendTextCalls).toHaveLength(0);
  });

  it('refuses to send an empty message', async () => {
    const client = new FakeClient();
    const port = makePort(client);
    await expect(port.send(PEER, { kind: 'text', text: '   ' })).rejects.toThrow();
    expect(client.sendTextCalls).toHaveLength(0);
  });

  it('fails loudly when the server omits the msgid', async () => {
    const client = new FakeClient();
    client.sendResults.push({});
    const port = makePort(client);
    await expect(port.send(PEER, { kind: 'text', text: 'hi' })).rejects.toThrow(/msgid/);
  });
});

// ---------------------------------------------------------------------------
// service-state retry
// ---------------------------------------------------------------------------

describe('WecomKfChannelPort service-state retry', () => {
  it('transitions to 智能助手接待 and retries once on a typed state error', async () => {
    const client = new FakeClient();
    client.sendResults.push(
      new WecomKfApiError('sendText', { errcode: 95009, errmsg: 'service state invalid' }),
    );
    const port = makePort(client);

    const result = await port.send(PEER, { kind: 'text', text: 'hello' });

    expect(client.sendTextCalls).toHaveLength(2);
    expect(client.transStateCalls).toEqual([
      {
        openKfId: ACCOUNT.openKfId,
        externalUserId: PEER,
        serviceState: WecomKfServiceState.SMART_ASSISTANT,
      },
    ]);
    expect(result.messageId).toBe('msgid-2');
  });

  it('also retries on a duck-typed 95008 error object', async () => {
    const client = new FakeClient();
    client.sendResults.push(
      Object.assign(new Error('conversation queued'), { errcode: 95008 }),
    );
    const port = makePort(client);

    await port.send(PEER, { kind: 'text', text: 'hello' });

    expect(client.sendTextCalls).toHaveLength(2);
    expect(client.transStateCalls).toHaveLength(1);
  });

  it('does not retry non-state errors', async () => {
    const client = new FakeClient();
    client.sendResults.push(
      new WecomKfApiError('sendText', { errcode: 40001, errmsg: 'invalid credential' }),
    );
    const port = makePort(client);

    await expect(port.send(PEER, { kind: 'text', text: 'hello' })).rejects.toBeInstanceOf(
      WecomKfApiError,
    );
    expect(client.sendTextCalls).toHaveLength(1);
    expect(client.transStateCalls).toHaveLength(0);
  });

  it('swallows service-state transition failures (best effort)', async () => {
    const client = new FakeClient();
    client.transStateError = new Error('no permission to claim');
    const port = makePort(client);

    await expect(port.ensureSessionActive(PEER)).resolves.toBeUndefined();
    expect(client.transStateCalls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// welcome / recall / unsupported operations
// ---------------------------------------------------------------------------

describe('WecomKfChannelPort extensions', () => {
  it('sends the welcome message bound to the event code', async () => {
    const client = new FakeClient();
    const port = makePort(client);

    await port.sendWelcome('welcome-code-1', 'hi there');

    expect(client.sendTextOnEventCalls).toEqual([
      { code: 'welcome-code-1', content: 'hi there' },
    ]);
  });

  it('delegates recall to kf/recall_msg', async () => {
    const client = new FakeClient();
    const port = makePort(client);

    await port.recall('msgid-1');

    expect(client.recallCalls).toEqual(['msgid-1']);
  });

  it('throws ChannelUnsupportedError for streams and reactions', async () => {
    const client = new FakeClient();
    const port = makePort(client);

    await expect(
      port.openStream(PEER, { mode: 'markdown', produce: () => undefined }),
    ).rejects.toBeInstanceOf(ChannelUnsupportedError);
    await expect(port.addReaction('msgid-1', 'OK')).rejects.toBeInstanceOf(
      ChannelUnsupportedError,
    );
    await expect(port.removeReaction('msgid-1', 'reaction-1')).rejects.toBeInstanceOf(
      ChannelUnsupportedError,
    );
  });
});

// ---------------------------------------------------------------------------
// outbound throttle
// ---------------------------------------------------------------------------

describe('createWecomKfOutboundThrottle', () => {
  it('serializes scheduled tasks in FIFO order', async () => {
    const throttle = createWecomKfOutboundThrottle(0);
    const order: number[] = [];
    await Promise.all([
      throttle.schedule(async () => {
        order.push(1);
      }),
      throttle.schedule(async () => {
        order.push(2);
      }),
      throttle.schedule(async () => {
        order.push(3);
      }),
    ]);
    expect(order).toEqual([1, 2, 3]);
  });

  it('keeps going after a scheduled task rejects', async () => {
    const throttle = createWecomKfOutboundThrottle(0);
    await expect(
      throttle.schedule(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(throttle.schedule(async () => 'ok')).resolves.toBe('ok');
  });
});
