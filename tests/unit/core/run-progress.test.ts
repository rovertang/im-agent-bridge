import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROGRESS_DELAYS_MS,
  formatStillRunning,
  MAX_PROGRESS_MESSAGES,
  normalizeProgressDelays,
  resolveProgressDelays,
  RunProgressGate,
} from '../../../src/core/run-progress';

describe('run progress policy', () => {
  it('defaults to two late thresholds so short runs stay silent', () => {
    expect(DEFAULT_PROGRESS_DELAYS_MS).toEqual([60_000, 180_000]);
    expect(MAX_PROGRESS_MESSAGES).toBe(2);
    expect(resolveProgressDelays(undefined)).toBe(DEFAULT_PROGRESS_DELAYS_MS);
    expect(resolveProgressDelays({ enabled: true, delaysMs: [5_000] })).toEqual([5_000]);
    // A half-written config must not silence progress by accident.
    expect(resolveProgressDelays({ enabled: true, delaysMs: [] })).toBe(DEFAULT_PROGRESS_DELAYS_MS);
    expect(resolveProgressDelays({ enabled: false, delaysMs: [5_000] })).toEqual([]);
  });

  it('opens the gate only when the tool count grew since the last line', () => {
    const gate = new RunProgressGate();
    expect(gate.allow(0)).toBe(false); // still waiting on the model
    expect(gate.allow(2)).toBe(true);
    expect(gate.allow(2)).toBe(false); // nothing new at the next threshold
    expect(gate.allow(3)).toBe(true);
    expect(gate.allow(1)).toBe(false);
  });

  it('normalises operator thresholds to ascending whole milliseconds, at most two', () => {
    expect(normalizeProgressDelays(undefined)).toBeUndefined();
    expect(normalizeProgressDelays([180_000, 60_500.7])).toEqual([60_500, 180_000]);
    expect(normalizeProgressDelays([1, 2, 3])).toHaveLength(MAX_PROGRESS_MESSAGES);
    expect(() => normalizeProgressDelays('60s')).toThrow(/must be an array/);
    expect(() => normalizeProgressDelays([-1])).toThrow(/non-negative/);
  });

  it('formats a short line without the tool counter', () => {
    expect(formatStillRunning(61)).toBe('⏳ 仍在执行（已 61s）');
  });
});
