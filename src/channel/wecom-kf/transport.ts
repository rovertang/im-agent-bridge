/**
 * 微信客服 inbound transport: lifecycle + callback/poll receive loops.
 *
 * The receive model has two independent triggers, both of which funnel into the
 * same `kf/sync_msg` drain:
 *
 *  - `callback`: WeCom posts `kf_msg_or_event` to the local callback server
 *    (`callback.ts`); the notification's sync `Token` (valid ~10 min) is
 *    attached to every `sync_msg` page of the resulting drain so the server
 *    returns the pending messages immediately.
 *  - `poll`: a plain timed loop calling `sync_msg` with the persisted cursor
 *    (no public URL required; stricter rate limit without a token).
 *  - `both`: callback for latency plus poll as a safety net.
 *
 * Design notes:
 *  - Drains are serialised through one promise chain so the cursor is never
 *    advanced by two concurrent `sync_msg` calls. The callback handler returns
 *    immediately (WeCom wants `success` within ~5 s); the drain runs after.
 *  - Only customer-origin items (`origin` 3, or absent on old servers) reach
 *    the runner; human-servicer (5) and system (4) items are marked seen but
 *    never dispatched. Event items always pass so welcome/recall handling
 *    stays possible.
 *  - Every synced page is deduped by `msgid` against a bounded persisted ring
 *    and the cursor is persisted after each drain (`sync-store.ts`). Delivery
 *    is deliberately at-most-once: state is saved after `onMessage` returns
 *    regardless of the handler's outcome, so a crash or `stop()` can drop at
 *    most the in-flight item, and a failed persist can re-deliver an item that
 *    was already handled.
 *  - `stop()` aborts in-flight requests, closes the callback server, waits for
 *    the loop and the drain queue, persists state and is idempotent.
 *  - Fatal credential errors (`40001/40013/41002/41004`, `950xx`, or a token
 *    rejection that survives the client's forced refresh) abort everything and
 *    are reported as `credentials-invalid`; the transport's `error` carries the
 *    reason and `stop()` rethrows it (mirrors the Weixin transport).
 *
 * Business orchestration (agent runs, replies) does NOT live here; that is the
 * runner's job.
 */
import { log } from '../../core/logger';
import {
  DEFAULT_WECOM_KF_CALLBACK_HOST,
  DEFAULT_WECOM_KF_CALLBACK_PATH,
  DEFAULT_WECOM_KF_CALLBACK_PORT,
  startWecomKfCallbackServer,
  type WecomKfCallbackEvent,
  type WecomKfCallbackServer,
} from './callback';
import type { WecomKfAccount } from './credentials';
import { WecomKfApiError, createWecomKfClient } from './protocol/api';
import {
  createWecomCallbackCrypto,
  type WecomKfCallbackCrypto,
} from './protocol/crypto';
import {
  WecomKfMsgOrigin,
  type WecomKfClient,
  type WecomKfInboundMessage,
  type WecomKfMessage,
  type WecomKfSyncMsgRequest,
  type WecomKfSyncMsgResponse,
} from './protocol/types';
import {
  WECOM_KF_SYNC_SEEN_LIMIT,
  loadWecomKfSync,
  rememberWecomKfMsgId,
  saveWecomKfSync,
} from './sync-store';

/** Lifecycle states reported through {@link WecomKfTransportOptions.onStatus}. */
export type WecomKfTransportStatus =
  | 'starting'
  | 'online'
  | 'stopped'
  | 'error'
  /** Credentials / KF account / access token rejected: configuration required. */
  | 'credentials-invalid';

/** How inbound messages are received. */
export type WecomKfReceiveMode = 'callback' | 'poll' | 'both';

/** Callback listener configuration (see `callback.ts`). */
export interface WecomKfCallbackConfig {
  host?: string;
  port?: number;
  path?: string;
}

/** Inbound receive configuration. */
export interface WecomKfReceiveOptions {
  mode: WecomKfReceiveMode;
  /** Callback listener overrides; required (implicitly) for `callback`/`both`. */
  callback?: WecomKfCallbackConfig;
  /** Poll interval for `poll`/`both` (default 3 s, clamped to ≥ 1 s). */
  pollIntervalMs?: number;
}

/** Options for {@link startWecomKfTransport}. */
export interface WecomKfTransportOptions {
  account: WecomKfAccount;
  /** Profile state dir: sync cursors live in `<profileDir>/wecom-kf/`. */
  profileDir: string;
  receive: WecomKfReceiveOptions;
  /** Normalised inbound sink; awaited, errors are logged but never fatal. */
  durableInbound?: boolean;
  onMessage?: (message: WecomKfInboundMessage) => void | Promise<void>;
  /** Observe lifecycle changes (never receives secrets or message text). */
  onStatus?: (status: WecomKfTransportStatus, detail?: string) => void;
  /** Test seam: inject a fake server-API client (default: real client). */
  client?: WecomKfClient;
  /** Test seam: inject callback crypto (default: derived from `account.callback`). */
  crypto?: WecomKfCallbackCrypto;
  /** Test seam: delay after a single failed poll (default 2 s). */
  retryDelayMs?: number;
  /** Test seam: delay after 3 consecutive failed polls (default 30 s). */
  backoffMs?: number;
}

/** A started 微信客服 transport (online until `stop()`). */
export interface WecomKfTransport {
  readonly account: WecomKfAccount;
  readonly client: WecomKfClient;
  /** Bound callback URL when a callback server is running (tests/ops). */
  readonly callbackUrl?: string;
  /** Bound callback port when a callback server is running (tests/ops). */
  readonly callbackPort?: number;
  /** Resolves once the receive loops have stopped; never rejects (see {@link error}). */
  readonly done: Promise<void>;
  /** Fatal error that stopped the transport (credential problems). */
  readonly error: Error | undefined;
  /** Abort loops, close the server, persist state. Idempotent. */
  stop(): Promise<void>;
}

/** The stored credentials / KF account were rejected: re-run channel config. */
export class WecomKfCredentialsInvalidError extends Error {
  readonly credentialsInvalid = true;

  constructor(detail?: string) {
    super(
      detail
        ? `wecom-kf credentials invalid (${detail})`
        : 'wecom-kf credentials invalid; re-run the channel configuration',
    );
    this.name = 'WecomKfCredentialsInvalidError';
  }
}

const DEFAULT_POLL_INTERVAL_MS = 3_000;
/** Poll more often than this and the server rate limit becomes the bottleneck. */
const MIN_POLL_INTERVAL_MS = 1_000;
const DEFAULT_RETRY_DELAY_MS = 2_000;
const DEFAULT_BACKOFF_MS = 30_000;
const MAX_CONSECUTIVE_FAILURES = 3;
/** Safety stop for a server stuck answering `has_more: 1` forever. */
const MAX_SYNC_PAGES = 50;
/** `sync_msg` maximum page size. */
const SYNC_PAGE_LIMIT = 1_000;

/** Per-openKfid cursor + dedupe ring held in memory. */
interface AccountSyncState {
  openKfId: string;
  cursor: string;
  seenIds: string[];
  seen: Set<string>;
  dirty: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Abort-aware sleep: resolves early (and clears its timer) when aborted. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Resolve when `signal` aborts (or immediately when it already did). */
function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

/**
 * Turn a wire item into the transport → runner contract, or `undefined` when
 * it has no usable id. Text is trimmed; events keep their typed payload.
 */
function toInboundMessage(
  raw: WecomKfMessage,
  fallbackOpenKfId: string,
  receivedAt: number,
): WecomKfInboundMessage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const msgid = typeof raw.msgid === 'string' ? raw.msgid.trim() : '';
  if (!msgid) return undefined;

  const rawOpenKfId = typeof raw.open_kfid === 'string' ? raw.open_kfid.trim() : '';
  const openKfId = rawOpenKfId || fallbackOpenKfId;
  const msgType = typeof raw.msgtype === 'string' ? raw.msgtype.trim() : '';
  const rawText =
    msgType === 'text' && raw.text && typeof raw.text === 'object'
      ? raw.text.content
      : undefined;
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  const event =
    msgType === 'event' && raw.event && typeof raw.event === 'object'
      ? raw.event
      : undefined;
  const externalUserId =
    typeof raw.external_userid === 'string' && raw.external_userid.trim() !== ''
      ? raw.external_userid.trim()
      : undefined;
  const sendTime =
    typeof raw.send_time === 'number' && Number.isFinite(raw.send_time)
      ? raw.send_time
      : undefined;
  const origin =
    typeof raw.origin === 'number' && Number.isFinite(raw.origin)
      ? raw.origin
      : undefined;

  return {
    msgid,
    openKfId,
    ...(externalUserId ? { externalUserId } : {}),
    receivedAt,
    ...(sendTime !== undefined ? { sendTime } : {}),
    ...(origin !== undefined ? { origin } : {}),
    msgType,
    text,
    ...(event ? { event } : {}),
    raw,
  };
}

/**
 * Inbound dispatch gate.
 *
 * WeCom reports each item's `origin`: 3 = the WeChat customer, 4 = system event
 * message, 5 = 接待人员 (human servicer) reply. Only customer messages may drive
 * an agent run — answering a servicer's own reply would talk to the customer on
 * a human's behalf, and echoing our own API sends could loop forever. Event
 * items always pass so welcome/recall handling stays possible; items without an
 * `origin` pass for compatibility with older servers.
 */
function isDispatchable(message: WecomKfInboundMessage): boolean {
  if (message.msgType === 'event') return true;
  return (
    message.origin === undefined || message.origin === WecomKfMsgOrigin.EXTERNAL_USER
  );
}

/**
 * Keep the in-memory dedupe set inside the persisted ring's window.
 *
 * A `Set` preserves insertion order and ids are appended in the same order as
 * the disk ring, so dropping the first entries mirrors what
 * {@link rememberWecomKfMsgId} drops from `seenMsgIds`. Without this bound the
 * set keeps one entry per delivered message for the process lifetime.
 */
function pruneSeenSet(state: AccountSyncState): void {
  while (state.seen.size > WECOM_KF_SYNC_SEEN_LIMIT) {
    const oldest = state.seen.values().next();
    if (oldest.done) return;
    state.seen.delete(oldest.value);
  }
}

/** Short id prefix for log correlation without dumping the whole identifier. */
function idPrefix(value: string): string {
  return value.length <= 8 ? value : `${value.slice(0, 8)}…`;
}

/**
 * Structural classification for clients that throw their own error class.
 * Returns `undefined` when the failure is retryable.
 */
function fatalCredentialError(error: unknown): WecomKfCredentialsInvalidError | undefined {
  if (error instanceof WecomKfApiError) {
    const code = error.errcode ?? '?';
    if (error.credentialInvalid) {
      return new WecomKfCredentialsInvalidError(`corp credential rejected (errcode=${code})`);
    }
    if (error.accountInvalid) {
      return new WecomKfCredentialsInvalidError(`kf account rejected (errcode=${code})`);
    }
    if (error.tokenInvalid) {
      // The client already forced a token refresh before surfacing this.
      return new WecomKfCredentialsInvalidError(
        `access token rejected after refresh (errcode=${code})`,
      );
    }
    return undefined;
  }

  if (!error || typeof error !== 'object') return undefined;
  const shape = error as {
    errcode?: unknown;
    tokenInvalid?: unknown;
    credentialInvalid?: unknown;
    accountInvalid?: unknown;
  };
  if (
    typeof shape.errcode !== 'number' &&
    shape.tokenInvalid !== true &&
    shape.credentialInvalid !== true &&
    shape.accountInvalid !== true
  ) {
    return undefined;
  }
  const code = typeof shape.errcode === 'number' ? shape.errcode : '?';
  if (shape.credentialInvalid === true) {
    return new WecomKfCredentialsInvalidError(`corp credential rejected (errcode=${code})`);
  }
  if (shape.accountInvalid === true) {
    return new WecomKfCredentialsInvalidError(`kf account rejected (errcode=${code})`);
  }
  if (shape.tokenInvalid === true) {
    return new WecomKfCredentialsInvalidError(
      `access token rejected after refresh (errcode=${code})`,
    );
  }
  return undefined;
}

/**
 * Bring a 微信客服 channel online.
 *
 * Resolves after the callback server is bound (or immediately in poll-only
 * mode). Throws when the configuration is unusable (missing callback
 * credentials, bad EncodingAESKey, port already in use); nothing is left
 * running in that case.
 */
export async function startWecomKfTransport(
  options: WecomKfTransportOptions,
): Promise<WecomKfTransport> {
  const { account } = options;
  const profileDir = typeof options.profileDir === 'string' ? options.profileDir.trim() : '';
  if (!profileDir) throw new Error('wecom-kf: profileDir is required');
  const mode = options.receive?.mode;
  if (mode !== 'callback' && mode !== 'poll' && mode !== 'both') {
    throw new Error(`wecom-kf: unknown receive mode: ${String(mode)}`);
  }
  const needsCallback = mode !== 'poll';
  const pollIntervalMs = Math.max(
    options.receive.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    MIN_POLL_INTERVAL_MS,
  );
  const retryDelayMs = Math.max(options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS, 0);
  const backoffMs = Math.max(options.backoffMs ?? DEFAULT_BACKOFF_MS, 0);

  const controller = new AbortController();
  const signal = controller.signal;

  /** Observability callbacks must never break delivery. */
  const report = (status: WecomKfTransportStatus, detail?: string): void => {
    try {
      options.onStatus?.(status, detail);
    } catch {
      // Swallow: a broken logger should not stop the channel.
    }
  };

  report('starting');
  log.info('wecom-kf', 'transport-starting', { mode });

  // 1) Configuration: callback mode needs Token + EncodingAESKey to verify and
  //    decrypt pushes. Failing here is a credential problem, not transient.
  const callbackAccount = account.callback;
  let crypto: WecomKfCallbackCrypto | undefined;
  if (needsCallback) {
    if (!callbackAccount) {
      const error = new WecomKfCredentialsInvalidError(
        'callback Token/EncodingAESKey are not configured',
      );
      report('credentials-invalid', error.message);
      log.fail('wecom-kf', error, { step: 'validate' });
      throw error;
    }
    try {
      crypto =
        options.crypto ??
        createWecomCallbackCrypto({
          token: callbackAccount.token,
          encodingAesKey: callbackAccount.encodingAesKey,
          corpId: account.corpId,
        });
    } catch (error) {
      const wrapped =
        error instanceof WecomKfCredentialsInvalidError
          ? error
          : new WecomKfCredentialsInvalidError(errorMessage(error));
      report('credentials-invalid', wrapped.message);
      log.fail('wecom-kf', wrapped, { step: 'callback-crypto' });
      throw wrapped;
    }
  }

  // 2) Server-API client (injectable for tests).
  let client: WecomKfClient;
  try {
    client = options.client ?? createWecomKfClient(account);
  } catch (error) {
    report('error', `wecom-kf: failed to create API client: ${errorMessage(error)}`);
    log.fail('wecom-kf', error, { step: 'create-client' });
    throw error;
  }

  // 3) State + drain machinery (declared before the callback server so its
  //    event handler can reference them).
  const states = new Map<string, AccountSyncState>();
  let queue: Promise<void> = Promise.resolve();
  let fatalError: Error | undefined;
  let callbackServer: WecomKfCallbackServer | undefined;
  let closingServer: Promise<void> | undefined;

  const loadState = async (openKfId: string): Promise<AccountSyncState> => {
    const existing = states.get(openKfId);
    if (existing) return existing;
    const persisted = await loadWecomKfSync(profileDir, openKfId);
    const state: AccountSyncState = {
      openKfId,
      cursor: persisted?.cursor ?? '',
      seenIds: persisted?.seenMsgIds ? [...persisted.seenMsgIds] : [],
      seen: new Set(persisted?.seenMsgIds ?? []),
      dirty: false,
    };
    states.set(openKfId, state);
    return state;
  };

  const persist = async (state: AccountSyncState): Promise<void> => {
    try {
      await saveWecomKfSync(profileDir, state.openKfId, {
        cursor: state.cursor,
        seenMsgIds: state.seenIds,
        updatedAt: Date.now(),
      });
      state.dirty = false;
    } catch (error) {
      // A failed cursor write must not kill inbound delivery; the next drain
      // (or stop()) retries. Worst case, a restart replays a page.
      log.fail('wecom-kf', error, { step: 'persist-sync' });
      report('error', `wecom-kf: failed to persist sync cursor: ${errorMessage(error)}`);
    }
  };

  const persistDirtyStates = async (): Promise<void> => {
    for (const state of states.values()) {
      if (state.dirty) await persist(state);
    }
  };

  const closeCallbackServer = (): Promise<void> => {
    if (!callbackServer) return Promise.resolve();
    closingServer ??= callbackServer.close().catch((error: unknown) => {
      log.warn('wecom-kf', 'callback-close-failed', { err: errorMessage(error) });
    });
    return closingServer;
  };

  const markFatal = (error: Error): void => {
    if (fatalError) return;
    fatalError = error;
    report('credentials-invalid', error.message);
    log.fail('wecom-kf', error, { step: 'fatal' });
    controller.abort();
    // Do not leave the callback listener up once the channel is dead.
    void closeCallbackServer();
  };

  /**
   * Pull every pending page for one KF account and dispatch it.
   *
   * The caller serialises these through {@link runDrain}; `token` (from a
   * callback event) is attached to every page of the loop — it lifts the rate
   * limit and makes the pull immediate, and is not consumed by the first page.
   */
  const drain = async (openKfId: string, token?: string): Promise<void> => {
    if (signal.aborted) return;
    const state = await loadState(openKfId);
    let pages = 0;

    for (;;) {
      if (signal.aborted) break;
      pages += 1;
      if (pages > MAX_SYNC_PAGES) {
        log.warn('wecom-kf', 'sync-page-limit', { pages: MAX_SYNC_PAGES });
        break;
      }

      const requestCursor = state.cursor;
      const request: WecomKfSyncMsgRequest = {
        ...(requestCursor ? { cursor: requestCursor } : {}),
        ...(token ? { token } : {}),
        open_kfid: openKfId,
        limit: SYNC_PAGE_LIMIT,
      };
      const response: WecomKfSyncMsgResponse = await client.syncMsg(request, { signal });
      if (signal.aborted) break;

      // The real client throws on non-zero errcode; this keeps a fake/older
      // client from being treated as a success.
      if (typeof response.errcode === 'number' && response.errcode !== 0) {
        throw new WecomKfApiError('syncMsg', {
          errcode: response.errcode,
          ...(response.errmsg !== undefined ? { errmsg: response.errmsg } : {}),
        });
      }

      const messages = Array.isArray(response.msg_list) ? response.msg_list : [];
      const receivedAt = Date.now();
      for (const raw of messages) {
        const inbound = toInboundMessage(raw, openKfId, receivedAt);
        if (!inbound) continue;
        if (state.seen.has(inbound.msgid)) continue;

        if (isDispatchable(inbound)) {
          try {
            await options.onMessage?.(inbound);
          } catch (error) {
            // A failing handler must not stop the drain or replay the message.
            log.fail('wecom-kf', error, { step: 'inbound-handler' });
            report('error', `wecom-kf: inbound handler failed: ${errorMessage(error)}`);
            if (options.durableInbound) throw error;
          }
        } else {
          // Servicer/system item: consume it silently (msgid only, no text).
          log.info('wecom-kf', 'inbound-origin-skipped', {
            msgid: inbound.msgid,
            origin: inbound.origin,
            msgType: inbound.msgType,
          });
        }

        // Both dispatched and skipped items are marked seen + persisted so no
        // later drain re-examines them.
        state.seen.add(inbound.msgid);
        rememberWecomKfMsgId(state.seenIds, inbound.msgid, WECOM_KF_SYNC_SEEN_LIMIT);
        pruneSeenSet(state);
        state.dirty = true;
      }

      const nextCursor =
        typeof response.next_cursor === 'string' ? response.next_cursor : '';
      const advanced = nextCursor !== '' && nextCursor !== requestCursor;
      if (advanced) {
        state.cursor = nextCursor;
        state.dirty = true;
      }

      const hasMore = Number(response.has_more ?? 0) !== 0;
      if (!hasMore) break;
      if (!advanced) {
        // `has_more` without a new cursor would spin forever.
        log.warn('wecom-kf', 'sync-no-progress', { pages });
        break;
      }
    }

    if (state.dirty) await persist(state);
  };

  /** Serialise drains so two sync calls never race on the cursor. */
  const runDrain = (openKfId: string, token?: string): Promise<void> => {
    const run = queue.then(() => drain(openKfId, token));
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const onCallbackEvent = (event: WecomKfCallbackEvent): void => {
    const callbackOpenKfId = event.openKfId.trim();
    if (callbackOpenKfId && callbackOpenKfId !== account.openKfId) {
      // The callback crypto binds the corp, not the KF account: a second
      // 客服账号 pointed at this bridge must not consume ours or reply from it.
      log.warn('wecom-kf', 'callback-open-kfid-mismatch', {
        expectedPrefix: idPrefix(account.openKfId),
        receivedPrefix: idPrefix(callbackOpenKfId),
      });
      return;
    }
    const openKfId = callbackOpenKfId || account.openKfId;
    runDrain(openKfId, event.token).catch((error: unknown) => {
      if (signal.aborted) return;
      const fatal = fatalCredentialError(error);
      if (fatal) {
        markFatal(fatal);
        return;
      }
      log.warn('wecom-kf', 'callback-sync-failed', { err: errorMessage(error) });
      report('error', `wecom-kf: callback sync failed: ${errorMessage(error)}`);
    });
  };

  // 4) Callback server (before reporting online, so a bind failure rolls back
  //    cleanly instead of leaving a `done` promise nobody observes).
  if (needsCallback && crypto) {
    try {
      callbackServer = await startWecomKfCallbackServer({
        host: options.receive.callback?.host ?? DEFAULT_WECOM_KF_CALLBACK_HOST,
        port: options.receive.callback?.port ?? DEFAULT_WECOM_KF_CALLBACK_PORT,
        path: options.receive.callback?.path ?? DEFAULT_WECOM_KF_CALLBACK_PATH,
        crypto,
        onEvent: onCallbackEvent,
      });
    } catch (error) {
      controller.abort();
      report('error', `wecom-kf: callback server failed to start: ${errorMessage(error)}`);
      log.fail('wecom-kf', error, { step: 'callback-listen' });
      throw error;
    }
    log.info('wecom-kf', 'callback-listening', {
      host: callbackServer.host,
      port: callbackServer.port,
      path: callbackServer.path,
    });
  }

  // 5) Poll loop (also runs in `both` mode as a safety net).
  const pollLoop = async (): Promise<void> => {
    let consecutiveFailures = 0;

    while (!signal.aborted) {
      try {
        await runDrain(account.openKfId);
        consecutiveFailures = 0;
        await sleep(pollIntervalMs, signal);
      } catch (error) {
        if (signal.aborted) break;

        const fatal = fatalCredentialError(error);
        if (fatal) {
          markFatal(fatal);
          break;
        }

        consecutiveFailures += 1;
        log.warn('wecom-kf', 'poll-sync-failed', {
          attempts: consecutiveFailures,
          err: errorMessage(error),
        });
        report(
          'error',
          `wecom-kf: sync_msg failed (${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}): ` +
            errorMessage(error),
        );
        const backingOff = consecutiveFailures >= MAX_CONSECUTIVE_FAILURES;
        if (backingOff) consecutiveFailures = 0;
        await sleep(backingOff ? backoffMs : retryDelayMs, signal);
      }
    }
  };

  const lifecycle = async (): Promise<void> => {
    report('online');
    log.info('wecom-kf', 'transport-online', { mode });
    if (mode === 'callback') {
      // Nothing to poll; the callback server drives drains. Hold until stopped.
      await waitForAbort(signal);
      return;
    }
    await pollLoop();
  };

  const done: Promise<void> = lifecycle().catch((error: unknown) => {
    if (!fatalError) {
      fatalError = error instanceof Error ? error : new Error(errorMessage(error));
      report('error', `wecom-kf: receive loop crashed: ${errorMessage(error)}`);
      log.fail('wecom-kf', error, { step: 'lifecycle' });
    }
  });

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;

    // 1) cancel in-flight requests, 2) close the listener, 3) wait for the
    // loops, 4) let queued drains finish aborting, 5) persist, 6) report.
    controller.abort();
    await closeCallbackServer();
    await done;
    await queue;
    await persistDirtyStates();
    log.info('wecom-kf', 'transport-stopped', { mode });
    report('stopped');

    // Surface a fatal stop (bad credentials) after all cleanup has run so the
    // owner of the lifecycle can decide to reconfigure.
    if (fatalError) throw fatalError;
  };

  return {
    account,
    client,
    ...(callbackServer
      ? { callbackUrl: callbackServer.url, callbackPort: callbackServer.port }
      : {}),
    done,
    get error(): Error | undefined {
      return fatalError;
    },
    stop,
  };
}
