import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Command } from 'commander';
import { resolveAppPaths } from '../../config/app-paths';
import { loadRootConfig, readActiveProfile } from '../../config/profile-store';
import { profileChannelKind, type ProfileConfig } from '../../config/profile-schema';
import { describeCron, nextCronRun, parseCron } from '../../schedule/cron';
import { schedulesFileFor, ScheduleStore, type ScheduleEntry } from '../../schedule/store';
import { paths } from '../../config/paths';

interface ScheduleOptions {
  profile?: string;
  /** Test seam; the CLI always uses the default root. */
  rootDir?: string;
  scope?: string;
  cron?: string;
  prompt?: string;
  title?: string;
}

async function resolveProfile(
  options: ScheduleOptions,
): Promise<{ name: string; config: ProfileConfig; profileDir: string }> {
  const rootDir = options.rootDir ?? paths.rootDir;
  const name =
    options.profile ??
    process.env.LARK_CHANNEL_PROFILE ??
    (await readActiveProfile(rootDir)) ??
    '';
  if (!name) throw new Error('no profile selected; pass --profile <name>');
  const root = await loadRootConfig(resolveAppPaths({ rootDir }).configFile);
  const config = root?.profiles[name];
  if (!config) throw new Error(`profile not found: ${name}`);
  return { name, config, profileDir: resolveAppPaths({ rootDir, profile: name }).profileDir };
}

/** Default target: the conversation the CLI runs in; for WeChat, the owner DM. */
function defaultScope(config: ProfileConfig, name: string): string {
  const fromEnv = process.env.LARK_CHANNEL_SCOPE?.trim();
  if (fromEnv) return fromEnv;
  if (profileChannelKind(config) === 'weixin') {
    const owner = config.weixin?.ownerId;
    if (owner) return `wx:dm:${owner}`;
    throw new Error('weixin profile has no weixin.ownerId; pass --scope wx:dm:<peer>');
  }
  throw new Error(
    `cannot infer a conversation for profile ${name}; run this from a chat (LARK_CHANNEL_SCOPE) or pass --scope`,
  );
}

function formatTime(date: Date): string {
  return new Intl.DateTimeFormat('sv-SE', {
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(date);
}

function summarize(entry: ScheduleEntry): string {
  const body = entry.prompt.replace(/\s+/g, ' ').trim();
  return body.length > 48 ? `${body.slice(0, 48)}…` : body;
}

async function readLastRunAt(profileDir: string): Promise<Record<string, number>> {
  try {
    const parsed = JSON.parse(await readFile(join(profileDir, 'schedule-state.json'), 'utf8')) as {
      lastRunAt?: Record<string, number>;
    };
    return parsed.lastRunAt ?? {};
  } catch {
    return {};
  }
}

export async function runScheduleAdd(options: ScheduleOptions): Promise<void> {
  if (!options.cron) throw new Error('--cron is required (5 fields: minute hour day month weekday)');
  if (!options.prompt) throw new Error('--prompt is required');
  parseCron(options.cron);
  const { name, config, profileDir } = await resolveProfile(options);
  if (profileChannelKind(config) !== 'weixin') {
    throw new Error(
      '定时任务目前只在微信 iLink 通道运行；Lark 与微信客服的调度器尚未接入',
    );
  }
  const scope = options.scope ?? defaultScope(config, name);

  const store = new ScheduleStore(schedulesFileFor(profileDir));
  const entry = await store.add({
    cron: options.cron,
    prompt: options.prompt,
    scope,
    ...(options.title ? { title: options.title } : {}),
  });

  const next = nextCronRun(entry.cron);
  console.log(`✓ 已创建定时任务 ${entry.id}`);
  console.log(`  profile: ${name}`);
  console.log(`  时间:    ${describeCron(entry.cron)}（${entry.cron}，本机时区）`);
  console.log(`  下次:    ${next ? formatTime(next) : '（一年内没有匹配时间，请检查表达式）'}`);
  console.log(`  会话:    ${entry.scope}`);
  if (entry.title) console.log(`  标题:    ${entry.title}`);
  console.log(`  内容:    ${summarize(entry)}`);
}

export async function runScheduleList(options: ScheduleOptions): Promise<void> {
  const { name, profileDir } = await resolveProfile(options);
  const store = new ScheduleStore(schedulesFileFor(profileDir));
  await store.load();
  const entries = store.list();
  if (entries.length === 0) {
    console.log(`profile ${name} 还没有定时任务。用 schedule add 创建。`);
    return;
  }
  const lastRunAt = await readLastRunAt(profileDir);
  console.log(`profile ${name} 的定时任务（共 ${entries.length} 个）：`);
  for (const entry of entries) {
    const next = entry.enabled ? nextCronRun(entry.cron) : undefined;
    const last = lastRunAt[entry.id];
    console.log(
      [
        `- ${entry.id}${entry.enabled ? '' : '（已停用）'}`,
        `  ${entry.cron}  ${describeCron(entry.cron)}`,
        `  下次: ${next ? formatTime(next) : '-'}${last ? `  上次: ${formatTime(new Date(last))}` : ''}`,
        `  会话: ${entry.scope}`,
        `  内容: ${summarize(entry)}`,
      ].join('\n'),
    );
  }
}

export async function runScheduleRemove(id: string, options: ScheduleOptions): Promise<void> {
  const { profileDir } = await resolveProfile(options);
  const store = new ScheduleStore(schedulesFileFor(profileDir));
  await store.load();
  const removed = await store.remove(id);
  console.log(removed ? `✓ 已删除定时任务 ${id}` : `未找到定时任务：${id}`);
  if (!removed) process.exitCode = 1;
}

export async function runScheduleToggle(
  id: string,
  enabled: boolean,
  options: ScheduleOptions,
): Promise<void> {
  const { profileDir } = await resolveProfile(options);
  const store = new ScheduleStore(schedulesFileFor(profileDir));
  await store.load();
  const entry = await store.setEnabled(id, enabled);
  if (!entry) {
    console.log(`未找到定时任务：${id}`);
    process.exitCode = 1;
    return;
  }
  console.log(`✓ 定时任务 ${id} 已${enabled ? '启用' : '停用'}`);
}

export function registerScheduleCommands(program: Command): void {
  const schedule = program.command('schedule').description('Manage profile-scoped recurring prompts');

  schedule
    .command('add')
    .description('Create a recurring prompt (5-field cron, local timezone)')
    .option('--profile <name>', 'profile (defaults to LARK_CHANNEL_PROFILE or the active profile)')
    .option('--cron <expr>', '5-field cron, e.g. "0 20 * * 0"')
    .option('--prompt <text>', 'what the agent should do when it fires')
    .option('--title <text>', 'short label for schedule list')
    .option('--scope <scope>', 'target conversation (defaults to LARK_CHANNEL_SCOPE or the WeChat owner DM)')
    .action(async (options: ScheduleOptions) => {
      await runScheduleAdd(options);
    });

  schedule
    .command('list')
    .description('List schedules with the next run time')
    .option('--profile <name>', 'profile (defaults to LARK_CHANNEL_PROFILE or the active profile)')
    .action(async (options: ScheduleOptions) => {
      await runScheduleList(options);
    });

  schedule
    .command('remove <id>')
    .description('Delete one schedule')
    .option('--profile <name>', 'profile (defaults to LARK_CHANNEL_PROFILE or the active profile)')
    .action(async (id: string, options: ScheduleOptions) => {
      await runScheduleRemove(id, options);
    });

  schedule
    .command('enable <id>')
    .description('Re-enable a schedule')
    .option('--profile <name>', 'profile (defaults to LARK_CHANNEL_PROFILE or the active profile)')
    .action(async (id: string, options: ScheduleOptions) => {
      await runScheduleToggle(id, true, options);
    });

  schedule
    .command('disable <id>')
    .description('Pause a schedule without deleting it')
    .option('--profile <name>', 'profile (defaults to LARK_CHANNEL_PROFILE or the active profile)')
    .action(async (id: string, options: ScheduleOptions) => {
      await runScheduleToggle(id, false, options);
    });
}
