/**
 * Standard 5-field UTC cron expression parser, validator, and next-run calculator.
 *
 * Mirrors `crates/unbak-server/src/cron.rs`:
 *   minute (0-59) hour (0-23) day-of-month (1-31) month (1-12/JAN-DEC) day-of-week (0-7/SUN-SAT)
 */

const MAX_CRON_EXPR_BYTES = 256;
const MAX_SEARCH_YEARS = 8;

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_NAMES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const UTC_MONTH_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

interface ParsedField {
  values: ReadonlySet<number>;
  isWildcard: boolean;
}

export type CronValidationResult =
  | {
      valid: true;
      normalized: string;
      nextRunAt: Date;
      nextRunIso: string;
      description: string;
    }
  | {
      valid: false;
      error: string;
    };

function parseValue(
  token: string,
  field: string,
  min: number,
  max: number,
  names?: Record<string, number>,
): number | string {
  if (!token) return `invalid ${field} field: empty value`;
  const upper = token.toUpperCase();
  if (names && Object.prototype.hasOwnProperty.call(names, upper)) {
    const mapped = names[upper];
    if (mapped !== undefined) return mapped;
  }
  if (!/^\d+$/.test(token)) {
    return `invalid ${field} field "${token}": expected integer in ${min}..=${max}`;
  }
  const num = Number.parseInt(token, 10);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    return `invalid ${field} field "${token}": value out of range ${min}..=${max}`;
  }
  return num;
}

function parseField(
  raw: string,
  field: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  foldSundaySeven = false,
): ParsedField | string {
  if (!raw) return `invalid ${field} field: field cannot be empty`;
  const isWildcard = raw === '*';
  const values = new Set<number>();

  for (const segment of raw.split(',')) {
    if (!segment) return `invalid ${field} field "${raw}": empty list item`;

    const slashIdx = segment.indexOf('/');
    let base = segment;
    let step: number | null = null;
    if (slashIdx !== -1) {
      base = segment.slice(0, slashIdx);
      const stepStr = segment.slice(slashIdx + 1);
      if (!/^\d+$/.test(stepStr)) {
        return `invalid ${field} field "${segment}": step must be a positive integer`;
      }
      const parsedStep = Number.parseInt(stepStr, 10);
      if (!Number.isSafeInteger(parsedStep) || parsedStep < 1 || parsedStep > 255) {
        return `invalid ${field} field "${segment}": step must be at least 1`;
      }
      step = parsedStep;
    }

    let start: number;
    let end: number;
    if (base === '*') {
      start = min;
      end = max;
    } else if (base.includes('-')) {
      const dashIdx = base.indexOf('-');
      const lo = parseValue(base.slice(0, dashIdx), field, min, max, names);
      if (typeof lo === 'string') return lo;
      const hi = parseValue(base.slice(dashIdx + 1), field, min, max, names);
      if (typeof hi === 'string') return hi;
      if (lo > hi) {
        return `invalid ${field} field "${segment}": range start ${lo} is greater than range end ${hi}`;
      }
      start = lo;
      end = hi;
    } else {
      const single = parseValue(base, field, min, max, names);
      if (typeof single === 'string') return single;
      start = single;
      end = step !== null ? max : single;
    }

    const stride = step ?? 1;
    for (let current = start; current <= end; current += stride) {
      values.add(foldSundaySeven && current === 7 ? 0 : current);
    }
  }

  if (values.size === 0) {
    return `invalid ${field} field "${raw}": field matches no values`;
  }
  return { values, isWildcard };
}

function nextAtOrAfter(values: ReadonlySet<number>, start: number, max: number): number | null {
  for (let v = start; v <= max; v += 1) {
    if (values.has(v)) return v;
  }
  return null;
}

function daysInUtcMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function matchesDay(
  dom: ParsedField,
  dow: ParsedField,
  year: number,
  month: number,
  day: number,
): boolean {
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const domMatch = dom.values.has(day);
  const dowMatch = dow.values.has(weekday);
  if (dom.isWildcard && dow.isWildcard) return true;
  if (!dom.isWildcard && dow.isWildcard) return domMatch;
  if (dom.isWildcard && !dow.isWildcard) return dowMatch;
  return domMatch || dowMatch;
}

function computeNextRunAfter(
  minutes: ParsedField,
  hours: ParsedField,
  dom: ParsedField,
  months: ParsedField,
  dow: ParsedField,
  after: Date,
): Date | null {
  const start = new Date(
    Date.UTC(
      after.getUTCFullYear(),
      after.getUTCMonth(),
      after.getUTCDate(),
      after.getUTCHours(),
      after.getUTCMinutes() + 1,
      0,
      0,
    ),
  );
  const maxYear = start.getUTCFullYear() + MAX_SEARCH_YEARS;
  let year = start.getUTCFullYear();
  let month = start.getUTCMonth() + 1;
  let day = start.getUTCDate();
  let hour = start.getUTCHours();
  let minute = start.getUTCMinutes();

  const firstMonth = nextAtOrAfter(months.values, 1, 12);
  const firstHour = nextAtOrAfter(hours.values, 0, 23);
  const firstMinute = nextAtOrAfter(minutes.values, 0, 59);
  if (firstMonth === null || firstHour === null || firstMinute === null) return null;

  while (year <= maxYear) {
    const nextMonth = nextAtOrAfter(months.values, month, 12);
    if (nextMonth === null) {
      year += 1;
      month = firstMonth;
      day = 1;
      hour = firstHour;
      minute = firstMinute;
      continue;
    }
    if (nextMonth !== month) {
      month = nextMonth;
      day = 1;
      hour = firstHour;
      minute = firstMinute;
    }

    const dim = daysInUtcMonth(year, month);
    let matchedDay: number | null = null;
    for (let d = day; d <= dim; d += 1) {
      if (matchesDay(dom, dow, year, month, d)) {
        matchedDay = d;
        break;
      }
    }
    if (matchedDay === null) {
      if (month === 12) {
        year += 1;
        month = firstMonth;
      } else {
        month += 1;
      }
      day = 1;
      hour = firstHour;
      minute = firstMinute;
      continue;
    }
    if (matchedDay !== day) {
      day = matchedDay;
      hour = firstHour;
      minute = firstMinute;
    }

    const nextHour = nextAtOrAfter(hours.values, hour, 23);
    if (nextHour === null) {
      const tomorrow = new Date(Date.UTC(year, month - 1, day + 1));
      year = tomorrow.getUTCFullYear();
      month = tomorrow.getUTCMonth() + 1;
      day = tomorrow.getUTCDate();
      hour = firstHour;
      minute = firstMinute;
      continue;
    }
    if (nextHour !== hour) {
      hour = nextHour;
      minute = firstMinute;
    }

    const nextMinute = nextAtOrAfter(minutes.values, minute, 59);
    if (nextMinute === null) {
      if (hour < 23) {
        hour += 1;
        minute = firstMinute;
      } else {
        const tomorrow = new Date(Date.UTC(year, month - 1, day + 1));
        year = tomorrow.getUTCFullYear();
        month = tomorrow.getUTCMonth() + 1;
        day = tomorrow.getUTCDate();
        hour = firstHour;
        minute = firstMinute;
      }
      continue;
    }

    return new Date(Date.UTC(year, month - 1, day, hour, nextMinute, 0, 0));
  }

  return null;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Produce a concise human-readable UTC summary for common 5-field cron expressions. */
export function describeCronExpression(normalized: string): string {
  const parts = normalized.split(' ');
  const [min, hr, dom, mon, dow] = parts;
  if (!min || !hr || !dom || !mon || !dow) return 'UTC cron schedule';

  if (min === '*' && hr === '*' && dom === '*' && mon === '*' && dow === '*') {
    return 'Every minute (UTC)';
  }
  const stepMin = /^\*\/(\d+)$/.exec(min);
  if (stepMin && hr === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `Every ${stepMin[1]} minutes (UTC)`;
  }
  if (/^\d+$/.test(min) && hr === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `Hourly at :${pad2(Number(min))} UTC`;
  }
  if (/^\d+$/.test(min) && /^\d+$/.test(hr) && dom === '*' && mon === '*') {
    const time = `${pad2(Number(hr))}:${pad2(Number(min))} UTC`;
    if (dow === '*') return `Daily at ${time}`;
    if (dow === '1-5' || dow.toUpperCase() === 'MON-FRI') return `Weekdays at ${time}`;
  }
  return 'UTC cron schedule';
}

/** Format an ISO-8601 timestamp or `Date` as `Dec 15, 2026 02:00 UTC`. */
export function formatUtcScheduleTime(isoOrDate: string | Date): string {
  const d = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  if (!Number.isFinite(d.getTime())) return String(isoOrDate);
  const mon = UTC_MONTH_SHORT[d.getUTCMonth()] ?? 'Jan';
  return `${mon} ${d.getUTCDate()}, ${d.getUTCFullYear()} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`;
}

/** Validate a 5-field UTC cron expression and compute its next scheduled UTC run time. */
export function validateCronExpression(
  raw: string,
  after: Date = new Date(),
): CronValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, error: 'Cron expression must not be empty.' };
  }
  if (trimmed.length > MAX_CRON_EXPR_BYTES) {
    return {
      valid: false,
      error: `Cron expression exceeds maximum length of ${MAX_CRON_EXPR_BYTES} bytes.`,
    };
  }
  // eslint-disable-next-line no-control-regex
  if (!/^[\x00-\x7F]+$/.test(trimmed)) {
    return { valid: false, error: 'Cron expression must contain only ASCII characters.' };
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) {
    return {
      valid: false,
      error: `Expected 5 fields (minute hour day-of-month month day-of-week); found ${parts.length}.`,
    };
  }

  const [minRaw, hrRaw, domRaw, monRaw, dowRaw] = parts as [string, string, string, string, string];
  const minutes = parseField(minRaw, 'minute', 0, 59);
  if (typeof minutes === 'string') return { valid: false, error: minutes };
  const hours = parseField(hrRaw, 'hour', 0, 23);
  if (typeof hours === 'string') return { valid: false, error: hours };
  const dom = parseField(domRaw, 'day-of-month', 1, 31);
  if (typeof dom === 'string') return { valid: false, error: dom };
  const months = parseField(monRaw, 'month', 1, 12, MONTH_NAMES);
  if (typeof months === 'string') return { valid: false, error: months };
  const dow = parseField(dowRaw, 'day-of-week', 0, 7, DOW_NAMES, true);
  if (typeof dow === 'string') return { valid: false, error: dow };

  const nextRunAt = computeNextRunAfter(minutes, hours, dom, months, dow, after);
  if (!nextRunAt) {
    return {
      valid: false,
      error: `Cron expression never matches a valid UTC calendar date within ${MAX_SEARCH_YEARS} years.`,
    };
  }

  const normalized = parts.join(' ');
  return {
    valid: true,
    normalized,
    nextRunAt,
    nextRunIso: nextRunAt.toISOString(),
    description: describeCronExpression(normalized),
  };
}
