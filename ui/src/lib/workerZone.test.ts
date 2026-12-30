import { describe, expect, it } from 'vitest';
import type { WorkerStatus } from '../api/types';
import { buildWorkerRemediationCommand } from './workerCommand';
import {
  DEFAULT_ZONE_FILTER_VALUE,
  collectKnownZones,
  countOnlineWorkersInZone,
  formatWorkerZoneLabel,
  summarizeWorkerZones,
  validateWorkerZone,
} from './workerZone';

function mkWorker(overrides: Partial<WorkerStatus> & { worker_id: string }): WorkerStatus {
  const now = new Date().toISOString();
  return {
    status: 'online',
    first_seen_at: now,
    last_seen_at: now,
    uptime_secs: 120,
    activity_kind: 'idle',
    active_job_id: null,
    ...overrides,
  };
}

describe('workerZone utilities', () => {
  it('validates and normalizes DNS-label zone tags and treats blank as null', () => {
    expect(validateWorkerZone('')).toEqual({ ok: true, value: null });
    expect(validateWorkerZone('   ')).toEqual({ ok: true, value: null });
    expect(validateWorkerZone('  US-East-VPC  ')).toEqual({ ok: true, value: 'us-east-vpc' });
    expect(validateWorkerZone('a')).toEqual({ ok: true, value: 'a' });
    expect(validateWorkerZone('a'.repeat(63))).toEqual({ ok: true, value: 'a'.repeat(63) });

    expect(validateWorkerZone('a'.repeat(64)).ok).toBe(false);
    expect(validateWorkerZone('-leading').ok).toBe(false);
    expect(validateWorkerZone('trailing-').ok).toBe(false);
    expect(validateWorkerZone('bad_underscore').ok).toBe(false);
    expect(validateWorkerZone('bad space').ok).toBe(false);
  });

  it('formats zone labels and counts online workers per zone strictly', () => {
    expect(formatWorkerZoneLabel(null)).toBe('Default');
    expect(formatWorkerZoneLabel(undefined)).toBe('Default');
    expect(formatWorkerZoneLabel('eu-central')).toBe('eu-central');

    const workers: WorkerStatus[] = [
      mkWorker({ worker_id: 'w1', zone: 'us-east-vpc', status: 'online' }),
      mkWorker({ worker_id: 'w2', zone: 'us-east-vpc', status: 'online' }),
      mkWorker({ worker_id: 'w3', zone: 'eu-central', status: 'offline' }),
      mkWorker({ worker_id: 'w4', zone: null, status: 'online' }),
    ];

    expect(countOnlineWorkersInZone(workers, 'us-east-vpc')).toBe(2);
    expect(countOnlineWorkersInZone(workers, 'eu-central')).toBe(0);
    expect(countOnlineWorkersInZone(workers, null)).toBe(1);
    expect(collectKnownZones(workers, ['ap-south', null])).toEqual([
      'ap-south',
      'eu-central',
      'us-east-vpc',
    ]);
  });

  it('orders zone summaries with 0-online named zones first, then healthy named zones, then Default', () => {
    const workers: WorkerStatus[] = [
      mkWorker({ worker_id: 'w-default', zone: null, status: 'online' }),
      mkWorker({ worker_id: 'w-us-1', zone: 'us-east-vpc', status: 'online' }),
      mkWorker({ worker_id: 'w-us-2', zone: 'us-east-vpc', status: 'online' }),
      mkWorker({ worker_id: 'w-eu-1', zone: 'eu-central', status: 'offline' }),
    ];

    const summaries = summarizeWorkerZones(workers);
    expect(summaries.map((s) => s.key)).toEqual([
      'eu-central',
      'us-east-vpc',
      DEFAULT_ZONE_FILTER_VALUE,
    ]);
    expect(summaries[0]).toMatchObject({
      zone: 'eu-central',
      onlineCount: 0,
      offlineCount: 1,
      totalCount: 1,
    });
    expect(summaries[1]).toMatchObject({
      zone: 'us-east-vpc',
      onlineCount: 2,
      offlineCount: 0,
      totalCount: 2,
    });
    expect(summaries[2]).toMatchObject({
      zone: null,
      label: 'Default (Unzoned)',
      onlineCount: 1,
      totalCount: 1,
    });
  });

  it('includes --zone in buildWorkerRemediationCommand only when a zone is provided', () => {
    const withoutZone = buildWorkerRemediationCommand({
      windowOrigin: 'https://unbak.example.com',
      isDev: false,
    });
    expect(withoutZone).not.toContain('--zone');

    const withZone = buildWorkerRemediationCommand({
      windowOrigin: 'https://unbak.example.com',
      isDev: false,
      zone: 'eu-central',
    });
    expect(withZone).toContain("unbak-worker --zone 'eu-central' --server-url");
  });
});
