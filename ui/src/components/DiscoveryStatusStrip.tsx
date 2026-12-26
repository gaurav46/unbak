import { useEffect, useRef, type FocusEvent, type ReactNode, type RefObject } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Loader2, RefreshCw, X } from 'lucide-react';
import type { DiscoveryJob } from '../api/types';
import { formatRelativeTime } from '../lib/format';
import { restoreFocusOrFallback, useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { ActionButton } from './FormControls';

/** @testOnly */
export const WORKER_PENDING_TIMEOUT_MS = 15_000;

export function isDiscoveryPendingTimedOut(
  job: Pick<DiscoveryJob, 'status' | 'created_at'> | null | undefined,
  nowMs: number | null | undefined,
  timeoutMs: number = WORKER_PENDING_TIMEOUT_MS,
): boolean {
  if (!job || job.status !== 'pending' || nowMs === null || nowMs === undefined) {
    return false;
  }
  const createdAtMs = Date.parse(job.created_at);
  if (Number.isNaN(createdAtMs)) {
    return false;
  }
  return nowMs - createdAtMs >= timeoutMs;
}

interface DiscoveryStatusStripProps {
  job: DiscoveryJob;
  nowMs?: number | null;
  pendingTimedOut: boolean;
  canScan: boolean;
  isTriggering: boolean;
  isCancelling: boolean;
  onRetry: () => void;
  onCancel: () => void;
  primaryFocusRef: RefObject<HTMLElement | null>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  testId?: string;
  showTriggerBadge?: boolean;
  showCompletedIcon?: boolean;
  showFailedIcon?: boolean;
  keepEmptyStatusRegion?: boolean;
  bannerSpacingClassName?: string;
  subSecondLabel?: string;
  stripRef?: RefObject<HTMLDivElement | null>;
}

export function DiscoveryStatusStrip({
  job,
  nowMs,
  pendingTimedOut,
  canScan,
  isTriggering,
  isCancelling,
  onRetry,
  onCancel,
  primaryFocusRef,
  fallbackFocusRef,
  testId,
  showTriggerBadge = false,
  showCompletedIcon = false,
  showFailedIcon = false,
  keepEmptyStatusRegion = false,
  bannerSpacingClassName = 'px-3.5 py-2',
  subSecondLabel = 'just now',
  stripRef,
}: DiscoveryStatusStripProps) {
  const isFailed = job.status === 'failed';
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const scanAgainButtonRef = useRef<HTMLButtonElement | null>(null);
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const focusInStripRef = useRef(false);
  const prevStatusRef = useRef<DiscoveryJob['status']>(job.status);

  const armUnmountFocusRestore = useDismissFocusRestore({
    isVisible: true,
    returnFocusRef: canScan || !fallbackFocusRef ? primaryFocusRef : fallbackFocusRef,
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

    const trailingFallbacks: readonly RefObject<HTMLElement | null>[] = fallbackFocusRef
      ? [primaryFocusRef, fallbackFocusRef]
      : [primaryFocusRef];

    const targets: readonly RefObject<HTMLElement | null>[] =
      job.status === 'failed'
        ? [retryButtonRef, ...trailingFallbacks]
        : job.status === 'cancelled'
          ? [scanAgainButtonRef, ...trailingFallbacks]
          : job.status === 'pending' || job.status === 'leased'
            ? [cancelButtonRef, fallbackFocusRef ?? primaryFocusRef]
            : trailingFallbacks;

    for (const target of targets) {
      const element = target.current;
      if (!element || !element.isConnected) continue;
      if (element instanceof HTMLButtonElement && element.disabled) continue;
      restoreFocusOrFallback(target);
      if (document.activeElement === element) return;
    }
    restoreFocusOrFallback(fallbackFocusRef ?? primaryFocusRef);
  }, [job.status, primaryFocusRef, fallbackFocusRef]);

  const relativeTime = (iso: string) => formatRelativeTime(iso, { nowMs, subSecondLabel });

  let statusClassName: string | undefined;
  let statusIcon: ReactNode = null;
  let statusMessage: ReactNode = null;
  let statusTrailing: ReactNode = null;

  if (job.status === 'pending') {
    if (pendingTimedOut) {
      statusClassName = `flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 ${bannerSpacingClassName} text-xs text-amber-900`;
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
            Queued {relativeTime(job.created_at)}
          </span>
          {canScan && (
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
      statusClassName = `flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white ${bannerSpacingClassName} text-xs text-slate-700`;
      statusIcon = (
        <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0" aria-hidden="true" />
      );
      statusMessage = 'Discovery scan queued — waiting for an active unbak-worker…';
      statusTrailing = (
        <span className="inline-flex items-center gap-2.5 shrink-0">
          <span className="font-mono tabular-nums text-slate-600 whitespace-nowrap">
            {relativeTime(job.created_at)}
          </span>
          {canScan && (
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
    statusClassName = `flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 ${bannerSpacingClassName} text-xs text-indigo-900`;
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
          {relativeTime(job.started_at ?? job.created_at)}
        </span>
        {canScan && (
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
    statusClassName = `flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 ${bannerSpacingClassName} text-xs text-slate-700`;
    statusMessage = 'Discovery scan cancelled.';
    statusTrailing = (
      <span className="inline-flex items-center gap-2.5 shrink-0">
        <span className="text-slate-600 whitespace-nowrap">
          {relativeTime(job.finished_at ?? job.created_at)}
        </span>
        {canScan && (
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
    statusClassName = `flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/80 ${bannerSpacingClassName} text-xs text-emerald-900`;
    statusIcon = showCompletedIcon ? (
      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden="true" />
    ) : null;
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
        {relativeTime(job.finished_at ?? job.created_at)}
      </span>
    );
  }

  const isSchedulerTriggered = job.trigger_source === 'scheduler';
  const triggerBadge = showTriggerBadge ? (
    <span
      data-testid="discovery-trigger-source"
      className={
        isSchedulerTriggered
          ? 'inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-800 whitespace-nowrap shrink-0'
          : 'inline-flex items-center rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 whitespace-nowrap shrink-0'
      }
    >
      {isSchedulerTriggered ? 'System scheduler' : 'Manual scan'}
    </span>
  ) : null;

  const failedAlert = (
    <span role="alert" className="min-w-0 wrap-break-word">
      <strong className="font-semibold">Discovery scan failed:</strong>{' '}
      {job.error_detail ?? 'Worker reported an error while scanning this source.'}
    </span>
  );

  return (
    <div
      ref={stripRef}
      tabIndex={stripRef ? -1 : undefined}
      data-testid={testId}
      className={stripRef ? 'rounded-lg focus-ring-visible' : undefined}
      onFocus={handleStripFocus}
      onBlur={handleStripBlur}
    >
      {(statusMessage || keepEmptyStatusRegion) && (
        <div className={statusClassName}>
          <div
            className={
              statusMessage ? 'inline-flex flex-wrap items-center gap-2 min-w-0' : undefined
            }
          >
            {statusIcon}
            {statusMessage && triggerBadge}
            <div
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className={statusMessage ? 'min-w-0' : undefined}
            >
              {statusMessage}
            </div>
          </div>
          {statusTrailing}
        </div>
      )}
      {isFailed && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 ${bannerSpacingClassName} text-xs text-rose-800`}
        >
          {triggerBadge || showFailedIcon ? (
            <div className="inline-flex flex-wrap items-center gap-2 min-w-0">
              {showFailedIcon && (
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-600" aria-hidden="true" />
              )}
              {triggerBadge}
              {failedAlert}
            </div>
          ) : (
            failedAlert
          )}
          {canScan && (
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
