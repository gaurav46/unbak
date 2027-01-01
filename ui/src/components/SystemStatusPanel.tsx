import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CircleCheck,
  CircleExclamationPoint,
  CloudOff,
  Copy,
  Database,
  LoaderCircle,
  RefreshCw,
  Search,
  Server,
  Terminal,
  TriangleExclamationPoint,
} from 'lucide-react';
import { useSystemStatus, useSystemWorkers } from '../api/hooks';
import type { WorkerHealthStatus } from '../api/types';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { formatTimestamp } from '../lib/format';
import type { AppRoute } from '../lib/router';
import { deriveSystemStatusDisplay, statusBadgeClasses } from '../lib/systemStatusDisplay';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { refreshLiveClock, useLiveClock } from '../lib/useLiveClock';
import {
  DEFAULT_REMEDIATION_ALLOWED_BACKUP_DIR,
  DEFAULT_REMEDIATION_KEK_FILE,
  buildWorkerRemediationCommand,
  validateWorkerPath,
} from '../lib/workerCommand';
import { formatWorkerMemoryLimitsCompact } from '../lib/workerMemory';
import {
  DEFAULT_ZONE_FILTER_VALUE,
  collectKnownZones,
  formatWorkerZoneLabel,
  normalizeWorkerZoneOrNull,
  summarizeWorkerZones,
  validateWorkerZone,
} from '../lib/workerZone';
import { FormField, OutlinedButton, Select, TextInput, Heading } from './FormControls';
import { LoadingStatus } from './LiveStatusRegion';
import { QueryErrorBanner } from './QueryErrorBanner';
import { ScrollableRegion } from './ScrollableRegion';
import {
  formatWorkerActivity,
  formatWorkerLastSeen,
  formatWorkerUptime,
  workerHealthBadgeMeta,
} from './WorkerFleetStatus';

const WORKER_FILTER_ANNOUNCE_DEBOUNCE_MS = 300;

export interface SystemStatusPanelProps {
  onNavigate?: (route: AppRoute) => boolean | void;
}

/**
 * Full System Status tab inside `SecurityAuditScreen` showing Control Plane service health,
 * a filterable table of passively tracked `unbak-worker` instances, and offline remediation steps.
 */
export function SystemStatusPanel({ onNavigate }: SystemStatusPanelProps = {}) {
  const announce = useLiveAnnounce();
  const [searchQuery, setSearchQuery] = useState('');
  const [zoneFilter, setZoneFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<WorkerHealthStatus | 'all'>('all');
  const [remediationZone, setRemediationZone] = useState('');
  const [kekFile, setKekFile] = useState(DEFAULT_REMEDIATION_KEK_FILE);
  const [allowedBackupDir, setAllowedBackupDir] = useState(DEFAULT_REMEDIATION_ALLOWED_BACKUP_DIR);
  const [copiedInlineZoneKey, setCopiedInlineZoneKey] = useState<string | null>(null);
  const pendingFilterAnnouncementRef = useRef<'search' | 'select' | null>(null);
  const lastAnnouncedRemediationKeysRef = useRef<string>('');
  const {
    status: copyCommandStatus,
    copy: copyCommand,
    reset: resetCopyCommand,
  } = useCopyFeedback({
    allowExecCommandFallback: true,
    resetStatusOnTimeout: true,
    onSuccess: () => announce('Worker start command copied to clipboard.'),
    onError: () => announce('Failed to copy worker start command to clipboard.'),
  });
  const {
    status: inlineCopyStatus,
    copy: copyInlineCommand,
    reset: resetInlineCopy,
  } = useCopyFeedback({
    allowExecCommandFallback: true,
    resetStatusOnTimeout: true,
    onSuccess: () => announce('Zone worker start command copied to clipboard.'),
    onError: () => announce('Failed to copy zone worker start command to clipboard.'),
  });

  const systemStatusQuery = useSystemStatus({ active: true });
  const workersQuery = useSystemWorkers({ active: true });

  const hasStatusError = systemStatusQuery.isError;
  const hasWorkersError = workersQuery.isError;
  const hasError = hasStatusError || hasWorkersError;
  const isWorkersOnlyError = hasWorkersError && !hasStatusError;
  const isWorkerAgingPaused = hasWorkersError;
  const isStatusAgingPaused = hasStatusError;
  const remediationZoneValidation = validateWorkerZone(remediationZone);
  const kekFileValidation = validateWorkerPath(kekFile, 'KEK file path');
  const allowedBackupDirValidation = validateWorkerPath(
    allowedBackupDir,
    'Allowed backup directory',
  );
  const canCopyRemediationCommand =
    remediationZoneValidation.ok && kekFileValidation.ok && allowedBackupDirValidation.ok;
  const remediationCommand = canCopyRemediationCommand
    ? buildWorkerRemediationCommand({
        zone: remediationZoneValidation.value,
        kekFile: kekFileValidation.value,
        allowedBackupDir: allowedBackupDirValidation.value,
      })
    : null;

  const liveNowMs = useLiveClock(!isWorkerAgingPaused || !isStatusAgingPaused, 5_000);
  const nowMs = liveNowMs ?? 0;

  const status = systemStatusQuery.data;
  const workers = useMemo(() => workersQuery.data ?? [], [workersQuery.data]);
  const display = deriveSystemStatusDisplay({
    status,
    isLoading: systemStatusQuery.isLoading,
    isError: systemStatusQuery.isError,
    workersError: workersQuery.isError,
  });

  const statusEffectiveNowMs = isStatusAgingPaused
    ? systemStatusQuery.dataUpdatedAt || nowMs
    : Math.max(nowMs, systemStatusQuery.dataUpdatedAt);
  const workerEffectiveNowMs = isWorkerAgingPaused
    ? workersQuery.dataUpdatedAt || nowMs
    : Math.max(nowMs, workersQuery.dataUpdatedAt);

  const knownZones = useMemo(() => collectKnownZones(workers), [workers]);
  const zoneSummaries = useMemo(() => summarizeWorkerZones(workers), [workers]);

  const inlineRemediationZones = useMemo(() => {
    if (display.fleet.activeCount === 0) return [];
    if (zoneFilter !== 'all') {
      const selected = zoneSummaries.find((summary) => summary.key === zoneFilter);
      return selected && selected.onlineCount === 0 ? [selected] : [];
    }
    return zoneSummaries.filter((summary) => summary.zone !== null && summary.onlineCount === 0);
  }, [display.fleet.activeCount, zoneFilter, zoneSummaries]);

  const filteredWorkers = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return workers.filter((worker) => {
      if (statusFilter !== 'all' && worker.status !== statusFilter) {
        return false;
      }
      if (zoneFilter === DEFAULT_ZONE_FILTER_VALUE) {
        if (normalizeWorkerZoneOrNull(worker.zone) !== null) {
          return false;
        }
      } else if (zoneFilter !== 'all') {
        if (normalizeWorkerZoneOrNull(worker.zone) !== zoneFilter) {
          return false;
        }
      }
      if (needle) {
        const activity = formatWorkerActivity(worker).toLowerCase();
        const zoneLabel = formatWorkerZoneLabel(worker.zone).toLowerCase();
        return (
          worker.worker_id.toLowerCase().includes(needle) ||
          zoneLabel.includes(needle) ||
          activity.includes(needle) ||
          (worker.active_job_id?.toLowerCase().includes(needle) ?? false)
        );
      }
      return true;
    });
  }, [workers, searchQuery, statusFilter, zoneFilter]);

  useEffect(() => {
    const source = pendingFilterAnnouncementRef.current;
    if (!source || workersQuery.isLoading) return;

    const announceFilterResult = () => {
      pendingFilterAnnouncementRef.current = null;
      if (workers.length === 0) {
        announce('No workers have polled this server yet');
        return;
      }
      if (filteredWorkers.length === 0) {
        announce('No workers match the current filter');
        return;
      }
      announce(
        `Showing ${filteredWorkers.length} of ${workers.length} ${workers.length === 1 ? 'worker' : 'workers'}`,
      );
    };

    if (source === 'select') {
      announceFilterResult();
      return;
    }

    const timer = window.setTimeout(announceFilterResult, WORKER_FILTER_ANNOUNCE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [
    announce,
    filteredWorkers.length,
    searchQuery,
    statusFilter,
    zoneFilter,
    workers.length,
    workersQuery.isLoading,
  ]);

  useEffect(() => {
    const sortedKeys = inlineRemediationZones
      .map((summary) => summary.key)
      .sort()
      .join(',');
    if (sortedKeys === lastAnnouncedRemediationKeysRef.current) {
      return;
    }
    lastAnnouncedRemediationKeysRef.current = sortedKeys;
    if (inlineRemediationZones.length === 0) {
      return;
    }
    if (inlineRemediationZones.length === 1) {
      const [onlyZone] = inlineRemediationZones;
      if (onlyZone) {
        announce(
          `No online workers in zone ${onlyZone.label}. Queued jobs will wait until a worker joins.`,
        );
      }
      return;
    }
    const labels = inlineRemediationZones.map((summary) => summary.label).join(', ');
    announce(`No online workers in zones ${labels}. Queued jobs will wait until a worker joins.`);
  }, [announce, inlineRemediationZones]);

  const handleRefresh = () => {
    refreshLiveClock(5_000);
    void systemStatusQuery.refetch();
    void workersQuery.refetch();
  };

  const isRetrying = systemStatusQuery.isFetching || workersQuery.isFetching;

  const fleetDetailText = systemStatusQuery.isError
    ? 'Retry to refresh tracked workers'
    : !status
      ? 'Waiting for control-plane status response'
      : status.last_worker_seen_at
        ? `Last heartbeat ${formatWorkerLastSeen(status.last_worker_seen_at, statusEffectiveNowMs)}${
            isStatusAgingPaused ? ' (stale)' : ''
          }`
        : 'No worker heartbeats recorded yet';

  return (
    <div className="space-y-6" data-testid="system-status-panel">
      {hasError && (
        <QueryErrorBanner
          error={systemStatusQuery.error ?? workersQuery.error}
          onRetry={handleRefresh}
          isRetrying={isRetrying}
          title={isWorkersOnlyError ? 'Unable to load worker list' : 'Unable to load system status'}
        />
      )}

      {/* Control Plane Services */}
      <section aria-labelledby="control-plane-services-heading" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <Heading level="section" id="control-plane-services-heading">
              Control Plane Services
            </Heading>
            <p className="text-xs text-on-surface-variant">
              Live status of control-plane API, metadata storage, and passively tracked worker
              fleet.
            </p>
          </div>
          <OutlinedButton onClick={handleRefresh} pending={isRetrying}>
            <RefreshCw
              className={`h-3.5 w-3.5 ${isRetrying ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            Refresh
          </OutlinedButton>
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-on-surface-variant">Control Plane API</span>
              <span
                data-testid="system-status-api-badge"
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${statusBadgeClasses(display.api.tone)}`}
              >
                {display.api.tone === 'healthy' ? (
                  <CircleCheck className="h-3 w-3" aria-hidden="true" />
                ) : display.api.tone === 'error' ? (
                  <CircleExclamationPoint className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" />
                )}
                {display.api.label}
              </span>
            </div>
            <p className="mt-2 text-sm font-semibold text-on-surface">{display.api.title}</p>
            <p className="mt-0.5 text-xs text-on-surface-variant">{display.api.description}</p>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-on-surface-variant">Metadata Storage</span>
              <span
                data-testid="system-status-storage-badge"
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${statusBadgeClasses(display.storage.tone)}`}
              >
                {display.storage.badgeLabel === 'Checking…' ? (
                  <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" />
                ) : (
                  <Database className="h-3 w-3" aria-hidden="true" />
                )}
                {display.storage.badgeLabel}
              </span>
            </div>
            <p className="mt-2 text-sm font-semibold text-on-surface">{display.storage.title}</p>
            <p className="mt-0.5 text-xs text-on-surface-variant">{display.storage.description}</p>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-on-surface-variant">Worker Fleet</span>
              <span
                data-testid="system-status-fleet-badge"
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${statusBadgeClasses(display.fleet.tone)}`}
              >
                {display.fleet.tone === 'healthy' ? (
                  <CircleCheck className="h-3 w-3" aria-hidden="true" />
                ) : display.fleet.tone === 'neutral' ? (
                  display.fleet.label === 'Checking…' ? (
                    <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" />
                  ) : (
                    <CircleExclamationPoint className="h-3 w-3" aria-hidden="true" />
                  )
                ) : (
                  <TriangleExclamationPoint className="h-3 w-3" aria-hidden="true" />
                )}
                {display.fleet.label}
              </span>
            </div>
            <p className="mt-2 text-sm font-semibold tabular-nums text-on-surface">
              {display.fleet.summary}
            </p>
            <p className="mt-0.5 text-xs text-on-surface-variant">{fleetDetailText}</p>
          </div>
        </div>
      </section>

      {/* Offline Remediation Guidance */}
      {status && !hasStatusError && display.fleet.activeCount === 0 && (
        <section
          aria-labelledby="worker-remediation-heading"
          data-testid="worker-offline-remediation"
          className="space-y-3 rounded-xl border border-amber-300 bg-amber-50/80 p-4 text-xs text-amber-950"
        >
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-amber-200/80 bg-amber-100 text-amber-800">
              <Terminal className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              <h3 id="worker-remediation-heading" className="text-sm font-semibold">
                No active unbak-worker instances online
              </h3>
              <p className="leading-relaxed text-amber-900">
                Connection probes, snapshot discovery scans, and pipeline runs require at least one
                running <code className="font-mono font-semibold">unbak-worker</code> polling this
                control plane. Start a worker with a platform admin or worker service account token
                (<code className="font-mono font-semibold">worker:execute</code>) from{' '}
                {onNavigate ? (
                  <button
                    type="button"
                    onClick={() => onNavigate({ screen: 'account', params: {} })}
                    className="font-medium text-primary underline underline-offset-2 hover:text-primary/80"
                  >
                    Account Settings
                  </button>
                ) : (
                  <span className="font-semibold">Account Settings</span>
                )}{' '}
                and it will register automatically on its first poll:
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <FormField
              label="Worker zone (optional)"
              labelClassName="mb-1 text-amber-950"
              hint={
                remediationZone.trim()
                  ? 'Included as --zone for strict zone routing.'
                  : 'Empty: registers as an unzoned default worker.'
              }
              hintClassName="text-amber-900"
              error={remediationZoneValidation.ok ? null : remediationZoneValidation.error}
              errorLive="polite"
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  type="text"
                  value={remediationZone}
                  placeholder="e.g. us-east-vpc"
                  onChange={(e) => {
                    setRemediationZone(e.target.value);
                    if (copyCommandStatus !== 'idle') {
                      resetCopyCommand();
                    }
                  }}
                  className={`w-full rounded-lg bg-white px-3 py-1.5 font-mono text-xs ${
                    remediationZoneValidation.ok ? 'border-amber-600' : 'border-rose-600'
                  }`}
                />
              )}
            </FormField>

            <FormField
              label="KEK file path"
              labelClassName="mb-1 text-amber-950"
              hint={
                kekFile.trim()
                  ? 'Included as --kek-file for secret-backed probes. Clear to omit if UNBAK_KEK_FILE is set.'
                  : 'Empty: omits --kek-file. Secret-backed probes stay disabled unless UNBAK_KEK_FILE is set.'
              }
              hintClassName="text-amber-900"
              error={kekFileValidation.ok ? null : kekFileValidation.error}
              errorLive="polite"
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  type="text"
                  value={kekFile}
                  placeholder={DEFAULT_REMEDIATION_KEK_FILE}
                  onChange={(e) => {
                    setKekFile(e.target.value);
                    if (copyCommandStatus !== 'idle') {
                      resetCopyCommand();
                    }
                  }}
                  className={`w-full rounded-lg bg-white px-3 py-1.5 font-mono text-xs ${
                    kekFileValidation.ok ? 'border-amber-600' : 'border-rose-600'
                  }`}
                />
              )}
            </FormField>

            <FormField
              label="Allowed backup directory"
              labelClassName="mb-1 text-amber-950"
              hint={
                allowedBackupDir.trim()
                  ? 'Included as --allowed-backup-dir for local .bak discovery and local Iceberg probes.'
                  : 'Empty: omits --allowed-backup-dir. Local .bak discovery and local Iceberg probes fail closed.'
              }
              hintClassName="text-amber-900"
              error={allowedBackupDirValidation.ok ? null : allowedBackupDirValidation.error}
              errorLive="polite"
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  type="text"
                  value={allowedBackupDir}
                  placeholder={DEFAULT_REMEDIATION_ALLOWED_BACKUP_DIR}
                  onChange={(e) => {
                    setAllowedBackupDir(e.target.value);
                    if (copyCommandStatus !== 'idle') {
                      resetCopyCommand();
                    }
                  }}
                  className={`w-full rounded-lg bg-white px-3 py-1.5 font-mono text-xs ${
                    allowedBackupDirValidation.ok ? 'border-amber-600' : 'border-rose-600'
                  }`}
                />
              )}
            </FormField>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-white/90 px-3 py-2 sm:flex-nowrap">
            <ScrollableRegion axis="x" ariaLabel="Worker start command" className="min-w-0 flex-1">
              {remediationCommand ? (
                <code
                  data-testid="worker-remediation-command"
                  className="block whitespace-nowrap font-mono text-[11px] text-slate-900 select-all"
                >
                  {remediationCommand}
                </code>
              ) : (
                <p data-testid="worker-remediation-command" className="text-[11px] text-amber-900">
                  Fix the validation errors above to preview and copy the worker command.
                </p>
              )}
            </ScrollableRegion>
            <OutlinedButton
              disabled={!canCopyRemediationCommand}
              onClick={() => {
                if (remediationCommand) {
                  void copyCommand(remediationCommand);
                }
              }}
              size="sm"
              className="shrink-0"
            >
              {copyCommandStatus === 'copied' ? (
                <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {copyCommandStatus === 'copied'
                ? 'Copied'
                : copyCommandStatus === 'failed'
                  ? 'Copy failed'
                  : 'Copy command'}
            </OutlinedButton>
          </div>
        </section>
      )}

      {/* Worker Instances Table */}
      <section aria-labelledby="worker-instances-heading" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <Heading level="section" id="worker-instances-heading">
              Worker Instances ({filteredWorkers.length})
            </Heading>
            <p className="text-xs text-on-surface-variant">
              Online when seen within 15s, stale between 15s and 60s, offline after 60s.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500"
                aria-hidden="true"
              />
              <TextInput
                type="search"
                value={searchQuery}
                onChange={(e) => {
                  pendingFilterAnnouncementRef.current = 'search';
                  setSearchQuery(e.target.value);
                }}
                placeholder="Filter by worker ID, zone, or job…"
                aria-label="Filter workers by ID or activity"
                className="w-56 rounded-full pl-8 pr-3 py-1.5 text-xs"
              />
            </div>
            <Select
              aria-label="Filter workers by zone"
              value={zoneFilter}
              onChange={(e) => {
                pendingFilterAnnouncementRef.current = 'select';
                setZoneFilter(e.target.value);
              }}
              className="rounded-full px-3 py-1.5 text-xs"
            >
              <option value="all">Zone: All zones</option>
              {knownZones.map((zone) => (
                <option key={zone} value={zone}>
                  Zone: {zone}
                </option>
              ))}
              <option value={DEFAULT_ZONE_FILTER_VALUE}>Zone: Default</option>
            </Select>
            <Select
              aria-label="Filter workers by health status"
              value={statusFilter}
              onChange={(e) => {
                pendingFilterAnnouncementRef.current = 'select';
                setStatusFilter(e.target.value as WorkerHealthStatus | 'all');
              }}
              className="rounded-full px-3 py-1.5 text-xs"
            >
              <option value="all">All statuses</option>
              <option value="online">Online</option>
              <option value="stale">Stale</option>
              <option value="offline">Offline</option>
            </Select>
          </div>
        </div>

        {zoneSummaries.length > 0 && (
          <div
            data-testid="worker-zone-summary-strip"
            role="group"
            aria-label="Per-zone worker health summary"
            className="flex flex-wrap items-center gap-2"
          >
            {zoneSummaries.map((summary) => {
              const isSelected = zoneFilter === summary.key;
              const isZeroOnline = summary.onlineCount === 0;
              const countDetail = isZeroOnline
                ? `0 online${
                    summary.offlineCount > 0
                      ? ` (${summary.offlineCount} offline)`
                      : summary.staleCount > 0
                        ? ` (${summary.staleCount} stale)`
                        : ''
                  }`
                : `${summary.onlineCount} online${
                    summary.offlineCount > 0 ? ` (${summary.offlineCount} offline)` : ''
                  }`;
              const chipToneClasses = isZeroOnline
                ? `${isSelected ? '' : 'border-amber-600 '}bg-amber-50 text-amber-950 hover:bg-amber-100/80`
                : summary.zone !== null
                  ? `${isSelected ? '' : 'border-emerald-600 '}bg-emerald-50/70 text-emerald-950 hover:bg-emerald-100/70`
                  : `${isSelected ? '' : 'border-outline '}bg-surface-container-low text-on-surface hover:bg-slate-100`;
              const dotClass = isZeroOnline ? 'bg-amber-500' : 'bg-emerald-600';
              return (
                <button
                  key={summary.key}
                  type="button"
                  data-testid={`worker-zone-chip-${summary.key}`}
                  aria-pressed={isSelected}
                  onClick={() => {
                    pendingFilterAnnouncementRef.current = 'select';
                    setZoneFilter(isSelected ? 'all' : summary.key);
                  }}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${chipToneClasses} ${
                    isSelected ? 'border-primary ring-2 ring-primary ring-offset-1' : ''
                  }`}
                >
                  {isSelected && (
                    <Check className="h-3 w-3 shrink-0 text-primary" aria-hidden="true" />
                  )}
                  <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} aria-hidden="true" />{' '}
                  <span className={summary.zone ? 'font-mono font-semibold' : 'font-semibold'}>
                    {summary.label}
                  </span>{' '}
                  <span className="text-[11px] opacity-80">· {countDetail}</span>
                </button>
              );
            })}
          </div>
        )}

        {inlineRemediationZones.map((summary) => {
          const inlineCmd = buildWorkerRemediationCommand({
            zone: summary.zone,
            kekFile: kekFileValidation.ok ? kekFileValidation.value : DEFAULT_REMEDIATION_KEK_FILE,
            allowedBackupDir: allowedBackupDirValidation.ok
              ? allowedBackupDirValidation.value
              : DEFAULT_REMEDIATION_ALLOWED_BACKUP_DIR,
          });
          const isCopied = copiedInlineZoneKey === summary.key && inlineCopyStatus === 'copied';
          return (
            <div
              key={summary.key}
              data-testid={`worker-zone-remediation-${summary.key}`}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50/80 px-4 py-3 text-xs text-amber-950"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <TriangleExclamationPoint
                  className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <p className="font-medium">
                    No online workers in zone{' '}
                    <code className="font-mono font-semibold">{summary.label}</code>. Queued jobs
                    will wait until a worker joins.
                  </p>
                  <ScrollableRegion
                    axis="x"
                    ariaLabel={`Worker start command for zone ${summary.label}`}
                    className="rounded-lg border border-amber-200 bg-white/90 px-2.5 py-1.5"
                  >
                    <code
                      data-testid={`worker-zone-remediation-command-${summary.key}`}
                      className="block whitespace-nowrap font-mono text-[11px] text-slate-900 select-all"
                    >
                      {inlineCmd}
                    </code>
                  </ScrollableRegion>
                </div>
              </div>
              <OutlinedButton
                size="sm"
                className="shrink-0 bg-white"
                onClick={() => {
                  setCopiedInlineZoneKey(summary.key);
                  if (inlineCopyStatus !== 'idle') {
                    resetInlineCopy();
                  }
                  void copyInlineCommand(inlineCmd);
                }}
              >
                {isCopied ? (
                  <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {isCopied ? 'Copied' : 'Copy command'}
              </OutlinedButton>
            </div>
          );
        })}

        <div className="rounded-xl border border-slate-200 bg-white shadow-xs">
          <LoadingStatus
            active={!(hasError && workers.length === 0) && workersQuery.isLoading}
            as="p"
            className="p-6 text-center text-xs text-on-surface-variant"
          >
            Loading tracked workers…
          </LoadingStatus>
          {hasError && workers.length === 0 ? (
            <div
              data-testid="system-status-workers-unavailable"
              className="flex flex-col items-center justify-center gap-2.5 p-10 text-center"
            >
              <div className="flex h-10 w-10 items-center justify-center rounded-full border border-slate-200 bg-surface-container-low text-on-surface-variant">
                <CloudOff className="h-5 w-5" aria-hidden="true" />
              </div>
              <p className="text-sm text-on-surface-variant">
                {isWorkersOnlyError
                  ? 'Unable to load the worker list while the control plane API remains reachable. Retry to refresh tracked workers.'
                  : 'Worker list unavailable while control plane API is unreachable.'}
              </p>
            </div>
          ) : workersQuery.isLoading ? null : filteredWorkers.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 p-8 text-center">
              <Server className="h-6 w-6 text-on-surface-variant" aria-hidden="true" />
              <p className="text-sm font-medium text-on-surface">
                {workers.length === 0
                  ? 'No workers have polled this server yet'
                  : 'No workers match the current filter'}
              </p>
              <p className="max-w-md text-xs text-on-surface-variant">
                {workers.length === 0
                  ? 'Workers appear automatically as soon as they poll the control plane for work.'
                  : 'Try clearing the search query or selecting All statuses.'}
              </p>
            </div>
          ) : (
            <ScrollableRegion ariaLabel="Tracked unbak-worker instances">
              <table
                aria-label="Tracked unbak-worker instances"
                className="w-full min-w-[800px] border-collapse text-left text-xs"
              >
                <thead>
                  <tr className="border-b border-slate-200 bg-surface-container-low text-[11px] font-semibold uppercase tracking-wide text-on-surface-variant">
                    <th scope="col" className="px-4 py-2.5 whitespace-nowrap">
                      Worker ID
                    </th>
                    <th scope="col" className="px-4 py-2.5 whitespace-nowrap">
                      Zone
                    </th>
                    <th scope="col" className="px-4 py-2.5 whitespace-nowrap">
                      Status
                    </th>
                    <th scope="col" className="px-4 py-2.5 whitespace-nowrap">
                      Uptime
                    </th>
                    <th scope="col" className="px-4 py-2.5 whitespace-nowrap">
                      Last Heartbeat
                    </th>
                    <th scope="col" className="px-4 py-2.5 whitespace-nowrap">
                      Memory Limits
                    </th>
                    <th scope="col" className="px-4 py-2.5 whitespace-nowrap">
                      Active Job / Activity
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {filteredWorkers.map((worker) => {
                    const badge = workerHealthBadgeMeta(worker.status);
                    const memoryLimitsLabel = formatWorkerMemoryLimitsCompact(worker);
                    return (
                      <tr
                        key={worker.worker_id}
                        className="hover:bg-surface-container-low/60 transition-colors"
                      >
                        <td className="px-4 py-3 font-mono font-medium text-on-surface whitespace-nowrap">
                          {worker.worker_id}
                        </td>
                        <td
                          data-testid={`system-status-worker-zone-${worker.worker_id}`}
                          className="px-4 py-3 whitespace-nowrap"
                        >
                          {normalizeWorkerZoneOrNull(worker.zone) ? (
                            <span className="inline-flex items-center rounded-md border border-slate-200 bg-surface-container-low px-2 py-0.5 font-mono text-[11px] font-medium text-on-surface">
                              {normalizeWorkerZoneOrNull(worker.zone)}
                            </span>
                          ) : (
                            <span className="inline-flex items-center rounded-md border border-slate-200/80 bg-white px-2 py-0.5 text-[11px] text-on-surface-variant">
                              Default
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <span
                            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${badge.pillClass}`}
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${badge.dotClass}`}
                              aria-hidden="true"
                            />
                            {badge.label}
                          </span>
                        </td>
                        <td className="px-4 py-3 font-mono tabular-nums text-on-surface-variant whitespace-nowrap">
                          {worker.status === 'offline'
                            ? '—'
                            : formatWorkerUptime(worker.uptime_secs)}
                        </td>
                        <td className="px-4 py-3 text-on-surface-variant whitespace-nowrap">
                          <span className="font-mono tabular-nums text-on-surface">
                            {formatWorkerLastSeen(worker.last_seen_at, workerEffectiveNowMs)}
                          </span>
                          {isWorkerAgingPaused && (
                            <span className="ml-1.5 text-[11px] text-rose-700">(stale)</span>
                          )}
                          <span className="ml-2 text-[11px] text-on-surface-variant">
                            ({formatTimestamp(worker.last_seen_at)})
                          </span>
                        </td>
                        <td
                          data-testid={`system-status-worker-memory-${worker.worker_id}`}
                          className={`px-4 py-3 font-mono tabular-nums whitespace-nowrap ${
                            memoryLimitsLabel ? 'text-on-surface' : 'text-on-surface-variant'
                          }`}
                        >
                          {memoryLimitsLabel ?? '—'}
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={
                              worker.activity_kind === 'idle'
                                ? 'text-on-surface-variant'
                                : 'font-medium text-primary'
                            }
                          >
                            {formatWorkerActivity(worker)}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </ScrollableRegion>
          )}
        </div>
      </section>
    </div>
  );
}
