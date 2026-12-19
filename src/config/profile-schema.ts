import { normalizeHandler, type ProfileHandler } from '../plugins/protocol';
import { DEFAULT_PROGRESS_DELAYS_MS, normalizeProgressDelays } from '../core/run-progress';
import type {
  AppCredentials,
  AppPreferences,
  MessageReplyMode,
  SecretsConfig,
} from './schema';
import { normalizeDshConfig, type DshConfig } from '../agent/dsh/config';

export type { DshConfig };
import {
  normalizePermissions,
  permissionsToLegacySandbox,
  type AccessMode,
  type CodexSandboxMode,
  type PermissionConfig,
  type PermissionSource,
} from './permissions';
import { normalizeMemo, type MemoConfig } from '../memo/config';
import { normalizePersona, type PersonaConfig } from '../persona/config';

export type AgentKind = 'claude' | 'codex' | 'dsh';
export type SandboxMode = CodexSandboxMode;
export type { AccessMode, PermissionConfig, PermissionSource };

export interface ProfileAccess {
  allowedUsers: string[];
  allowedChats: string[];
  admins: string[];
  requireMentionInGroup: boolean;
  /**
   * Per-chat override of {@link requireMentionInGroup}, keyed by chat_id.
   * `true` = require an @-mention in that chat, `false` = respond to every
   * message. A chat absent from the map follows the global setting. Takes
   * priority over `requireMentionInGroup` for the chats it lists.
   */
  chatRequireMention?: Record<string, boolean>;
}

export interface SandboxConfig {
  default?: SandboxMode;
  max?: SandboxMode;
  defaultMode: SandboxMode;
  maxMode: SandboxMode;
}

export interface CodexConfig {
  binaryPath: string;
  realpath?: string;
  version?: string;
  sha256?: string;
  owner?: number;
  mode?: number;
  codexHome?: string;
  inheritCodexHome?: boolean;
  ignoreUserConfig?: boolean;
  ignoreRules?: boolean;
}

export interface AttachmentConfig {
  maxCount: number;
  maxBytes: number;
  maxFileBytes: number;
  imageMaxBytes: number;
  cacheTtlMs: number;
  cacheMaxBytes: number;
}

export type CommentConfig = Record<string, never>;

/** Where the agent's answer goes when it responds to meeting content. */
export type MeetingRespondIn = 'meeting' | 'im' | 'both';

/**
 * Where the end-of-meeting summary is delivered.
 *  - `origin`: the chat the bot was told to join from (`/meeting join` there).
 *  - `owner`: the bot owner's direct message.
 * Either way the other one is used as a fallback, so a summary is never
 * silently dropped just because the preferred target isn't available (a
 * console-initiated join has no origin chat; an unresolved owner has no DM).
 */
export type MeetingSummaryTarget = 'origin' | 'owner';

/**
 * In-meeting agent ("智能体入会", path 2 / TAT): the bot joins a Feishu meeting
 * as a real participant, receives in-meeting activity (transcript, chat,
 * participants, doc shares) and can answer in the meeting or over IM.
 *
 * Off by default — the capability is gated by a Feishu allowlist plus the
 * `vc:meeting.bot.join:write` scope, so it must be opted into per profile.
 */
export interface MeetingConfig {
  enabled: boolean;
  /** Auto-join when the bot is invited (needs `vc.bot.meeting_invited_v1` push). */
  autoJoinOnInvite: boolean;
  transcript: {
    /** Rolling transcript lines kept as agent context. */
    keep: number;
    /** Debounce window (ms) before a sentence counts as final; 0 = emit every update. */
    stabilizeMs: number;
  };
  /** Where answers go. */
  respondIn: MeetingRespondIn;
  /**
   * Extra prefix that makes an in-meeting chat message a question for the agent.
   * `@<bot 当前名字>` is always accepted on top of this, so the natural thing to
   * type works without configuring anything.
   */
  trigger: string;
  /** Base interval for the `bots/events` poller (idle rounds back off). */
  pollIntervalMs: number;
  /** Summarize the meeting to IM when it ends. */
  summaryOnEnd: boolean;
  /** Preferred destination for that summary. See {@link MeetingSummaryTarget}. */
  summaryTarget: MeetingSummaryTarget;
}

export type LarkCliIdentityPreset = 'bot-only' | 'user-default';

/** Chat platform transport a profile is bound to. */
export type ProfileChannelKind = 'lark' | 'weixin' | 'wecom-kf';

/**
 * Channel transport selection for a profile. Absent means `lark` (the only
 * transport implemented so far) and is deliberately not written to disk, so
 * existing Feishu profiles keep their current on-disk shape.
 */
export interface ProfileChannelConfig {
  kind: ProfileChannelKind;
}

/**
 * One WeChat (iLink bot) account bound to a `weixin` profile.
 *
 * The bot token is a secret and never lives in `config.json`: it is stored in
 * the profile state dir (`<profileDir>/weixin/accounts/<id>.json`, mode 0600),
 * mirroring how Lark app secrets are kept out of the config file.
 */
export interface WeixinProfileAccountConfig {
  /** `ilink_bot_id` returned by Weixin login. */
  id: string;
  /** Optional display name shown by `profile list` / `weixin status`. */
  name?: string;
  /** API base URL issued at login; defaults to https://ilinkai.weixin.qq.com. */
  baseUrl?: string;
}

/** "Still running" progress messages for the WeChat iLink channel. */
export interface WeixinProgressConfig {
  /** Emit progress lines; defaults to true once the block is present. */
  enabled: boolean;
  /**
   * Thresholds in ms (ascending, at most two are used). An empty list falls
   * back to the defaults [60s, 180s]; `enabled: false` silences progress.
   */
  delaysMs: number[];
}

/** Weixin-channel-specific profile settings. Present only when kind = weixin. */
export interface WeixinProfileConfig {
  /** Accounts logged in for this profile. Empty until `weixin login` runs. */
  accounts: WeixinProfileAccountConfig[];
  /**
   * The `ilink_user_id` of the person who scanned the login QR. Bound as the
   * profile owner (admin commands) on first scan; explicit here so the policy
   * layer never has to guess.
   */
  ownerId?: string;
  /**
   * DM allowlist of `ilink_user_id`s. Empty = deny all except the owner —
   * deliberately fail-closed, because this bot can execute code on the host.
   */
  allowedUsers?: string[];
  /**
   * "Still running" progress messages. Absent = on at 60s/180s; a line only
   * fires when the run produced a new tool call since the previous one.
   */
  progress?: WeixinProgressConfig;
}

/**
 * Deployment mode — a single switch that binds two behaviors together
 * (see the "团队版 Bot 权限调整" spec):
 *   - `personal` (default, the status quo): only owner + allowlisted
 *     users/chats can use the bot; the CLI may carry owner's personal (user)
 *     authorization per {@link LarkCliConfig.identityPreset}.
 *   - `team`: anyone can @-use the bot (no allowlist gating), and the CLI is
 *     forced to `bot-only` so it never carries owner's personal authorization.
 *
 * The two behaviors are intentionally bound to one switch, not two configs.
 * Admin/sensitive commands stay owner/admin-gated in both modes.
 */
export type ProfileMode = 'personal' | 'team';

export type LarkCliUserImportStatus =
  | 'not-needed'
  | 'imported'
  | 'skipped-existing-private-user'
  | 'skipped-no-local-user'
  | 'failed';

export interface LarkCliConfig {
  identityPreset: LarkCliIdentityPreset;
  localUserImport?: {
    status: LarkCliUserImportStatus;
    attemptedAt?: string;
    importedAt?: string;
    reason?: string;
  };
}

export interface ProfileConfig {
  handler?: ProfileHandler;
  schemaVersion: 2;
  agentKind: AgentKind;
  /**
   * Prefix-routed quick notes ("随手记"). Absent = off; see
   * {@link MemoConfig} and `docs/MEMO.zh.md`.
   */
  memo?: MemoConfig;
  /**
   * Profile-level persona & memory ("人设与记忆": SOUL.md / USER.md / MEMORY.md).
   * Absent = off; see {@link PersonaConfig} and `docs/PERSONA.zh.md`.
   */
  persona?: PersonaConfig;
  /** Deployment mode switch. Default 'personal'. See {@link ProfileMode}. */
  mode: ProfileMode;
  /** Absent means `lark`. See {@link ProfileChannelConfig}. */
  channel?: ProfileChannelConfig;
  /** Lark/Feishu app credentials. Required for lark profiles, absent for weixin. */
  accounts?: {
    app: AppCredentials;
  };
  /** Weixin channel settings. Required for weixin profiles, absent for lark. */
  weixin?: WeixinProfileConfig;
  secrets?: SecretsConfig;
  preferences: Omit<AppPreferences, 'access' | 'requireMentionInGroup'>;
  access: ProfileAccess;
  workspaces: {
    default?: string;
  };
  sandbox: SandboxConfig;
  permissions: PermissionConfig;
  permissionSource?: PermissionSource;
  codex?: CodexConfig;
  dsh?: DshConfig;
  attachments: AttachmentConfig;
  comments: CommentConfig;
  /** In-meeting agent settings. See {@link MeetingConfig}. */
  meeting: MeetingConfig;
  larkCli: LarkCliConfig;
}

/**
 * The lark-cli identity preset that actually takes effect, after applying the
 * deployment-mode override. Team mode forces `bot-only` regardless of the
 * user's stored {@link LarkCliConfig.identityPreset} (which is preserved so it
 * comes back into effect when switching back to personal mode). This is the
 * single source of truth for "team mode forces bot-only" — every place that
 * applies the lark-cli identity policy should read through here.
 */
export function effectiveLarkCliIdentity(
  profile: Pick<ProfileConfig, 'mode' | 'larkCli'>,
): LarkCliIdentityPreset {
  return profile.mode === 'team' ? 'bot-only' : profile.larkCli.identityPreset;
}

/** Effective channel kind; an undeclared `channel` means `lark`. */
export function profileChannelKind(
  profile: Pick<ProfileConfig, 'channel'>,
): ProfileChannelKind {
  return profile.channel?.kind ?? 'lark';
}

/**
 * A profile whose Lark app credentials are known to be present. Used by Lark
 * runtime code and test harnesses to narrow `ProfileConfig` after the
 * channel split made `accounts` optional.
 */
export type LarkProfileConfig = ProfileConfig & {
  accounts: { app: AppCredentials };
};

/** Narrow a profile to its Lark shape, throwing when it is a weixin profile. */
export function requireLarkProfile(profile: ProfileConfig): LarkProfileConfig {
  if (!profile.accounts?.app) {
    throw new Error('profile is not a Lark/Feishu profile (missing accounts.app)');
  }
  return profile as LarkProfileConfig;
}

export interface RootConfig {
  schemaVersion: 2;
  activeProfile: string;
  preferences: Record<string, never>;
  secrets?: SecretsConfig;
  migrations?: {
    permissionDefaultsV1?: string[];
  };
  profiles: Record<string, ProfileConfig>;
}

export interface CreateDefaultProfileConfigInput {
  agentKind: AgentKind;
  /** Deployment mode. Default 'personal'. */
  mode?: ProfileMode;
  channel?: ProfileChannelConfig;
  /** Required for lark profiles. */
  accounts?: {
    app: AppCredentials;
  };
  /** Required for weixin profiles. */
  weixin?: WeixinProfileConfig;
  preferences?: AppPreferences;
  access?: Partial<ProfileAccess>;
  sandbox?: Partial<SandboxConfig>;
  permissions?: Partial<PermissionConfig>;
  codex?: CodexConfig;
  dsh?: DshConfig;
  secrets?: SecretsConfig;
}

export function createDefaultProfileConfig(
  input: CreateDefaultProfileConfigInput,
): ProfileConfig {
  return normalizeProfileConfig({
    schemaVersion: 2,
    ...input,
  });
}

export function normalizeProfileConfig(input: unknown): ProfileConfig {
  if (!input || typeof input !== 'object') {
    throw new Error('profile config must be an object');
  }
  const raw = input as {
    schemaVersion?: unknown;
    agentKind?: unknown;
    handler?: unknown;
    memo?: unknown;
    persona?: unknown;
    mode?: unknown;
    channel?: unknown;
    accounts?: unknown;
    weixin?: unknown;
    secrets?: SecretsConfig;
    preferences?: (AppPreferences & { access?: Partial<ProfileAccess> }) | undefined;
    access?: Partial<ProfileAccess>;
    workspaces?: {
      default?: unknown;
      // Legacy workspace authorization fields are accepted for config
      // compatibility only; normalizeWorkspaces drops them.
      trusted?: unknown;
      trustedRoots?: unknown;
      riskFlags?: unknown;
    };
    sandbox?: Partial<SandboxConfig>;
    permissions?: Partial<PermissionConfig>;
    codex?: CodexConfig & { flags?: unknown };
    dsh?: unknown;
    attachments?: Partial<AttachmentConfig>;
    comments?: unknown;
    meeting?: unknown;
    larkCli?: unknown;
  };

  if (raw.schemaVersion !== 2) {
    throw new Error('profile schemaVersion must be 2');
  }
  const handler = normalizeHandler(raw.handler);
  const memo = raw.memo === undefined || raw.memo === null ? undefined : normalizeMemo(raw.memo);
  const persona =
    raw.persona === undefined || raw.persona === null ? undefined : normalizePersona(raw.persona);
  if (handler?.kind === 'script' && raw.agentKind === undefined) raw.agentKind = 'claude';
  if (raw.agentKind !== 'claude' && raw.agentKind !== 'codex' && raw.agentKind !== 'dsh') {
    throw new Error('agentKind must be claude, codex, or dsh');
  }
  const channel = normalizeChannel(raw.channel);
  const channelKind = channel?.kind ?? 'lark';
  const accounts = channelKind === 'lark' ? normalizeAccounts(raw.accounts) : undefined;
  const weixin = channelKind === 'weixin' ? normalizeWeixin(raw.weixin) : undefined;
  if (handler?.kind !== 'script' && raw.agentKind === 'codex' && !raw.codex) {
    throw new Error('codex profile requires codex configuration');
  }
  if (handler?.kind !== 'script' && raw.agentKind === 'dsh' && !raw.dsh) {
    throw new Error('dsh profile requires dsh configuration');
  }

  const preferences = normalizePreferences(raw.preferences);
  const access = normalizeAccess(
    raw.access ?? raw.preferences?.access,
    raw.preferences?.requireMentionInGroup,
  );
  const { permissions, source: permissionSource } = normalizePermissions({
    permissions: raw.permissions,
    sandbox: raw.sandbox,
  });
  const sandbox = permissionsToLegacySandbox(permissions);
  const workspaces = normalizeWorkspaces(raw.workspaces);
  const comments = normalizeComments(raw.comments);
  const meeting = normalizeMeeting(raw.meeting);
  const larkCli = normalizeLarkCli(raw.larkCli);

  return {
    schemaVersion: 2,
    agentKind: raw.agentKind,
    ...(handler ? { handler } : {}),
    ...(memo ? { memo } : {}),
    ...(persona ? { persona } : {}),
    mode: raw.mode === 'team' ? 'team' : 'personal',
    ...(channel ? { channel } : {}),
    ...(accounts ? { accounts } : {}),
    ...(weixin ? { weixin } : {}),
    ...(raw.secrets ? { secrets: raw.secrets } : {}),
    preferences,
    access,
    workspaces,
    sandbox,
    permissions,
    permissionSource,
    ...(raw.codex ? { codex: normalizeCodex(raw.codex) } : {}),
    ...(raw.dsh ? { dsh: normalizeDshConfig(raw.dsh) } : {}),
    attachments: {
      maxCount: numberOr(raw.attachments?.maxCount, 10),
      maxBytes: numberOr(raw.attachments?.maxBytes, 100 * 1024 * 1024),
      maxFileBytes: numberOr(raw.attachments?.maxFileBytes, 25 * 1024 * 1024),
      imageMaxBytes: numberOr(raw.attachments?.imageMaxBytes, 25 * 1024 * 1024),
      cacheTtlMs: numberOr(raw.attachments?.cacheTtlMs, 24 * 60 * 60 * 1000),
      cacheMaxBytes: numberOr(raw.attachments?.cacheMaxBytes, 512 * 1024 * 1024),
    },
    comments,
    meeting,
    larkCli,
  };
}

function normalizeAccounts(input: unknown): { app: AppCredentials } {
  if (!input || typeof input !== 'object') {
    throw new Error('accounts.app is required');
  }
  const accounts = input as { app?: Partial<AppCredentials> };
  const app = accounts.app;
  if (!app?.id || !app.secret || (app.tenant !== 'feishu' && app.tenant !== 'lark')) {
    throw new Error('accounts.app is incomplete');
  }
  return {
    app: {
      id: app.id,
      secret: app.secret,
      tenant: app.tenant,
    },
  };
}

function normalizePreferences(
  preferences: AppPreferences | undefined,
): ProfileConfig['preferences'] {
  const {
    access: _access,
    requireMentionInGroup: _mention,
    messageReply,
    ...rest
  } = preferences ?? {};
  if (messageReply !== undefined && isMessageReply(messageReply)) {
    return {
      ...rest,
      messageReply,
    };
  }
  return rest;
}

function isMessageReply(value: unknown): value is MessageReplyMode {
  return value === 'card' || value === 'markdown' || value === 'text';
}

function normalizeAccess(
  access: Partial<ProfileAccess> | undefined,
  legacyRequireMentionInGroup: boolean | undefined,
): ProfileAccess {
  const chatRequireMention = normalizeChatMentionMap(access?.chatRequireMention);
  return {
    allowedUsers: stringArray(access?.allowedUsers),
    allowedChats: stringArray(access?.allowedChats),
    admins: stringArray(access?.admins),
    requireMentionInGroup: access?.requireMentionInGroup ?? legacyRequireMentionInGroup ?? true,
    // Omit when empty so configs without per-chat overrides stay clean.
    ...(Object.keys(chatRequireMention).length > 0 ? { chatRequireMention } : {}),
  };
}

/** Keep only string→boolean entries; drop anything malformed. */
function normalizeChatMentionMap(input: unknown): Record<string, boolean> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out: Record<string, boolean> = {};
  for (const [chatId, value] of Object.entries(input as Record<string, unknown>)) {
    if (chatId && typeof value === 'boolean') out[chatId] = value;
  }
  return out;
}

function normalizeWorkspaces(input: {
  default?: unknown;
  trusted?: unknown;
  trustedRoots?: unknown;
  riskFlags?: unknown;
} | undefined): ProfileConfig['workspaces'] {
  const defaultWorkspace = typeof input?.default === 'string' && input.default.trim()
    ? input.default.trim()
    : undefined;
  return defaultWorkspace ? { default: defaultWorkspace } : {};
}

function normalizeCodex(input: CodexConfig & { flags?: unknown }): CodexConfig {
  const codex: CodexConfig = {
    binaryPath: input.binaryPath,
    ...(typeof input.realpath === 'string' ? { realpath: input.realpath } : {}),
    ...(typeof input.version === 'string' ? { version: input.version } : {}),
    ...(typeof input.sha256 === 'string' ? { sha256: input.sha256 } : {}),
    ...(typeof input.owner === 'number' ? { owner: input.owner } : {}),
    ...(typeof input.mode === 'number' ? { mode: input.mode } : {}),
    ...(typeof input.codexHome === 'string' ? { codexHome: input.codexHome } : {}),
    inheritCodexHome: input.inheritCodexHome !== false,
    ignoreUserConfig: input.ignoreUserConfig === true,
    ignoreRules: input.ignoreRules !== false,
  };
  return codex;
}

function normalizeComments(_input: unknown): CommentConfig {
  return {};
}

/**
 * Preserve a declared channel kind; omit the field entirely when undeclared so
 * lark profiles stay byte-identical on disk. Unknown kinds are rejected instead
 * of silently falling back to lark.
 */
function normalizeChannel(input: unknown): ProfileChannelConfig | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('channel must be an object');
  }
  const kind = (input as { kind?: unknown }).kind;
  if (kind === 'lark' || kind === 'weixin' || kind === 'wecom-kf') return { kind };
  throw new Error('channel.kind must be lark, weixin, or wecom-kf');
}

/**
 * Weixin channel settings. `accounts` may be empty (profile created before
 * `weixin login`); login appends the scanned account and binds the owner.
 */
function normalizeWeixin(input: unknown): WeixinProfileConfig {
  if (input === undefined || input === null) {
    throw new Error('weixin profile requires a weixin configuration block');
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('weixin must be an object');
  }
  const raw = input as {
    accounts?: unknown;
    ownerId?: unknown;
    allowedUsers?: unknown;
    progress?: unknown;
  };
  const accounts: WeixinProfileAccountConfig[] = [];
  if (Array.isArray(raw.accounts)) {
    for (const entry of raw.accounts) {
      if (!entry || typeof entry !== 'object') continue;
      const candidate = entry as { id?: unknown; name?: unknown; baseUrl?: unknown };
      if (typeof candidate.id !== 'string' || !candidate.id.trim()) continue;
      accounts.push({
        id: candidate.id.trim(),
        ...(typeof candidate.name === 'string' && candidate.name.trim()
          ? { name: candidate.name.trim() }
          : {}),
        ...(typeof candidate.baseUrl === 'string' && candidate.baseUrl.trim()
          ? { baseUrl: candidate.baseUrl.trim() }
          : {}),
      });
    }
  }
  return {
    accounts,
    ...(typeof raw.ownerId === 'string' && raw.ownerId.trim()
      ? { ownerId: raw.ownerId.trim() }
      : {}),
    ...(Array.isArray(raw.allowedUsers)
      ? {
          allowedUsers: raw.allowedUsers.filter(
            (v): v is string => typeof v === 'string' && v.trim() !== '',
          ),
        }
      : {}),
    ...(raw.progress !== undefined && raw.progress !== null
      ? { progress: normalizeWeixinProgress(raw.progress) }
      : {}),
  };
}

function normalizeWeixinProgress(input: unknown): WeixinProgressConfig {
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('weixin.progress must be an object');
  }
  const raw = input as { enabled?: unknown; delaysMs?: unknown };
  const delaysMs = normalizeProgressDelays(raw.delaysMs, 'weixin.progress.delaysMs');
  return {
    enabled: raw.enabled !== false,
    delaysMs: delaysMs ?? [...DEFAULT_PROGRESS_DELAYS_MS],
  };
}

/** Defaults keep the in-meeting agent off until a profile opts in. */
export const MEETING_DEFAULTS: MeetingConfig = {
  enabled: false,
  autoJoinOnInvite: false,
  transcript: { keep: 200, stabilizeMs: 0 },
  respondIn: 'meeting',
  trigger: '@bot',
  pollIntervalMs: 3000,
  summaryOnEnd: false,
  summaryTarget: 'origin',
};

function normalizeMeeting(input: unknown): MeetingConfig {
  const raw = (input && typeof input === 'object' ? input : {}) as {
    enabled?: unknown;
    autoJoinOnInvite?: unknown;
    transcript?: { keep?: unknown; stabilizeMs?: unknown };
    respondIn?: unknown;
    trigger?: unknown;
    pollIntervalMs?: unknown;
    summaryOnEnd?: unknown;
    summaryTarget?: unknown;
  };
  const trigger = typeof raw.trigger === 'string' && raw.trigger.trim() ? raw.trigger.trim() : MEETING_DEFAULTS.trigger;
  return {
    enabled: raw.enabled === true,
    autoJoinOnInvite: raw.autoJoinOnInvite === true,
    transcript: {
      keep: clampNumber(raw.transcript?.keep, 10, 2000, MEETING_DEFAULTS.transcript.keep),
      // 0 is meaningful here ("no debounce"), so it can't go through numberOr.
      stabilizeMs: clampNumber(raw.transcript?.stabilizeMs, 0, 30_000, MEETING_DEFAULTS.transcript.stabilizeMs),
    },
    respondIn:
      raw.respondIn === 'im' || raw.respondIn === 'both' || raw.respondIn === 'meeting'
        ? raw.respondIn
        : MEETING_DEFAULTS.respondIn,
    trigger,
    pollIntervalMs: clampNumber(raw.pollIntervalMs, 1000, 60_000, MEETING_DEFAULTS.pollIntervalMs),
    summaryOnEnd: raw.summaryOnEnd === true,
    summaryTarget:
      raw.summaryTarget === 'owner' || raw.summaryTarget === 'origin'
        ? raw.summaryTarget
        : MEETING_DEFAULTS.summaryTarget,
  };
}

/** Like {@link numberOr} but keeps 0 and bounds the result. */
function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function normalizeLarkCli(input: unknown): LarkCliConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { identityPreset: 'bot-only' };
  }
  const raw = input as {
    identityPreset?: unknown;
    localUserImport?: unknown;
  };
  const identityPreset: LarkCliIdentityPreset =
    raw.identityPreset === 'user-default' ? 'user-default' : 'bot-only';
  const localUserImport = normalizeLarkCliUserImport(raw.localUserImport);
  return {
    identityPreset,
    ...(localUserImport ? { localUserImport } : {}),
  };
}

function normalizeLarkCliUserImport(input: unknown): LarkCliConfig['localUserImport'] | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = input as {
    status?: unknown;
    attemptedAt?: unknown;
    importedAt?: unknown;
    reason?: unknown;
  };
  if (!isLarkCliUserImportStatus(raw.status)) return undefined;
  return {
    status: raw.status,
    ...(typeof raw.attemptedAt === 'string' ? { attemptedAt: raw.attemptedAt } : {}),
    ...(typeof raw.importedAt === 'string' ? { importedAt: raw.importedAt } : {}),
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
  };
}

function isLarkCliUserImportStatus(value: unknown): value is LarkCliUserImportStatus {
  return (
    value === 'not-needed' ||
    value === 'imported' ||
    value === 'skipped-existing-private-user' ||
    value === 'skipped-no-local-user' ||
    value === 'failed'
  );
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}
