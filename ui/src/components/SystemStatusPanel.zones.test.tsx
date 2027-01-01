import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { server } from '../mocks/server';
import { SystemStatusPanel } from './SystemStatusPanel';

function renderPanel() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <LiveAnnouncerProvider>
        <SystemStatusPanel />
      </LiveAnnouncerProvider>
    </QueryClientProvider>,
  );
}

describe('SystemStatusPanel worker zones', () => {
  it('renders Zone column, per-zone health chips, Zone filter, and inline amber remediation for 0-online zones', async () => {
    const user = userEvent.setup();
    const now = Date.now();
    server.use(
      http.get(`${API_BASE}/system/status`, () =>
        HttpResponse.json({
          storage_mode: 'postgres',
          ephemeral: false,
          ignored_database_url: false,
          active_workers_count: 3,
          worker_fleet_status: 'healthy',
          last_worker_seen_at: new Date(now - 2_000).toISOString(),
        }),
      ),
      http.get(`${API_BASE}/system/workers`, () =>
        HttpResponse.json([
          {
            worker_id: 'worker-prod-east-1',
            zone: 'us-east-vpc',
            status: 'online',
            first_seen_at: new Date(now - 7200_000).toISOString(),
            last_seen_at: new Date(now - 2_000).toISOString(),
            uptime_secs: 7200,
            activity_kind: 'idle',
            active_job_id: null,
          },
          {
            worker_id: 'worker-prod-east-2',
            zone: 'us-east-vpc',
            status: 'online',
            first_seen_at: new Date(now - 3600_000).toISOString(),
            last_seen_at: new Date(now - 3_000).toISOString(),
            uptime_secs: 3600,
            activity_kind: 'idle',
            active_job_id: null,
          },
          {
            worker_id: 'worker-eu-1',
            zone: 'eu-central',
            status: 'offline',
            first_seen_at: new Date(now - 7200_000).toISOString(),
            last_seen_at: new Date(now - 300_000).toISOString(),
            uptime_secs: 0,
            activity_kind: 'idle',
            active_job_id: null,
          },
          {
            worker_id: 'worker-default-1',
            zone: null,
            status: 'online',
            first_seen_at: new Date(now - 1800_000).toISOString(),
            last_seen_at: new Date(now - 1_000).toISOString(),
            uptime_secs: 1800,
            activity_kind: 'idle',
            active_job_id: null,
          },
        ]),
      ),
    );

    renderPanel();

    // Per-zone summary strip shows amber eu-central chip, healthy us-east-vpc chip, and Default chip.
    const strip = await screen.findByTestId('worker-zone-summary-strip');
    expect(within(strip).getByTestId('worker-zone-chip-eu-central')).toHaveTextContent(
      /eu-central.*0 online \(1 offline\)/i,
    );
    expect(within(strip).getByTestId('worker-zone-chip-us-east-vpc')).toHaveTextContent(
      /us-east-vpc.*2 online/i,
    );
    expect(within(strip).getByTestId('worker-zone-chip-__default__')).toHaveTextContent(
      /default \(unzoned\).*1 online/i,
    );

    // Inline amber remediation banner for eu-central includes --zone 'eu-central'
    // without mounting a dynamic role="status" inside the mapped card.
    const remediation = screen.getByTestId('worker-zone-remediation-eu-central');
    expect(remediation).toHaveTextContent(/no online workers in zone eu-central/i);
    expect(within(remediation).queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByTestId('worker-zone-remediation-command-eu-central')).toHaveTextContent(
      "--zone 'eu-central'",
    );

    // Persistent LiveAnnouncerProvider announces the offline remediation zone once.
    const liveAnnouncer = screen.getByTestId('live-announcer');
    const initialAnnouncement = liveAnnouncer.textContent;
    expect(initialAnnouncement).toMatch(/no online workers in zone eu-central/i);

    // Refreshing with unchanged offline zone keys must not repeat/mutate the announcement.
    await user.click(screen.getByRole('button', { name: /^refresh$/i }));
    expect(screen.getByTestId('worker-zone-remediation-eu-central')).toBeInTheDocument();
    expect(liveAnnouncer.textContent).toBe(initialAnnouncement);

    // Zone column shows named zone badge and Default for unzoned worker.
    expect(
      screen.getByRole('table', { name: 'Tracked unbak-worker instances' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('system-status-worker-zone-worker-prod-east-1')).toHaveTextContent(
      'us-east-vpc',
    );
    expect(screen.getByTestId('system-status-worker-zone-worker-default-1')).toHaveTextContent(
      'Default',
    );

    // Clicking the us-east-vpc chip filters to only us-east-vpc workers and hides eu-central remediation.
    const usEastChip = within(strip).getByTestId('worker-zone-chip-us-east-vpc');
    expect(usEastChip).toHaveAttribute('aria-pressed', 'false');
    expect(usEastChip.querySelector('svg')).toBeNull();

    await user.click(usEastChip);
    expect(usEastChip).toHaveAttribute('aria-pressed', 'true');
    expect(usEastChip).toHaveClass('border-primary', 'ring-2', 'ring-primary', 'ring-offset-1');
    expect(usEastChip).not.toHaveClass('ring-primary/40');
    const checkIcon = usEastChip.querySelector('svg');
    expect(checkIcon).not.toBeNull();
    expect(checkIcon).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByText('worker-prod-east-1')).toBeInTheDocument();
    expect(screen.getByText('worker-prod-east-2')).toBeInTheDocument();
    expect(screen.queryByText('worker-eu-1')).not.toBeInTheDocument();
    expect(screen.queryByText('worker-default-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('worker-zone-remediation-eu-central')).not.toBeInTheDocument();

    // Selecting Zone: Default from dropdown filters to unzoned workers only.
    const zoneSelect = screen.getByLabelText(/filter workers by zone/i);
    await user.selectOptions(zoneSelect, '__default__');
    expect(screen.getByText('worker-default-1')).toBeInTheDocument();
    expect(screen.queryByText('worker-prod-east-1')).not.toBeInTheDocument();
  });

  it('includes --zone in the full offline remediation command when a worker zone is entered', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/system/status`, () =>
        HttpResponse.json({
          storage_mode: 'postgres',
          ephemeral: false,
          ignored_database_url: false,
          active_workers_count: 0,
          worker_fleet_status: 'offline',
          last_worker_seen_at: null,
        }),
      ),
      http.get(`${API_BASE}/system/workers`, () => HttpResponse.json([])),
    );

    renderPanel();

    const remediation = await screen.findByTestId('worker-offline-remediation');
    expect(remediation).toHaveTextContent(
      /platform admin or worker service account token \(worker:execute\)/i,
    );
    expect(remediation).not.toHaveTextContent(/operator api token/i);
    const zoneInput = within(remediation).getByLabelText(/worker zone \(optional\)/i);
    await user.type(zoneInput, 'us-west-vpc');
    expect(within(remediation).getByTestId('worker-remediation-command')).toHaveTextContent(
      "--zone 'us-west-vpc'",
    );
  });
});
