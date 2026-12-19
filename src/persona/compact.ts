import type { AgentCapability } from '../agent/capability';
import type { ProfileConfig } from '../config/profile-schema';
import { log } from '../core/logger';
import { resolveModelArg } from '../agent/models';
import type { AccessDecision } from '../policy/access';
import { evaluateRunPolicy, type ScopeContext } from '../policy/run-policy';
import type { RunExecutor } from '../runtime/run-executor';
import { bridgeCliPath } from '../schedule/context';
import type { PersonaConfig, PersonaFileKind } from './config';
import {
  inspectPersonaWorkspace,
  readPersonaState,
  writePersonaState,
  type PersonaFileStats,
  type PersonaState,
  type PersonaWorkspaceStats,
} from './store';

/** Files eligible for automatic background compaction. SOUL.md is excluded on purpose. */
export const AUTO_COMPACT_KINDS: readonly PersonaFileKind[] = ['memory', 'user'];

export interface PersonaCompactionPlan {
  targets: PersonaFileStats[];
  stats: PersonaWorkspaceStats;
  state: PersonaState;
}

export async function planPersonaCompaction(
  workspace: string,
  config: PersonaConfig,
  now: number = Date.now(),
): Promise<PersonaCompactionPlan> {
  const [stats, state] = await Promise.all([
    inspectPersonaWorkspace(workspace, config),
    readPersonaState(workspace),
  ]);
  const cooldownMs = config.cooldownHours * 3_600_000;
  const targets: PersonaFileStats[] = [];

  for (const kind of AUTO_COMPACT_KINDS) {
    const file = stats[kind];
    if (!file.overThreshold) continue;
    const prev = state.compactions[kind];
    if (prev) {
      // Never re-run on identical bytes, and respect the cooldown window so a
      // dense file that remains above threshold cannot thrash.
      if (prev.lastCompactedHash === file.hash) continue;
      if (now - prev.lastCompactedAt < cooldownMs) continue;
    }
    targets.push(file);
  }

  return { targets, stats, state };
}

function formatDateIso(at: Date): string {
  const y = at.getFullYear();
  const m = String(at.getMonth() + 1).padStart(2, '0');
  const d = String(at.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function pct(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

export function buildPersonaCompactionPrompt(
  targets: readonly PersonaFileStats[],
  config: PersonaConfig,
  nowDate: Date = new Date(),
): string {
  const today = formatDateIso(nowDate);
  const targetLines = targets.map((file) => {
    const targetChars = Math.round(file.budget * config.compactTarget);
    const writeCmd =
      file.kind === 'user'
        ? `printf '%s' "$CONTENT" | "$LARK_CHANNEL_NODE" "$LARK_CHANNEL_CLI" persona write user --preserve-boundaries --reason "watermark-compaction"`
        : `printf '%s' "$CONTENT" | "$LARK_CHANNEL_NODE" "$LARK_CHANNEL_CLI" persona write memory --reason "watermark-compaction"`;
    return [
      `- \`${file.filename}\`：当前 ${file.effectiveChars}/${file.budget} 字（${pct(file.ratio)}），目标压缩至 ≤ ${targetChars} 字（${pct(config.compactTarget)}）。`,
      `  写入命令：\`${writeCmd}\``,
    ].join('\n');
  });

  return [
    '# 系统后台任务：记忆与画像水位整理',
    '',
    `今天日期：${today}。这是一次无人值守的后台整理任务，不要反问用户、不要等待确认。`,
    '',
    '## 本次待整理文件',
    ...targetLines,
    '',
    '## 只允许执行的四个整理动作',
    '1. **过期清理**：对照今天日期，删除 `## 近期动态` 中已过期且无长期价值的临时状态。',
    '2. **合并去重**：把语义重复或高度相近的多条内容合并为更精炼的一条，保留最新日期戳 `[YYYY-MM-DD]`。',
    '3. **提炼晋升**：把反复出现或明显具有长期价值的条目精炼保留到长期区块，去掉口水修饰语。',
    '4. **冲突消解与控长**：新旧事实冲突时以最新日期为准；整理后把有效字数压缩到上述目标字数以内。',
    '',
    '## 严格护栏',
    '- **严禁脑补**：只能基于原文件中明确出现的事实做合并与删减，禁止编造新事实或新标签。',
    '- **严禁修改 `SOUL.md`**：绝对不要读取改写 `SOUL.md`。',
    '- **严禁修改 `USER.md` 的 `## 记忆边界` 区块**：如整理 `USER.md`，必须逐字保留 `## 记忆边界` 及其全部内容（CLI 会校验）。',
    '- 必须通过上面给出的 `persona write` 命令写入（该命令会自动创建历史快照并原子落盘），不要直接覆盖文件。',
    '',
    '## 输出要求',
    '- 如果确实无法精简且未写入任何变更，只输出：`NO_CHANGES`',
    '- 如果写入了更新，只输出 2~4 行简洁纯文本中文摘要（不要输出 XML 标签或绝对路径），说明哪个文件从多少%精简到多少%、合并/清理了什么，最后附一句：`如需恢复，请回复「撤销上次记忆整理」。`',
  ].join('\n');
}

export interface RunPersonaCompactionInput {
  workspace: string;
  scopeId: string;
  scope: ScopeContext;
  access: AccessDecision;
  capability: AgentCapability;
  profileConfig: ProfileConfig;
  executor: RunExecutor;
  profileName: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface RunPersonaCompactionResult {
  ran: boolean;
  changed: boolean;
  summary?: string;
}

/**
 * Check watermark thresholds and, when `MEMORY.md` or `USER.md` exceeds its
 * budget ratio (outside cooldown), execute an isolated background compaction
 * run that never pollutes the user's active conversation session.
 */
export async function runPersonaCompactionIfNeeded(
  input: RunPersonaCompactionInput,
): Promise<RunPersonaCompactionResult> {
  const persona = input.profileConfig.persona;
  if (!persona?.enabled) return { ran: false, changed: false };
  if (input.profileConfig.mode !== 'personal') return { ran: false, changed: false };

  const nowMs = (input.now ?? Date.now)();
  const plan = await planPersonaCompaction(input.workspace, persona, nowMs);
  if (plan.targets.length === 0) return { ran: false, changed: false };

  // Record cooldown timestamp upfront so a failed or interrupted compaction
  // cannot spin in a tight loop on subsequent messages.
  const nextState: PersonaState = {
    compactions: { ...plan.state.compactions },
  };
  for (const target of plan.targets) {
    nextState.compactions[target.kind] = {
      lastCompactedAt: nowMs,
      lastCompactedHash: target.hash,
      lastCompactedChars: target.effectiveChars,
    };
  }
  await writePersonaState(input.workspace, nextState);

  const prompt = buildPersonaCompactionPrompt(plan.targets, persona, new Date(nowMs));
  const policy = evaluateRunPolicy({
    scope: input.scope,
    attachments: [],
    prompt,
    requestedCwd: input.workspace,
    cwdRealpath: input.workspace,
    access: input.access,
    capability: input.capability,
    profileConfig: input.profileConfig,
    now: nowMs,
    codexHome: input.profileConfig.codex?.codexHome,
    inheritCodexHome: input.profileConfig.codex?.inheritCodexHome,
  });
  if (!policy.ok) {
    log.warn('persona', 'compact-policy-rejected', {
      profile: input.profileName,
      code: policy.rejectReason.code,
    });
    return { ran: false, changed: false };
  }

  const cliPath = bridgeCliPath();
  const env: NodeJS.ProcessEnv = {
    LARK_CHANNEL_NODE: process.execPath,
    ...(cliPath ? { LARK_CHANNEL_CLI: cliPath } : {}),
    LARK_CHANNEL_PROFILE: input.profileName,
    LARK_CHANNEL_SCOPE: input.scopeId,
    ...input.env,
    LARK_CHANNEL_WORKSPACE: input.workspace,
  };

  log.info('persona', 'compact-start', {
    profile: input.profileName,
    targets: plan.targets.map((t) => `${t.kind}:${t.effectiveChars}/${t.budget}`),
  });

  let execution;
  try {
    execution = await input.executor.submit({
      scopeId: `${input.scopeId}:persona-compact`,
      policy,
      model: resolveModelArg(
        input.profileConfig.agentKind,
        input.profileConfig.preferences.model,
      ),
      env,
      observability: {
        profile: input.profileName,
        agent: input.capability.agentId,
        source: 'persona-compact',
        stage: 'compact',
      },
    });
  } catch (err) {
    log.warn('persona', 'compact-submit-failed', {
      profile: input.profileName,
      err: err instanceof Error ? err.message : String(err),
    });
    return { ran: false, changed: false };
  }

  let streamedText = '';
  let finalText: string | undefined;
  let errorMessage: string | undefined;
  try {
    for await (const evt of execution.subscribe()) {
      if (evt.type === 'text') streamedText += evt.delta;
      else if (evt.type === 'final_text') finalText = evt.content;
      else if (evt.type === 'error') errorMessage = evt.message;
    }
  } catch (err) {
    log.warn('persona', 'compact-stream-failed', {
      profile: input.profileName,
      err: err instanceof Error ? err.message : String(err),
    });
    return { ran: true, changed: false };
  }

  const afterStats = await inspectPersonaWorkspace(input.workspace, persona);
  let anyChanged = false;
  for (const target of plan.targets) {
    const after = afterStats[target.kind];
    if (after.hash !== target.hash) anyChanged = true;
    nextState.compactions[target.kind] = {
      lastCompactedAt: (input.now ?? Date.now)(),
      lastCompactedHash: after.hash,
      lastCompactedChars: after.effectiveChars,
    };
  }
  await writePersonaState(input.workspace, nextState);

  if (errorMessage) {
    log.warn('persona', 'compact-error', {
      profile: input.profileName,
      error: errorMessage,
    });
    return { ran: true, changed: anyChanged };
  }

  const rawText = (finalText ?? streamedText).trim();
  log.info('persona', 'compact-done', {
    profile: input.profileName,
    changed: anyChanged,
    after: plan.targets.map((t) => {
      const a = afterStats[t.kind];
      return `${t.kind}:${a.effectiveChars}/${a.budget}`;
    }),
  });

  if (!anyChanged || rawText === '' || rawText === 'NO_CHANGES') {
    return { ran: true, changed: anyChanged };
  }
  return { ran: true, changed: true, summary: rawText };
}
