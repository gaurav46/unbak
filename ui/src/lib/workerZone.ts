import type { WorkerStatus } from '../api/types';

export const MAX_WORKER_ZONE_LEN = 63;
export const DEFAULT_ZONE_FILTER_VALUE = '__default__';

export type WorkerZoneValidation =
  { ok: true; value: string | null } | { ok: false; error: string };

export interface WorkerZoneSummary {
  key: string;
  zone: string | null;
  label: string;
  onlineCount: number;
  staleCount: number;
  offlineCount: number;
  totalCount: number;
}

const WORKER_ZONE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Normalizes and validates an optional worker zone tag using the same DNS-label rules enforced by
 * the control-plane API: lowercase ASCII letters, digits, and hyphens, starting and ending with an
 * alphanumeric character, up to 63 characters. Blank input normalizes to `null` (unzoned default).
 */
export function validateWorkerZone(raw: string): WorkerZoneValidation {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return { ok: true, value: null };
  }
  if (normalized.length > MAX_WORKER_ZONE_LEN) {
    return {
      ok: false,
      error: `Worker zone must be ${MAX_WORKER_ZONE_LEN} characters or fewer.`,
    };
  }
  if (!WORKER_ZONE_RE.test(normalized)) {
    return {
      ok: false,
      error:
        'Use lowercase letters, digits, and hyphens, starting and ending with a letter or digit.',
    };
  }
  return { ok: true, value: normalized };
}

export function normalizeWorkerZoneOrNull(zone: string | null | undefined): string | null {
  const trimmed = zone?.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

export function formatWorkerZoneLabel(zone: string | null | undefined): string {
  return normalizeWorkerZoneOrNull(zone) ?? 'Default';
}

export function countOnlineWorkersInZone(
  workers: readonly WorkerStatus[],
  zone: string | null | undefined,
): number {
  const target = normalizeWorkerZoneOrNull(zone);
  let count = 0;
  for (const worker of workers) {
    if (worker.status === 'online' && normalizeWorkerZoneOrNull(worker.zone) === target) {
      count += 1;
    }
  }
  return count;
}

export function collectKnownZones(
  workers: readonly WorkerStatus[],
  extraZones?: readonly (string | null | undefined)[],
): string[] {
  const zones = new Set<string>();
  for (const worker of workers) {
    const normalized = normalizeWorkerZoneOrNull(worker.zone);
    if (normalized) {
      zones.add(normalized);
    }
  }
  if (extraZones) {
    for (const extra of extraZones) {
      const normalized = normalizeWorkerZoneOrNull(extra);
      if (normalized) {
        zones.add(normalized);
      }
    }
  }
  return Array.from(zones).sort((a, b) => a.localeCompare(b));
}

/**
 * Summarizes per-zone worker health counts, ordering zones with zero online workers first so
 * operators immediately notice stranded zones, followed by healthy named zones alphabetically, and
 * finally the unzoned default pool.
 */
export function summarizeWorkerZones(workers: readonly WorkerStatus[]): WorkerZoneSummary[] {
  const buckets = new Map<string, WorkerZoneSummary>();

  for (const worker of workers) {
    const zone = normalizeWorkerZoneOrNull(worker.zone);
    const key = zone ?? DEFAULT_ZONE_FILTER_VALUE;
    let entry = buckets.get(key);
    if (!entry) {
      entry = {
        key,
        zone,
        label: zone ?? 'Default (Unzoned)',
        onlineCount: 0,
        staleCount: 0,
        offlineCount: 0,
        totalCount: 0,
      };
      buckets.set(key, entry);
    }
    entry.totalCount += 1;
    if (worker.status === 'online') {
      entry.onlineCount += 1;
    } else if (worker.status === 'stale') {
      entry.staleCount += 1;
    } else {
      entry.offlineCount += 1;
    }
  }

  return Array.from(buckets.values()).sort((a, b) => {
    if (a.zone === null && b.zone !== null) return 1;
    if (a.zone !== null && b.zone === null) return -1;
    const aEmpty = a.onlineCount === 0 ? 0 : 1;
    const bEmpty = b.onlineCount === 0 ? 0 : 1;
    if (aEmpty !== bEmpty) return aEmpty - bEmpty;
    return a.label.localeCompare(b.label);
  });
}
