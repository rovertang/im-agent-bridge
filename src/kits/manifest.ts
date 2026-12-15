import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * An agent kit is a workspace capability pack: business rules the agent reads
 * (`AGENTS.md`), deterministic CLI tools it runs (`scripts/`), and the data
 * those tools own (`data/`).
 *
 * Kits are deliberately *not* script plugins: a script plugin answers a whole
 * message from one process, while a kit is invoked tool-by-tool from inside an
 * agent conversation. `kit install` only copies files into the profile
 * workspace, so it never changes how the bridge routes messages.
 */
export interface KitManifest {
  id: string;
  name: string;
  version: string;
  protocolVersion: 1;
  kind: 'agent-kit';
  description: string;
  /** Command entry relative to the kit root, e.g. `scripts/ideas.py`. */
  entry?: string;
  requires?: { python?: string };
  /** Stable identifiers other kits may read through public commands. */
  provides?: string[];
  /** Kit ids whose public entry points this kit calls. */
  dependsOn?: string[];
}

export function kitId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(value)) {
    throw new Error('Invalid kit ID');
  }
  return value;
}

function stringList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.trim())) {
    throw new Error(`Kit manifest field ${field} must be a list of strings`);
  }
  return value.map(item => (item as string).trim());
}

/**
 * Read and validate `<kit>/kit.json`.
 *
 * `entry` is constrained to a path inside the kit directory: the manifest is
 * local admin configuration, but a kit that points its documented entry at
 * `../../etc` would be a surprising thing to install into a workspace.
 */
export async function readKitManifest(directory: string): Promise<KitManifest> {
  const raw = JSON.parse(await readFile(join(directory, 'kit.json'), 'utf8')) as Record<string, unknown>;
  const manifest: KitManifest = {
    id: kitId(raw.id),
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : '',
    version: typeof raw.version === 'string' ? raw.version.trim() : '',
    protocolVersion: 1,
    kind: 'agent-kit',
    description: typeof raw.description === 'string' ? raw.description.trim() : '',
  };
  if (raw.kind !== 'agent-kit') throw new Error('Unsupported kit manifest: kind must be agent-kit');
  if (raw.protocolVersion !== 1) throw new Error('Unsupported kit protocolVersion');
  if (!manifest.name) throw new Error('Kit manifest requires a name');
  if (!/^\d+\.\d+\.\d+(?:[-+].+)?$/.test(manifest.version)) {
    throw new Error('Kit manifest requires a semantic version');
  }
  if (!manifest.description) throw new Error('Kit manifest requires a description');

  const entry = raw.entry;
  if (entry !== undefined) {
    if (typeof entry !== 'string' || !entry.trim() || isAbsolute(entry)) {
      throw new Error('Kit entry must be a relative path');
    }
    const resolved = resolve(directory, entry);
    const rel = relative(resolve(directory), resolved);
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) {
      throw new Error('Kit entry must stay inside the kit directory');
    }
    await stat(resolved).catch(() => {
      throw new Error(`Kit entry not found: ${entry}`);
    });
    manifest.entry = entry;
  }

  const requires = raw.requires;
  if (requires !== undefined) {
    if (!requires || typeof requires !== 'object' || Array.isArray(requires)) {
      throw new Error('Kit manifest field requires must be an object');
    }
    const python = (requires as Record<string, unknown>).python;
    if (python !== undefined) {
      if (typeof python !== 'string' || !python.trim()) throw new Error('Kit requires.python must be a string');
      manifest.requires = { python: python.trim() };
    }
  }

  const provides = stringList(raw.provides, 'provides');
  if (provides) manifest.provides = provides;
  const dependsOn = stringList(raw.dependsOn, 'dependsOn');
  if (dependsOn) manifest.dependsOn = dependsOn;
  return manifest;
}
