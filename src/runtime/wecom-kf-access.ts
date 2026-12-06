/**
 * Access policy for the 微信客服 channel.
 *
 * A 微信客服 link is public: anyone holding it can open a conversation, and
 * this bridge can execute code on the host. The policy is therefore
 * fail-closed by default; `accessMode: 'public'` explicitly opens customer
 * chat to everyone without binding them as owners. In restricted mode:
 *
 *   - `ownerId` in the channel config always wins;
 *   - otherwise an explicit `allowedUsers` allow-list;
 *   - otherwise deny — unless `bindFirstUserAsOwner` is explicitly opt-in
 *     (`true`), in which case the first inbound `external_userid` is bound as
 *     owner once (recorded in `<profileDir>/wecom-kf/owner.json`). The default
 *     is `false`: a KF link is public, so the first stranger to open it must
 *     not inherit a code-executing agent. Use the opt-in only for a supervised
 *     first run, then write the owner id into the config file.
 *
 * Unlike the Lark channel there is no bot-owner handshake, so the owner id is
 * discovered from traffic and persisted in the profile state dir; the channel
 * config remains the hand-edited source of truth (an explicit ownerId there
 * skips the bootstrap binding entirely).
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';
import type { AccessDecision } from '../policy/access';
import type { WecomKfChannelConfig } from '../channel/wecom-kf/config';

/** `<profileDir>/wecom-kf/owner.json` — bound owner discovered from traffic. */
export function wecomKfOwnerPath(profileDir: string): string {
  return join(profileDir, 'wecom-kf', 'owner.json');
}

interface OwnerFile {
  version: 1;
  externalUserId: string;
  boundAt: string;
}

/**
 * Stateful access policy for one profile.
 *
 * `load()` is optional (a missing file means "no owner bound yet"); `decide()`
 * is synchronous once loaded, and {@link ensureAccess} performs the one-time
 * first-sender binding.
 */
export class WecomKfAccessPolicy {
  private boundOwnerId: string | undefined;
  private loaded = false;
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly profileDir: string,
    private readonly config: WecomKfChannelConfig,
  ) {}

  /** Effective owner: explicit config wins over the discovered binding. */
  get ownerId(): string | undefined {
    return this.config.ownerId || this.boundOwnerId;
  }

  /** Read the one-time owner binding (best effort; never fatal). */
  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = JSON.parse(
        await readFile(wecomKfOwnerPath(this.profileDir), 'utf8'),
      ) as Partial<OwnerFile> | undefined;
      if (
        raw &&
        typeof raw === 'object' &&
        raw.version === 1 &&
        typeof raw.externalUserId === 'string' &&
        raw.externalUserId.trim()
      ) {
        this.boundOwnerId = raw.externalUserId.trim();
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      log.warn('wecom-kf', 'owner-load-failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Synchronous decision; `undefined` = deny (fail closed). */
  decide(externalUserId: string): AccessDecision | undefined {
    const peer = externalUserId.trim();
    if (!peer) return undefined;
    const owner = this.ownerId;
    if (owner && peer === owner) return { ok: true, reason: 'owner' };
    if (this.config.allowedUsers.includes(peer)) return { ok: true, reason: 'allowed-user' };
    if (this.config.accessMode === 'public') return { ok: true, reason: 'allowed-public' };
    return undefined;
  }

  /**
   * Decide, first attempting the one-time owner bootstrap for a fresh install.
   * Returns `undefined` when the peer is denied.
   */
  async ensureAccess(externalUserId: string): Promise<AccessDecision | undefined> {
    const direct = this.decide(externalUserId);
    if (direct) return direct;
    const bound = await this.bindFirstUserIfEligible(externalUserId);
    if (!bound) return undefined;
    return this.decide(externalUserId);
  }

  /**
   * Bind the first inbound sender as owner when the config allows it and no
   * owner/allow-list exists yet. Returns true when a new binding was written.
   */
  async bindFirstUserIfEligible(externalUserId: string): Promise<boolean> {
    const peer = externalUserId.trim();
    if (!peer) return false;
    if (this.config.accessMode === 'public') return false;
    if (this.config.ownerId) return false;
    if (this.config.allowedUsers.length > 0) return false;
    if (this.config.bindFirstUserAsOwner !== true) return false;
    if (this.boundOwnerId) return false;

    this.boundOwnerId = peer;
    const payload: OwnerFile = {
      version: 1,
      externalUserId: peer,
      boundAt: new Date().toISOString(),
    };
    this.saving = this.saving
      .then(async () => {
        await writeFileAtomic(
          wecomKfOwnerPath(this.profileDir),
          `${JSON.stringify(payload, null, 2)}\n`,
          { mode: 0o600 },
        );
        log.info('wecom-kf', 'owner-bound', { source: 'first-inbound-message' });
      })
      .catch((err: unknown) => {
        // Keep the in-memory binding: the current session still works, and the
        // next start re-binds if the write really failed.
        log.warn('wecom-kf', 'owner-persist-failed', {
          err: err instanceof Error ? err.message : String(err),
        });
      });
    return true;
  }

  /** Resolve once any pending owner write has flushed (shutdown/test seam). */
  async flush(): Promise<void> {
    await this.saving;
  }
}
