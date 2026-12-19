import { Command } from 'commander';
import { resolveAppPaths } from '../../config/app-paths';
import { loadRootConfig, saveRootConfig, withConfigFileLock } from '../../config/profile-store';
import { normalizeProfileConfig } from '../../config/profile-schema';
import { normalizeMemo } from '../../memo/config';
import { acquireProfileRuntimeLock } from '../../runtime/locks';

export interface ProfileMemoOptions {
  dir?: string;
  trigger?: string;
  timezone?: string;
  enable?: boolean;
  disable?: boolean;
  /** `--quiet` turns off the one-line acknowledgement. */
  quiet?: boolean;
  show?: boolean;
  rootDir?: string;
}

/**
 * Read or update the "随手记" block of one profile.
 *
 * Saves go through the profile runtime lock, so they fail loudly while the
 * profile is running instead of being silently overwritten on the next start.
 */
export async function runProfileMemo(
  name: string,
  opts: ProfileMemoOptions = {},
): Promise<void> {
  const paths = resolveAppPaths({ profile: name, rootDir: opts.rootDir });
  await withConfigFileLock(paths.configFile, async () => {
    const root = await loadRootConfig(paths.configFile);
    const profile = root?.profiles[name];
    if (!root || !profile) throw new Error(`Profile not found: ${name}`);

    if (opts.show) {
      console.log(JSON.stringify(profile.memo ?? null, null, 2));
      return;
    }
    if (opts.enable && opts.disable) throw new Error('Use either --enable or --disable');

    const current = profile.memo;
    const memo = normalizeMemo({
      enabled: opts.enable ? true : opts.disable ? false : current?.enabled ?? true,
      trigger: opts.trigger ?? current?.trigger,
      dir: opts.dir ?? current?.dir,
      timezone: opts.timezone ?? current?.timezone,
      ack: opts.quiet ? false : current?.ack,
    });

    const lock = await acquireProfileRuntimeLock(paths, profile.agentKind);
    try {
      root.profiles[name] = normalizeProfileConfig({ ...profile, memo });
      await saveRootConfig(root, paths.configFile);
    } finally {
      await lock.release();
    }
    console.log(JSON.stringify(memo, null, 2));
    console.log('Saved. Restart the profile to apply.');
  });
}

export function registerMemoCommands(profile: Command): void {
  profile
    .command('memo <name>')
    .description('Show or configure the "随手记" prefix route for one profile')
    .option('--dir <path>', 'absolute root of the daily notes (<dir>/YYYY/MMDD.md)')
    .option('--trigger <word>', 'leading word that routes a message to the memo writer')
    .option('--timezone <zone>', 'IANA time zone for the day file and printed time')
    .option('--enable', 'turn the route on')
    .option('--disable', 'turn the route off')
    .option('--quiet', 'save notes without the one-line acknowledgement')
    .option('--show', 'print the current block as JSON')
    .action(async (name: string, opts: ProfileMemoOptions) => {
      await runProfileMemo(name, opts);
    });
}
