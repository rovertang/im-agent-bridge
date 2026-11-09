import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('CLI command registration', () => {
  it('registers the documented migrate command', async () => {
    const source = await readFile(join(process.cwd(), 'src', 'cli', 'index.ts'), 'utf8');

    expect(source).toMatch(/\.command\(['"]migrate['"]\)/);
    expect(source).toContain('runMigrate');
  });

  it('registers the wecom-kf channel command group', async () => {
    const source = await readFile(join(process.cwd(), 'src', 'cli', 'index.ts'), 'utf8');

    expect(source).toMatch(/\.command\(['"]kf['"]\)/);
    for (const sub of ['config', 'callback', 'check', 'send', 'sync']) {
      expect(source).toMatch(new RegExp(`\\.command\\(['"]${sub}['"]\\)`));
    }
    expect(source).toContain('runKfConfig');
    expect(source).toContain('runKfCallback');
    // The owner bootstrap must stay opt-in (Commander's `--no-x` form would
    // default it to true and silently re-open the fail-closed policy).
    expect(source).toContain('--bind-first-user');
    expect(source).not.toContain('--no-bind-first-user');
  });

  it('registers app-secret options for non-interactive app bootstrap commands', async () => {
    const source = await readFile(join(process.cwd(), 'src', 'cli', 'index.ts'), 'utf8');

    const appSecretOptions = source.match(/--app-secret <secret>/g) ?? [];
    expect(appSecretOptions.length).toBeGreaterThanOrEqual(3);
  });
});
