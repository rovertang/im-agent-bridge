import type { AppPaths } from '../config/app-paths';
import {
  profileChannelKind,
  type ProfileChannelKind,
  type ProfileConfig,
  type WeixinProfileAccountConfig,
} from '../config/profile-schema';

/**
 * Prefix that keeps a WeChat account's app lock in a different namespace than
 * any Lark app id. The lock file name is sanitized by `AppPaths.appLockFile`,
 * so `weixin:4f0d…@im.bot` never reaches the filesystem verbatim.
 */
export const WEIXIN_APP_LOCK_PREFIX = 'weixin:';

/**
 * Same idea for 微信客服: `open_kfid` is already globally unique, so the lock
 * id only needs the channel prefix to avoid colliding with a Lark app id.
 */
export const WECOM_KF_APP_LOCK_PREFIX = 'wecom-kf:';

/** First logged-in WeChat account of a weixin profile, if any. */
export function weixinPrimaryAccount(
  profileConfig: ProfileConfig,
): WeixinProfileAccountConfig | undefined {
  if (profileChannelKind(profileConfig) !== 'weixin') return undefined;
  return profileConfig.weixin?.accounts[0];
}

/** App-level lock id for a 微信客服 account (`wecom-kf:<open_kfid>`). */
export function wecomKfLockId(openKfId: string): string {
  return `${WECOM_KF_APP_LOCK_PREFIX}${openKfId}`;
}

/**
 * Identity used for the app-level runtime lock: the Lark app id for lark
 * profiles, `weixin:<accountId>` for weixin profiles (channel-scoped so a Lark
 * app and a WeChat account can never collide).
 *
 * A `wecom-kf` profile has no app id in `ProfileConfig` (its identifiers live
 * in the hand-edited channel config file), so callers pass the `open_kfid` via
 * {@link appLockTargetForProfile}'s `appIdOverride`, or use
 * {@link wecomKfLockId} directly.
 */
export function appLockIdForProfile(profileConfig: ProfileConfig): string | undefined {
  if (profileChannelKind(profileConfig) === 'weixin') {
    const accountId = weixinPrimaryAccount(profileConfig)?.id;
    return accountId ? `${WEIXIN_APP_LOCK_PREFIX}${accountId}` : undefined;
  }
  if (profileChannelKind(profileConfig) === 'wecom-kf') return undefined;
  return profileConfig.accounts?.app.id;
}

/**
 * App lock target file for a profile, or undefined when it has no identity yet.
 * `appIdOverride` supplies the sync `open_kfid` for wecom-kf profiles.
 */
export function appLockTargetForProfile(
  appPaths: Pick<AppPaths, 'appLockFile'>,
  profileConfig: ProfileConfig,
  appIdOverride?: string,
): string | undefined {
  if (profileChannelKind(profileConfig) === 'wecom-kf') {
    return appIdOverride ? appPaths.appLockFile(wecomKfLockId(appIdOverride)) : undefined;
  }
  const lockId = appLockIdForProfile(profileConfig);
  return lockId ? appPaths.appLockFile(lockId) : undefined;
}

/**
 * Registry `appId` column. A weixin entry stores the bare account id (like
 * `ps` shows for bots), while its lock target carries the channel prefix above.
 * A wecom-kf entry stores the bare `open_kfid`.
 */
export function registryAppIdForProfile(
  profileConfig: ProfileConfig,
  appIdOverride?: string,
): string | undefined {
  if (profileChannelKind(profileConfig) === 'weixin') {
    return weixinPrimaryAccount(profileConfig)?.id;
  }
  if (profileChannelKind(profileConfig) === 'wecom-kf') return appIdOverride;
  return profileConfig.accounts?.app.id;
}

/**
 * Reverse of {@link appLockIdForProfile} for a registry entry: entries written
 * before the channel field existed are lark by definition.
 */
export function appLockIdForChannel(
  channel: ProfileChannelKind | undefined,
  appId: string,
): string {
  if (channel === 'weixin') return `${WEIXIN_APP_LOCK_PREFIX}${appId}`;
  if (channel === 'wecom-kf') return wecomKfLockId(appId);
  return appId;
}
