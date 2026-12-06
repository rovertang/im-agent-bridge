/**
 * `lark-channel-bridge kf` — 微信客服 (WeCom Kefu) channel commands.
 *
 * The channel is configured by ONE hand-editable JSON file
 * (`<profileDir>/wecom-kf/config.json`, 0600). `kf config` creates that file
 * from a template and prints the exact values to paste into the WeCom admin
 * console; every field can also be patched with a flag, so scripted setups do
 * not need the interactive wizard.
 */
import {
  createWecomKfConfigTemplate,
  generateWecomKfCallbackSecrets,
  loadWecomKfChannelConfig,
  normalizeWecomKfChannelConfig,
  saveWecomKfChannelConfig,
  toWecomKfAccount,
  validateWecomKfChannelConfig,
  wecomKfChannelConfigPath,
  WECOM_KF_DEFAULT_CALLBACK_PATH,
  WECOM_KF_DEFAULT_CALLBACK_PORT,
  type WecomKfChannelConfig,
  type WecomKfReceiveMode,
} from '../../channel/wecom-kf/config';
import {
  DEFAULT_WECOM_KF_CALLBACK_HOST,
  DEFAULT_WECOM_KF_CALLBACK_PATH,
  DEFAULT_WECOM_KF_CALLBACK_PORT,
  startWecomKfCallbackServer,
} from '../../channel/wecom-kf/callback';
import { createWecomKfChannelPort } from '../../channel/wecom-kf/port';
import { createWecomCallbackCrypto } from '../../channel/wecom-kf/protocol/crypto';
import { createWecomKfClient } from '../../channel/wecom-kf/protocol/api';
import { profileChannelKind } from '../../config/profile-schema';
import { resolveProfileRuntime } from '../../runtime/profile-runtime';

export interface KfCommandOptions {
  config?: string;
  profile?: string;
}

export interface KfConfigOptions extends KfCommandOptions {
  reset?: boolean;
  corpId?: string;
  openKfId?: string;
  secret?: string;
  baseUrl?: string;
  mode?: string;
  callbackHost?: string;
  callbackPort?: string;
  callbackPath?: string;
  callbackPublicUrl?: string;
  callbackToken?: string;
  encodingAesKey?: string;
  ownerId?: string;
  accessMode?: string;
  allowUser?: string[];
  /** Opt-in: bind the first sender as owner (absent = keep the config value). */
  bindFirstUser?: boolean;
  welcomeText?: string;
  showProgress?: boolean;
}

export interface KfSendOptions extends KfCommandOptions {
  to: string;
  text: string;
}

export interface KfSyncOptions extends KfCommandOptions {
  limit?: string;
}

export interface KfCheckOptions extends KfCommandOptions {}

export interface KfCallbackOptions extends KfCommandOptions {}

async function requireKfRuntime(opts: KfCommandOptions) {
  const runtime = await resolveProfileRuntime({
    ...(opts.config ? { config: opts.config } : {}),
    ...(opts.profile ? { profile: opts.profile } : {}),
    allowBootstrap: false,
  });
  if (profileChannelKind(runtime.profileConfig) !== 'wecom-kf') {
    throw new Error(
      `profile「${runtime.profile}」不是微信客服渠道：` +
        `请先运行 \`lark-channel-bridge profile create <name> --channel wecom-kf\`。`,
    );
  }
  return runtime;
}

function parsePositiveInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`不是合法的数字: ${value}`);
  }
  return Math.floor(parsed);
}

function parseMode(value: string | undefined): WecomKfReceiveMode | undefined {
  if (value === undefined) return undefined;
  if (value === 'callback' || value === 'poll' || value === 'both') return value;
  throw new Error(`receive.mode 只能是 callback / poll / both: ${value}`);
}

function parseAccessMode(value: string | undefined): WecomKfChannelConfig['accessMode'] {
  if (value === undefined || value === 'restricted' || value === 'public') return value;
  throw new Error('accessMode 只能是 restricted / public');
}

/** Mask a secret for terminal output: keep only its length. */
function maskSecret(value: string): string {
  if (!value) return '(未填写)';
  return `已填写（${value.length} 位）`;
}

/**
 * `kf config`: create/patch the channel config file.
 *
 * With no patch flags it only creates the template (never overwrites) and
 * prints fill-in instructions, which matches the preferred manual workflow.
 */
export async function runKfConfig(opts: KfConfigOptions = {}): Promise<void> {
  const runtime = await requireKfRuntime(opts);
  const profileDir = runtime.appPaths.profileDir;
  const file = wecomKfChannelConfigPath(profileDir);

  const existing = opts.reset ? undefined : await loadWecomKfChannelConfig(profileDir);
  const base = existing ?? createWecomKfConfigTemplate();
  // Fill callback credentials when they are still empty: the operator only has
  // to copy them into the WeCom console (no hand-rolled AES key in the right
  // 43-alphanumeric shape).
  const generated =
    (opts.callbackToken === undefined && !base.receive.callback?.token) ||
    (opts.encodingAesKey === undefined && !base.receive.callback?.encodingAesKey)
      ? generateWecomKfCallbackSecrets()
      : undefined;
  const patch: WecomKfChannelConfig = normalizeWecomKfChannelConfig({
    ...base,
    receive: {
      ...base.receive,
      mode: parseMode(opts.mode) ?? base.receive.mode,
      pollIntervalMs: base.receive.pollIntervalMs,
      callback: {
        ...(base.receive.callback ?? {}),
        ...(opts.callbackHost !== undefined ? { host: opts.callbackHost } : {}),
        ...(opts.callbackPort !== undefined
          ? { port: parsePositiveInt(opts.callbackPort) }
          : {}),
        ...(opts.callbackPath !== undefined ? { path: opts.callbackPath } : {}),
        ...(opts.callbackPublicUrl !== undefined
          ? { publicUrl: opts.callbackPublicUrl }
          : {}),
        ...(opts.callbackToken !== undefined
          ? { token: opts.callbackToken }
          : generated
            ? { token: generated.token }
            : {}),
        ...(opts.encodingAesKey !== undefined
          ? { encodingAesKey: opts.encodingAesKey }
          : generated
            ? { encodingAesKey: generated.encodingAesKey }
            : {}),
      },
    },
    ...(opts.corpId !== undefined ? { corpId: opts.corpId } : {}),
    ...(opts.openKfId !== undefined ? { openKfId: opts.openKfId } : {}),
    ...(opts.secret !== undefined ? { secret: opts.secret } : {}),
    ...(opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
    ...(opts.ownerId !== undefined ? { ownerId: opts.ownerId } : {}),
    ...(opts.accessMode !== undefined ? { accessMode: parseAccessMode(opts.accessMode) } : {}),
    ...(opts.allowUser !== undefined
      ? { allowedUsers: opts.allowUser.map((entry) => entry.trim()).filter(Boolean) }
      : {}),
    ...(opts.bindFirstUser !== undefined
      ? { bindFirstUserAsOwner: opts.bindFirstUser }
      : {}),
    ...(opts.welcomeText !== undefined ? { welcomeText: opts.welcomeText } : {}),
    ...(opts.showProgress !== undefined ? { showProgress: opts.showProgress } : {}),
  });

  await saveWecomKfChannelConfig(profileDir, patch);

  const problems = validateWecomKfChannelConfig(patch);
  console.log(`微信客服配置：${file}`);
  if (problems.length === 0) {
    console.log('✓ 配置校验通过。');
  } else {
    console.log('⚠ 还需要补充以下配置：');
    for (const problem of problems) console.log(`  - ${problem}`);
  }

  const callback = patch.receive.callback;
  console.log('');
  if (generated) {
    // These two values must be typed into the WeCom console verbatim, so print
    // them in full (they are channel-local and the file itself is 0600).
    console.log('【已生成回调凭证】请原样复制到企业微信后台：');
    console.log(`  Token:   ${generated.token}`);
    console.log(`  AESKey:  ${generated.encodingAesKey}`);
    if (generated.token !== callback?.token || generated.encodingAesKey !== callback?.encodingAesKey) {
      console.log('  （注意：上面是本次新生成的值；配置文件中已有旧值之一，请以配置文件为准）');
    }
    console.log('');
  }
  console.log('【回调配置】请在 企业微信管理后台 → 应用管理 → 微信客服 → 接收消息 中填写：');
  console.log(
    `  URL:     ${callback?.publicUrl || 'https://<你的公网域名>' + (callback?.path || WECOM_KF_DEFAULT_CALLBACK_PATH)}`,
  );
  console.log(`  Token:   ${generated ? callback?.token ?? '' : maskSecret(callback?.token ?? '')}`);
  console.log(`  AESKey:  ${generated ? callback?.encodingAesKey ?? '' : maskSecret(callback?.encodingAesKey ?? '')}`);
  console.log(
    `  bridge 本地监听: ${callback?.host ?? '127.0.0.1'}:${callback?.port ?? WECOM_KF_DEFAULT_CALLBACK_PORT}` +
      `${callback?.path ?? WECOM_KF_DEFAULT_CALLBACK_PATH}`,
  );
  console.log('');
  console.log('【API 配置】');
  console.log(`  corpId:   ${patch.corpId || '(未填写)'}`);
  console.log(`  openKfId: ${patch.openKfId || '(未填写)'}`);
  console.log(`  secret:   ${maskSecret(patch.secret)}`);
  console.log('');
  console.log('【访问控制】');
  if (patch.accessMode === 'public') {
    console.log('  public：允许所有微信用户直接聊天，无需配对或逐人授权；执行权限仍由 profile 控制。');
  } else if (patch.ownerId) {
    console.log(`  ownerId: ${patch.ownerId}（owner 和白名单用户可用）`);
  } else if (patch.allowedUsers.length > 0) {
    console.log(`  白名单: ${patch.allowedUsers.length} 个 external_userid`);
  } else if (patch.bindFirstUserAsOwner) {
    console.log('  ⚠ 当前没有任何 owner/白名单，且 bindFirstUserAsOwner=true：');
    console.log('    第一条发消息的人会被绑定为 owner。公开的客服链接请勿长期保持这个设置。');
    console.log('    完成后请用 kf sync 查到自己的 external_userid，写入 ownerId 并把该项设为 false。');
  } else {
    console.log('  ⚠ 当前没有任何 owner/白名单，所有人都会被拒绝（fail-closed）。');
    console.log('    请先发一条消息给客服，然后用 kf sync 查到 external_userid 并配置：');
    console.log(`      lark-channel-bridge kf sync --profile ${runtime.profile}`);
    console.log('      lark-channel-bridge kf config --profile ' + runtime.profile + ' --owner-id <external_userid>');
  }
  console.log('');
  console.log('填写完成后运行：');
  console.log(`  lark-channel-bridge kf check --profile ${runtime.profile}`);
  console.log(`  lark-channel-bridge run --profile ${runtime.profile}`);
}

/** `kf check`: validate config + obtain an access token (no message traffic). */
export async function runKfCheck(opts: KfCheckOptions = {}): Promise<void> {
  const runtime = await requireKfRuntime(opts);
  const config = await loadWecomKfChannelConfig(runtime.appPaths.profileDir);
  const problems = validateWecomKfChannelConfig(config);
  if (problems.length > 0 || !config) {
    console.error('微信客服配置不完整：');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
    return;
  }
  const account = toWecomKfAccount(config);
  const client = createWecomKfClient(account);
  const token = await client.getAccessToken();
  console.log(`✓ 微信客服 API 凭证有效（access_token ${token.slice(0, 8)}…，已脱敏）`);
  if (config.receive.mode === 'callback') {
    console.log(`  回调监听: ${config.receive.callback?.host}:${config.receive.callback?.port}${config.receive.callback?.path}`);
  } else {
    console.log(`  接收模式: ${config.receive.mode}（轮询间隔 ${config.receive.pollIntervalMs}ms）`);
  }
}

/**
 * `kf callback`: run ONLY the callback verification server in the foreground.
 *
 * Useful before the API Secret is filled in: saving the callback configuration
 * in the WeCom console immediately fires a GET verification request, so this
 * command lets the operator finish that step first. Events are logged; the
 * full message pipeline starts with `run --profile <name>` (or `kf callback`
 * with a complete config plus `--bridge` in a future version).
 */
export async function runKfCallback(opts: KfCallbackOptions = {}): Promise<void> {
  const runtime = await requireKfRuntime(opts);
  const config = await loadWecomKfChannelConfig(runtime.appPaths.profileDir);
  if (!config) {
    throw new Error(
      `找不到微信客服配置 ${wecomKfChannelConfigPath(runtime.appPaths.profileDir)}；先运行 kf config。`,
    );
  }
  const callback = config.receive.callback;
  if (!config.corpId || !callback?.token || !callback?.encodingAesKey) {
    throw new Error(
      '回调校验需要 corpId / 回调 Token / EncodingAESKey，请在 wecom-kf/config.json 中填写。',
    );
  }

  const crypto = createWecomCallbackCrypto({
    token: callback.token,
    encodingAesKey: callback.encodingAesKey,
    corpId: config.corpId,
  });
  const server = await startWecomKfCallbackServer({
    host: callback.host || DEFAULT_WECOM_KF_CALLBACK_HOST,
    port: callback.port ?? DEFAULT_WECOM_KF_CALLBACK_PORT,
    path: callback.path || DEFAULT_WECOM_KF_CALLBACK_PATH,
    crypto,
    onEvent: (event) => {
      console.log(
        `[callback] kf_msg_or_event token=${event.token ? '有' : '无'} ` +
          `openKfId=${event.openKfId ?? '-'}（完整 bridge 启动后会立即拉取消息）`,
      );
    },
  });

  console.log(`✓ 回调校验服务已启动：http://${callback.host}:${server.port}${callback.path}`);
  if (callback.publicUrl) {
    console.log(`  公网地址（填入企微后台）：${callback.publicUrl}`);
  }
  console.log('  现在可以在企业微信后台点击“保存/校验”完成回调配置；Ctrl-C 退出。');

  await new Promise<void>((resolve) => {
    const keepAlive = setInterval(() => {}, 60_000);
    const finish = (): void => {
      clearInterval(keepAlive);
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      resolve();
    };
    process.on('SIGINT', finish);
    process.on('SIGTERM', finish);
  });
  await server.close();
  console.log('\n回调校验服务已关闭。');
}

/** `kf send`: one-shot outbound text, for debugging credentials/recipient id. */
export async function runKfSend(opts: KfSendOptions): Promise<void> {
  const runtime = await requireKfRuntime(opts);
  const config = await loadWecomKfChannelConfig(runtime.appPaths.profileDir);
  const problems = validateWecomKfChannelConfig(config);
  if (problems.length > 0 || !config) {
    throw new Error(`微信客服配置不完整：\n  - ${problems.join('\n  - ')}`);
  }
  const account = toWecomKfAccount(config);
  const client = createWecomKfClient(account);
  const port = createWecomKfChannelPort(account, client);
  const result = await port.send(opts.to.trim(), { kind: 'text', text: opts.text });
  console.log(`已发送：messageId=${result.messageId}`);
}

/**
 * `kf sync`: pull one batch of messages/events and print them.
 *
 * Handy right after configuring the callback: it proves the API credentials
 * and shows the `external_userid` used by the allow-list / owner binding.
 */
export async function runKfSync(opts: KfSyncOptions = {}): Promise<void> {
  const runtime = await requireKfRuntime(opts);
  const config = await loadWecomKfChannelConfig(runtime.appPaths.profileDir);
  const problems = validateWecomKfChannelConfig(config);
  if (problems.length > 0 || !config) {
    throw new Error(`微信客服配置不完整：\n  - ${problems.join('\n  - ')}`);
  }
  const account = toWecomKfAccount(config);
  const client = createWecomKfClient(account);
  const limit = parsePositiveInt(opts.limit);
  const response = await client.syncMsg({
    open_kfid: account.openKfId,
    ...(limit !== undefined ? { limit } : {}),
  });
  const messages = response.msg_list ?? [];
  console.log(
    `拉取到 ${messages.length} 条（has_more=${response.has_more ?? 0}, ` +
      `next_cursor=${response.next_cursor ?? ''}）`,
  );
  for (const message of messages) {
    const text = message.text?.content?.trim() ?? '';
    const event = message.event
      ? ` event=${message.event.event_type ?? '?'}` +
        `${message.event.welcome_code ? ' welcome_code=有' : ''}`
      : '';
    console.log(
      `- ${message.msgid} origin=${message.origin ?? '?'} type=${message.msgtype} ` +
        `external_userid=${message.external_userid ?? '-'}${event}` +
        `${text ? ` text=${JSON.stringify(text)}` : ''}`,
    );
  }
}
