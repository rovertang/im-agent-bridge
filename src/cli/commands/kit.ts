import { mkdir } from 'node:fs/promises';
import { Command } from 'commander';
import { resolveAppPaths } from '../../config/app-paths';
import { loadRootConfig, readActiveProfile } from '../../config/profile-store';
import type { AgentKind } from '../../config/profile-schema';
import {
  installKit,
  kitDataDirectory,
  listInstalledKits,
  missingDependencies,
  syncWorkspaceAgents,
  uninstallKit,
  updateKit,
} from '../../kits/store';
import { scaffoldWorkspace } from '../../workspace/scaffold';

export interface KitCommandOptions {
  rootDir?: string;
  profile?: string;
  workspace?: string;
}

export interface KitTarget {
  workspace: string;
  profile?: string;
  agentKind: AgentKind;
}

/**
 * Resolve the workspace a kit command should write to.
 *
 * Kits belong to a workspace, not to the bridge process: the agent only sees
 * them because they sit in the directory it runs in. `--workspace` wins,
 * otherwise the profile's `workspaces.default` is used, following the same
 * active-profile rule as the rest of the CLI.
 */
export async function resolveKitWorkspace(options: KitCommandOptions = {}): Promise<KitTarget> {
  const rootDir = options.rootDir ?? resolveAppPaths().rootDir;
  const configFile = resolveAppPaths({ rootDir }).configFile;
  const root = await loadRootConfig(configFile);

  let profile = options.profile;
  if (!profile) {
    const active = await readActiveProfile(rootDir);
    const names = Object.keys(root?.profiles ?? {});
    profile = active && root?.profiles[active] ? active : names.length === 1 ? names[0] : undefined;
  }
  if (!profile && !options.workspace) {
    throw new Error('请用 --profile 指定 profile，或用 --workspace 指定工作区');
  }
  if (profile && !root?.profiles[profile]) throw new Error(`profile 不存在：${profile}`);

  const config = profile ? root?.profiles[profile] : undefined;
  const agentKind: AgentKind = config?.agentKind ?? 'claude';
  if (options.workspace) {
    const workspace = options.workspace;
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    return { workspace, ...(profile ? { profile } : {}), agentKind };
  }
  const workspace = config?.workspaces?.default;
  if (!workspace) {
    throw new Error(
      `profile ${profile} 没有默认工作区（workspaces.default）；先创建带 --workspace 的 profile，或用 --workspace 指定`,
    );
  }
  return { workspace, profile: profile!, agentKind };
}

export async function runKitInstall(directory: string, options: KitCommandOptions & { force?: boolean } = {}) {
  const target = await resolveKitWorkspace(options);
  // The routing block only exists inside AGENTS.md, so make sure the starter
  // contract is there even for workspaces that predate the scaffold.
  await scaffoldWorkspace(target.workspace, target.agentKind);
  const { manifest, replaced } = await installKit(target.workspace, directory, { force: options.force });
  const data = kitDataDirectory(target.workspace, manifest.id);
  console.log(
    `${replaced ? '已更新' : '已安装'} ${manifest.name}（${manifest.id} v${manifest.version}）→ ${target.workspace}`,
  );
  console.log(`规则：kits/${manifest.id}/AGENTS.md；数据：kits/${manifest.id}/data`);
  if (manifest.requires?.python) console.log(`运行环境：Python ${manifest.requires.python}+`);
  if (manifest.dependsOn?.length) {
    const installed = new Set((await listInstalledKits(target.workspace)).map((kit) => kit.id));
    const absent = manifest.dependsOn.filter((id) => !installed.has(id));
    console.log(
      absent.length > 0
        ? `依赖能力包：${manifest.dependsOn.join('、')}（未安装：${absent.join('、')}，相关章节会标“未安装，已跳过”）`
        : `依赖能力包：${manifest.dependsOn.join('、')}`,
    );
  }
  return { ...manifest, workspace: target.workspace, data };
}

export async function runKitUpdate(
  directory: string,
  options: KitCommandOptions & { force?: boolean } = {},
) {
  const target = await resolveKitWorkspace(options);
  const { manifest, report } = await updateKit(target.workspace, directory, {
    force: options.force === true,
  });
  console.log(`已更新 ${manifest.name}（${manifest.id} v${manifest.version}），data/ 未改动`);
  for (const [label, files] of [
    ['新增', report.added],
    ['替换', report.updated],
    ['已合并本地修改', report.merged],
    ['保留本地版本（新版本写到 <文件>.new）', report.kept],
    ['移除', report.removed],
  ] as const) {
    if (files.length > 0) console.log(`- ${label}：${files.join('、')}`);
  }
  for (const conflict of report.conflicts) {
    console.log(`- 冲突：${conflict.file} 保留你的版本，合并结果见 ${conflict.newFile}（需手工处理冲突标记）`);
  }
  return { ...manifest, workspace: target.workspace, report };
}

export async function runKitList(options: KitCommandOptions & { json?: boolean } = {}) {
  const target = await resolveKitWorkspace(options);
  const kits = await listInstalledKits(target.workspace);
  if (options.json) {
    // File hashes are merge bookkeeping, not something callers need.
    const visible = kits.map(({ files: _files, ...kit }) => kit);
    console.log(
      JSON.stringify({
        workspace: target.workspace,
        ...(target.profile ? { profile: target.profile } : {}),
        kits: visible,
      }),
    );
    return kits;
  }
  if (kits.length === 0) {
    console.log(`未安装能力包：${target.workspace}`);
    return kits;
  }
  console.log(`已安装能力包（${target.workspace}）`);
  const missing = missingDependencies(kits);
  for (const kit of kits) {
    const detail = kit.description ? `：${kit.description}` : '';
    const absent = missing.get(kit.id);
    console.log(`- ${kit.id} v${kit.version} ${kit.name}${detail}${absent ? `（缺少依赖：${absent.join('、')}）` : ''}`);
  }
  return kits;
}

export async function runKitUninstall(
  id: string,
  options: KitCommandOptions & { purgeData?: boolean } = {},
) {
  const target = await resolveKitWorkspace(options);
  await uninstallKit(target.workspace, id, { purgeData: options.purgeData === true });
  console.log(`已卸载 ${id}${options.purgeData ? '（含 data/）' : ''}`);
}

export async function runKitSync(options: KitCommandOptions = {}) {
  const target = await resolveKitWorkspace(options);
  const { changed } = await syncWorkspaceAgents(target.workspace);
  console.log(changed ? `已刷新 ${target.workspace}/AGENTS.md 的能力包区块` : 'AGENTS.md 能力包区块已是最新');
  return { changed, workspace: target.workspace };
}

export async function runKitInstallMany(
  directories: readonly string[],
  options: KitCommandOptions & { force?: boolean } = {},
) {
  const results = [];
  for (const directory of directories) results.push(await runKitInstall(directory, options));
  return results;
}

export function registerKitCommands(program: Command): void {
  const kit = program.command('kit').description('管理 Agent 模式的能力包（安装进 profile 工作区）');
  const common = (sub: Command) => {
    sub.option('--profile <name>', '目标 profile（默认活动 profile）');
    sub.option('--workspace <path>', '直接指定工作区，覆盖 profile 的默认工作区');
    return sub;
  };
  common(kit.command('install <directory...>').option('--force', '已安装时改为更新（保留 data/）'))
    .action(async (directories: string[], opts: KitCommandOptions & { force?: boolean }) => {
    // `kit install kits/* --profile wx` installs the whole catalogue in one go.
    await runKitInstallMany(directories, opts);
  });
  common(kit.command('update <directory...>').option('--force', '用新版本覆盖本地改动（保留 data/）'))
    .action(async (directories: string[], opts: KitCommandOptions & { force?: boolean }) => {
      for (const directory of directories) await runKitUpdate(directory, opts);
    });
  common(kit.command('list').option('--json', '输出 JSON'))
    .action(async (opts: KitCommandOptions & { json?: boolean }) => {
      await runKitList(opts);
    });
  common(kit.command('sync')).action(async (opts: KitCommandOptions) => {
    await runKitSync(opts);
  });
  common(kit.command('uninstall <id>').option('--purge-data', '同时删除 kits/<id>/data'))
    .action(async (id: string, opts: KitCommandOptions & { purgeData?: boolean }) => {
      await runKitUninstall(id, opts);
    });
}
