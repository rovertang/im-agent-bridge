/**
 * 微信客服 (WeCom Kefu) server API client.
 *
 * Thin `fetch`-based wrapper around the KF endpoints this bridge needs:
 * `gettoken`, `kf/sync_msg`, `kf/send_msg`, `kf/send_msg_on_event`,
 * `kf/recall_msg`, `kf/service_state/trans` and `kf/customer/batchget`.
 *
 * Conventions encoded here:
 *  - The access token is cached in memory and refreshed 300 s before `expires_in`
 *    lapses. `errcode` 40014/42001 means the cached token went stale server-side:
 *    the client forces one refresh and retries the call exactly once.
 *  - `errcode` absent or `0` means success. Any explicit non-zero code becomes a
 *    {@link WecomKfApiError} carrying the fatal flags the channel acts on.
 *  - Ordering matters: every request sets the token as a query parameter and the
 *    payload as a JSON body; `JSON.stringify` drops `undefined` fields, so
 *    optional request fields are simply omitted on the wire.
 *  - Error messages never include the URL (it can carry the corp secret or the
 *    access token) and never include the secret/token values themselves.
 *
 * All HTTP goes through an injectable `fetch` seam so unit tests never reach the
 * network.
 */
import type {
  WecomAccessTokenResponse,
  WecomKfClient,
  WecomKfClientOptions,
  WecomKfCustomerBatchGetResponse,
  WecomKfRecallMsgResponse,
  WecomKfSendMsgResponse,
  WecomKfServiceStateTransResponse,
  WecomKfSyncMsgRequest,
  WecomKfSyncMsgResponse,
} from './types';
import {
  DEFAULT_WECOM_KF_BASE_URL,
  WECOM_KF_ACCOUNT_INVALID_CODES,
  WECOM_KF_CREDENTIAL_INVALID_CODES,
  WECOM_KF_TOKEN_INVALID_CODES,
} from './types';

/** Default per-request timeout (`gettoken`, `send_msg`, ...). */
const DEFAULT_TIMEOUT_MS = 15_000;
/** `sync_msg` is polled in a loop and may take longer than a one-off call. */
const SYNC_MSG_TIMEOUT_MS = 20_000;
/** Refresh the cached token this long before it actually expires. */
const TOKEN_REFRESH_SKEW_MS = 300_000;
/** Fallback token lifetime when the server omits `expires_in`. */
const FALLBACK_TOKEN_TTL_SECONDS = 7_200;

/** A server response body that only carries the shared `errcode`/`errmsg` pair. */
interface WecomErrcodeBody {
  errcode?: number;
  errmsg?: string;
}

function includesCode(codes: readonly number[], errcode: number | undefined): boolean {
  return errcode !== undefined && codes.includes(errcode);
}

/**
 * Protocol-level failure: an explicit non-zero `errcode`.
 *
 * The boolean flags classify the failure so callers can tell a recoverable
 * token problem from a fatal credential/KF-account problem without re-checking
 * magic numbers.
 */
export class WecomKfApiError extends Error {
  /** Logical endpoint label (`getAccessToken`, `syncMsg`, ...). */
  readonly endpoint: string;
  readonly errcode: number | undefined;
  readonly errmsg: string | undefined;
  /** 40014/42001: the access token is stale; a refresh + retry is worthwhile. */
  readonly tokenInvalid: boolean;
  /** 40001/40013/41002/41004: corpid/secret rejected; reconfiguration required. */
  readonly credentialInvalid: boolean;
  /** 95001..95006: the `open_kfid` is unknown/forbidden for this corp. */
  readonly accountInvalid: boolean;

  constructor(endpoint: string, resp: WecomErrcodeBody) {
    const detail = resp.errmsg ? ` errmsg=${resp.errmsg}` : '';
    super(`wecom-kf API ${endpoint} failed: errcode=${resp.errcode ?? 0}${detail}`);
    this.name = 'WecomKfApiError';
    this.endpoint = endpoint;
    this.errcode = resp.errcode;
    this.errmsg = resp.errmsg;
    this.tokenInvalid = includesCode(WECOM_KF_TOKEN_INVALID_CODES, resp.errcode);
    this.credentialInvalid = includesCode(WECOM_KF_CREDENTIAL_INVALID_CODES, resp.errcode);
    this.accountInvalid = includesCode(WECOM_KF_ACCOUNT_INVALID_CODES, resp.errcode);
  }
}

/** Throw for an explicit non-zero `errcode`; absent/zero is success. */
function assertWecomKfSuccess(endpoint: string, resp: WecomErrcodeBody | undefined): void {
  if (!resp) return;
  if (resp.errcode !== undefined && resp.errcode !== 0) {
    throw new WecomKfApiError(endpoint, resp);
  }
}

/** Join `endpoint` onto the API origin, tolerating a trailing slash on either side. */
function buildUrl(baseUrl: string, endpoint: string): URL {
  const origin = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  return new URL(endpoint, origin);
}

/** State of a single request: external signal + internal timeout controller. */
interface AbortScope {
  signal?: AbortSignal;
  cleanup(): void;
}

/** Combine the caller's `AbortSignal` with a per-request timeout. */
function createAbortScope(timeoutMs: number, external: AbortSignal | undefined): AbortScope {
  const controller = timeoutMs > 0 ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  const onExternalAbort = (): void => controller?.abort();

  const cleanup = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    if (controller && external) external.removeEventListener('abort', onExternalAbort);
  };

  if (!external) {
    return controller ? { signal: controller.signal, cleanup } : { cleanup };
  }
  if (!controller) return { signal: external, cleanup };
  if (external.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup };
  }
  external.addEventListener('abort', onExternalAbort, { once: true });
  return { signal: controller.signal, cleanup };
}

/** A single HTTP round-trip: path, query, JSON body and timeout. */
interface WecomKfRequest {
  method: 'GET' | 'POST';
  endpoint: string;
  /** Label used in error messages; never a URL. */
  label: string;
  query?: Record<string, string | undefined>;
  body?: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
}

/**
 * Perform one request and parse its JSON body.
 *
 * Errors are re-worded so neither the URL (which carries `corpsecret` or
 * `access_token`) nor the fetched body leaks into logs.
 */
async function requestJson<T>(
  fetchImpl: typeof fetch,
  baseUrl: string,
  request: WecomKfRequest,
): Promise<T> {
  const url = buildUrl(baseUrl, request.endpoint);
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  const scope = createAbortScope(request.timeoutMs, request.signal);
  try {
    let response: Response;
    try {
      response = await fetchImpl(url.toString(), {
        method: request.method,
        ...(request.body === undefined
          ? {}
          : {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(request.body),
            }),
        ...(scope.signal ? { signal: scope.signal } : {}),
      });
    } catch (err) {
      // `message` here is a transport error ("fetch failed" / "aborted"); the
      // URL is intentionally not part of it.
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`wecom-kf ${request.label} request failed: ${reason}`);
    }
    const rawText = await response.text();
    if (!response.ok) {
      throw new Error(`wecom-kf ${request.label} HTTP ${response.status}`);
    }
    if (rawText.trim() === '') return {} as T;
    try {
      return JSON.parse(rawText) as T;
    } catch {
      throw new Error(`wecom-kf ${request.label} returned malformed JSON`);
    }
  } finally {
    scope.cleanup();
  }
}

/**
 * Create a KF server-API client.
 *
 * The returned object is the {@link WecomKfClient} contract from `types.ts`;
 * tests inject `fetchImpl`/`now` to stay hermetic.
 */
export function createWecomKfClient(options: WecomKfClientOptions): WecomKfClient {
  const baseUrl = options.baseUrl ?? DEFAULT_WECOM_KF_BASE_URL;
  const now = options.now ?? ((): number => Date.now());
  const fetchImpl = options.fetchImpl ?? fetch;
  const generalTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const syncTimeoutMs = options.timeoutMs ?? SYNC_MSG_TIMEOUT_MS;

  let cachedToken: { value: string; expiresAt: number } | undefined;
  let tokenRequest: Promise<string> | undefined;

  const fetchAccessToken = async (): Promise<string> => {
    const resp = await requestJson<WecomAccessTokenResponse>(fetchImpl, baseUrl, {
      method: 'GET',
      endpoint: 'cgi-bin/gettoken',
      label: 'getAccessToken',
      query: { corpid: options.corpId, corpsecret: options.secret },
      timeoutMs: generalTimeoutMs,
    });
    assertWecomKfSuccess('getAccessToken', resp);
    if (!resp.access_token) {
      throw new Error('wecom-kf getAccessToken failed: server returned no access_token');
    }
    const ttlSeconds =
      resp.expires_in !== undefined && resp.expires_in > 0
        ? resp.expires_in
        : FALLBACK_TOKEN_TTL_SECONDS;
    // Refresh `TOKEN_REFRESH_SKEW_MS` early; clamp at 0 for short-lived tokens.
    const lifetimeMs = Math.max(ttlSeconds * 1000 - TOKEN_REFRESH_SKEW_MS, 0);
    cachedToken = { value: resp.access_token, expiresAt: now() + lifetimeMs };
    return resp.access_token;
  };

  const getAccessToken = async (forceRefresh = false): Promise<string> => {
    if (!forceRefresh && cachedToken && now() < cachedToken.expiresAt) {
      return cachedToken.value;
    }
    // Share one in-flight gettoken request between concurrent callers.
    tokenRequest ??= fetchAccessToken().finally(() => {
      tokenRequest = undefined;
    });
    return tokenRequest;
  };

  /** POST with the access token in the query string, retrying once on a stale token. */
  const postWithToken = async <T extends WecomErrcodeBody>(
    endpoint: string,
    label: string,
    body: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> => {
    const post = async (token: string): Promise<T> =>
      requestJson<T>(fetchImpl, baseUrl, {
        method: 'POST',
        endpoint,
        label,
        query: { access_token: token },
        body,
        timeoutMs,
        ...(signal ? { signal } : {}),
      });

    let resp = await post(await getAccessToken());
    if (includesCode(WECOM_KF_TOKEN_INVALID_CODES, resp.errcode)) {
      // The cached token was still inside its window but the server rejected it:
      // force one refresh and retry the same call exactly once.
      resp = await post(await getAccessToken(true));
    }
    assertWecomKfSuccess(label, resp);
    return resp;
  };

  return {
    getAccessToken,

    async syncMsg(syncRequest, syncOptions) {
      // `JSON.stringify` drops undefined members, so optional fields stay off
      // the wire instead of being sent as `null`.
      const body: WecomKfSyncMsgRequest = {
        cursor: syncRequest.cursor,
        token: syncRequest.token,
        limit: syncRequest.limit,
        voice_format: syncRequest.voice_format,
        open_kfid: syncRequest.open_kfid,
      };
      return postWithToken<WecomKfSyncMsgResponse>(
        'cgi-bin/kf/sync_msg',
        'syncMsg',
        body,
        syncTimeoutMs,
        syncOptions?.signal,
      );
    },

    async sendText(input) {
      const body = {
        touser: input.touser,
        open_kfid: input.openKfId,
        msgtype: 'text',
        text: { content: input.content },
      };
      return postWithToken<WecomKfSendMsgResponse>(
        'cgi-bin/kf/send_msg',
        'sendText',
        body,
        generalTimeoutMs,
      );
    },

    async sendTextOnEvent(input) {
      const body = {
        code: input.code,
        msgtype: 'text',
        text: { content: input.content },
      };
      return postWithToken<WecomKfSendMsgResponse>(
        'cgi-bin/kf/send_msg_on_event',
        'sendTextOnEvent',
        body,
        generalTimeoutMs,
      );
    },

    async recallMsg(msgid) {
      const body = { msgid };
      await postWithToken<WecomKfRecallMsgResponse>(
        'cgi-bin/kf/recall_msg',
        'recallMsg',
        body,
        generalTimeoutMs,
      );
    },

    async transServiceState(input) {
      const body = {
        open_kfid: input.openKfId,
        external_userid: input.externalUserId,
        service_state: input.serviceState,
        ...(input.servicerUserId !== undefined
          ? { servicer_userid: input.servicerUserId }
          : {}),
      };
      return postWithToken<WecomKfServiceStateTransResponse>(
        'cgi-bin/kf/service_state/trans',
        'transServiceState',
        body,
        generalTimeoutMs,
      );
    },

    async customerBatchGet(externalUserIds) {
      const body = { external_userid_list: [...externalUserIds] };
      return postWithToken<WecomKfCustomerBatchGetResponse>(
        'cgi-bin/kf/customer/batchget',
        'customerBatchGet',
        body,
        generalTimeoutMs,
      );
    },
  };
}
