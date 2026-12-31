import { useRef } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { DiscoveryJob } from '../api/types';
import {
  DiscoveryStatusStrip,
  WORKER_PENDING_TIMEOUT_MS,
  isDiscoveryPendingTimedOut,
} from './DiscoveryStatusStrip';

const BASE_MS = Date.parse('2026-06-15T12:00:00.000Z');
const BASE_ISO = '2026-06-15T12:00:00.000Z';

function makeJob(overrides: Partial<DiscoveryJob> = {}): DiscoveryJob {
  return {
    id: 'job-1',
    connection_id: 'conn-1',
    status: 'pending',
    trigger_source: 'manual',
    requested_by: 'user-1',
    lease_owner: null,
    lease_expires_at: null,
    snapshot_id: null,
    tables_discovered: 0,
    suggestions_registered: 0,
    error_detail: null,
    created_at: BASE_ISO,
    started_at: null,
    finished_at: null,
    ...overrides,
  };
}

interface HarnessProps {
  job: DiscoveryJob;
  nowMs?: number | null;
  pendingTimedOut?: boolean;
  canScan?: boolean;
  isTriggering?: boolean;
  isCancelling?: boolean;
  onRetry?: () => void;
  onCancel?: () => void;
  testId?: string;
  showTriggerBadge?: boolean;
  showCompletedIcon?: boolean;
  bannerSpacingClassName?: string;
  subSecondLabel?: string;
  primaryDisabled?: boolean;
  includeFallbackRef?: boolean;
  showStrip?: boolean;
}

function DiscoveryStatusStripHarness({
  job,
  nowMs = BASE_MS + 5_000,
  pendingTimedOut = false,
  canScan = true,
  isTriggering = false,
  isCancelling = false,
  onRetry = vi.fn(),
  onCancel = vi.fn(),
  testId = 'test-discovery-strip',
  showTriggerBadge = false,
  showCompletedIcon = false,
  bannerSpacingClassName,
  subSecondLabel,
  primaryDisabled = false,
  includeFallbackRef = false,
  showStrip = true,
}: HarnessProps) {
  const primaryRef = useRef<HTMLButtonElement | null>(null);
  const fallbackRef = useRef<HTMLHeadingElement | null>(null);

  return (
    <div id="main-content" tabIndex={-1}>
      <h3 ref={fallbackRef} tabIndex={-1}>
        Connection heading
      </h3>
      <button ref={primaryRef} type="button" disabled={primaryDisabled}>
        Scan Trigger
      </button>
      {showStrip && (
        <DiscoveryStatusStrip
          job={job}
          nowMs={nowMs}
          pendingTimedOut={pendingTimedOut}
          canScan={canScan}
          isTriggering={isTriggering}
          isCancelling={isCancelling}
          onRetry={onRetry}
          onCancel={onCancel}
          primaryFocusRef={primaryRef}
          fallbackFocusRef={includeFallbackRef ? fallbackRef : undefined}
          testId={testId}
          showTriggerBadge={showTriggerBadge}
          showCompletedIcon={showCompletedIcon}
          bannerSpacingClassName={bannerSpacingClassName}
          subSecondLabel={subSecondLabel}
        />
      )}
    </div>
  );
}

describe('isDiscoveryPendingTimedOut', () => {
  it('returns false when job is missing, not pending, clock is null/undefined, or created_at is invalid', () => {
    expect(WORKER_PENDING_TIMEOUT_MS).toBe(15_000);
    expect(isDiscoveryPendingTimedOut(null, BASE_MS + 20_000)).toBe(false);
    expect(isDiscoveryPendingTimedOut(undefined, BASE_MS + 20_000)).toBe(false);
    expect(isDiscoveryPendingTimedOut(makeJob({ status: 'leased' }), BASE_MS + 20_000)).toBe(false);
    expect(isDiscoveryPendingTimedOut(makeJob({ status: 'completed' }), BASE_MS + 20_000)).toBe(
      false,
    );
    expect(isDiscoveryPendingTimedOut(makeJob({ status: 'pending' }), null)).toBe(false);
    expect(isDiscoveryPendingTimedOut(makeJob({ status: 'pending' }), undefined)).toBe(false);
    expect(
      isDiscoveryPendingTimedOut(
        makeJob({ status: 'pending', created_at: 'invalid-date' }),
        BASE_MS + 20_000,
      ),
    ).toBe(false);
  });

  it('evaluates threshold boundaries against WORKER_PENDING_TIMEOUT_MS and custom timeouts', () => {
    const pendingJob = makeJob({ status: 'pending', created_at: BASE_ISO });
    expect(isDiscoveryPendingTimedOut(pendingJob, BASE_MS + 14_999)).toBe(false);
    expect(isDiscoveryPendingTimedOut(pendingJob, BASE_MS + 15_000)).toBe(true);
    expect(isDiscoveryPendingTimedOut(pendingJob, BASE_MS + 30_000)).toBe(true);
    expect(isDiscoveryPendingTimedOut(pendingJob, BASE_MS + 4_999, 5_000)).toBe(false);
    expect(isDiscoveryPendingTimedOut(pendingJob, BASE_MS + 5_000, 5_000)).toBe(true);
  });
});

describe('DiscoveryStatusStrip', () => {
  it('renders pending waiting state and invokes onCancel', async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();

    render(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'pending' })}
        nowMs={BASE_MS + 7_000}
        pendingTimedOut={false}
        onCancel={onCancel}
      />,
    );

    const strip = screen.getByTestId('test-discovery-strip');
    expect(within(strip).getByRole('status')).toHaveTextContent(
      /discovery scan queued — waiting for an active unbak-worker/i,
    );
    expect(within(strip).getByText('7s ago')).toBeInTheDocument();
    expect(within(strip).queryByTestId('discovery-trigger-source')).not.toBeInTheDocument();
    expect(strip.querySelector('.animate-spin')).toBeNull();

    await user.click(within(strip).getByRole('button', { name: /cancel scan/i }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('renders pending timed out state with worker warning and Queued elapsed label', () => {
    render(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'pending' })}
        nowMs={BASE_MS + 20_000}
        pendingTimedOut
        canScan={false}
      />,
    );

    const strip = screen.getByTestId('test-discovery-strip');
    expect(within(strip).getByRole('status')).toHaveTextContent(
      /no active unbak-worker has picked up this scan yet/i,
    );
    expect(within(strip).getByText('Queued 20s ago')).toBeInTheDocument();
    expect(within(strip).queryByRole('button', { name: /cancel scan/i })).not.toBeInTheDocument();
  });

  it('renders leased state with worker name and elapsed time since started_at', () => {
    render(
      <DiscoveryStatusStripHarness
        job={makeJob({
          status: 'leased',
          lease_owner: 'worker-alpha',
          started_at: '2026-06-15T12:00:10.000Z',
        })}
        nowMs={BASE_MS + 25_000}
      />,
    );

    const strip = screen.getByTestId('test-discovery-strip');
    expect(within(strip).getByRole('status')).toHaveTextContent(
      /scanning source via worker-alpha/i,
    );
    expect(within(strip).getByText('15s ago')).toBeInTheDocument();
    expect(within(strip).getByRole('button', { name: /cancel scan/i })).toBeEnabled();
  });

  it('renders cancelled state and invokes onRetry via Scan Again', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    render(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'cancelled', finished_at: BASE_ISO })}
        nowMs={null}
        subSecondLabel="Just now"
        onRetry={onRetry}
      />,
    );

    const strip = screen.getByTestId('test-discovery-strip');
    expect(within(strip).getByRole('status')).toHaveTextContent(/discovery scan cancelled\./i);
    expect(within(strip).getByText('Just now')).toBeInTheDocument();

    await user.click(within(strip).getByRole('button', { name: /scan again/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders completed state with singular/plural copy and optional completed icon', () => {
    const { rerender } = render(
      <DiscoveryStatusStripHarness
        job={makeJob({
          status: 'completed',
          lease_owner: 'worker-01',
          tables_discovered: 1,
          suggestions_registered: 1,
          finished_at: BASE_ISO,
        })}
        nowMs={BASE_MS + 120_000}
        showCompletedIcon
      />,
    );

    const strip = screen.getByTestId('test-discovery-strip');
    expect(within(strip).getByRole('status')).toHaveTextContent(
      /last scan completed by worker-01 · 1 table discovered · 1 classification suggestion ready/i,
    );
    expect(within(strip).getByText('2m ago')).toBeInTheDocument();
    expect(strip.querySelector('svg')).not.toBeNull();

    rerender(
      <DiscoveryStatusStripHarness
        job={makeJob({
          status: 'completed',
          lease_owner: null,
          tables_discovered: 4,
          suggestions_registered: 9,
          finished_at: BASE_ISO,
        })}
        nowMs={BASE_MS + 120_000}
        showCompletedIcon={false}
      />,
    );

    expect(within(strip).getByRole('status')).toHaveTextContent(
      /last scan completed by worker · 4 tables discovered · 9 classification suggestions ready/i,
    );
    expect(strip.querySelector('svg')).toBeNull();
  });

  it('renders failed state with alert role, Retry Scan button, and persistent visually hidden status live region', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    const { rerender } = render(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'failed', error_detail: 'checksum mismatch' })}
        onRetry={onRetry}
      />,
    );

    const strip = screen.getByTestId('test-discovery-strip');
    const statusRegion = within(strip).getByRole('status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toBeEmptyDOMElement();
    expect(statusRegion.parentElement?.parentElement).toHaveClass('sr-only');
    expect(within(strip).getByRole('alert')).toHaveTextContent(
      /discovery scan failed:\s*checksum mismatch/i,
    );

    await user.click(within(strip).getByRole('button', { name: /retry scan/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'failed', error_detail: null })}
        showTriggerBadge
        onRetry={onRetry}
      />,
    );

    expect(within(strip).getByRole('status')).toBe(statusRegion);
    expect(statusRegion).toBeEmptyDOMElement();
    expect(statusRegion.parentElement?.parentElement).toHaveClass('sr-only');
    expect(within(strip).getByTestId('discovery-trigger-source')).toHaveTextContent('Manual scan');
    expect(within(strip).getByRole('alert')).toHaveTextContent(
      /worker reported an error while scanning this source\./i,
    );

    rerender(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'pending' })}
        nowMs={BASE_MS + 5_000}
        onRetry={onRetry}
      />,
    );

    const pendingStatusRegion = within(strip).getByRole('status');
    expect(pendingStatusRegion).toBe(statusRegion);
    expect(pendingStatusRegion).toHaveTextContent(
      /discovery scan queued — waiting for an active unbak-worker/i,
    );
    expect(pendingStatusRegion.parentElement?.parentElement).not.toHaveClass('sr-only');
  });

  it('renders scheduler vs manual trigger badges when showTriggerBadge is enabled', () => {
    const { rerender } = render(
      <DiscoveryStatusStripHarness
        job={makeJob({
          status: 'leased',
          trigger_source: 'scheduler',
          lease_owner: 'worker-sched',
        })}
        showTriggerBadge
      />,
    );

    expect(screen.getByTestId('discovery-trigger-source')).toHaveTextContent('System scheduler');

    rerender(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'leased', trigger_source: 'manual', lease_owner: 'worker-manual' })}
        showTriggerBadge
      />,
    );

    expect(screen.getByTestId('discovery-trigger-source')).toHaveTextContent('Manual scan');
  });

  it('restores focus across status transitions and falls back to fallbackFocusRef when primary is disabled', () => {
    const { rerender } = render(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'leased', lease_owner: 'worker-01' })}
        includeFallbackRef
      />,
    );

    const cancelButton = screen.getByRole('button', { name: /cancel scan/i });
    cancelButton.focus();
    expect(cancelButton).toHaveFocus();

    // Transition leased -> cancelled: Cancel Scan unmounts, focus moves to Scan Again.
    rerender(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'cancelled', finished_at: BASE_ISO })}
        includeFallbackRef
      />,
    );
    const scanAgainButton = screen.getByRole('button', { name: /scan again/i });
    expect(scanAgainButton).toHaveFocus();

    // Transition cancelled -> completed with primary disabled: focus falls back to headingRef.
    rerender(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'completed', finished_at: BASE_ISO })}
        includeFallbackRef
        primaryDisabled
      />,
    );
    expect(screen.getByRole('heading', { name: 'Connection heading' })).toHaveFocus();
  });

  it('restores focus to primaryFocusRef on unmount when focus was inside the strip', () => {
    const { rerender } = render(
      <DiscoveryStatusStripHarness job={makeJob({ status: 'failed', error_detail: 'boom' })} />,
    );

    const retryButton = screen.getByRole('button', { name: /retry scan/i });
    retryButton.focus();
    expect(retryButton).toHaveFocus();

    rerender(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'failed', error_detail: 'boom' })}
        showStrip={false}
      />,
    );
    expect(screen.getByRole('button', { name: 'Scan Trigger' })).toHaveFocus();
  });

  it('keeps focus with aria-disabled and aria-busy on pending Cancel Scan, Scan Again, and Retry Scan and transfers focus on status change', async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    const onRetry = vi.fn();

    const { rerender } = render(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'leased', lease_owner: 'worker-01' })}
        onCancel={onCancel}
        onRetry={onRetry}
      />,
    );

    // 1. Cancel Scan stays focused while pending and blocks duplicate clicks.
    const cancelBtn = screen.getByRole('button', { name: /cancel scan/i });
    await user.click(cancelBtn);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(cancelBtn).toHaveFocus();

    rerender(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'leased', lease_owner: 'worker-01' })}
        isCancelling
        onCancel={onCancel}
        onRetry={onRetry}
      />,
    );
    const cancellingBtn = screen.getByRole('button', { name: /cancelling…/i });
    expect(cancellingBtn).toHaveFocus();
    expect(cancellingBtn).not.toBeDisabled();
    expect(cancellingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(cancellingBtn).toHaveAttribute('aria-busy', 'true');
    await user.click(cancellingBtn);
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Status transitions leased -> cancelled: focus moves to Scan Again.
    rerender(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'cancelled', finished_at: BASE_ISO })}
        isCancelling={false}
        onCancel={onCancel}
        onRetry={onRetry}
      />,
    );
    const scanAgainBtn = screen.getByRole('button', { name: /scan again/i });
    expect(scanAgainBtn).toHaveFocus();

    // 2. Scan Again stays focused while pending, then transfers focus to Cancel Scan when pending job starts.
    await user.click(scanAgainBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);
    rerender(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'cancelled', finished_at: BASE_ISO })}
        isTriggering
        onCancel={onCancel}
        onRetry={onRetry}
      />,
    );
    const startingBtn = screen.getByRole('button', { name: /starting…/i });
    expect(startingBtn).toHaveFocus();
    expect(startingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(startingBtn).toHaveAttribute('aria-busy', 'true');
    await user.click(startingBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'pending' })}
        isTriggering={false}
        onCancel={onCancel}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByRole('button', { name: /cancel scan/i })).toHaveFocus();

    // 3. Retry Scan stays focused while pending, then transfers focus to primaryFocusRef on completion.
    rerender(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'failed', error_detail: 'timeout' })}
        onCancel={onCancel}
        onRetry={onRetry}
      />,
    );
    const retryBtn = screen.getByRole('button', { name: /retry scan/i });
    expect(retryBtn).toHaveFocus();
    await user.click(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(2);

    rerender(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'failed', error_detail: 'timeout' })}
        isTriggering
        onCancel={onCancel}
        onRetry={onRetry}
      />,
    );
    const retryingBtn = screen.getByRole('button', { name: /retrying…/i });
    expect(retryingBtn).toHaveFocus();
    expect(retryingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(retryingBtn).toHaveAttribute('aria-busy', 'true');
    await user.click(retryingBtn);
    expect(onRetry).toHaveBeenCalledTimes(2);

    rerender(
      <DiscoveryStatusStripHarness
        job={makeJob({ status: 'completed', finished_at: BASE_ISO })}
        isTriggering={false}
        onCancel={onCancel}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByRole('button', { name: 'Scan Trigger' })).toHaveFocus();
  });
});
