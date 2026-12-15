import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, extname, join, relative } from 'node:path';
import { writeFileAtomic } from '../platform/atomic-write';
import { kitId, readKitManifest, type KitManifest } from './manifest';
import { mergeSupported, mergeThreeWay } from './merge';

/**
 * Kits live inside the profile workspace, next to the files the agent already
 * reads, so a migrated workspace keeps working without the bridge:
 *
 *   <workspace>/kits/<id>/{kit.json,AGENTS.md,scripts/,data/}
 *   <workspace>/kits/kit-lock.json       # what is installed, at which version
 *   <workspace>/kits/.baseline/<id>/     # shipped copies used for 3-way merges
 *   <workspace>/AGENTS.md                # routing block between markers
 */
export const KITS_DIRNAME = 'kits';
export const KIT_LOCK_FILE = 'kit-lock.json';
const BASELINE_DIRNAME = '.baseline';

const BLOCK_BEGIN = '<!-- lark-channel-bridge:kits:begin -->';
const BLOCK_END = '<!-- lark-channel-bridge:kits:end -->';

const SKIP_BASENAMES = new Set([
  '.git', '.venv', '__pycache__', '.pytest_cache', 'node_modules', '.DS_Store', 'venv',
]);

/** Documents users are expected to edit; these get a real three-way merge. */
const MERGEABLE_EXTENSIONS = new Set(['.md', '.txt']);

export interface InstalledKit {
  id: string;
  name: string;
  version: string;
  description: string;
  installedAt: number;
  /** Other kit ids this kit calls at runtime; missing ones are only a warning. */
  dependsOn: string[];
  /**
   * SHA-256 of every shipped file (excluding `data/`) at install time. This is
   * what lets `kit update` tell "the user edited this" from "we replaced it".
   */
  files: Record<string, string>;
}

export interface KitLock {
  protocolVersion: 1;
  kits: Record<string, InstalledKit>;
  /**
   * Kits the user uninstalled on purpose. Auto-install must not resurrect them;
   * an explicit `kit install` clears the tombstone.
   */
  removed?: string[];
}

export class KitError extends Error {}

export function kitsRoot(workspace: string): string {
  return join(workspace, KITS_DIRNAME);
}

export function kitDirectory(workspace: string, id: string): string {
  return join(kitsRoot(workspace), kitId(id));
}

export function kitLockPath(workspace: string): string {
  return join(kitsRoot(workspace), KIT_LOCK_FILE);
}

export function kitDataDirectory(workspace: string, id: string): string {
  return join(kitDirectory(workspace, id), 'data');
}

export function kitBaselineDirectory(workspace: string, id: string): string {
  return join(kitsRoot(workspace), BASELINE_DIRNAME, kitId(id));
}

function sha256(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    },
  );
}

export async function readKitLock(workspace: string): Promise<KitLock> {
  const text = await readFile(kitLockPath(workspace), 'utf8').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });
  if (text === undefined) return { protocolVersion: 1, kits: {} };
  const raw = JSON.parse(text) as Partial<KitLock>;
  const kits: Record<string, InstalledKit> = {};
  for (const [id, entry] of Object.entries(raw.kits ?? {})) {
    if (typeof entry?.version !== 'string') continue;
    kits[kitId(id)] = {
      id,
      name: typeof entry.name === 'string' ? entry.name : id,
      version: entry.version,
      description: typeof entry.description === 'string' ? entry.description : '',
      installedAt: typeof entry.installedAt === 'number' ? entry.installedAt : 0,
      dependsOn: Array.isArray(entry.dependsOn)
        ? entry.dependsOn.filter((dep): dep is string => typeof dep === 'string')
        : [],
      files: typeof entry.files === 'object' && entry.files !== null && !Array.isArray(entry.files)
        ? Object.fromEntries(
            Object.entries(entry.files as Record<string, unknown>)
              .filter((pair): pair is [string, string] => typeof pair[1] === 'string'),
          )
        : {},
    };
  }
  const removed = Array.isArray(raw.removed)
    ? raw.removed.filter((id): id is string => typeof id === 'string')
    : [];
  return { protocolVersion: 1, kits, ...(removed.length > 0 ? { removed } : {}) };
}

async function writeKitLock(workspace: string, lock: KitLock): Promise<void> {
  await mkdir(kitsRoot(workspace), { recursive: true, mode: 0o700 });
  await writeFileAtomic(kitLockPath(workspace), `${JSON.stringify(lock, null, 2)}\n`, { mode: 0o600 });
}

/** Relative paths of every source file, without VCS/venv caches and optionally `data/`. */
async function listKitFiles(
  directory: string,
  options: { excludeData?: boolean; excludeBaseline?: boolean } = {},
): Promise<string[]> {
  const files: string[] = [];
  const walk = async (current: string, prefix: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP_BASENAMES.has(entry.name)) continue;
      if (options.excludeBaseline && prefix === '' && entry.name === BASELINE_DIRNAME) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (options.excludeData && prefix === '' && entry.name === 'data') continue;
        await walk(join(current, entry.name), rel);
      } else if (entry.isFile()) {
        if (entry.name.endsWith('.pyc')) continue;
        files.push(rel);
      }
    }
  };
  await walk(directory, '');
  return files.sort();
}

/** Copy kit sources into `target`, skipping VCS/venv caches and (optionally) `data/`. */
async function copyKit(source: string, target: string, keepDataOut: boolean): Promise<void> {
  await cp(source, target, {
    recursive: true,
    filter: (src) => {
      const rel = relative(source, src);
      if (!rel) return true;
      const parts = rel.split(/[/\\]/);
      if (parts.some(part => SKIP_BASENAMES.has(part))) return false;
      if (keepDataOut && parts[0] === 'data') return false;
      return true;
    },
  });
}

async function readBaseline(workspace: string, id: string, rel: string): Promise<Buffer | undefined> {
  return readFile(join(kitBaselineDirectory(workspace, id), rel)).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });
}

async function writeBaseline(
  workspace: string,
  id: string,
  rel: string,
  content: Buffer,
): Promise<void> {
  const target = join(kitBaselineDirectory(workspace, id), rel);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, content, { mode: 0o600 });
}

async function recordShipped(
  workspace: string,
  id: string,
  directory: string,
  files?: string[],
): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const rel of files ?? (await listKitFiles(directory, { excludeData: true }))) {
    const content = await readFile(join(directory, rel));
    hashes[rel] = sha256(content);
    if (MERGEABLE_EXTENSIONS.has(extname(rel))) await writeBaseline(workspace, id, rel, content);
  }
  return hashes;
}

/**
 * Install one kit into a workspace.
 *
 * Re-installing an already installed kit is refused unless `force` is set, in
 * which case it behaves like {@link updateKit}: the shipped files are merged
 * (or, with `force`, replaced), and `data/` is preserved.
 */
export async function installKit(
  workspace: string,
  source: string,
  options: { force?: boolean; now?: number } = {},
): Promise<{ manifest: KitManifest; replaced: boolean }> {
  const manifest = await readKitManifest(source);
  const target = kitDirectory(workspace, manifest.id);
  if (await exists(target)) {
    if (!options.force) throw new KitError(`能力包已安装：${manifest.id}；请用 kit update 升级，或加 --force`);
    await applyUpdate(workspace, source, manifest, { force: true, now: options.now });
    return { manifest, replaced: true };
  }
  const temporary = `${target}.install-${randomUUID()}`;
  await mkdir(kitsRoot(workspace), { recursive: true, mode: 0o700 });
  try {
    await copyKit(source, temporary, false);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  const files = await recordShipped(workspace, manifest.id, target);
  await recordInstall(workspace, manifest, files, options.now);
  return { manifest, replaced: false };
}

export interface KitUpdateReport {
  id: string;
  version: string;
  added: string[];
  updated: string[];
  /** Files where the local edit and the new version merged cleanly. */
  merged: string[];
  /** Files kept as-is because the local edit could not be merged automatically. */
  kept: string[];
  removed: string[];
  /** Files with merge conflicts; the new upstream version is written next to them. */
  conflicts: Array<{ file: string; newFile: string }>;
}

/** Replace an installed kit's code and docs, keeping its `data/` directory. */
export async function updateKit(
  workspace: string,
  source: string,
  options: { force?: boolean; now?: number } = {},
): Promise<{ manifest: KitManifest; report: KitUpdateReport }> {
  const manifest = await readKitManifest(source);
  if (!(await exists(kitDirectory(workspace, manifest.id)))) {
    throw new KitError(`能力包未安装：${manifest.id}；请先 kit install`);
  }
  const report = await applyUpdate(workspace, source, manifest, options);
  return { manifest, report };
}

/**
 * Write the new kit sources over the installed copy without losing local edits.
 *
 * Three cases per file:
 *  - untouched locally (or `force`) -> replace with the new version;
 *  - edited locally, new version also changed -> line-based 3-way merge against
 *    the shipped baseline; a clean merge is written back, a conflict keeps the
 *    local file and drops the merged candidate into `<file>.new`;
 *  - edited locally, new version unchanged -> keep the local file.
 */
async function applyUpdate(
  workspace: string,
  source: string,
  manifest: KitManifest,
  options: { force?: boolean; now?: number } = {},
): Promise<KitUpdateReport> {
  const id = manifest.id;
  const target = kitDirectory(workspace, id);
  const lock = await readKitLock(workspace);
  const previous = lock.kits[id]?.files ?? {};
  const report: KitUpdateReport = {
    id,
    version: manifest.version,
    added: [],
    updated: [],
    merged: [],
    kept: [],
    removed: [],
    conflicts: [],
  };
  const nextFiles: Record<string, string> = {};
  const shipped = await listKitFiles(source, { excludeData: true });

  for (const rel of shipped) {
    const incoming = await readFile(join(source, rel));
    const incomingHash = sha256(incoming);
    const dest = join(target, rel);
    const current = await readFile(dest).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    });
    if (current === undefined) {
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await writeFile(dest, incoming, { mode: 0o600 });
      nextFiles[rel] = incomingHash;
      if (MERGEABLE_EXTENSIONS.has(extname(rel))) await writeBaseline(workspace, id, rel, incoming);
      report.added.push(rel);
      continue;
    }
    const currentHash = sha256(current);
    if (currentHash === incomingHash) {
      nextFiles[rel] = incomingHash;
      if (MERGEABLE_EXTENSIONS.has(extname(rel))) await writeBaseline(workspace, id, rel, incoming);
      continue;
    }
    const baseHash = previous[rel];
    const untouchedLocally = baseHash !== undefined && currentHash === baseHash;
    if (options.force || untouchedLocally) {
      await writeFile(dest, incoming, { mode: 0o600 });
      nextFiles[rel] = incomingHash;
      if (MERGEABLE_EXTENSIONS.has(extname(rel))) await writeBaseline(workspace, id, rel, incoming);
      report.updated.push(rel);
      continue;
    }

    // The user edited this file and the new version differs too.
    const base = MERGEABLE_EXTENSIONS.has(extname(rel)) ? await readBaseline(workspace, id, rel) : undefined;
    const baseText = base?.toString('utf8');
    const mergeable = baseText !== undefined &&
      mergeSupported(baseText, current.toString('utf8'), incoming.toString('utf8'));
    if (mergeable) {
      const outcome = mergeThreeWay(baseText!, current.toString('utf8'), incoming.toString('utf8'));
      if (outcome.conflicts === 0) {
        await writeFile(dest, outcome.text, { mode: 0o600 });
        nextFiles[rel] = incomingHash;
        await writeBaseline(workspace, id, rel, incoming);
        report.merged.push(rel);
        continue;
      }
      // Keep the local file; hand over the merge attempt (with markers) so the
      // user can resolve it in one place.
      await writeFile(`${dest}.new`, outcome.text, { mode: 0o600 });
      nextFiles[rel] = incomingHash;
      await writeBaseline(workspace, id, rel, incoming);
      report.conflicts.push({ file: rel, newFile: `${rel}.new` });
      continue;
    }
    await writeFile(`${dest}.new`, incoming, { mode: 0o600 });
    nextFiles[rel] = incomingHash;
    if (MERGEABLE_EXTENSIONS.has(extname(rel))) await writeBaseline(workspace, id, rel, incoming);
    report.kept.push(rel);
  }

  // Files that disappeared upstream: drop them only when the user never touched them.
  const local = await listKitFiles(target, { excludeData: true, excludeBaseline: true });
  const shippedSet = new Set(shipped);
  for (const rel of local) {
    if (shippedSet.has(rel) || rel.endsWith('.new')) continue;
    const current = await readFile(join(target, rel));
    const baseHash = previous[rel];
    if (baseHash !== undefined && sha256(current) === baseHash) {
      await rm(join(target, rel), { force: true });
      report.removed.push(rel);
      continue;
    }
    report.kept.push(rel);
  }

  // A kit whose data directory was removed by hand still needs somewhere to write.
  await mkdir(kitDataDirectory(workspace, id), { recursive: true, mode: 0o700 });
  await recordInstall(workspace, manifest, nextFiles, options.now);
  return report;
}

async function recordInstall(
  workspace: string,
  manifest: KitManifest,
  files: Record<string, string>,
  now?: number,
): Promise<void> {
  const lock = await readKitLock(workspace);
  if (lock.removed?.includes(manifest.id)) {
    lock.removed = lock.removed.filter((id) => id !== manifest.id);
    if (lock.removed.length === 0) delete lock.removed;
  }
  lock.kits[manifest.id] = {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    installedAt: now ?? Date.now(),
    dependsOn: manifest.dependsOn ?? [],
    files,
  };
  await writeKitLock(workspace, lock);
  await syncWorkspaceAgents(workspace);
}

/**
 * Remove one kit. User data is the expensive part of a kit, so deleting it
 * requires an explicit `purgeData`.
 */
export async function uninstallKit(
  workspace: string,
  id: string,
  options: { purgeData?: boolean } = {},
): Promise<{ removed: boolean }> {
  const target = kitDirectory(workspace, id);
  if (!(await exists(target))) throw new KitError(`能力包未安装：${id}`);
  const data = kitDataDirectory(workspace, id);
  if (!options.purgeData && await hasContent(data)) {
    throw new KitError('该能力包已有数据；确认一并删除请加 --purge-data');
  }
  await rm(target, { recursive: true, force: true });
  await rm(kitBaselineDirectory(workspace, id), { recursive: true, force: true });
  const lock = await readKitLock(workspace);
  delete lock.kits[id];
  lock.removed = [...new Set([...(lock.removed ?? []), id])].sort();
  await writeKitLock(workspace, lock);
  await syncWorkspaceAgents(workspace);
  return { removed: true };
}

async function hasContent(directory: string): Promise<boolean> {
  const entries = await readdir(directory).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  return entries.some(entry => entry !== '.gitkeep');
}

/** Render the routing block that makes installed kits discoverable from `AGENTS.md`. */
export function kitsBlock(kits: readonly InstalledKit[]): string {
  const lines = [
    BLOCK_BEGIN,
    '## 已安装能力（kits）',
    '',
    '这些是随工作区安装的能力包。消息属于下列业务时，先读对应 `AGENTS.md` 再动手；',
    '命令用工作区相对路径（例如 `python3 kits/ideas/scripts/ideas.py list`）。',
    '',
  ];
  for (const kit of kits) {
    const detail = kit.description ? `：${kit.description}` : '';
    lines.push(`- \`kits/${kit.id}/\`（${kit.name} v${kit.version}${detail}）`);
  }
  lines.push(BLOCK_END);
  return lines.join('\n');
}

/**
 * Keep the kit block in `<workspace>/AGENTS.md` in sync with the lock file.
 *
 * Only the marked block is written: everything the user typed around it stays
 * byte-identical. When no kit is installed the block is removed again.
 */
export async function syncWorkspaceAgents(workspace: string): Promise<{ changed: boolean }> {
  const file = join(workspace, 'AGENTS.md');
  const text = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });
  if (text === undefined) return { changed: false };

  const lock = await readKitLock(workspace);
  const kits = Object.values(lock.kits).sort((a, b) => a.id.localeCompare(b.id));
  const block = kits.length > 0 ? kitsBlock(kits) : '';

  const start = text.indexOf(BLOCK_BEGIN);
  const end = text.indexOf(BLOCK_END);
  let next: string;
  if (start >= 0 && end > start) {
    const after = text.slice(end + BLOCK_END.length).replace(/^\n+/, '');
    const before = text.slice(0, start).replace(/\n+$/, '');
    next = block
      ? `${before}${before ? '\n\n' : ''}${block}${after ? `\n\n${after}` : '\n'}`
      : `${before ? `${before}\n` : ''}${after}`;
  } else if (block) {
    const before = text.replace(/\n+$/, '');
    next = `${before}${before ? '\n\n' : ''}${block}\n`;
  } else {
    return { changed: false };
  }
  if (next === text) return { changed: false };
  await writeFileAtomic(file, next, { mode: 0o600 });
  return { changed: true };
}

export async function listInstalledKits(workspace: string): Promise<InstalledKit[]> {
  const lock = await readKitLock(workspace);
  return Object.values(lock.kits).sort((a, b) => a.id.localeCompare(b.id));
}

/** Kit ids that are declared as dependencies but not installed in this workspace. */
export function missingDependencies(kits: readonly InstalledKit[]): Map<string, string[]> {
  const installed = new Set(kits.map((kit) => kit.id));
  const missing = new Map<string, string[]>();
  for (const kit of kits) {
    const absent = kit.dependsOn.filter((id) => !installed.has(id));
    if (absent.length > 0) missing.set(kit.id, absent);
  }
  return missing;
}
