import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentKind } from '../config/profile-schema';
import { writeFileAtomic } from '../platform/atomic-write';

/**
 * Starter contract for a profile workspace.
 *
 * Customisation lives in the workspace, not in the bridge: AGENTS.md describes
 * how the agent should behave for this deployment, and the bridge only keeps
 * passing messages. The template is intentionally generic — it documents the
 * conventions that make chat-driven capture work (draft, confirm, then write)
 * without prescribing any particular business.
 */
export const WORKSPACE_AGENTS_TEMPLATE = `# 工作区约定

这个目录是 IM 桥接 agent 的工作区：飞书/微信里的消息会在这里被处理，产出也留在这里。

## 每条消息先做三件事

1. 判断属于哪个业务（记账、想法、项目……）。
2. 对应目录里有自己的 \`AGENTS.md\` 时，先读它再动手。
3. 信息不够就问一句，不要猜。

## 目录（按需增删）

- \`inbox/\`：草稿、未确认的整理稿，可以随时改或删。
- \`notes/\`：确认后的笔记。
- \`kits/\`：用 \`kit install\` 安装的能力包（记账、想法、待办、收集、定时报告），
  每个包自带 \`AGENTS.md\`、工具和 \`data/\`；不要手改包内代码，也不要另建同名业务目录。
- 其他业务目录自建，并在目录里放一份 \`AGENTS.md\` 说明规则。

## 记录类流程（记账、想法、待办通用）

1. **先复述**：把要写的内容用一段话讲清楚（日期、金额、方向、标题……）。
2. **等确认**：只有用户明确回「确认 / 落盘 / 可以」才写正式文件。
3. **先草稿**：内容长或不确定时，先写到 \`inbox/\`，确认后再并入正式文件。
4. **回执用相对路径**：例如「已保存到 \`ledger/2026-12.md\`」，不要输出绝对路径。
5. **改动**：用户说「改……」时改草稿或最近一次记录，改完重新复述，不要直接追加。

## 禁止

- 未确认就写正式文件。
- 覆盖或删除已有记录；需要修订时新增一条并注明。
- 编造金额、日期、分类；缺失就问。
- 在回复里输出 XML 标签、绝对路径或本机内部状态。

## 定时任务

用户说"每天 / 每周 / 每隔… 做…"时，用系统提示里的 bridge CLI 创建定时任务，不要只记在对话里。
到点后的运行和普通对话用同一套规则：产物照常落盘，但不要反问用户、不要等确认——那时没有人在旁边。

## 会话

\`/new\` 会清空对话上下文，但文件不会丢。每次开始时先看目录里最新的文件，不要假设自己记得。
`;

export const AGENTS_FILE = 'AGENTS.md';

/**
 * Claude Code reads CLAUDE.md, not AGENTS.md. A one-line import keeps a single
 * source of truth for every backend (DSH and Codex read AGENTS.md directly).
 * Composed from {@link AGENTS_FILE} so security scanners do not read the
 * import marker as an email address.
 */
export const WORKSPACE_CLAUDE_IMPORT = `@${AGENTS_FILE}\n`;

export interface WorkspaceScaffoldResult {
  workspace: string;
  /** File names written by this call; empty when the workspace was already seeded. */
  created: string[];
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Make sure `workspace` exists and carries the starter contract.
 *
 * Never overwrites an existing AGENTS.md / CLAUDE.md: users are expected to
 * edit these files, and re-running profile create must stay idempotent.
 */
export async function scaffoldWorkspace(
  workspace: string,
  agentKind: AgentKind,
): Promise<WorkspaceScaffoldResult> {
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  const created: string[] = [];

  const agentsFile = join(workspace, 'AGENTS.md');
  if (!(await exists(agentsFile))) {
    await writeFileAtomic(agentsFile, WORKSPACE_AGENTS_TEMPLATE, { mode: 0o600 });
    created.push('AGENTS.md');
  }

  if (agentKind === 'claude') {
    const claudeFile = join(workspace, 'CLAUDE.md');
    if (!(await exists(claudeFile))) {
      await writeFileAtomic(claudeFile, WORKSPACE_CLAUDE_IMPORT, { mode: 0o600 });
      created.push('CLAUDE.md');
    }
  }

  return { workspace, created };
}
