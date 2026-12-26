import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setRunPollIntervalMs } from '../api/hooks';
import {
  CONN_CLAIMS,
  CONN_CLINICAL,
  PIPELINE_CLAIMS,
  PIPELINE_CLINICAL,
  SINK_CLICKHOUSE,
  SINK_ICEBERG,
} from '../mocks/data';
import { renderAppAs } from '../test/renderApp';

describe('Workspace health strip, inline sparklines, and multi-facet filters', () => {
  beforeEach(() => setRunPollIntervalMs(20));
  afterEach(() => setRunPollIntervalMs(2000));

  it('renders workspace health strip counts and filters pipelines when clicking a status pill', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });

    const healthStrip = screen.getByTestId('workspace-health-strip');
    expect(within(healthStrip).getByTestId('workspace-health-total')).toHaveTextContent('(2)');

    // Stacked health bar is a non-interactive visual summary with role="img" and no nested buttons
    const healthBar = within(healthStrip).getByTestId('workspace-health-bar');
    expect(healthBar).toHaveAttribute('role', 'img');
    expect(within(healthBar).queryByRole('button')).not.toBeInTheDocument();

    // Status pills live in a toggle-button group (not a tablist)
    const pillGroup = within(healthStrip).getByRole('group', {
      name: /filter pipelines by health status/i,
    });
    expect(within(healthStrip).queryByRole('tablist')).not.toBeInTheDocument();
    expect(within(pillGroup).queryByRole('tab')).not.toBeInTheDocument();

    // All pill starts pressed
    const allPill = within(pillGroup).getByTestId('workspace-health-pill-all');
    expect(allPill).toHaveAttribute('aria-pressed', 'true');
    expect(allPill).not.toHaveAttribute('aria-selected');

    // Click Healthy pill; verify filtering + pressed state
    const healthyPill = within(pillGroup).getByTestId('workspace-health-pill-healthy');
    await user.click(healthyPill);
    expect(healthyPill).toHaveAttribute('aria-pressed', 'true');
    expect(allPill).toHaveAttribute('aria-pressed', 'false');

    // Clicking the active pill again resets to All
    await user.click(healthyPill);
    expect(allPill).toHaveAttribute('aria-pressed', 'true');
    expect(healthyPill).toHaveAttribute('aria-pressed', 'false');
    expect(
      await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'claims-to-iceberg-lake' })).toBeInTheDocument();
  });

  it('filters both the health strip and pipeline list by source connection and destination sink, and resets with Clear filters', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });

    // Clear filters button is hidden initially
    expect(screen.queryByTestId('clear-pipeline-filters-btn')).not.toBeInTheDocument();

    // Select Clinical source connection -> only clinical pipeline visible and health strip total becomes (1)
    const sourceSelect = screen.getByTestId('pipeline-connection-filter');
    await user.selectOptions(sourceSelect, CONN_CLINICAL);

    await waitFor(() => {
      expect(
        screen.queryByRole('heading', { name: 'claims-to-iceberg-lake' }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId('workspace-health-total')).toHaveTextContent('(1)');
    });

    // Toolbar Clear filters button is visible while filtered results are shown
    expect(screen.getByTestId('clear-pipeline-filters-btn')).toBeInTheDocument();

    // Also select Iceberg sink (which belongs to claims, not clinical) -> 0 pipelines match
    const sinkSelect = screen.getByTestId('pipeline-sink-filter');
    await user.selectOptions(sinkSelect, SINK_ICEBERG);

    expect(await screen.findByText(/no matching pipelines/i)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId('workspace-health-total')).toHaveTextContent('(0)');
    });
    const emptyHealthBar = screen.getByTestId('workspace-health-bar');
    expect(emptyHealthBar).toHaveAttribute('role', 'img');
    expect(emptyHealthBar).toHaveAttribute('aria-label', 'No pipelines in current filter scope');

    // Click Clear Filters -> resets both dropdowns and restores all pipelines
    const clearBtn = screen.getByRole('button', { name: /clear filters/i });
    await user.click(clearBtn);

    expect(sourceSelect).toHaveValue('');
    expect(sinkSelect).toHaveValue('');
    expect(
      await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId('workspace-health-total')).toHaveTextContent('(2)');
    });

    // Filter by sink directly (ClickHouse)
    await user.selectOptions(sinkSelect, SINK_CLICKHOUSE);
    await waitFor(() => {
      expect(
        screen.queryByRole('heading', { name: 'claims-to-iceberg-lake' }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();
  });

  it('renders inline sparklines on collapsed cards and opens PipelineSyncStatusPanel on click without losing active filters', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    // Apply a source filter first
    const sourceSelect = screen.getByTestId('pipeline-connection-filter');
    await user.selectOptions(sourceSelect, CONN_CLINICAL);
    await waitFor(() => {
      expect(
        screen.queryByRole('heading', { name: 'claims-to-iceberg-lake' }),
      ).not.toBeInTheDocument();
    });

    // Inline sparkline renders with accessible label
    const sparklineBtn = screen.getByTestId(`pipeline-sparkline-${PIPELINE_CLINICAL}`);
    expect(sparklineBtn).toHaveAttribute(
      'aria-label',
      expect.stringMatching(/clinical-lowerenv-to-clickhouse\. Open Status & History\./i),
    );

    // Clicking sparkline opens PipelineSyncStatusPanel while preserving the active connection filter
    const toggleBtn = screen.getByTestId(`pipeline-status-toggle-${PIPELINE_CLINICAL}`);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    await user.click(sparklineBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    expect(
      await screen.findByTestId(`pipeline-sync-summary-empty-${PIPELINE_CLINICAL}`),
    ).toBeInTheDocument();
    expect(sourceSelect).toHaveValue(CONN_CLINICAL);
  });

  it('keeps bulk schedule selection scoped to filtered pipelines', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });

    // Filter to Claims connection only
    await user.selectOptions(screen.getByTestId('pipeline-connection-filter'), CONN_CLAIMS);
    await waitFor(() => {
      expect(
        screen.queryByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
      ).not.toBeInTheDocument();
    });

    // Select the visible Claims pipeline -> bulk schedule bar shows 1 pipeline selected
    const claimsCheckbox = screen.getByRole('checkbox', {
      name: /select pipeline claims-to-iceberg-lake/i,
    });
    await user.click(claimsCheckbox);

    const bulkBar = await screen.findByRole('region', { name: /bulk schedule actions/i });
    expect(within(bulkBar).getByText(/1 pipeline selected/i)).toBeInTheDocument();
    expect(within(bulkBar).getByRole('button', { name: /pause selected/i })).toBeInTheDocument();
    expect(within(bulkBar).getByRole('button', { name: /resume selected/i })).toBeInTheDocument();
    expect(screen.getByTestId(`pipeline-sparkline-${PIPELINE_CLAIMS}`)).toBeInTheDocument();
  });
});
