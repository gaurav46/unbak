import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Activity,
  Check,
  ChevronDown,
  ChevronRight,
  CircleExclamationPoint,
  Clock,
  Copy,
  Download,
  Eraser,
  ExternalLink,
  FileCheck,
  KeyRound,
  LinkHorizontal,
  Printer,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  ShieldExclamationPoint,
  TriangleExclamationPoint,
} from 'lucide-react';
import { ApiClientError, errorMessage } from '../../api/client';
import { DetailPopover } from '../../components/DetailPopover';
import { VirtualizedList } from '../../components/VirtualizedList';
import {
  isRunActive,
  useAbortRun,
  useComplianceReport,
  useResetPartitionCheckpoint,
  useRetryFailedPartitions,
  useDownloadRunLogs,
  type RunLogsFilterParams,
  useRun,
  useRunLineage,
  useStartRun,
} from '../../api/hooks';
import type {
  ComplianceReport,
  Connection,
  LineageEdge,
  Pipeline,
  Policy,
  Run,
  RunDestinationTarget,
  RunLogMode,
  RunPartition,
  RunStatus,
  SinkRecord,
  StartRunRequest,
} from '../../api/types';
import { AsyncSection } from '../../components/AsyncSection';
import { EmptyState } from '../../components/EmptyState';
import { ActionButton, OutlinedButton, TextInput } from '../../components/FormControls';
import { InlineConfirmAction } from '../../components/InlineConfirmAction';
import { LazyInlineSection } from '../../components/LazyInlineSection';
import { LiveStatusRegion, LoadingStatus } from '../../components/LiveStatusRegion';
import { useMenuButton } from '../../lib/useMenuButton';
import { ProgressBar } from '../../components/ProgressBar';
import { ScrollableRegion } from '../../components/ScrollableRegion';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { PostJobScriptStatusBadge, RunStatusBadge } from '../../components/StatusBadge';
import { Tabs, type TabItem } from '../../components/Tabs';
import { useLiveAnnounce } from '../../context/LiveAnnouncerContext';
import { summarizeRunPartitions } from '../../lib/runPartitions';
import { useDismissFocusRestore } from '../../lib/useDismissFocusRestore';
import { observeElementRectWithFallback } from '../../lib/virtualizer';
import {
  formatComplianceReportCsv,
  formatComplianceReportJson,
  formatLineageCsv,
  formatLineageJson,
  triggerBlobDownload,
} from '../../lib/export';
import { formatRejectionReason } from '../../lib/deadLetter';
import { formatBytes, formatNumber, formatShortHash, formatTimestamp } from '../../lib/format';
import { formatDestinationKind, formatReadMode } from '../../lib/presentation';
import {
  buildStaticTableRollups,
  computeElapsedSeconds,
  evaluateTableRollupMetrics,
  formatElapsedDuration,
  formatRunThroughput,
  type StaticTableRollup,
} from '../../lib/runMetrics';
import { buildAbsoluteRouteUrl, type AppRoute } from '../../lib/router';
import { lazyWithRetry } from '../../lib/lazyWithRetry';
import { useLiveClock } from '../../lib/useLiveClock';
import {
  formatRunTableScope,
  getStrictSubsetSelectedTables,
  progressToneForRun,
  TableRollupStatusBadge,
  useDiagnosticTtlStatus,
} from './shared';

const RunTimelinePanel = lazyWithRetry(
  () =>
    import('../../components/RunTimelinePanel').then((m) => ({
      default: m.RunTimelinePanel,
    })),
  { id: 'run-timeline-panel' },
);

const JobLogPanel = lazyWithRetry(
  () =>
    import('./JobLogPanel').then((m) => ({
      default: m.JobLogPanel,
    })),
  { id: 'job-log-panel' },
);

const RunRejectedRecordsPanel = lazyWithRetry(
  () =>
    import('../../components/RunRejectedRecordsPanel').then((m) => ({
      default: m.RunRejectedRecordsPanel,
    })),
  { id: 'run-rejected-records-panel' },
);

const RunPrivacyReportPanel = lazyWithRetry(
  () =>
    import('./RunPrivacyReportPanel').then((m) => ({
      default: m.RunPrivacyReportPanel,
    })),
  { id: 'run-privacy-report-panel' },
);

function isUnknownSelectedTableError(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    error.status === 400 &&
    /unknown table in selected_tables/i.test(error.message)
  );
}

function formatRetryCountdown(nextAttemptAt: string, nowMs: number | null): string | null {
  if (nowMs === null || !Number.isFinite(nowMs)) return null;
  const targetMs = Date.parse(nextAttemptAt);
  if (!Number.isFinite(targetMs)) return 'scheduled';
  const remainingSecs = Math.ceil((targetMs - nowMs) / 1000);
  if (remainingSecs <= 0) return 'due now';
  if (remainingSecs < 60) return `in ${remainingSecs}s`;
  if (remainingSecs < 3600) {
    const mins = Math.floor(remainingSecs / 60);
    const secs = remainingSecs % 60;
    return `in ${mins}m ${secs}s`;
  }
  const hours = Math.floor(remainingSecs / 3600);
  const mins = Math.floor((remainingSecs % 3600) / 60);
  return `in ${hours}h ${mins}m`;
}

const PARTITION_TABLE_GRID_COLS =
  'grid-cols-[minmax(160px,1.15fr)_minmax(240px,1.4fr)_76px_88px_minmax(110px,0.85fr)_minmax(210px,1.4fr)_minmax(150px,1.1fr)_92px_minmax(220px,auto)]';
const COMPLIANCE_TABLE_GRID_COLS =
  'grid-cols-[minmax(160px,1.2fr)_minmax(160px,1.2fr)_minmax(120px,0.9fr)_minmax(140px,1fr)]';
const PARTITION_ROW_ESTIMATE_PX = 44;
const COMPLIANCE_ROW_ESTIMATE_PX = 32;
const LINEAGE_ITEM_ESTIMATE_PX = 24;
const LINEAGE_INITIAL_RECT = { width: 760, height: 280 } as const;
const getLineageItemKey = (edge: LineageEdge): string => edge.id;
const renderLineageItem = (edge: LineageEdge): string =>
  `${edge.source_table}.${edge.source_column} → ${edge.dest_table}.${edge.dest_column} (${edge.rule})`;

type FailureOrigin = 'source' | 'sink' | 'policy' | 'worker' | 'control_plane';
type PartitionOriginFilter = 'all' | 'failed' | FailureOrigin;

interface PartitionRemediationLink {
  route: AppRoute;
  bannerButtonLabel: string;
  inlineLinkLabel: string;
  resourceName: string | null;
}

const FAILURE_ORIGIN_LABELS: Record<FailureOrigin, string> = {
  source: 'Source',
  sink: 'Sink',
  policy: 'Policy',
  worker: 'Worker',
  control_plane: 'Control plane',
};

const FAILURE_ORIGIN_BADGE_CLASSES: Record<FailureOrigin, string> = {
  source:
    'inline-flex items-center rounded-md border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[11px] font-semibold text-rose-800',
  sink: 'inline-flex items-center rounded-md border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[11px] font-semibold text-amber-900',
  policy:
    'inline-flex items-center rounded-md border border-violet-200 bg-violet-50 px-1.5 py-0.5 text-[11px] font-semibold text-violet-800',
  worker:
    'inline-flex items-center rounded-md border border-slate-300 bg-slate-100 px-1.5 py-0.5 text-[11px] font-semibold text-slate-800',
  control_plane:
    'inline-flex items-center rounded-md border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[11px] font-semibold text-indigo-800',
};

const ERROR_CATEGORY_LABELS: Record<string, string> = {
  auth: 'Auth',
  config: 'Config',
  rate_limit: 'Rate limit',
  transient: 'Transient',
  data: 'Data',
  bug: 'Internal bug',
  lease_lost: 'Lease lost',
};

const ERROR_CATEGORY_FILTER_OPTIONS: readonly { value: string; label: string }[] = [
  { value: 'all', label: 'Category: All' },
  { value: 'auth', label: 'Auth' },
  { value: 'config', label: 'Config' },
  { value: 'rate_limit', label: 'Rate limit' },
  { value: 'transient', label: 'Transient' },
  { value: 'data', label: 'Data' },
  { value: 'bug', label: 'Internal bug' },
  { value: 'lease_lost', label: 'Lease lost' },
];

const FAILURE_ORIGIN_PRIORITY: Record<FailureOrigin, number> = {
  source: 0,
  sink: 1,
  policy: 2,
  worker: 3,
  control_plane: 4,
};

function normalizeFailureOrigin(value: string | null | undefined): FailureOrigin | null {
  switch (value) {
    case 'source':
    case 'sink':
    case 'policy':
    case 'worker':
    case 'control_plane':
      return value;
    default:
      return null;
  }
}

function getEffectiveErrorCategory(
  partition: Pick<RunPartition, 'error_category' | 'error_kind'>,
): string | null {
  const raw = partition.error_category ?? partition.error_kind;
  return raw && raw.trim().length > 0 ? raw.trim() : null;
}

function formatErrorCategoryLabel(category: string): string {
  return Object.hasOwn(ERROR_CATEGORY_LABELS, category)
    ? ERROR_CATEGORY_LABELS[category]!
    : category;
}

function isPartitionFailingOrRetrying(
  partition: Pick<RunPartition, 'status' | 'next_attempt_at'>,
): boolean {
  return (
    partition.status === 'failed' ||
    (partition.status === 'pending' && Boolean(partition.next_attempt_at))
  );
}

interface RunRemediationSummary {
  tone: 'rose' | 'sky' | 'amber';
  origin: FailureOrigin | null;
  category: string | null;
  headline: string;
  description: string;
  rateLimitNextAttemptAt: string | null;
  secondaryNote: string | null;
  remediationLink: PartitionRemediationLink | null;
}

function remediationHeadline(
  origin: FailureOrigin | null,
  category: string | null,
  count: number,
  isRetryingOnly: boolean,
): string {
  const originPrefix = origin ? `${FAILURE_ORIGIN_LABELS[origin]} ` : '';
  const verb = isRetryingOnly ? 'retrying' : 'failed';
  const countLabel = `${count} ${count === 1 ? 'partition' : 'partitions'} ${verb}`;
  switch (category) {
    case 'auth':
      return `${originPrefix}Authentication Failed — ${countLabel}`;
    case 'config':
      return `${originPrefix}Configuration Error — ${countLabel}`;
    case 'rate_limit':
      return `${originPrefix}Rate Limit Reached — ${countLabel}`;
    case 'transient':
      return `${originPrefix}Transient Failure — ${countLabel}`;
    case 'data':
      return `${originPrefix}Data Processing Error — ${countLabel}`;
    case 'bug':
      return `${originPrefix}Internal Error — ${countLabel}`;
    case 'lease_lost':
      return `${originPrefix}Worker Lease Lost — ${countLabel}`;
    default:
      return `${originPrefix}Partition Failure — ${countLabel}`;
  }
}

function remediationGuidance(
  origin: FailureOrigin | null,
  category: string | null,
  isRetryingOnly: boolean,
): string {
  if (category === 'auth') {
    if (origin === 'source') {
      return 'Source credentials or permissions were rejected. Retries will not succeed until the source connection is updated and re-tested.';
    }
    if (origin === 'sink') {
      return 'Target sink credentials or permissions were rejected. Update and test the sink configuration before retrying.';
    }
    return 'Authentication failed while executing partitions. Verify credentials and permissions before retrying.';
  }
  if (category === 'config') {
    if (origin === 'source') {
      return 'Source connection configuration is invalid or unreachable. Review connection settings before retrying.';
    }
    if (origin === 'sink') {
      return 'Target sink configuration is invalid or unreachable. Review sink settings before retrying.';
    }
    if (origin === 'policy') {
      return 'Policy configuration or transform parameters are invalid for this dataset. Review the policy rules before retrying.';
    }
    return 'Configuration error prevented partition execution. Fix the configuration before retrying.';
  }
  if (category === 'rate_limit') {
    return isRetryingOnly
      ? 'Upstream rate limiting detected. Partitions are backing off automatically before retrying.'
      : 'Upstream rate limits exhausted retry attempts. Wait for quota recovery or adjust concurrency before retrying.';
  }
  if (category === 'transient') {
    return isRetryingOnly
      ? 'Temporary infrastructure or network error detected. Partitions are retrying automatically.'
      : 'Transient errors exhausted retry attempts. Check downstream health and retry failed partitions.';
  }
  if (origin === 'policy') {
    return 'A policy transformation rule failed while processing rows. Inspect the policy definition and error detail below.';
  }
  if (origin === 'worker' || category === 'lease_lost') {
    return 'A worker lost its lease or encountered an execution error. Check worker health and retry failed partitions.';
  }
  return 'One or more partitions failed during execution. Review the classified errors below before retrying.';
}

function buildRunRemediationSummary(
  partitions: readonly RunPartition[] | undefined,
  runActive: boolean,
  resolveLink: (origin: FailureOrigin | null) => PartitionRemediationLink | null,
): RunRemediationSummary | null {
  if (!partitions || partitions.length === 0) return null;

  const affected = partitions.filter(
    (p) =>
      p.status === 'failed' || (runActive && p.status === 'pending' && Boolean(p.next_attempt_at)),
  );
  if (affected.length === 0) return null;

  interface FailureGroup {
    key: string;
    origin: FailureOrigin | null;
    category: string | null;
    partitions: RunPartition[];
    tier: number;
  }

  const groups = new Map<string, FailureGroup>();
  for (const p of affected) {
    const origin = normalizeFailureOrigin(p.failure_origin);
    const category = getEffectiveErrorCategory(p);
    const key = `${origin ?? 'unknown'}::${category ?? 'unknown'}`;
    const tier =
      category === 'auth' || category === 'config' ? 0 : category === 'rate_limit' ? 1 : 2;
    const existing = groups.get(key);
    if (existing) {
      existing.partitions.push(p);
    } else {
      groups.set(key, { key, origin, category, partitions: [p], tier });
    }
  }

  const sorted = [...groups.values()].sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.partitions.length !== b.partitions.length) {
      return b.partitions.length - a.partitions.length;
    }
    const aPri = a.origin ? FAILURE_ORIGIN_PRIORITY[a.origin] : 99;
    const bPri = b.origin ? FAILURE_ORIGIN_PRIORITY[b.origin] : 99;
    return aPri - bPri;
  });

  const primary = sorted[0];
  if (!primary) return null;

  const tone: 'rose' | 'sky' | 'amber' =
    primary.tier === 0 ? 'rose' : primary.tier === 1 ? 'sky' : 'amber';
  const isRetryingOnly = primary.partitions.every((p) => p.status !== 'failed');

  let rateLimitNextAttemptAt: string | null = null;
  if (tone === 'sky' && runActive) {
    let earliestMs = Number.POSITIVE_INFINITY;
    for (const p of primary.partitions) {
      if (p.status === 'pending' && p.next_attempt_at) {
        const ms = Date.parse(p.next_attempt_at);
        if (Number.isFinite(ms) && ms < earliestMs) {
          earliestMs = ms;
          rateLimitNextAttemptAt = p.next_attempt_at;
        }
      }
    }
  }

  const otherGroups = sorted.slice(1);
  let secondaryNote: string | null = null;
  if (otherGroups.length === 1) {
    const other = otherGroups[0]!;
    const otherRetrying = other.partitions.every((p) => p.status !== 'failed');
    const originPart = other.origin ? `${FAILURE_ORIGIN_LABELS[other.origin]} ` : '';
    const catPart = other.category
      ? `${formatErrorCategoryLabel(other.category).toLowerCase()} `
      : '';
    secondaryNote = otherRetrying
      ? `+ ${other.partitions.length} ${catPart}${originPart}${other.partitions.length === 1 ? 'retry' : 'retries'} in progress`
      : `+ ${other.partitions.length} other ${catPart}${originPart}${other.partitions.length === 1 ? 'failure' : 'failures'}`;
  } else if (otherGroups.length > 1) {
    const otherTotal = otherGroups.reduce((sum, g) => sum + g.partitions.length, 0);
    secondaryNote = `+ ${otherTotal} additional partition ${otherTotal === 1 ? 'issue' : 'issues'} across ${otherGroups.length} other categories`;
  }

  return {
    tone,
    origin: primary.origin,
    category: primary.category,
    headline: remediationHeadline(
      primary.origin,
      primary.category,
      primary.partitions.length,
      isRetryingOnly,
    ),
    description: remediationGuidance(primary.origin, primary.category, isRetryingOnly),
    rateLimitNextAttemptAt,
    secondaryNote,
    remediationLink: resolveLink(primary.origin),
  };
}

interface ParsedPartitionCheckpoint {
  cursorLabel: string;
  rowsProcessed: number;
  bytesProcessed: number;
}

function parsePartitionCheckpoint(raw: unknown): ParsedPartitionCheckpoint | null {
  let candidate: unknown = raw;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== 'object') return null;
  const obj = candidate as Record<string, unknown>;
  const cursor = obj.cursor;
  if (!cursor || typeof cursor !== 'object') return null;
  const cursorObj = cursor as Record<string, unknown>;
  let cursorLabel: string | null = null;
  if (cursorObj.kind === 'key_range_offset' && typeof cursorObj.offset === 'number') {
    cursorLabel = `key ${cursorObj.offset}`;
  } else if (
    cursorObj.kind === 'pg_ctid' &&
    typeof cursorObj.block === 'number' &&
    typeof cursorObj.offset === 'number'
  ) {
    cursorLabel = `ctid (${cursorObj.block},${cursorObj.offset})`;
  }
  if (!cursorLabel) return null;
  const rowsProcessed =
    typeof obj.rows_processed === 'number' && Number.isFinite(obj.rows_processed)
      ? Math.max(0, obj.rows_processed)
      : 0;
  const bytesProcessed =
    typeof obj.bytes_processed === 'number' && Number.isFinite(obj.bytes_processed)
      ? Math.max(0, obj.bytes_processed)
      : 0;
  return { cursorLabel, rowsProcessed, bytesProcessed };
}

function formatCompactCheckpointRows(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  }
  if (value >= 10_000) {
    return `${(value / 1_000).toFixed(0)}K`;
  }
  return formatNumber(value);
}

function PartitionCheckpointCell({
  partition,
  display,
}: {
  partition: Pick<RunPartition, 'status' | 'checkpoint' | 'write_manifest'>;
  display: Pick<PartitionDisplayState, 'isActiveRetrying'>;
}) {
  const parsed = parsePartitionCheckpoint(partition.checkpoint);
  if (partition.status === 'completed') {
    const completedRows = partition.write_manifest?.rows_out ?? parsed?.rowsProcessed ?? 0;
    return (
      <span className="font-mono text-[11px] text-slate-600 tabular-nums">
        100% · {formatCompactCheckpointRows(completedRows)} rows
      </span>
    );
  }
  if (!parsed) {
    return <span className="text-slate-400">No checkpoint</span>;
  }
  const totalHint = partition.write_manifest?.rows_in ?? 0;
  const pct =
    totalHint > 0
      ? Math.min(100, Math.max(4, Math.round((parsed.rowsProcessed / totalHint) * 100)))
      : parsed.rowsProcessed > 0
        ? 60
        : 8;
  const barColor =
    partition.status === 'failed'
      ? 'bg-rose-600'
      : display.isActiveRetrying
        ? 'bg-amber-600'
        : 'bg-emerald-600';

  return (
    <div className="flex flex-col gap-1 min-w-0">
      <div
        className="h-1.5 w-full rounded-full bg-slate-200 overflow-hidden"
        role="progressbar"
        aria-label="Partition checkpoint progress"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className={`h-full rounded-full ${barColor}`} style={{ width: `${pct}%` }} />
      </div>
      <div className="font-mono text-[11px] text-slate-700 tabular-nums truncate">
        {totalHint > 0
          ? `${formatCompactCheckpointRows(parsed.rowsProcessed)} / ${formatCompactCheckpointRows(totalHint)} · ${parsed.cursorLabel}`
          : `${formatCompactCheckpointRows(parsed.rowsProcessed)} rows · ${parsed.cursorLabel}`}
      </div>
    </div>
  );
}

function PartitionResetStateControl({
  partition,
  canRetryStatus,
  canExecute,
  isResetPending,
  isResettingThisPartition,
  isConfirmingReset,
  resetDisabledReason,
  fallbackFocusRef,
  onStartConfirm,
  onCancelConfirm,
  onConfirmReset,
}: {
  partition: Pick<RunPartition, 'id' | 'partition_id' | 'status' | 'checkpoint'>;
  canRetryStatus: boolean;
  canExecute: boolean;
  isResetPending: boolean;
  isResettingThisPartition: boolean;
  isConfirmingReset: boolean;
  resetDisabledReason: string | undefined;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  onStartConfirm: (partitionRowId: string) => void;
  onCancelConfirm: () => void;
  onConfirmReset: (partitionRowId: string, partitionId: string) => void | Promise<void>;
}) {
  const hasCheckpoint = parsePartitionCheckpoint(partition.checkpoint) !== null;
  const canResetRow =
    hasCheckpoint &&
    canRetryStatus &&
    (partition.status === 'failed' || partition.status === 'pending');
  if (!canResetRow) return null;

  return (
    <InlineConfirmAction
      confirming={isConfirmingReset}
      onConfirmingChange={(next) => {
        if (next) {
          onStartConfirm(partition.id);
        } else {
          onCancelConfirm();
        }
      }}
      triggerLabel="Reset state"
      triggerAriaLabel={`Reset state for partition ${partition.partition_id}`}
      triggerDisabled={!canExecute || isResetPending}
      triggerDisabledReason={resetDisabledReason}
      confirmLabel="Reset"
      confirmAriaLabel={`Reset checkpoint for partition ${partition.partition_id}`}
      confirmPendingLabel={isResettingThisPartition ? 'Resetting…' : undefined}
      confirmPendingAriaLabel={
        isResettingThisPartition
          ? `Resetting… checkpoint for partition ${partition.partition_id}`
          : undefined
      }
      confirmGroupLabel={`Confirm reset checkpoint for partition ${partition.partition_id}`}
      confirmSummary={
        <span className="text-[11px] font-medium text-slate-700">Reset checkpoint to row 0?</span>
      }
      pending={isResetPending}
      onConfirm={() => onConfirmReset(partition.id, partition.partition_id)}
      fallbackFocusRef={fallbackFocusRef}
      triggerClassName="inline-flex min-h-7 items-center justify-center gap-1.5 rounded-full border border-outline bg-white px-3 py-1 text-xs font-medium leading-4 text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 transition-colors"
      confirmClassName="inline-flex min-h-7 items-center justify-center rounded-full bg-rose-600 px-3 py-1 text-xs font-medium leading-4 text-white hover:bg-rose-700 disabled:opacity-50 transition-colors"
      cancelClassName="inline-flex min-h-7 items-center justify-center rounded-full border border-outline bg-white px-2.5 py-1 text-xs font-medium leading-4 text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors"
      confirmGroupClassName="inline-flex flex-wrap items-center justify-end gap-1.5"
      confirmActionsClassName="inline-flex items-center gap-1.5 shrink-0"
    />
  );
}

interface PartitionRowActionsProps {
  partition: Pick<RunPartition, 'id' | 'partition_id' | 'status' | 'checkpoint'>;
  display: Pick<
    PartitionDisplayState,
    'canRetryRow' | 'retryAriaLabel' | 'retryPendingAriaLabel' | 'retryButtonLabel'
  >;
  canRetryStatus: boolean;
  canExecute: boolean;
  hasActiveStage: boolean;
  isRetryPending: boolean;
  isRetryingThisPartition: boolean;
  retryDisabledReason: string | undefined;
  onRetry: () => void;
  isResetPending: boolean;
  isResettingThisPartition: boolean;
  isConfirmingReset: boolean;
  resetDisabledReason: string | undefined;
  fallbackOriginFocusRef: RefObject<HTMLElement | null>;
  onStartResetConfirm: (partitionRowId: string) => void;
  onCancelResetConfirm: () => void;
  onConfirmResetCheckpoint: (partitionRowId: string, partitionId: string) => void | Promise<void>;
  wrap?: boolean;
}

function PartitionRowActions({
  partition,
  display,
  canRetryStatus,
  canExecute,
  hasActiveStage,
  isRetryPending,
  isRetryingThisPartition,
  retryDisabledReason,
  onRetry,
  isResetPending,
  isResettingThisPartition,
  isConfirmingReset,
  resetDisabledReason,
  fallbackOriginFocusRef,
  onStartResetConfirm,
  onCancelResetConfirm,
  onConfirmResetCheckpoint,
  wrap = false,
}: PartitionRowActionsProps) {
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const hasCheckpoint = parsePartitionCheckpoint(partition.checkpoint) !== null;
  const canResetRow =
    hasCheckpoint &&
    canRetryStatus &&
    (partition.status === 'failed' || partition.status === 'pending');

  if (!display.canRetryRow && !canResetRow) {
    return <span className="text-slate-400">—</span>;
  }

  const showRetryButton = display.canRetryRow && !(isConfirmingReset && canResetRow);
  const resetFallbackFocusRef =
    display.canRetryRow && canExecute && hasActiveStage && !isRetryPending
      ? retryButtonRef
      : fallbackOriginFocusRef;

  return (
    <div
      className={
        wrap
          ? 'inline-flex flex-wrap items-center justify-end gap-1.5'
          : 'inline-flex items-center justify-end gap-1.5'
      }
    >
      {showRetryButton && (
        <ActionButton
          ref={retryButtonRef}
          tone="outlined-primary"
          disabled={!canExecute || !hasActiveStage || (isRetryPending && !isRetryingThisPartition)}
          disabledReason={retryDisabledReason}
          pending={isRetryPending && isRetryingThisPartition}
          pendingLabel="Retrying…"
          onClick={onRetry}
          aria-label={display.retryAriaLabel}
          pendingAriaLabel={display.retryPendingAriaLabel}
          size="sm"
        >
          {display.retryButtonLabel}
        </ActionButton>
      )}
      <PartitionResetStateControl
        partition={partition}
        canRetryStatus={canRetryStatus}
        canExecute={canExecute}
        isResetPending={isResetPending}
        isResettingThisPartition={isResettingThisPartition}
        isConfirmingReset={isConfirmingReset}
        resetDisabledReason={resetDisabledReason}
        fallbackFocusRef={resetFallbackFocusRef}
        onStartConfirm={onStartResetConfirm}
        onCancelConfirm={onCancelResetConfirm}
        onConfirmReset={onConfirmResetCheckpoint}
      />
    </div>
  );
}

interface RunPartitionRowProps {
  partition: RunPartition;
  rowIndex: number;
  start: number;
  runActive: boolean;
  runFinishedAt: string | null | undefined;
  canRetryStatus: boolean;
  canExecute: boolean;
  hasActiveStage: boolean;
  isRetryPending: boolean;
  isRetryingThisPartition: boolean;
  retryDisabledReason: string | undefined;
  onRetryPartition: (partitionId: string) => void;
  resolveRemediationLink?: (origin: FailureOrigin | null) => PartitionRemediationLink | null;
  onNavigate?: (route: AppRoute) => boolean;
  isResetPending: boolean;
  isResettingThisPartition: boolean;
  isConfirmingReset: boolean;
  resetDisabledReason: string | undefined;
  fallbackOriginFocusRef: RefObject<HTMLElement | null>;
  onStartResetConfirm: (partitionRowId: string) => void;
  onCancelResetConfirm: () => void;
  onConfirmResetCheckpoint: (partitionRowId: string, partitionId: string) => void | Promise<void>;
  measureRef: (node: HTMLDivElement | null) => void;
}

interface PartitionDisplayState {
  isActiveRetrying: boolean;
  canRetryRow: boolean;
  label: string;
  badgeClassName: string | undefined;
  rowClassName: string | undefined;
  errorDetailColorClass: string;
  retryButtonLabel: 'Retry Now' | 'Retry';
  retryAriaLabel: string;
  retryPendingAriaLabel: string;
}

function getPartitionDisplayState(
  partition: Pick<
    RunPartition,
    'partition_id' | 'status' | 'next_attempt_at' | 'error_category' | 'error_kind'
  >,
  runActive: boolean,
  canRetryStatus: boolean,
): PartitionDisplayState {
  const isFailed = partition.status === 'failed';
  const hasBackoff = partition.status === 'pending' && Boolean(partition.next_attempt_at);
  const isActiveRetrying = runActive && hasBackoff;
  const isStoppedLeased = !runActive && partition.status === 'leased';
  const canRetryRow = (isFailed || hasBackoff) && canRetryStatus;
  const category = getEffectiveErrorCategory(partition);
  const isRateLimitRetrying = isActiveRetrying && category === 'rate_limit';

  const badgeClassName = isFailed
    ? 'inline-flex items-center rounded-lg bg-rose-100 px-2 py-0.5 font-semibold text-rose-900'
    : isRateLimitRetrying
      ? 'inline-flex items-center rounded-lg bg-sky-100 px-2 py-0.5 font-semibold text-sky-900 tabular-nums'
      : isActiveRetrying
        ? 'inline-flex items-center rounded-lg bg-amber-100 px-2 py-0.5 font-semibold text-amber-900 tabular-nums'
        : partition.status === 'completed'
          ? 'inline-flex items-center rounded-lg bg-emerald-100 px-2 py-0.5 font-semibold text-emerald-900'
          : isStoppedLeased
            ? 'inline-flex items-center rounded-lg border border-amber-300/80 bg-amber-50/70 px-2 py-0.5 font-semibold text-slate-800'
            : partition.status === 'leased'
              ? 'inline-flex items-center rounded-lg bg-indigo-100 px-2 py-0.5 font-semibold text-indigo-900'
              : undefined;

  const rowClassName = isFailed
    ? 'bg-rose-50/70'
    : isRateLimitRetrying
      ? 'bg-sky-50/60'
      : isActiveRetrying
        ? 'bg-amber-50/60'
        : undefined;

  return {
    isActiveRetrying,
    canRetryRow,
    label: isStoppedLeased ? 'stopped' : partition.status,
    badgeClassName,
    rowClassName,
    errorDetailColorClass: isRateLimitRetrying
      ? 'text-sky-900'
      : isActiveRetrying
        ? 'text-amber-900'
        : 'text-rose-800',
    retryButtonLabel: isActiveRetrying ? 'Retry Now' : 'Retry',
    retryAriaLabel: isActiveRetrying
      ? `Retry Now for partition ${partition.partition_id}`
      : `Retry partition ${partition.partition_id}`,
    retryPendingAriaLabel: `Retrying… partition ${partition.partition_id}`,
  };
}

function PartitionStatusBadge({
  partition,
  runActive,
  display,
}: {
  partition: Pick<
    RunPartition,
    | 'status'
    | 'next_attempt_at'
    | 'error_kind'
    | 'error_category'
    | 'failure_origin'
    | 'attempts'
    | 'checkpoint'
  >;
  runActive: boolean;
  display: Pick<PartitionDisplayState, 'isActiveRetrying' | 'badgeClassName' | 'label'>;
}) {
  const origin = normalizeFailureOrigin(partition.failure_origin);
  const categorySuffix = partition.error_category
    ? ` · ${formatErrorCategoryLabel(partition.error_category)}`
    : partition.error_kind
      ? ` (${partition.error_kind})`
      : '';

  const showResumed =
    partition.status !== 'completed' &&
    partition.attempts > 1 &&
    parsePartitionCheckpoint(partition.checkpoint) !== null;

  return (
    <div className="inline-flex flex-wrap items-center gap-1.5">
      {origin && (
        <span className={FAILURE_ORIGIN_BADGE_CLASSES[origin]}>
          {FAILURE_ORIGIN_LABELS[origin]}
        </span>
      )}
      <span className={display.badgeClassName}>
        {display.isActiveRetrying && partition.next_attempt_at ? (
          <RetryCountdownLabel nextAttemptAt={partition.next_attempt_at} active={runActive} />
        ) : (
          display.label
        )}
        {categorySuffix}
      </span>
      {showResumed && (
        <span className="inline-flex items-center rounded-lg border border-emerald-300 bg-emerald-50/80 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
          Resumed
        </span>
      )}
    </div>
  );
}

const RunPartitionRow = memo(function RunPartitionRow({
  partition: p,
  rowIndex,
  start,
  runActive,
  runFinishedAt,
  canRetryStatus,
  canExecute,
  hasActiveStage,
  isRetryPending,
  isRetryingThisPartition,
  retryDisabledReason,
  onRetryPartition,
  resolveRemediationLink,
  onNavigate,
  isResetPending,
  isResettingThisPartition,
  isConfirmingReset,
  resetDisabledReason,
  fallbackOriginFocusRef,
  onStartResetConfirm,
  onCancelResetConfirm,
  onConfirmResetCheckpoint,
  measureRef,
}: RunPartitionRowProps) {
  const display = getPartitionDisplayState(p, runActive, canRetryStatus);
  const origin = normalizeFailureOrigin(p.failure_origin);
  const remediationLink =
    isPartitionFailingOrRetrying(p) && resolveRemediationLink
      ? resolveRemediationLink(origin)
      : null;
  const parsedCheckpoint = parsePartitionCheckpoint(p.checkpoint);

  return (
    <div
      ref={measureRef}
      role="row"
      aria-rowindex={rowIndex + 2}
      data-index={rowIndex}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        transform: `translateY(${start}px)`,
      }}
      className={`grid ${PARTITION_TABLE_GRID_COLS} items-center border-b border-slate-100 ${
        display.rowClassName ?? 'bg-white'
      }`}
    >
      <div role="cell" aria-colindex={1} className="px-3 py-2 font-mono truncate">
        {p.partition_id}
      </div>
      <div role="cell" aria-colindex={2} className="px-3 py-2 min-w-0">
        <PartitionStatusBadge partition={p} runActive={runActive} display={display} />
      </div>
      <div role="cell" aria-colindex={3} className="px-3 py-2 tabular-nums">
        {p.attempts}/{p.max_attempts}
      </div>
      <div
        role="cell"
        aria-colindex={4}
        className="px-3 py-2 text-right tabular-nums whitespace-nowrap"
      >
        <PartitionDurationValue
          startedAt={p.started_at}
          finishedAt={p.finished_at ?? runFinishedAt}
          runActive={runActive}
        />
      </div>
      <div role="cell" aria-colindex={5} className="px-3 py-2 font-mono truncate">
        {p.lease_owner ?? '—'}
      </div>
      <div role="cell" aria-colindex={6} className="px-3 py-2 min-w-0">
        <PartitionCheckpointCell partition={p} display={display} />
      </div>
      <div
        role="cell"
        aria-colindex={7}
        className={
          p.error_detail
            ? `px-3 py-2 ${display.errorDetailColorClass} wrap-break-word`
            : 'px-3 py-2 text-slate-500'
        }
      >
        {p.error_detail ? <div className="font-mono">{p.error_detail}</div> : '—'}
        {remediationLink && onNavigate && (
          <button
            type="button"
            onClick={() => onNavigate(remediationLink.route)}
            className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-indigo-700 hover:text-indigo-900 underline underline-offset-2 focus-ring-visible rounded"
          >
            <span>{remediationLink.inlineLinkLabel}</span>
            <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
          </button>
        )}
      </div>
      <div role="cell" aria-colindex={8} className="px-3 py-2 text-right tabular-nums">
        {p.write_manifest
          ? formatNumber(p.write_manifest.rows_out)
          : parsedCheckpoint
            ? formatNumber(parsedCheckpoint.rowsProcessed)
            : '—'}
      </div>
      <div role="cell" aria-colindex={9} className="px-3 py-2 text-right min-w-0">
        <PartitionRowActions
          partition={p}
          display={display}
          canRetryStatus={canRetryStatus}
          canExecute={canExecute}
          hasActiveStage={hasActiveStage}
          isRetryPending={isRetryPending}
          isRetryingThisPartition={isRetryingThisPartition}
          retryDisabledReason={retryDisabledReason}
          onRetry={() => onRetryPartition(p.partition_id)}
          isResetPending={isResetPending}
          isResettingThisPartition={isResettingThisPartition}
          isConfirmingReset={isConfirmingReset}
          resetDisabledReason={resetDisabledReason}
          fallbackOriginFocusRef={fallbackOriginFocusRef}
          onStartResetConfirm={onStartResetConfirm}
          onCancelResetConfirm={onCancelResetConfirm}
          onConfirmResetCheckpoint={onConfirmResetCheckpoint}
          wrap
        />
      </div>
    </div>
  );
});

interface RunPartitionsTableProps {
  partitions: readonly RunPartition[];
  runStatus: RunStatus;
  runActive: boolean;
  runFinishedAt: string | null | undefined;
  canExecute: boolean;
  hasActiveStage: boolean;
  isRetryPending: boolean;
  retryingPartitionId: string | null;
  retryDisabledReason: string | undefined;
  onRetryPartition: (partitionId: string) => void;
  resolveRemediationLink?: (origin: FailureOrigin | null) => PartitionRemediationLink | null;
  onNavigate?: (route: AppRoute) => boolean;
  isResetPending: boolean;
  resettingPartitionId: string | null;
  confirmingResetPartitionId: string | null;
  resetDisabledReason: string | undefined;
  fallbackOriginFocusRef: RefObject<HTMLElement | null>;
  onStartResetConfirm: (partitionRowId: string) => void;
  onCancelResetConfirm: () => void;
  onConfirmResetCheckpoint: (partitionRowId: string, partitionId: string) => void | Promise<void>;
}

const RunPartitionsTable = memo(function RunPartitionsTable({
  partitions,
  runStatus,
  runActive,
  runFinishedAt,
  canExecute,
  hasActiveStage,
  isRetryPending,
  retryingPartitionId,
  retryDisabledReason,
  onRetryPartition,
  resolveRemediationLink,
  onNavigate,
  isResetPending,
  resettingPartitionId,
  confirmingResetPartitionId,
  resetDisabledReason,
  fallbackOriginFocusRef,
  onStartResetConfirm,
  onCancelResetConfirm,
  onConfirmResetCheckpoint,
}: RunPartitionsTableProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const canRetryStatus = runStatus === 'failed' || runStatus === 'running';

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: partitions.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => PARTITION_ROW_ESTIMATE_PX,
    overscan: 6,
    initialRect: { width: 1220, height: 360 },
    getItemKey: (index) => partitions[index]?.id ?? index,
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : PARTITION_ROW_ESTIMATE_PX;
    },
    observeElementRect: observeElementRectWithFallback,
  });

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();

  return (
    <ScrollableRegion
      ref={scrollContainerRef}
      axis="both"
      ariaLabel="Run partitions table"
      scrollPaddingTop={36}
      className="max-h-[360px] rounded-lg border border-slate-200"
    >
      <div
        role="table"
        aria-label="Run partitions"
        aria-rowcount={partitions.length + 1}
        aria-colcount={9}
        className="min-w-[1340px] text-left text-xs"
      >
        <div role="rowgroup" className="sticky top-0 z-10">
          <div
            role="row"
            aria-rowindex={1}
            className={`grid ${PARTITION_TABLE_GRID_COLS} items-center border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500`}
          >
            <div role="columnheader" aria-colindex={1} className="px-3 py-2">
              Partition
            </div>
            <div role="columnheader" aria-colindex={2} className="px-3 py-2">
              Status
            </div>
            <div role="columnheader" aria-colindex={3} className="px-3 py-2">
              Attempts
            </div>
            <div role="columnheader" aria-colindex={4} className="px-3 py-2 text-right">
              Duration
            </div>
            <div role="columnheader" aria-colindex={5} className="px-3 py-2">
              Lease owner
            </div>
            <div role="columnheader" aria-colindex={6} className="px-3 py-2">
              Checkpoint
            </div>
            <div role="columnheader" aria-colindex={7} className="px-3 py-2">
              Error detail
            </div>
            <div role="columnheader" aria-colindex={8} className="px-3 py-2 text-right">
              Rows out
            </div>
            <div role="columnheader" aria-colindex={9} className="px-3 py-2 text-right">
              Actions
            </div>
          </div>
        </div>
        <div role="rowgroup" style={{ height: `${totalHeight}px`, position: 'relative' }}>
          {virtualRows.map((virtualRow) => {
            const partition = partitions[virtualRow.index];
            if (!partition) return null;
            return (
              <RunPartitionRow
                key={partition.id}
                partition={partition}
                rowIndex={virtualRow.index}
                start={virtualRow.start}
                runActive={runActive}
                runFinishedAt={runFinishedAt}
                canRetryStatus={canRetryStatus}
                canExecute={canExecute}
                hasActiveStage={hasActiveStage}
                isRetryPending={isRetryPending}
                isRetryingThisPartition={retryingPartitionId === partition.partition_id}
                retryDisabledReason={retryDisabledReason}
                onRetryPartition={onRetryPartition}
                resolveRemediationLink={resolveRemediationLink}
                onNavigate={onNavigate}
                isResetPending={isResetPending}
                isResettingThisPartition={resettingPartitionId === partition.id}
                isConfirmingReset={confirmingResetPartitionId === partition.id}
                resetDisabledReason={resetDisabledReason}
                fallbackOriginFocusRef={fallbackOriginFocusRef}
                onStartResetConfirm={onStartResetConfirm}
                onCancelResetConfirm={onCancelResetConfirm}
                onConfirmResetCheckpoint={onConfirmResetCheckpoint}
                measureRef={rowVirtualizer.measureElement}
              />
            );
          })}
        </div>
      </div>
    </ScrollableRegion>
  );
});

interface RunAbortControlsProps {
  runId: string;
  completedPartitions: number;
  totalPartitions: number;
  activePartitions: number;
  writtenRows: number;
}

const RunAbortControls = memo(function RunAbortControls({
  runId,
  completedPartitions,
  totalPartitions,
  activePartitions,
  writtenRows,
}: RunAbortControlsProps) {
  const abort = useAbortRun();
  const [abortReason, setAbortReason] = useState('');
  const [abortConfirming, setAbortConfirming] = useState(false);
  const [abortError, setAbortError] = useState<string | null>(null);

  return (
    <div className="space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="abort-reason">Abort reason</label>
        <TextInput
          id="abort-reason"
          value={abortReason}
          onChange={(e) => {
            const next = e.target.value;
            setAbortReason(next);
            if (abortConfirming && !next.trim()) {
              setAbortConfirming(false);
            }
          }}
          className="min-w-0 flex-1 w-full sm:w-auto sm:min-w-[200px] rounded-md px-2 py-1"
        />
        <InlineConfirmAction
          confirming={abortConfirming}
          onConfirmingChange={(next) => {
            setAbortError(null);
            setAbortConfirming(next);
          }}
          triggerLabel="Abort Run"
          triggerDisabled={!abortReason.trim() || abort.isPending}
          confirmLabel="Confirm Abort"
          confirmPendingLabel="Aborting…"
          confirmGroupLabel={`Confirm aborting run ${runId}`}
          pending={abort.isPending}
          onConfirm={async () => {
            setAbortError(null);
            try {
              await abort.mutateAsync({
                runId,
                body: { reason: abortReason.trim() },
              });
              setAbortConfirming(false);
            } catch (err) {
              setAbortError(errorMessage(err));
              throw err;
            }
          }}
          triggerClassName="inline-flex min-h-9 items-center gap-1.5 rounded-full bg-rose-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          confirmGroupClassName="basis-full w-full rounded-xl border border-rose-200 bg-rose-50/90 px-4 py-3 flex flex-wrap items-center justify-between gap-3"
          confirmClassName="inline-flex min-h-9 items-center justify-center rounded-full bg-rose-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-50 transition-colors"
          cancelClassName="inline-flex min-h-9 items-center justify-center rounded-full border border-outline bg-white px-3.5 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 transition-colors"
          confirmSummary={
            <div className="flex items-center gap-2.5 min-w-0 text-xs text-rose-950">
              <TriangleExclamationPoint
                className="h-4 w-4 text-rose-700 shrink-0"
                aria-hidden="true"
              />
              <p className="min-w-0">
                <strong className="font-semibold">Abort active run?</strong>{' '}
                <span className="text-rose-900">
                  {completedPartitions} of {totalPartitions}{' '}
                  {totalPartitions === 1 ? 'partition' : 'partitions'} completed ·{' '}
                  {activePartitions} active · {formatNumber(writtenRows)} rows written.
                </span>
              </p>
            </div>
          }
        />
      </div>
      {abortError && (
        <div role="alert" className="text-rose-700">
          {abortError}
        </div>
      )}
    </div>
  );
});

interface ComplianceColumnSummaryTableProps {
  columns: ComplianceReport['column_summary'];
  isPrinting: boolean;
}

const ComplianceColumnSummaryTable = memo(function ComplianceColumnSummaryTable({
  columns,
  isPrinting,
}: ComplianceColumnSummaryTableProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: columns.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => COMPLIANCE_ROW_ESTIMATE_PX,
    overscan: 6,
    initialRect: { width: 760, height: 320 },
    observeElementRect: observeElementRectWithFallback,
  });

  if (isPrinting) {
    return (
      <ScrollableRegion
        ariaLabel="Compliance column summary table"
        className="rounded-lg border border-slate-200 print:overflow-visible"
      >
        <table aria-label="Compliance column summary" className="min-w-full text-left text-xs">
          <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
            <tr>
              <th scope="col" className="px-3 py-1.5">
                Table
              </th>
              <th scope="col" className="px-3 py-1.5">
                Column
              </th>
              <th scope="col" className="px-3 py-1.5">
                Classification
              </th>
              <th scope="col" className="px-3 py-1.5">
                Rule
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {columns.map((c) => (
              <tr key={`${c.table}.${c.column}`}>
                <td className="px-3 py-1 font-mono">{c.table}</td>
                <td className="px-3 py-1 font-mono">{c.column}</td>
                <td className="px-3 py-1">{c.classification}</td>
                <td className="px-3 py-1 font-mono">{c.rule}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollableRegion>
    );
  }

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();

  return (
    <ScrollableRegion
      ref={scrollContainerRef}
      axis="both"
      ariaLabel="Compliance column summary table"
      scrollPaddingTop={32}
      className="max-h-[360px] rounded-lg border border-slate-200 print:max-h-none print:overflow-visible"
    >
      <div
        role="table"
        aria-label="Compliance column summary"
        aria-rowcount={columns.length + 1}
        aria-colcount={4}
        className="min-w-[580px] text-left text-xs"
      >
        <div role="rowgroup" className="sticky top-0 z-10">
          <div
            role="row"
            aria-rowindex={1}
            className={`grid ${COMPLIANCE_TABLE_GRID_COLS} items-center border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500`}
          >
            <div role="columnheader" aria-colindex={1} className="px-3 py-1.5">
              Table
            </div>
            <div role="columnheader" aria-colindex={2} className="px-3 py-1.5">
              Column
            </div>
            <div role="columnheader" aria-colindex={3} className="px-3 py-1.5">
              Classification
            </div>
            <div role="columnheader" aria-colindex={4} className="px-3 py-1.5">
              Rule
            </div>
          </div>
        </div>
        <div role="rowgroup" style={{ height: `${totalHeight}px`, position: 'relative' }}>
          {virtualRows.map((virtualRow) => {
            const c = columns[virtualRow.index];
            if (!c) return null;
            return (
              <div
                key={`${c.table}.${c.column}`}
                role="row"
                aria-rowindex={virtualRow.index + 2}
                data-index={virtualRow.index}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  height: `${virtualRow.size}px`,
                  transform: `translateY(${virtualRow.start}px)`,
                }}
                className={`grid ${COMPLIANCE_TABLE_GRID_COLS} items-center border-b border-slate-100 bg-white`}
              >
                <div role="cell" aria-colindex={1} className="px-3 py-1 font-mono truncate">
                  {c.table}
                </div>
                <div role="cell" aria-colindex={2} className="px-3 py-1 font-mono truncate">
                  {c.column}
                </div>
                <div role="cell" aria-colindex={3} className="px-3 py-1 truncate">
                  {c.classification}
                </div>
                <div role="cell" aria-colindex={4} className="px-3 py-1 font-mono truncate">
                  {c.rule}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </ScrollableRegion>
  );
});

interface ColumnLineageListProps {
  entries: readonly LineageEdge[];
  isPrinting: boolean;
}

const ColumnLineageList = memo(function ColumnLineageList({
  entries,
  isPrinting,
}: ColumnLineageListProps) {
  if (isPrinting) {
    return (
      <ul className="space-y-1 text-xs font-mono text-slate-700">
        {entries.map((e) => (
          <li key={e.id} className="break-all sm:break-normal">
            {e.source_table}.{e.source_column} → {e.dest_table}.{e.dest_column} ({e.rule})
          </li>
        ))}
      </ul>
    );
  }

  return (
    <VirtualizedList
      items={entries}
      estimateSize={LINEAGE_ITEM_ESTIMATE_PX}
      overscan={6}
      initialRect={LINEAGE_INITIAL_RECT}
      getItemKey={getLineageItemKey}
      axis="both"
      ariaLabel="Column lineage list"
      className="max-h-[320px] rounded-lg border border-slate-200 p-2 print:max-h-none print:overflow-visible print:border-0 print:p-0"
      listClassName="text-xs font-mono text-slate-700"
      itemClassName="flex items-center whitespace-nowrap pr-2"
      renderItem={renderLineageItem}
    />
  );
});

const EMPTY_STATIC_TABLE_ROLLUPS: readonly StaticTableRollup[] = [];

const RunDurationValue = memo(function RunDurationValue({
  startedAt,
  finishedAt,
  active,
}: {
  startedAt: Run['started_at'];
  finishedAt: Run['finished_at'];
  active: boolean;
}) {
  const isLive = active && Boolean(startedAt) && finishedAt == null;
  const nowMs = useLiveClock(isLive);
  const elapsed = computeElapsedSeconds(startedAt, finishedAt, nowMs ?? undefined);
  return <>{formatElapsedDuration(elapsed)}</>;
});

const RunThroughputSummary = memo(function RunThroughputSummary({
  startedAt,
  finishedAt,
  rowsOut,
  bytesWritten,
  active,
  fallback,
}: {
  startedAt: Run['started_at'];
  finishedAt: Run['finished_at'];
  rowsOut: number;
  bytesWritten: number;
  active: boolean;
  fallback?: string;
}) {
  const isLive =
    active && Boolean(startedAt) && finishedAt == null && (rowsOut > 0 || bytesWritten > 0);
  const nowMs = useLiveClock(isLive);
  const throughput = formatRunThroughput(
    {
      started_at: startedAt,
      finished_at: finishedAt,
      rows_out: rowsOut,
      bytes_written: bytesWritten,
    },
    nowMs ?? undefined,
  );
  if (throughput.rowsPerSec) {
    return (
      <>
        {' · '}
        {throughput.rowsPerSec}
        {throughput.mbPerSec ? ` · ${throughput.mbPerSec}` : ''}
      </>
    );
  }
  return fallback ? <>{fallback}</> : null;
});

const TableRollupDurationCell = memo(function TableRollupDurationCell({
  table,
  runActive,
}: {
  table: StaticTableRollup;
  runActive: boolean;
}) {
  const isLive =
    runActive &&
    !table.allTerminal &&
    table.latestFinishMs === null &&
    table.earliestStartMs !== null;
  const nowMs = useLiveClock(isLive);
  const { elapsedSeconds } = evaluateTableRollupMetrics(table, nowMs ?? undefined);
  return (
    <td className="px-3 py-2.5 text-right tabular-nums text-slate-800 whitespace-nowrap">
      {formatElapsedDuration(elapsedSeconds)}
    </td>
  );
});

const TableRollupThroughputCell = memo(function TableRollupThroughputCell({
  table,
  runActive,
}: {
  table: StaticTableRollup;
  runActive: boolean;
}) {
  const isLive =
    runActive &&
    !table.allTerminal &&
    table.latestFinishMs === null &&
    table.earliestStartMs !== null &&
    (table.rowsOut > 0 || table.bytesWritten > 0);
  const nowMs = useLiveClock(isLive);
  const { rowsPerSec, mbPerSec } = evaluateTableRollupMetrics(table, nowMs ?? undefined);
  return (
    <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
      {rowsPerSec ? (
        <>
          <div className="text-slate-800">{rowsPerSec}</div>
          {mbPerSec && <div className="text-[11px] text-slate-500">{mbPerSec}</div>}
        </>
      ) : (
        <span className="text-slate-400">—</span>
      )}
    </td>
  );
});

const PartitionDurationValue = memo(function PartitionDurationValue({
  startedAt,
  finishedAt,
  runActive,
}: {
  startedAt: string | null | undefined;
  finishedAt: string | null | undefined;
  runActive: boolean;
}) {
  const isLive = runActive && Boolean(startedAt) && finishedAt == null;
  const nowMs = useLiveClock(isLive);
  const elapsed = computeElapsedSeconds(startedAt, finishedAt, nowMs ?? undefined);
  return <>{formatElapsedDuration(elapsed)}</>;
});

const RetryCountdownLabel = memo(function RetryCountdownLabel({
  nextAttemptAt,
  active = true,
}: {
  nextAttemptAt: string;
  active?: boolean;
}) {
  const nowMs = useLiveClock(active);
  const countdown = formatRetryCountdown(nextAttemptAt, nowMs);
  if (countdown === null) return null;
  return <>retrying · {countdown}</>;
});

interface RunDetailProps {
  runId: string;
  pipelines: readonly Pipeline[];
  connections?: readonly Connection[];
  sinks?: readonly SinkRecord[];
  policies?: readonly Policy[];
  canExecute: boolean;
  canDiagnosticLogs?: boolean;
  canReadCatalog?: boolean;
  onNavigate?: (route: AppRoute) => boolean;
  onRunStarted: (runId: string) => void;
  onOpenRunOptions: (
    pipeline: Pipeline,
    options: {
      initialSelectedTables?: readonly string[];
      initialSnapshotId?: string | null;
    },
  ) => void;
  onOpenClearDestination: (
    pipeline: Pipeline,
    options?: {
      initialSelectedTables?: readonly string[];
    },
  ) => void;
  onConfigureDeadLetterPolicy?: (pipelineId: string) => void;
  copiedId: string | null;
  onCopyValue: (value: string) => void;
  onCopyId: (runId: string) => void;
}

export function RunDetail({
  runId,
  pipelines,
  connections = [],
  sinks = [],
  policies = [],
  canExecute,
  canDiagnosticLogs = false,
  canReadCatalog = false,
  onNavigate,
  onRunStarted,
  onOpenRunOptions,
  onOpenClearDestination,
  onConfigureDeadLetterPolicy,
  copiedId,
  onCopyValue,
  onCopyId,
}: RunDetailProps) {
  const announce = useLiveAnnounce();
  const queryClient = useQueryClient();
  const runQuery = useRun(runId);
  const run = runQuery.data;
  const committed = run?.status === 'committed' || Boolean(run?.data_committed);
  const canRerunStatus = run?.status === 'failed' || run?.status === 'aborted';
  const reportQuery = useComplianceReport(runId, committed);
  const lineageQuery = useRunLineage(runId, committed);
  const rerun = useStartRun();
  const { mutate: mutateRetryFailed, isPending: isRetryFailedPending } = useRetryFailedPartitions();
  const { mutateAsync: mutateResetCheckpointAsync, isPending: isResetCheckpointPending } =
    useResetPartitionCheckpoint();
  const downloadLogs = useDownloadRunLogs();
  const [activeTab, setActiveTab] = useState<
    'partitions' | 'timeline' | 'logs' | 'post_job' | 'rejected' | 'privacy_report'
  >('partitions');
  const [rerunError, setRerunError] = useState<string | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const downloadMenuId = useId();
  const tableDetailsIdPrefix = useId();
  const {
    open: downloadMenuOpen,
    close: closeDownloadMenu,
    containerRef: downloadMenuContainerRef,
    triggerRef: downloadMenuTriggerRef,
    menuRef: downloadMenuPanelRef,
    handleTriggerClick: handleDownloadMenuTriggerClick,
    handleTriggerKeyDown: handleDownloadMenuTriggerKeyDown,
    handleMenuKeyDown: handleDownloadMenuKeyDown,
  } = useMenuButton();
  const [retryingPartitionId, setRetryingPartitionId] = useState<string | null>(null);
  const [resettingPartitionId, setResettingPartitionId] = useState<string | null>(null);
  const [confirmingResetPartitionId, setConfirmingResetPartitionId] = useState<string | null>(null);
  const [retryingTableKey, setRetryingTableKey] = useState<string | null>(null);
  const [toggledTables, setToggledTables] = useState<Record<string, boolean>>({});
  const [highlightedPartitionKey, setHighlightedPartitionKey] = useState<string | null>(null);
  const highlightedPartitionRowRef = useRef<HTMLTableRowElement | null>(null);
  const [partitionsViewOverride, setPartitionsViewOverride] = useState<'tables' | 'flat' | null>(
    null,
  );
  const [originFilter, setOriginFilter] = useState<PartitionOriginFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [hasInteractedWithPartitionFilters, setHasInteractedWithPartitionFilters] = useState(false);
  const partitionOriginAllRef = useRef<HTMLButtonElement | null>(null);
  const partitionCategorySelectRef = useRef<HTMLSelectElement | null>(null);
  const [isPrinting, setIsPrinting] = useState(false);
  const runActive = run ? isRunActive(run) : false;
  const runPartitions = run?.partitions;
  const runStatus = run?.status;
  const runFinishedAt = run?.finished_at;
  const diagnosticEnabled = Boolean(run?.diagnostic_logging);
  const { isExpired: diagnosticExpired } = useDiagnosticTtlStatus(
    diagnosticEnabled,
    run?.diagnostic_expires_at,
  );
  const prevDiagnosticExpiryRef = useRef<{ runId: string | undefined; expired: boolean }>({
    runId: run?.id,
    expired: diagnosticExpired,
  });

  useEffect(() => {
    const prev = prevDiagnosticExpiryRef.current;
    prevDiagnosticExpiryRef.current = { runId: run?.id, expired: diagnosticExpired };
    if (run?.id && prev.runId === run.id && !prev.expired && diagnosticExpired) {
      queryClient.removeQueries({
        queryKey: ['runs', run.id, 'logs'],
        predicate: (query) =>
          (query.queryKey[3] as RunLogsFilterParams | undefined)?.mode === 'diagnostic',
      });
    }
  }, [run?.id, diagnosticExpired, queryClient]);

  const resolvedParentPipeline = useMemo(
    () => (run?.pipeline_id ? pipelines.find((p) => p.id === run.pipeline_id) : undefined),
    [pipelines, run],
  );

  const resolvedConnectionId = run?.connection_id ?? resolvedParentPipeline?.connection_id ?? null;
  const resolvedSinkId = run?.sink_id ?? resolvedParentPipeline?.sink_id ?? null;
  const resolvedPolicyId = run?.policy_id ?? resolvedParentPipeline?.policy_id ?? null;

  const resolvedConnectionName = useMemo(
    () =>
      resolvedConnectionId
        ? (connections.find((c) => c.id === resolvedConnectionId)?.name ?? null)
        : null,
    [connections, resolvedConnectionId],
  );
  const resolvedSinkName = useMemo(
    () => (resolvedSinkId ? (sinks.find((s) => s.id === resolvedSinkId)?.name ?? null) : null),
    [sinks, resolvedSinkId],
  );
  const resolvedPolicyName = useMemo(
    () =>
      resolvedPolicyId ? (policies.find((p) => p.id === resolvedPolicyId)?.name ?? null) : null,
    [policies, resolvedPolicyId],
  );

  const resolveRemediationLink = useCallback(
    (origin: FailureOrigin | null): PartitionRemediationLink | null => {
      if (!canReadCatalog || !onNavigate || !origin) return null;
      if (origin === 'source' && resolvedConnectionId) {
        return {
          route: { screen: 'connections', params: { connectionId: resolvedConnectionId } },
          bannerButtonLabel: 'Open Source Connection',
          inlineLinkLabel: resolvedConnectionName
            ? `Test ${resolvedConnectionName}`
            : 'Open Source Connection',
          resourceName: resolvedConnectionName,
        };
      }
      if (origin === 'sink' && resolvedSinkId) {
        return {
          route: { screen: 'connections', params: { sinkId: resolvedSinkId } },
          bannerButtonLabel: 'Open Target Sink',
          inlineLinkLabel: resolvedSinkName ? `Test ${resolvedSinkName}` : 'Open Target Sink',
          resourceName: resolvedSinkName,
        };
      }
      if (origin === 'policy' && resolvedPolicyId) {
        return {
          route: { screen: 'policies', params: { policyId: resolvedPolicyId } },
          bannerButtonLabel: 'Open Policy',
          inlineLinkLabel: resolvedPolicyName ? `Open ${resolvedPolicyName}` : 'Open Policy',
          resourceName: resolvedPolicyName,
        };
      }
      return null;
    },
    [
      canReadCatalog,
      onNavigate,
      resolvedConnectionId,
      resolvedConnectionName,
      resolvedSinkId,
      resolvedSinkName,
      resolvedPolicyId,
      resolvedPolicyName,
    ],
  );

  const remediationSummary = useMemo(
    () =>
      committed
        ? null
        : buildRunRemediationSummary(runPartitions, runActive, resolveRemediationLink),
    [committed, runPartitions, runActive, resolveRemediationLink],
  );

  const partitionOriginCounts = useMemo(() => {
    const counts = {
      all: runPartitions?.length ?? 0,
      failed: 0,
      source: 0,
      sink: 0,
      policy: 0,
      worker: 0,
      control_plane: 0,
    };
    if (!runPartitions) return counts;
    for (const p of runPartitions) {
      if (isPartitionFailingOrRetrying(p)) {
        counts.failed += 1;
      }
      const origin = normalizeFailureOrigin(p.failure_origin);
      if (origin) {
        counts[origin] += 1;
      }
    }
    return counts;
  }, [runPartitions]);

  const hasPartitionFilters = originFilter !== 'all' || categoryFilter !== 'all';
  const armPartitionFilterResetFocus = useDismissFocusRestore({
    isVisible: hasPartitionFilters,
    returnFocusRef: partitionOriginAllRef,
    fallbackRef: partitionCategorySelectRef,
  });

  const handleOriginFilterChange = useCallback((next: PartitionOriginFilter) => {
    setHasInteractedWithPartitionFilters(true);
    setOriginFilter(next);
  }, []);

  const handleCategoryFilterChange = useCallback((next: string) => {
    setHasInteractedWithPartitionFilters(true);
    setCategoryFilter(next);
  }, []);

  const handleResetPartitionFilters = useCallback(() => {
    armPartitionFilterResetFocus();
    setHasInteractedWithPartitionFilters(true);
    setOriginFilter('all');
    setCategoryFilter('all');
  }, [armPartitionFilterResetFocus]);

  const filteredPartitions = useMemo(() => {
    if (!runPartitions) return [];
    if (!hasPartitionFilters) return runPartitions;
    return runPartitions.filter((p) => {
      if (originFilter === 'failed') {
        if (!isPartitionFailingOrRetrying(p)) return false;
      } else if (originFilter !== 'all') {
        if (normalizeFailureOrigin(p.failure_origin) !== originFilter) return false;
      }
      if (categoryFilter !== 'all') {
        if (getEffectiveErrorCategory(p) !== categoryFilter) return false;
      }
      return true;
    });
  }, [runPartitions, hasPartitionFilters, originFilter, categoryFilter]);

  const partitionSummary = useMemo(() => summarizeRunPartitions(runPartitions), [runPartitions]);

  const tableRollups = useMemo(
    () =>
      runPartitions
        ? buildStaticTableRollups(runPartitions, { runStatus, runFinishedAt })
        : EMPTY_STATIC_TABLE_ROLLUPS,
    [runPartitions, runStatus, runFinishedAt],
  );

  const filteredTableRollups = useMemo(
    () =>
      hasPartitionFilters
        ? buildStaticTableRollups(filteredPartitions, { runStatus, runFinishedAt })
        : tableRollups,
    [hasPartitionFilters, filteredPartitions, runStatus, runFinishedAt, tableRollups],
  );

  useEffect(() => {
    const handleBeforePrint = () => {
      flushSync(() => setIsPrinting(true));
    };
    const handleAfterPrint = () => {
      setIsPrinting(false);
    };
    window.addEventListener('beforeprint', handleBeforePrint);
    window.addEventListener('afterprint', handleAfterPrint);
    return () => {
      window.removeEventListener('beforeprint', handleBeforePrint);
      window.removeEventListener('afterprint', handleAfterPrint);
    };
  }, []);

  useEffect(() => {
    if (activeTab !== 'partitions' || !highlightedPartitionKey) return;
    const row = highlightedPartitionRowRef.current;
    if (!row) return;
    row.scrollIntoView?.({
      block: 'center',
      behavior: 'smooth',
    });
    row.focus({ preventScroll: true });
  }, [activeTab, highlightedPartitionKey]);

  const currentRunId = run?.id;
  const handleActiveTabChange = useCallback(
    (nextTab: 'partitions' | 'timeline' | 'logs' | 'post_job' | 'rejected' | 'privacy_report') => {
      setActiveTab(nextTab);
      if (nextTab !== 'partitions') {
        setHighlightedPartitionKey(null);
      }
    },
    [],
  );

  const handleToggleTable = useCallback((tableKey: string, currentlyExpanded: boolean) => {
    setToggledTables((prev) => ({ ...prev, [tableKey]: !currentlyExpanded }));
  }, []);

  const handleInspectPartitionFromTimeline = useCallback(
    (tableKey: string, partitionId: string) => {
      setPartitionsViewOverride('tables');
      setToggledTables((prev) => ({ ...prev, [tableKey]: true }));
      setHighlightedPartitionKey(`${tableKey}::${partitionId}`);
      setActiveTab('partitions');
      announce(`Jumped to partition ${partitionId} in ${tableKey}.`);
    },
    [announce],
  );

  const handleRetryTable = useCallback(
    (tableKey: string, partitionIds: string[]) => {
      if (!currentRunId || partitionIds.length === 0) return;
      setRetryError(null);
      setRetryingPartitionId(null);
      setRetryingTableKey(tableKey);
      setToggledTables((prev) => ({ ...prev, [tableKey]: true }));
      mutateRetryFailed(
        { runId: currentRunId, body: { partition_ids: partitionIds } },
        {
          onSuccess: () => {
            setRetryingTableKey(null);
            announce(`Retried failed partitions for ${tableKey} on run ${currentRunId}`);
          },
          onError: (err) => {
            setRetryingTableKey(null);
            setRetryError(errorMessage(err));
          },
        },
      );
    },
    [currentRunId, mutateRetryFailed, announce],
  );

  const handleRetryPartition = useCallback(
    (partitionId: string, tableKey?: string) => {
      if (!currentRunId) return;
      setRetryError(null);
      setRetryingTableKey(null);
      setRetryingPartitionId(partitionId);
      if (tableKey) {
        setToggledTables((prev) => ({ ...prev, [tableKey]: true }));
      }
      mutateRetryFailed(
        { runId: currentRunId, body: { partition_ids: [partitionId] } },
        {
          onSuccess: () => {
            setRetryingPartitionId(null);
            announce(`Retried partition ${partitionId} on run ${currentRunId}`);
          },
          onError: (err) => {
            setRetryingPartitionId(null);
            setRetryError(errorMessage(err));
          },
        },
      );
    },
    [currentRunId, mutateRetryFailed, announce],
  );

  const handleStartResetConfirm = useCallback((partitionRowId: string) => {
    setRetryError(null);
    setConfirmingResetPartitionId(partitionRowId);
  }, []);

  const handleCancelResetConfirm = useCallback(() => {
    setConfirmingResetPartitionId(null);
  }, []);

  const handleConfirmResetCheckpoint = useCallback(
    async (partitionRowId: string, partitionId: string) => {
      if (!currentRunId) return;
      setRetryError(null);
      setResettingPartitionId(partitionRowId);
      try {
        await mutateResetCheckpointAsync({ runId: currentRunId, partitionId: partitionRowId });
        setResettingPartitionId(null);
        setConfirmingResetPartitionId(null);
        announce(`Reset checkpoint for partition ${partitionId} to row 0`);
      } catch (err) {
        setResettingPartitionId(null);
        setRetryError(errorMessage(err));
        throw err;
      }
    },
    [currentRunId, mutateResetCheckpointAsync, announce],
  );

  const handlePrintPdf = useCallback(() => {
    flushSync(() => setIsPrinting(true));
    window.print();
  }, []);

  const runLoadingStatusNode = (
    <LoadingStatus active={runQuery.isLoading} as="p" className="text-sm text-slate-500">
      Loading run…
    </LoadingStatus>
  );

  if (runQuery.isLoading) {
    return <>{runLoadingStatusNode}</>;
  }
  if (runQuery.error || !run) {
    return (
      <>
        {runLoadingStatusNode}
        <QueryErrorBanner
          error={runQuery.error}
          title="Unable to load run details."
          fallback="Run not found."
          onRetry={() => void runQuery.refetch()}
          isRetrying={runQuery.isFetching}
        />
      </>
    );
  }

  const {
    completedCount: done,
    activeCount: activePartitions,
    failedCount: failedPartitionsCount,
    partitionRowsWritten,
  } = partitionSummary;
  const writtenRows = partitionRowsWritten > 0 ? partitionRowsWritten : run.rows_out;
  const canRetryStatus = run.status === 'failed' || run.status === 'running';
  const canRetryFailed = canRetryStatus && failedPartitionsCount > 0;
  const hasActiveStage = Boolean(run.stage_id?.trim());
  const retryDisabledReason = !hasActiveStage
    ? 'Cannot retry because this run has no active stage.'
    : !canExecute
      ? 'Retrying failed partitions requires the Operator or Admin role.'
      : undefined;
  const resetDisabledReason = !canExecute
    ? 'Resetting partition checkpoints requires the Operator or Admin role.'
    : undefined;
  const total = run.partitions.length;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const partitionsViewMode: 'tables' | 'flat' =
    partitionsViewOverride ?? (total >= 100 ? 'flat' : 'tables');
  const partitionFilterStatusMessage = !hasInteractedWithPartitionFilters
    ? null
    : filteredPartitions.length === 0
      ? '0 partitions match the active filters.'
      : partitionsViewMode === 'tables'
        ? `Showing ${filteredPartitions.length} of ${total} ${total === 1 ? 'partition' : 'partitions'} across ${filteredTableRollups.length} ${filteredTableRollups.length === 1 ? 'table' : 'tables'}.`
        : `Showing ${filteredPartitions.length} of ${total} ${total === 1 ? 'partition' : 'partitions'}.`;
  const report = reportQuery.data;
  const leakScanFailed = report?.leak_scan_passed === false;
  const isCopied = copiedId === run.id;
  const runLinkUrl = buildAbsoluteRouteUrl({
    screen: 'pipelines',
    params: { runId: run.id },
  });
  const isLinkCopied = copiedId === runLinkUrl;

  const rerunSelectedTables = getStrictSubsetSelectedTables(run);
  const parentPipeline = run.pipeline_id
    ? pipelines.find((p) => p.id === run.pipeline_id)
    : undefined;

  const handleRerun = () => {
    if (run.clear_only || !canExecute || !run.pipeline_id || rerun.isPending) return;
    setRerunError(null);
    const body: StartRunRequest = {};
    if (run.snapshot_id) {
      body.snapshot_id = run.snapshot_id;
    }
    if (rerunSelectedTables) {
      body.selected_tables = [...rerunSelectedTables];
    }
    rerun.mutate(
      {
        pipelineId: run.pipeline_id,
        body,
      },
      {
        onSuccess: (created) => {
          onRunStarted(created.id);
        },
        onError: (err) => {
          if (rerunSelectedTables && isUnknownSelectedTableError(err)) {
            if (parentPipeline) {
              onOpenRunOptions(parentPipeline, {
                initialSelectedTables: rerunSelectedTables,
                initialSnapshotId: run.snapshot_id ?? null,
              });
              return;
            }
          }
          setRerunError(errorMessage(err));
        },
      },
    );
  };

  const handleRetryClear = () => {
    if (!canExecute || !parentPipeline) return;
    onOpenClearDestination(parentPipeline, {
      initialSelectedTables: rerunSelectedTables ?? undefined,
    });
  };

  const handleRetryAllFailed = () => {
    if (!canExecute || !hasActiveStage || isRetryFailedPending) return;
    setRetryError(null);
    setRetryingPartitionId(null);
    setRetryingTableKey(null);
    const failedTableKeys = tableRollups
      .filter((t) => t.failedPartitions > 0)
      .map((t) => t.tableKey);
    if (failedTableKeys.length > 0) {
      setToggledTables((prev) => {
        const next = { ...prev };
        for (const key of failedTableKeys) next[key] = true;
        return next;
      });
    }
    mutateRetryFailed(
      { runId: run.id, body: {} },
      {
        onSuccess: () => {
          announce(`Retried failed partitions on run ${run.id}`);
        },
        onError: (err) => setRetryError(errorMessage(err)),
      },
    );
  };

  const handleDownloadLogs = (
    format: 'text' | 'jsonl',
    mode: RunLogMode,
    source: 'primary' | 'menu' = 'primary',
  ) => {
    if (downloadLogs.isPending) return;
    closeDownloadMenu();
    if (source === 'menu') {
      downloadMenuTriggerRef.current?.focus();
    }
    setDownloadError(null);
    downloadLogs.mutate(
      { runId: run.id, format, mode },
      {
        onSuccess: (file) => {
          const ext = format === 'jsonl' ? 'jsonl' : 'log';
          const modeTag = mode === 'diagnostic' ? '-diagnostic' : '';
          triggerBlobDownload(
            file.blob,
            file.filename ?? `unbak-run-${run.id.slice(0, 8)}${modeTag}.${ext}`,
            file.contentType ??
              (format === 'jsonl'
                ? 'application/x-ndjson; charset=utf-8'
                : 'text/plain; charset=utf-8'),
          );
          const tierLabel = mode === 'diagnostic' ? 'diagnostic' : 'redacted';
          announce(
            file.truncated
              ? `Downloaded ${tierLabel} logs for run ${run.id} (truncated to retention window)`
              : `Downloaded ${tierLabel} logs for run ${run.id}`,
          );
        },
        onError: (err) => setDownloadError(errorMessage(err)),
      },
    );
  };

  const postJobResults = run.post_job_results ?? [];
  const postJobFailedCount = postJobResults.filter((r) => r.status === 'failed').length;
  const postJobWarnedCount = postJobResults.filter((r) => r.status === 'warned').length;
  const rowsRejectedCount = run.rows_rejected ?? 0;
  const detailTabs: readonly TabItem<
    'partitions' | 'timeline' | 'logs' | 'post_job' | 'rejected' | 'privacy_report'
  >[] = [
    {
      id: 'partitions',
      label:
        tableRollups.length > 0
          ? `Tables (${tableRollups.length}) & Partitions (${total})`
          : `Tables & Partitions (${total})`,
    },
    { id: 'timeline', label: 'Timeline' },
    { id: 'logs', label: 'Job Log' },
    { id: 'post_job', label: `Post-Job Scripts (${postJobResults.length})` },
    { id: 'rejected', label: `Rejected Records (${formatNumber(rowsRejectedCount)})` },
    ...(committed ? [{ id: 'privacy_report' as const, label: 'Privacy Report' }] : []),
  ];
  const effectiveActiveTab =
    activeTab === 'privacy_report' && !committed ? 'partitions' : activeTab;

  return (
    <>
      {runLoadingStatusNode}
      <div className="space-y-4 print-run-report">
        <article
          aria-label={`Run ${run.id}`}
          className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-4 print:hidden"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <Activity className="h-4 w-4 text-indigo-600 shrink-0" aria-hidden="true" />
              <span className="font-mono text-sm font-semibold break-all sm:break-normal">
                {run.id}
              </span>
              <RunStatusBadge status={run.status} />
              {diagnosticEnabled && (
                <DetailPopover
                  heading={
                    diagnosticExpired ? 'Diagnostic logging expired' : 'Diagnostic logging enabled'
                  }
                  content={
                    run.diagnostic_reason
                      ? `Diagnostic logging reason: ${run.diagnostic_reason}`
                      : diagnosticExpired
                        ? 'Diagnostic logs expired after 24-hour retention window'
                        : 'Diagnostic logging enabled (24-hour TTL)'
                  }
                  ariaLabel={`Diagnostic logging details for run ${run.id}`}
                  triggerTestId="run-detail-diagnostic-badge"
                  resetKey={run.id}
                  triggerClassName={
                    diagnosticExpired
                      ? 'inline-flex items-center gap-1 rounded-full border border-amber-600 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-900 hover:bg-amber-100 cursor-pointer'
                      : 'inline-flex items-center gap-1 rounded-full border border-emerald-600 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-800 hover:bg-emerald-100 cursor-pointer'
                  }
                >
                  <ShieldCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
                  {diagnosticExpired ? 'Diagnostic Expired' : 'Diagnostic Enabled'}
                </DetailPopover>
              )}
              {run.clear_only && (
                <span
                  data-testid="run-detail-clear-badge"
                  className="inline-flex items-center rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-[11px] font-medium text-rose-700"
                >
                  Clear only
                </span>
              )}
              {(() => {
                const scopeLabel = formatRunTableScope(run);
                if (!scopeLabel) return null;
                const scopeContent = run.selected_tables?.length
                  ? run.selected_tables.join(', ')
                  : scopeLabel;
                return (
                  <DetailPopover
                    heading="Selective run"
                    content={scopeContent}
                    ariaLabel={`Selective run tables for run ${run.id}`}
                    triggerTestId="run-detail-scope-badge"
                    contentMonospace={Boolean(run.selected_tables?.length)}
                    resetKey={run.id}
                    triggerClassName="inline-flex items-center rounded-full border border-indigo-600 bg-indigo-50 px-2.5 py-0.5 text-[11px] font-medium text-indigo-800 hover:bg-indigo-100 cursor-pointer"
                  >
                    {scopeLabel}
                  </DetailPopover>
                );
              })()}
              <OutlinedButton onClick={() => onCopyId(run.id)} size="sm">
                {isCopied ? (
                  <>
                    <Check className="h-3 w-3 text-emerald-700" aria-hidden="true" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" aria-hidden="true" />
                    Copy Run ID
                  </>
                )}
              </OutlinedButton>
              <OutlinedButton
                tone={isLinkCopied ? 'primary' : 'neutral'}
                onClick={() => {
                  onCopyValue(runLinkUrl);
                  announce(`Copied link to run ${run.id}`);
                }}
                size="sm"
                className={`${isLinkCopied ? 'bg-indigo-50 text-indigo-800' : ''}`}
              >
                {isLinkCopied ? (
                  <>
                    <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                    Link copied
                  </>
                ) : (
                  <>
                    <LinkHorizontal className="h-3 w-3 shrink-0" aria-hidden="true" />
                    Copy link
                  </>
                )}
              </OutlinedButton>
              <div
                ref={downloadMenuContainerRef}
                className="relative inline-flex items-center gap-1"
              >
                <ActionButton
                  tone={diagnosticEnabled ? 'primary' : 'outlined'}
                  pending={downloadLogs.isPending}
                  pendingLabel="Downloading…"
                  preserveFocusWhenPending
                  onClick={() => handleDownloadLogs('text', 'redacted')}
                  icon={<Download className="h-3 w-3 shrink-0" aria-hidden="true" />}
                  size="sm"
                >
                  Download Logs
                </ActionButton>
                <ActionButton
                  ref={downloadMenuTriggerRef}
                  tone={diagnosticEnabled ? 'primary' : 'outlined'}
                  pending={downloadLogs.isPending}
                  preserveFocusWhenPending
                  aria-label="Download log options"
                  aria-haspopup="menu"
                  aria-expanded={downloadMenuOpen}
                  aria-controls={downloadMenuOpen ? downloadMenuId : undefined}
                  data-testid="download-logs-menu-btn"
                  onClick={handleDownloadMenuTriggerClick}
                  onKeyDown={handleDownloadMenuTriggerKeyDown}
                  icon={<ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                  iconOnly
                  size="sm"
                />
                {downloadMenuOpen && (
                  <div
                    ref={downloadMenuPanelRef}
                    id={downloadMenuId}
                    role="menu"
                    tabIndex={-1}
                    aria-label="Download run logs"
                    data-testid="download-logs-menu"
                    onKeyDown={handleDownloadMenuKeyDown}
                    className="absolute right-0 top-full z-30 mt-1.5 w-64 rounded-xl border border-slate-200 bg-white py-1.5 shadow-lg"
                  >
                    <div className="px-3 py-1 text-[11px] font-semibold text-slate-500">
                      Redacted (.log / .jsonl)
                    </div>
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="download-redacted-log-btn"
                      onClick={() => handleDownloadLogs('text', 'redacted', 'menu')}
                      className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-slate-800 hover:bg-slate-50 focus-ring-visible"
                    >
                      <span>Download redacted.log</span>
                      <span className="font-mono text-[11px] text-slate-400">.log</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="download-redacted-jsonl-btn"
                      onClick={() => handleDownloadLogs('jsonl', 'redacted', 'menu')}
                      className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-slate-800 hover:bg-slate-50 focus-ring-visible"
                    >
                      <span>Download redacted.jsonl</span>
                      <span className="font-mono text-[11px] text-slate-400">.jsonl</span>
                    </button>

                    {canDiagnosticLogs && diagnosticEnabled && (
                      <>
                        <div role="separator" className="my-1.5 border-t border-slate-200" />
                        <div className="flex items-center gap-1.5 px-3 py-1 text-[11px] font-semibold text-amber-900">
                          <ShieldCheck
                            className="h-3.5 w-3.5 shrink-0 text-amber-700"
                            aria-hidden="true"
                          />
                          <span>Diagnostic — Audited (.log / .jsonl)</span>
                        </div>
                        {diagnosticExpired ? (
                          <p
                            data-testid="download-diagnostic-expired-note"
                            className="px-3 py-1.5 text-[11px] text-slate-500"
                          >
                            Diagnostic logs expired after the 24h retention window.
                          </p>
                        ) : (
                          <>
                            <button
                              type="button"
                              role="menuitem"
                              data-testid="download-diagnostic-log-btn"
                              onClick={() => handleDownloadLogs('text', 'diagnostic', 'menu')}
                              className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-slate-800 hover:bg-amber-50/70 focus-ring-visible"
                            >
                              <span>Download diagnostic.log</span>
                              <span className="font-mono text-[11px] text-amber-700">.log</span>
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              data-testid="download-diagnostic-jsonl-btn"
                              onClick={() => handleDownloadLogs('jsonl', 'diagnostic', 'menu')}
                              className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-slate-800 hover:bg-amber-50/70 focus-ring-visible"
                            >
                              <span>Download diagnostic.jsonl</span>
                              <span className="font-mono text-[11px] text-amber-700">.jsonl</span>
                            </button>
                          </>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-xs text-slate-600 tabular-nums">
                Read mode <strong>{formatReadMode(run.read_mode)}</strong>
                {' · '}Duration{' '}
                <strong>
                  <RunDurationValue
                    startedAt={run.started_at}
                    finishedAt={run.finished_at}
                    active={runActive}
                  />
                </strong>
                <RunThroughputSummary
                  startedAt={run.started_at}
                  finishedAt={run.finished_at}
                  rowsOut={run.rows_out}
                  bytesWritten={run.bytes_written}
                  active={runActive}
                  fallback=" · —"
                />
                {run.commit_id && (
                  <>
                    {' '}
                    · commit <span className="font-mono">{run.commit_id}</span>
                  </>
                )}
              </span>
              {canRerunStatus &&
                (run.clear_only ? (
                  <ActionButton
                    tone="danger"
                    disabled={!canExecute || !run.pipeline_id || !parentPipeline}
                    disabledReason={
                      !run.pipeline_id || !parentPipeline
                        ? 'Cannot retry clearing because the parent pipeline was deleted.'
                        : !canExecute
                          ? 'Clearing destination tables requires the Operator or Admin role.'
                          : undefined
                    }
                    onClick={handleRetryClear}
                    icon={<Eraser className="h-3.5 w-3.5" aria-hidden="true" />}
                    data-testid="run-detail-retry-clear-btn"
                    size="sm"
                  >
                    {rerunSelectedTables
                      ? `Retry Clear Selected Tables (${rerunSelectedTables.length})`
                      : 'Retry Clear Destination'}
                  </ActionButton>
                ) : (
                  <ActionButton
                    tone={canRetryFailed ? 'outlined' : 'primary'}
                    disabled={!canExecute || !run.pipeline_id}
                    disabledReason={
                      !run.pipeline_id
                        ? 'Cannot re-run because the parent pipeline was deleted.'
                        : !canExecute
                          ? 'Re-running a pipeline requires the Operator or Admin role.'
                          : undefined
                    }
                    pending={rerun.isPending}
                    preserveFocusWhenPending
                    pendingLabel="Starting…"
                    onClick={handleRerun}
                    icon={<RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />}
                    size="sm"
                  >
                    {rerunSelectedTables
                      ? `Re-run Selected Tables (${rerunSelectedTables.length})`
                      : 'Re-run Pipeline'}
                  </ActionButton>
                ))}
              {canRetryFailed && (
                <ActionButton
                  tone="primary"
                  disabled={
                    !canExecute ||
                    !hasActiveStage ||
                    (isRetryFailedPending &&
                      (retryingPartitionId !== null || retryingTableKey !== null))
                  }
                  disabledReason={retryDisabledReason}
                  pending={
                    isRetryFailedPending &&
                    retryingPartitionId === null &&
                    retryingTableKey === null
                  }
                  preserveFocusWhenPending
                  pendingLabel="Retrying…"
                  onClick={handleRetryAllFailed}
                  icon={<RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
                >
                  Retry Failed Partitions ({failedPartitionsCount})
                </ActionButton>
              )}
            </div>
          </div>

          <LiveStatusRegion
            tone="warning"
            bannerTestId="run-detail-failure-reason"
            icon={
              <TriangleExclamationPoint
                className="mt-0.5 h-4 w-4 shrink-0 text-rose-700"
                aria-hidden="true"
              />
            }
            message={
              run.status === 'failed' && run.failure_reason
                ? `Run failed: ${run.failure_reason}`
                : null
            }
            className="rounded-lg border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-950"
          />

          <LiveStatusRegion
            tone="warning"
            icon={
              <TriangleExclamationPoint
                className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                aria-hidden="true"
              />
            }
            message={
              run.data_committed && run.status === 'failed'
                ? `Data snapshot committed — post-job SQL stage failed (${postJobFailedCount} ${postJobFailedCount === 1 ? 'script' : 'scripts'})`
                : null
            }
            className="rounded-lg border-amber-300 px-3.5 py-2.5 text-xs font-semibold text-amber-950"
          >
            {run.data_committed && run.status === 'failed' && (
              <p className="font-normal text-amber-900">
                Committed destination data was preserved and was not rolled back. Inspect the
                Post-Job Scripts tab for sanitized error details.
              </p>
            )}
          </LiveStatusRegion>

          <LiveStatusRegion
            tone="warning"
            icon={
              <TriangleExclamationPoint
                className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
                aria-hidden="true"
              />
            }
            message={
              run.data_committed && run.status === 'committed' && postJobWarnedCount > 0
                ? `Data snapshot committed with ${postJobWarnedCount} post-job script ${postJobWarnedCount === 1 ? 'warning' : 'warnings'} (warn & continue policy).`
                : null
            }
            className="rounded-lg bg-amber-50/80 px-3.5 py-2 text-xs font-normal text-amber-950"
          />

          <LiveStatusRegion
            tone="warning"
            icon={
              <TriangleExclamationPoint
                className="h-4 w-4 text-amber-600 shrink-0"
                aria-hidden="true"
              />
            }
            message={
              run.status === 'running' && failedPartitionsCount > 0
                ? `Partial recovery in progress: ${
                    activePartitions > 0
                      ? `${activePartitions} ${activePartitions === 1 ? 'partition is' : 'partitions are'} running and `
                      : ''
                  }${failedPartitionsCount} failed ${
                    failedPartitionsCount === 1 ? 'partition still needs' : 'partitions still need'
                  } retry. You can retry remaining failed partitions now.`
                : null
            }
            className="rounded-lg px-3.5 py-2 text-xs font-medium text-amber-900"
          />

          {(rerunError || retryError || downloadError) && (
            <div
              role="alert"
              className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
            >
              {retryError ?? rerunError ?? downloadError}
            </div>
          )}

          {(run.destination_targets?.length ?? 0) > 0 && (
            <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-slate-800">
                  Resolved destination targets (snapshotted at run start)
                </span>
                {run.destination_namespace_mode && (
                  <span className="rounded-full border border-slate-200 bg-white px-2 py-0.5 font-mono text-[10px] text-slate-600">
                    mode: {run.destination_namespace_mode}
                    {run.destination_table_prefix
                      ? ` · prefix: ${run.destination_table_prefix}`
                      : ''}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
                {run.destination_targets.map((target: RunDestinationTarget) => (
                  <span
                    key={`${target.source_schema}.${target.source_table}`}
                    className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-slate-700"
                  >
                    <span>
                      {target.source_schema
                        ? `${target.source_schema}.${target.source_table}`
                        : target.source_table}
                    </span>
                    <span className="text-slate-400" aria-hidden="true">
                      →
                    </span>
                    <span className="font-medium text-emerald-800">
                      {target.destination_namespace}.{target.destination_table}
                    </span>
                  </span>
                ))}
              </div>
            </div>
          )}

          {remediationSummary && (
            <section
              aria-label="Failure remediation guidance"
              data-testid="run-remediation-banner"
              data-tone={remediationSummary.tone}
              className={`rounded-xl border px-4 py-3 text-xs ${
                remediationSummary.tone === 'rose'
                  ? 'border-rose-200 bg-rose-50/90 text-rose-950'
                  : remediationSummary.tone === 'sky'
                    ? 'border-sky-200 bg-sky-50/90 text-sky-950'
                    : 'border-amber-200 bg-amber-50/90 text-amber-950'
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  {remediationSummary.tone === 'rose' ? (
                    <CircleExclamationPoint
                      className="mt-0.5 h-4 w-4 shrink-0 text-rose-600"
                      aria-hidden="true"
                    />
                  ) : remediationSummary.tone === 'sky' ? (
                    <Clock className="mt-0.5 h-4 w-4 shrink-0 text-sky-600" aria-hidden="true" />
                  ) : (
                    <TriangleExclamationPoint
                      className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
                      aria-hidden="true"
                    />
                  )}
                  <div className="min-w-0 space-y-1">
                    <div className="font-semibold text-sm leading-snug">
                      {remediationSummary.headline}
                    </div>
                    <p className="leading-relaxed opacity-90">
                      {remediationSummary.description}
                      {remediationSummary.rateLimitNextAttemptAt && (
                        <span className="ml-1.5 inline-flex items-center rounded-md bg-sky-100 px-1.5 py-0.5 font-semibold text-sky-900 tabular-nums">
                          <RetryCountdownLabel
                            nextAttemptAt={remediationSummary.rateLimitNextAttemptAt}
                            active={runActive}
                          />
                        </span>
                      )}
                    </p>
                    {remediationSummary.secondaryNote && (
                      <div className="text-[11px] font-medium opacity-80">
                        {remediationSummary.secondaryNote}
                      </div>
                    )}
                  </div>
                </div>
                {remediationSummary.remediationLink && onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate(remediationSummary.remediationLink!.route)}
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors focus-ring-visible ${
                      remediationSummary.tone === 'rose'
                        ? 'border-rose-600 bg-white text-rose-900 hover:bg-rose-100/60'
                        : remediationSummary.tone === 'sky'
                          ? 'border-sky-600 bg-white text-sky-900 hover:bg-sky-100/60'
                          : 'border-amber-600 bg-white text-amber-900 hover:bg-amber-100/60'
                    }`}
                  >
                    <span>{remediationSummary.remediationLink.bannerButtonLabel}</span>
                    <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  </button>
                )}
              </div>
            </section>
          )}

          <div>
            <div className="flex flex-wrap justify-between gap-2 text-xs text-slate-600 mb-1">
              <span className="font-semibold text-slate-800 tabular-nums">
                Partitions {done} / {total}
                {tableRollups.length > 0 && (
                  <>
                    {' · '}
                    {tableRollups.length} {tableRollups.length === 1 ? 'table' : 'tables'}
                  </>
                )}
              </span>
              <span className="tabular-nums">
                {formatNumber(run.rows_in)} rows in · {formatNumber(run.rows_out)} rows out
                {rowsRejectedCount > 0 && (
                  <>
                    {' · '}
                    <span className="font-medium text-amber-800">
                      {formatNumber(rowsRejectedCount)} rows rejected
                    </span>
                  </>
                )}{' '}
                · {formatBytes(run.bytes_written)}
                <RunThroughputSummary
                  startedAt={run.started_at}
                  finishedAt={run.finished_at}
                  rowsOut={run.rows_out}
                  bytesWritten={run.bytes_written}
                  active={runActive}
                />
              </span>
            </div>
            <ProgressBar
              value={pct}
              ariaLabel="Partitions completed"
              tone={progressToneForRun(run.status)}
            />
          </div>

          <Tabs
            tabs={detailTabs}
            activeTab={effectiveActiveTab}
            onTabChange={handleActiveTabChange}
            ariaLabel="Run details sections"
            className="space-y-3"
            tabListClassName="flex flex-wrap items-center gap-2 border-b border-slate-200 pb-2.5"
            renderPanel={(tabId) =>
              tabId === 'partitions' ? (
                <div className="space-y-2.5">
                  <LiveStatusRegion
                    message={partitionFilterStatusMessage}
                    tone="info"
                    variant="inline"
                    className="sr-only"
                  />
                  {total > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <div
                          role="group"
                          aria-label="Filter partitions by failure origin"
                          className="flex flex-wrap items-center gap-1"
                        >
                          {(
                            [
                              { value: 'all', label: 'All', count: partitionOriginCounts.all },
                              {
                                value: 'failed',
                                label: 'Failed',
                                count: partitionOriginCounts.failed,
                              },
                              {
                                value: 'source',
                                label: 'Source',
                                count: partitionOriginCounts.source,
                              },
                              { value: 'sink', label: 'Sink', count: partitionOriginCounts.sink },
                              {
                                value: 'policy',
                                label: 'Policy',
                                count: partitionOriginCounts.policy,
                              },
                              {
                                value: 'worker',
                                label: 'Worker',
                                count: partitionOriginCounts.worker,
                              },
                              ...(partitionOriginCounts.control_plane > 0
                                ? [
                                    {
                                      value: 'control_plane' as const,
                                      label: 'Control plane',
                                      count: partitionOriginCounts.control_plane,
                                    },
                                  ]
                                : []),
                            ] as const
                          ).map((chip) => {
                            const active = originFilter === chip.value;
                            return (
                              <button
                                key={chip.value}
                                ref={chip.value === 'all' ? partitionOriginAllRef : undefined}
                                type="button"
                                aria-pressed={active}
                                onClick={() => handleOriginFilterChange(chip.value)}
                                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-colors focus-ring-visible ${
                                  active
                                    ? 'border-primary bg-indigo-50 text-indigo-900'
                                    : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                                }`}
                              >
                                <span>{chip.label}</span>{' '}
                                <span className="tabular-nums opacity-75">({chip.count})</span>
                              </button>
                            );
                          })}
                        </div>
                        <label htmlFor={`partition-category-filter-${run.id}`} className="sr-only">
                          Error Category
                        </label>
                        <select
                          ref={partitionCategorySelectRef}
                          id={`partition-category-filter-${run.id}`}
                          aria-label="Error Category"
                          value={categoryFilter}
                          onChange={(e) => handleCategoryFilterChange(e.target.value)}
                          className="rounded-lg border border-outline bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:border-outline focus-ring-visible"
                        >
                          {ERROR_CATEGORY_FILTER_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                        {hasPartitionFilters && (
                          <button
                            type="button"
                            onClick={handleResetPartitionFilters}
                            className="rounded-md px-2 py-1 text-[11px] font-medium text-slate-600 hover:text-slate-900 underline underline-offset-2 focus-ring-visible"
                          >
                            Reset filters
                          </button>
                        )}
                      </div>
                      <div
                        role="group"
                        aria-label="Partitions view mode"
                        className="inline-flex rounded-lg border border-outline bg-surface-container-low p-0.5"
                      >
                        <button
                          type="button"
                          aria-pressed={partitionsViewMode === 'tables'}
                          onClick={() => setPartitionsViewOverride('tables')}
                          className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                            partitionsViewMode === 'tables'
                              ? 'bg-surface text-on-surface shadow-2xs'
                              : 'text-on-surface-variant hover:text-on-surface'
                          }`}
                        >
                          By table ({filteredTableRollups.length})
                        </button>
                        <button
                          type="button"
                          aria-pressed={partitionsViewMode === 'flat'}
                          onClick={() => setPartitionsViewOverride('flat')}
                          className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                            partitionsViewMode === 'flat'
                              ? 'bg-surface text-on-surface shadow-2xs'
                              : 'text-on-surface-variant hover:text-on-surface'
                          }`}
                        >
                          All partitions ({filteredPartitions.length})
                        </button>
                      </div>
                    </div>
                  )}
                  {hasPartitionFilters && filteredPartitions.length === 0 ? (
                    <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-4 py-6 text-center text-xs text-slate-600">
                      <p>No partitions match the current failure origin or category filters.</p>
                      <OutlinedButton
                        size="sm"
                        onClick={handleResetPartitionFilters}
                        className="mt-2"
                      >
                        Reset filters
                      </OutlinedButton>
                    </div>
                  ) : partitionsViewMode === 'flat' ? (
                    <RunPartitionsTable
                      key={run.id}
                      partitions={filteredPartitions}
                      runStatus={run.status}
                      runActive={runActive}
                      runFinishedAt={run.finished_at}
                      canExecute={canExecute}
                      hasActiveStage={hasActiveStage}
                      isRetryPending={isRetryFailedPending}
                      retryingPartitionId={retryingPartitionId}
                      retryDisabledReason={retryDisabledReason}
                      onRetryPartition={handleRetryPartition}
                      resolveRemediationLink={resolveRemediationLink}
                      onNavigate={onNavigate}
                      isResetPending={isResetCheckpointPending}
                      resettingPartitionId={resettingPartitionId}
                      confirmingResetPartitionId={confirmingResetPartitionId}
                      resetDisabledReason={resetDisabledReason}
                      fallbackOriginFocusRef={partitionOriginAllRef}
                      onStartResetConfirm={handleStartResetConfirm}
                      onCancelResetConfirm={handleCancelResetConfirm}
                      onConfirmResetCheckpoint={handleConfirmResetCheckpoint}
                    />
                  ) : (
                    <ScrollableRegion
                      ariaLabel="Run partitions table"
                      className="rounded-lg border border-slate-200"
                    >
                      <table aria-label="Run partitions" className="min-w-full text-left text-xs">
                        <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                          <tr>
                            <th scope="col" className="px-3 py-2">
                              Table
                            </th>
                            <th scope="col" className="px-3 py-2">
                              Status
                            </th>
                            <th scope="col" className="px-3 py-2">
                              Partitions
                            </th>
                            <th scope="col" className="px-3 py-2 text-right">
                              Rows / Bytes
                            </th>
                            <th scope="col" className="px-3 py-2 text-right">
                              Duration
                            </th>
                            <th scope="col" className="px-3 py-2 text-right">
                              Throughput
                            </th>
                            <th scope="col" className="px-3 py-2 text-right">
                              Actions
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200/80">
                          {filteredTableRollups.length === 0 ? (
                            <tr>
                              <td colSpan={7} className="px-3 py-4 text-center text-slate-500">
                                No partitions recorded for this run.
                              </td>
                            </tr>
                          ) : (
                            filteredTableRollups.map((table, tableIndex) => {
                              const isExpanded =
                                toggledTables[table.tableKey] ??
                                (table.failedPartitions > 0 ||
                                  table.leasedPartitions > 0 ||
                                  table.hasRetryingPartitions);
                              const detailsRowId = `${tableDetailsIdPrefix}-table-${tableIndex}-${table.tableKey.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
                              const isTableFailed = table.status === 'failed';
                              const tablePct =
                                table.totalPartitions > 0
                                  ? Math.round(
                                      (table.completedPartitions / table.totalPartitions) * 100,
                                    )
                                  : 0;
                              const tableFailedIds = table.failedPartitionIds;
                              const canRetryTable =
                                tableFailedIds.length > 0 &&
                                (run.status === 'failed' || run.status === 'running');
                              const barFillClass = isTableFailed
                                ? 'bg-rose-600'
                                : table.status === 'completed'
                                  ? 'bg-emerald-600'
                                  : table.status === 'stopped'
                                    ? 'bg-slate-500'
                                    : 'bg-indigo-600';
                              const barTrackClass = isTableFailed
                                ? 'bg-rose-100'
                                : table.status === 'stopped'
                                  ? 'bg-amber-100/60'
                                  : 'bg-slate-200';

                              return (
                                <Fragment key={table.tableKey}>
                                  <tr
                                    className={
                                      isTableFailed
                                        ? 'bg-rose-50/60 hover:bg-rose-50 transition-colors'
                                        : 'hover:bg-slate-50/80 transition-colors'
                                    }
                                  >
                                    <td className="px-3 py-2.5 whitespace-nowrap">
                                      <button
                                        type="button"
                                        aria-expanded={isExpanded}
                                        aria-controls={isExpanded ? detailsRowId : undefined}
                                        aria-label={
                                          isExpanded
                                            ? `Collapse ${table.tableKey}`
                                            : `Expand ${table.tableKey}`
                                        }
                                        onClick={() =>
                                          handleToggleTable(table.tableKey, isExpanded)
                                        }
                                        className="inline-flex items-center gap-2 font-mono font-semibold text-slate-900 hover:text-indigo-700"
                                      >
                                        {isExpanded ? (
                                          <ChevronDown
                                            className="h-3.5 w-3.5 text-slate-500 shrink-0"
                                            aria-hidden="true"
                                          />
                                        ) : (
                                          <ChevronRight
                                            className="h-3.5 w-3.5 text-slate-500 shrink-0"
                                            aria-hidden="true"
                                          />
                                        )}
                                        <span>{table.tableKey}</span>
                                      </button>
                                    </td>
                                    <td className="px-3 py-2.5 whitespace-nowrap">
                                      <TableRollupStatusBadge status={table.status} />
                                    </td>
                                    <td className="px-3 py-2.5 whitespace-nowrap">
                                      <div className="flex items-center gap-2">
                                        <div
                                          className={`w-16 h-1.5 rounded-full overflow-hidden ${barTrackClass}`}
                                          aria-hidden="true"
                                        >
                                          <div
                                            className={`h-full rounded-full ${barFillClass}`}
                                            style={{ width: `${tablePct}%` }}
                                          />
                                        </div>
                                        <span className="tabular-nums text-slate-700">
                                          {table.completedPartitions} / {table.totalPartitions}
                                        </span>
                                      </div>
                                    </td>
                                    <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                                      <div className="font-medium text-slate-900">
                                        {formatNumber(table.rowsOut)}
                                      </div>
                                      <div className="text-[11px] text-slate-500">
                                        {formatNumber(table.rowsIn)} in ·{' '}
                                        {formatBytes(table.bytesWritten)}
                                      </div>
                                    </td>
                                    <TableRollupDurationCell table={table} runActive={runActive} />
                                    <TableRollupThroughputCell
                                      table={table}
                                      runActive={runActive}
                                    />
                                    <td className="px-3 py-2.5 text-right whitespace-nowrap">
                                      {canRetryTable ? (
                                        <ActionButton
                                          tone="outlined-primary"
                                          disabled={
                                            !canExecute ||
                                            !hasActiveStage ||
                                            (isRetryFailedPending &&
                                              retryingTableKey !== table.tableKey)
                                          }
                                          disabledReason={retryDisabledReason}
                                          pending={
                                            isRetryFailedPending &&
                                            retryingTableKey === table.tableKey
                                          }
                                          pendingLabel="Retrying…"
                                          onClick={() =>
                                            handleRetryTable(table.tableKey, tableFailedIds)
                                          }
                                          aria-label={`Retry table ${table.tableKey}`}
                                          pendingAriaLabel={`Retrying… table ${table.tableKey}`}
                                          size="sm"
                                        >
                                          Retry table
                                        </ActionButton>
                                      ) : run.status === 'committed' ? (
                                        (() => {
                                          const parentPipeline = run.pipeline_id
                                            ? pipelines.find((p) => p.id === run.pipeline_id)
                                            : undefined;
                                          const refreshDisabledReason = !parentPipeline
                                            ? 'Cannot refresh because the parent pipeline was deleted.'
                                            : !canExecute
                                              ? 'Refreshing a table requires the Operator or Admin role.'
                                              : undefined;
                                          return (
                                            <ActionButton
                                              tone="outlined"
                                              disabled={!canExecute || !parentPipeline}
                                              disabledReason={refreshDisabledReason}
                                              onClick={() => {
                                                if (parentPipeline) {
                                                  onOpenRunOptions(parentPipeline, {
                                                    initialSelectedTables: [table.tableKey],
                                                  });
                                                }
                                              }}
                                              aria-label={`Refresh table ${table.tableKey}`}
                                              size="sm"
                                            >
                                              Refresh table
                                            </ActionButton>
                                          );
                                        })()
                                      ) : (
                                        <span className="text-slate-400">—</span>
                                      )}
                                    </td>
                                  </tr>
                                  {isExpanded && (
                                    <tr id={detailsRowId} className="bg-slate-50/70">
                                      <td colSpan={7} className="p-0">
                                        <div className="pl-8 pr-3 py-2.5 border-t border-slate-200/70">
                                          <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
                                            <table
                                              className="min-w-full text-left text-xs"
                                              aria-label={`Partitions for ${table.tableKey}`}
                                            >
                                              <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                                                <tr>
                                                  <th scope="col" className="px-3 py-2">
                                                    Partition
                                                  </th>
                                                  <th scope="col" className="px-3 py-2">
                                                    Status
                                                  </th>
                                                  <th scope="col" className="px-3 py-2">
                                                    Attempts
                                                  </th>
                                                  <th scope="col" className="px-3 py-2 text-right">
                                                    Duration
                                                  </th>
                                                  <th scope="col" className="px-3 py-2">
                                                    Lease owner
                                                  </th>
                                                  <th scope="col" className="px-3 py-2">
                                                    Checkpoint
                                                  </th>
                                                  <th scope="col" className="px-3 py-2">
                                                    Error detail
                                                  </th>
                                                  <th scope="col" className="px-3 py-2 text-right">
                                                    Rows out
                                                  </th>
                                                  <th scope="col" className="px-3 py-2 text-right">
                                                    Actions
                                                  </th>
                                                </tr>
                                              </thead>
                                              <tbody className="divide-y divide-slate-100">
                                                {table.partitions.map((p) => {
                                                  const display = getPartitionDisplayState(
                                                    p,
                                                    runActive,
                                                    canRetryStatus,
                                                  );
                                                  const isHighlighted =
                                                    highlightedPartitionKey ===
                                                    `${table.tableKey}::${p.partition_id}`;
                                                  const shortPartitionId = p.partition_id
                                                    ? formatShortHash(p.partition_id)
                                                    : '';
                                                  const isPartitionIdTruncated =
                                                    Boolean(p.partition_id) &&
                                                    shortPartitionId !== p.partition_id;
                                                  return (
                                                    <tr
                                                      key={p.id}
                                                      ref={
                                                        isHighlighted
                                                          ? highlightedPartitionRowRef
                                                          : undefined
                                                      }
                                                      tabIndex={isHighlighted ? -1 : undefined}
                                                      data-partition-id={p.partition_id}
                                                      data-highlighted={
                                                        isHighlighted ? 'true' : undefined
                                                      }
                                                      className={
                                                        isHighlighted
                                                          ? `${display.rowClassName} bg-primary-tint/70 ring-2 ring-inset ring-primary focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary`
                                                          : display.rowClassName
                                                      }
                                                    >
                                                      <td className="px-3 py-2 whitespace-nowrap">
                                                        {isPartitionIdTruncated ? (
                                                          <div>
                                                            <DetailPopover
                                                              heading="Partition ID"
                                                              content={p.partition_id}
                                                              ariaLabel={`Full partition ID for ${table.tableKey} (${shortPartitionId})`}
                                                              contentMonospace
                                                              resetKey={run.id}
                                                              triggerClassName="inline-flex items-center rounded-xs font-mono font-medium text-slate-900 hover:text-slate-700 underline decoration-dotted decoration-slate-400 underline-offset-2 cursor-pointer"
                                                            >
                                                              <code className="font-mono">
                                                                {shortPartitionId}
                                                              </code>
                                                            </DetailPopover>
                                                          </div>
                                                        ) : (
                                                          <div className="font-mono font-medium text-slate-900">
                                                            {p.partition_id || '—'}
                                                          </div>
                                                        )}
                                                        <div className="font-mono text-[11px] text-slate-500">
                                                          {p.table_schema}.{p.table_name}
                                                        </div>
                                                      </td>
                                                      <td className="px-3 py-2 whitespace-nowrap">
                                                        <PartitionStatusBadge
                                                          partition={p}
                                                          runActive={runActive}
                                                          display={display}
                                                        />
                                                      </td>
                                                      <td className="px-3 py-2 tabular-nums">
                                                        {p.attempts}/{p.max_attempts}
                                                      </td>
                                                      <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                                                        <PartitionDurationValue
                                                          startedAt={p.started_at}
                                                          finishedAt={
                                                            p.finished_at ?? run.finished_at
                                                          }
                                                          runActive={runActive}
                                                        />
                                                      </td>
                                                      <td className="px-3 py-2 font-mono">
                                                        {p.lease_owner ?? '—'}
                                                      </td>
                                                      <td className="px-3 py-2 min-w-[200px]">
                                                        <PartitionCheckpointCell
                                                          partition={p}
                                                          display={display}
                                                        />
                                                      </td>
                                                      <td
                                                        className={
                                                          p.error_detail
                                                            ? `px-3 py-2 ${display.errorDetailColorClass} wrap-break-word max-w-md`
                                                            : 'px-3 py-2 text-slate-500'
                                                        }
                                                      >
                                                        {p.error_detail ? (
                                                          <div className="font-mono">
                                                            {p.error_detail}
                                                          </div>
                                                        ) : (
                                                          '—'
                                                        )}
                                                        {(() => {
                                                          const inlineLink =
                                                            isPartitionFailingOrRetrying(p)
                                                              ? resolveRemediationLink(
                                                                  normalizeFailureOrigin(
                                                                    p.failure_origin,
                                                                  ),
                                                                )
                                                              : null;
                                                          if (!inlineLink || !onNavigate)
                                                            return null;
                                                          return (
                                                            <button
                                                              type="button"
                                                              onClick={() =>
                                                                onNavigate(inlineLink.route)
                                                              }
                                                              className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-indigo-700 hover:text-indigo-900 underline underline-offset-2 focus-ring-visible rounded"
                                                            >
                                                              <span>
                                                                {inlineLink.inlineLinkLabel}
                                                              </span>
                                                              <ExternalLink
                                                                className="h-3 w-3 shrink-0"
                                                                aria-hidden="true"
                                                              />
                                                            </button>
                                                          );
                                                        })()}
                                                      </td>
                                                      <td className="px-3 py-2 text-right tabular-nums">
                                                        {p.write_manifest
                                                          ? formatNumber(p.write_manifest.rows_out)
                                                          : (() => {
                                                              const cp = parsePartitionCheckpoint(
                                                                p.checkpoint,
                                                              );
                                                              return cp
                                                                ? formatNumber(cp.rowsProcessed)
                                                                : '—';
                                                            })()}
                                                      </td>
                                                      <td className="px-3 py-2 text-right whitespace-nowrap">
                                                        <PartitionRowActions
                                                          partition={p}
                                                          display={display}
                                                          canRetryStatus={canRetryStatus}
                                                          canExecute={canExecute}
                                                          hasActiveStage={hasActiveStage}
                                                          isRetryPending={isRetryFailedPending}
                                                          isRetryingThisPartition={
                                                            retryingPartitionId === p.partition_id
                                                          }
                                                          retryDisabledReason={retryDisabledReason}
                                                          onRetry={() =>
                                                            handleRetryPartition(
                                                              p.partition_id,
                                                              table.tableKey,
                                                            )
                                                          }
                                                          isResetPending={isResetCheckpointPending}
                                                          isResettingThisPartition={
                                                            resettingPartitionId === p.id
                                                          }
                                                          isConfirmingReset={
                                                            confirmingResetPartitionId === p.id
                                                          }
                                                          resetDisabledReason={resetDisabledReason}
                                                          fallbackOriginFocusRef={
                                                            partitionOriginAllRef
                                                          }
                                                          onStartResetConfirm={
                                                            handleStartResetConfirm
                                                          }
                                                          onCancelResetConfirm={
                                                            handleCancelResetConfirm
                                                          }
                                                          onConfirmResetCheckpoint={
                                                            handleConfirmResetCheckpoint
                                                          }
                                                        />
                                                      </td>
                                                    </tr>
                                                  );
                                                })}
                                              </tbody>
                                            </table>
                                          </div>
                                        </div>
                                      </td>
                                    </tr>
                                  )}
                                </Fragment>
                              );
                            })
                          )}
                        </tbody>
                      </table>
                    </ScrollableRegion>
                  )}
                </div>
              ) : tabId === 'timeline' ? (
                <LazyInlineSection
                  loader={RunTimelinePanel}
                  title="Unable to load Run Timeline."
                  loadingLabel="Loading run timeline…"
                  headingLevel="h4"
                >
                  <RunTimelinePanel
                    key={run.id}
                    run={run}
                    onInspectPartition={handleInspectPartitionFromTimeline}
                  />
                </LazyInlineSection>
              ) : tabId === 'logs' ? (
                <LazyInlineSection
                  loader={JobLogPanel}
                  title="Unable to load Job Logs."
                  loadingLabel="Loading job logs…"
                  headingLevel="h4"
                >
                  <JobLogPanel key={run.id} run={run} canViewDiagnosticLogs={canDiagnosticLogs} />
                </LazyInlineSection>
              ) : tabId === 'post_job' ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-slate-800">Data Commit Status:</span>
                      <span
                        className={`inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-semibold ${
                          run.data_committed
                            ? 'bg-emerald-100 text-emerald-900'
                            : 'bg-slate-200 text-slate-700'
                        }`}
                      >
                        {run.data_committed ? 'Committed (Preserved)' : 'Not Yet Committed'}
                      </span>
                    </div>
                    <span className="text-slate-600">
                      {postJobResults.length}{' '}
                      {postJobResults.length === 1 ? 'script recorded' : 'scripts recorded'}
                    </span>
                  </div>

                  {postJobResults.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50/50 px-4 py-6 text-center text-xs text-slate-600">
                      No post-job SQL scripts were executed for this run.
                    </div>
                  ) : (
                    <ScrollableRegion
                      ariaLabel="Post-job script executions table"
                      className="rounded-lg border border-slate-200"
                    >
                      <table
                        aria-label="Post-job script executions"
                        className="min-w-full text-left text-xs"
                      >
                        <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                          <tr>
                            <th scope="col" className="px-3 py-2">
                              Script Name
                            </th>
                            <th scope="col" className="px-3 py-2">
                              Destination
                            </th>
                            <th scope="col" className="px-3 py-2">
                              Status
                            </th>
                            <th scope="col" className="px-3 py-2 text-right">
                              Duration
                            </th>
                            <th scope="col" className="px-3 py-2">
                              Output / Error Summary
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {postJobResults.map((item) => (
                            <tr key={item.script_id} className="align-top">
                              <td className="px-3 py-2.5 font-medium text-slate-900">
                                <div>{item.script_name}</div>
                                <div className="mt-0.5 text-[11px] font-normal text-slate-500">
                                  Policy:{' '}
                                  {item.on_failure === 'fail_run' ? 'Fail run' : 'Warn & continue'}
                                </div>
                              </td>
                              <td className="px-3 py-2.5 text-slate-700">
                                {formatDestinationKind(item.destination_kind)}
                              </td>
                              <td className="px-3 py-2.5">
                                <PostJobScriptStatusBadge status={item.status} />
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono text-slate-700">
                                {item.duration_ms >= 1000
                                  ? `${(item.duration_ms / 1000).toFixed(1)}s`
                                  : `${item.duration_ms}ms`}
                              </td>
                              <td className="px-3 py-2.5 text-slate-700">
                                {item.error_summary ? (
                                  <span className="font-mono text-[11px] text-rose-700">
                                    {item.error_summary}
                                  </span>
                                ) : item.output_summary ? (
                                  <span>{item.output_summary}</span>
                                ) : (
                                  <span className="text-slate-400">—</span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </ScrollableRegion>
                  )}
                </div>
              ) : tabId === 'rejected' ? (
                <LazyInlineSection
                  loader={RunRejectedRecordsPanel}
                  title="Unable to load Rejected Records."
                  loadingLabel="Loading rejected records…"
                  headingLevel="h4"
                >
                  <RunRejectedRecordsPanel
                    run={run}
                    onConfigureDeadLetterPolicy={
                      onConfigureDeadLetterPolicy && run.pipeline_id
                        ? () => {
                            const targetPipelineId = run.pipeline_id;
                            if (targetPipelineId) onConfigureDeadLetterPolicy(targetPipelineId);
                          }
                        : undefined
                    }
                  />
                </LazyInlineSection>
              ) : (
                <LazyInlineSection
                  loader={RunPrivacyReportPanel}
                  title="Unable to load Privacy Report."
                  loadingLabel="Loading privacy report…"
                  headingLevel="h4"
                >
                  <RunPrivacyReportPanel
                    runId={run.id}
                    enabled={committed && effectiveActiveTab === 'privacy_report'}
                  />
                </LazyInlineSection>
              )
            }
          />

          {canExecute && isRunActive(run) && !run.data_committed && (
            <RunAbortControls
              key={run.id}
              runId={run.id}
              completedPartitions={done}
              totalPartitions={total}
              activePartitions={activePartitions}
              writtenRows={writtenRows}
            />
          )}
        </article>

        {committed && (
          <section
            aria-labelledby="compliance-heading"
            className={`print-compliance-section rounded-xl border bg-white p-4 sm:p-5 shadow-xs space-y-3 ${
              leakScanFailed ? 'print-compliance-failed border-rose-300' : 'border-emerald-200'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3
                id="compliance-heading"
                className="flex items-center gap-2 text-sm font-semibold text-slate-900"
              >
                {leakScanFailed ? (
                  <ShieldExclamationPoint className="h-4 w-4 text-rose-600" aria-hidden="true" />
                ) : (
                  <FileCheck className="h-4 w-4 text-emerald-600" aria-hidden="true" />
                )}
                Compliance report
              </h3>
              {report && (
                <div className="flex flex-wrap items-center gap-2 print:hidden">
                  <OutlinedButton
                    onClick={() =>
                      triggerBlobDownload(
                        formatComplianceReportCsv(report),
                        `compliance-report-${run.id.slice(0, 8)}.csv`,
                        'text/csv; charset=utf-8',
                      )
                    }
                    size="sm"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    Export CSV
                  </OutlinedButton>
                  <OutlinedButton
                    onClick={() =>
                      triggerBlobDownload(
                        formatComplianceReportJson(report),
                        `compliance-report-${run.id.slice(0, 8)}.json`,
                        'application/json; charset=utf-8',
                      )
                    }
                    size="sm"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    Export JSON
                  </OutlinedButton>
                  <OutlinedButton onClick={handlePrintPdf} size="sm">
                    <Printer className="h-3.5 w-3.5" aria-hidden="true" />
                    Print PDF
                  </OutlinedButton>
                </div>
              )}
            </div>
            <AsyncSection
              isLoading={reportQuery.isLoading}
              error={reportQuery.error}
              isEmpty={!report}
              onRetry={() => void reportQuery.refetch()}
              isRetrying={reportQuery.isFetching}
              loadingLabel="Loading compliance report…"
              loadingVariant="compact"
              loadingCount={3}
              loadingClassName="py-2"
              errorTitle="Unable to load compliance report."
              empty={
                <EmptyState
                  compact
                  icon={<FileCheck className="h-4 w-4" />}
                  title="No compliance report available"
                  description="No compliance report was returned for this committed run."
                />
              }
            >
              {report && (
                <>
                  <p className="hidden print:block text-xs font-mono text-slate-600">
                    Run {run.id} · Policy version {report.policy_version_id} · Generated{' '}
                    {formatTimestamp(report.created_at)}
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-slate-700">
                    {leakScanFailed ? (
                      <div
                        role="alert"
                        className="flex items-center gap-1.5 rounded-lg border border-rose-300 bg-rose-50 px-2.5 py-1.5 font-medium text-rose-900"
                      >
                        <ShieldExclamationPoint
                          className="h-3.5 w-3.5 shrink-0 text-rose-600"
                          aria-hidden="true"
                        />
                        Canary leak scan: <strong>FAILED</strong>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <ShieldCheck
                          className="h-3.5 w-3.5 shrink-0 text-emerald-600"
                          aria-hidden="true"
                        />
                        Canary leak scan: <strong>passed</strong>
                      </div>
                    )}
                    <div>
                      Fuzzy pages measured: <strong>{report.fuzzy_pages_measured}</strong>
                    </div>
                    <div>
                      Rows: <strong>{formatNumber(report.rows_in)}</strong> in →{' '}
                      <strong>{formatNumber(report.rows_out)}</strong> out
                      {(report.rows_rejected ?? 0) > 0 && (
                        <>
                          {' · '}
                          <strong className="text-amber-800">
                            {formatNumber(report.rows_rejected ?? 0)} rejected
                          </strong>
                        </>
                      )}
                    </div>
                    <div className="font-mono">
                      Report hash {formatShortHash(report.report_hash)}
                    </div>
                    {((report.rows_rejected ?? 0) > 0 ||
                      (report.dead_letter_artifacts?.length ?? 0) > 0) && (
                      <div className="sm:col-span-2 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2 font-medium text-amber-900">
                          <TriangleExclamationPoint
                            className="h-3.5 w-3.5 shrink-0 text-amber-700"
                            aria-hidden="true"
                          />
                          <span>
                            Dead-letter quarantine: {formatNumber(report.rows_rejected ?? 0)} rows
                            rejected
                          </span>
                        </div>
                        {Object.keys(report.rejection_reasons ?? {}).length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {Object.entries(report.rejection_reasons ?? {}).map(
                              ([reason, count]) => {
                                const formattedReason = formatRejectionReason(reason);
                                return (
                                  <span
                                    key={reason}
                                    className="rounded bg-white border border-amber-200 px-2 py-0.5 text-[11px] text-amber-900"
                                  >
                                    {formattedReason !== reason ? (
                                      <DetailPopover
                                        heading="Raw rejection reason"
                                        content={reason}
                                        ariaLabel={`Raw rejection reason code for ${formattedReason}`}
                                        contentMonospace
                                        triggerClassName="inline-flex items-center rounded px-0.5 text-left text-amber-900 underline decoration-dotted underline-offset-2 hover:bg-amber-100/70 cursor-pointer"
                                      >
                                        {formattedReason}
                                      </DetailPopover>
                                    ) : (
                                      formattedReason
                                    )}
                                    : <strong>{formatNumber(count)}</strong>
                                  </span>
                                );
                              },
                            )}
                          </div>
                        )}
                        {(report.dead_letter_artifacts?.length ?? 0) > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {(report.dead_letter_artifacts ?? []).map((artifact) => (
                              <span
                                key={artifact.uri}
                                className="rounded bg-white border border-amber-200 px-2 py-0.5 font-mono text-[11px] text-slate-800 break-all"
                              >
                                {artifact.uri} ({formatNumber(artifact.row_count)} rows
                                {artifact.key_id
                                  ? `, ${artifact.key_id}${
                                      artifact.key_version !== null &&
                                      artifact.key_version !== undefined
                                        ? ` v${artifact.key_version}`
                                        : ''
                                    }`
                                  : ''}
                                )
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    <div className="sm:col-span-2 flex flex-wrap items-center gap-2">
                      <KeyRound className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                      Key versions:{' '}
                      {Object.entries(report.key_versions).map(([k, v]) => (
                        <span key={k} className="rounded bg-slate-100 px-1.5 py-0.5 font-mono">
                          {k} v{v}
                        </span>
                      ))}
                      {Object.keys(report.key_versions).length === 0 && '—'}
                    </div>
                    {Object.keys(report.row_rule_hits).length > 0 && (
                      <div className="sm:col-span-2">
                        Row-rule hits:{' '}
                        {Object.entries(report.row_rule_hits)
                          .map(([rule, hits]) => `${rule}: ${formatNumber(hits)}`)
                          .join(' · ')}
                      </div>
                    )}
                  </div>
                  <ComplianceColumnSummaryTable
                    columns={report.column_summary}
                    isPrinting={isPrinting}
                  />
                </>
              )}
            </AsyncSection>
          </section>
        )}

        {committed && (
          <section
            aria-labelledby="lineage-heading"
            className="print-lineage-section rounded-xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 id="lineage-heading" className="text-sm font-semibold text-slate-900">
                Column lineage
              </h3>
              {lineageQuery.data && lineageQuery.data.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 print:hidden">
                  <OutlinedButton
                    onClick={() =>
                      triggerBlobDownload(
                        formatLineageCsv(lineageQuery.data),
                        `column-lineage-${run.id.slice(0, 8)}.csv`,
                        'text/csv; charset=utf-8',
                      )
                    }
                    size="sm"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    Export CSV
                  </OutlinedButton>
                  <OutlinedButton
                    onClick={() =>
                      triggerBlobDownload(
                        formatLineageJson(lineageQuery.data),
                        `column-lineage-${run.id.slice(0, 8)}.json`,
                        'application/json; charset=utf-8',
                      )
                    }
                    size="sm"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    Export JSON
                  </OutlinedButton>
                </div>
              )}
            </div>
            <AsyncSection
              isLoading={lineageQuery.isLoading}
              error={lineageQuery.error}
              isEmpty={(lineageQuery.data?.length ?? 0) === 0}
              onRetry={() => void lineageQuery.refetch()}
              isRetrying={lineageQuery.isFetching}
              loadingLabel="Loading column lineage…"
              loadingVariant="compact"
              loadingCount={3}
              loadingClassName="py-2"
              errorTitle="Unable to load column lineage."
              empty={
                <EmptyState
                  compact
                  title="No column lineage recorded"
                  description="No column-level lineage entries were recorded for this committed run."
                />
              }
            >
              <ColumnLineageList entries={lineageQuery.data ?? []} isPrinting={isPrinting} />
            </AsyncSection>
          </section>
        )}
      </div>
    </>
  );
}
