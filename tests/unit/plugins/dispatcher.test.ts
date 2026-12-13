import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { ScriptDispatcher } from '../../../src/plugins/dispatcher';
import { pluginSettings, removeProfilePluginOverrides, savePluginSettings } from '../../../src/plugins/store';
import { normalizeProfileConfig } from '../../../src/config/profile-schema';
import type { ScriptMessage } from '../../../src/plugins/protocol';

const message: ScriptMessage = {
  protocolVersion: 1, channel: 'weixin', profile: 'demo', scope: 'sender',
  id: 'message', receivedAt: 123456, text: '  original text  ', attachments: [],
};

describe('script mode', () => {
  it('normalizes a profile without agent configuration', () => {
    const profile = normalizeProfileConfig({
      schemaVersion: 2, channel: { kind: 'wecom-kf' },
      handler: { kind: 'script', executable: process.execPath, args: [] },
    });
    expect(profile.handler?.kind).toBe('script');
    expect(() => normalizeProfileConfig({ schemaVersion: 2, channel: { kind: 'wecom-kf' } })).toThrow();
  });

  it('passes messages as data, persists a response and deduplicates after restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'script-test-'));
    try {
      const handler = { kind: 'script' as const, executable: process.execPath, args: [
        '-e', "let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>console.log(JSON.stringify({status:'ok',reply:JSON.parse(s).text})))",
      ] };
      const reply = vi.fn(async () => {});
      const dispatcher = new ScriptDispatcher(dir, dir, handler, reply);
      await dispatcher.start();
      await dispatcher.accept(message);
      await dispatcher.accept(message);
      await dispatcher.whenIdle();
      expect(reply).toHaveBeenCalledTimes(1);
      expect(reply).toHaveBeenCalledWith(message, '', message.text);
      const [storedFile] = await readdir(dir);
      const stored = JSON.parse(await readFile(join(dir, storedFile!), 'utf8'));
      expect(stored.message).toBeUndefined();
      expect(stored.result.status).toBe('ok');
      await dispatcher.stop();
      const restarted = new ScriptDispatcher(dir, dir, handler, reply);
      await restarted.start();
      await restarted.accept(message);
      await restarted.whenIdle();
      expect(reply).toHaveBeenCalledTimes(1);
      await restarted.stop();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('prunes completed job markers after the retention window', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'script-test-'));
    try {
      const file = join(dir, 'done.json');
      const media = join(dir, 'done-0.media');
      await writeFile(media, 'payload');
      await writeFile(file, JSON.stringify({
        message: { ...message, attachments: [{ kind: 'file', name: 'x', path: media }] },
        result: { status: 'partial', reply: 'partial' },
      }));
      const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      await utimes(file, old, old);
      await utimes(media, old, old);
      const dispatcher = new ScriptDispatcher(dir, dir, {
        kind: 'script', executable: process.execPath, args: ['-e', 'process.exit(0)'],
      }, async () => {});
      await dispatcher.start();
      await dispatcher.stop();
      expect(await readdir(dir)).toEqual([]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('retains a timed-out job for recovery', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'script-test-'));
    try {
      const dispatcher = new ScriptDispatcher(dir, dir, {
        kind: 'script', executable: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], timeoutMs: 100,
      }, async () => {});
      await dispatcher.start();
      await dispatcher.accept(message);
      await dispatcher.whenIdle();
      const [file] = await readdir(dir);
      expect(JSON.parse(await readFile(join(dir, file!), 'utf8')).failed).toBe(true);
      await dispatcher.stop();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('merges per-profile plugin config overrides while preserving base config', async () => {
    const root = await mkdtemp(join(tmpdir(), 'script-plugin-profile-'));
    try {
      const pluginDir = join(root, 'plugins', 'echo');
      await mkdir(pluginDir, { recursive: true });
      await writeFile(join(pluginDir, 'plugin.json'), JSON.stringify({
        id: 'echo',
        name: 'Echo',
        version: '1.0.0',
        protocolVersion: 1,
        contribution: 'message-handler',
        executable: process.execPath,
        args: ['-e', "let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>console.log(JSON.stringify({status:'ok',reply:JSON.stringify(JSON.parse(s).config)})))"],
      }));
      await savePluginSettings(root, 'echo', {
        config: { textDir: '/default/memos', timezone: 'Asia/Shanghai', layout: 'bundle' },
        profiles: { alt: { textDir: '/alt/memos' } },
      });

      const replies: string[] = [];
      const dispatcher = new ScriptDispatcher(root, join(root, 'jobs'), { kind: 'script', plugin: 'echo' }, async (_m, _r, text) => {
        replies.push(text);
      });
      await dispatcher.start();
      await dispatcher.accept({ ...message, profile: 'main', id: 'm1' });
      await dispatcher.accept({ ...message, profile: 'alt', id: 'm2' });
      await dispatcher.whenIdle();
      await dispatcher.stop();

      expect(JSON.parse(replies[0]!)).toEqual({ textDir: '/default/memos', timezone: 'Asia/Shanghai', layout: 'bundle' });
      expect(JSON.parse(replies[1]!)).toEqual({ textDir: '/alt/memos', timezone: 'Asia/Shanghai', layout: 'bundle' });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('forwards profile workspace and profileDir to scripts and cleans removed profile overrides', async () => {
    const root = await mkdtemp(join(tmpdir(), 'script-context-'));
    try {
      const handler = { kind: 'script' as const, executable: process.execPath, args: [
        '-e', "let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{const m=JSON.parse(s);console.log(JSON.stringify({status:'ok',reply:JSON.stringify({workspace:m.workspace,profileDir:m.profileDir})}));})",
      ] };
      const replies: string[] = [];
      const dispatcher = new ScriptDispatcher(root, join(root, 'jobs'), handler, async (_m, _r, text) => {
        replies.push(text);
      }, { workspace: '/ws/alt', profileDir: '/state/profiles/alt' });
      await dispatcher.start();
      await dispatcher.accept({ ...message, profile: 'alt', id: 'ctx-1' });
      await dispatcher.whenIdle();
      await dispatcher.stop();
      expect(JSON.parse(replies[0]!)).toEqual({ workspace: '/ws/alt', profileDir: '/state/profiles/alt' });

      await savePluginSettings(root, 'capture', {
        config: { layout: 'bundle' },
        profiles: { wx: { textDir: '/wx/memos' }, alt: { textDir: '/alt/memos' } },
      });
      await removeProfilePluginOverrides(root, 'alt');
      expect(await pluginSettings(root, 'capture')).toEqual({
        config: { layout: 'bundle' },
        profiles: { wx: { textDir: '/wx/memos' } },
      });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
