import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const root = process.cwd();

/**
 * Kits are plain Python tools that ship inside the workspace, so their tests
 * live next to them and run with the standard library only — no venv, no
 * pytest. Skipping instead of failing keeps `pnpm test` usable on machines
 * that do not have a Python interpreter.
 */
async function hasPython(): Promise<boolean> {
  try {
    await run('python3', ['--version']);
    return true;
  } catch {
    return false;
  }
}

const kits = ['ideas', 'ledger', 'todos', 'collect', 'schedules'] as const;

describe('agent kit toolchains', () => {
  for (const kit of kits) {
    it(`${kit} passes its unit tests`, async () => {
      if (!(await hasPython())) {
        console.warn('python3 not found; skipping kit tests');
        return;
      }
      const { stdout, stderr } = await run(
        'python3',
        ['-m', 'unittest', 'discover', '-s', 'tests', '-t', '.', '-q'],
        { cwd: join(root, 'kits', kit), timeout: 120_000 },
      );
      expect(`${stdout}${stderr}`).toContain('OK');
    }, 120_000);
  }
});
