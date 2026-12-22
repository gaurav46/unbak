/**
 * Standard 5-field cron expression parser, validator, preset catalog, and timezone-aware
 * next-run calculator.
 *
 * Mirrors `crates/unbak-server/src/cron.rs`:
 *   minute (0-59) hour (0-23) day-of-month (1-31) month (1-12/JAN-DEC) day-of-week (0-7/SUN-SAT)
 */

const MAX_CRON_EXPR_BYTES = 256;
const MAX_SEARCH_YEARS = 8;

export interface ScheduleIntervalPreset {
  readonly id: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly cron: string;
  readonly quickPick?: boolean;
}

/** Curated interval presets mapped to standard 5-field cron expressions. */
export const SCHEDULE_INTERVAL_PRESETS: readonly ScheduleIntervalPreset[] = [
  {
    id: '15m',
    label: 'Every 15 minutes',
    shortLabel: '15m',
    cron: '*/15 * * * *',
    quickPick: true,
  },
  {
    id: '1h',
    label: 'Every 1 hour',
    shortLabel: '1h',
    cron: '0 * * * *',
    quickPick: true,
  },
  {
    id: '2h',
    label: 'Every 2 hours',
    shortLabel: '2h',
    cron: '0 */2 * * *',
  },
  {
    id: '3h',
    label: 'Every 3 hours',
    shortLabel: '3h',
    cron: '0 */3 * * *',
  },
  {
    id: '6h',
    label: 'Every 6 hours',
    shortLabel: '6h',
    cron: '0 */6 * * *',
    quickPick: true,
  },
  {
    id: '8h',
    label: 'Every 8 hours',
    shortLabel: '8h',
    cron: '0 */8 * * *',
  },
  {
    id: '12h',
    label: 'Every 12 hours',
    shortLabel: '12h',
    cron: '0 */12 * * *',
    quickPick: true,
  },
  {
    id: '24h',
    label: 'Every 24 hours',
    shortLabel: '24h',
    cron: '0 2 * * *',
    quickPick: true,
  },
] as const;

/** Default cron expression selected when switching into Scheduled preset mode. */
export const DEFAULT_PRESET_CRON = '0 2 * * *';

/** Common IANA timezones surfaced in the schedule timezone picker. */
export const COMMON_IANA_TIMEZONES: readonly string[] = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Toronto',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Pacific/Auckland',
] as const;

export interface TimeZoneOption {
  readonly value: string;
  readonly label: string;
}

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

interface CivilParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export type CronValidationResult =
  | {
      valid: true;
      normalized: string;
      timeZone: string;
      nextRunAt: Date;
      nextRunIso: string;
      description: string;
    }
  | {
      valid: false;
      error: string;
    };

/** Match a cron expression against the curated interval preset list. */
export function findSchedulePreset(cron: string | null | undefined): ScheduleIntervalPreset | null {
  if (!cron) return null;
  const normalized = cron.trim().split(/\s+/).join(' ');
  return SCHEDULE_INTERVAL_PRESETS.find((preset) => preset.cron === normalized) ?? null;
}

/** Check whether a string is a valid IANA timezone identifier supported by `Intl`. */
export function isValidTimeZone(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return false;
  // eslint-disable-next-line no-control-regex
  if (!/^[\x20-\x7E]+$/.test(trimmed)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

function normalizeTimeZone(timeZone?: string | null): string {
  const trimmed = timeZone?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : 'UTC';
}

function formatOffsetLabel(timeZone: string, referenceDate: Date): string {
  if (timeZone === 'UTC') return 'UTC';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'shortOffset',
    }).formatToParts(referenceDate);
    const rawOffset = parts.find((p) => p.type === 'timeZoneName')?.value ?? '';
    if (!rawOffset) return timeZone;
    const normalized = rawOffset === 'GMT' ? 'UTC' : rawOffset.replace(/^GMT/, 'UTC');
    return `${timeZone} (${normalized})`;
  } catch {
    return timeZone;
  }
}

/** Build deduplicated timezone select options including UTC, common IANA zones, browser local, and any active value. */
export function getTimeZoneOptions(
  currentTimeZone?: string | null,
  referenceDate: Date = new Date(),
): TimeZoneOption[] {
  const zones: string[] = [...COMMON_IANA_TIMEZONES];
  try {
    const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (localTz && isValidTimeZone(localTz) && !zones.includes(localTz)) {
      zones.splice(1, 0, localTz);
    }
  } catch {
    // Ignore environments without resolved local timezone.
  }
  const current = currentTimeZone?.trim();
  if (current && isValidTimeZone(current) && !zones.includes(current)) {
    zones.splice(1, 0, current);
  }
  return zones.map((tz) => ({
    value: tz,
    label: formatOffsetLabel(tz, referenceDate),
  }));
}

function getZonedParts(date: Date, timeZone: string): CivilParts {
  if (timeZone === 'UTC') {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds(),
    };
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);

  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number.parseInt(part.value, 10);
    else if (part.type === 'month') month = Number.parseInt(part.value, 10);
    else if (part.type === 'day') day = Number.parseInt(part.value, 10);
    else if (part.type === 'hour') hour = Number.parseInt(part.value, 10) % 24;
    else if (part.type === 'minute') minute = Number.parseInt(part.value, 10);
    else if (part.type === 'second') second = Number.parseInt(part.value, 10);
  }
  return { year, month, day, hour, minute, second };
}

function getTimeZoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = getZonedParts(new Date(utcMs), timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    0,
  );
  return asUtc - utcMs;
}

function sameCivilMinute(
  parts: CivilParts,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): boolean {
  return (
    parts.year === year &&
    parts.month === month &&
    parts.day === day &&
    parts.hour === hour &&
    parts.minute === minute
  );
}

/**
 * Convert a local wall-clock `(year, month, day, hour, minute)` in `timeZone` to an instant `Date`
 * using compatible DST disambiguation (earlier offset on fall-back repeats, forward shift across
 * spring-forward gaps).
 */
function resolveLocalWallClock(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const wallMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  if (timeZone === 'UTC') {
    return new Date(wallMs);
  }

  const offset1 = getTimeZoneOffsetMs(wallMs, timeZone);
  const candidate1 = wallMs - offset1;
  const offset2 = getTimeZoneOffsetMs(candidate1, timeZone);
  const candidate2 = wallMs - offset2;

  const check2 = getZonedParts(new Date(candidate2), timeZone);
  if (sameCivilMinute(check2, year, month, day, hour, minute)) {
    // Check if an earlier offset maps to the same wall-clock time (fall-back repeat).
    const earlier = candidate2 - 3_600_000;
    const earlierParts = getZonedParts(new Date(earlier), timeZone);
    if (sameCivilMinute(earlierParts, year, month, day, hour, minute)) {
      return new Date(earlier);
    }
    return new Date(candidate2);
  }

  // Spring-forward gap: use the pre-transition offset so the wall-clock shifts forward across the gap.
  const preGapOffset = getTimeZoneOffsetMs(candidate2 - 3_600_000, timeZone);
  return new Date(wallMs - preGapOffset);
}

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

function daysInCalendarMonth(year: number, month: number): number {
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
  timeZone: string = 'UTC',
): Date | null {
  const afterParts = getZonedParts(after, timeZone);
  const startCivil = new Date(
    Date.UTC(
      afterParts.year,
      afterParts.month - 1,
      afterParts.day,
      afterParts.hour,
      afterParts.minute + 1,
      0,
      0,
    ),
  );
  const maxYear = startCivil.getUTCFullYear() + MAX_SEARCH_YEARS;
  let year = startCivil.getUTCFullYear();
  let month = startCivil.getUTCMonth() + 1;
  let day = startCivil.getUTCDate();
  let hour = startCivil.getUTCHours();
  let minute = startCivil.getUTCMinutes();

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

    const dim = daysInCalendarMonth(year, month);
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

    const candidate = resolveLocalWallClock(year, month, day, hour, nextMinute, timeZone);
    if (candidate.getTime() > after.getTime()) {
      return candidate;
    }

    // Fall-back repeat: earlier offset was at or before `after`; advance wall-clock cursor by 1 minute.
    const nextCursor = new Date(Date.UTC(year, month - 1, day, hour, nextMinute + 1, 0, 0));
    year = nextCursor.getUTCFullYear();
    month = nextCursor.getUTCMonth() + 1;
    day = nextCursor.getUTCDate();
    hour = nextCursor.getUTCHours();
    minute = nextCursor.getUTCMinutes();
  }

  return null;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Produce a concise human-readable summary for common 5-field cron expressions. */
export function describeCronExpression(normalized: string, timeZone?: string | null): string {
  const tzLabel = normalizeTimeZone(timeZone);
  const parts = normalized.split(' ');
  const [min, hr, dom, mon, dow] = parts;
  if (!min || !hr || !dom || !mon || !dow) return `${tzLabel} cron schedule`;

  if (min === '*' && hr === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `Every minute (${tzLabel})`;
  }
  const stepMin = /^\*\/(\d+)$/.exec(min);
  if (stepMin && hr === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `Every ${stepMin[1]} minutes (${tzLabel})`;
  }
  const stepHr = /^\*\/(\d+)$/.exec(hr);
  if (min === '0' && stepHr && dom === '*' && mon === '*' && dow === '*') {
    return `Every ${stepHr[1]} hours (${tzLabel})`;
  }
  if (/^\d+$/.test(min) && hr === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `Hourly at :${pad2(Number(min))} ${tzLabel}`;
  }
  if (/^\d+$/.test(min) && /^\d+$/.test(hr) && dom === '*' && mon === '*') {
    const time = `${pad2(Number(hr))}:${pad2(Number(min))} ${tzLabel}`;
    if (dow === '*') return `Daily at ${time}`;
    if (dow === '1-5' || dow.toUpperCase() === 'MON-FRI') return `Weekdays at ${time}`;
  }
  return `${tzLabel} cron schedule`;
}

/** Format an ISO-8601 timestamp or `Date` in the given IANA timezone (defaulting to UTC). */
export function formatUtcScheduleTime(isoOrDate: string | Date, timeZone?: string | null): string {
  const d = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  if (!Number.isFinite(d.getTime())) return String(isoOrDate);
  const tz = normalizeTimeZone(timeZone);
  if (tz === 'UTC' || !isValidTimeZone(tz)) {
    const mon = UTC_MONTH_SHORT[d.getUTCMonth()] ?? 'Jan';
    return `${mon} ${d.getUTCDate()}, ${d.getUTCFullYear()} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`;
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  }).formatToParts(d);
  let mon = '';
  let day = '';
  let year = '';
  let hour = '';
  let minute = '';
  let tzName = tz;
  for (const part of parts) {
    if (part.type === 'month') mon = part.value;
    else if (part.type === 'day') day = part.value;
    else if (part.type === 'year') year = part.value;
    else if (part.type === 'hour') hour = part.value === '24' ? '00' : part.value;
    else if (part.type === 'minute') minute = part.value;
    else if (part.type === 'timeZoneName') tzName = part.value;
  }
  return `${mon} ${day}, ${year} ${hour}:${minute} ${tzName}`;
}

/** Alias for [`formatUtcScheduleTime`] when formatting localized schedule timestamps. */
export const formatScheduleTime = formatUtcScheduleTime;

/** Validate a 5-field cron expression and compute its next scheduled run time in `timeZone`. */
export function validateCronExpression(
  raw: string,
  after: Date = new Date(),
  timeZone?: string | null,
): CronValidationResult {
  const tz = normalizeTimeZone(timeZone);
  if (!isValidTimeZone(tz)) {
    return { valid: false, error: `Invalid IANA timezone "${tz}".` };
  }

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

  const nextRunAt = computeNextRunAfter(minutes, hours, dom, months, dow, after, tz);
  if (!nextRunAt) {
    return {
      valid: false,
      error: `Cron expression never matches a valid calendar date within ${MAX_SEARCH_YEARS} years.`,
    };
  }

  const normalized = parts.join(' ');
  return {
    valid: true,
    normalized,
    timeZone: tz,
    nextRunAt,
    nextRunIso: nextRunAt.toISOString(),
    description: describeCronExpression(normalized, tz),
  };
}
