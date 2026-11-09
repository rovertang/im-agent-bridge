/**
 * Unit tests for the 微信客服 (WeCom Kefu) server-API client.
 *
 * The client takes an injectable `fetch`, so every request is served by a local
 * fake handler that records the outbound call. Nothing here touches the real
 * network and no credential is real: `test-corp-id` / `test-secret` are
 * placeholders.
 */
import { describe, expect, it } from 'vitest';

import {
  WecomKfApiError,
  createWecomKfClient,
} from '../../../src/channel/wecom-kf/protocol/api';
import {
  DEFAULT_WECOM_KF_BASE_URL,
  type WecomKfClientOptions,
} from '../../../src/channel/wecom-kf/protocol/types';

const BASE_URL = 'https://wecom-kf.test.local';
const CORP_ID = 'test-corp-id';
const SECRET = 'test-secret';

const PATH_GETTOKEN = '/cgi-bin/gettoken';
const PATH_SYNC_MSG = '/cgi-bin/kf/sync_msg';
const PATH_SEND_MSG = '/cgi-bin/kf/send_msg';
const PATH_SEND_MSG_ON_EVENT = '/cgi-bin/kf/send_msg_on_event';
const PATH_RECALL_MSG = '/cgi-bin/kf/recall_msg';
const PATH_SERVICE_STATE_TRANS = '/cgi-bin/kf/service_state/trans';
const PATH_CUSTOMER_BATCHGET = '/cgi-bin/kf/customer/batchget';

// ---------------------------------------------------------------------------
// Local fake fetch: records the call, returns a scripted response.
// ---------------------------------------------------------------------------

interface RecordedCall {
  readonly url: URL;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly signal: AbortSignal | undefined;
}

interface FakeReply {
  status?: number;
  body?: string;
}

type FakeHandler = (call: RecordedCall) => FakeReply | Promise<FakeReply>;

interface HeaderCollection {
  forEach(callback: (value: string, key: string) => void): void;
}

function toHeaderRecord(init: RequestInit['headers'] | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  if (!init) return record;
  if (typeof (init as Partial<HeaderCollection>).forEach === 'function') {
    (init as HeaderCollection).forEach((value, key) => {
      record[key.toLowerCase()] = value;
    });
    return record;
  }
  for (const [key, value] of Object.entries(init as Record<string, string | undefined>)) {
    if (value !== undefined) record[key.toLowerCase()] = String(value);
  }
  return record;
}

function installFakeFetch(handler: FakeHandler): {
  calls: RecordedCall[];
  fetchImpl: typeof fetch;
} {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
    );
    const call: RecordedCall = {
      url,
      method: init?.method ?? 'GET',
      headers: toHeaderRecord(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
      signal: init?.signal ?? undefined,
    };
    calls.push(call);
    const reply = await handler(call);
    return new Response(reply.body ?? '', { status: reply.status ?? 200 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function jsonReply(payload: unknown, status = 200): FakeReply {
  return { status, body: JSON.stringify(payload) };
}

function tokenReply(token = 'access-token-1', expiresIn = 7_200): FakeReply {
  return jsonReply({ errcode: 0, errmsg: 'ok', access_token: token, expires_in: expiresIn });
}

/** A fetch that rejects with an `AbortError` once the request signal aborts. */
function pendingUntilAbort(call: RecordedCall): Promise<FakeReply> {
  return new Promise<FakeReply>((_resolve, reject) => {
    const signal = call.signal;
    if (!signal) return; // never resolves; only leaks when the test is broken
    if (signal.aborted) {
      const error = new Error('This operation was aborted');
      error.name = 'AbortError';
      reject(error);
      return;
    }
    signal.addEventListener(
      'abort',
      () => {
        const error = new Error('This operation was aborted');
        error.name = 'AbortError';
        reject(error);
      },
      { once: true },
    );
  });
}

function unexpected(call: RecordedCall): never {
  throw new Error(`unexpected fetch: ${call.method} ${call.url.pathname}`);
}

interface Harness {
  calls: RecordedCall[];
  client: ReturnType<typeof createWecomKfClient>;
}

function setup(
  handler: FakeHandler,
  overrides: Partial<WecomKfClientOptions> = {},
): Harness {
  const server = installFakeFetch(handler);
  const client = createWecomKfClient({
    baseUrl: BASE_URL,
    corpId: CORP_ID,
    secret: SECRET,
    fetchImpl: server.fetchImpl,
    ...overrides,
  });
  return { calls: server.calls, client };
}

/** A handler that serves `gettoken` and delegates every other path. */
function withToken(
  handler: (call: RecordedCall) => FakeReply | Promise<FakeReply>,
): FakeHandler {
  return (call) =>
    call.url.pathname === PATH_GETTOKEN ? tokenReply() : Promise.resolve(handler(call));
}

function callsTo(calls: readonly RecordedCall[], pathname: string): RecordedCall[] {
  return calls.filter((call) => call.url.pathname === pathname);
}

function bodyOf<T>(call: RecordedCall | undefined): T {
  if (!call?.body) throw new Error('expected a recorded request with a JSON body');
  return JSON.parse(call.body) as T;
}

// ---------------------------------------------------------------------------
// gettoken — caching, early refresh, error mapping
// ---------------------------------------------------------------------------

describe('getAccessToken', () => {
  it('GETs cgi-bin/gettoken with corpid/corpsecret and caches the token', async () => {
    let tokenRequests = 0;
    const { calls, client } = setup((call) => {
      if (call.url.pathname === PATH_GETTOKEN) {
        tokenRequests += 1;
        return tokenReply('token-a');
      }
      return unexpected(call);
    });

    expect(await client.getAccessToken()).toBe('token-a');
    expect(await client.getAccessToken()).toBe('token-a');
    expect(tokenRequests).toBe(1);

    const call = calls[0];
    expect(call?.method).toBe('GET');
    expect(call?.url.pathname).toBe(PATH_GETTOKEN);
    expect(call?.url.searchParams.get('corpid')).toBe(CORP_ID);
    expect(call?.url.searchParams.get('corpsecret')).toBe(SECRET);
    expect(call?.body).toBeUndefined();
  });

  it('refreshes 300 seconds before expires_in lapses', async () => {
    let clock = 1_000_000;
    let tokenRequests = 0;
    const { client } = setup(
      (call) => {
        if (call.url.pathname !== PATH_GETTOKEN) return unexpected(call);
        tokenRequests += 1;
        return tokenReply(`token-${tokenRequests}`, 7_200);
      },
      { now: () => clock },
    );

    expect(await client.getAccessToken()).toBe('token-1');
    // Lifetime is 7200 - 300 = 6900 s; one millisecond before it is still cached.
    clock += 6_899_000;
    expect(await client.getAccessToken()).toBe('token-1');
    clock += 1_000;
    expect(await client.getAccessToken()).toBe('token-2');
    expect(tokenRequests).toBe(2);
  });

  it('forceRefresh bypasses a still-valid cache entry', async () => {
    let tokenRequests = 0;
    const { client } = setup((call) => {
      if (call.url.pathname !== PATH_GETTOKEN) return unexpected(call);
      tokenRequests += 1;
      return tokenReply(`token-${tokenRequests}`);
    });

    expect(await client.getAccessToken()).toBe('token-1');
    expect(await client.getAccessToken(true)).toBe('token-2');
    expect(tokenRequests).toBe(2);
  });

  it('shares one in-flight gettoken request between concurrent callers', async () => {
    let tokenRequests = 0;
    const { client } = setup((call) => {
      if (call.url.pathname !== PATH_GETTOKEN) return unexpected(call);
      tokenRequests += 1;
      return tokenReply('token-shared');
    });

    const [first, second] = await Promise.all([
      client.getAccessToken(),
      client.getAccessToken(),
    ]);
    expect(first).toBe('token-shared');
    expect(second).toBe('token-shared');
    expect(tokenRequests).toBe(1);
  });

  it('defaults to the public WeCom API origin', async () => {
    const server = installFakeFetch(() => tokenReply());
    const client = createWecomKfClient({
      corpId: CORP_ID,
      secret: SECRET,
      fetchImpl: server.fetchImpl,
    });

    await client.getAccessToken();
    expect(server.calls[0]?.url.origin).toBe(DEFAULT_WECOM_KF_BASE_URL);
    expect(server.calls[0]?.url.pathname).toBe(PATH_GETTOKEN);
  });

  it('maps errcode 40001 to credentialInvalid without leaking the secret', async () => {
    const { client } = setup(() =>
      jsonReply({ errcode: 40001, errmsg: 'invalid credential' }),
    );

    const error = await client.getAccessToken().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(WecomKfApiError);
    const apiError = error as WecomKfApiError;
    expect(apiError.endpoint).toBe('getAccessToken');
    expect(apiError.errcode).toBe(40001);
    expect(apiError.credentialInvalid).toBe(true);
    expect(apiError.tokenInvalid).toBe(false);
    expect(apiError.message).not.toContain(SECRET);
    expect(apiError.message).not.toContain(CORP_ID);
  });

  it('throws when the server omits access_token', async () => {
    const { client } = setup(() => jsonReply({ errcode: 0, expires_in: 7_200 }));
    await expect(client.getAccessToken()).rejects.toThrow(/no access_token/);
  });
});

// ---------------------------------------------------------------------------
// sync_msg
// ---------------------------------------------------------------------------

describe('syncMsg', () => {
  it('POSTs the wire body with access_token in the query', async () => {
    const { calls, client } = setup(
      withToken((call) => {
        if (call.url.pathname !== PATH_SYNC_MSG) return unexpected(call);
        return jsonReply({
          errcode: 0,
          next_cursor: 'cursor-2',
          has_more: 0,
          msg_list: [{ msgid: 'msg-1', open_kfid: 'kf-test', msgtype: 'text' }],
        });
      }),
    );

    const response = await client.syncMsg({
      cursor: 'cursor-1',
      token: 'callback-token',
      limit: 500,
      voice_format: 1,
      open_kfid: 'kf-test',
    });

    expect(response.next_cursor).toBe('cursor-2');
    expect(response.msg_list?.[0]?.msgid).toBe('msg-1');

    const call = callsTo(calls, PATH_SYNC_MSG)[0];
    expect(call?.method).toBe('POST');
    expect(call?.url.searchParams.get('access_token')).toBe('access-token-1');
    expect(call?.headers['content-type']).toBe('application/json');
    expect(bodyOf(call)).toEqual({
      cursor: 'cursor-1',
      token: 'callback-token',
      limit: 500,
      voice_format: 1,
      open_kfid: 'kf-test',
    });
  });

  it('omits undefined request fields from the wire body', async () => {
    const { calls, client } = setup(withToken(() => jsonReply({ errcode: 0 })));

    await client.syncMsg({});
    const call = callsTo(calls, PATH_SYNC_MSG)[0];
    expect(bodyOf(call)).toEqual({});
  });

  it('accepts an explicit errcode 0 as success', async () => {
    const { client } = setup(withToken(() => jsonReply({ errcode: 0, has_more: 0 })));
    await expect(client.syncMsg({})).resolves.toMatchObject({ errcode: 0, has_more: 0 });
  });

  it('times out a request the server never answers', async () => {
    const { client } = setup(
      withToken((call) => pendingUntilAbort(call)),
      { timeoutMs: 10 },
    );
    await expect(client.syncMsg({})).rejects.toThrow(/request failed/);
  });

  it('aborts when the caller signal aborts', async () => {
    const controller = new AbortController();
    const { client } = setup(withToken((call) => pendingUntilAbort(call)));

    const pending = client.syncMsg({}, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow(/request failed/);
  });
});

// ---------------------------------------------------------------------------
// send_msg / send_msg_on_event / recall_msg
// ---------------------------------------------------------------------------

describe('sendText', () => {
  it('POSTs the documented send_msg body and returns the msgid', async () => {
    const { calls, client } = setup(
      withToken((call) => {
        if (call.url.pathname !== PATH_SEND_MSG) return unexpected(call);
        return jsonReply({ errcode: 0, msgid: 'server-msg-id' });
      }),
    );

    const response = await client.sendText({
      openKfId: 'kf-test',
      touser: 'external-user-1',
      content: '你好，客服',
    });

    expect(response.msgid).toBe('server-msg-id');
    const call = callsTo(calls, PATH_SEND_MSG)[0];
    expect(call?.url.searchParams.get('access_token')).toBe('access-token-1');
    expect(bodyOf(call)).toEqual({
      touser: 'external-user-1',
      open_kfid: 'kf-test',
      msgtype: 'text',
      text: { content: '你好，客服' },
    });
  });
});

describe('sendTextOnEvent', () => {
  it('POSTs send_msg_on_event with the one-time code', async () => {
    const { calls, client } = setup(
      withToken((call) => {
        if (call.url.pathname !== PATH_SEND_MSG_ON_EVENT) return unexpected(call);
        return jsonReply({ errcode: 0, msgid: 'welcome-msg-id' });
      }),
    );

    const response = await client.sendTextOnEvent({
      code: 'welcome-code-1',
      content: '欢迎咨询',
    });

    expect(response.msgid).toBe('welcome-msg-id');
    const call = callsTo(calls, PATH_SEND_MSG_ON_EVENT)[0];
    expect(bodyOf(call)).toEqual({
      code: 'welcome-code-1',
      msgtype: 'text',
      text: { content: '欢迎咨询' },
    });
  });
});

describe('recallMsg', () => {
  it('POSTs recall_msg and resolves on an empty 200 body', async () => {
    const { calls, client } = setup(
      withToken((call) => {
        if (call.url.pathname !== PATH_RECALL_MSG) return unexpected(call);
        return { status: 200, body: '' };
      }),
    );

    await expect(client.recallMsg('msg-to-recall')).resolves.toBeUndefined();
    const call = callsTo(calls, PATH_RECALL_MSG)[0];
    expect(bodyOf(call)).toEqual({ msgid: 'msg-to-recall' });
  });
});

// ---------------------------------------------------------------------------
// service_state/trans
// ---------------------------------------------------------------------------

describe('transServiceState', () => {
  it('POSTs the exact snake_case wire fields', async () => {
    const { calls, client } = setup(
      withToken((call) => {
        if (call.url.pathname !== PATH_SERVICE_STATE_TRANS) return unexpected(call);
        return jsonReply({ errcode: 0, msg_code: 'prompt-code' });
      }),
    );

    const response = await client.transServiceState({
      openKfId: 'kf-test',
      externalUserId: 'external-user-1',
      serviceState: 3,
      servicerUserId: 'servicer-1',
    });

    expect(response.msg_code).toBe('prompt-code');
    const call = callsTo(calls, PATH_SERVICE_STATE_TRANS)[0];
    expect(bodyOf(call)).toEqual({
      open_kfid: 'kf-test',
      external_userid: 'external-user-1',
      service_state: 3,
      servicer_userid: 'servicer-1',
    });
  });

  it('omits servicer_userid when no servicer is supplied', async () => {
    const { calls, client } = setup(
      withToken(() => jsonReply({ errcode: 0 })),
    );

    await client.transServiceState({
      openKfId: 'kf-test',
      externalUserId: 'external-user-1',
      serviceState: 1,
    });
    const call = callsTo(calls, PATH_SERVICE_STATE_TRANS)[0];
    expect(bodyOf(call)).toEqual({
      open_kfid: 'kf-test',
      external_userid: 'external-user-1',
      service_state: 1,
    });
  });
});

// ---------------------------------------------------------------------------
// customer/batchget
// ---------------------------------------------------------------------------

describe('customerBatchGet', () => {
  it('POSTs external_userid_list and returns profiles plus invalid ids', async () => {
    const { calls, client } = setup(
      withToken((call) => {
        if (call.url.pathname !== PATH_CUSTOMER_BATCHGET) return unexpected(call);
        return jsonReply({
          errcode: 0,
          customer_list: [{ external_userid: 'external-user-1', nickname: '测试用户' }],
          invalid_external_userid: ['external-user-2'],
        });
      }),
    );

    const response = await client.customerBatchGet(['external-user-1', 'external-user-2']);
    expect(response.customer_list?.[0]?.nickname).toBe('测试用户');
    expect(response.invalid_external_userid).toEqual(['external-user-2']);

    const call = callsTo(calls, PATH_CUSTOMER_BATCHGET)[0];
    expect(bodyOf(call)).toEqual({
      external_userid_list: ['external-user-1', 'external-user-2'],
    });
  });

  it('sends an empty list as an empty array', async () => {
    const { calls, client } = setup(withToken(() => jsonReply({ errcode: 0 })));
    await client.customerBatchGet([]);
    const call = callsTo(calls, PATH_CUSTOMER_BATCHGET)[0];
    expect(bodyOf(call)).toEqual({ external_userid_list: [] });
  });
});

// ---------------------------------------------------------------------------
// token refresh + retry semantics
// ---------------------------------------------------------------------------

describe('stale-token recovery', () => {
  it.each([40014, 42001])(
    'refreshes once and retries when a call answers errcode %i',
    async (errcode) => {
      let tokenRequests = 0;
      let syncRequests = 0;
      const { calls, client } = setup((call) => {
        if (call.url.pathname === PATH_GETTOKEN) {
          tokenRequests += 1;
          return tokenReply(`token-${tokenRequests}`);
        }
        if (call.url.pathname === PATH_SYNC_MSG) {
          syncRequests += 1;
          return syncRequests === 1
            ? jsonReply({ errcode, errmsg: 'invalid access_token' })
            : jsonReply({ errcode: 0, has_more: 0 });
        }
        return unexpected(call);
      });

      await expect(client.syncMsg({})).resolves.toMatchObject({ errcode: 0 });
      expect(tokenRequests).toBe(2);
      const syncCalls = callsTo(calls, PATH_SYNC_MSG);
      expect(syncCalls).toHaveLength(2);
      expect(syncCalls[0]?.url.searchParams.get('access_token')).toBe('token-1');
      expect(syncCalls[1]?.url.searchParams.get('access_token')).toBe('token-2');
    },
  );

  it('gives up after a single retry when the refreshed token is also rejected', async () => {
    let tokenRequests = 0;
    const { calls, client } = setup((call) => {
      if (call.url.pathname === PATH_GETTOKEN) {
        tokenRequests += 1;
        return tokenReply(`token-${tokenRequests}`);
      }
      if (call.url.pathname === PATH_SEND_MSG) {
        return jsonReply({ errcode: 40014, errmsg: 'invalid access_token' });
      }
      return unexpected(call);
    });

    const error = await client
      .sendText({ openKfId: 'kf-test', touser: 'external-user-1', content: 'hi' })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(WecomKfApiError);
    expect((error as WecomKfApiError).tokenInvalid).toBe(true);
    // Initial gettoken + refresh, and exactly two attempts at the call.
    expect(tokenRequests).toBe(2);
    expect(callsTo(calls, PATH_SEND_MSG)).toHaveLength(2);
  });

  it('does not retry fatal credential/account errors', async () => {
    let sendRequests = 0;
    const { client } = setup(
      withToken((call) => {
        if (call.url.pathname !== PATH_SEND_MSG) return unexpected(call);
        sendRequests += 1;
        return jsonReply({ errcode: 40001, errmsg: 'invalid credential' });
      }),
    );

    await expect(
      client.sendText({ openKfId: 'kf-test', touser: 'external-user-1', content: 'hi' }),
    ).rejects.toMatchObject({ credentialInvalid: true });
    expect(sendRequests).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// error mapping + redaction
// ---------------------------------------------------------------------------

type ErrorFlag = 'credentialInvalid' | 'accountInvalid' | 'tokenInvalid';

const ERROR_CASES: ReadonlyArray<[number, ErrorFlag]> = [
  [40001, 'credentialInvalid'],
  [40013, 'credentialInvalid'],
  [41002, 'credentialInvalid'],
  [41004, 'credentialInvalid'],
  [95001, 'accountInvalid'],
  [95002, 'accountInvalid'],
  [95006, 'accountInvalid'],
];

describe('error mapping', () => {
  it.each(ERROR_CASES)('maps errcode %i to %s', async (errcode, flag) => {
    const { client } = setup(
      withToken((call) => {
        if (call.url.pathname !== PATH_SEND_MSG) return unexpected(call);
        return jsonReply({ errcode, errmsg: 'mapped-error' });
      }),
    );

    const error = await client
      .sendText({ openKfId: 'kf-test', touser: 'external-user-1', content: 'hi' })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(WecomKfApiError);
    const apiError = error as WecomKfApiError;
    expect(apiError.endpoint).toBe('sendText');
    expect(apiError.errcode).toBe(errcode);
    expect(apiError[flag]).toBe(true);
    expect(apiError.message).toContain(`errcode=${errcode}`);
    expect(apiError.message).toContain('mapped-error');
    expect(apiError.message).not.toContain(SECRET);
    expect(apiError.message).not.toContain('access-token-1');
  });

  it('reports a non-2xx HTTP status without the URL, secret or token', async () => {
    const { client } = setup(
      withToken((call) => {
        if (call.url.pathname !== PATH_SEND_MSG) return unexpected(call);
        return { status: 502, body: 'bad gateway' };
      }),
    );

    const error = await client
      .sendText({ openKfId: 'kf-test', touser: 'external-user-1', content: 'hi' })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(WecomKfApiError);
    const message = (error as Error).message;
    expect(message).toContain('HTTP 502');
    expect(message).not.toContain('access_token');
    expect(message).not.toContain('access-token-1');
    expect(message).not.toContain(SECRET);
  });

  it('reports a gettoken HTTP failure without leaking corpid or secret', async () => {
    const { client } = setup(() => ({ status: 500, body: '' }));

    const error = await client.getAccessToken().catch((err: unknown) => err);
    const message = (error as Error).message;
    expect(message).toContain('HTTP 500');
    expect(message).not.toContain(CORP_ID);
    expect(message).not.toContain(SECRET);
  });

  it('reports malformed JSON with the endpoint label only', async () => {
    const { client } = setup(withToken(() => ({ status: 200, body: '<html>oops' })));
    await expect(client.syncMsg({})).rejects.toThrow(/malformed JSON/);
  });
});
