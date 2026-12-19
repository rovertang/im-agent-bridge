/**
 * Profile-level persona & memory configuration ("人设与记忆").
 *
 * Opt-in per profile: an absent `persona` block keeps the profile untouched
 * (default off). When enabled, the bridge injects the workspace's `SOUL.md`,
 * `USER.md`, and `MEMORY.md` under strict character budgets and privacy
 * boundaries, and triggers background compaction when `MEMORY.md` or `USER.md`
 * crosses the configured watermark.
 */

export type PersonaFileKind = 'soul' | 'user' | 'memory';

export interface PersonaBudgets {
  soul: number;
  user: number;
  memory: number;
}

export interface PersonaConfig {
  /** Master switch. A present block without an explicit value counts as on. */
  enabled: boolean;
  /** Maximum effective character budgets for SOUL.md, USER.md, and MEMORY.md. */
  budgets: PersonaBudgets;
  /** Watermark ratio (0.60–0.95) above which review/compaction triggers. */
  compactThreshold: number;
  /** Target ratio (0.30 to compactThreshold - 0.05) after compaction. */
  compactTarget: number;
  /** Minimum hours between automatic compaction attempts for the same file. */
  cooldownHours: number;
}

export const DEFAULT_PERSONA_BUDGETS: Readonly<PersonaBudgets> = {
  soul: 2500,
  user: 2000,
  memory: 4000,
};

export const DEFAULT_COMPACT_THRESHOLD = 0.8;
export const DEFAULT_COMPACT_TARGET = 0.55;
export const DEFAULT_COOLDOWN_HOURS = 24;

export const MIN_PERSONA_BUDGET = 500;
export const MAX_PERSONA_BUDGET = 20_000;
export const MIN_COMPACT_THRESHOLD = 0.6;
export const MAX_COMPACT_THRESHOLD = 0.95;
export const MIN_COMPACT_TARGET = 0.3;
export const MIN_HYSTERESIS_GAP = 0.05;
export const MIN_COOLDOWN_HOURS = 1;
export const MAX_COOLDOWN_HOURS = 168;

function parseBudget(value: unknown, fallback: number, name: string): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`persona.budgets.${name} must be an integer`);
  }
  if (value < MIN_PERSONA_BUDGET || value > MAX_PERSONA_BUDGET) {
    throw new Error(
      `persona.budgets.${name} must be between ${MIN_PERSONA_BUDGET} and ${MAX_PERSONA_BUDGET}`,
    );
  }
  return value;
}

function parseRatio(value: unknown, fallback: number, name: string): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`persona.${name} must be a number`);
  }
  return Math.round(value * 1000) / 1000;
}

export function normalizePersona(input: unknown): PersonaConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('persona must be an object');
  }
  const raw = input as Record<string, unknown>;
  const enabled = raw.enabled === undefined ? true : raw.enabled === true;

  const rawBudgets =
    raw.budgets === undefined || raw.budgets === null
      ? {}
      : typeof raw.budgets === 'object' && !Array.isArray(raw.budgets)
        ? (raw.budgets as Record<string, unknown>)
        : (() => {
            throw new Error('persona.budgets must be an object');
          })();

  const budgets: PersonaBudgets = {
    soul: parseBudget(rawBudgets.soul, DEFAULT_PERSONA_BUDGETS.soul, 'soul'),
    user: parseBudget(rawBudgets.user, DEFAULT_PERSONA_BUDGETS.user, 'user'),
    memory: parseBudget(rawBudgets.memory, DEFAULT_PERSONA_BUDGETS.memory, 'memory'),
  };

  const compactThreshold = parseRatio(
    raw.compactThreshold,
    DEFAULT_COMPACT_THRESHOLD,
    'compactThreshold',
  );
  if (compactThreshold < MIN_COMPACT_THRESHOLD || compactThreshold > MAX_COMPACT_THRESHOLD) {
    throw new Error(
      `persona.compactThreshold must be between ${MIN_COMPACT_THRESHOLD} and ${MAX_COMPACT_THRESHOLD}`,
    );
  }

  const defaultTarget = Math.min(
    DEFAULT_COMPACT_TARGET,
    Math.round((compactThreshold - 0.15) * 1000) / 1000,
  );
  const compactTarget = parseRatio(raw.compactTarget, defaultTarget, 'compactTarget');
  if (compactTarget < MIN_COMPACT_TARGET) {
    throw new Error(`persona.compactTarget must be at least ${MIN_COMPACT_TARGET}`);
  }
  if (compactThreshold - compactTarget < MIN_HYSTERESIS_GAP - 1e-9) {
    throw new Error(
      `persona.compactTarget must be at least ${MIN_HYSTERESIS_GAP} below persona.compactThreshold`,
    );
  }

  let cooldownHours = DEFAULT_COOLDOWN_HOURS;
  if (raw.cooldownHours !== undefined && raw.cooldownHours !== null) {
    if (
      typeof raw.cooldownHours !== 'number' ||
      !Number.isFinite(raw.cooldownHours) ||
      !Number.isInteger(raw.cooldownHours)
    ) {
      throw new Error('persona.cooldownHours must be an integer');
    }
    if (raw.cooldownHours < MIN_COOLDOWN_HOURS || raw.cooldownHours > MAX_COOLDOWN_HOURS) {
      throw new Error(
        `persona.cooldownHours must be between ${MIN_COOLDOWN_HOURS} and ${MAX_COOLDOWN_HOURS}`,
      );
    }
    cooldownHours = raw.cooldownHours;
  }

  return {
    enabled,
    budgets,
    compactThreshold,
    compactTarget,
    cooldownHours,
  };
}
