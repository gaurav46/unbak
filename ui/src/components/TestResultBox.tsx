import { useEffect, useId, useRef, type RefObject } from 'react';
import { LoaderCircle, TriangleExclamationPoint, X } from 'lucide-react';
import { ApiClientError } from '../api/client';
import { useProbeJob } from '../api/hooks';
import type { ConnectionTestResponse, ProbeJob, ProbeStepResult } from '../api/types';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { ActionButton } from './FormControls';
import { StepStatusIndicator } from './StepStatusIndicator';

interface DisplayProbeStep {
  name: string;
  status: ProbeStepResult['status'] | 'running';
  message: string;
  hint?: string | null;
  latency_ms?: number | null;
}

const WORKER_STAGE2_NAMES = new Set([
  'Read Access',
  'Write Access',
  'Target Database',
  'Warehouse Write Access',
  'Data-Plane Access',
]);

function isProbeStillInFlight(result: ConnectionTestResponse): boolean {
  if (!result.job_id) return false;
  if (result.ok && result.status === 'pass') return false;
  if (result.status === 'fatal') return false;
  if (!result.worker_id) return true;
  return result.steps.some(
    (step) => step.name === 'Worker verification' && step.status === 'warning',
  );
}

function deriveOverallStatus(steps: readonly ProbeStepResult[]): ProbeStepResult['status'] {
  if (steps.length === 0) return 'warning';
  let status: ProbeStepResult['status'] = 'pass';
  for (const step of steps) {
    if (step.status === 'fatal') return 'fatal';
    if (step.status === 'warning' || step.status === 'skipped') {
      status = 'warning';
    }
  }
  return status;
}

type ProbePollIssue =
  | { kind: 'not_found'; statusLabel: string; message: string }
  | { kind: 'forbidden'; statusLabel: string; message: string }
  | { kind: 'network'; statusLabel: string; message: string }
  | { kind: 'server'; statusLabel: string; message: string }
  | { kind: 'client'; statusLabel: string; message: string }
  | { kind: 'timeout'; statusLabel: string; message: string };

function classifyProbePollIssue({
  isError,
  error,
  isTimedOut,
}: {
  isError: boolean;
  error: unknown;
  isTimedOut: boolean;
}): ProbePollIssue | null {
  if (isError) {
    if (error instanceof ApiClientError) {
      if (error.status === 404) {
        return {
          kind: 'not_found',
          statusLabel: 'Status check failed',
          message:
            'Could not refresh probe status. The verification job expired or the server restarted, so automatic checks stopped.',
        };
      }
      if (error.status === 403 || error.status === 401) {
        return {
          kind: 'forbidden',
          statusLabel: 'Status check failed',
          message:
            'Permission is required to check verification status, so automatic checks stopped. Ask an administrator to restore connection management access before retrying.',
        };
      }
      if (error.status === 0) {
        return {
          kind: 'network',
          statusLabel: 'Status check failed',
          message:
            'Could not reach the server to refresh probe status after multiple attempts, so automatic checks stopped. Check your network connection and retry.',
        };
      }
      if (error.status === 429 || error.status >= 500) {
        return {
          kind: 'server',
          statusLabel: 'Status check failed',
          message:
            'The server could not return probe status after multiple attempts, so automatic checks stopped. Retry the status check or re-run the connection test.',
        };
      }
      return {
        kind: 'client',
        statusLabel: 'Status check failed',
        message:
          'Could not refresh probe status, so automatic checks stopped. Re-run the connection test to start a fresh check.',
      };
    }
    return {
      kind: 'network',
      statusLabel: 'Status check failed',
      message:
        'Could not reach the server to refresh probe status after multiple attempts, so automatic checks stopped. Check your network connection and retry.',
    };
  }
  if (isTimedOut) {
    return {
      kind: 'timeout',
      statusLabel: 'Status check timed out',
      message:
        'Automatic status checks stopped after waiting for a worker to finish. Retry the status check or re-run the connection test.',
    };
  }
  return null;
}

type ProbeDisplayPhase = 'pass' | 'queued' | 'running' | 'paused' | 'partial' | 'fatal';

function expectsSshTunnel(initial: ConnectionTestResponse): boolean {
  return initial.steps.some((step) => step.name === 'SSH Tunnel');
}

function getWorkerStage2Name(
  initial: ConnectionTestResponse,
  probeJob: ProbeJob | undefined,
): string {
  return probeJob?.target_kind === 'sink' ||
    initial.steps.some((step) => step.name === 'Write Access')
    ? 'Write Access'
    : 'Read Access';
}

function sumStepLatencies(steps: readonly ProbeStepResult[]): number | null {
  let total = 0;
  let hasLatency = false;
  for (const step of steps) {
    if (step.latency_ms != null) {
      total += step.latency_ms;
      hasLatency = true;
    }
  }
  return hasLatency ? total : null;
}

function deriveSettledPhase(result: ConnectionTestResponse): 'pass' | 'partial' | 'fatal' {
  if (result.ok && result.status === 'pass') return 'pass';
  if (result.status === 'warning') return 'partial';
  return 'fatal';
}

function buildPausedWorkerSteps(
  initial: ConnectionTestResponse,
  probeJob: ProbeJob | undefined,
): DisplayProbeStep[] {
  if (probeJob && probeJob.steps.length > 0) {
    const baseSteps: DisplayProbeStep[] = [...probeJob.steps];
    const needsSshTunnel = expectsSshTunnel(initial);
    const hasSshTunnel = baseSteps.some((step) => step.name === 'SSH Tunnel');
    if (needsSshTunnel && !hasSshTunnel) {
      baseSteps.push({
        name: 'SSH Tunnel',
        status: 'warning',
        message: 'Last known state before status check stopped',
      });
    }
    const hasTls = baseSteps.some((step) => step.name === 'TLS & Credentials');
    if (!hasTls) {
      if (needsSshTunnel && !hasSshTunnel) {
        baseSteps.push({
          name: 'TLS & Credentials',
          status: 'skipped',
          message: 'Waiting for SSH Tunnel',
        });
      } else {
        baseSteps.push({
          name: 'TLS & Credentials',
          status: 'warning',
          message: 'Last known state before status check stopped',
        });
      }
    }
    const hasStage2 = baseSteps.some((step) => WORKER_STAGE2_NAMES.has(step.name));
    if (!hasStage2) {
      baseSteps.push({
        name: getWorkerStage2Name(initial, probeJob),
        status: 'skipped',
        message: 'Waiting for verification',
      });
    }
    return baseSteps;
  }
  return initial.steps;
}

function resolveProbeDisplay(
  initial: ConnectionTestResponse,
  probeJob: ProbeJob | undefined,
  pollIssue: ProbePollIssue | null = null,
): {
  phase: ProbeDisplayPhase;
  effective: ConnectionTestResponse;
  displaySteps: DisplayProbeStep[];
  headerLatencyMs: number | null;
  activeWorkerId: string | null;
  pollIssue: ProbePollIssue | null;
} {
  if (probeJob?.status === 'completed') {
    if (probeJob.result) {
      return {
        phase: deriveSettledPhase(probeJob.result),
        effective: probeJob.result,
        displaySteps: probeJob.result.steps,
        headerLatencyMs: probeJob.result.total_latency_ms,
        activeWorkerId: probeJob.result.worker_id ?? probeJob.lease_owner ?? null,
        pollIssue: null,
      };
    }
    const status = deriveOverallStatus(probeJob.steps);
    const headerLatencyMs = sumStepLatencies(probeJob.steps);
    const synthesized: ConnectionTestResponse = {
      ok: status === 'pass',
      status,
      total_latency_ms: headerLatencyMs ?? 0,
      steps: probeJob.steps,
      job_id: probeJob.id,
      worker_id: probeJob.lease_owner ?? initial.worker_id ?? null,
    };
    return {
      phase: deriveSettledPhase(synthesized),
      effective: synthesized,
      displaySteps: synthesized.steps,
      headerLatencyMs,
      activeWorkerId: synthesized.worker_id ?? null,
      pollIssue: null,
    };
  }

  if (probeJob?.status === 'failed') {
    if (probeJob.result) {
      return {
        phase: deriveSettledPhase(probeJob.result),
        effective: probeJob.result,
        displaySteps: probeJob.result.steps,
        headerLatencyMs: probeJob.result.total_latency_ms,
        activeWorkerId: probeJob.result.worker_id ?? probeJob.lease_owner ?? null,
        pollIssue: null,
      };
    }
    const steps: ProbeStepResult[] = [...probeJob.steps];
    if (!steps.some((step) => step.status === 'fatal')) {
      steps.push({
        name: 'Worker verification',
        status: 'fatal',
        message: probeJob.error_detail ?? 'Worker verification failed.',
        hint: null,
        latency_ms: null,
      });
    }
    const headerLatencyMs = sumStepLatencies(probeJob.steps);
    const synthesized: ConnectionTestResponse = {
      ok: false,
      status: 'fatal',
      total_latency_ms: headerLatencyMs ?? 0,
      steps,
      job_id: probeJob.id,
      worker_id: probeJob.lease_owner ?? initial.worker_id ?? null,
    };
    return {
      phase: 'fatal',
      effective: synthesized,
      displaySteps: synthesized.steps,
      headerLatencyMs,
      activeWorkerId: synthesized.worker_id ?? null,
      pollIssue: null,
    };
  }

  const activeWorkerId =
    probeJob?.status === 'pending' ? null : (probeJob?.lease_owner ?? initial.worker_id ?? null);

  if (pollIssue) {
    return {
      phase: 'paused',
      effective: {
        ...initial,
        ok: false,
        worker_id: activeWorkerId,
      },
      displaySteps: buildPausedWorkerSteps(initial, probeJob),
      headerLatencyMs: initial.total_latency_ms,
      activeWorkerId,
      pollIssue,
    };
  }

  const inFlight = isProbeStillInFlight(initial);
  const isRunningOnWorker =
    probeJob?.status === 'leased' || (inFlight && Boolean(activeWorkerId) && !probeJob);

  if (isRunningOnWorker) {
    const baseSteps: ProbeStepResult[] =
      probeJob && probeJob.steps.length > 0
        ? probeJob.steps
        : initial.steps.filter(
            (step) => step.name !== 'Worker verification' && step.status !== 'skipped',
          );
    const displaySteps: DisplayProbeStep[] = [...baseSteps];
    const needsSshTunnel = expectsSshTunnel(initial);
    const hasSshTunnel = baseSteps.some((step) => step.name === 'SSH Tunnel');
    if (needsSshTunnel && !hasSshTunnel) {
      displaySteps.push({
        name: 'SSH Tunnel',
        status: 'running',
        message: activeWorkerId
          ? `Worker ${activeWorkerId} is establishing the SSH bastion tunnel...`
          : 'Worker is establishing the SSH bastion tunnel...',
      });
    }
    const hasTls = baseSteps.some((step) => step.name === 'TLS & Credentials');
    if (!hasTls) {
      if (needsSshTunnel && !hasSshTunnel) {
        displaySteps.push({
          name: 'TLS & Credentials',
          status: 'skipped',
          message: 'Waiting for SSH Tunnel',
        });
      } else {
        displaySteps.push({
          name: 'TLS & Credentials',
          status: 'running',
          message: activeWorkerId
            ? `Worker ${activeWorkerId} is verifying TLS handshake and credentials...`
            : 'Worker is verifying TLS handshake and credentials...',
        });
      }
    }
    const hasStage2 = baseSteps.some((step) => WORKER_STAGE2_NAMES.has(step.name));
    if (!hasStage2) {
      const stage2Name = getWorkerStage2Name(initial, probeJob);
      if (hasTls) {
        displaySteps.push({
          name: stage2Name,
          status: 'running',
          message: activeWorkerId
            ? `Worker ${activeWorkerId} is verifying ${stage2Name}...`
            : `Worker is verifying ${stage2Name}...`,
        });
      } else {
        displaySteps.push({
          name: stage2Name,
          status: 'skipped',
          message: 'Waiting for TLS & Credentials',
        });
      }
    }
    return {
      phase: 'running',
      effective: {
        ...initial,
        ok: false,
        worker_id: activeWorkerId,
      },
      displaySteps,
      headerLatencyMs: null,
      activeWorkerId,
      pollIssue: null,
    };
  }

  const isQueuedForWorker = probeJob?.status === 'pending' || inFlight;
  if (isQueuedForWorker) {
    return {
      phase: 'queued',
      effective: {
        ...initial,
        ok: false,
        worker_id: null,
      },
      displaySteps: initial.steps,
      headerLatencyMs: null,
      activeWorkerId: null,
      pollIssue: null,
    };
  }

  return {
    phase: deriveSettledPhase(initial),
    effective: initial,
    displaySteps: initial.steps,
    headerLatencyMs: initial.total_latency_ms,
    activeWorkerId,
    pollIssue: null,
  };
}

export function TestResultBox({
  result,
  onDismiss,
  returnFocusRef,
  onRetry,
  retrying = false,
  onSaveWithoutLiveVerification,
  savingWithoutLiveVerification = false,
}: {
  result: ConnectionTestResponse;
  onDismiss?: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onRetry?: () => void;
  retrying?: boolean;
  onSaveWithoutLiveVerification?: () => void;
  savingWithoutLiveVerification?: boolean;
}) {
  const headingId = useId();
  const announce = useLiveAnnounce();
  const lastAnnouncedStatusKeyRef = useRef<string | null>(null);
  const armFocusRestore = useDismissFocusRestore({
    returnFocusRef,
    restoreOnUnmount: true,
  });

  const handleDismiss = () => {
    armFocusRestore();
    onDismiss?.();
  };

  const pollJobId = !retrying && isProbeStillInFlight(result) ? (result.job_id ?? null) : null;
  const probeJobQuery = useProbeJob(pollJobId);
  const rawPollIssue = pollJobId
    ? classifyProbePollIssue({
        isError: probeJobQuery.isError,
        error: probeJobQuery.error,
        isTimedOut: probeJobQuery.isTimedOut,
      })
    : null;
  const { phase, displaySteps, headerLatencyMs, activeWorkerId, pollIssue } = resolveProbeDisplay(
    result,
    probeJobQuery.data,
    rawPollIssue,
  );

  const isVerifiedPass = phase === 'pass';
  const isRunningOnWorker = phase === 'running';
  const isQueuedForWorker = phase === 'queued';
  const isActiveWorkerProbe = isRunningOnWorker || isQueuedForWorker;
  const isPartial = phase === 'partial';
  const isFatal = phase === 'fatal';
  const isCheckingAgain = Boolean(pollIssue && probeJobQuery.isRechecking);

  const effectiveStatusKey = phase === 'paused' ? 'poll-issue' : phase;

  const politeAnnouncement =
    effectiveStatusKey === 'pass'
      ? 'Verification passed.'
      : effectiveStatusKey === 'running'
        ? activeWorkerId
          ? `Partial check: running on worker ${activeWorkerId}.`
          : 'Partial check: running on worker.'
        : effectiveStatusKey === 'queued'
          ? 'Partial check: queued for worker.'
          : effectiveStatusKey === 'partial'
            ? 'Partial check.'
            : null;

  useEffect(() => {
    if (lastAnnouncedStatusKeyRef.current === effectiveStatusKey) return;
    lastAnnouncedStatusKeyRef.current = effectiveStatusKey;
    if (politeAnnouncement) {
      announce(politeAnnouncement);
    }
  }, [announce, effectiveStatusKey, politeAnnouncement]);

  const fatalSummary = isFatal
    ? (() => {
        const fatalSteps = displaySteps.filter((step) => step.status === 'fatal');
        return fatalSteps.length > 0
          ? `Verification failed: ${fatalSteps.map((step) => `${step.name} — ${step.message}`).join('; ')}`
          : 'Verification failed.';
      })()
    : '';

  const statusLabel = pollIssue
    ? pollIssue.statusLabel
    : isVerifiedPass
      ? 'Verification passed'
      : isRunningOnWorker
        ? 'Verifying on worker'
        : isQueuedForWorker
          ? 'Queued for worker'
          : isPartial
            ? 'Partial check'
            : 'Verification failed';

  const pillClass = pollIssue
    ? 'border-rose-200 bg-rose-50 text-rose-700'
    : isVerifiedPass
      ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
      : isActiveWorkerProbe
        ? 'border-sky-200 bg-sky-50 text-sky-800'
        : isPartial
          ? 'border-amber-200 bg-amber-50 text-amber-800'
          : 'border-rose-200 bg-rose-50 text-rose-700';

  const canSaveWithoutLiveVerification =
    (isPartial || Boolean(pollIssue)) && Boolean(onSaveWithoutLiveVerification);

  const retryPendingLabel = isQueuedForWorker
    ? 'Queued…'
    : isRunningOnWorker
      ? 'Verifying…'
      : undefined;

  return (
    <section
      aria-labelledby={headingId}
      data-testid="test-result-box"
      className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span
            id={headingId}
            className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-semibold ${pillClass}`}
          >
            {statusLabel}
          </span>
          {activeWorkerId && (
            <span className="inline-flex items-center gap-1.5 rounded bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-700">
              {isRunningOnWorker && (
                <LoaderCircle className="h-3 w-3 animate-spin text-indigo-600" aria-hidden="true" />
              )}
              {activeWorkerId}
            </span>
          )}
          {headerLatencyMs != null && (
            <span className="font-mono text-[11px] text-slate-500">{headerLatencyMs} ms</span>
          )}
        </div>
        {onDismiss && (
          <button
            type="button"
            onClick={handleDismiss}
            aria-label="Dismiss test result"
            className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>

      {pollIssue ? (
        <div className="px-3.5 pt-3">
          <div
            role="alert"
            data-testid="test-result-alert"
            className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            <TriangleExclamationPoint
              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600"
              aria-hidden="true"
            />
            <p className="min-w-0">
              <span className="sr-only">{pollIssue.statusLabel}: </span>
              {pollIssue.message}
            </p>
          </div>
        </div>
      ) : isFatal ? (
        <div role="alert" data-testid="test-result-alert" className="sr-only">
          {fatalSummary}
        </div>
      ) : null}

      <ul className="space-y-2.5 px-3.5 py-3">
        {displaySteps.map((step, idx) => (
          <li
            key={`${step.name}-${idx}`}
            className="flex items-start justify-between gap-3 text-xs"
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <StepStatusIndicator status={step.status} visualClassName="mt-0.5" suffix=" " />
              <div className="min-w-0">
                <div
                  className={
                    step.status === 'warning'
                      ? 'text-amber-900'
                      : step.status === 'fatal'
                        ? 'text-rose-800'
                        : step.status === 'skipped'
                          ? 'text-slate-500'
                          : 'text-slate-700'
                  }
                >
                  <strong className="font-semibold text-slate-900">{step.name}</strong> —{' '}
                  {step.message}
                </div>
                {step.hint && <div className="mt-0.5 text-[11px] text-slate-500">{step.hint}</div>}
              </div>
            </div>
            {step.latency_ms != null && step.status !== 'skipped' && step.status !== 'running' && (
              <span
                className={`shrink-0 font-mono text-[11px] ${
                  step.status === 'fatal' ? 'text-rose-600' : 'text-slate-400'
                }`}
              >
                {step.latency_ms} ms
              </span>
            )}
          </li>
        ))}
      </ul>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/70 px-3.5 py-2">
        <span className="text-[11px] text-slate-500">
          Credentials unwrapped on worker only (ADR 0008)
        </span>
        <div className="flex flex-wrap items-center gap-2">
          {canSaveWithoutLiveVerification && onSaveWithoutLiveVerification && (
            <ActionButton
              tone="outlined"
              onClick={onSaveWithoutLiveVerification}
              disabled={retrying}
              pending={savingWithoutLiveVerification}
              pendingLabel="Saving…"
              size="sm"
            >
              Save without live verification
            </ActionButton>
          )}
          {pollIssue ? (
            <>
              {pollJobId && (
                <ActionButton
                  tone="outlined"
                  onClick={() => void probeJobQuery.refetch()}
                  disabled={retrying}
                  pending={isCheckingAgain}
                  pendingLabel="Checking…"
                  size="sm"
                  className="text-slate-800"
                >
                  Retry check
                </ActionButton>
              )}
              {onRetry && (
                <ActionButton
                  tone="primary"
                  onClick={onRetry}
                  disabled={isCheckingAgain}
                  pending={retrying}
                  pendingLabel="Re-running…"
                  size="sm"
                >
                  Re-run connection test
                </ActionButton>
              )}
            </>
          ) : (
            onRetry && (
              <ActionButton
                tone="outlined"
                onClick={onRetry}
                disabled={isActiveWorkerProbe}
                pending={retrying || isActiveWorkerProbe}
                pendingLabel={retryPendingLabel}
                size="sm"
                className="text-slate-800"
              >
                {isVerifiedPass ? 'Re-run test' : 'Retry on Worker'}
              </ActionButton>
            )
          )}
        </div>
      </div>
    </section>
  );
}
