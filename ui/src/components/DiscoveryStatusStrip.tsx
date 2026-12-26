import { useEffect, useRef, type FocusEvent, type ReactNode, type RefObject } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Loader2, RefreshCw, X } from 'lucide-react';
import type { DiscoveryJob } from '../api/types';
import { ActionButton } from './FormControls';
import { restoreFocusOrFallback, useDismissFocusRestore } from '../lib/useDismissFocusRestore';

export const WORKER_PENDING_TIMEOUT_MS = 15_000;

function formatRelativeTime(iso: string, nowMs: number | null): string {
  if (nowMs === null) return 'Just now';
  const diffMs = nowMs - Date.parse(iso);
  if (Number.isNaN(diffMs) || diffMs < 1_000) return 'Just now';
  const secs = Math.floor(diffMs / 1_000);
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export interface DiscoveryStatusStripProps {
  job: DiscoveryJob;
  nowMs: number | null;
  pendingTimedOut: boolean;
  canManageConnections: boolean;
  isTriggering: boolean;
  isCancelling: boolean;
  onRetry: () => void;
  onCancel: () => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  testId?: string;
}

export function DiscoveryStatusStrip({
  job,
  nowMs,
  pendingTimedOut,
  canManageConnections,
  isTriggering,
  isCancelling,
  onRetry,
  onCancel,
  returnFocusRef,
  testId = 'discovery-status-strip',
}: DiscoveryStatusStripProps) {
  const isFailed = job.status === 'failed';
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const scanAgainButtonRef = useRef<HTMLButtonElement | null>(null);
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const focusInStripRef = useRef(false);
  const prevStatusRef = useRef<DiscoveryJob['status']>(job.status);

  const armUnmountFocusRestore = useDismissFocusRestore({
    isVisible: true,
    returnFocusRef,
    restoreOnUnmount: true,
  });

  const handleStripFocus = () => {
    focusInStripRef.current = true;
    armUnmountFocusRestore();
  };

  const handleStripBlur = (event: FocusEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && !event.currentTarget.contains(nextTarget)) {
      focusInStripRef.current = false;
    }
  };

  useEffect(() => {
    const prevStatus = prevStatusRef.current;
    prevStatusRef.current = job.status;
    if (prevStatus === job.status) return;
    if (!focusInStripRef.current) return;

    const active = document.activeElement;
    if (active !== null && active !== document.body) return;

    focusInStripRef.current = false;

    const targets: readonly RefObject<HTMLElement | null>[] =
      job.status === 'failed'
        ? [retryButtonRef, returnFocusRef]
        : job.status === 'cancelled'
          ? [scanAgainButtonRef, returnFocusRef]
          : job.status === 'pending' || job.status === 'leased'
            ? [cancelButtonRef, returnFocusRef]
            : [returnFocusRef];

    for (const target of targets) {
      const element = target.current;
      if (!element || !element.isConnected) continue;
      if (element instanceof HTMLButtonElement && element.disabled) continue;
      restoreFocusOrFallback(target);
      if (document.activeElement === element) return;
    }
    restoreFocusOrFallback(returnFocusRef);
  }, [job.status, returnFocusRef]);

  let statusClassName: string | undefined;
  let statusIcon: ReactNode = null;
  let statusMessage: ReactNode = null;
  let statusTrailing: ReactNode = null;

  if (job.status === 'pending') {
    if (pendingTimedOut) {
      statusClassName =
        'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2 text-xs text-amber-900';
      statusIcon = (
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden="true" />
      );
      statusMessage = (
        <>
          No active <code className="font-mono font-semibold">unbak-worker</code> has picked up this
          scan yet. Start <code className="font-mono font-semibold">unbak-worker</code> against this
          server to run discovery.
        </>
      );
      statusTrailing = (
        <span className="inline-flex items-center gap-2.5 shrink-0">
          <span className="font-mono tabular-nums text-amber-800 whitespace-nowrap">
            Queued {formatRelativeTime(job.created_at, nowMs)}
          </span>
          {canManageConnections && (
            <ActionButton
              ref={cancelButtonRef}
              tone="outlined"
              pending={isCancelling}
              pendingLabel="Cancelling…"
              onClick={onCancel}
              icon={<X className="h-3 w-3" aria-hidden="true" />}
              className="rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0"
            >
              Cancel Scan
            </ActionButton>
          )}
        </span>
      );
    } else {
      statusClassName =
        'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs text-slate-700';
      statusIcon = (
        <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0" aria-hidden="true" />
      );
      statusMessage = 'Discovery scan queued — waiting for an active unbak-worker…';
      statusTrailing = (
        <span className="inline-flex items-center gap-2.5 shrink-0">
          <span className="font-mono tabular-nums text-slate-600 whitespace-nowrap">
            {formatRelativeTime(job.created_at, nowMs)}
          </span>
          {canManageConnections && (
            <ActionButton
              ref={cancelButtonRef}
              tone="outlined"
              pending={isCancelling}
              pendingLabel="Cancelling…"
              onClick={onCancel}
              icon={<X className="h-3 w-3" aria-hidden="true" />}
              className="rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0"
            >
              Cancel Scan
            </ActionButton>
          )}
        </span>
      );
    }
  } else if (job.status === 'leased') {
    statusClassName =
      'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3.5 py-2 text-xs text-indigo-900';
    statusIcon = (
      <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0" aria-hidden="true" />
    );
    statusMessage = (
      <>
        Scanning source via{' '}
        <span className="font-mono font-semibold">{job.lease_owner ?? 'worker'}</span>…
      </>
    );
    statusTrailing = (
      <span className="inline-flex items-center gap-2.5 shrink-0">
        <span className="font-mono tabular-nums text-indigo-700 whitespace-nowrap">
          {formatRelativeTime(job.started_at ?? job.created_at, nowMs)}
        </span>
        {canManageConnections && (
          <ActionButton
            ref={cancelButtonRef}
            tone="outlined"
            pending={isCancelling}
            pendingLabel="Cancelling…"
            onClick={onCancel}
            icon={<X className="h-3 w-3" aria-hidden="true" />}
            className="rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0"
          >
            Cancel Scan
          </ActionButton>
        )}
      </span>
    );
  } else if (job.status === 'cancelled') {
    statusClassName =
      'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs text-slate-700';
    statusMessage = 'Discovery scan cancelled.';
    statusTrailing = (
      <span className="inline-flex items-center gap-2.5 shrink-0">
        <span className="text-slate-600 whitespace-nowrap">
          {formatRelativeTime(job.finished_at ?? job.created_at, nowMs)}
        </span>
        {canManageConnections && (
          <ActionButton
            ref={scanAgainButtonRef}
            tone="outlined"
            pending={isTriggering}
            pendingLabel="Starting…"
            onClick={onRetry}
            icon={<RefreshCw className="h-3 w-3" aria-hidden="true" />}
            className="rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0"
          >
            Scan Again
          </ActionButton>
        )}
      </span>
    );
  } else if (!isFailed) {
    statusClassName =
      'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/80 px-3.5 py-2 text-xs text-emerald-900';
    statusIcon = (
      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden="true" />
    );
    statusMessage = (
      <>
        Last scan completed by{' '}
        <span className="font-mono font-medium">{job.lease_owner ?? 'worker'}</span> ·{' '}
        {job.tables_discovered} {job.tables_discovered === 1 ? 'table' : 'tables'} discovered ·{' '}
        {job.suggestions_registered} classification{' '}
        {job.suggestions_registered === 1 ? 'suggestion' : 'suggestions'} ready
      </>
    );
    statusTrailing = (
      <span className="text-emerald-800 whitespace-nowrap">
        {formatRelativeTime(job.finished_at ?? job.created_at, nowMs)}
      </span>
    );
  }

  return (
    <div data-testid={testId} onFocus={handleStripFocus} onBlur={handleStripBlur}>
      {statusMessage && (
        <div className={statusClassName}>
          <div className="inline-flex flex-wrap items-center gap-2 min-w-0">
            {statusIcon}
            <div role="status" aria-live="polite" aria-atomic="true" className="min-w-0">
              {statusMessage}
            </div>
          </div>
          {statusTrailing}
        </div>
      )}
      {isFailed && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800">
          <div className="inline-flex flex-wrap items-center gap-2 min-w-0">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-600" aria-hidden="true" />
            <span role="alert" className="min-w-0 wrap-break-word">
              <strong className="font-semibold">Discovery scan failed:</strong>{' '}
              {job.error_detail ?? 'Worker reported an error while scanning this source.'}
            </span>
          </div>
          {canManageConnections && (
            <ActionButton
              ref={retryButtonRef}
              tone="outlined-danger"
              pending={isTriggering}
              pendingLabel="Retrying…"
              onClick={onRetry}
              icon={<RefreshCw className="h-3 w-3" aria-hidden="true" />}
              className="rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0"
            >
              Retry Scan
            </ActionButton>
          )}
        </div>
      )}
    </div>
  );
}
