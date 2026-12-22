import { describe, expect, it } from 'vitest';
import {
  SCHEDULE_INTERVAL_PRESETS,
  findSchedulePreset,
  formatScheduleTime,
  formatUtcScheduleTime,
  getTimeZoneOptions,
  isValidTimeZone,
  validateCronExpression,
} from './cron';

describe('cron helper', () => {
  it('validates 5-field UTC cron expressions and computes next run time', () => {
    const base = new Date('2026-12-14T19:52:00Z');
    const daily = validateCronExpression('0 2 * * *', base);
    expect(daily.valid).toBe(true);
    if (daily.valid) {
      expect(daily.normalized).toBe('0 2 * * *');
      expect(daily.timeZone).toBe('UTC');
      expect(daily.nextRunIso).toBe('2026-12-15T02:00:00.000Z');
      expect(daily.description).toBe('Daily at 02:00 UTC');
      expect(formatUtcScheduleTime(daily.nextRunAt)).toBe('Dec 15, 2026 02:00 UTC');
    }

    const every15 = validateCronExpression('*/15 * * * *', new Date('2026-12-14T10:15:00Z'));
    expect(every15.valid).toBe(true);
    if (every15.valid) {
      expect(every15.nextRunIso).toBe('2026-12-14T10:30:00.000Z');
      expect(every15.description).toBe('Every 15 minutes (UTC)');
    }

    const every6h = validateCronExpression('0 */6 * * *', new Date('2026-12-14T00:00:00Z'));
    expect(every6h.valid).toBe(true);
    if (every6h.valid) {
      expect(every6h.nextRunIso).toBe('2026-12-14T06:00:00.000Z');
      expect(every6h.description).toBe('Every 6 hours (UTC)');
    }

    const weekdays = validateCronExpression('30 9 * * MON-FRI', new Date('2026-12-12T00:00:00Z'));
    expect(weekdays.valid).toBe(true);
    if (weekdays.valid) {
      expect(weekdays.nextRunIso).toBe('2026-12-14T09:30:00.000Z');
      expect(weekdays.description).toBe('Weekdays at 09:30 UTC');
    }
  });

  it('evaluates and formats schedules in IANA timezones including DST transitions', () => {
    const nyWinter = validateCronExpression(
      '0 2 * * *',
      new Date('2026-12-15T06:59:00Z'),
      'America/New_York',
    );
    expect(nyWinter.valid).toBe(true);
    if (nyWinter.valid) {
      expect(nyWinter.timeZone).toBe('America/New_York');
      expect(nyWinter.nextRunIso).toBe('2026-12-15T07:00:00.000Z');
      expect(nyWinter.description).toBe('Daily at 02:00 America/New_York');
      expect(formatScheduleTime(nyWinter.nextRunAt, 'America/New_York')).toBe(
        'Dec 15, 2026 02:00 EST',
      );
    }

    // Spring-forward gap: 2026-03-08 02:30 in America/New_York shifts forward to 03:30 EDT (07:30Z).
    const springGap = validateCronExpression(
      '30 2 * * *',
      new Date('2026-03-08T06:00:00Z'),
      'America/New_York',
    );
    expect(springGap.valid).toBe(true);
    if (springGap.valid) {
      expect(springGap.nextRunIso).toBe('2026-03-08T07:30:00.000Z');
    }

    // Fall-back repeat: 2026-11-01 01:30 selects earlier offset (05:30Z) and does not double-trigger.
    const fallBack = validateCronExpression(
      '30 1 * * *',
      new Date('2026-11-01T05:00:00Z'),
      'America/New_York',
    );
    expect(fallBack.valid).toBe(true);
    if (fallBack.valid) {
      expect(fallBack.nextRunIso).toBe('2026-11-01T05:30:00.000Z');
    }
    const afterFallBack = validateCronExpression(
      '30 1 * * *',
      new Date('2026-11-01T05:30:00Z'),
      'America/New_York',
    );
    expect(afterFallBack.valid).toBe(true);
    if (afterFallBack.valid) {
      expect(afterFallBack.nextRunIso).toBe('2026-11-02T06:30:00.000Z');
    }
  });

  it('exposes interval presets from 15m to 24h and matches cron strings to presets', () => {
    expect(SCHEDULE_INTERVAL_PRESETS.map((p) => p.shortLabel)).toEqual([
      '15m',
      '1h',
      '2h',
      '3h',
      '6h',
      '8h',
      '12h',
      '24h',
    ]);
    expect(findSchedulePreset('*/15 * * * *')?.id).toBe('15m');
    expect(findSchedulePreset('0 2 * * *')?.id).toBe('24h');
    expect(findSchedulePreset('30 9 * * MON-FRI')).toBeNull();
  });

  it('validates IANA timezones and builds timezone picker options', () => {
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('America/New_York')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus_Mons')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);

    const invalidTz = validateCronExpression(
      '0 2 * * *',
      new Date('2026-12-14T00:00:00Z'),
      'Mars/Olympus_Mons',
    );
    expect(invalidTz.valid).toBe(false);

    const options = getTimeZoneOptions('Pacific/Honolulu', new Date('2026-12-15T12:00:00Z'));
    expect(options.some((o) => o.value === 'UTC' && o.label === 'UTC')).toBe(true);
    expect(options.some((o) => o.value === 'America/New_York')).toBe(true);
    expect(options.some((o) => o.value === 'Pacific/Honolulu')).toBe(true);
  });

  it('rejects malformed or unreachable cron expressions', () => {
    for (const bad of [
      '',
      '0 2 * *',
      '0 2 * * * *',
      '60 2 * * *',
      '0 24 * * *',
      '*/0 * * * *',
      '10-5 * * * *',
      '0 0 31 2 *',
    ]) {
      const res = validateCronExpression(bad, new Date('2026-12-14T00:00:00Z'));
      expect(res.valid, `expected "${bad}" to be invalid`).toBe(false);
    }
  });
});
