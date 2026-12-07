import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { App } from '../App';

describe('PipelinesRunsScreen — dry-run plan, live progress, and immutable compliance report', () => {
  it('runs a dry-run plan, displays live worker metrics, and renders the compliance report', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="pipelines" initialRole="Operator" />);

    expect(
      await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();

    // Live run progress panel shows byte budget, leased partitions, rows/s
    expect(screen.getByText(/live run progress/i)).toBeInTheDocument();
    expect(screen.getByText('6 active')).toBeInTheDocument();
    expect(screen.getByText(/148,200 rows\/s/i)).toBeInTheDocument();

    // Trigger Dry Run on the first pipeline (Selective with warnings)
    const dryRunButtons = screen.getAllByRole('button', { name: /dry run \(plan\)/i });
    await user.click(dryRunButtons[0]!);

    const dryRunHeading = await screen.findByRole('heading', { name: /dry-run execution plan/i });
    const dryRunSection = dryRunHeading.closest('section');
    expect(dryRunSection).not.toBeNull();
    expect(within(dryRunSection!).getByText(/read mode: selective/i)).toBeInTheDocument();
    expect(within(dryRunSection!).getByText(/dbo\.ClinicalNotes excluded/i)).toBeInTheDocument();

    // Immutable Compliance Report viewer renders snapshot hash, key refs, canary=0 hits, fuzzy pages
    expect(await screen.findByText(/immutable compliance report/i)).toBeInTheDocument();
    expect(screen.getByText(/canary leak scan: 0 hits \(256 planted\)/i)).toBeInTheDocument();
    expect(screen.getByText('key-lowerenv-tok-v1')).toBeInTheDocument();
    expect(screen.getByText(/3 fuzzy \/ 4,812,900 pages/i)).toBeInTheDocument();

    // Start a new run, then switch back to the earlier run's compliance report via View Report
    const startButtons = screen.getAllByRole('button', { name: /start run/i });
    await user.click(startButtons[0]!);
    expect(await screen.findByText('run-20261206-003')).toBeInTheDocument();

    const runHistorySection = screen
      .getByRole('heading', { name: /run history/i })
      .closest('section');
    expect(runHistorySection).not.toBeNull();
    const viewReportButtons = within(runHistorySection!).getAllByRole('button', {
      name: /view report/i,
    });
    expect(viewReportButtons.length).toBeGreaterThanOrEqual(2);
    await user.click(viewReportButtons[1]!);
    expect(await screen.findByText(/run run-20261205-001/i)).toBeInTheDocument();
  });

  it('disables Start Run for Viewer role while still allowing dry-run plans', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="pipelines" initialRole="Viewer" />);

    await screen.findByRole('heading', { name: 'clinical-prod-to-iceberg' });

    const startButtons = screen.getAllByRole('button', { name: /start run/i });
    for (const btn of startButtons) {
      expect(btn).toBeDisabled();
    }

    const dryRunButtons = screen.getAllByRole('button', { name: /dry run \(plan\)/i });
    await user.click(dryRunButtons[1]!);
    expect(await screen.findByText(/read mode: streaming/i)).toBeInTheDocument();
  });
});
