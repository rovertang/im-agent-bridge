/**
 * WeCom 微信客服 callback endpoint tests.
 *
 * Everything is loopback-only: each test binds the server on port 0 and drives
 * it with `node:fetch`. Crypto is a fake (base64 + sha1) so no AES material or
 * network access is involved. Servers are closed in `afterEach`, so vitest exits
 * without open handles.
 */
import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_WECOM_KF_CALLBACK_MAX_BODY_BYTES,
  WECOM_KF_MSG_OR_EVENT,
  parseWecomXml,
  startWecomKfCallbackServer,
  type WecomKfCallbackEvent,
  type WecomKfCallbackServer,
} from '../../../src/channel/wecom-kf/callback';
import type { WecomKfCallbackCrypto } from '../../../src/channel/wecom-kf/protocol/crypto';

const FAKE_TOKEN = 'test-callback-token';
const FAKE_CORP_ID = 'test-corp';

const servers: WecomKfCallbackServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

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

/** Same alg as the real crypto: sha1 of the sorted token/timestamp/nonce/encrypt. */
function sign(timestamp: string, nonce: string, encrypt: string): string {
  return createHash('sha1')
    .update([FAKE_TOKEN, timestamp, nonce, encrypt].sort().join(''), 'utf8')
    .digest('hex');
}

interface StartedCallback {
  server: WecomKfCallbackServer;
  crypto: WecomKfCallbackCrypto;
  events: WecomKfCallbackEvent[];
}

async function start(
  options: {
    onEvent?: (event: WecomKfCallbackEvent) => void | Promise<void>;
    maxBodyBytes?: number;
    requestTimeoutMs?: number;
  } = {},
): Promise<StartedCallback> {
  const crypto = fakeCrypto();
  const events: WecomKfCallbackEvent[] = [];
  const server = await startWecomKfCallbackServer({
    port: 0,
    crypto,
    onEvent: (event) => {
      events.push(event);
      return options.onEvent?.(event);
    },
    ...(options.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
    ...(options.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : {}),
  });
  servers.push(server);
  return { server, crypto, events };
}

function cdata(tag: string, value: string): string {
  return `<${tag}><![CDATA[${value}]]></${tag}>`;
}

/** Wire body WeCom posts: `<xml>` with the encrypted payload in `<Encrypt>`. */
function postBody(encrypt: string): string {
  return `<xml>${cdata('ToUserName', FAKE_CORP_ID)}${cdata('Encrypt', encrypt)}</xml>`;
}

/** Plaintext XML WeCom puts *inside* `<Encrypt>` for a message notification. */
function eventPlaintext(overrides: Record<string, string> = {}): string {
  const fields: Record<string, string> = {
    ToUserName: FAKE_CORP_ID,
    Event: WECOM_KF_MSG_OR_EVENT,
    Token: 'sync-token-1',
    OpenKfId: 'kfc-test-1',
    ...overrides,
  };
  const body = Object.entries(fields)
    .map(([tag, value]) => cdata(tag, value))
    .join('');
  return `<xml>${body}</xml>`;
}

interface SignedQueryOptions {
  timestamp?: string;
  nonce?: string;
  /** Override the computed signature (bad-signature tests). */
  signature?: string;
}

function signedQuery(encrypt: string, options: SignedQueryOptions = {}): string {
  const timestamp = options.timestamp ?? '1700000000';
  const nonce = options.nonce ?? 'nonce-1';
  const signature = options.signature ?? sign(timestamp, nonce, encrypt);
  return `msg_signature=${encodeURIComponent(signature)}&timestamp=${timestamp}&nonce=${nonce}`;
}

/** POST an encrypted event notification; returns the raw response. */
async function postEvent(
  started: StartedCallback,
  plaintext: string,
  options: SignedQueryOptions = {},
): Promise<Response> {
  const encrypt = started.crypto.encrypt(plaintext);
  return fetch(`${started.server.url}?${signedQuery(encrypt, options)}`, {
    method: 'POST',
    headers: { 'content-type': 'text/xml' },
    body: postBody(encrypt),
  });
}

// ---------------------------------------------------------------------------
// XML parsing
// ---------------------------------------------------------------------------

describe('parseWecomXml', () => {
  it('unwraps the root, CDATA values and plain values', () => {
    const parsed = parseWecomXml(
      '<xml>' +
        cdata('ToUserName', 'corp-id') +
        '<CreateTime>1700000000</CreateTime>' +
        cdata('Event', WECOM_KF_MSG_OR_EVENT) +
        '</xml>',
    );
    expect(parsed).toEqual({
      ToUserName: 'corp-id',
      CreateTime: '1700000000',
      Event: WECOM_KF_MSG_OR_EVENT,
    });
  });

  it('handles a body without the outer wrapper and decodes entities', () => {
    const parsed = parseWecomXml(
      `${cdata('Token', 'tok-1')}` +
        '<ToUserName>corp&amp;id</ToUserName>' +
        '<Note>&lt;xml&gt; &#65; &quot;quoted&quot;</Note>',
    );
    expect(parsed.Token).toBe('tok-1');
    expect(parsed.ToUserName).toBe('corp&id');
    expect(parsed.Note).toBe('<xml> A "quoted"');
  });

  it('returns an empty record for empty or non-XML input', () => {
    expect(parseWecomXml('')).toEqual({});
    expect(parseWecomXml('not xml at all')).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// GET: URL verification handshake
// ---------------------------------------------------------------------------

describe('wecom-kf callback GET verification', () => {
  it('verifies the signature and echoes the decrypted echostr', async () => {
    const started = await start();
    const echostr = 'echo-plain-12345';
    const encrypt = started.crypto.encrypt(echostr);
    const response = await fetch(`${started.server.url}?${signedQuery(encrypt)}&echostr=${encrypt}`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/plain');
    await expect(response.text()).resolves.toBe(echostr);
  });

  it('accepts the legacy `signature` query parameter', async () => {
    const started = await start();
    const encrypt = started.crypto.encrypt('echo-legacy');
    const timestamp = '1700000001';
    const nonce = 'nonce-legacy';
    const query = new URLSearchParams({
      signature: sign(timestamp, nonce, encrypt),
      timestamp,
      nonce,
      echostr: encrypt,
    });
    const response = await fetch(`${started.server.url}?${query.toString()}`);
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('echo-legacy');
  });

  it('rejects a bad signature with 403', async () => {
    const started = await start();
    const encrypt = started.crypto.encrypt('echo-forged');
    const response = await fetch(
      `${started.server.url}?${signedQuery(encrypt, { signature: 'deadbeef' })}&echostr=${encrypt}`,
    );
    expect(response.status).toBe(403);
  });

  it('rejects missing handshake parameters with 400', async () => {
    const started = await start();
    const response = await fetch(started.server.url);
    expect(response.status).toBe(400);
  });

  it('rejects a payload that fails to decrypt with 403', async () => {
    const started = await start();
    const encrypt = 'definitely-not-fake-encrypted';
    const response = await fetch(
      `${started.server.url}?${signedQuery(encrypt)}&echostr=${encrypt}`,
    );
    expect(response.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// POST: encrypted message notifications
// ---------------------------------------------------------------------------

describe('wecom-kf callback POST events', () => {
  it('decrypts a kf_msg_or_event notification, dispatches it and acks success', async () => {
    const started = await start();
    const response = await postEvent(started, eventPlaintext());

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('success');

    await vi.waitFor(() => expect(started.events).toHaveLength(1));
    const event = started.events[0];
    expect(event?.token).toBe('sync-token-1');
    expect(event?.openKfId).toBe('kfc-test-1');
    expect(typeof event?.receivedAt).toBe('number');
  });

  it('still acks success for unrelated events and dispatches nothing', async () => {
    const started = await start();
    const response = await postEvent(
      started,
      eventPlaintext({ Event: 'enter_session', Token: 'unused' }),
    );
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('success');
    expect(started.events).toHaveLength(0);
  });

  it('acks success but does not dispatch an incomplete event', async () => {
    const started = await start();
    const response = await postEvent(started, eventPlaintext({ Token: '' }));
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('success');
    expect(started.events).toHaveLength(0);
  });

  it('rejects a bad signature with 403 and does not dispatch', async () => {
    const started = await start();
    const response = await postEvent(started, eventPlaintext(), { signature: 'forged' });
    expect(response.status).toBe(403);
    expect(started.events).toHaveLength(0);
  });

  it('rejects a body without an <Encrypt> payload with 403', async () => {
    const started = await start();
    const response = await fetch(
      `${started.server.url}?${signedQuery('')}`,
      { method: 'POST', body: `<xml>${cdata('ToUserName', FAKE_CORP_ID)}</xml>` },
    );
    expect(response.status).toBe(403);
    expect(started.events).toHaveLength(0);
  });

  it('rejects a payload that fails to decrypt with 403', async () => {
    const started = await start();
    const encrypt = 'not-an-encrypted-payload';
    const response = await fetch(`${started.server.url}?${signedQuery(encrypt)}`, {
      method: 'POST',
      body: postBody(encrypt),
    });
    expect(response.status).toBe(403);
    expect(started.events).toHaveLength(0);
  });

  it('acks success even when the event handler throws', async () => {
    const started = await start({
      onEvent: () => {
        throw new Error('handler exploded');
      },
    });
    const response = await postEvent(started, eventPlaintext());
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('success');
    expect(started.events).toHaveLength(1);
  });

  it('rejects an oversized body with 413', async () => {
    const started = await start({ maxBodyBytes: 32 });
    const response = await postEvent(started, eventPlaintext());
    expect(response.status).toBe(413);
    expect(started.events).toHaveLength(0);
  });

  it('uses a 64 KiB default body cap', async () => {
    expect(DEFAULT_WECOM_KF_CALLBACK_MAX_BODY_BYTES).toBe(64 * 1024);
    const started = await start();
    const big = 'x'.repeat(DEFAULT_WECOM_KF_CALLBACK_MAX_BODY_BYTES + 1);
    const response = await fetch(`${started.server.url}?${signedQuery('')}`, {
      method: 'POST',
      body: big,
    });
    expect(response.status).toBe(413);
  });
});

// ---------------------------------------------------------------------------
// routing + lifecycle
// ---------------------------------------------------------------------------

describe('wecom-kf callback server lifecycle', () => {
  it('404s other paths and 405s unsupported methods', async () => {
    const started = await start();
    const notFound = await fetch(new URL('/other', started.server.url));
    expect(notFound.status).toBe(404);

    const methodNotAllowed = await fetch(started.server.url, { method: 'PUT', body: 'x' });
    expect(methodNotAllowed.status).toBe(405);
  });

  it('exposes the bound port in the url and closes idempotently', async () => {
    const started = await start();
    expect(started.server.port).toBeGreaterThan(0);
    expect(started.server.url).toBe(
      `http://${started.server.host}:${started.server.port}${started.server.path}`,
    );

    await started.server.close();
    await started.server.close();

    await expect(fetch(started.server.url)).rejects.toThrow();
  });
});
