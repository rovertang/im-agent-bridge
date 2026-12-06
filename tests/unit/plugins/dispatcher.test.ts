import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { ScriptDispatcher } from '../../../src/plugins/dispatcher';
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
      await dispatcher.stop();
      const restarted = new ScriptDispatcher(dir, dir, handler, reply);
      await restarted.start();
      await restarted.accept(message);
      await restarted.whenIdle();
      expect(reply).toHaveBeenCalledTimes(1);
      await restarted.stop();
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
});
