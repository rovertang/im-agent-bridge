import { resolve } from 'node:path';
import { Command } from 'commander';
import { resolveAppPaths } from '../../config/app-paths';
import { normalizeProfileConfig } from '../../config/profile-schema';
import { loadRootConfig, saveRootConfig, withConfigFileLock } from '../../config/profile-store';
import { normalizePersona, type PersonaConfig, type PersonaFileKind } from '../../persona/config';
import {
  inspectPersonaWorkspace,
  isPersonaFileKind,
  listPersonaSnapshots,
  rollbackPersonaFile,
  scaffoldPersonaFiles,
  writePersonaFile,
} from '../../persona/store';
import { acquireProfileRuntimeLock } from '../../runtime/locks';

export interface ProfilePersonaOptions {
  enable?: boolean;
  disable?: boolean;
  soulBudget?: string | number;
  userBudget?: string | number;
  memoryBudget?: string | number;
  threshold?: string | number;
  target?: string | number;
  cooldownHours?: string | number;
  show?: boolean;
  rootDir?: string;
}

export interface PersonaWorkspaceCommandOptions {
  workspace?: string;
  profile?: string;
  rootDir?: string;
}

function parseOptionalNumber(
  value: string | number | undefined,
  flag: string,
): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${flag} must be a valid number`);
  }
  return parsed;
}

function assertKind(raw: string): PersonaFileKind {
  const lower = raw.trim().toLowerCase();
  if (!isPersonaFileKind(lower)) {
    throw new Error(`Invalid persona file kind: ${raw} (expected soul, user, or memory)`);
  }
  return lower;
}

async function readStdinUtf8(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function resolvePersonaTarget(
  opts: PersonaWorkspaceCommandOptions,
): Promise<{ workspace: string; config: PersonaConfig }> {
  const rootDir = opts.rootDir ?? process.env.LARK_CHANNEL_HOME;
  const profileName = opts.profile ?? process.env.LARK_CHANNEL_PROFILE;
  const rootPaths = resolveAppPaths({ rootDir, ...(profileName ? { profile: profileName } : {}) });
  const root = await loadRootConfig(rootPaths.configFile).catch(() => null);
  const resolvedProfileName =
    profileName ?? root?.activeProfile ?? (root ? Object.keys(root.profiles)[0] : undefined);
  const profileCfg = resolvedProfileName ? root?.profiles[resolvedProfileName] : undefined;
  const config = profileCfg?.persona ?? normalizePersona({ enabled: true });

  const explicitWorkspace = opts.workspace ?? process.env.LARK_CHANNEL_WORKSPACE;
  if (explicitWorkspace && explicitWorkspace.trim() !== '') {
    return { workspace: resolve(explicitWorkspace), config };
  }
  if (profileCfg?.workspaces.default) {
    return { workspace: resolve(profileCfg.workspaces.default), config };
  }
  if (resolvedProfileName) {
    const profilePaths = resolveAppPaths({ rootDir, profile: resolvedProfileName });
    return { workspace: profilePaths.defaultWorkspaceDir, config };
  }
  return { workspace: process.cwd(), config };
}

/**
 * Show or update the profile-level persona & memory block.
 *
 * Mirrors `profile memo`: writes go through the profile runtime lock so edits
 * fail loudly while the profile is running instead of being silently clobbered.
 * Enabling automatically seeds missing SOUL.md / USER.md / MEMORY.md templates
 * in the profile workspace without overwriting existing files.
 */
export async function runProfilePersona(
  name: string,
  opts: ProfilePersonaOptions = {},
): Promise<void> {
  const paths = resolveAppPaths({ profile: name, rootDir: opts.rootDir });
  await withConfigFileLock(paths.configFile, async () => {
    const root = await loadRootConfig(paths.configFile);
    const profile = root?.profiles[name];
    if (!root || !profile) throw new Error(`Profile not found: ${name}`);

    const workspace = profile.workspaces.default ?? paths.defaultWorkspaceDir;

    if (opts.show) {
      const cfg = profile.persona ?? null;
      const stats = cfg ? await inspectPersonaWorkspace(workspace, cfg) : null;
      console.log(
        JSON.stringify(
          {
            persona: cfg,
            workspace,
            ...(stats
              ? {
                  files: {
                    soul: {
                      exists: stats.soul.exists,
                      effectiveChars: stats.soul.effectiveChars,
                      budget: stats.soul.budget,
                      ratio: stats.soul.ratio,
                      overThreshold: stats.soul.overThreshold,
                    },
                    user: {
                      exists: stats.user.exists,
                      effectiveChars: stats.user.effectiveChars,
                      budget: stats.user.budget,
                      ratio: stats.user.ratio,
                      overThreshold: stats.user.overThreshold,
                    },
                    memory: {
                      exists: stats.memory.exists,
                      effectiveChars: stats.memory.effectiveChars,
                      budget: stats.memory.budget,
                      ratio: stats.memory.ratio,
                      overThreshold: stats.memory.overThreshold,
                    },
                  },
                }
              : {}),
          },
          null,
          2,
        ),
      );
      return;
    }

    if (opts.enable && opts.disable) throw new Error('Use either --enable or --disable');

    const current = profile.persona;
    const soulBudget = parseOptionalNumber(opts.soulBudget, '--soul-budget');
    const userBudget = parseOptionalNumber(opts.userBudget, '--user-budget');
    const memoryBudget = parseOptionalNumber(opts.memoryBudget, '--memory-budget');
    const threshold = parseOptionalNumber(opts.threshold, '--threshold');
    const target = parseOptionalNumber(opts.target, '--target');
    const cooldownHours = parseOptionalNumber(opts.cooldownHours, '--cooldown-hours');

    const persona = normalizePersona({
      enabled: opts.enable ? true : opts.disable ? false : current?.enabled ?? true,
      budgets: {
        soul: soulBudget ?? current?.budgets.soul,
        user: userBudget ?? current?.budgets.user,
        memory: memoryBudget ?? current?.budgets.memory,
      },
      compactThreshold: threshold ?? current?.compactThreshold,
      compactTarget: target ?? current?.compactTarget,
      cooldownHours: cooldownHours ?? current?.cooldownHours,
    });

    const lock = await acquireProfileRuntimeLock(paths, profile.agentKind);
    try {
      root.profiles[name] = normalizeProfileConfig({ ...profile, persona });
      await saveRootConfig(root, paths.configFile);
    } finally {
      await lock.release();
    }

    let created: string[] = [];
    if (persona.enabled) {
      const scaffold = await scaffoldPersonaFiles(workspace);
      created = scaffold.created;
    }

    console.log(JSON.stringify({ persona, workspace, created }, null, 2));
    console.log('Saved. Restart the profile to apply.');
  });
}

export async function runPersonaStatus(opts: PersonaWorkspaceCommandOptions = {}): Promise<void> {
  const { workspace, config } = await resolvePersonaTarget(opts);
  const stats = await inspectPersonaWorkspace(workspace, config);
  const [soulSnaps, userSnaps, memSnaps] = await Promise.all([
    listPersonaSnapshots(workspace, 'soul'),
    listPersonaSnapshots(workspace, 'user'),
    listPersonaSnapshots(workspace, 'memory'),
  ]);
  console.log(
    JSON.stringify(
      {
        workspace,
        compactThreshold: config.compactThreshold,
        compactTarget: config.compactTarget,
        files: {
          soul: {
            exists: stats.soul.exists,
            effectiveChars: stats.soul.effectiveChars,
            budget: stats.soul.budget,
            ratio: stats.soul.ratio,
            overThreshold: stats.soul.overThreshold,
            snapshots: soulSnaps.length,
          },
          user: {
            exists: stats.user.exists,
            effectiveChars: stats.user.effectiveChars,
            budget: stats.user.budget,
            ratio: stats.user.ratio,
            overThreshold: stats.user.overThreshold,
            snapshots: userSnaps.length,
          },
          memory: {
            exists: stats.memory.exists,
            effectiveChars: stats.memory.effectiveChars,
            budget: stats.memory.budget,
            ratio: stats.memory.ratio,
            overThreshold: stats.memory.overThreshold,
            snapshots: memSnaps.length,
          },
        },
      },
      null,
      2,
    ),
  );
}

export async function runPersonaInit(opts: PersonaWorkspaceCommandOptions = {}): Promise<void> {
  const { workspace } = await resolvePersonaTarget(opts);
  const res = await scaffoldPersonaFiles(workspace);
  console.log(JSON.stringify(res, null, 2));
}

export async function runPersonaWrite(
  rawKind: string,
  opts: PersonaWorkspaceCommandOptions & {
    preserveBoundaries?: boolean;
    reason?: string;
    content?: string;
  } = {},
): Promise<void> {
  const kind = assertKind(rawKind);
  const { workspace, config } = await resolvePersonaTarget(opts);
  const content = opts.content !== undefined ? opts.content : await readStdinUtf8();
  if (content.trim() === '') {
    throw new Error('Refusing to write empty content; provide Markdown on stdin');
  }
  const res = await writePersonaFile(workspace, kind, content, {
    preserveUserBoundaries: opts.preserveBoundaries === true,
  });
  const budget = config.budgets[kind];
  const ratio = Math.round((res.effectiveChars / budget) * 1000) / 1000;
  console.log(
    JSON.stringify(
      {
        kind: res.kind,
        changed: res.changed,
        effectiveChars: res.effectiveChars,
        budget,
        ratio,
        overThreshold: ratio >= config.compactThreshold,
        ...(res.snapshotPath ? { snapshotCreated: true } : {}),
        ...(opts.reason ? { reason: opts.reason } : {}),
      },
      null,
      2,
    ),
  );
}

export async function runPersonaSnapshots(
  rawKind: string,
  opts: PersonaWorkspaceCommandOptions = {},
): Promise<void> {
  const kind = assertKind(rawKind);
  const { workspace } = await resolvePersonaTarget(opts);
  const snapshots = await listPersonaSnapshots(workspace, kind);
  console.log(
    JSON.stringify(
      {
        kind,
        snapshots: snapshots.map((s) => s.name),
      },
      null,
      2,
    ),
  );
}

export async function runPersonaRollback(
  rawKind: string,
  opts: PersonaWorkspaceCommandOptions & { snapshot?: string } = {},
): Promise<void> {
  const kind = assertKind(rawKind);
  const { workspace, config } = await resolvePersonaTarget(opts);
  const res = await rollbackPersonaFile(workspace, kind, opts.snapshot);
  const budget = config.budgets[kind];
  const ratio = Math.round((res.effectiveChars / budget) * 1000) / 1000;
  console.log(
    JSON.stringify(
      {
        kind: res.kind,
        restoredFrom: res.restoredFrom,
        effectiveChars: res.effectiveChars,
        budget,
        ratio,
      },
      null,
      2,
    ),
  );
}

export function registerPersonaCommands(program: Command, profile: Command): void {
  profile
    .command('persona <name>')
    .description('Show or configure persona & memory (SOUL.md / USER.md / MEMORY.md) for a profile')
    .option('--enable', 'enable persona & memory and seed missing workspace files')
    .option('--disable', 'disable persona & memory (keeps workspace files intact)')
    .option('--soul-budget <chars>', 'character budget for SOUL.md (default 2500)')
    .option('--user-budget <chars>', 'character budget for USER.md (default 2000)')
    .option('--memory-budget <chars>', 'character budget for MEMORY.md (default 4000)')
    .option('--threshold <ratio>', 'compaction watermark ratio 0.60–0.95 (default 0.8)')
    .option('--target <ratio>', 'compaction target ratio (default 0.55)')
    .option('--cooldown-hours <hours>', 'cooldown hours between auto-compactions (default 24)')
    .option('--show', 'print current config and live file watermarks as JSON')
    .action(async (name: string, opts: ProfilePersonaOptions) => {
      await runProfilePersona(name, opts);
    });

  const persona = program
    .command('persona')
    .description('Manage workspace persona & memory files (SOUL.md / USER.md / MEMORY.md)');

  persona
    .command('init')
    .description('Seed missing SOUL.md, USER.md, and MEMORY.md templates in the workspace')
    .option('--workspace <path>', 'target workspace directory')
    .option('--profile <name>', 'profile name')
    .action(async (opts: PersonaWorkspaceCommandOptions) => {
      await runPersonaInit(opts);
    });

  persona
    .command('status')
    .description('Show character counts, budgets, watermark ratios, and snapshot counts')
    .option('--workspace <path>', 'target workspace directory')
    .option('--profile <name>', 'profile name')
    .action(async (opts: PersonaWorkspaceCommandOptions) => {
      await runPersonaStatus(opts);
    });

  persona
    .command('write <kind>')
    .description('Atomically write soul, user, or memory from stdin with automatic snapshot backup')
    .option('--workspace <path>', 'target workspace directory')
    .option('--profile <name>', 'profile name')
    .option('--preserve-boundaries', 'refuse writes to USER.md that alter "## 记忆边界"')
    .option('--reason <text>', 'optional audit reason printed in output')
    .action(
      async (
        kind: string,
        opts: PersonaWorkspaceCommandOptions & { preserveBoundaries?: boolean; reason?: string },
      ) => {
        await runPersonaWrite(kind, opts);
      },
    );

  persona
    .command('snapshots <kind>')
    .description('List available rollback snapshots for soul, user, or memory')
    .option('--workspace <path>', 'target workspace directory')
    .option('--profile <name>', 'profile name')
    .action(async (kind: string, opts: PersonaWorkspaceCommandOptions) => {
      await runPersonaSnapshots(kind, opts);
    });

  persona
    .command('rollback <kind>')
    .description('Restore soul, user, or memory from its latest (or named) snapshot')
    .option('--snapshot <name>', 'specific snapshot filename to restore')
    .option('--workspace <path>', 'target workspace directory')
    .option('--profile <name>', 'profile name')
    .action(
      async (kind: string, opts: PersonaWorkspaceCommandOptions & { snapshot?: string }) => {
        await runPersonaRollback(kind, opts);
      },
    );
}
