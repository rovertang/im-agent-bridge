import { readFile, rm, readdir, access } from 'node:fs/promises';
import { join } from 'node:path';
import { Command } from 'commander';
import { resolveAppPaths } from '../../config/app-paths';
import { loadRootConfig, saveRootConfig, withConfigFileLock } from '../../config/profile-store';
import { normalizeProfileConfig } from '../../config/profile-schema';
import { normalizeHandler } from '../../plugins/protocol';
import { installPlugin, listPlugins, pluginDirectory, pluginSettings, readManifest, resolveScript, savePluginSettings } from '../../plugins/store';
import { acquireProfileRuntimeLock } from '../../runtime/locks';
import { writeFileAtomic } from '../../platform/atomic-write';

export async function setProfileHandler(name: string, input: unknown, rootDir?: string): Promise<void> {
  const paths = resolveAppPaths({ profile: name, rootDir });
  await withConfigFileLock(paths.configFile, async () => {
    const root = await loadRootConfig(paths.configFile);
    const profile = root?.profiles[name];
    if (!root || !profile) throw new Error('Profile not found');
    const handler = normalizeHandler(input);
    if (handler?.kind === 'script') await resolveScript(paths.rootDir, handler);
    const lock = await acquireProfileRuntimeLock(paths, profile.agentKind);
    try {
      root.profiles[name] = normalizeProfileConfig({ ...profile, handler });
      await saveRootConfig(root, paths.configFile);
    } finally {
      await lock.release();
    }
  });
}

export function registerPluginCommands(program: Command, profile: Command): void {
  const paths = () => resolveAppPaths();
  profile.command('handler <name> <kind>')
    .option('--plugin <id>')
    .option('--executable <path>')
    .option('--arg <value>', 'fixed argument (repeatable)', (v, previous: string[]) => [...previous, v], [])
    .option('--timeout-ms <ms>')
    .action(async (name, kind, opts) => {
      await setProfileHandler(name, { kind, plugin: opts.plugin, executable: opts.executable,
        args: opts.arg, timeoutMs: opts.timeoutMs ? Number(opts.timeoutMs) : undefined });
      console.log('Handler saved. Start the profile to apply.');
    });
  const plugin = program.command('plugin').description('Manage trusted local plugins');
  plugin.command('install <directory>').action(async directory => {
    console.log('Installed ' + await installPlugin(paths().rootDir, directory));
  });
  plugin.command('update <directory>').action(async directory => {
    const { rootDir, configFile } = paths();
    const manifest = await readManifest(directory);
    const root = await loadRootConfig(configFile);
    const locks = [];
    try {
      for (const [name, profile] of Object.entries(root?.profiles ?? {})) {
        if (profile.handler?.kind === 'script' && 'plugin' in profile.handler && profile.handler.plugin === manifest.id) {
          locks.push(await acquireProfileRuntimeLock(resolveAppPaths({ rootDir, profile: name }), profile.agentKind));
        }
      }
      console.log('Updated ' + await installPlugin(rootDir, directory, true));
    } finally {
      for (const lock of locks.reverse()) await lock.release();
    }
  });
  plugin.command('list').action(async () => {
    const root = await loadRootConfig(paths().configFile);
    for (const manifest of await listPlugins(paths().rootDir)) {
      const settings = await pluginSettings(paths().rootDir, manifest.id);
      const bindings = Object.entries(root?.profiles ?? {}).filter(([, p]) =>
        p.handler?.kind === 'script' && 'plugin' in p.handler && p.handler.plugin === manifest.id).map(([name]) => name);
      const entry = await resolveScript(paths().rootDir, { kind: 'script', plugin: manifest.id }).catch(() => undefined);
      const ready = entry && (entry.executable.includes('/') ? await access(entry.executable).then(() => true, () => false) : true);
      console.log(JSON.stringify({ id: manifest.id, version: manifest.version, enabled: settings.enabled !== false, ready: !!ready, bindings }));
    }
  });
  for (const command of ['enable', 'disable', 'configure', 'uninstall'] as const) {
    const sub = plugin.command(command + ' <id>');
    if (command === 'configure') {
      sub.argument('<json-file>');
      sub.option('--profile <name>', 'override plugin config for a specific profile');
    }
    sub.action(async (id: string, fileOrOpts: string | { profile?: string }, maybeOpts?: { profile?: string }) => {
      const file = typeof fileOrOpts === 'string' ? fileOrOpts : '';
      const opts = typeof fileOrOpts === 'string' ? (maybeOpts ?? {}) : fileOrOpts;
      const { rootDir, configFile } = paths();
      await readManifest(pluginDirectory(rootDir, id));
      const root = await loadRootConfig(configFile);
      const bindings = Object.entries(root?.profiles ?? {}).filter(([, p]) =>
        p.handler?.kind === 'script' && 'plugin' in p.handler && p.handler.plugin === id);
      if (command === 'uninstall') {
        if (bindings.length) throw new Error('Plugin is bound to a profile');
        await rm(pluginDirectory(rootDir, id), { recursive: true });
      } else {
        const settings = await pluginSettings(rootDir, id);
        if (command === 'configure') {
          const config = JSON.parse(await readFile(file, 'utf8'));
          if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid plugin config');
          if (opts.profile) {
            if (!root?.profiles[opts.profile]) throw new Error(`Profile not found: ${opts.profile}`);
            settings.profiles = { ...settings.profiles, [opts.profile]: config };
          } else {
            settings.config = config;
          }
        } else settings.enabled = command === 'enable';
        await savePluginSettings(rootDir, id, settings);
      }
      console.log(command + ' complete');
    });
  }
  profile.command('retry-script <name>').description('Retry failed script jobs while stopped').action(async name => {
    const p = resolveAppPaths({ profile: name });
    const root = await loadRootConfig(p.configFile);
    const config = root?.profiles[name];
    if (!config || config.handler?.kind !== 'script') throw new Error('Script profile required');
    const lock = await acquireProfileRuntimeLock(p, config.agentKind);
    try {
      const dir = join(p.profileDir, 'script-jobs');
      let count = 0;
      for (const file of await readdir(dir)) {
        if (!file.endsWith('.json')) continue;
        const path = join(dir, file);
        const job = JSON.parse(await readFile(path, 'utf8'));
        if (job.failed || (job.result && job.result.status !== 'ok')) {
          delete job.failed;
          delete job.result;
          await writeFileAtomic(path, JSON.stringify(job));
          count++;
        }
      }
      console.log('Queued for restart: ' + count);
    } finally { await lock.release(); }
  });
}
