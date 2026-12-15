import { setProfileHandler } from '../cli/commands/plugin';
import { scaffoldWorkspace } from '../workspace/scaffold';
import { resolveKitWorkspace, type KitTarget } from '../cli/commands/kit';
import { listPlugins, pluginSettings, savePluginSettings, resolveScript, readManifest, pluginDirectory } from '../plugins/store';
import { kitsCatalogueDir, listBundledKits } from '../kits/catalogue';
import {
  installKit,
  listInstalledKits,
  missingDependencies,
  syncWorkspaceAgents,
  uninstallKit,
} from '../kits/store';
import { kitId } from '../kits/manifest';
import { resolveAppPaths as resolvePluginPaths } from '../config/app-paths';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { log } from '../core/logger';
import { readActiveProfile } from '../config/profile-store';
import type { MutableProfileState } from '../config/config-ops';
import consoleHtml from './generated/index.html';
import {
  addBotToChatView,
  meetingJoin,
  meetingPreflight,
  meetingLeave,
  meetingsView,
  applyConfig,
  applyConfigToDisk,
  buildConfigView,
  listChats,
  loadProfileState,
  mutateAccess,
  userAuthStatus,
  userChatsView,
  userLoginComplete,
  userLoginStart,
} from './api';
import { activateProfile, listBots, listProfiles } from './fleet';
import { onboardCreate, onboardState, onboardValidate } from './onboard';
import { finishQrRegistration, qrStatus, startQrRegistration } from './qr-register';
import {
  checkToken,
  HttpError,
  isLocalRequest,
  readJsonBody,
  sendHtml,
  sendJson,
} from './http';
import type { Controls } from '../commands';
import type { UiServerDeps, UiServerHandle } from './types';

const DEFAULT_HOST = '127.0.0.1';

/**
 * Start the supervisor's single management console. Binds 127.0.0.1, mints a
 * random per-process token gating every `/api/*` call, rejects non-localhost /
 * cross-origin. Backed by the supervisor: it can list/start/stop/configure any
 * profile in-process (online → live; offline → written to disk).
 */
export async function startUiServer(deps: UiServerDeps): Promise<UiServerHandle> {
  const host = deps.host ?? DEFAULT_HOST;
  const token = randomBytes(32).toString('hex');

  const server = createServer((req, res) => {
    handle(req, res, deps, token).catch((err) => {
      log.warn('ui', 'request-failed', { err: String(err) });
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
      else res.end();
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(deps.port ?? 0, host, () => resolve((server.address() as AddressInfo).port));
  });

  const url = `http://${host}:${port}/?token=${token}`;
  log.info('ui', 'listening', { url: `http://${host}:${port}` });

  return {
    url,
    token,
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  deps: UiServerDeps,
  token: string,
): Promise<void> {
  if (!isLocalRequest(req)) {
    sendJson(res, 403, { error: 'forbidden' });
    return;
  }
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;

  if (!path.startsWith('/api/')) {
    if (path === '/' || path === '/index.html') sendHtml(res, consoleHtml);
    else sendJson(res, 404, { error: 'not found' });
    return;
  }

  if (!checkToken(req, url, token)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }

  try {
    await route(req, res, deps, url);
  } catch (err) {
    if (err instanceof HttpError) {
      sendJson(res, err.status, { error: err.message });
      return;
    }
    throw err;
  }
}

/** Resolve the target profile's state + whether edits apply live (online). */
async function resolveTargetState(
  deps: UiServerDeps,
  url: URL,
): Promise<{ state: MutableProfileState; live: boolean; controls?: Controls }> {
  const profile = url.searchParams.get('profile') ?? (await readActiveProfile(deps.rootDir));
  if (!profile) throw new HttpError(400, 'no profile');
  const controls = deps.supervisor.controlsFor(profile);
  if (controls) return { state: controls, live: true, controls };
  return { state: await loadProfileState(profile, deps.rootDir), live: false };
}

/**
 * Resolve the workspace a kit action targets.
 *
 * Kits live in the profile's default workspace; `resolveKitWorkspace` is the
 * CLI's existing authority for that lookup. Its errors are CLI-shaped, so map
 * "profile missing" to 404 and everything else (no default workspace, bad
 * config) to a readable 400.
 */
async function resolveKitTarget(deps: UiServerDeps, profile?: string): Promise<KitTarget> {
  try {
    return await resolveKitWorkspace({ rootDir: deps.rootDir, profile });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/profile 不存在/.test(message)) throw new HttpError(404, message);
    if (message.includes('没有默认工作区')) {
      throw new HttpError(
        400,
        `profile${profile ? ` ${profile}` : ''} 没有默认工作区（workspaces.default），请先为它配置工作区`,
      );
    }
    throw new HttpError(400, message);
  }
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  deps: UiServerDeps,
  url: URL,
): Promise<void> {
  const path = url.pathname;
  const method = req.method ?? 'GET';
  const g = method === 'GET';
  const p = method === 'POST';
  const sup = deps.supervisor;

  if (path === '/api/status' && g) {
    sendJson(res, 200, {
      hosted: true,
      version: deps.version,
      activeProfile: await readActiveProfile(deps.rootDir),
      online: sup.list().length,
    });
    return;
  }

  // --- online channels ---
  if (path === '/api/bots' && g) {
    sendJson(res, 200, { bots: listBots(sup, deps.version, Date.now()) });
    return;
  }

  // --- profiles ---
  if (path === '/api/profiles' && g) {
    sendJson(res, 200, { profiles: await listProfiles(sup, deps.rootDir) });
    return;
  }
  if (path === '/api/plugins' && g) {
    const manifests = await listPlugins(resolvePluginPaths({ rootDir: deps.rootDir }).rootDir);
    const root = resolvePluginPaths({ rootDir: deps.rootDir }).rootDir;
    const plugins = await Promise.all(manifests.map(async ({ id, name, version }) => {
      const settings = await pluginSettings(root, id);
      const ready = await resolveScript(root, { kind: 'script', plugin: id }).then(() => true, () => false);
      return { id, name, version, enabled: settings.enabled !== false, ready };
    }));
    sendJson(res, 200, { plugins });
    return;
  }
  if (path === '/api/plugins/config' && (g || p)) {
    const root = resolvePluginPaths({ rootDir: deps.rootDir }).rootDir;
    const body = p ? (await readJsonBody(req)) as { id?: string; profile?: string; config?: unknown } : undefined;
    const id = body?.id ?? url.searchParams.get('id');
    const profile = body?.profile ?? url.searchParams.get('profile') ?? undefined;
    if (!id) throw new HttpError(400, 'plugin id required');
    await readManifest(pluginDirectory(root, id));
    const settings = await pluginSettings(root, id);
    if (p) {
      if (!body?.config || typeof body.config !== 'object' || Array.isArray(body.config)) throw new HttpError(400, 'Invalid plugin config');
      const nextConfig = body.config as Record<string, unknown>;
      if (profile) {
        const nextProfiles = { ...settings.profiles };
        if (Object.keys(nextConfig).length > 0) nextProfiles[profile] = nextConfig;
        else delete nextProfiles[profile];
        const next = { ...settings };
        if (Object.keys(nextProfiles).length > 0) next.profiles = nextProfiles;
        else delete next.profiles;
        await savePluginSettings(root, id, next);
      } else {
        await savePluginSettings(root, id, { ...settings, config: nextConfig });
      }
      sendJson(res, 200, { ok: true });
    } else if (profile) {
      const override = settings.profiles?.[profile] ?? {};
      sendJson(res, 200, {
        config: override,
        base: settings.config ?? {},
        effective: { ...(settings.config ?? {}), ...override },
      });
    } else {
      sendJson(res, 200, { config: settings.config ?? {} });
    }
    return;
  }
  // --- kits（能力包）: installed in the profile's default workspace ---
  if (path === '/api/kits' && g) {
    const target = await resolveKitTarget(deps, url.searchParams.get('profile') ?? undefined);
    const kits = await listInstalledKits(target.workspace);
    const missing = missingDependencies(kits);
    const installedIds = new Set(kits.map((kit) => kit.id));
    const available = (await listBundledKits())
      .filter((kit) => !installedIds.has(kit.id))
      .map(({ id, name, version, description, requires }) => ({
        id,
        name,
        version,
        description,
        ...(requires ? { requires } : {}),
      }));
    sendJson(res, 200, {
      workspace: target.workspace,
      kits: kits.map(({ id, name, version, description, installedAt, dependsOn }) => ({
        id,
        name,
        version,
        description,
        installedAt,
        dependsOn,
        missingDeps: missing.get(id) ?? [],
      })),
      available,
    });
    return;
  }
  if (path === '/api/kits/install' && p) {
    const body = (await readJsonBody(req)) as { profile?: unknown; id?: unknown };
    const profile = typeof body.profile === 'string' ? body.profile.trim() : '';
    const requested = typeof body.id === 'string' ? body.id.trim() : '';
    if (!profile) throw new HttpError(400, '缺少 profile 参数');
    if (!requested) throw new HttpError(400, '缺少能力包 id');
    const target = await resolveKitTarget(deps, profile);

    // Only bundled kits are installable from the console: the source directory
    // comes from the catalogue, never from the request body.
    const catalogue = await kitsCatalogueDir();
    const manifest = (await listBundledKits()).find((kit) => kit.id === requested);
    if (!catalogue || !manifest) throw new HttpError(404, `没有找到内置能力包：${requested}`);
    try {
      // Match `kit install`: the routing block only exists inside AGENTS.md, so
      // make sure the starter contract is there before installing.
      await scaffoldWorkspace(target.workspace, target.agentKind);
      await installKit(target.workspace, join(catalogue, manifest.id));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('已安装')) {
        throw new HttpError(409, `能力包已安装：${manifest.id}；请用 kit update 升级`);
      }
      throw new HttpError(400, message);
    }
    sendJson(res, 200, { ok: true });
    return;
  }
  if (path === '/api/kits/uninstall' && p) {
    const body = (await readJsonBody(req)) as { profile?: unknown; id?: unknown; purgeData?: unknown };
    const profile = typeof body.profile === 'string' ? body.profile.trim() : '';
    const requested = typeof body.id === 'string' ? body.id.trim() : '';
    if (!profile) throw new HttpError(400, '缺少 profile 参数');
    if (!requested) throw new HttpError(400, '缺少能力包 id');
    let id: string;
    try {
      id = kitId(requested);
    } catch {
      throw new HttpError(400, `能力包 id 无效：${requested}`);
    }
    const target = await resolveKitTarget(deps, profile);
    try {
      await uninstallKit(target.workspace, id, { purgeData: body.purgeData === true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('未安装')) throw new HttpError(404, message);
      if (message.includes('已有数据')) {
        throw new HttpError(409, '该能力包已有数据，确认一并删除请勾选删除数据');
      }
      throw new HttpError(400, message);
    }
    sendJson(res, 200, { ok: true });
    return;
  }
  if (path === '/api/kits/sync' && p) {
    const body = (await readJsonBody(req)) as { profile?: unknown };
    const profile = typeof body.profile === 'string' ? body.profile.trim() : '';
    if (!profile) throw new HttpError(400, '缺少 profile 参数');
    const target = await resolveKitTarget(deps, profile);
    try {
      const { changed } = await syncWorkspaceAgents(target.workspace);
      sendJson(res, 200, { changed });
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    return;
  }
  if (path === '/api/profiles/handler' && p) {
    const body = (await readJsonBody(req)) as { profile?: string; handler?: unknown };
    if (!body.profile || !body.handler) throw new HttpError(400, 'profile and handler required');
    await setProfileHandler(body.profile, body.handler, deps.rootDir);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (path === '/api/profiles/start' && p) {
    const body = (await readJsonBody(req)) as { profile?: string };
    if (!body.profile) throw new HttpError(400, 'profile is required');
    try {
      await sup.startProfile(body.profile);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    sendJson(res, 200, { ok: true, profile: body.profile });
    return;
  }
  if (path === '/api/profiles/stop' && p) {
    const body = (await readJsonBody(req)) as { profile?: string };
    if (!body.profile) throw new HttpError(400, 'profile is required');
    await sup.stopProfile(body.profile);
    sendJson(res, 200, { ok: true, profile: body.profile });
    return;
  }
  if (path === '/api/profiles/activate' && p) {
    const body = (await readJsonBody(req)) as { profile?: string };
    if (!body.profile) throw new HttpError(400, 'profile is required');
    sendJson(res, 200, await activateProfile(body.profile, deps.rootDir));
    return;
  }
  if (path === '/api/profiles/validate' && p) {
    sendJson(res, 200, await onboardValidate(await readJsonBody(req)));
    return;
  }
  if (path === '/api/profiles/qr/start' && p) {
    sendJson(res, 200, await startQrRegistration(deps.rootDir));
    return;
  }
  if (path === '/api/profiles/qr/status' && g) {
    const sessionId = url.searchParams.get('sessionId');
    if (!sessionId) throw new HttpError(400, 'sessionId is required');
    sendJson(res, 200, qrStatus(sessionId));
    return;
  }
  if (path === '/api/profiles/qr/finish' && p) {
    sendJson(res, 200, await finishQrRegistration(await readJsonBody(req), deps.rootDir));
    return;
  }
  if (path === '/api/profiles' && p) {
    sendJson(res, 200, await onboardCreate(await readJsonBody(req), deps.rootDir));
    return;
  }
  if (path === '/api/onboard/state' && g) {
    sendJson(res, 200, await onboardState(deps.rootDir));
    return;
  }

  // --- per-profile config ---
  if (path === '/api/config' && g) {
    const { state, live } = await resolveTargetState(deps, url);
    sendJson(res, 200, buildConfigView(state, live));
    return;
  }
  if (path === '/api/config' && p) {
    const { state, live, controls } = await resolveTargetState(deps, url);
    const body = await readJsonBody(req);
    sendJson(res, 200, live && controls ? await applyConfig(controls, body) : await applyConfigToDisk(state, body));
    return;
  }
  if (path === '/api/access' && p) {
    const { state } = await resolveTargetState(deps, url);
    sendJson(res, 200, await mutateAccess(state, await readJsonBody(req)));
    return;
  }
  if (path === '/api/chats' && g) {
    const profile = url.searchParams.get('profile') ?? (await readActiveProfile(deps.rootDir));
    sendJson(res, 200, await listChats(profile ? sup.channelFor(profile) : undefined));
    return;
  }

  // --- "我的群": owner's groups via user identity (lark-cli device-flow auth) ---
  if (path === '/api/auth/status' && g) {
    const profile = url.searchParams.get('profile') ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'no profile');
    sendJson(res, 200, await userAuthStatus(profile, deps.rootDir));
    return;
  }
  if (path === '/api/auth/login/start' && p) {
    const body = (await readJsonBody(req)) as { profile?: string; scopes?: unknown };
    const profile = body.profile ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'profile is required');
    const scopes = Array.isArray(body.scopes)
      ? body.scopes.filter((s): s is string => typeof s === 'string')
      : undefined;
    sendJson(res, 200, await userLoginStart(profile, deps.rootDir, scopes));
    return;
  }
  if (path === '/api/auth/login/complete' && p) {
    const body = (await readJsonBody(req)) as { profile?: string; deviceCode?: string };
    const profile = body.profile ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'profile is required');
    sendJson(res, 200, await userLoginComplete(profile, deps.rootDir, body));
    return;
  }
  if (path === '/api/user-chats' && g) {
    const profile = url.searchParams.get('profile') ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'no profile');
    const query = url.searchParams.get('query') ?? undefined;
    const pageToken = url.searchParams.get('pageToken') ?? undefined;
    sendJson(res, 200, await userChatsView(profile, deps.rootDir, sup.channelFor(profile), { query, pageToken }));
    return;
  }
  if (path === '/api/chats/add-bot' && p) {
    const body = (await readJsonBody(req)) as { profile?: string; chatId?: string };
    const profile = body.profile ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'profile is required');
    sendJson(res, 200, await addBotToChatView(profile, deps.rootDir, body));
    return;
  }

  // --- in-meeting agent (智能体入会) ---
  if (path === '/api/meetings' && g) {
    const profile = url.searchParams.get('profile') ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'no profile');
    const controls = sup.controlsFor(profile);
    // Falls back to disk config so a stopped profile still reports why it's
    // unavailable rather than looking broken.
    const enabled = controls
      ? controls.profileConfig.meeting.enabled
      : (await loadProfileState(profile, deps.rootDir)).profileConfig.meeting.enabled;
    sendJson(res, 200, meetingsView(controls?.meeting, enabled));
    return;
  }
  if (path === '/api/meetings/preflight' && g) {
    const profile = url.searchParams.get('profile') ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'no profile');
    // The probe needs some user open_id; the bot owner is the natural choice.
    const probeUserId = sup.controlsFor(profile)?.botOwnerId;
    sendJson(res, 200, await meetingPreflight(profile, deps.rootDir, probeUserId));
    return;
  }
  if (path === '/api/meetings/join' && p) {
    const body = (await readJsonBody(req)) as { profile?: string; meetingNo?: string };
    const profile = body.profile ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'profile is required');
    sendJson(res, 200, await meetingJoin(sup.controlsFor(profile)?.meeting, body));
    return;
  }
  if (path === '/api/meetings/leave' && p) {
    const body = (await readJsonBody(req)) as { profile?: string; meetingId?: string };
    const profile = body.profile ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'profile is required');
    sendJson(res, 200, await meetingLeave(sup.controlsFor(profile)?.meeting, body));
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}
