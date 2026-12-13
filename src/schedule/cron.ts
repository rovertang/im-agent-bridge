/**
 * Minimal 5-field cron parser and matcher.
 *
 * Supported syntax per field: `*`, `?`, `a`, `a-b`, `*\/n`, `a-b/n`, `a/n`,
 * and comma-separated lists of those. Month/day names are not supported on
 * purpose — the bridge tells the agent to emit numeric fields, and a small,
 * predictable grammar is easier to validate than a full cron dialect.
 *
 * Matching runs against the host's local time (`Date` fields); DST follows
 * whatever the platform `Date` reports.
 */

export interface CronFields {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  daysOfMonth: ReadonlySet<number>;
  months: ReadonlySet<number>;
  daysOfWeek: ReadonlySet<number>;
  /** `true` when the field was not a bare `*`/`?`; drives the DOM/DOW OR rule. */
  domRestricted: boolean;
  dowRestricted: boolean;
}

const FIELD_SPECS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day-of-week', min: 0, max: 7 },
] as const;

const MAX_SEARCH_DAYS = 366;

function parseNumber(raw: string, field: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw)) throw new Error(`invalid cron ${field} value "${raw}"`);
  const value = Number(raw);
  if (value < min || value > max) {
    throw new Error(`cron ${field} value ${value} is outside ${min}-${max}`);
  }
  return value;
}

function parseField(
  source: string,
  spec: (typeof FIELD_SPECS)[number],
): { values: Set<number>; restricted: boolean } {
  const { name, min, max } = spec;
  const values = new Set<number>();
  let restricted = false;

  for (const part of source.split(',')) {
    if (part === '' ) throw new Error(`empty ${name} list item`);
    let rangePart = part;
    let step = 1;
    const slash = part.indexOf('/');
    if (slash >= 0) {
      rangePart = part.slice(0, slash);
      const rawStep = part.slice(slash + 1);
      if (!/^\d+$/.test(rawStep) || Number(rawStep) === 0) {
        throw new Error(`invalid ${name} step "${rawStep}"`);
      }
      step = Number(rawStep);
    }

    let start: number;
    let end: number;
    if (rangePart === '*' || rangePart === '?') {
      start = min;
      end = max;
      // `?` is always unrestricted; `*/n` is a real restriction.
      if (rangePart === '*') restricted = slash >= 0;
    } else if (rangePart.includes('-')) {
      const [rawStart, rawEnd] = rangePart.split('-');
      if (rawStart === undefined || rawEnd === undefined) {
        throw new Error(`invalid ${name} range "${rangePart}"`);
      }
      start = parseNumber(rawStart, name, min, max);
      end = parseNumber(rawEnd, name, min, max);
      restricted = true;
    } else {
      start = parseNumber(rangePart, name, min, max);
      end = slash >= 0 ? max : start;
      restricted = true;
    }

    if (start > end) throw new Error(`cron ${name} range ${start}-${end} is inverted`);
    for (let value = start; value <= end; value += step) values.add(value);
  }

  if (values.size === 0) throw new Error(`cron ${name} field selects nothing`);
  return { values, restricted };
}

export function parseCron(expression: string): CronFields {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error('cron must have exactly 5 fields: minute hour day month weekday');
  }
  const [minute, hour, day, month, weekday] = fields as [string, string, string, string, string];

  const minutes = parseField(minute, FIELD_SPECS[0]);
  const hours = parseField(hour, FIELD_SPECS[1]);
  const daysOfMonth = parseField(day, FIELD_SPECS[2]);
  const months = parseField(month, FIELD_SPECS[3]);
  const daysOfWeek = parseField(weekday, FIELD_SPECS[4]);

  // 7 is an alias for Sunday in cron; normalise so Date#getDay() matches.
  if (daysOfWeek.values.has(7)) {
    daysOfWeek.values.delete(7);
    daysOfWeek.values.add(0);
  }

  return {
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: daysOfMonth.values,
    months: months.values,
    daysOfWeek: daysOfWeek.values,
    domRestricted: daysOfMonth.restricted,
    dowRestricted: daysOfWeek.restricted,
  };
}

/** True when `date` (local time, minute precision) satisfies the cron fields. */
export function cronMatches(fields: CronFields, date: Date): boolean {
  if (!fields.minutes.has(date.getMinutes())) return false;
  if (!fields.hours.has(date.getHours())) return false;
  if (!fields.months.has(date.getMonth() + 1)) return false;

  const dom = fields.daysOfMonth.has(date.getDate());
  const dow = fields.daysOfWeek.has(date.getDay());
  // Standard cron: when both day fields are restricted, either may match.
  return fields.domRestricted && fields.dowRestricted ? dom || dow : dom && dow;
}

/** Next matching minute after `from` (exclusive), or undefined within a year. */
export function nextCronRun(expression: string, from: Date = new Date()): Date | undefined {
  const fields = parseCron(expression);
  const candidate = new Date(from.getTime());
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);

  const limit = from.getTime() + MAX_SEARCH_DAYS * 24 * 60 * 60 * 1000;
  while (candidate.getTime() <= limit) {
    if (cronMatches(fields, candidate)) return new Date(candidate.getTime());
    candidate.setMinutes(candidate.getMinutes() + 1);
  }
  return undefined;
}

/** Human description used by the CLI and `/schedule list`. */
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function describeCron(expression: string): string {
  const fields = parseCron(expression);
  const pad = (value: number): string => String(value).padStart(2, '0');
  const minutes = [...fields.minutes].sort((a, b) => a - b);
  const hours = [...fields.hours].sort((a, b) => a - b);
  if (!fields.domRestricted && fields.dowRestricted && hours.length === 1 && minutes.length === 1) {
    const days = [...fields.daysOfWeek].sort((a, b) => a - b).map((day) => WEEKDAYS[day] ?? '?');
    return `每${days.join('、')} ${pad(hours[0]!)}:${pad(minutes[0]!)}`;
  }
  if (fields.domRestricted || fields.dowRestricted) return expression;
  if (minutes.length === 60) return hours.length === 24 ? '每分钟' : '指定小时内的每分钟';
  if (hours.length === 24) return `每小时的第 ${minutes.join('、')} 分`;
  if (hours.length === 1 && minutes.length === 1) return `每天 ${pad(hours[0]!)}:${pad(minutes[0]!)}`;
  return expression;
}
