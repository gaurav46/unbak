import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { WorkerStatus } from '../api/types';
import { PipelineZoneMismatchWarning, WorkerZoneSelector } from './WorkerZoneSelector';

function mkWorker(overrides: Partial<WorkerStatus> & { worker_id: string }): WorkerStatus {
  const now = new Date().toISOString();
  return {
    status: 'online',
    first_seen_at: now,
    last_seen_at: now,
    uptime_secs: 60,
    activity_kind: 'idle',
    active_job_id: null,
    ...overrides,
  };
}

describe('WorkerZoneSelector', () => {
  const workers: WorkerStatus[] = [
    mkWorker({ worker_id: 'w-east-1', zone: 'us-east-vpc', status: 'online' }),
    mkWorker({ worker_id: 'w-eu-1', zone: 'eu-central', status: 'offline' }),
    mkWorker({ worker_id: 'w-default', zone: null, status: 'online' }),
  ];

  it('allows picking known zones, entering a custom zone, and warns when 0 online workers serve the zone', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    const { rerender } = render(
      <WorkerZoneSelector value={null} onChange={onChange} workers={workers} workersLoaded />,
    );

    // Default has 1 online worker -> no warning.
    expect(screen.queryByTestId('worker-zone-zero-online-warning')).not.toBeInTheDocument();

    // Select offline zone -> triggers onChange and displays inline warning when controlled value updates.
    const select = screen.getByTestId('worker-zone-select');
    await user.selectOptions(select, 'eu-central');
    expect(onChange).toHaveBeenCalledWith('eu-central');

    rerender(
      <WorkerZoneSelector value="eu-central" onChange={onChange} workers={workers} workersLoaded />,
    );
    expect(screen.getByTestId('worker-zone-zero-online-warning')).toHaveTextContent(
      /no online workers are currently serving zone eu-central/i,
    );

    // Switch to custom zone and test validation + valid normalization.
    await user.selectOptions(select, '__custom__');
    const customInput = screen.getByTestId('worker-zone-custom-input');
    expect(screen.getByLabelText('Worker Zone (optional) custom name')).toBe(customInput);

    await user.clear(customInput);
    await user.type(customInput, '-bad_zone');
    const errorMessage = screen.getByText(/use lowercase letters, digits, and hyphens/i);
    expect(errorMessage).toBeInTheDocument();

    // Custom input is marked invalid and linked to its polite FieldError live region.
    expect(customInput).toHaveAttribute('aria-invalid', 'true');
    const customDescribedBy = customInput.getAttribute('aria-describedby');
    expect(customDescribedBy).toBeTruthy();
    const errorContainer = document.getElementById(customDescribedBy!);
    expect(errorContainer).toHaveAttribute('aria-live', 'polite');
    expect(errorContainer).toHaveTextContent(/use lowercase letters, digits, and hyphens/i);

    // Primary Select remains valid and carries only the zone hint.
    expect(select).not.toHaveAttribute('aria-invalid');
    const selectDescribedBy = select.getAttribute('aria-describedby');
    expect(selectDescribedBy).toBeTruthy();
    expect(document.getElementById(selectDescribedBy!)).toHaveTextContent(
      /leave as default \(unzoned\)/i,
    );

    await user.clear(customInput);
    await user.type(customInput, 'AP-South-1');
    expect(customInput).not.toHaveAttribute('aria-invalid');
    expect(onChange).toHaveBeenLastCalledWith('ap-south-1');
  });
});

describe('PipelineZoneMismatchWarning', () => {
  it('keeps a persistent empty sr-only role="status" container when zones match and injects text into the same node on mismatch', () => {
    const { rerender } = render(
      <PipelineZoneMismatchWarning
        pipelineZone="us-east-vpc"
        sourceConnectionName="prod-pg"
        sourceConnectionZone="us-east-vpc"
        targetSinkName="analytics-ch"
        targetSinkZone="us-east-vpc"
      />,
    );

    expect(screen.queryByTestId('pipeline-worker-zone-mismatch-warning')).not.toBeInTheDocument();
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    expect(status).toBeEmptyDOMElement();
    expect(status.closest('.sr-only')).not.toBeNull();

    rerender(
      <PipelineZoneMismatchWarning
        pipelineZone="eu-central"
        sourceConnectionName="prod-pg"
        sourceConnectionZone="us-east-vpc"
        targetSinkName="analytics-ch"
        targetSinkZone="eu-central"
      />,
    );

    expect(screen.getByRole('status')).toBe(status);
    expect(status.closest('.sr-only')).toBeNull();
    expect(status).toHaveTextContent(/differs from source connection prod-pg \(us-east-vpc\)/i);
    expect(screen.getByTestId('pipeline-worker-zone-mismatch-warning')).toHaveTextContent(
      /differs from source connection prod-pg \(us-east-vpc\)/i,
    );
  });

  it('warns when pipeline zone differs from source connection or target sink zone', () => {
    const { rerender } = render(
      <PipelineZoneMismatchWarning
        pipelineZone="eu-central"
        sourceConnectionName="prod-pg"
        sourceConnectionZone="us-east-vpc"
        targetSinkName="analytics-ch"
        targetSinkZone="eu-central"
      />,
    );
    expect(screen.getByTestId('pipeline-worker-zone-mismatch-warning')).toHaveTextContent(
      /differs from source connection prod-pg \(us-east-vpc\)/i,
    );

    rerender(
      <PipelineZoneMismatchWarning
        pipelineZone="eu-central"
        sourceConnectionName="prod-pg"
        sourceConnectionZone="us-east-vpc"
        targetSinkName="analytics-ch"
        targetSinkZone={null}
      />,
    );
    expect(screen.getByTestId('pipeline-worker-zone-mismatch-warning')).toHaveTextContent(
      /differs from source connection prod-pg \(us-east-vpc\) and target sink analytics-ch \(Default\)/i,
    );
  });
});
