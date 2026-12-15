import { readdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readKitManifest, type KitManifest } from './manifest';
import { installKit, kitDirectory, readKitLock } from './store';

/**
 * The kits that ship with the bridge, used for automatic installation.
 *
 * Sources live in the repository/published package next to `dist`, so the same
 * resolution works for a checkout (`src/kits` -> `../../kits`), a built CLI
 * (`dist/cli.js` -> `../kits`) and a global npm install. `LARK_CHANNEL_KITS_DIR`
 * overrides it for custom deployments and tests.
 */
export function kitsCatalogueCandidates(): string[] {
  const override = process.env.LARK_CHANNEL_KITS_DIR?.trim();
  if (override) return [resolve(override)];
  const here = dirname(fileURLToPath(import.meta.url));
  return [resolve(here, '..', 'kits'), resolve(here, '..', '..', 'kits')];
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then(
    (entry) => entry.isFile(),
    () => false,
  );
}

export async function kitsCatalogueDir(): Promise<string | undefined> {
  for (const candidate of kitsCatalogueCandidates()) {
    // Each catalogue ships README.md at its root; a bare `kits/` directory
    // without it is not something we should install from by accident.
    if (await isFile(join(candidate, 'README.md'))) return candidate;
  }
  return undefined;
}

export async function listBundledKits(): Promise<KitManifest[]> {
  const directory = await kitsCatalogueDir();
  if (!directory) return [];
  const entries = await readdir(directory, { withFileTypes: true });
  const manifests: KitManifest[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const manifest = await readKitManifest(join(directory, entry.name)).catch(() => undefined);
    if (manifest) manifests.push(manifest);
  }
  return manifests.sort((a, b) => a.id.localeCompare(b.id));
}

export interface BulkInstallResult {
  installed: KitManifest[];
  skipped: KitManifest[];
  failed: Array<{ id: string; message: string }>;
}

/**
 * Install every bundled kit that the workspace does not have yet.
 *
 * Idempotent by design: this runs on profile creation and on the first start
 * of an unseeded workspace, so it must never overwrite a kit the user already
 * has (that is `kit update`'s job).
 */
export async function installBundledKits(
  workspace: string,
  options: { now?: number } = {},
): Promise<BulkInstallResult> {
  const directory = await kitsCatalogueDir();
  const result: BulkInstallResult = { installed: [], skipped: [], failed: [] };
  if (!directory) return result;
  const lock = await readKitLock(workspace);
  const removed = new Set(lock.removed ?? []);
  for (const manifest of await listBundledKits()) {
    const target = kitDirectory(workspace, manifest.id);
    if (removed.has(manifest.id) || await stat(target).then(() => true, () => false)) {
      result.skipped.push(manifest);
      continue;
    }
    try {
      await installKit(workspace, join(directory, manifest.id), options);
      result.installed.push(manifest);
    } catch (err) {
      // A single broken kit must not break profile creation.
      result.failed.push({ id: manifest.id, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}
