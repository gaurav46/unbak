import { describe, expect, it } from 'vitest';
import type { SystemStatusResponse } from '../api/types';
import {
  deriveSystemStatusDisplay,
  statusBadgeClasses,
  statusDotClass,
  statusPillClasses,
  statusTextClass,
} from './systemStatusDisplay';

const HEALTHY_PERSISTENT: SystemStatusResponse = {
  storage_mode: 'postgres',
  ephemeral: false,
  ignored_database_url: false,
  active_workers_count: 2,
  stale_workers_count: 0,
  fleet_status: 'healthy',
  last_worker_seen_at: '2026-12-23T12:00:00Z',
};

describe('deriveSystemStatusDisplay', () => {
  it('returns neutral checking states with zero green tones while loading', () => {
    const display = deriveSystemStatusDisplay({
      status: undefined,
      isLoading: true,
      isError: false,
    });

    expect(display.api.tone).toBe('neutral');
    expect(display.api.label).toBe('Checking…');
    expect(display.storage.tone).toBe('neutral');
    expect(display.storage.badgeLabel).toBe('Checking…');
    expect(display.storage.title).not.toMatch(/persistent/i);
    expect(display.fleet.tone).toBe('neutral');
    expect(display.fleet.label).toBe('Checking…');
    expect(display.pill.tone).toBe('neutral');
    expect(display.pill.label).toBe('Workers: …');
  });

  it('returns rose unreachable API, neutral unavailable storage/fleet, and rose error pill on status error', () => {
    const display = deriveSystemStatusDisplay({
      status: HEALTHY_PERSISTENT,
      isLoading: false,
      isError: true,
    });

    expect(display.api.tone).toBe('error');
    expect(display.api.label).toBe('Unreachable');
    expect(display.storage.tone).toBe('neutral');
    expect(display.storage.badgeLabel).toBe('Unavailable');
    expect(display.storage.title).toBe('Storage status unavailable');
    expect(display.fleet.tone).toBe('neutral');
    expect(display.fleet.label).toBe('Unavailable');
    expect(display.fleet.summary).toBe('Status unavailable');
    expect(display.pill.tone).toBe('error');
    expect(display.pill.label).toBe('Status unavailable');
    expect(display.pill.icon).toBe('error');
  });

  it('returns healthy emerald states for persistent storage and healthy workers', () => {
    const display = deriveSystemStatusDisplay({
      status: HEALTHY_PERSISTENT,
      isLoading: false,
      isError: false,
    });

    expect(display.api.tone).toBe('healthy');
    expect(display.api.label).toBe('Healthy');
    expect(display.storage.tone).toBe('healthy');
    expect(display.storage.badgeLabel).toBe('postgres');
    expect(display.storage.title).toBe('Persistent Metadata Store');
    expect(display.fleet.tone).toBe('healthy');
    expect(display.fleet.label).toBe('Healthy');
    expect(display.fleet.summary).toBe('2 online');
    expect(display.pill.tone).toBe('healthy');
    expect(display.pill.label).toBe('Workers: 2 online');
  });

  it('uses amber warning styling for ephemeral storage and notes ignored DATABASE_URL', () => {
    const display = deriveSystemStatusDisplay({
      status: {
        ...HEALTHY_PERSISTENT,
        storage_mode: 'in_memory',
        ephemeral: true,
        ignored_database_url: true,
      },
      isLoading: false,
      isError: false,
    });

    expect(display.storage.tone).toBe('warning');
    expect(display.storage.badgeLabel).toBe('In-memory');
    expect(display.storage.title).toBe('Ephemeral InMemoryStore');
    expect(display.storage.description).toMatch(/DATABASE_URL is configured but ignored/i);
    expect(statusBadgeClasses(display.storage.tone)).toContain('amber');
    expect(statusDotClass(display.storage.tone)).toContain('amber');
    expect(statusTextClass(display.storage.tone)).toContain('amber');
  });

  it('uses rose error tone for offline worker fleet in both panel and header pill', () => {
    const display = deriveSystemStatusDisplay({
      status: {
        ...HEALTHY_PERSISTENT,
        active_workers_count: 0,
        stale_workers_count: 0,
        fleet_status: 'offline',
      },
      isLoading: false,
      isError: false,
    });

    expect(display.fleet.tone).toBe('error');
    expect(display.fleet.label).toBe('Offline');
    expect(display.pill.tone).toBe('error');
    expect(display.pill.label).toBe('0 workers online');
    expect(statusPillClasses(display.pill.tone)).toContain('rose');
  });

  it('switches header pill to rose error state when workers query errors', () => {
    const display = deriveSystemStatusDisplay({
      status: HEALTHY_PERSISTENT,
      isLoading: false,
      isError: false,
      workersError: true,
    });

    expect(display.pill.tone).toBe('error');
    expect(display.pill.label).toBe('Status unavailable');
    expect(display.pill.icon).toBe('error');
  });
});

describe('statusPillClasses', () => {
  it('returns WCAG 2.2 SC 1.4.11 compliant border tokens for all four StatusTone values', () => {
    const cases = [
      { tone: 'healthy' as const, expectedBorder: 'border-emerald-600' },
      { tone: 'warning' as const, expectedBorder: 'border-amber-600' },
      { tone: 'error' as const, expectedBorder: 'border-rose-600' },
      { tone: 'neutral' as const, expectedBorder: 'border-outline' },
    ];
    const forbiddenBorderPattern =
      /(?:^|\s)border-(?:outline-variant|slate-[23]00|indigo-200|emerald-[23]00|amber-[23]00|rose-[23]00)(?=$|\s)/;

    for (const { tone, expectedBorder } of cases) {
      const classes = statusPillClasses(tone);
      expect(classes.split(/\s+/)).toContain(expectedBorder);
      expect(classes).not.toMatch(forbiddenBorderPattern);
    }
  });
});
