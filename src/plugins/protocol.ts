import { isAbsolute } from 'node:path';

export type ScriptHandler = { kind: 'script'; plugin: string; timeoutMs?: number } |
  { kind: 'script'; executable: string; args: string[]; timeoutMs?: number };
export type ProfileHandler = { kind: 'agent' } | ScriptHandler;

export interface ScriptAttachment {
  kind: string;
  name: string;
  path?: string;
  /** Decoded byte length when the download succeeded. */
  size?: number;
  error?: string;
}

export interface ScriptMessage {
  protocolVersion: 1;
  profile: string;
  channel: 'weixin' | 'wecom-kf' | 'lark';
  id: string;
  scope: string;
  receivedAt: number;
  sentAt?: number;
  text: string;
  quote?: string;
  attachments: ScriptAttachment[];
}

export interface ScriptResult {
  status: 'ok' | 'partial' | 'error';
  reply: string;
}

export function pluginId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(value)) {
    throw new Error('Invalid plugin ID');
  }
  return value;
}

export function normalizeHandler(input: unknown): ProfileHandler | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== 'object') throw new Error('Invalid profile handler');
  const raw = input as Record<string, unknown>;
  if (raw.kind === 'agent') return { kind: 'agent' };
  if (raw.kind !== 'script') throw new Error('Invalid handler kind');
  const timeoutMs = raw.timeoutMs ?? 180000;
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) ||
      timeoutMs < 100 || timeoutMs > 900000) throw new Error('Invalid script timeout');
  if (raw.plugin !== undefined) {
    return { kind: 'script', plugin: pluginId(raw.plugin), timeoutMs };
  }
  if (typeof raw.executable !== 'string' || !isAbsolute(raw.executable) ||
      !Array.isArray(raw.args ?? []) || !(raw.args as unknown[] | undefined ?? []).every(a => typeof a === 'string')) {
    throw new Error('Script requires an absolute executable and string arguments');
  }
  return { kind: 'script', executable: raw.executable, args: (raw.args ?? []) as string[], timeoutMs };
}
