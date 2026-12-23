import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { emitSimulatedRemotePacket, resetMockRealtimeBus } from '../lib/realtime/mockRealtimeBus';
import { resetMockState, setMockWorkers } from '../mocks/handlers';
import { server } from '../mocks/server';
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

  it('exposes LoadingStatus with role="status" and aria-live="polite" while worker fleet and tracked workers load', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/system/workers`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return HttpResponse.json([]);
      }),
    );

    const { unmount } = renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const pill = await screen.findByTestId('worker-fleet-header-pill');
    await user.click(pill);

    const popoverLoading = await screen.findByText(/loading worker fleet status…/i);
    expect(popoverLoading).toHaveAttribute('role', 'status');
    expect(popoverLoading).toHaveAttribute('aria-live', 'polite');
    expect(popoverLoading).toHaveAttribute('aria-atomic', 'true');

    unmount();
    window.history.replaceState(null, '', '/');

    renderAppAs('casey.admin', 'security');
    const systemTab = await screen.findByRole('tab', { name: /system status/i });
    await user.click(systemTab);

    const panelLoading = await screen.findByText(/loading tracked workers…/i);
    expect(panelLoading).toHaveAttribute('role', 'status');
    expect(panelLoading).toHaveAttribute('aria-live', 'polite');
    expect(panelLoading).toHaveAttribute('aria-atomic', 'true');
  });

  it('announces user-initiated worker filter results without moving focus and ignores background worker_fleet_updated events', async () => {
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

    const announcer = screen.getByTestId('live-announcer');
    expect(announcer.textContent).not.toMatch(/showing \d+ of \d+ worker/i);

    const statusSelect = screen.getByLabelText(/filter workers by health status/i);
    await user.selectOptions(statusSelect, 'stale');
    expect(document.activeElement).toBe(statusSelect);
    expect(announcer).toHaveTextContent('Showing 1 of 2 workers');

    await user.selectOptions(statusSelect, 'offline');
    expect(announcer).toHaveTextContent('No workers match the current filter');

    await user.selectOptions(statusSelect, 'all');
    expect(announcer).toHaveTextContent('Showing 2 of 2 workers');

    const searchInput = screen.getByLabelText(/filter workers by id or activity/i);
    await user.type(searchInput, 'alpha');
    expect(document.activeElement).toBe(searchInput);
    await waitFor(
      () => {
        expect(announcer).toHaveTextContent('Showing 1 of 2 workers');
      },
      { timeout: 1500 },
    );
    expect(document.activeElement).toBe(searchInput);

    await user.clear(searchInput);
    await user.type(searchInput, 'does-not-exist');
    await waitFor(
      () => {
        expect(announcer).toHaveTextContent('No workers match the current filter');
      },
      { timeout: 1500 },
    );

    // Background worker_fleet_updated events must not trigger unsolicited filter announcements.
    await user.clear(searchInput);
    await waitFor(
      () => {
        expect(announcer).toHaveTextContent('Showing 2 of 2 workers');
      },
      { timeout: 1500 },
    );
    const announcementBeforeRealtime = announcer.textContent;

    setMockWorkers([
      {
        worker_id: 'worker-alpha-1',
        status: 'online',
        first_seen_at: new Date(now - 3600_000).toISOString(),
        last_seen_at: new Date(now - 1_000).toISOString(),
        uptime_secs: 3605,
        activity_kind: 'idle',
        active_job_id: null,
      },
    ]);
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: 'evt-worker-fleet-202',
          seq: 202,
          kind: 'worker_fleet_updated',
          screen: 'security',
          resource_kind: 'worker_fleet',
          resource_id: 'worker-alpha-1',
          actor_id: null,
          actor_role: 'system',
          actor_username: 'system',
          severity: 'info',
          summary: 'Worker fleet updated (1 online)',
          occurred_at: new Date().toISOString(),
        },
      });
    });

    await waitFor(() => {
      expect(screen.queryByText('worker-beta-2')).not.toBeInTheDocument();
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(announcer.textContent).toBe(announcementBeforeRealtime);

    // Empty fleet state announces a helpful message only when user actively filters.
    unmount();
    window.history.replaceState(null, '', '/');

    setMockWorkers([]);
    renderAppAs('casey.admin', 'security');
    const systemTabEmpty = await screen.findByRole('tab', { name: /system status/i });
    await user.click(systemTabEmpty);
    await screen.findByText(/no workers have polled this server yet/i);

    const emptyAnnouncer = screen.getByTestId('live-announcer');
    expect(emptyAnnouncer.textContent).not.toMatch(/no workers have polled this server yet/i);

    const emptyStatusSelect = screen.getByLabelText(/filter workers by health status/i);
    await user.selectOptions(emptyStatusSelect, 'online');
    expect(emptyAnnouncer).toHaveTextContent('No workers have polled this server yet');
  });
});
