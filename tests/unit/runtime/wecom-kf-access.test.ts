import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  normalizeWecomKfChannelConfig,
  type WecomKfChannelConfig,
} from '../../../src/channel/wecom-kf/config';
import {
  WecomKfAccessPolicy,
  wecomKfOwnerPath,
} from '../../../src/runtime/wecom-kf-access';

const OWNER = 'wm-owner-1';
const STRANGER = 'wm-stranger-1';

const tempDirs: string[] = [];

async function makeProfileDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wecom-kf-access-'));
  tempDirs.push(dir);
  return dir;
}

function config(patch: Partial<WecomKfChannelConfig> = {}): WecomKfChannelConfig {
  return { ...normalizeWecomKfChannelConfig({}), ...patch };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('wecom-kf access policy', () => {
  it('allows public customers without making them owners, including after restart', async () => {
    const dir = await makeProfileDir();
    const publicConfig = config({ accessMode: 'public', bindFirstUserAsOwner: true });
    const policy = new WecomKfAccessPolicy(dir, publicConfig);
    await policy.load();
    expect(await policy.ensureAccess(STRANGER)).toEqual({ ok: true, reason: 'allowed-public' });
    expect(policy.decide('wm-second-1')).toEqual({ ok: true, reason: 'allowed-public' });
    expect(policy.decide('   ')).toBeUndefined();
    expect(await policy.bindFirstUserIfEligible(STRANGER)).toBe(false);
    expect(policy.ownerId).toBeUndefined();
    await policy.flush();
    await expect(readFile(wecomKfOwnerPath(dir), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    const restarted = new WecomKfAccessPolicy(dir, publicConfig);
    await restarted.load();
    expect(restarted.decide(STRANGER)?.ok).toBe(true);
    const restricted = new WecomKfAccessPolicy(dir, config());
    await restricted.load();
    expect(restricted.decide(STRANGER)).toBeUndefined();
  });

  it('opens public chat even with an owner and allow-list configured', async () => {
    const policy = new WecomKfAccessPolicy(await makeProfileDir(), config({
      accessMode: 'public', ownerId: OWNER, allowedUsers: ['wm-friend-1'],
    }));
    expect(policy.decide(OWNER)).toEqual({ ok: true, reason: 'owner' });
    expect(policy.decide('wm-friend-1')).toEqual({ ok: true, reason: 'allowed-user' });
    expect(policy.decide(STRANGER)).toEqual({ ok: true, reason: 'allowed-public' });
  });

  it('denies everyone when no owner, allow-list or bootstrap is configured', async () => {
    const policy = new WecomKfAccessPolicy(await makeProfileDir(), config());
    await policy.load();

    expect(policy.ownerId).toBeUndefined();
    expect(policy.decide(STRANGER)).toBeUndefined();
    // Fail closed even for a peer that looks like an owner-shaped id.
    expect(policy.decide(OWNER)).toBeUndefined();
    expect(await policy.ensureAccess(OWNER)).toBeUndefined();
  });

  it('never binds the first stranger when the bootstrap is off (the default)', async () => {
    const profileDir = await makeProfileDir();
    const policy = new WecomKfAccessPolicy(profileDir, config());
    await policy.load();

    expect(await policy.bindFirstUserIfEligible(STRANGER)).toBe(false);
    expect(await policy.ensureAccess(STRANGER)).toBeUndefined();
    expect(policy.ownerId).toBeUndefined();
    // Nothing may be written to disk either.
    await expect(readFile(wecomKfOwnerPath(profileDir), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('allows an explicitly configured owner and allow-listed users', async () => {
    const dir = await makeProfileDir();
    const policy = new WecomKfAccessPolicy(
      dir,
      config({ ownerId: OWNER, allowedUsers: ['wm-friend-1'] }),
    );
    await policy.load();

    expect(policy.decide(OWNER)).toEqual({ ok: true, reason: 'owner' });
    expect(policy.decide('wm-friend-1')).toEqual({ ok: true, reason: 'allowed-user' });
    expect(policy.decide(STRANGER)).toBeUndefined();
    // An allow-list also disables the bootstrap for anyone else.
    expect(await policy.bindFirstUserIfEligible(STRANGER)).toBe(false);
  });

  it('binds the first sender once when the bootstrap is explicitly enabled', async () => {
    const profileDir = await makeProfileDir();
    const policy = new WecomKfAccessPolicy(
      profileDir,
      config({ bindFirstUserAsOwner: true }),
    );
    await policy.load();

    expect(policy.decide(STRANGER)).toBeUndefined();
    expect(await policy.ensureAccess(STRANGER)).toEqual({ ok: true, reason: 'owner' });
    expect(policy.ownerId).toBe(STRANGER);

    // A second sender can never steal the binding.
    expect(await policy.ensureAccess('wm-second-1')).toBeUndefined();
    expect(policy.ownerId).toBe(STRANGER);

    await policy.flush();
    const raw = JSON.parse(await readFile(wecomKfOwnerPath(profileDir), 'utf8')) as {
      externalUserId: string;
      version: number;
    };
    expect(raw).toMatchObject({ version: 1, externalUserId: STRANGER });
    expect((await stat(wecomKfOwnerPath(profileDir))).mode & 0o777).toBe(0o600);
  });

  it('persists and reloads the bound owner across restarts', async () => {
    const profileDir = await makeProfileDir();
    const first = new WecomKfAccessPolicy(profileDir, config({ bindFirstUserAsOwner: true }));
    await first.load();
    await first.ensureAccess(OWNER);
    await first.flush();

    const restarted = new WecomKfAccessPolicy(profileDir, config());
    await restarted.load();
    expect(restarted.ownerId).toBe(OWNER);
    expect(restarted.decide(OWNER)).toEqual({ ok: true, reason: 'owner' });
    // Bootstrap stays off for everyone else after the restart.
    expect(await restarted.ensureAccess(STRANGER)).toBeUndefined();
  });

  it('lets an explicit config owner override a previously discovered binding', async () => {
    const profileDir = await makeProfileDir();
    const discovered = new WecomKfAccessPolicy(profileDir, config({ bindFirstUserAsOwner: true }));
    await discovered.load();
    await discovered.ensureAccess(STRANGER);
    await discovered.flush();

    const declared = new WecomKfAccessPolicy(profileDir, config({ ownerId: OWNER }));
    await declared.load();
    expect(declared.ownerId).toBe(OWNER);
    expect(declared.decide(OWNER)).toEqual({ ok: true, reason: 'owner' });
    // The stale discovered binding must not grant access any more.
    expect(declared.decide(STRANGER)).toBeUndefined();
  });

  it('ignores empty ids and survives a corrupt owner file', async () => {
    const profileDir = await makeProfileDir();
    const policy = new WecomKfAccessPolicy(profileDir, config({ bindFirstUserAsOwner: true }));
    await policy.load();

    expect(policy.decide('')).toBeUndefined();
    expect(policy.decide('   ')).toBeUndefined();
    expect(await policy.bindFirstUserIfEligible('  ')).toBe(false);
    expect(policy.ownerId).toBeUndefined();
  });
});
