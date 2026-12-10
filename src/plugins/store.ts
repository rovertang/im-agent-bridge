import { access, cp, mkdir, readFile, readdir, rm, stat, rename } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeFileAtomic } from '../platform/atomic-write';
import { pluginId, type ScriptHandler } from './protocol';

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  protocolVersion: 1;
  contribution: 'message-handler';
  executable: string;
  args: string[];
  config?: Record<string, unknown>;
  dependencies?: string[];
}

export async function readManifest(directory: string): Promise<PluginManifest> {
  const manifest = JSON.parse(await readFile(join(directory, 'plugin.json'), 'utf8')) as PluginManifest;
  pluginId(manifest.id);
  if (manifest.protocolVersion !== 1 || manifest.contribution !== 'message-handler' ||
      typeof manifest.name !== 'string' || typeof manifest.version !== 'string' ||
      typeof manifest.executable !== 'string' || !manifest.executable ||
      !Array.isArray(manifest.args) || !manifest.args.every(a => typeof a === 'string')) {
    throw new Error('Unsupported plugin manifest');
  }
  return manifest;
}

export function pluginDirectory(root: string, id: string): string {
  return join(root, 'plugins', pluginId(id));
}

export async function installPlugin(root: string, source: string, update = false): Promise<string> {
  const manifest = await readManifest(source);
  const target = pluginDirectory(root, manifest.id);
  const rel = relative(resolve(source), resolve(target));
  if (!rel || (!rel.startsWith('..') && !isAbsolute(rel))) throw new Error('Invalid plugin source');
  const temporary = target + '.install-' + randomUUID();
  await mkdir(join(root, 'plugins'), { recursive: true, mode: 0o700 });
  try {
    await cp(source, temporary, { recursive: true, filter: path =>
      !['.git', '.venv', '__pycache__', '.pytest_cache', 'node_modules'].includes(path.split(/[/\\]/).pop()!) });
    const exists = await stat(target).then(() => true, err => {
      if (err.code !== 'ENOENT') throw err;
      return false;
    });
    if (exists && !update) throw new Error('Plugin already installed; use update');
    if (update && !exists) throw new Error('Plugin is not installed');
    if (!exists) await rename(temporary, target);
    else {
      const previous = target + '.previous-' + randomUUID();
      await rename(target, previous);
      try {
        await rename(temporary, target);
      } catch (err) {
        await rename(previous, target);
        throw err;
      }
      // Keep the existing local runtime dependencies when upgrading sources.
      const oldVenv = join(previous, '.venv');
      if (await stat(oldVenv).then(() => true, () => false)) await rename(oldVenv, join(target, '.venv'));
      await rm(previous, { recursive: true, force: true });
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return manifest.id;
}

export async function listPlugins(root: string): Promise<PluginManifest[]> {
  const entries = await readdir(join(root, 'plugins'), { withFileTypes: true }).catch(err => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  const manifests: PluginManifest[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() && /^[a-z][a-z0-9-]{0,63}$/.test(entry.name)) {
      manifests.push(await readManifest(pluginDirectory(root, entry.name)));
    }
  }
  return manifests;
}

export function pluginSettingsPath(root: string, id: string): string {
  return join(root, 'plugin-settings', pluginId(id) + '.json');
}

export interface PluginSettings {
  enabled?: boolean;
  config?: Record<string, unknown>;
  profiles?: Record<string, Record<string, unknown>>;
}

export async function pluginSettings(root: string, id: string): Promise<PluginSettings> {
  return readFile(pluginSettingsPath(root, id), 'utf8').then(JSON.parse, err => {
    if (err.code === 'ENOENT') return {};
    throw err;
  });
}

export async function savePluginSettings(root: string, id: string, settings: PluginSettings): Promise<void> {
  await writeFileAtomic(pluginSettingsPath(root, id), JSON.stringify(settings, null, 2));
}

export async function removeProfilePluginOverrides(root: string, profile: string): Promise<void> {
  const settingsDir = join(root, 'plugin-settings');
  const entries = await readdir(settingsDir, { withFileTypes: true }).catch(err => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const id = entry.name.slice(0, -'.json'.length);
    const settings = await pluginSettings(root, id).catch(() => undefined);
    if (!settings?.profiles || !(profile in settings.profiles)) continue;
    const nextProfiles = { ...settings.profiles };
    delete nextProfiles[profile];
    const next: PluginSettings = { ...settings };
    if (Object.keys(nextProfiles).length > 0) next.profiles = nextProfiles;
    else delete next.profiles;
    await savePluginSettings(root, id, next);
  }
}

export async function resolveScript(root: string, handler: ScriptHandler, profile?: string) {
  if ('executable' in handler) {
    await access(handler.executable);
    return { executable: handler.executable, args: handler.args, config: {}, cwd: undefined };
  }
  const cwd = pluginDirectory(root, handler.plugin);
  const manifest = await readManifest(cwd);
  const settings = await pluginSettings(root, handler.plugin);
  if (settings.enabled === false) throw new Error('Plugin disabled');
  const executable = manifest.executable.startsWith('.') ? resolve(cwd, manifest.executable) : manifest.executable;
  if (executable.includes('/')) await access(executable);
  const baseConfig = settings.config ?? {};
  const override = profile ? settings.profiles?.[profile] : undefined;
  const config = override && typeof override === 'object' && !Array.isArray(override)
    ? { ...baseConfig, ...override }
    : baseConfig;
  return {
    executable,
    args: manifest.args,
    cwd,
    config,
  };
}
