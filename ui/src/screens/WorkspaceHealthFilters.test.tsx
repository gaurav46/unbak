import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { setRunPollIntervalMs } from '../api/hooks';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { SessionProvider } from '../context/SessionContext';
import { ThemeProvider } from '../context/ThemeContext';
import {
  CONN_CLAIMS,
  CONN_CLINICAL,
  PIPELINE_CLAIMS,
  PIPELINE_CLINICAL,
  SINK_CLICKHOUSE,
  SINK_ICEBERG,
} from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import { PipelinesRunsScreen } from './PipelinesRunsScreen';

function renderPipelinesScreenWithQueryClient() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const utils = render(
    <ThemeProvider>
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <SessionProvider initialSession={issueMockSession('casey.admin')}>
            <PipelinesRunsScreen selectedPolicyId={null} />
          </SessionProvider>
        </QueryClientProvider>
      </LiveAnnouncerProvider>
    </ThemeProvider>,
  );
  return { ...utils, queryClient };
}

describe('Workspace health strip, inline sparklines, and multi-facet filters', () => {
  beforeEach(() => setRunPollIntervalMs(20));
  afterEach(() => setRunPollIntervalMs(2000));

  it('renders workspace health strip counts with role="group" + aria-pressed pills and filters pipelines on click', async () => {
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

  it('shows dash placeholders and loading sparklines while /pipelines/health-summary is loading initially', async () => {
    let releaseHealth!: () => void;
    const healthGate = new Promise<void>((resolve) => {
      releaseHealth = resolve;
    });
    server.use(
      http.get(`${API_BASE}/pipelines/health-summary`, async () => {
        await healthGate;
        return undefined;
      }),
    );

    renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });

    const healthStrip = screen.getByTestId('workspace-health-strip');
    expect(within(healthStrip).getByTestId('workspace-health-total')).toHaveTextContent('(…)');
    expect(within(healthStrip).getByTestId('workspace-health-bar-loading')).toBeInTheDocument();

    // Status pills show "-" placeholders instead of "0"
    expect(within(healthStrip).getByTestId('workspace-health-pill-all')).toHaveTextContent('All -');
    expect(within(healthStrip).getByTestId('workspace-health-pill-failing')).toHaveTextContent(
      'Failing -',
    );
    expect(within(healthStrip).getByTestId('workspace-health-pill-healthy')).toHaveTextContent(
      'Healthy -',
    );
    expect(within(healthStrip).getByTestId('workspace-health-pill-never_run')).toHaveTextContent(
      'Never run -',
    );

    // Sparklines show loading copy instead of "Never run"
    expect(screen.getByTestId(`pipeline-sparkline-caption-${PIPELINE_CLINICAL}`)).toHaveTextContent(
      'Loading run history...',
    );
    expect(screen.getByTestId(`pipeline-sparkline-caption-${PIPELINE_CLAIMS}`)).toHaveTextContent(
      'Loading run history...',
    );

    releaseHealth();

    await waitFor(() => {
      expect(within(healthStrip).getByTestId('workspace-health-total')).toHaveTextContent('(2)');
    });
    expect(
      screen.getByTestId(`pipeline-sparkline-caption-${PIPELINE_CLINICAL}`),
    ).not.toHaveTextContent('Loading run history...');
  });

  it('renders compact error banner with Retry and clickable "Health unavailable" sparklines on HTTP 500, and recovers on Retry', async () => {
    const user = userEvent.setup();
    let failHealth = true;
    server.use(
      http.get(`${API_BASE}/pipelines/health-summary`, () => {
        if (failHealth) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Health summary backend failure' } },
            { status: 500 },
          );
        }
        return undefined;
      }),
    );

    renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });

    const healthStrip = screen.getByTestId('workspace-health-strip');
    const errorAlert = await within(healthStrip).findByRole('alert');
    expect(within(healthStrip).getByTestId('workspace-health-total')).toHaveTextContent('(–)');
    expect(errorAlert).toHaveTextContent('Health summary unavailable');
    expect(errorAlert).toHaveTextContent('Health summary backend failure');

    // Zero pills must not appear during error state
    expect(within(healthStrip).queryByTestId('workspace-health-pill-all')).not.toBeInTheDocument();
    expect(
      within(healthStrip).queryByTestId('workspace-health-pill-failing'),
    ).not.toBeInTheDocument();

    // Every sparkline shows "Health unavailable" instead of "Never run" and stays clickable
    const clinicalCaption = screen.getByTestId(`pipeline-sparkline-caption-${PIPELINE_CLINICAL}`);
    const claimsCaption = screen.getByTestId(`pipeline-sparkline-caption-${PIPELINE_CLAIMS}`);
    expect(clinicalCaption).toHaveTextContent('Health unavailable');
    expect(claimsCaption).toHaveTextContent('Health unavailable');
    expect(clinicalCaption).not.toHaveTextContent('Never run');

    const clinicalSparkline = screen.getByTestId(`pipeline-sparkline-${PIPELINE_CLINICAL}`);
    const toggleBtn = screen.getByTestId(`pipeline-status-toggle-${PIPELINE_CLINICAL}`);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    await user.click(clinicalSparkline);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');

    // Retry recovers both WorkspaceHealthStrip and sparklines
    failHealth = false;
    await user.click(within(errorAlert).getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(within(healthStrip).getByTestId('workspace-health-total')).toHaveTextContent('(2)');
    });
    expect(within(healthStrip).queryByTestId('workspace-health-error')).not.toBeInTheDocument();
    expect(within(healthStrip).getByTestId('workspace-health-pill-all')).toBeInTheDocument();
    expect(
      screen.getByTestId(`pipeline-sparkline-caption-${PIPELINE_CLINICAL}`),
    ).not.toHaveTextContent('Health unavailable');
  });

  it('shows a compact stale-data warning banner above the strip when a refresh fails after prior counts loaded', async () => {
    const user = userEvent.setup();
    let failHealth = false;
    server.use(
      http.get(`${API_BASE}/pipelines/health-summary`, () => {
        if (failHealth) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Temporary refresh outage' } },
            { status: 500 },
          );
        }
        return undefined;
      }),
    );

    const { queryClient } = renderPipelinesScreenWithQueryClient();

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    const healthStrip = screen.getByTestId('workspace-health-strip');
    await waitFor(() => {
      expect(within(healthStrip).getByTestId('workspace-health-total')).toHaveTextContent('(2)');
    });

    failHealth = true;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['pipeline-health-summary'] });
    });

    const warningBanner = await within(healthStrip).findByTestId('workspace-health-stale-warning');
    expect(warningBanner).toHaveAttribute('role', 'alert');
    expect(warningBanner).toHaveTextContent('Health summary may be stale');
    expect(warningBanner).toHaveTextContent('Temporary refresh outage');
    // Stale counts remain visible underneath the warning banner
    expect(within(healthStrip).getByTestId('workspace-health-pill-all')).toHaveTextContent('All 2');

    failHealth = false;
    await user.click(within(warningBanner).getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(
        within(healthStrip).queryByTestId('workspace-health-stale-warning'),
      ).not.toBeInTheDocument();
    });
  });

  it('reconciles connectionFilter and sinkFilter automatically when a filtered source or sink is deleted', async () => {
    const user = userEvent.setup();
    let omitClinicalConnection = false;
    let omitClickhouseSink = false;

    server.use(
      http.get(`${API_BASE}/connections`, () => {
        if (!omitClinicalConnection) return undefined;
        return HttpResponse.json([
          {
            id: CONN_CLAIMS,
            name: 'claims-prod-pg',
            kind: 'postgres',
            config: { host: 'claims.synthetic.example' },
            secret_id: null,
            created_at: '2026-01-01T00:00:00Z',
          },
        ]);
      }),
      http.get(`${API_BASE}/sinks`, () => {
        if (!omitClickhouseSink) return undefined;
        return HttpResponse.json([
          {
            id: SINK_ICEBERG,
            name: 'iceberg-lake',
            kind: 'iceberg',
            config: { warehouse_root: '/tmp/iceberg' },
            secret_id: null,
            created_at: '2026-01-01T00:00:00Z',
          },
        ]);
      }),
    );

    const { queryClient } = renderPipelinesScreenWithQueryClient();

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });

    const sourceSelect = screen.getByTestId('pipeline-connection-filter');
    const sinkSelect = screen.getByTestId('pipeline-sink-filter');

    await user.selectOptions(sourceSelect, CONN_CLINICAL);
    await user.selectOptions(sinkSelect, SINK_CLICKHOUSE);
    expect(sourceSelect).toHaveValue(CONN_CLINICAL);
    expect(sinkSelect).toHaveValue(SINK_CLICKHOUSE);

    // Delete the active source connection and refresh the connections query
    omitClinicalConnection = true;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['connections'] });
    });
    await waitFor(() => {
      expect(sourceSelect).toHaveValue('');
    });
    expect(sinkSelect).toHaveValue(SINK_CLICKHOUSE);

    // Delete the active destination sink and refresh the sinks query
    omitClickhouseSink = true;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['sinks'] });
    });
    await waitFor(() => {
      expect(sinkSelect).toHaveValue('');
    });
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
    expect(
      screen.getByText(
        /no pipelines match the current health status, source connection, destination sink, schedule status, search text, or tag filters\./i,
      ),
    ).toBeInTheDocument();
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
