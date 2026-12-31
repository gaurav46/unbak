import { describe, expect, it, vi } from 'vitest';
import {
  formatBytes,
  formatDuration,
  formatFutureExpiry,
  formatNumber,
  formatPercent,
  formatQualifiedTableName,
  formatRelativeTime,
  formatRowActionLabel,
  formatShortHash,
} from './format';

describe('format utilities', () => {
  describe('formatBytes', () => {
    it('formats zero and sub-kilobyte byte counts without decimals', () => {
      expect(formatBytes(0)).toBe('0 B');
      expect(formatBytes(1)).toBe('1 B');
      expect(formatBytes(512)).toBe('512 B');
      expect(formatBytes(1023)).toBe('1023 B');
    });

    it('formats KB, MB, GB, TB, and PB ranges with precision scaling', () => {
      expect(formatBytes(1024)).toBe('1.0 KB');
      expect(formatBytes(1536)).toBe('1.5 KB');
      expect(formatBytes(100 * 1024)).toBe('100 KB');
      expect(formatBytes(5 * 1024 ** 2)).toBe('5.0 MB');
      expect(formatBytes(250 * 1024 ** 2)).toBe('250 MB');
      expect(formatBytes(12.5 * 1024 ** 3)).toBe('12.5 GB');
      expect(formatBytes(2.5 * 1024 ** 4)).toBe('2.5 TB');
      expect(formatBytes(3 * 1024 ** 5)).toBe('3.0 PB');
      expect(formatBytes(2048 * 1024 ** 5)).toBe('2048 PB');
    });
  });

  describe('formatNumber', () => {
    it('formats integers using US thousands separators', () => {
      expect(formatNumber(0)).toBe('0');
      expect(formatNumber(42)).toBe('42');
      expect(formatNumber(1040)).toBe('1,040');
      expect(formatNumber(48_900_000)).toBe('48,900,000');
    });

    it('reuses a cached Intl.NumberFormat instance across calls', () => {
      const ctorSpy = vi.spyOn(Intl, 'NumberFormat');
      try {
        expect(formatNumber(1_234)).toBe('1,234');
        expect(formatNumber(5_678_910)).toBe('5,678,910');
        expect(ctorSpy).not.toHaveBeenCalled();
      } finally {
        ctorSpy.mockRestore();
      }
    });
  });

  describe('formatPercent', () => {
    it('formats ratios as one-decimal percentages', () => {
      expect(formatPercent(0)).toBe('0.0%');
      expect(formatPercent(0.5)).toBe('50.0%');
      expect(formatPercent(0.9876)).toBe('98.8%');
      expect(formatPercent(1)).toBe('100.0%');
    });
  });

  describe('formatDuration', () => {
    it('formats seconds under one minute', () => {
      expect(formatDuration(0)).toBe('0s');
      expect(formatDuration(45)).toBe('45s');
      expect(formatDuration(59)).toBe('59s');
    });

    it('formats minutes with and without remaining seconds', () => {
      expect(formatDuration(60)).toBe('1m');
      expect(formatDuration(120)).toBe('2m');
      expect(formatDuration(125)).toBe('2m 5s');
      expect(formatDuration(3599)).toBe('59m 59s');
    });

    it('formats hours with and without remaining minutes', () => {
      expect(formatDuration(3600)).toBe('1h');
      expect(formatDuration(7200)).toBe('2h');
      expect(formatDuration(3660)).toBe('1h 1m');
      expect(formatDuration(7500)).toBe('2h 5m');
    });
  });

  describe('formatShortHash', () => {
    it('returns short hashes unchanged and truncates hashes longer than 16 characters', () => {
      expect(formatShortHash('abcd1234')).toBe('abcd1234');
      expect(formatShortHash('0123456789abcdef')).toBe('0123456789abcdef');
      expect(
        formatShortHash('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'),
      ).toBe('e3b0c44298fc…b855');
    });
  });

  describe('formatQualifiedTableName', () => {
    it('joins non-empty schemas with a dot and omits empty schemas', () => {
      expect(formatQualifiedTableName('dbo', 'Patients')).toBe('dbo.Patients');
      expect(formatQualifiedTableName('public', 'orders')).toBe('public.orders');
      expect(formatQualifiedTableName('', 'users')).toBe('users');
    });
  });

  describe('formatRowActionLabel', () => {
    it('formats row-scoped accessible names with the visible action prefix', () => {
      expect(formatRowActionLabel('Acknowledge', 'public.customers.email')).toBe(
        'Acknowledge for public.customers.email',
      );
      expect(formatRowActionLabel('Revoke', 'alex@example.com')).toBe(
        'Revoke for alex@example.com',
      );
      expect(formatRowActionLabel('Resending…', 'alex@example.com')).toBe(
        'Resending… for alex@example.com',
      );
      expect(formatRowActionLabel('Copy link', 'Lower-Env Clinical De-ID v3')).toBe(
        'Copy link for Lower-Env Clinical De-ID v3',
      );
    });

    it('trims surrounding whitespace and omits "for" when subject is empty', () => {
      expect(formatRowActionLabel('  Edit access  ', '  alex.steward  ')).toBe(
        'Edit access for alex.steward',
      );
      expect(formatRowActionLabel('Edit access', '')).toBe('Edit access');
      expect(formatRowActionLabel('Edit access', '   ')).toBe('Edit access');
    });
  });

  describe('formatRelativeTime', () => {
    const baseMs = Date.parse('2026-06-15T12:00:00.000Z');
    const baseIso = '2026-06-15T12:00:00.000Z';

    it('formats sub-second and future timestamps using subSecondLabel', () => {
      expect(formatRelativeTime(baseIso, { nowMs: baseMs })).toBe('just now');
      expect(formatRelativeTime(baseIso, { nowMs: baseMs + 999 })).toBe('just now');
      expect(formatRelativeTime(baseIso, { nowMs: baseMs - 5_000 })).toBe('just now');
      expect(formatRelativeTime(baseIso, { nowMs: baseMs + 500, subSecondLabel: 'Just now' })).toBe(
        'Just now',
      );
      expect(formatRelativeTime(baseIso, { nowMs: baseMs + 500, subSecondLabel: '0s ago' })).toBe(
        '0s ago',
      );
    });

    it('formats seconds, minutes, hours, and days buckets', () => {
      expect(formatRelativeTime(baseIso, { nowMs: baseMs + 1_000 })).toBe('1s ago');
      expect(formatRelativeTime(baseIso, { nowMs: baseMs + 59_999 })).toBe('59s ago');
      expect(formatRelativeTime(baseIso, { nowMs: baseMs + 60_000 })).toBe('1m ago');
      expect(formatRelativeTime(baseIso, { nowMs: baseMs + 3_599_000 })).toBe('59m ago');
      expect(formatRelativeTime(baseIso, { nowMs: baseMs + 3_600_000 })).toBe('1h ago');
      expect(formatRelativeTime(baseIso, { nowMs: baseMs + 86_399_000 })).toBe('23h ago');
      expect(formatRelativeTime(baseIso, { nowMs: baseMs + 86_400_000 })).toBe('1d ago');
      expect(formatRelativeTime(baseIso, { nowMs: baseMs + 3 * 86_400_000 })).toBe('3d ago');
    });

    it('returns subSecondLabel when nowMs is null', () => {
      expect(formatRelativeTime(baseIso, { nowMs: null })).toBe('just now');
      expect(formatRelativeTime(baseIso, { nowMs: null, subSecondLabel: 'Just now' })).toBe(
        'Just now',
      );
    });

    it('defaults nowMs to Date.now() when omitted', () => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseMs + 42_000);
      try {
        expect(formatRelativeTime(baseIso)).toBe('42s ago');
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('handles invalid ISO timestamps with default or explicit fallback', () => {
      expect(formatRelativeTime('not-a-date', { nowMs: baseMs })).toBe('just now');
      expect(formatRelativeTime('not-a-date', { nowMs: baseMs, subSecondLabel: 'Just now' })).toBe(
        'Just now',
      );
      expect(
        formatRelativeTime('not-a-date', {
          nowMs: baseMs,
          subSecondLabel: '0s ago',
          invalidFallback: 'not-a-date',
        }),
      ).toBe('not-a-date');
      expect(
        formatRelativeTime('not-a-date', {
          nowMs: null,
          invalidFallback: 'raw-fallback',
        }),
      ).toBe('raw-fallback');
    });
  });

  describe('formatFutureExpiry', () => {
    const baseMs = Date.parse('2026-06-15T12:00:00.000Z');
    const baseIso = '2026-06-15T12:00:00.000Z';

    it('returns Expired when the timestamp is at or in the past', () => {
      expect(formatFutureExpiry(baseIso, { nowMs: baseMs })).toBe('Expired');
      expect(formatFutureExpiry(baseIso, { nowMs: baseMs + 1_000 })).toBe('Expired');
      expect(formatFutureExpiry(baseIso, { nowMs: baseMs + 3_600_000 })).toBe('Expired');
      expect(formatFutureExpiry(baseIso, { nowMs: baseMs, expiredLabel: 'Ended' })).toBe('Ended');
    });

    it('formats sub-minute, minute, hour, and day remaining durations', () => {
      expect(formatFutureExpiry(baseIso, { nowMs: baseMs - 1 })).toBe('Expires in <1m');
      expect(formatFutureExpiry(baseIso, { nowMs: baseMs - 59_999 })).toBe('Expires in <1m');
      expect(formatFutureExpiry(baseIso, { nowMs: baseMs - 60_000 })).toBe('Expires in 1m');
      expect(formatFutureExpiry(baseIso, { nowMs: baseMs - (14 * 60_000 + 30_000) })).toBe(
        'Expires in 14m',
      );
      expect(formatFutureExpiry(baseIso, { nowMs: baseMs - 59 * 60_000 })).toBe('Expires in 59m');
      expect(formatFutureExpiry(baseIso, { nowMs: baseMs - 60 * 60_000 })).toBe('Expires in 1h');
      expect(formatFutureExpiry(baseIso, { nowMs: baseMs - (23 * 60 + 58) * 60_000 })).toBe(
        'Expires in 23h 58m',
      );
      expect(formatFutureExpiry(baseIso, { nowMs: baseMs - 24 * 60 * 60_000 })).toBe(
        'Expires in 1d',
      );
      expect(formatFutureExpiry(baseIso, { nowMs: baseMs - 26 * 60 * 60_000 })).toBe(
        'Expires in 1d 2h',
      );
    });

    it('defaults nowMs to Date.now() when omitted', () => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseMs - 15 * 60_000);
      try {
        expect(formatFutureExpiry(baseIso)).toBe('Expires in 15m');
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('supports custom prefix, subMinuteLabel, and invalidFallback', () => {
      expect(
        formatFutureExpiry(baseIso, {
          nowMs: baseMs - 15_000,
          prefix: 'Ends in',
          subMinuteLabel: 'under a minute',
        }),
      ).toBe('Ends in under a minute');
      expect(formatFutureExpiry('not-a-date', { nowMs: baseMs })).toBe('not-a-date');
      expect(formatFutureExpiry('not-a-date', { nowMs: baseMs, invalidFallback: 'Unknown' })).toBe(
        'Unknown',
      );
    });
  });
});
