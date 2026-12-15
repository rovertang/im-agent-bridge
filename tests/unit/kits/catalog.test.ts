import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readKitManifest } from '../../../src/kits/manifest';

const kitsDir = join(process.cwd(), 'kits');

const entries = await readdir(kitsDir, { withFileTypes: true }).catch(() => []);
const kits = entries
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
  .map((entry) => entry.name)
  .sort();

const textFiles = async (directory: string, names: string[]): Promise<string[]> =>
  Promise.all(names.map((name) => readFile(join(directory, name), 'utf8')));

/**
 * Every kit in this repository is shipped to users, so the catalogue itself is
 * a contract: a manifest that does not validate, a missing `AGENTS.md`, or a
 * ported file that still points at a personal machine would only surface at
 * install time otherwise.
 */
describe('kit catalogue', () => {
  it('ships at least the built-in capabilities', () => {
    expect(kits).toEqual(expect.arrayContaining(['ideas', 'ledger', 'todos', 'collect', 'schedules']));
  });

  for (const kit of kits) {
    it(`${kit} is a valid, self-contained agent kit`, async () => {
      const directory = join(kitsDir, kit);
      const manifest = await readKitManifest(directory);
      expect(manifest.id).toBe(kit);
      expect(manifest.requires?.python).toBeTruthy();
      await expect(stat(join(directory, 'AGENTS.md'))).resolves.toBeTruthy();
      await expect(stat(join(directory, 'README.md'))).resolves.toBeTruthy();
      if (manifest.entry) await expect(stat(join(directory, manifest.entry))).resolves.toBeTruthy();

      const docs = await textFiles(directory, ['AGENTS.md', 'README.md']);
      for (const text of docs) {
        expect(text).not.toMatch(/\bwx-alt\b/);
        expect(text).not.toMatch(/\/home\//);
        expect(text).not.toContain('罗孚');
        expect(text).not.toContain('59900');
        if (manifest.entry) {
          expect(text).toContain(`kits/${manifest.id}/`);
        }
      }
    });
  }
});
