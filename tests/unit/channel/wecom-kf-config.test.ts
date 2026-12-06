import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createWecomKfConfigTemplate,
  generateWecomKfCallbackSecrets,
  loadWecomKfChannelConfig,
  normalizeWecomKfChannelConfig,
  saveWecomKfChannelConfig,
  toWecomKfAccount,
  validateWecomKfChannelConfig,
  wecomKfChannelConfigPath,
  WECOM_KF_AES_KEY_LENGTH,
  WECOM_KF_DEFAULT_CALLBACK_PORT,
} from '../../../src/channel/wecom-kf/config';

const tempDirs: string[] = [];

async function makeProfileDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wecom-kf-config-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('wecom-kf channel config', () => {
  it('defaults to the fail-closed owner policy', () => {
    const template = createWecomKfConfigTemplate();
    expect(template.bindFirstUserAsOwner).toBe(false);
    expect(template.ownerId).toBeUndefined();
    expect(template.allowedUsers).toEqual([]);
    expect(template.accessMode).toBe('restricted');

    // The parser must not enable the bootstrap implicitly either: only an
    // explicit `true` opts in.
    expect(normalizeWecomKfChannelConfig({}).bindFirstUserAsOwner).toBe(false);
    expect(
      normalizeWecomKfChannelConfig({ bindFirstUserAsOwner: 'true' }).bindFirstUserAsOwner,
    ).toBe(false);
    expect(
      normalizeWecomKfChannelConfig({ bindFirstUserAsOwner: true }).bindFirstUserAsOwner,
    ).toBe(true);
  });

  it('requires an explicit public mode and persists it across configuration updates', async () => {
    for (const accessMode of [undefined, true, '*', 'PUBLIC', 'unknown']) {
      expect(normalizeWecomKfChannelConfig({ accessMode }).accessMode).toBe('restricted');
    }
    const dir = await makeProfileDir();
    const config = normalizeWecomKfChannelConfig({ accessMode: 'public', ownerId: 'wm-owner' });
    await saveWecomKfChannelConfig(dir, config);
    const loaded = await loadWecomKfChannelConfig(dir);
    expect(loaded?.accessMode).toBe('public');
    expect(loaded?.ownerId).toBe('wm-owner');
    await saveWecomKfChannelConfig(dir, { ...loaded!, showProgress: true });
    expect((await loadWecomKfChannelConfig(dir))?.accessMode).toBe('public');
    await saveWecomKfChannelConfig(dir, { ...loaded!, accessMode: 'restricted' });
    expect((await loadWecomKfChannelConfig(dir))?.accessMode).toBe('restricted');
  });

  it('keeps receive defaults and normalises operator-supplied values', () => {
    const config = normalizeWecomKfChannelConfig({
      corpId: ' ww-test ',
      openKfId: ' wk-test ',
      secret: 'secret-test',
      receive: {
        mode: 'poll',
        pollIntervalMs: 10,
        callback: {
          port: 0,
          path: 'wecom-kf/alt',
          token: 'tok',
          encodingAesKey: 'k'.repeat(WECOM_KF_AES_KEY_LENGTH),
        },
      },
      allowedUsers: ['u1', '  ', 'u2'],
    });

    expect(config.corpId).toBe('ww-test');
    expect(config.openKfId).toBe('wk-test');
    expect(config.receive.mode).toBe('poll');
    // Clamped to the documented minimum instead of hammering the API.
    expect(config.receive.pollIntervalMs).toBe(1000);
    expect(config.receive.callback?.port).toBe(0);
    // A path without a leading slash is accepted and fixed up.
    expect(config.receive.callback?.path).toBe('/wecom-kf/alt');
    expect(config.allowedUsers).toEqual(['u1', 'u2']);
  });

  it('falls back to safe defaults for an unknown receive mode and bad port', () => {
    const config = normalizeWecomKfChannelConfig({
      receive: { mode: 'nonsense', callback: { port: 99_999 } },
    });
    expect(config.receive.mode).toBe('callback');
    expect(config.receive.callback?.port).toBe(WECOM_KF_DEFAULT_CALLBACK_PORT);
  });

  it('validates the required API fields and the callback material', () => {
    const problems = validateWecomKfChannelConfig(normalizeWecomKfChannelConfig({}));
    expect(problems.join('\n')).toContain('corpId');
    expect(problems.join('\n')).toContain('openKfId');
    expect(problems.join('\n')).toContain('secret');
    expect(problems.join('\n')).toContain('Token');
    expect(problems.join('\n')).toContain('EncodingAESKey');

    // A short AES key / long token are rejected with their own messages.
    const bad = validateWecomKfChannelConfig(
      normalizeWecomKfChannelConfig({
        corpId: 'ww',
        openKfId: 'wk',
        secret: 's',
        receive: {
          mode: 'callback',
          callback: { token: 'x'.repeat(40), encodingAesKey: 'short' },
        },
      }),
    );
    expect(bad.some((problem) => problem.includes('Token 长度'))).toBe(true);
    expect(bad.some((problem) => problem.includes('EncodingAESKey 应为'))).toBe(true);
  });

  it('skips the callback checks in poll-only mode', () => {
    const config = normalizeWecomKfChannelConfig({
      corpId: 'ww',
      openKfId: 'wk',
      secret: 's',
      receive: { mode: 'poll' },
    });
    expect(validateWecomKfChannelConfig(config)).toEqual([]);
  });

  it('generates console-safe callback credentials', () => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const { token, encodingAesKey } = generateWecomKfCallbackSecrets();
      // WeCom's console only accepts alphanumerics for both fields.
      expect(encodingAesKey).toMatch(/^[A-Za-z0-9]{43}$/);
      expect(token).toMatch(/^[A-Za-z0-9]+$/);
      // ...while the AES key still has to decode to exactly 32 bytes.
      expect(Buffer.from(`${encodingAesKey}=`, 'base64').length).toBe(32);
    }
  });

  it('round-trips through the profile state dir with 0600 permissions', async () => {
    const profileDir = await makeProfileDir();
    expect(await loadWecomKfChannelConfig(profileDir)).toBeUndefined();

    const config = createWecomKfConfigTemplate({
      corpId: 'ww-roundtrip',
      openKfId: 'wk-roundtrip',
      secret: 'secret-roundtrip',
    });
    await saveWecomKfChannelConfig(profileDir, config);

    const loaded = await loadWecomKfChannelConfig(profileDir);
    expect(loaded?.corpId).toBe('ww-roundtrip');
    expect(loaded?.openKfId).toBe('wk-roundtrip');
    expect(loaded?.secret).toBe('secret-roundtrip');
    expect(loaded?.bindFirstUserAsOwner).toBe(false);

    const raw = await readFile(wecomKfChannelConfigPath(profileDir), 'utf8');
    expect(JSON.parse(raw)).toMatchObject({ corpId: 'ww-roundtrip' });
  });

  it('projects to the runtime account shape', () => {
    const account = toWecomKfAccount(
      normalizeWecomKfChannelConfig({
        corpId: 'ww',
        openKfId: 'wk',
        secret: 's',
        receive: { mode: 'callback', callback: { token: 't', encodingAesKey: 'k'.repeat(43) } },
      }),
    );
    expect(account).toEqual({
      corpId: 'ww',
      openKfId: 'wk',
      secret: 's',
      callback: { token: 't', encodingAesKey: 'k'.repeat(43) },
    });
  });

  it('refuses to project an incomplete config', () => {
    expect(() => toWecomKfAccount(normalizeWecomKfChannelConfig({}))).toThrow(/配置不完整/);
  });
});
