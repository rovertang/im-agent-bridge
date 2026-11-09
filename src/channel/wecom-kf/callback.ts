/**
 * 微信客服 callback (接收消息服务器) HTTP endpoint.
 *
 * WeCom Kefu pushes a *notification* to this URL whenever a customer sends a
 * message; the notification itself only carries a short-lived sync `Token` and
 * the `OpenKfId`. The actual messages are then pulled from `kf/sync_msg` by the
 * transport (see `transport.ts`). This module owns only the HTTP handshake:
 *
 *  - `GET  <path>?msg_signature&timestamp&nonce&echostr`
 *    URL verification: check the signature, decrypt `echostr`, echo plaintext.
 *  - `POST <path>?msg_signature&timestamp&nonce` with an XML body holding
 *    `<Encrypt>`: verify the signature, decrypt, parse the flat record and, for
 *    `Event === "kf_msg_or_event"`, hand `{ token, openKfId }` to `onEvent`.
 *
 * Constraints:
 *  - WeCom retries when the response takes longer than ~5 s, so the handler
 *    acknowledges with `success` immediately after the (synchronous) crypto
 *    checks; `onEvent` is dispatched without blocking the response.
 *  - Signature/decryption failures answer `403` and are logged without any
 *    secret or payload material.
 *  - The body is size-capped and read with a timeout so a hung peer cannot pin
 *    a request forever.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { log } from '../../core/logger';
import type { WecomKfCallbackCrypto } from './protocol/crypto';

/** Default bind host: localhost only; put a reverse proxy in front for TLS. */
export const DEFAULT_WECOM_KF_CALLBACK_HOST = '127.0.0.1';
/** Default bind port (WeCom requires 80/443 for the public URL, proxied). */
export const DEFAULT_WECOM_KF_CALLBACK_PORT = 8787;
/** Default callback path configured in the WeCom console. */
export const DEFAULT_WECOM_KF_CALLBACK_PATH = '/wecom-kf/callback';
/** Encrypted callback notifications are tiny; 64 KiB is a generous ceiling. */
export const DEFAULT_WECOM_KF_CALLBACK_MAX_BODY_BYTES = 64 * 1024;
/** A peer that does not finish sending the body within this window is dropped. */
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;

/** Event pushed by WeCom when one or more messages are pending for a KF account. */
export const WECOM_KF_MSG_OR_EVENT = 'kf_msg_or_event';

/** `kf_msg_or_event` payload handed to the transport. */
export interface WecomKfCallbackEvent {
  /** Short-lived `sync_msg` token from the callback body (10 min validity). */
  token: string;
  /** KF account the notification belongs to (`<OpenKfId>`). */
  openKfId: string;
  /** Epoch ms at which this server accepted the callback. */
  receivedAt: number;
}

/** Options for {@link startWecomKfCallbackServer}. */
export interface WecomKfCallbackServerOptions {
  /** Bind host; defaults to {@link DEFAULT_WECOM_KF_CALLBACK_HOST}. */
  host?: string;
  /** Bind port; `0` picks a free port (tests). Defaults to 8787. */
  port?: number;
  /** Callback path; defaults to {@link DEFAULT_WECOM_KF_CALLBACK_PATH}. */
  path?: string;
  /** Callback crypto for one KF account (see `protocol/crypto.ts`). */
  crypto: WecomKfCallbackCrypto;
  /**
   * Notification sink. Called after the request has been authenticated; the
   * returned promise (if any) is tracked so `close()` can wait for it, but it
   * never delays the `success` acknowledgement.
   */
  onEvent?: (event: WecomKfCallbackEvent) => void | Promise<void>;
  /** Test seam: request body size cap (default 64 KiB). */
  maxBodyBytes?: number;
  /** Test seam: time allowed to read a request body (default 5 s). */
  requestTimeoutMs?: number;
}

/** A bound callback server. */
export interface WecomKfCallbackServer {
  readonly host: string;
  readonly port: number;
  readonly path: string;
  /** Full callback URL (without query string). */
  readonly url: string;
  /** Stop accepting requests and wait for in-flight event handlers. */
  close(): Promise<void>;
}

/** Extra HTTP status carried by an internal body-read failure. */
class CallbackBodyError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'CallbackBodyError';
    this.status = status;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Parse a WeCom callback XML body into a flat `tag → text` record.
 *
 * Handles the two shapes WeCom uses: a flat `<xml><Tag><![CDATA[value]]></Tag>…`
 * document, and the same document without the outer `<xml>` wrapper. Values are
 * CDATA-unwrapped and entity-decoded; repeated tags keep the last value.
 */
export function parseWecomXml(xml: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof xml !== 'string' || xml.trim() === '') return out;
  const source = xml.trim();
  const inner =
    /^<xml(?:\s[^>]*)?>([\s\S]*)<\/xml>$/i.exec(source)?.[1] ?? source;
  const tagRe = /<([A-Za-z_][\w.-]*)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(inner)) !== null) {
    const tag = match[1];
    const rawBody = match[2];
    if (tag === undefined || rawBody === undefined) continue;
    const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(rawBody);
    out[tag] = cdata ? (cdata[1] ?? '') : decodeXmlEntities(rawBody.trim());
  }
  return out;
}

/** Decode the five predefined XML entities plus numeric character references. */
function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (entity, body: string) => {
    switch (body) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default:
        break;
    }
    const isHex = body[1] === 'x' || body[1] === 'X';
    const codePoint = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
    return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
      ? String.fromCodePoint(codePoint)
      : entity;
  });
}

/**
 * Read a request body as UTF-8 text with a byte cap and an overall deadline.
 *
 * Oversized bodies reject with `413` and are drained without buffering; a peer
 * that stalls rejects with `408`.
 */
function readRequestBody(
  req: IncomingMessage,
  maxBodyBytes: number,
  timeoutMs: number,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const settle = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (error) reject(error);
      else resolve(Buffer.concat(chunks).toString('utf8'));
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        // Keep listening (so the socket drains) but stop waiting for the peer.
        settle(new CallbackBodyError('request body timed out', 408));
      }, timeoutMs);
    }

    req.on('data', (chunk: Buffer) => {
      if (settled) {
        // Already answered: keep draining instead of buffering.
        return;
      }
      size += chunk.length;
      if (size > maxBodyBytes) {
        settle(new CallbackBodyError('request body too large', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => settle());
    req.on('error', (error) => settle(error));
    req.on('aborted', () => settle(new CallbackBodyError('request aborted', 400)));
  });
}

/** Send a plain-text response unless the response has already been written. */
function sendText(
  res: ServerResponse,
  status: number,
  body: string,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end();
    return;
  }
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body, 'utf8'),
    ...extraHeaders,
  });
  res.end(body);
}

/** Extract the signed `encrypt` field from a raw callback body. */
function extractEncrypt(body: string): string {
  const parsed = parseWecomXml(body);
  return (parsed.Encrypt ?? parsed.encrypt ?? '').trim();
}

/**
 * Bind the callback endpoint and start serving.
 *
 * Rejects (instead of returning a half-started server) when the port cannot be
 * bound; the caller can safely retry or surface the error.
 */
export async function startWecomKfCallbackServer(
  options: WecomKfCallbackServerOptions,
): Promise<WecomKfCallbackServer> {
  const host = options.host?.trim() || DEFAULT_WECOM_KF_CALLBACK_HOST;
  const port = options.port ?? DEFAULT_WECOM_KF_CALLBACK_PORT;
  const path = options.path?.trim() || DEFAULT_WECOM_KF_CALLBACK_PATH;
  const maxBodyBytes = Math.max(
    options.maxBodyBytes ?? DEFAULT_WECOM_KF_CALLBACK_MAX_BODY_BYTES,
    1,
  );
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const { crypto } = options;

  /** In-flight `onEvent` promises, awaited by `close()`. */
  const pending = new Set<Promise<void>>();

  const dispatch = (event: WecomKfCallbackEvent): void => {
    if (!options.onEvent) return;
    // Call synchronously so a synchronous handler runs before the response is
    // written, but never await it: WeCom needs `success` within ~5 s.
    let running: Promise<void>;
    try {
      running = Promise.resolve(options.onEvent(event));
    } catch (error) {
      log.fail('wecom-kf', error, { step: 'callback-event-handler' });
      return;
    }
    const tracked = running.catch((error: unknown) => {
      log.fail('wecom-kf', error, { step: 'callback-event-handler' });
    });
    pending.add(tracked);
    void tracked.finally(() => pending.delete(tracked));
  };

  const handleGet = (url: URL, res: ServerResponse): void => {
    const signature =
      url.searchParams.get('msg_signature') ?? url.searchParams.get('signature') ?? '';
    const timestamp = url.searchParams.get('timestamp') ?? '';
    const nonce = url.searchParams.get('nonce') ?? '';
    const echostr = url.searchParams.get('echostr') ?? '';
    if (!signature || !timestamp || !nonce || !echostr) {
      sendText(res, 400, 'bad request');
      return;
    }
    if (!crypto.verifySignature(signature, timestamp, nonce, echostr)) {
      log.warn('wecom-kf', 'callback-signature-invalid', { method: 'GET' });
      sendText(res, 403, 'forbidden');
      return;
    }
    let plain: string;
    try {
      plain = crypto.decrypt(echostr);
    } catch (error) {
      log.warn('wecom-kf', 'callback-decrypt-failed', {
        method: 'GET',
        err: errorMessage(error),
      });
      sendText(res, 403, 'forbidden');
      return;
    }
    sendText(res, 200, plain);
  };

  const handlePost = async (
    req: IncomingMessage,
    url: URL,
    res: ServerResponse,
  ): Promise<void> => {
    let body: string;
    try {
      body = await readRequestBody(req, maxBodyBytes, requestTimeoutMs);
    } catch (error) {
      const status = error instanceof CallbackBodyError ? error.status : 400;
      log.warn('wecom-kf', 'callback-body-read-failed', { status, err: errorMessage(error) });
      sendText(res, status, status === 413 ? 'payload too large' : 'bad request', {
        connection: 'close',
      });
      return;
    }

    const signature =
      url.searchParams.get('msg_signature') ?? url.searchParams.get('signature') ?? '';
    const timestamp = url.searchParams.get('timestamp') ?? '';
    const nonce = url.searchParams.get('nonce') ?? '';
    const encrypt = extractEncrypt(body);
    if (!signature || !timestamp || !nonce || !encrypt) {
      log.warn('wecom-kf', 'callback-bad-request', {
        hasSignature: signature !== '',
        hasEncrypt: encrypt !== '',
      });
      sendText(res, 403, 'forbidden');
      return;
    }
    if (!crypto.verifySignature(signature, timestamp, nonce, encrypt)) {
      log.warn('wecom-kf', 'callback-signature-invalid', { method: 'POST' });
      sendText(res, 403, 'forbidden');
      return;
    }

    let plaintext: string;
    try {
      plaintext = crypto.decrypt(encrypt);
    } catch (error) {
      log.warn('wecom-kf', 'callback-decrypt-failed', {
        method: 'POST',
        err: errorMessage(error),
      });
      sendText(res, 403, 'forbidden');
      return;
    }

    const message = parseWecomXml(plaintext);
    if (message.Event === WECOM_KF_MSG_OR_EVENT) {
      const token = (message.Token ?? '').trim();
      const openKfId = (message.OpenKfId ?? '').trim();
      if (token && openKfId) {
        dispatch({ token, openKfId, receivedAt: Date.now() });
      } else {
        // Acknowledge anyway: a malformed notification is not worth a retry
        // storm, and the next one will carry a usable sync token.
        log.warn('wecom-kf', 'callback-event-incomplete', {
          hasToken: token !== '',
          hasOpenKfId: openKfId !== '',
        });
      }
    }
    sendText(res, 200, 'success');
  };

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== path) {
      sendText(res, 404, 'not found');
      return;
    }
    switch (req.method) {
      case 'GET':
      case 'HEAD':
        handleGet(url, res);
        return;
      case 'POST':
        await handlePost(req, url, res);
        return;
      default:
        sendText(res, 405, 'method not allowed', { allow: 'GET, POST' });
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      log.fail('wecom-kf', error, { step: 'callback-request' });
      sendText(res, 500, 'internal error');
    });
  });

  const boundPort = await new Promise<number>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve((server.address() as AddressInfo).port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    // Wait for event handlers first: they belong to requests already answered.
    await Promise.allSettled([...pending]);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  return {
    host,
    port: boundPort,
    path,
    url: `http://${host}:${boundPort}${path}`,
    close,
  };
}
