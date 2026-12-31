import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { WorkerStatus } from '../api/types';
import { validateWorkerZone } from '../lib/workerZone';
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

function ControlledWorkerZoneSelector({
  initialValue = null,
  onChangeSpy,
  workers,
  workersLoaded = true,
  error,
}: {
  initialValue?: string | null;
  onChangeSpy?: (zone: string | null) => void;
  workers: WorkerStatus[];
  workersLoaded?: boolean;
  error?: string | null;
}) {
  const [value, setValue] = useState<string | null>(initialValue);
  return (
    <WorkerZoneSelector
      value={value}
      onChange={(next) => {
        setValue(next);
        onChangeSpy?.(next);
      }}
      error={error}
      workers={workers}
      workersLoaded={workersLoaded}
    />
  );
}

describe('WorkerZoneSelector', () => {
  const workers: WorkerStatus[] = [
    mkWorker({ worker_id: 'w-east-1', zone: 'us-east-vpc', status: 'online' }),
    mkWorker({ worker_id: 'w-eu-1', zone: 'eu-central', status: 'offline' }),
    mkWorker({ worker_id: 'w-default', zone: null, status: 'online' }),
  ];

  it('propagates raw custom drafts on every edit, clears errors on known/default selection, and warns when 0 online workers serve a valid zone', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    render(
      <ControlledWorkerZoneSelector
        initialValue={null}
        onChangeSpy={onChange}
        workers={workers}
        workersLoaded
      />,
    );

    // Default has 1 online worker -> no warning.
    expect(screen.queryByTestId('worker-zone-zero-online-warning')).not.toBeInTheDocument();

    // Select offline zone -> triggers onChange and displays inline warning.
    const select = screen.getByTestId('worker-zone-select');
    await user.selectOptions(select, 'eu-central');
    expect(onChange).toHaveBeenCalledWith('eu-central');
    expect(screen.getByTestId('worker-zone-zero-online-warning')).toHaveTextContent(
      /no online workers are currently serving zone eu-central/i,
    );

    // Switch to custom zone and type an invalid tag: raw value propagates and inline error shows.
    await user.selectOptions(select, '__custom__');
    const customInput = screen.getByTestId('worker-zone-custom-input');
    expect(screen.getByLabelText('Worker Zone (optional) custom name')).toBe(customInput);

    await user.clear(customInput);
    expect(onChange).toHaveBeenLastCalledWith(null);
    await user.type(customInput, '-bad_zone');
    expect(onChange).toHaveBeenLastCalledWith('-bad_zone');
    const errorMessage = screen.getByText(/use lowercase letters, digits, and hyphens/i);
    expect(errorMessage).toBeInTheDocument();

    // Zero-online warning is suppressed while the custom draft is invalid.
    expect(screen.queryByTestId('worker-zone-zero-online-warning')).not.toBeInTheDocument();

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

    // Typing a valid custom zone propagates the raw string and clears the error.
    await user.clear(customInput);
    await user.type(customInput, 'AP-South-1');
    expect(customInput).not.toHaveAttribute('aria-invalid');
    expect(onChange).toHaveBeenLastCalledWith('AP-South-1');
    expect(screen.getByTestId('worker-zone-zero-online-warning')).toHaveTextContent(
      /no online workers are currently serving zone ap-south-1/i,
    );

    // Switching back from an invalid custom draft to Default clears the error and exits custom mode.
    await user.clear(customInput);
    await user.type(customInput, 'EU_Central');
    expect(customInput).toHaveAttribute('aria-invalid', 'true');

    await user.selectOptions(select, '');
    expect(onChange).toHaveBeenLastCalledWith(null);
    expect(screen.queryByTestId('worker-zone-custom-input')).not.toBeInTheDocument();
    expect(
      screen.queryByText(/use lowercase letters, digits, and hyphens/i),
    ).not.toBeInTheDocument();
  });

  it('displays an explicit parent error prop on the custom input when in custom mode', async () => {
    const user = userEvent.setup();
    render(
      <ControlledWorkerZoneSelector
        initialValue={null}
        workers={workers}
        error="Parent validation error"
      />,
    );

    await user.selectOptions(screen.getByTestId('worker-zone-select'), '__custom__');
    const customInput = screen.getByTestId('worker-zone-custom-input');
    expect(customInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('Parent validation error')).toBeInTheDocument();
  });

  it('propagates raw invalid drafts to parent forms, excludes invalid drafts from dropdown options, hides zero-online warning, and blocks parent submission', async () => {
    const user = userEvent.setup();
    const submitted: Array<string | null> = [];

    function ControlledParentForm() {
      const [zone, setZone] = useState<string | null>(null);
      const validation = validateWorkerZone(zone ?? '');
      return (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!validation.ok) {
              document.getElementById('parent-zone-custom')?.focus();
              return;
            }
            submitted.push(validation.value);
          }}
        >
          <WorkerZoneSelector
            id="parent-zone"
            value={zone}
            onChange={setZone}
            error={!validation.ok ? validation.error : null}
            workers={workers}
            workersLoaded
          />
          <button type="submit">Submit</button>
        </form>
      );
    }

    render(<ControlledParentForm />);

    const select = screen.getByTestId('worker-zone-select');
    await user.selectOptions(select, '__custom__');
    const customInput = screen.getByTestId('worker-zone-custom-input');

    // Typing an invalid draft propagates it to parent state, keeps it out of dropdown options,
    // hides the zero-online warning, and blocks parent form submission.
    await user.type(customInput, 'us-east-');
    expect(customInput).toHaveValue('us-east-');
    expect(customInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByTestId('worker-zone-zero-online-warning')).not.toBeInTheDocument();
    const optionValues = Array.from(select.querySelectorAll('option')).map((opt) => opt.value);
    expect(optionValues).not.toContain('us-east-');

    await user.click(screen.getByRole('button', { name: 'Submit' }));
    expect(submitted).toEqual([]);
    expect(customInput).toHaveFocus();

    // Switching back to Default clears the invalid draft and submits null.
    await user.selectOptions(select, '');
    expect(screen.queryByTestId('worker-zone-custom-input')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    expect(submitted).toEqual([null]);

    // Entering an invalid draft then fixing to AP-South-1 submits normalized ap-south-1.
    await user.selectOptions(select, '__custom__');
    const reopenedCustom = screen.getByTestId('worker-zone-custom-input');
    await user.type(reopenedCustom, '-bad_zone');
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    expect(submitted).toEqual([null]);
    expect(reopenedCustom).toHaveFocus();

    await user.clear(reopenedCustom);
    await user.type(reopenedCustom, 'AP-South-1');
    expect(reopenedCustom).not.toHaveAttribute('aria-invalid');
    expect(screen.getByTestId('worker-zone-zero-online-warning')).toHaveTextContent(
      /no online workers are currently serving zone ap-south-1/i,
    );
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    expect(submitted).toEqual([null, 'ap-south-1']);
  });
});

describe('PipelineZoneMismatchWarning', () => {
  it('ignores invalid raw pipelineZone drafts and resumes mismatch evaluation once valid', () => {
    const { rerender } = render(
      <PipelineZoneMismatchWarning
        pipelineZone="-bad_zone"
        sourceConnectionName="prod-pg"
        sourceConnectionZone="us-east-vpc"
        targetSinkName="analytics-ch"
        targetSinkZone="us-east-vpc"
      />,
    );

    expect(screen.queryByTestId('pipeline-worker-zone-mismatch-warning')).not.toBeInTheDocument();

    rerender(
      <PipelineZoneMismatchWarning
        pipelineZone="us-east-"
        sourceConnectionName="prod-pg"
        sourceConnectionZone="us-east-vpc"
        targetSinkName="analytics-ch"
        targetSinkZone="us-east-vpc"
      />,
    );

    expect(screen.queryByTestId('pipeline-worker-zone-mismatch-warning')).not.toBeInTheDocument();

    rerender(
      <PipelineZoneMismatchWarning
        pipelineZone="AP-South-1"
        sourceConnectionName="prod-pg"
        sourceConnectionZone="us-east-vpc"
        targetSinkName="analytics-ch"
        targetSinkZone="us-east-vpc"
      />,
    );

    expect(screen.getByTestId('pipeline-worker-zone-mismatch-warning')).toHaveTextContent(
      /selected pipeline zone ap-south-1 differs from source connection prod-pg \(us-east-vpc\) and target sink analytics-ch \(us-east-vpc\)/i,
    );
  });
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

  it('suppresses mismatch warnings while pipelineZone is an invalid custom draft', () => {
    render(
      <PipelineZoneMismatchWarning
        pipelineZone="EU_Central"
        sourceConnectionName="prod-pg"
        sourceConnectionZone="us-east-vpc"
        targetSinkName="analytics-ch"
        targetSinkZone="us-east-vpc"
      />,
    );

    expect(screen.queryByTestId('pipeline-worker-zone-mismatch-warning')).not.toBeInTheDocument();
    const status = screen.getByRole('status');
    expect(status).toBeEmptyDOMElement();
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

describe('WorkerZoneSelector external value reset sync', () => {
  it('exits custom mode when parent externally resets value to a valid zone or null', async () => {
    const user = userEvent.setup();
    const workers = [mkWorker({ worker_id: 'w1', zone: 'us-east-vpc' })];
    const { rerender } = render(
      <WorkerZoneSelector value="us-east-vpc" onChange={vi.fn()} workers={workers} workersLoaded />,
    );

    await user.selectOptions(screen.getByTestId('worker-zone-select'), '__custom__');
    expect(screen.getByTestId('worker-zone-custom-input')).toBeInTheDocument();

    // External reset to null (e.g. discard changes or endpoint change) exits custom mode.
    rerender(
      <WorkerZoneSelector value={null} onChange={vi.fn()} workers={workers} workersLoaded />,
    );
    expect(screen.queryByTestId('worker-zone-custom-input')).not.toBeInTheDocument();
    expect(screen.getByTestId('worker-zone-select')).toHaveValue('');
  });
});
