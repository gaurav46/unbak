import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { emitSimulatedRemotePacket, resetMockRealtimeBus } from '../lib/realtime/mockRealtimeBus';
import { resetMockState, setMockWorkers } from '../mocks/handlers';
import { renderAppAs } from '../test/renderApp';

describe('WorkerFleetStatus and System Status', () => {
  afterEach(() => {
    resetMockRealtimeBus();
    resetMockState();
    window.sessionStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  it('shows live worker fleet pill, opens System Status popover, displays rail indicator, and navigates to System Status tab', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');

    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const pill = await screen.findByTestId('worker-fleet-header-pill');
    await screen.findByText(/workers:\s*2 online/i);
    expect(pill).toHaveTextContent(/workers:\s*2 online/i);
    expect(pill).toHaveAttribute('aria-expanded', 'false');

    const railIndicator = screen.getByTestId('rail-worker-fleet-indicator');
    expect(railIndicator).toHaveTextContent(/2 workers/i);

    await user.click(pill);
    expect(pill).toHaveAttribute('aria-expanded', 'true');

    const popover = await screen.findByTestId('system-status-popover');
    expect(within(popover).getByText(/control plane api/i)).toBeInTheDocument();
    expect(within(popover).getByText('Healthy')).toBeInTheDocument();
    expect(within(popover).getByText(/storage:/i)).toBeInTheDocument();
    expect(within(popover).getByText('In-memory')).toBeInTheDocument();
    expect(await within(popover).findByText('worker-prod-east-1')).toBeInTheDocument();
    expect(within(popover).getByText('worker-prod-east-2')).toBeInTheDocument();

    const openTabButton = within(popover).getByRole('button', { name: /open system status tab/i });
    await user.click(openTabButton);

    expect(
      await screen.findByRole('heading', { name: 'Security & Audit', level: 1 }),
    ).toBeVisible();
    expect(await screen.findByTestId('system-status-panel')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: /worker instances/i })).toBeInTheDocument();
  });

  it('displays non-blocking offline warning banner on Connections and Pipelines when zero workers are active', async () => {
    setMockWorkers([]);

    const { unmount } = renderAppAs('alex.steward', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const pill = await screen.findByTestId('worker-fleet-header-pill');
    await screen.findByText(/0 workers online/i);
    expect(pill).toHaveTextContent(/0 workers online/i);

    const railIndicator = screen.getByTestId('rail-worker-fleet-indicator');
    expect(railIndicator).toHaveTextContent(/0 workers/i);

    const connBanner = await screen.findByTestId('worker-offline-preflight-banner');
    expect(connBanner).toHaveTextContent(/no active unbak-worker instances online/i);
    expect(connBanner).toHaveTextContent(/connection tests and snapshot discovery scans/i);

    unmount();
    window.history.replaceState(null, '', '/');

    renderAppAs('alex.steward', 'pipelines');
    await screen.findByRole('heading', { name: /pipelines/i, level: 2 });

    const pipeBanner = await screen.findByTestId('worker-offline-preflight-banner');
    expect(pipeBanner).toHaveTextContent(/no active unbak-worker instances online/i);
    expect(pipeBanner).toHaveTextContent(/pipeline runs/i);
  });

  it('updates worker fleet pill in real time on worker_fleet_updated events without reload', async () => {
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const pill = await screen.findByTestId('worker-fleet-header-pill');
    await screen.findByText(/workers:\s*2 online/i);
    expect(pill).toHaveTextContent(/workers:\s*2 online/i);

    setMockWorkers([]);
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: 'evt-worker-fleet-101',
          seq: 101,
          kind: 'worker_fleet_updated',
          screen: 'security',
          resource_kind: 'worker_fleet',
          resource_id: 'worker-prod-east-1',
          actor_id: null,
          actor_role: 'system',
          actor_username: 'system',
          severity: 'warning',
          summary: 'Worker fleet offline (0 online)',
          occurred_at: new Date().toISOString(),
        },
      });
    });

    await screen.findByText(/0 workers online/i);
    expect(screen.getByTestId('worker-offline-preflight-banner')).toBeInTheDocument();
  });

  it('filters workers by ID and health status in the System Status tab and shows offline remediation when none are online', async () => {
    const user = userEvent.setup();
    const now = Date.now();
    setMockWorkers([
      {
        worker_id: 'worker-alpha-1',
        status: 'online',
        first_seen_at: new Date(now - 3600_000).toISOString(),
        last_seen_at: new Date(now - 2_000).toISOString(),
        uptime_secs: 3600,
        activity_kind: 'partition',
        active_job_id: 'run-42',
      },
      {
        worker_id: 'worker-beta-2',
        status: 'stale',
        first_seen_at: new Date(now - 7200_000).toISOString(),
        last_seen_at: new Date(now - 30_000).toISOString(),
        uptime_secs: 7200,
        activity_kind: 'idle',
        active_job_id: null,
      },
    ]);

    const { unmount } = renderAppAs('casey.admin', 'security');
    const systemTab = await screen.findByRole('tab', { name: /system status/i });
    await user.click(systemTab);

    await screen.findByTestId('system-status-panel');
    expect(await screen.findByText('worker-alpha-1')).toBeInTheDocument();
    expect(screen.getByText('worker-beta-2')).toBeInTheDocument();

    const statusSelect = screen.getByLabelText(/filter workers by health status/i);
    await user.selectOptions(statusSelect, 'stale');
    expect(screen.queryByText('worker-alpha-1')).not.toBeInTheDocument();
    expect(screen.getByText('worker-beta-2')).toBeInTheDocument();

    await user.selectOptions(statusSelect, 'all');
    const searchInput = screen.getByLabelText(/filter workers by id or activity/i);
    await user.type(searchInput, 'alpha');
    expect(screen.getByText('worker-alpha-1')).toBeInTheDocument();
    expect(screen.queryByText('worker-beta-2')).not.toBeInTheDocument();

    unmount();
    window.history.replaceState(null, '', '/');

    setMockWorkers([]);
    renderAppAs('casey.admin', 'security');
    const systemTabOffline = await screen.findByRole('tab', { name: /system status/i });
    await user.click(systemTabOffline);

    expect(await screen.findByTestId('worker-offline-remediation')).toBeInTheDocument();
    expect(screen.getByText(/unbak-worker --server/i)).toBeInTheDocument();
  });

  it('lets Data Steward open System Status from WorkerOfflineBanner and WorkerFleetHeaderControl without permission errors', async () => {
    const user = userEvent.setup();
    setMockWorkers([]);

    const { unmount } = renderAppAs('alex.steward', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const banner = await screen.findByTestId('worker-offline-preflight-banner');
    const openStatusBtn = within(banner).getByRole('button', { name: /open system status/i });
    expect(openStatusBtn).toHaveClass('transition-colors');
    expect(openStatusBtn).not.toHaveClass('transition-colors:bg-amber-900');

    await user.click(openStatusBtn);

    expect(
      await screen.findByRole('heading', { name: 'Security & Audit', level: 1 }),
    ).toBeVisible();
    expect(window.location.pathname + window.location.search).toBe('/security?tab=system');
    expect(await screen.findByTestId('system-status-panel')).toBeInTheDocument();
    expect(await screen.findByTestId('worker-offline-remediation')).toBeInTheDocument();
    expect(screen.getByTestId('security-tabs-permission-note')).toHaveTextContent(
      /audit log, pqc keys, and alert channels require security permissions/i,
    );
    expect(screen.queryByRole('tab', { name: /audit log/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /pqc key management/i })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('tab', { name: /alert channels & webhooks/i }),
    ).not.toBeInTheDocument();

    unmount();
    window.history.replaceState(null, '', '/');

    renderAppAs('alex.steward', 'pipelines');
    await screen.findByRole('heading', { name: /pipelines/i, level: 2 });

    const pill = await screen.findByTestId('worker-fleet-header-pill');
    await user.click(pill);
    const popover = await screen.findByTestId('system-status-popover');
    await user.click(within(popover).getByRole('button', { name: /open system status tab/i }));

    expect(
      await screen.findByRole('heading', { name: 'Security & Audit', level: 1 }),
    ).toBeVisible();
    expect(window.location.pathname + window.location.search).toBe('/security?tab=system');
    expect(await screen.findByTestId('system-status-panel')).toBeInTheDocument();
  });

  it('syncs ?tab=system in the URL when selecting System Status and preserves it across reloads', async () => {
    const user = userEvent.setup();
    const { unmount } = renderAppAs('casey.admin', 'security');

    const systemTab = await screen.findByRole('tab', { name: /system status/i });
    await user.click(systemTab);

    expect(await screen.findByTestId('system-status-panel')).toBeInTheDocument();
    expect(window.location.pathname + window.location.search).toBe('/security?tab=system');

    // Simulate reload at /security?tab=system.
    unmount();
    renderAppAs('casey.admin');

    expect(
      await screen.findByRole('heading', { name: 'Security & Audit', level: 1 }),
    ).toBeVisible();
    expect(await screen.findByTestId('system-status-panel')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /system status/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });
});
