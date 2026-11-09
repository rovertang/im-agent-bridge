import { join } from 'node:path';

/**
 * 微信客服 account shape shared by the protocol client, port and transport.
 *
 * The single source of truth for these values is the hand-editable channel
 * config file (`<profileDir>/wecom-kf/config.json`, see `config.ts`), which is
 * created 0600 because it carries the corp Secret and callback AES material.
 * This module only defines/normalises the shape so callers can pass a plain
 * account object around without importing the config loader.
 */

/** `<profileDir>/wecom-kf/` — channel state dir (config, cursor, owner). */
export function wecomKfStateDir(profileDir: string): string {
  return join(profileDir, 'wecom-kf');
}

/** Callback verification material configured in the WeCom admin console. */
export interface WecomKfCallbackCredentials {
  /** Callback Token (arbitrary string chosen when configuring the URL). */
  token: string;
  /** 43-character EncodingAESKey. */
  encodingAesKey: string;
}

/** Everything needed to talk to the 微信客服 server API as one KF account. */
export interface WecomKfAccount {
  /** 企业ID (corpid). */
  corpId: string;
  /** 客服账号ID, e.g. `kfc…` (from the 微信客服 link). */
  openKfId: string;
  /** 微信客服 Secret. Never log or serialise this. */
  secret: string;
  /** Present when the callback receive mode is configured. */
  callback?: WecomKfCallbackCredentials;
  /** API origin override; defaults to https://qyapi.weixin.qq.com. */
  baseUrl?: string;
  /** ISO timestamp of the last credential write (diagnostics only). */
  savedAt?: string;
}

/** Validate a parsed account object; returns it narrowed or `undefined`. */
export function normalizeWecomKfAccount(input: unknown): WecomKfAccount | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const raw = input as {
    corpId?: unknown;
    openKfId?: unknown;
    secret?: unknown;
    callback?: unknown;
    baseUrl?: unknown;
    savedAt?: unknown;
  };
  const corpId = typeof raw.corpId === 'string' ? raw.corpId.trim() : '';
  const openKfId = typeof raw.openKfId === 'string' ? raw.openKfId.trim() : '';
  const secret = typeof raw.secret === 'string' ? raw.secret.trim() : '';
  if (!corpId || !openKfId || !secret) return undefined;

  let callback: WecomKfCallbackCredentials | undefined;
  if (raw.callback && typeof raw.callback === 'object') {
    const cb = raw.callback as { token?: unknown; encodingAesKey?: unknown };
    const token = typeof cb.token === 'string' ? cb.token.trim() : '';
    const encodingAesKey =
      typeof cb.encodingAesKey === 'string' ? cb.encodingAesKey.trim() : '';
    if (token && encodingAesKey) callback = { token, encodingAesKey };
  }

  const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : '';
  return {
    corpId,
    openKfId,
    secret,
    ...(callback ? { callback } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(typeof raw.savedAt === 'string' ? { savedAt: raw.savedAt } : {}),
  };
}
