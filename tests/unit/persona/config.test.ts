import { describe, expect, it } from 'vitest';
import {
  DEFAULT_COMPACT_TARGET,
  DEFAULT_COMPACT_THRESHOLD,
  DEFAULT_COOLDOWN_HOURS,
  DEFAULT_PERSONA_BUDGETS,
  normalizePersona,
} from '../../../src/persona/config';
import { normalizeProfileConfig } from '../../../src/config/profile-schema';

describe('persona config', () => {
  it('applies sensible defaults when an empty block is provided', () => {
    expect(normalizePersona({})).toEqual({
      enabled: true,
      budgets: { ...DEFAULT_PERSONA_BUDGETS },
      compactThreshold: DEFAULT_COMPACT_THRESHOLD,
      compactTarget: DEFAULT_COMPACT_TARGET,
      cooldownHours: DEFAULT_COOLDOWN_HOURS,
    });
  });

  it('allows explicit disable and custom budgets/watermarks', () => {
    expect(
      normalizePersona({
        enabled: false,
        budgets: { soul: 3000, user: 1500, memory: 5000 },
        compactThreshold: 0.75,
        compactTarget: 0.5,
        cooldownHours: 12,
      }),
    ).toEqual({
      enabled: false,
      budgets: { soul: 3000, user: 1500, memory: 5000 },
      compactThreshold: 0.75,
      compactTarget: 0.5,
      cooldownHours: 12,
    });
  });

  it('rejects out-of-range budgets, thresholds, and missing hysteresis gap', () => {
    expect(() => normalizePersona({ budgets: { memory: 100 } })).toThrow(/budgets\.memory/);
    expect(() => normalizePersona({ budgets: { soul: 2500.5 } })).toThrow(/integer/);
    expect(() => normalizePersona({ compactThreshold: 0.5 })).toThrow(/compactThreshold/);
    expect(() => normalizePersona({ compactThreshold: 0.99 })).toThrow(/compactThreshold/);
    expect(() => normalizePersona({ compactThreshold: 0.8, compactTarget: 0.78 })).toThrow(
      /below persona\.compactThreshold/,
    );
    expect(() => normalizePersona({ compactTarget: 0.2 })).toThrow(/compactTarget/);
    expect(() => normalizePersona({ cooldownHours: 0 })).toThrow(/cooldownHours/);
  });

  it('integrates cleanly with ProfileConfig (absent by default, preserved when set)', () => {
    const base = {
      schemaVersion: 2 as const,
      agentKind: 'claude' as const,
      channel: { kind: 'weixin' as const },
      weixin: { accounts: [] },
    };
    const withoutPersona = normalizeProfileConfig(base);
    expect(withoutPersona.persona).toBeUndefined();

    const withPersona = normalizeProfileConfig({ ...base, persona: { enabled: true } });
    expect(withPersona.persona?.enabled).toBe(true);
    expect(withPersona.persona?.budgets).toEqual(DEFAULT_PERSONA_BUDGETS);
  });
});
