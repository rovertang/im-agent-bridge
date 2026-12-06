/**
 * Hand-editable 微信客服 channel configuration.
 *
 * The whole channel — 企业ID, 客服账号ID, API Secret, callback URL/Token/
 * EncodingAESKey, allow-list and welcome text — lives in ONE JSON file under
 * the profile state dir:
 *
 *   ~/.lark-channel/profiles/<profile>/wecom-kf/config.json   (mode 0600)
 *
 * Rationale: the operator asked for a file they can fill in themselves instead
 * of a long interactive wizard, and all of these values are channel-local.
 * The file contains secrets, so it is created 0600 and is never copied into
 * `config.json`, logs, test fixtures or docs.
 *
 * The bridge does not talk to the WeCom admin console: after editing this file
 * the operator must also paste the same callback URL / Token / EncodingAESKey
 * into 企业微信 → 应用管理 → 微信客服 → 接收消息服务器配置.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { writeFileAtomic } from '../../platform/atomic-write';
import { normalizeWecomKfAccount, type WecomKfAccount } from './credentials';

/** Local listen defaults for the callback HTTP server. */
export const WECOM_KF_DEFAULT_CALLBACK_HOST = '127.0.0.1';
export const WECOM_KF_DEFAULT_CALLBACK_PORT = 8787;
export const WECOM_KF_DEFAULT_CALLBACK_PATH = '/wecom-kf/callback';
/** WeCom caps the callback Token at 32 chars; 16+ is recommended. */
export const WECOM_KF_TOKEN_MIN_LENGTH = 3;
export const WECOM_KF_TOKEN_MAX_LENGTH = 32;
/** EncodingAESKey is exactly 43 base64url characters. */
export const WECOM_KF_AES_KEY_LENGTH = 43;
/** Safety poll interval range, in ms. */
export const WECOM_KF_MIN_POLL_INTERVAL_MS = 1_000;
export const WECOM_KF_DEFAULT_POLL_INTERVAL_MS = 3_000;

export type WecomKfReceiveMode = 'callback' | 'poll' | 'both';

/** Callback endpoint + verification material as configured in WeCom. */
export interface WecomKfCallbackConfig {
  /** Local bind host for the bridge's HTTP server. */
  host: string;
  /** Local bind port; Caddy/tunnel forwards the public HTTPS URL here. */
  port: number;
  /** URL path; must match the path part of the public callback URL. */
  path: string;
  /** Public URL entered in the WeCom console (informational for diagnostics). */
  publicUrl?: string;
  /** Callback Token configured in the WeCom console. */
  token: string;
  /** Callback EncodingAESKey configured in the WeCom console. */
  encodingAesKey: string;
}

/** Full 微信客服 channel configuration (the shape of `wecom-kf/config.json`). */
export interface WecomKfChannelConfig {
  /** 企业ID (corpid). */
  corpId: string;
  /** 客服账号ID (`open_kfid`). */
  openKfId: string;
  /** 微信客服 Secret (never log it). */
  secret: string;
  /** API origin override; defaults to https://qyapi.weixin.qq.com. */
  baseUrl?: string;
  receive: {
    mode: WecomKfReceiveMode;
    callback?: WecomKfCallbackConfig;
    pollIntervalMs: number;
  };
  /** `external_userid` bound as the profile owner. */
  ownerId?: string;
  /** Public customer service opts in to all senders; absent = restricted. */
  accessMode?: 'restricted' | 'public';
  /** Allow-listed `external_userid`s (fail-closed by default). */
  allowedUsers: string[];
  /**
   * Opt-in bootstrap: bind the first inbound sender as owner when neither
   * `ownerId` nor `allowedUsers` is configured. **Defaults to false** because a
   * 微信客服 link is public and this bridge can execute code on the host; only
   * enable it for a supervised first run, and turn it off afterwards.
   */
  bindFirstUserAsOwner: boolean;
  /** 客服欢迎语 for the `enter_session` event. */
  welcomeText?: string;
  /** Emit "still running" progress messages (costs the 5-message quota). */
  showProgress: boolean;
}

/** `<profileDir>/wecom-kf/config.json`. */
export function wecomKfChannelConfigPath(profileDir: string): string {
  return join(profileDir, 'wecom-kf', 'config.json');
}

/**
 * Generate callback verification material.
 *
 * WeCom's console rejects characters outside `[A-Za-z0-9]`, while the AES key
 * itself must still decode from base64; a plain `base64` 43-char string can
 * contain `+`/`/`, so we resample until the text is alphanumeric (expected
 * ~1 try in 4). The Token is generated as hex for the same reason.
 */
export function generateWecomKfCallbackSecrets(): {
  token: string;
  encodingAesKey: string;
} {
  for (;;) {
    const candidate = randomBytes(32).toString('base64').replace(/=+$/, '');
    if (/^[A-Za-z0-9]{43}$/.test(candidate)) {
      return {
        // Hex keeps the Token alphanumeric too (the console rejects `+`/`/`),
        // and 24 chars stays under WeCom's 32-char Token limit.
        token: randomBytes(12).toString('hex'),
        encodingAesKey: candidate,
      };
    }
  }
}

/**
 * Default config skeleton, used by `lark-channel-bridge kf config` and by
 * profile creation. Every secret-ish field is intentionally empty.
 */
export function createWecomKfConfigTemplate(
  overrides: Partial<WecomKfChannelConfig> = {},
): WecomKfChannelConfig {
  return {
    corpId: '',
    openKfId: '',
    secret: '',
    receive: {
      mode: 'callback',
      callback: {
        host: WECOM_KF_DEFAULT_CALLBACK_HOST,
        port: WECOM_KF_DEFAULT_CALLBACK_PORT,
        path: WECOM_KF_DEFAULT_CALLBACK_PATH,
        token: '',
        encodingAesKey: '',
      },
      pollIntervalMs: WECOM_KF_DEFAULT_POLL_INTERVAL_MS,
    },
    allowedUsers: [],
    accessMode: 'restricted',
    // Fail-closed by default: a KF link can be opened by anyone, and this bot
    // runs commands on the host. Opt in explicitly for a first-run smoke test.
    bindFirstUserAsOwner: false,
    welcomeText:
      '你好，我是 AI 助手，直接发送消息即可对话（发送 /help 查看命令）。',
    showProgress: false,
    ...overrides,
    // Nested objects need explicit merges so a partial override never drops
    // the receive/callback defaults.
    ...(overrides.receive
      ? {
          receive: {
            ...createReceiveDefaults(),
            ...overrides.receive,
            ...(overrides.receive.callback
              ? { callback: { ...createCallbackDefaults(), ...overrides.receive.callback } }
              : {}),
          },
        }
      : {}),
  };
}

function createCallbackDefaults(): WecomKfCallbackConfig {
  return {
    host: WECOM_KF_DEFAULT_CALLBACK_HOST,
    port: WECOM_KF_DEFAULT_CALLBACK_PORT,
    path: WECOM_KF_DEFAULT_CALLBACK_PATH,
    token: '',
    encodingAesKey: '',
  };
}

function createReceiveDefaults(): WecomKfChannelConfig['receive'] {
  return {
    mode: 'callback',
    callback: createCallbackDefaults(),
    pollIntervalMs: WECOM_KF_DEFAULT_POLL_INTERVAL_MS,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringOr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : fallback;
}

/**
 * Normalise a parsed `wecom-kf/config.json`.
 *
 * Lenient on missing optional fields (the operator may fill them later); the
 * required/secret fields are validated by {@link validateWecomKfChannelConfig}
 * so `kf config` can show one consolidated problem list.
 */
export function normalizeWecomKfChannelConfig(input: unknown): WecomKfChannelConfig {
  const raw = asRecord(input) ?? {};
  const receiveRaw = asRecord(raw.receive) ?? {};
  const callbackRaw = asRecord(receiveRaw.callback) ?? {};
  const mode: WecomKfReceiveMode =
    receiveRaw.mode === 'poll' || receiveRaw.mode === 'both' ? receiveRaw.mode : 'callback';
  const pollIntervalRaw = Number(receiveRaw.pollIntervalMs);
  const pollIntervalMs = Number.isFinite(pollIntervalRaw)
    ? Math.max(WECOM_KF_MIN_POLL_INTERVAL_MS, Math.floor(pollIntervalRaw))
    : WECOM_KF_DEFAULT_POLL_INTERVAL_MS;

  const callback: WecomKfCallbackConfig = {
    host: stringOr(callbackRaw.host, WECOM_KF_DEFAULT_CALLBACK_HOST),
    port: normalizePort(callbackRaw.port, WECOM_KF_DEFAULT_CALLBACK_PORT),
    path: normalizePath(stringOr(callbackRaw.path, WECOM_KF_DEFAULT_CALLBACK_PATH)),
    token: stringOr(callbackRaw.token),
    encodingAesKey: stringOr(callbackRaw.encodingAesKey),
    ...(stringOr(callbackRaw.publicUrl) ? { publicUrl: stringOr(callbackRaw.publicUrl) } : {}),
  };

  const baseUrl = stringOr(raw.baseUrl);
  const welcomeText = typeof raw.welcomeText === 'string' ? raw.welcomeText : undefined;
  const ownerId = stringOr(raw.ownerId);

  return {
    corpId: stringOr(raw.corpId),
    openKfId: stringOr(raw.openKfId),
    secret: typeof raw.secret === 'string' ? raw.secret.trim() : '',
    ...(baseUrl ? { baseUrl } : {}),
    receive: { mode, callback, pollIntervalMs },
    ...(ownerId ? { ownerId } : {}),
    accessMode: raw.accessMode === 'public' ? 'public' : 'restricted',
    allowedUsers: Array.isArray(raw.allowedUsers)
      ? raw.allowedUsers
          .filter((entry): entry is string => typeof entry === 'string')
          .map((entry) => entry.trim())
          .filter((entry) => entry !== '')
      : [],
    bindFirstUserAsOwner: raw.bindFirstUserAsOwner === true,
    ...(welcomeText !== undefined ? { welcomeText } : {}),
    showProgress: raw.showProgress === true,
  };
}

function normalizePort(value: unknown, fallback: number): number {
  const port = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(port)) return fallback;
  const int = Math.floor(port);
  if (int === 0) return 0; // 0 = ephemeral port, useful for tests
  return int >= 1 && int <= 65_535 ? int : fallback;
}

function normalizePath(value: string): string {
  const path = value.trim();
  if (!path) return WECOM_KF_DEFAULT_CALLBACK_PATH;
  return path.startsWith('/') ? path : `/${path}`;
}

/** Read and normalise the channel config; `undefined` when the file is absent. */
export async function loadWecomKfChannelConfig(
  profileDir: string,
): Promise<WecomKfChannelConfig | undefined> {
  try {
    const raw = JSON.parse(
      await readFile(wecomKfChannelConfigPath(profileDir), 'utf8'),
    ) as unknown;
    return normalizeWecomKfChannelConfig(raw);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(
      `无法读取微信客服配置文件 ${wecomKfChannelConfigPath(profileDir)}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Write the channel config atomically (0600). */
export async function saveWecomKfChannelConfig(
  profileDir: string,
  config: WecomKfChannelConfig,
): Promise<void> {
  const file = wecomKfChannelConfigPath(profileDir);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(file, `${JSON.stringify(toStoredConfig(config), null, 2)}\n`, {
    mode: 0o600,
  });
}

/** Drop empty optional fields so a hand-edited file stays readable. */
function toStoredConfig(config: WecomKfChannelConfig): Record<string, unknown> {
  const callback = {
    host: config.receive.callback?.host,
    port: config.receive.callback?.port,
    path: config.receive.callback?.path,
    ...(config.receive.callback?.publicUrl
      ? { publicUrl: config.receive.callback.publicUrl }
      : {}),
    token: config.receive.callback?.token,
    encodingAesKey: config.receive.callback?.encodingAesKey,
  };
  return {
    corpId: config.corpId,
    openKfId: config.openKfId,
    secret: config.secret,
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    receive: {
      mode: config.receive.mode,
      ...(config.receive.mode === 'poll' ? {} : { callback }),
      pollIntervalMs: config.receive.pollIntervalMs,
    },
    ...(config.ownerId ? { ownerId: config.ownerId } : {}),
    allowedUsers: config.allowedUsers,
    accessMode: config.accessMode ?? 'restricted',
    bindFirstUserAsOwner: config.bindFirstUserAsOwner,
    ...(config.welcomeText !== undefined ? { welcomeText: config.welcomeText } : {}),
    showProgress: config.showProgress,
  };
}

/**
 * Validate the config for `run`/`start`/`preflight`.
 *
 * Returns Chinese, operator-facing problems; empty array = ready to run.
 */
export function validateWecomKfChannelConfig(config: WecomKfChannelConfig | undefined): string[] {
  if (!config) {
    return [
      '还没有微信客服配置：请先运行 `lark-channel-bridge kf config --profile <profile>` 生成配置模板，' +
        '然后填写 ~/.lark-channel/profiles/<profile>/wecom-kf/config.json。',
    ];
  }
  const problems: string[] = [];
  if (!config.corpId) problems.push('缺少 corpId（企业ID）。');
  if (!config.openKfId) {
    problems.push(
      '缺少 openKfId（客服账号ID，一般是 wk 开头；链接里的 kfc… 是链接ID，不是 open_kfid，' +
        '用 kf/account/list 获取）。',
    );
  }
  if (!config.secret) problems.push('缺少 secret（微信客服 Secret）。');

  const needsCallback = config.receive.mode === 'callback' || config.receive.mode === 'both';
  if (needsCallback) {
    const callback = config.receive.callback;
    if (!callback) {
      problems.push('receive.mode 为 callback/both，但缺少 receive.callback 配置块。');
    } else {
      if (!callback.token) problems.push('缺少回调 Token（需与企微后台填写的一致）。');
      else if (
        callback.token.length < WECOM_KF_TOKEN_MIN_LENGTH ||
        callback.token.length > WECOM_KF_TOKEN_MAX_LENGTH
      ) {
        problems.push(
          `回调 Token 长度应为 ${WECOM_KF_TOKEN_MIN_LENGTH}-${WECOM_KF_TOKEN_MAX_LENGTH} 个字符。`,
        );
      }
      if (!callback.encodingAesKey) {
        problems.push('缺少 EncodingAESKey（需与企微后台填写的一致，43 位）。');
      } else if (callback.encodingAesKey.length !== WECOM_KF_AES_KEY_LENGTH) {
        problems.push(`EncodingAESKey 应为 ${WECOM_KF_AES_KEY_LENGTH} 个字符。`);
      }
    }
  }
  return problems;
}

/**
 * Project the channel config onto the runtime account shape used by the
 * protocol client / port / transport.
 */
export function toWecomKfAccount(config: WecomKfChannelConfig): WecomKfAccount {
  const account = normalizeWecomKfAccount({
    corpId: config.corpId,
    openKfId: config.openKfId,
    secret: config.secret,
    ...(config.receive.callback
      ? {
          callback: {
            token: config.receive.callback.token,
            encodingAesKey: config.receive.callback.encodingAesKey,
          },
        }
      : {}),
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
  });
  if (!account) {
    throw new Error(
      '微信客服配置不完整（corpId/openKfId/secret 至少有一个为空），请检查 wecom-kf/config.json。',
    );
  }
  return account;
}
