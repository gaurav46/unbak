import type { SystemStatusResponse } from '../api/types';

export type StatusTone = 'healthy' | 'warning' | 'error' | 'neutral';

export interface SystemStatusDisplayInput {
  status: SystemStatusResponse | undefined;
  isLoading: boolean;
  isError: boolean;
  workersError?: boolean;
}

export interface ApiServiceDisplay {
  tone: StatusTone;
  label: string;
  title: string;
  description: string;
}

export interface StorageServiceDisplay {
  tone: StatusTone;
  badgeLabel: string;
  title: string;
  description: string;
}

export interface WorkerFleetServiceDisplay {
  tone: StatusTone;
  label: string;
  summary: string;
  activeCount: number;
  staleCount: number;
}

export interface HeaderPillDisplay {
  tone: StatusTone;
  label: string;
  compactLabel: string;
  icon: 'healthy' | 'warning' | 'error' | 'loading';
}

export interface SystemStatusDisplay {
  api: ApiServiceDisplay;
  storage: StorageServiceDisplay;
  fleet: WorkerFleetServiceDisplay;
  pill: HeaderPillDisplay;
}

/**
 * Shared derivation for Control Plane API, Metadata Storage, Worker Fleet, and header pill
 * states across `SystemStatusPanel` and `WorkerFleetHeaderControl`.
 *
 * Never falls back to green healthy badges while loading or when the status query has errored.
 */
export function deriveSystemStatusDisplay({
  status,
  isLoading,
  isError,
  workersError = false,
}: SystemStatusDisplayInput): SystemStatusDisplay {
  if (isError) {
    return {
      api: {
        tone: 'error',
        label: 'Unreachable',
        title: 'unbak-server',
        description: 'REST API request failed',
      },
      storage: {
        tone: 'neutral',
        badgeLabel: 'Unavailable',
        title: 'Storage status unavailable',
        description: 'Unable to confirm persistence mode',
      },
      fleet: {
        tone: 'neutral',
        label: 'Unavailable',
        summary: 'Status unavailable',
        activeCount: 0,
        staleCount: 0,
      },
      pill: {
        tone: 'error',
        label: 'Status unavailable',
        compactLabel: '!',
        icon: 'error',
      },
    };
  }

  if (isLoading || !status) {
    return {
      api: {
        tone: 'neutral',
        label: 'Checking…',
        title: 'unbak-server',
        description: 'Checking control-plane API status…',
      },
      storage: {
        tone: 'neutral',
        badgeLabel: 'Checking…',
        title: 'Checking storage mode…',
        description: 'Waiting for control-plane status response',
      },
      fleet: {
        tone: 'neutral',
        label: 'Checking…',
        summary: 'Checking worker fleet…',
        activeCount: 0,
        staleCount: 0,
      },
      pill: workersError
        ? {
            tone: 'error',
            label: 'Status unavailable',
            compactLabel: '!',
            icon: 'error',
          }
        : {
            tone: 'neutral',
            label: 'Workers: …',
            compactLabel: '…',
            icon: 'loading',
          },
    };
  }

  const activeCount = status.active_workers_count;
  const staleCount = status.stale_workers_count;
  const isEphemeral = status.ephemeral;

  const storage: StorageServiceDisplay = isEphemeral
    ? {
        tone: 'warning',
        badgeLabel: 'In-memory',
        title: 'Ephemeral InMemoryStore',
        description: status.ignored_database_url
          ? 'State resets on restart (DATABASE_URL is configured but ignored)'
          : 'State resets when unbak-server restarts',
      }
    : {
        tone: 'healthy',
        badgeLabel: status.storage_mode || 'Persistent',
        title: 'Persistent Metadata Store',
        description: 'Metadata persists across server restarts',
      };

  const fleetTone: StatusTone =
    status.fleet_status === 'healthy' && activeCount > 0
      ? 'healthy'
      : status.fleet_status === 'degraded'
        ? 'warning'
        : 'error';

  const fleetLabel =
    fleetTone === 'healthy' ? 'Healthy' : fleetTone === 'warning' ? 'Degraded' : 'Offline';

  const fleetSummary = `${activeCount} online${staleCount > 0 ? ` · ${staleCount} stale` : ''}`;

  const pill: HeaderPillDisplay = workersError
    ? {
        tone: 'error',
        label: 'Status unavailable',
        compactLabel: '!',
        icon: 'error',
      }
    : fleetTone === 'healthy'
      ? {
          tone: 'healthy',
          label: `Workers: ${activeCount} online`,
          compactLabel: String(activeCount),
          icon: 'healthy',
        }
      : fleetTone === 'warning' && activeCount > 0
        ? {
            tone: 'warning',
            label: `Workers: ${activeCount} online`,
            compactLabel: String(activeCount),
            icon: 'warning',
          }
        : {
            tone: 'error',
            label: '0 workers online',
            compactLabel: '0',
            icon: 'warning',
          };

  return {
    api: {
      tone: 'healthy',
      label: 'Healthy',
      title: 'unbak-server',
      description: 'REST API & WebSocket event stream active',
    },
    storage,
    fleet: {
      tone: fleetTone,
      label: fleetLabel,
      summary: fleetSummary,
      activeCount,
      staleCount,
    },
    pill,
  };
}

/** Material 3 semantic badge classes (light & dark via `ui/src/index.css` token remaps). */
export function statusBadgeClasses(tone: StatusTone): string {
  switch (tone) {
    case 'healthy':
      return 'border-emerald-200 bg-emerald-50 text-emerald-800';
    case 'warning':
      return 'border-amber-200 bg-amber-50 text-amber-900';
    case 'error':
      return 'border-rose-200 bg-rose-50 text-rose-900';
    case 'neutral':
      return 'border-slate-200 bg-surface-container text-on-surface-variant';
  }
}

export function statusDotClass(tone: StatusTone): string {
  switch (tone) {
    case 'healthy':
      return 'bg-emerald-600';
    case 'warning':
      return 'bg-amber-600';
    case 'error':
      return 'bg-rose-600';
    case 'neutral':
      return 'bg-slate-400';
  }
}

export function statusTextClass(tone: StatusTone): string {
  switch (tone) {
    case 'healthy':
      return 'text-emerald-700';
    case 'warning':
      return 'text-amber-700';
    case 'error':
      return 'text-rose-700';
    case 'neutral':
      return 'text-on-surface-variant';
  }
}

export function statusPillClasses(tone: StatusTone): string {
  switch (tone) {
    case 'healthy':
      return 'bg-emerald-50 text-emerald-900 border-emerald-300 hover:bg-emerald-100';
    case 'warning':
      return 'bg-amber-50 text-amber-900 border-amber-300 hover:bg-amber-100';
    case 'error':
      return 'bg-rose-50 text-rose-900 border-rose-300 hover:bg-rose-100';
    case 'neutral':
      return 'bg-surface-container-low text-on-surface-variant border-slate-300 hover:bg-surface-container';
  }
}
