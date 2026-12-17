import { resolveScript } from '../plugins/store';
import { wecomAttachments } from '../plugins/inbound-media';
/**
 * Bring a `wecom-kf` (微信客服) profile online for the single-profile `run`
 * path.
 *
 * Mirrors `weixin-profile.ts`: resolve the hand-edited channel config, take the
 * profile + channel-scoped app locks, register the process, start the callback
 * transport and hand inbound messages to the DM runner.
 */
import pkg from '../../package.json';
import {
  loadWecomKfChannelConfig,
  toWecomKfAccount,
  validateWecomKfChannelConfig,
  type WecomKfChannelConfig,
} from '../channel/wecom-kf/config';
import type { WecomKfAccount } from '../channel/wecom-kf/credentials';
import { createWecomKfChannelPort, type WecomKfChannelPort } from '../channel/wecom-kf/port';
import { startWecomKfTransport, type WecomKfTransport } from '../channel/wecom-kf/transport';
import type { ProfileConfig } from '../config/profile-schema';
import { log } from '../core/logger';
import { DEFAULT_PROGRESS_DELAYS_MS } from '../core/run-progress';
import {
  checkRuntimeAgentAvailability,
  createRuntimeAgent,
  releaseRuntimeLocks,
} from './agent-runtime';
import { wecomKfLockId } from './channel-identity';
import {
  acquireAppRuntimeLock,
  acquireProfileRuntimeLock,
  type AcquiredRuntimeLock,
} from './locks';
import type { ProfileRuntime } from './profile-runtime';
import { register, unregister, updateEntry, type ProcessEntry } from './registry';
import { WecomKfAccessPolicy } from './wecom-kf-access';
import { createWecomKfRunner, type WecomKfRunner } from './wecom-kf-runner';

export interface WecomKfProfileHandle {
  account: WecomKfAccount;
  entryId: string;
  /** Stop the transport, unregister this process and release its locks. */
  stop(): Promise<void>;
}

export interface StartWecomKfProfileDeps {
  /** Injectable transport factory (tests use a fake). */
  startTransport?: typeof startWecomKfTransport;
  /** Injectable agent availability check (tests use a no-op). */
  ensureAgentAvailable?: (runtime: ProfileRuntime) => Promise<void>;
  /** Injectable runner factory (tests use a fake port/agent). */
  createRunner?: (args: {
    runtime: ProfileRuntime;
    account: WecomKfAccount;
    port: WecomKfChannelPort;
    accessFor: (externalUserId: string) => ReturnType<WecomKfAccessPolicy['decide']>;
    welcomeText?: string;
  }) => WecomKfRunner;
}

/**
 * Resolve + validate the 微信客服 channel config for a profile.
 *
 * Throws a Chinese, operator-facing error listing every missing field so `run`
 * / `start` fail in the terminal instead of with a callback that never fires.
 */
export async function requireWecomKfChannelConfig(
  profileConfig: ProfileConfig,
  profileDir: string,
): Promise<{ config: WecomKfChannelConfig; account: WecomKfAccount }> {
  if (profileConfig.channel?.kind !== 'wecom-kf') {
    throw new Error('该 profile 不是微信客服渠道（wecom-kf）。');
  }
  const config = await loadWecomKfChannelConfig(profileDir);
  const problems = validateWecomKfChannelConfig(config);
  if (problems.length > 0 || !config) {
    throw new Error(
      [`微信客服渠道配置不完整（${profileDir}/wecom-kf/config.json）：`, ...problems.map((p) => `  - ${p}`)].join(
        '\n',
      ),
    );
  }
  return { config, account: toWecomKfAccount(config) };
}

/**
 * Bring a 微信客服 profile online: locks → registry → callback transport →
 * runner. Returns a handle whose `stop()` unwinds everything in reverse.
 */
export async function startWecomKfProfile(
  runtime: ProfileRuntime,
  deps: StartWecomKfProfileDeps = {},
): Promise<WecomKfProfileHandle> {
  const { profileConfig, appPaths } = runtime;
  const { config, account } = await requireWecomKfChannelConfig(
    profileConfig,
    appPaths.profileDir,
  );

  // Agents build their system prompt at spawn time; tell them this is the KF
  // channel before the first adapter is constructed (single-profile run).
  process.env.LARK_CHANNEL_CHANNEL = 'wecom-kf';

  const ensureAgentAvailable =
    deps.ensureAgentAvailable ??
    (async (current: ProfileRuntime): Promise<void> => {
      const agent = createRuntimeAgent(profileConfig, {
        ...current.appPaths,
        configPath: current.configPath,
      });
      const availability = await checkRuntimeAgentAvailability(agent);
      if (!availability.ok) throw availability.error;
    });
  if (profileConfig.handler?.kind === 'script') await resolveScript(runtime.appPaths.rootDir, profileConfig.handler);
  else await ensureAgentAvailable(runtime);

  const access = new WecomKfAccessPolicy(appPaths.profileDir, config);
  await access.load();

  const locks: AcquiredRuntimeLock[] = [];
  let entry: ProcessEntry | undefined;
  let transport: WecomKfTransport | undefined;
  let runner: WecomKfRunner | undefined;
  try {
    locks.push(await acquireProfileRuntimeLock(appPaths, profileConfig.agentKind));
    locks.push(
      await acquireAppRuntimeLock(
        appPaths,
        wecomKfLockId(account.openKfId),
        profileConfig.agentKind,
      ),
    );
    entry = await register({
      appId: account.openKfId,
      tenant: 'wecom-kf',
      channel: 'wecom-kf',
      profileName: runtime.profile,
      agentKind: profileConfig.agentKind,
      handlerKind: profileConfig.handler?.kind,
      configPath: runtime.configPath,
      version: pkg.version,
      registryFile: appPaths.userRegistryFile,
    });

    // The transport owns the callback HTTP server (and the API client); the
    // runner is created right after it comes online so it can reuse that client.
    let pendingRunner: WecomKfRunner | undefined;
    transport = await (deps.startTransport ?? startWecomKfTransport)({
      account,
      profileDir: appPaths.profileDir,
      receive: config.receive,
      onStatus: (status, detail) => {
        if (status === 'credentials-invalid') {
          log.warn('wecom-kf', 'transport-credentials-invalid', {
            profile: runtime.profile,
            ...(detail ? { detail } : {}),
            hint: '请检查 wecom-kf/config.json 中的 corpId / secret / 回调配置后重启',
          });
        }
      },
      durableInbound: profileConfig.handler?.kind === 'script',
      onMessage: async (message) => {
        // Bind the very first sender as owner before the runner's fail-closed
        // access check runs (no-op once an owner/allow-list exists).
        if (message.externalUserId) {
          await access
            .bindFirstUserIfEligible(message.externalUserId)
            .catch((err) => log.warn('wecom-kf', 'owner-bind-failed', { err: String(err) }));
        }
        if (!pendingRunner && profileConfig.handler?.kind === 'script') throw new Error('Runner starting');
        await pendingRunner?.handleInbound(message);
      },
    });
    const port = createWecomKfChannelPort(account, transport.client);
    pendingRunner = deps.createRunner
      ? deps.createRunner({
          runtime,
          account,
          port,
          accessFor: (externalUserId) => access.decide(externalUserId),
          ...(config.welcomeText !== undefined ? { welcomeText: config.welcomeText } : {}),
        })
      : createWecomKfRunner({
          loadMedia: msg => wecomAttachments(msg, transport!.client, appPaths.mediaDir, profileConfig.attachments),
          runtime,
          account,
          port,
          accessFor: (externalUserId) => access.decide(externalUserId),
          progressDelaysMs: config.showProgress ? DEFAULT_PROGRESS_DELAYS_MS : [],
          ...(config.welcomeText !== undefined ? { welcomeText: config.welcomeText } : {}),
        });
    runner = pendingRunner;
    await runner.ready?.();

    const reportTransportStopped = (err?: unknown): void => {
      const fatal = err ?? (transport as { error?: Error } | undefined)?.error;
      if (!fatal) return;
      log.warn('wecom-kf', 'transport-stopped', {
        profile: runtime.profile,
        err: fatal instanceof Error ? fatal.message : String(fatal),
      });
    };
    void (transport as { done?: Promise<unknown> }).done?.then(
      () => reportTransportStopped(),
      (err: unknown) => reportTransportStopped(err),
    );

    await updateEntry(
      entry.id,
      { botName: `微信客服 ${account.openKfId}` },
      appPaths.userRegistryFile,
    ).catch((err) =>
      log.warn('registry', 'update-failed', { step: 'wecom-kf', err: String(err) }),
    );
  } catch (err) {
    if (entry) {
      await unregister(entry.id, appPaths.userRegistryFile).catch(() => undefined);
    }
    if (runner) await runner.stop().catch(() => undefined);
    if (transport) await transport.stop().catch(() => undefined);
    await access.flush().catch(() => undefined);
    await releaseRuntimeLocks(locks);
    throw err;
  }

  if (!entry) throw new Error('微信客服 profile 注册失败');
  const registeredEntry = entry;
  let stopped = false;
  return {
    account,
    entryId: registeredEntry.id,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      // Runner first (stop queued work + interrupt the active run), then the
      // transport so no new inbound event can race the shutdown.
      try {
        await runner?.stop();
      } catch (err) {
        log.warn('wecom-kf', 'runner-stop-failed', {
          profile: runtime.profile,
          err: String(err),
        });
      }
      try {
        await transport?.stop();
      } catch (err) {
        log.warn('wecom-kf', 'transport-stop-failed', {
          profile: runtime.profile,
          err: String(err),
        });
      }
      await access.flush().catch(() => undefined);
      await unregister(registeredEntry.id, appPaths.userRegistryFile).catch(() => undefined);
      await releaseRuntimeLocks(locks);
    },
  };
}
