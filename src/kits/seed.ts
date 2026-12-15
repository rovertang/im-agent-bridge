import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentKind } from '../config/profile-schema';
import { scaffoldWorkspace, type WorkspaceScaffoldResult } from '../workspace/scaffold';
import { installBundledKits, type BulkInstallResult } from './catalogue';
import { syncWorkspaceAgents } from './store';

export interface WorkspaceSeedResult {
  scaffold: WorkspaceScaffoldResult;
  kits: BulkInstallResult | undefined;
  /** Why kits were not installed, when that is worth logging. */
  kitsSkippedReason?: 'disabled' | 'no-catalogue';
}

function kitsDisabled(): boolean {
  const value = process.env.LARK_CHANNEL_NO_KITS?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

/**
 * Bring a workspace up to the "ready to chat" state: starter `AGENTS.md` plus
 * every bundled capability pack (ideas, ledger, todos, collect, schedules).
 *
 * This is what makes kits zero-step for users — they never have to run
 * `kit install` to get the built-in capabilities. Nothing is overwritten:
 * `scaffoldWorkspace` keeps an edited `AGENTS.md`, and only missing kits are
 * installed (upgrades stay explicit via `kit update`).
 */
export async function seedWorkspace(
  workspace: string,
  agentKind: AgentKind,
  options: { installKits?: boolean; now?: number } = {},
): Promise<WorkspaceSeedResult> {
  const scaffold = await scaffoldWorkspace(workspace, agentKind);
  if (options.installKits === false || kitsDisabled()) {
    return { scaffold, kits: undefined, kitsSkippedReason: 'disabled' };
  }
  const kits = await installBundledKits(workspace, options.now === undefined ? {} : { now: options.now });
  // Even when nothing new was installed, a workspace that predates the kit
  // block (or lost it) needs `AGENTS.md` to route to the packs it already has.
  await syncWorkspaceAgents(workspace);
  if (kits.installed.length === 0 && kits.skipped.length === 0 && kits.failed.length === 0) {
    return { scaffold, kits, kitsSkippedReason: 'no-catalogue' };
  }
  return { scaffold, kits };
}

/**
 * Seed only when the workspace has never been set up (no `AGENTS.md`).
 *
 * Used on profile start: a workspace the user already customised is left
 * alone, while a first run (or a workspace created by hand) gets the starter
 * contract and the built-in kits without any extra command.
 */
export async function seedWorkspaceIfUninitialized(
  workspace: string,
  agentKind: AgentKind,
): Promise<WorkspaceSeedResult | undefined> {
  if (await stat(join(workspace, 'AGENTS.md')).then(() => true, () => false)) return undefined;
  return seedWorkspace(workspace, agentKind);
}

/** One-line, user-facing summary of what a seed did. */
export function describeSeed(result: WorkspaceSeedResult): string {
  const parts: string[] = [];
  if (result.scaffold.created.length > 0) {
    parts.push(`写入 ${result.scaffold.created.join('、')}`);
  }
  if (result.kits?.installed.length) {
    parts.push(`安装能力包 ${result.kits.installed.map((kit) => kit.name).join('、')}`);
  }
  if (result.kits?.failed.length) {
    parts.push(`能力包安装失败 ${result.kits.failed.map((entry) => entry.id).join('、')}`);
  }
  return parts.join('；');
}
