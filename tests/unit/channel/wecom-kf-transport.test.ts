/**
 * WeCom 微信客服 inbound transport tests.
 *
 * No network and no real crypto:
 *  - the server-API client is a fake that answers `syncMsg` from a responder
 *    (and records every request),
 *  - callback crypto is the same fake used by `wecom-kf-callback.test.ts`,
 *  - the callback server is real but bound to `127.0.0.1:0`, driven through
 *    `node:fetch`, exactly like WeCom would.
 *
 * Every transport is stopped in `afterEach`; temp profile dirs are removed there
 * too, so vitest has no open servers or timers to wait for.
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { WecomKfApiError } from '../../../src/channel/wecom-kf/protocol/api';
import type { WecomKfCallbackCrypto } from '../../../src/channel/wecom-kf/protocol/crypto';
import type {
  WecomKfClient,
  WecomKfInboundMessage,
  WecomKfMessage,
  WecomKfSyncMsgRequest,
  WecomKfSyncMsgResponse,
} from '../../../src/channel/wecom-kf/protocol/types';
import type { WecomKfAccount } from '../../../src/channel/wecom-kf/credentials';
import {
  WECOM_KF_SYNC_SEEN_LIMIT,
  loadWecomKfSync,
  rememberWecomKfMsgId,
  saveWecomKfSync,
  wecomKfSyncPath,
} from '../../../src/channel/wecom-kf/sync-store';
import {
  WecomKfCredentialsInvalidError,
  startWecomKfTransport,
  type WecomKfTransport,
  type WecomKfTransportOptions,
  type WecomKfTransportStatus,
} from '../../../src/channel/wecom-kf/transport';

const FAKE_TOKEN = 'test-callback-token';

/** Everything in this file is a placeholder; no real credential is involved. */
const ACCOUNT: WecomKfAccount = {
  corpId: 'test-corp',
  openKfId: 'kfc-test-account',
  secret: 'test-secret',
  callback: { token: FAKE_TOKEN, encodingAesKey: 'a'.repeat(43) },
};

/** Poll-only account: no callback material configured. */
const POLL_ACCOUNT: WecomKfAccount = {
  corpId: ACCOUNT.corpId,
  openKfId: ACCOUNT.openKfId,
  secret: ACCOUNT.secret,
};

const dirs: string[] = [];
const transports: WecomKfTransport[] = [];

afterEach(async () => {
  for (const transport of transports.splice(0)) {
    try {
      await transport.stop();
    } catch {
      // Fatal-stop tests deliberately rethrow from stop(); cleanup still runs.
    }
  }
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeProfileDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wecom-kf-transport-test-'));
  dirs.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// Fake crypto / fake API client
// ---------------------------------------------------------------------------

/** Deterministic fake crypto: `enc:base64(plain)` payloads, sha1 signatures. */
function fakeCrypto(): WecomKfCallbackCrypto {
  return {
    verifySignature(signature, timestamp, nonce, encrypt) {
      return signature === sign(timestamp, nonce, encrypt);
    },
    decrypt(encrypt) {
      if (!encrypt.startsWith('enc:')) throw new Error('not a fake encrypted payload');
      return Buffer.from(encrypt.slice(4), 'base64').toString('utf8');
    },
    encrypt(plain) {
      return `enc:${Buffer.from(plain, 'utf8').toString('base64')}`;
    },
  };
}

function sign(timestamp: string, nonce: string, encrypt: string): string {
  return createHash('sha1')
    .update([FAKE_TOKEN, timestamp, nonce, encrypt].sort().join(''), 'utf8')
    .digest('hex');
}

interface FakeClientHarness {
  client: WecomKfClient;
  requests: WecomKfSyncMsgRequest[];
  signals: (AbortSignal | undefined)[];
}

type Responder = (
  request: WecomKfSyncMsgRequest,
  callIndex: number,
  signal: AbortSignal | undefined,
) => WecomKfSyncMsgResponse | Promise<WecomKfSyncMsgResponse>;

function createFakeClient(responder: Responder): FakeClientHarness {
  const requests: WecomKfSyncMsgRequest[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const client: WecomKfClient = {
    getAccessToken: async () => 'fake-access-token',
    async syncMsg(request, options) {
      const callIndex = requests.length;
      requests.push(request);
      signals.push(options?.signal);
      return responder(request, callIndex, options?.signal);
    },
    sendText: async () => ({ msgid: 'fake-sent-msgid' }),
    sendTextOnEvent: async () => ({}),
    recallMsg: async () => {},
    transServiceState: async () => ({}),
    customerBatchGet: async () => ({ customer_list: [] }),
  };
  return { client, requests, signals };
}

function kfMessage(overrides: Partial<WecomKfMessage> & { msgid: string }): WecomKfMessage {
  return {
    open_kfid: ACCOUNT.openKfId,
    external_userid: 'external-user-1',
    send_time: 1_700_000_000,
    origin: 3,
    msgtype: 'text',
    text: { content: 'hello' },
    ...overrides,
  };
}

function textMessage(msgid: string, content = 'hello'): WecomKfMessage {
  return kfMessage({ msgid, text: { content } });
}

function page(
  msgList: WecomKfMessage[],
  cursor: string,
  hasMore = 0,
): WecomKfSyncMsgResponse {
  return { next_cursor: cursor, has_more: hasMore, msg_list: msgList };
}

// ---------------------------------------------------------------------------
// Start helper
// ---------------------------------------------------------------------------

interface StartedTransport {
  transport: WecomKfTransport;
  received: WecomKfInboundMessage[];
  statuses: WecomKfTransportStatus[];
}

async function start(
  profileDir: string,
  fake: FakeClientHarness,
  overrides: Partial<WecomKfTransportOptions> = {},
): Promise<StartedTransport> {
  const received: WecomKfInboundMessage[] = [];
  const statuses: WecomKfTransportStatus[] = [];
  const transport = await startWecomKfTransport({
    account: ACCOUNT,
    profileDir,
    receive: { mode: 'callback', callback: { port: 0, host: '127.0.0.1' } },
    client: fake.client,
    crypto: fakeCrypto(),
    onMessage: (message) => {
      received.push(message);
    },
    onStatus: (status) => {
      statuses.push(status);
    },
    ...overrides,
  });
  transports.push(transport);
  return { transport, received, statuses };
}

/** POST a real `kf_msg_or_event` notification to the bound callback server. */
async function postKfEvent(
  transport: WecomKfTransport,
  crypto: WecomKfCallbackCrypto,
  token = 'sync-token-1',
  openKfId = ACCOUNT.openKfId,
): Promise<Response> {
  const callbackUrl = transport.callbackUrl;
  if (!callbackUrl) throw new Error('transport has no callback URL');
  const plaintext =
    '<xml>' +
    '<ToUserName><![CDATA[test-corp]]></ToUserName>' +
    '<Event><![CDATA[kf_msg_or_event]]></Event>' +
    `<Token><![CDATA[${token}]]></Token>` +
    `<OpenKfId><![CDATA[${openKfId}]]></OpenKfId>` +
    '</xml>';
  const encrypt = crypto.encrypt(plaintext);
  const timestamp = '1700000000';
  const nonce = 'nonce-1';
  const query = new URLSearchParams({
    msg_signature: sign(timestamp, nonce, encrypt),
    timestamp,
    nonce,
  });
  return fetch(`${callbackUrl}?${query.toString()}`, {
    method: 'POST',
    headers: { 'content-type': 'text/xml' },
    body: `<xml><Encrypt><![CDATA[${encrypt}]]></Encrypt></xml>`,
  });
}

// ---------------------------------------------------------------------------
// Callback mode
// ---------------------------------------------------------------------------

describe('wecom-kf callback receive', () => {
  it('dispatches a normalised message after a kf_msg_or_event push', async () => {
    const profileDir = await makeProfileDir();
    const crypto = fakeCrypto();
    const fake = createFakeClient(() =>
      page([textMessage('msg-1', '  hello world  ')], 'cursor-1'),
    );
    const { transport, received, statuses } = await start(profileDir, fake, { crypto });

    expect(statuses).toEqual(['starting', 'online']);
    expect(transport.callbackUrl).toBe(
      `http://127.0.0.1:${transport.callbackPort}/wecom-kf/callback`,
    );
    expect(transport.error).toBeUndefined();

    const response = await postKfEvent(transport, crypto);
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('success');

    await vi.waitFor(() => expect(received).toHaveLength(1));
    const inbound = received[0];
    expect(inbound).toMatchObject({
      msgid: 'msg-1',
      openKfId: ACCOUNT.openKfId,
      externalUserId: 'external-user-1',
      msgType: 'text',
      text: 'hello world',
      origin: 3,
      sendTime: 1_700_000_000,
    });
    expect(typeof inbound?.receivedAt).toBe('number');
    expect(inbound?.raw.msgid).toBe('msg-1');

    // The callback token and the account's open_kfid are threaded into sync_msg.
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]).toMatchObject({
      token: 'sync-token-1',
      open_kfid: ACCOUNT.openKfId,
      limit: 1_000,
    });
    expect(fake.requests[0]?.cursor).toBeUndefined();
    expect(fake.signals[0]).toBeInstanceOf(AbortSignal);

    await transport.stop();
  });

  it('keeps the dedupe ring + cursor across a restart', async () => {
    const profileDir = await makeProfileDir();
    const crypto = fakeCrypto();

    const firstFake = createFakeClient(() => page([textMessage('seen-1')], 'cursor-1'));
    const first = await start(profileDir, firstFake, { crypto });
    const firstResponse = await postKfEvent(first.transport, crypto);
    expect(await firstResponse.text()).toBe('success');
    await vi.waitFor(() => expect(first.received).toHaveLength(1));

    await vi.waitFor(async () => {
      const state = await loadWecomKfSync(profileDir, ACCOUNT.openKfId);
      expect(state?.cursor).toBe('cursor-1');
      expect(state?.seenMsgIds).toEqual(['seen-1']);
    });
    expect(firstFake.requests[0]?.cursor).toBeUndefined();
    await first.transport.stop();

    // A restarted transport resumes from the persisted cursor and skips replays.
    const secondFake = createFakeClient(() =>
      page([textMessage('seen-1'), textMessage('fresh-1')], 'cursor-2'),
    );
    const second = await start(profileDir, secondFake, { crypto });
    const secondResponse = await postKfEvent(second.transport, crypto);
    expect(await secondResponse.text()).toBe('success');

    await vi.waitFor(() => expect(second.received).toHaveLength(1));
    expect(second.received[0]?.msgid).toBe('fresh-1');
    expect(secondFake.requests[0]?.cursor).toBe('cursor-1');

    await vi.waitFor(async () => {
      const state = await loadWecomKfSync(profileDir, ACCOUNT.openKfId);
      expect(state?.cursor).toBe('cursor-2');
      expect(state?.seenMsgIds).toEqual(['seen-1', 'fresh-1']);
    });
    await second.transport.stop();
  });

  it('loops while has_more is 1 and persists the final cursor', async () => {
    const profileDir = await makeProfileDir();
    const crypto = fakeCrypto();
    const fake = createFakeClient((request, callIndex) => {
      if (callIndex === 0) return page([textMessage('page-1')], 'cursor-a', 1);
      return page([textMessage('page-2')], 'cursor-b', 0);
    });
    const { transport, received } = await start(profileDir, fake, { crypto });

    await postKfEvent(transport, crypto).then((response) => response.text());
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received.map((message) => message.msgid)).toEqual(['page-1', 'page-2']);
    expect(fake.requests.map((request) => request.cursor)).toEqual([undefined, 'cursor-a']);

    await vi.waitFor(async () => {
      const state = await loadWecomKfSync(profileDir, ACCOUNT.openKfId);
      expect(state?.cursor).toBe('cursor-b');
      expect(state?.seenMsgIds).toEqual(['page-1', 'page-2']);
    });
    await transport.stop();
  });

  it('does not stop the drain when the inbound handler throws', async () => {
    const profileDir = await makeProfileDir();
    const crypto = fakeCrypto();
    const fake = createFakeClient(() =>
      page([textMessage('throw-1'), textMessage('ok-2')], 'cursor-err'),
    );
    const received: WecomKfInboundMessage[] = [];
    const { transport, statuses } = await start(profileDir, fake, {
      crypto,
      onMessage: (message) => {
        received.push(message);
        if (message.msgid === 'throw-1') throw new Error('runner exploded');
      },
    });

    await postKfEvent(transport, crypto).then((response) => response.text());
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received.map((message) => message.msgid)).toEqual(['throw-1', 'ok-2']);
    expect(statuses).toContain('error');
    expect(statuses).not.toContain('credentials-invalid');
    expect(transport.error).toBeUndefined();

    await transport.stop();
  });

  it('rejects start when callback credentials are missing', async () => {
    const profileDir = await makeProfileDir();
    const fake = createFakeClient(() => page([], 'cursor'));
    const statuses: WecomKfTransportStatus[] = [];

    await expect(
      startWecomKfTransport({
        account: POLL_ACCOUNT,
        profileDir,
        receive: { mode: 'callback', callback: { port: 0 } },
        client: fake.client,
        onStatus: (status) => statuses.push(status),
      }),
    ).rejects.toBeInstanceOf(WecomKfCredentialsInvalidError);

    expect(statuses).toEqual(['starting', 'credentials-invalid']);
    expect(fake.requests).toHaveLength(0);
  });

  it('rolls back when the callback port cannot be bound', async () => {
    const profileDir = await makeProfileDir();
    const fake = createFakeClient(() => page([], 'cursor'));
    const statuses: WecomKfTransportStatus[] = [];
    const blocker = createNetServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const port = (blocker.address() as AddressInfo).port;

    try {
      await expect(
        startWecomKfTransport({
          account: ACCOUNT,
          profileDir,
          receive: { mode: 'callback', callback: { port, host: '127.0.0.1' } },
          client: fake.client,
          crypto: fakeCrypto(),
          onStatus: (status) => statuses.push(status),
        }),
      ).rejects.toThrow(/EADDRINUSE/);
      expect(statuses).toEqual(['starting', 'error']);
      expect(fake.requests).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

// ---------------------------------------------------------------------------
// Inbound origin gating and callback account validation
// ---------------------------------------------------------------------------

describe('wecom-kf inbound origin gate', () => {
  it('does not dispatch a text item sent by a human servicer (origin 5)', async () => {
    const profileDir = await makeProfileDir();
    const crypto = fakeCrypto();
    const fake = createFakeClient(() =>
      page(
        [kfMessage({ msgid: 'servicer-1', origin: 5, text: { content: 'internal note' } })],
        'cursor-5',
      ),
    );
    const { transport, received } = await start(profileDir, fake, { crypto });

    await postKfEvent(transport, crypto).then((response) => response.text());
    // Wait until the drain has recorded the item as seen (gate ran).
    await vi.waitFor(async () => {
      const state = await loadWecomKfSync(profileDir, ACCOUNT.openKfId);
      expect(state?.seenMsgIds).toContain('servicer-1');
    });
    expect(received).toHaveLength(0);
    await transport.stop();
  });

  it('dispatches a text item without a server-reported origin', async () => {
    const profileDir = await makeProfileDir();
    const crypto = fakeCrypto();
    const fake = createFakeClient(() =>
      page(
        [kfMessage({ msgid: 'no-origin-1', origin: undefined, text: { content: 'hello' } })],
        'cursor-no-origin',
      ),
    );
    const { transport, received } = await start(profileDir, fake, { crypto });

    await postKfEvent(transport, crypto).then((response) => response.text());
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]?.msgid).toBe('no-origin-1');
    expect(received[0]?.origin).toBeUndefined();
    expect(received[0]?.text).toBe('hello');
    await transport.stop();
  });

  it('dispatches event items regardless of origin (welcome/recall flow)', async () => {
    const profileDir = await makeProfileDir();
    const crypto = fakeCrypto();
    const fake = createFakeClient(() =>
      page(
        [
          kfMessage({
            msgid: 'event-1',
            msgtype: 'event',
            origin: 4,
            event: { event_type: 'enter_session', welcome_code: 'code-1' },
          }),
        ],
        'cursor-event',
      ),
    );
    const { transport, received } = await start(profileDir, fake, { crypto });

    await postKfEvent(transport, crypto).then((response) => response.text());
    await vi.waitFor(() => expect(received).toHaveLength(1));
    const event = received[0];
    expect(event?.msgid).toBe('event-1');
    expect(event?.msgType).toBe('event');
    expect(event?.origin).toBe(4);
    expect(event?.text).toBe('');
    expect(event?.event?.event_type).toBe('enter_session');
    await transport.stop();
  });

  it('advances the cursor and seen ring past a skipped servicer item', async () => {
    const profileDir = await makeProfileDir();
    const crypto = fakeCrypto();
    const fake = createFakeClient(() =>
      page(
        [
          kfMessage({ msgid: 'servicer-skip', origin: 5, text: { content: 'internal note' } }),
          textMessage('customer-next', 'hi'),
        ],
        'cursor-gate',
      ),
    );
    const { transport, received } = await start(profileDir, fake, { crypto });

    await postKfEvent(transport, crypto).then((response) => response.text());
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]?.msgid).toBe('customer-next');
    await vi.waitFor(async () => {
      const state = await loadWecomKfSync(profileDir, ACCOUNT.openKfId);
      expect(state?.cursor).toBe('cursor-gate');
      expect(state?.seenMsgIds).toEqual(['servicer-skip', 'customer-next']);
    });
    await transport.stop();
  });

  it('ignores a callback event for a different KF account', async () => {
    const profileDir = await makeProfileDir();
    const crypto = fakeCrypto();
    const fake = createFakeClient(() => page([textMessage('foreign-1')], 'cursor-foreign'));
    const { transport, received } = await start(profileDir, fake, { crypto });

    const response = await postKfEvent(transport, crypto, 'sync-token-foreign', 'kfc-other');
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('success');

    // Give any (incorrectly queued) drain a chance to run before asserting.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.requests).toHaveLength(0);
    expect(received).toHaveLength(0);
    await transport.stop();
  });

  it('keeps dedupe correct across more than the seen-ring limit', async () => {
    const profileDir = await makeProfileDir();
    const crypto = fakeCrypto();
    const limit = WECOM_KF_SYNC_SEEN_LIMIT;
    const ids = Array.from({ length: limit + 5 }, (_, index) => `ring-${index}`);
    let drainIndex = 0;
    const fake = createFakeClient(() => {
      drainIndex += 1;
      if (drainIndex === 1) {
        return page(
          ids.map((id) => textMessage(id)),
          'cursor-ring-1',
        );
      }
      // Replay the evicted oldest id plus two ids still inside the window.
      return page(
        [textMessage(ids[0]!), textMessage(ids[limit - 1]!), textMessage(ids[limit + 4]!)],
        'cursor-ring-2',
      );
    });
    const { transport, received } = await start(profileDir, fake, { crypto });

    await postKfEvent(transport, crypto).then((response) => response.text());
    await vi.waitFor(() => expect(received).toHaveLength(limit + 5));
    expect(new Set(received.map((message) => message.msgid)).size).toBe(limit + 5);

    await postKfEvent(transport, crypto).then((response) => response.text());
    await vi.waitFor(() => expect(received).toHaveLength(limit + 6));
    // Only the id pruned from the in-memory window is re-dispatched.
    expect(received[received.length - 1]?.msgid).toBe(ids[0]);

    // The drain persists after dispatching, so wait for the saved cursor.
    await vi.waitFor(async () => {
      const state = await loadWecomKfSync(profileDir, ACCOUNT.openKfId);
      expect(state?.cursor).toBe('cursor-ring-2');
      expect(state?.seenMsgIds).toHaveLength(limit);
      // Re-dispatched id is appended as newest; the oldest window entry falls off.
      expect(state?.seenMsgIds).toContain(ids[0]);
      expect(state?.seenMsgIds).toContain(ids[limit + 4]);
      expect(state?.seenMsgIds).not.toContain(ids[5]);
    });
    await transport.stop();
  });
});

// ---------------------------------------------------------------------------
// Poll mode
// ---------------------------------------------------------------------------

describe('wecom-kf poll receive', () => {
  it('drains sync_msg without a callback server', async () => {
    const profileDir = await makeProfileDir();
    const fake = createFakeClient(() => page([textMessage('poll-1')], 'cursor-poll'));
    const { transport, received, statuses } = await start(profileDir, fake, {
      account: POLL_ACCOUNT,
      receive: { mode: 'poll', pollIntervalMs: 60_000 },
    });

    expect(transport.callbackUrl).toBeUndefined();
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]?.msgid).toBe('poll-1');
    expect(fake.requests[0]).toMatchObject({ open_kfid: ACCOUNT.openKfId });
    expect(statuses).toEqual(['starting', 'online']);

    await transport.stop();
    expect(statuses).toEqual(['starting', 'online', 'stopped']);
  });

  it('backs off after three consecutive failures', async () => {
    const profileDir = await makeProfileDir();
    const times: number[] = [];
    let calls = 0;
    const fake = createFakeClient(() => {
      calls += 1;
      times.push(Date.now());
      if (calls <= 3) {
        throw new WecomKfApiError('syncMsg', { errcode: 500, errmsg: 'boom' });
      }
      return page([textMessage('after-fail')], 'cursor-ok');
    });
    const { transport, statuses } = await start(profileDir, fake, {
      account: POLL_ACCOUNT,
      receive: { mode: 'poll', pollIntervalMs: 60_000 },
      retryDelayMs: 1,
      backoffMs: 40,
    });

    await vi.waitFor(() => expect(fake.requests.length).toBeGreaterThanOrEqual(4));
    expect(times.length).toBeGreaterThanOrEqual(4);
    expect((times[3] ?? 0) - (times[2] ?? 0)).toBeGreaterThanOrEqual(25);
    expect(statuses.filter((status) => status === 'error')).toHaveLength(3);

    await transport.stop();
  });

  it('treats a rejected corp credential as fatal', async () => {
    const profileDir = await makeProfileDir();
    const fake = createFakeClient(() => {
      throw new WecomKfApiError('syncMsg', { errcode: 40013, errmsg: 'invalid corpid' });
    });
    const { transport, statuses } = await start(profileDir, fake, {
      account: POLL_ACCOUNT,
      receive: { mode: 'poll', pollIntervalMs: 60_000 },
      retryDelayMs: 1,
    });

    await vi.waitFor(() => expect(statuses).toContain('credentials-invalid'));
    await transport.done;
    expect(transport.error).toBeInstanceOf(WecomKfCredentialsInvalidError);
    expect(transport.error?.message).toMatch(/credential/i);
    expect(fake.requests).toHaveLength(1);

    await expect(transport.stop()).rejects.toThrow(/credentials invalid/i);
    expect(statuses).toContain('stopped');
  });

  it('treats a token rejected after refresh as fatal', async () => {
    const profileDir = await makeProfileDir();
    const fake = createFakeClient(() => {
      throw new WecomKfApiError('syncMsg', { errcode: 40014, errmsg: 'invalid token' });
    });
    const { transport, statuses } = await start(profileDir, fake, {
      account: POLL_ACCOUNT,
      receive: { mode: 'poll', pollIntervalMs: 60_000 },
    });

    await vi.waitFor(() => expect(statuses).toContain('credentials-invalid'));
    await transport.done;
    expect(transport.error?.message).toMatch(/token/i);
    await expect(transport.stop()).rejects.toThrow(/credentials invalid/i);
  });

  it('treats an unknown KF account as fatal', async () => {
    const profileDir = await makeProfileDir();
    const fake = createFakeClient(() => {
      throw new WecomKfApiError('syncMsg', { errcode: 95001, errmsg: 'unknown open_kfid' });
    });
    const { transport, statuses } = await start(profileDir, fake, {
      account: POLL_ACCOUNT,
      receive: { mode: 'poll', pollIntervalMs: 60_000 },
    });

    await vi.waitFor(() => expect(statuses).toContain('credentials-invalid'));
    await transport.done;
    expect(transport.error?.message).toMatch(/kf account/i);
    await expect(transport.stop()).rejects.toThrow(/credentials invalid/i);
  });
});

// ---------------------------------------------------------------------------
// Combined mode + lifecycle
// ---------------------------------------------------------------------------

describe('wecom-kf transport lifecycle', () => {
  it('serves callback and poll drains in `both` mode', async () => {
    const profileDir = await makeProfileDir();
    const crypto = fakeCrypto();
    let calls = 0;
    const fake = createFakeClient(() => {
      calls += 1;
      // First drain is the poll loop (empty); the event drain returns a message.
      return calls === 1
        ? page([], 'cursor-poll-1')
        : page([textMessage('both-1')], 'cursor-event-1');
    });
    const { transport, received } = await start(profileDir, fake, {
      crypto,
      receive: { mode: 'both', callback: { port: 0 }, pollIntervalMs: 60_000 },
    });

    expect(transport.callbackUrl).toBeDefined();
    await vi.waitFor(() => expect(fake.requests.length).toBeGreaterThanOrEqual(1));
    await postKfEvent(transport, crypto).then((response) => response.text());
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]?.msgid).toBe('both-1');

    await transport.stop();
  });

  it('stops idempotently and closes the callback listener', async () => {
    const profileDir = await makeProfileDir();
    const crypto = fakeCrypto();
    const fake = createFakeClient(() => page([], 'cursor-1'));
    const { transport, statuses } = await start(profileDir, fake, { crypto });
    const callbackUrl = transport.callbackUrl ?? '';

    await transport.stop();
    await transport.stop();

    expect(statuses).toEqual(['starting', 'online', 'stopped']);
    await expect(transport.done).resolves.toBeUndefined();
    await expect(fetch(callbackUrl)).rejects.toThrow();
  });

  it('aborts an in-flight drain on stop()', async () => {
    const profileDir = await makeProfileDir();
    // A sync that hangs until the transport's abort signal cancels it, exactly
    // like a held `fetch` would.
    const fake = createFakeClient(
      (_request, _callIndex, signal) =>
        new Promise<WecomKfSyncMsgResponse>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('sync aborted')), {
            once: true,
          });
        }),
    );
    const { transport, statuses } = await start(profileDir, fake, {
      account: POLL_ACCOUNT,
      receive: { mode: 'poll', pollIntervalMs: 60_000 },
    });

    await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    const startedAt = Date.now();
    await transport.stop();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(fake.signals[0]?.aborted).toBe(true);
    expect(statuses).toEqual(['starting', 'online', 'stopped']);
  });
});

// ---------------------------------------------------------------------------
// Sync store
// ---------------------------------------------------------------------------

describe('wecom-kf sync store', () => {
  it('round-trips cursor + seen ids with 0600 permissions', async () => {
    const profileDir = await makeProfileDir();
    const saved = await saveWecomKfSync(profileDir, ACCOUNT.openKfId, {
      cursor: 'cursor-abc',
      seenMsgIds: ['a', 'b', 'b'],
      updatedAt: 1_700_000_000_000,
    });
    expect(saved).toEqual({
      version: 1,
      cursor: 'cursor-abc',
      seenMsgIds: ['a', 'b'],
      updatedAt: 1_700_000_000_000,
    });

    const loaded = await loadWecomKfSync(profileDir, ACCOUNT.openKfId);
    expect(loaded).toEqual(saved);

    const filePath = wecomKfSyncPath(profileDir, ACCOUNT.openKfId);
    expect(filePath.endsWith('sync-kfc-test-account.json')).toBe(true);
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);

    const raw = JSON.parse(await readFile(filePath, 'utf8')) as {
      version: number;
      cursor: string;
    };
    expect(raw.version).toBe(1);
    expect(raw.cursor).toBe('cursor-abc');
  });

  it('caps the seen ring at the configured limit', async () => {
    const seen: string[] = [];
    for (let index = 0; index < WECOM_KF_SYNC_SEEN_LIMIT + 25; index += 1) {
      rememberWecomKfMsgId(seen, `id-${index}`);
    }
    expect(seen).toHaveLength(WECOM_KF_SYNC_SEEN_LIMIT);
    expect(seen[0]).toBe('id-25');
    expect(seen[seen.length - 1]).toBe(`id-${WECOM_KF_SYNC_SEEN_LIMIT + 24}`);

    const profileDir = await makeProfileDir();
    const saved = await saveWecomKfSync(profileDir, ACCOUNT.openKfId, {
      cursor: '',
      seenMsgIds: seen,
    });
    expect(saved.seenMsgIds).toHaveLength(WECOM_KF_SYNC_SEEN_LIMIT);
  });

  it('returns undefined for a missing, corrupt or future-version file', async () => {
    const profileDir = await makeProfileDir();
    expect(await loadWecomKfSync(profileDir, ACCOUNT.openKfId)).toBeUndefined();

    const filePath = wecomKfSyncPath(profileDir, ACCOUNT.openKfId);
    await mkdir(join(profileDir, 'wecom-kf'), { recursive: true });
    await writeFile(filePath, 'not json at all', 'utf8');
    expect(await loadWecomKfSync(profileDir, ACCOUNT.openKfId)).toBeUndefined();

    await writeFile(
      filePath,
      JSON.stringify({ version: 99, cursor: 'c', seenMsgIds: [], updatedAt: 0 }),
      'utf8',
    );
    expect(await loadWecomKfSync(profileDir, ACCOUNT.openKfId)).toBeUndefined();
  });

  it('sanitises open_kfid into a safe file name', async () => {
    const profileDir = await makeProfileDir();
    const filePath = wecomKfSyncPath(profileDir, '../../evil id');
    expect(filePath.startsWith(join(profileDir, 'wecom-kf'))).toBe(true);
    const name = filePath.slice(filePath.lastIndexOf('/') + 1);
    expect(name).not.toContain('..');
    expect(name).toMatch(/^sync-[A-Za-z0-9._-]+\.json$/);
  });

  it('ignores empty ids and consecutive duplicates in the ring', () => {
    const seen: string[] = [];
    rememberWecomKfMsgId(seen, 'a');
    rememberWecomKfMsgId(seen, 'a');
    rememberWecomKfMsgId(seen, '  ');
    rememberWecomKfMsgId(seen, 'b');
    expect(seen).toEqual(['a', 'b']);
  });
});
