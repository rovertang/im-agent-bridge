import type { ProfileConfig } from '../config/profile-schema';
import type { PersonaConfig } from './config';
import {
  inspectPersonaWorkspace,
  truncateForBudget,
  type PersonaWorkspaceStats,
} from './store';
import { buildPersonaOperatingGuide } from './templates';

interface TrackedScopeInjection {
  userHash: string;
  memoryHash: string;
  soulNoticeHash?: string;
}

/**
 * Per-runner memory of what USER.md / MEMORY.md hashes have already been
 * injected into each conversation scope.
 *
 * Avoids repeating USER.md and MEMORY.md on every turn of a resumed session
 * unless the session resets (`/new`) or one of the files changed on disk (user
 * edit, agent write, or background compaction).
 */
export class PersonaInjectionTracker {
  private readonly scopes = new Map<string, TrackedScopeInjection>();

  get(scopeId: string): TrackedScopeInjection | undefined {
    return this.scopes.get(scopeId);
  }

  set(scopeId: string, state: TrackedScopeInjection): void {
    this.scopes.set(scopeId, state);
  }

  clear(scopeId: string): void {
    this.scopes.delete(scopeId);
  }
}

export interface PersonaContextScope {
  chatType?: 'p2p' | 'group';
}

/**
 * Fail-closed privacy boundary: `USER.md` and `MEMORY.md` are ONLY injected in
 * `personal` mode direct messages (or explicit p2p / local schedule contexts).
 * Team mode and group chats only receive `SOUL.md`.
 */
export function isPrivatePersonaContext(
  profileConfig: Pick<ProfileConfig, 'mode'>,
  scope: PersonaContextScope,
): boolean {
  if (profileConfig.mode !== 'personal') return false;
  return scope.chatType === 'p2p';
}

export interface BuildPersonaInjectionInput {
  workspace: string;
  config: PersonaConfig;
  isPrivate: boolean;
  scopeId: string;
  isFreshSession: boolean;
  tracker?: PersonaInjectionTracker;
}

export interface PersonaInjectionResult {
  /** Appended to the bridge system prompt (SOUL.md + operating rules). */
  extraSystemPrompt: string;
  /** Prepended to the user prompt when fresh or updated (USER.md + MEMORY.md). */
  contextPrefix?: string;
  stats: PersonaWorkspaceStats;
}

function pct(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

export async function buildPersonaInjection(
  input: BuildPersonaInjectionInput,
): Promise<PersonaInjectionResult> {
  const stats = await inspectPersonaWorkspace(input.workspace, input.config);
  const systemParts: string[] = [];

  if (stats.soul.exists && stats.soul.effectiveChars > 0) {
    const soulText = truncateForBudget(stats.soul.content, stats.soul.budget, 'soul').text;
    if (soulText) {
      systemParts.push(`# 人设（SOUL.md）\n\n${soulText}`);
    }
  }
  systemParts.push(buildPersonaOperatingGuide(input.isPrivate, input.config));
  const extraSystemPrompt = systemParts.join('\n\n');

  if (!input.isPrivate) {
    return { extraSystemPrompt, stats };
  }

  const prev = input.tracker?.get(input.scopeId);
  const filesChanged =
    !prev || prev.userHash !== stats.user.hash || prev.memoryHash !== stats.memory.hash;
  const shouldInjectContext = input.isFreshSession || filesChanged;

  const soulNeedsNotice =
    stats.soul.overThreshold &&
    (!prev || prev.soulNoticeHash !== stats.soul.hash);

  let contextPrefix: string | undefined;
  if (shouldInjectContext || soulNeedsNotice) {
    const blocks: string[] = [];
    blocks.push(
      `当前水位：SOUL.md ${stats.soul.effectiveChars}/${stats.soul.budget}（${pct(stats.soul.ratio)}），` +
        `USER.md ${stats.user.effectiveChars}/${stats.user.budget}（${pct(stats.user.ratio)}），` +
        `MEMORY.md ${stats.memory.effectiveChars}/${stats.memory.budget}（${pct(stats.memory.ratio)}）。`,
    );

    if (shouldInjectContext) {
      const userBody = stats.user.exists
        ? truncateForBudget(stats.user.content, stats.user.budget, 'user').text
        : '';
      if (userBody) {
        blocks.push(`### USER.md\n${userBody}`);
      }
      const memoryBody = stats.memory.exists
        ? truncateForBudget(stats.memory.content, stats.memory.budget, 'memory').text
        : '';
      if (memoryBody) {
        blocks.push(`### MEMORY.md\n${memoryBody}`);
      }
    }

    if (soulNeedsNotice) {
      const targetChars = Math.round(stats.soul.budget * input.config.compactTarget);
      blocks.push(
        `### SOUL.md 水位提醒\n` +
          `SOUL.md 当前已达预算的 ${pct(stats.soul.ratio)}（超过 ${pct(input.config.compactThreshold)} 阈值）。` +
          `请在合适时机用一句话提醒用户，并询问是否需要由你起草一份精简版（目标 ≤ ${targetChars} 字）经确认后更新。不要自行静默修改 SOUL.md。`,
      );
    }

    contextPrefix = `<persona_context>\n${blocks.join('\n\n')}\n</persona_context>`;
  }

  input.tracker?.set(input.scopeId, {
    userHash: stats.user.hash,
    memoryHash: stats.memory.hash,
    soulNoticeHash: stats.soul.overThreshold ? stats.soul.hash : prev?.soulNoticeHash,
  });

  return { extraSystemPrompt, contextPrefix, stats };
}
