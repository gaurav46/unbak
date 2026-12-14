import { describe, expect, it } from 'vitest';
import { formatUtcScheduleTime, validateCronExpression } from './cron';

describe('cron helper', () => {
  it('validates 5-field UTC cron expressions and computes next run time', () => {
    const base = new Date('2026-12-14T19:52:00Z');
    const daily = validateCronExpression('0 2 * * *', base);
    expect(daily.valid).toBe(true);
    if (daily.valid) {
      expect(daily.normalized).toBe('0 2 * * *');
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

    const weekdays = validateCronExpression('30 9 * * MON-FRI', new Date('2026-12-12T00:00:00Z'));
    expect(weekdays.valid).toBe(true);
    if (weekdays.valid) {
      expect(weekdays.nextRunIso).toBe('2026-12-14T09:30:00.000Z');
      expect(weekdays.description).toBe('Weekdays at 09:30 UTC');
    }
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
