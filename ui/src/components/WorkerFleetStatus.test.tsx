import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { emitSimulatedRemotePacket, resetMockRealtimeBus } from '../lib/realtime/mockRealtimeBus';
import {
  buildWorkerRemediationCommand,
  escapePosixSingleQuoted,
  resolveDefaultServerUrl,
} from '../lib/workerCommand';
import { resetMockState, setMockWorkers } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import { SystemStatusPanel } from './SystemStatusPanel';

describe('WorkerFleetStatus and System Status', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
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
    expect(
      within(popover).getByTestId('worker-memory-telemetry-worker-prod-east-1'),
    ).toHaveTextContent('Memory: 64 MiB default · 64 MiB ceiling');
    expect(
      within(popover).getByTestId('worker-memory-telemetry-worker-prod-east-2'),
    ).toHaveTextContent('Memory: 64 MiB default · 64 MiB ceiling');

    const openTabButton = within(popover).getByRole('button', { name: /open system status/i });
    await user.click(openTabButton);

    expect(await screen.findByRole('heading', { name: 'System Status', level: 1 })).toBeVisible();
    expect(await screen.findByTestId('system-status-panel')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: /worker instances/i })).toBeInTheDocument();
  });

  it('shows per-worker default budget and effective memory ceiling in popover and omits telemetry for legacy workers', async () => {
    const user = userEvent.setup();
    const now = Date.now();
    setMockWorkers([
      {
        worker_id: 'worker-high-mem-1',
        status: 'online',
        first_seen_at: new Date(now - 3600_000).toISOString(),
        last_seen_at: new Date(now - 2_000).toISOString(),
        uptime_secs: 3600,
        activity_kind: 'idle',
        active_job_id: null,
        default_memory_limit_bytes: 64 * 1024 * 1024,
        effective_memory_ceiling_bytes: 512 * 1024 * 1024,
      },
      {
        worker_id: 'worker-legacy-2',
        status: 'online',
        first_seen_at: new Date(now - 1800_000).toISOString(),
        last_seen_at: new Date(now - 3_000).toISOString(),
        uptime_secs: 1800,
        activity_kind: 'idle',
        active_job_id: null,
      },
    ]);

    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const pill = await screen.findByTestId('worker-fleet-header-pill');
    await user.click(pill);

    const popover = await screen.findByTestId('system-status-popover');
    expect(
      await within(popover).findByTestId('worker-memory-telemetry-worker-high-mem-1'),
    ).toHaveTextContent('Memory: 64 MiB default · 512 MiB ceiling');
    expect(within(popover).getByText('worker-legacy-2')).toBeInTheDocument();
    expect(
      within(popover).queryByTestId('worker-memory-telemetry-worker-legacy-2'),
    ).not.toBeInTheDocument();

    // Open System Status and verify the Worker Instances table shows matching Memory Limits column.
    await user.click(within(popover).getByRole('button', { name: /open system status/i }));
    const panel = await screen.findByTestId('system-status-panel');
    expect(within(panel).getByRole('columnheader', { name: 'Memory Limits' })).toBeInTheDocument();
    expect(
      await within(panel).findByTestId('system-status-worker-memory-worker-high-mem-1'),
    ).toHaveTextContent('64 MiB default · 512 MiB ceiling');
    expect(
      within(panel).getByTestId('system-status-worker-memory-worker-legacy-2'),
    ).toHaveTextContent('—');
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

    const { unmount } = renderAppAs('casey.admin', 'system');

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
    renderAppAs('casey.admin', 'system');

    const remediation = await screen.findByTestId('worker-offline-remediation');
    expect(remediation).toBeInTheDocument();
    const expectedServerUrl = resolveDefaultServerUrl();
    expect(remediation).toHaveTextContent(
      `unbak-worker --server-url ${escapePosixSingleQuoted(expectedServerUrl)} --worker-id worker-prod-1 --token-file /path/to/worker-token`,
    );
    expect(remediation).not.toHaveTextContent(/--api-token-file/);
  });

  it('uses VITE_WORKER_SERVER_URL in the System Status offline remediation command when configured', async () => {
    vi.stubEnv('VITE_WORKER_SERVER_URL', 'https://control-plane.example.com/');
    setMockWorkers([]);

    renderAppAs('casey.admin', 'system');

    const remediation = await screen.findByTestId('worker-offline-remediation');
    expect(remediation).toHaveTextContent(
      "unbak-worker --server-url 'https://control-plane.example.com' --worker-id worker-prod-1 --token-file /path/to/worker-token",
    );
    expect(remediation).not.toHaveTextContent(/--api-token-file/);
  });

  it('shows unreachable API, unavailable storage, rose pill, and working Retry when /system/status fails in both popover and System Status tab', async () => {
    let failStatus = true;
    server.use(
      http.get(`${API_BASE}/system/status`, () => {
        if (failStatus) {
          return HttpResponse.json({ message: 'control plane unavailable' }, { status: 503 });
        }
        return HttpResponse.json({
          storage_mode: 'in_memory',
          ephemeral: true,
          ignored_database_url: false,
          active_workers_count: 1,
          stale_workers_count: 0,
          fleet_status: 'healthy',
          last_worker_seen_at: new Date().toISOString(),
        });
      }),
      http.get(`${API_BASE}/system/workers`, () => {
        if (failStatus) {
          return HttpResponse.json({ message: 'control plane unavailable' }, { status: 503 });
        }
        return HttpResponse.json([
          {
            worker_id: 'worker-recovered-1',
            status: 'online',
            first_seen_at: new Date(Date.now() - 120_000).toISOString(),
            last_seen_at: new Date(Date.now() - 1_000).toISOString(),
            uptime_secs: 120,
            activity_kind: 'idle',
            active_job_id: null,
          },
        ]);
      }),
    );

    const user = userEvent.setup();
    renderAppAs('casey.admin', 'system');

    const panel = await screen.findByTestId('system-status-panel');
    const pill = await screen.findByTestId('worker-fleet-header-pill');

    await waitFor(() => {
      expect(pill).toHaveTextContent(/status unavailable/i);
    });
    expect(pill.className).toContain('bg-rose-50');

    // System Status tab assertions during API error
    expect(within(panel).getByRole('alert')).toHaveTextContent(/unable to load system status/i);
    const apiBadge = within(panel).getByTestId('system-status-api-badge');
    expect(apiBadge).toHaveTextContent('Unreachable');
    expect(apiBadge.className).toContain('bg-rose-50');
    expect(apiBadge.className).not.toContain('emerald');

    const storageBadge = within(panel).getByTestId('system-status-storage-badge');
    expect(storageBadge).toHaveTextContent('Unavailable');
    expect(storageBadge.className).not.toContain('emerald');
    expect(within(panel).queryByText(/persistent metadata store/i)).not.toBeInTheDocument();

    expect(within(panel).getByTestId('system-status-workers-unavailable')).toHaveTextContent(
      /worker list unavailable while control plane api is unreachable/i,
    );
    expect(
      within(panel).queryByText(/no workers have polled this server yet/i),
    ).not.toBeInTheDocument();

    // Open header popover during API error
    await user.click(pill);
    const popover = await screen.findByTestId('system-status-popover');
    expect(within(popover).getByTestId('popover-api-status')).toHaveTextContent('Unreachable');
    expect(within(popover).getByTestId('popover-api-status').className).toContain('rose');
    expect(within(popover).getByTestId('popover-storage-status')).toHaveTextContent('Unavailable');
    expect(within(popover).getByTestId('popover-storage-status').className).not.toContain(
      'emerald',
    );
    expect(within(popover).getByTestId('system-status-popover-error')).toBeInTheDocument();
    expect(
      within(popover).queryByText(/no active unbak-worker instances detected/i),
    ).not.toBeInTheDocument();

    // Wait for both failed queries to settle so Retry is enabled (not disabled "Retrying…")
    const retryButton = await within(
      within(popover).getByTestId('system-status-popover-error'),
    ).findByRole('button', { name: 'Retry' });
    await waitFor(() => {
      expect(retryButton).toBeEnabled();
    });
    failStatus = false;
    await user.click(retryButton);

    await waitFor(() => {
      expect(pill).toHaveTextContent(/workers:\s*1 online/i);
    });
    expect(await within(popover).findByText('worker-recovered-1')).toBeInTheDocument();
    expect(within(popover).queryByTestId('system-status-popover-error')).not.toBeInTheDocument();
  });

  it('shows inline error banner with Retry in popover instead of empty notice when /system/workers fails', async () => {
    let failWorkers = true;
    server.use(
      http.get(`${API_BASE}/system/workers`, () => {
        if (failWorkers) {
          return HttpResponse.json({ message: 'workers endpoint failed' }, { status: 500 });
        }
        return HttpResponse.json([
          {
            worker_id: 'worker-prod-east-1',
            status: 'online',
            first_seen_at: new Date(Date.now() - 60_000).toISOString(),
            last_seen_at: new Date(Date.now() - 2_000).toISOString(),
            uptime_secs: 60,
            activity_kind: 'idle',
            active_job_id: null,
          },
        ]);
      }),
    );

    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const pill = await screen.findByTestId('worker-fleet-header-pill');
    await user.click(pill);

    const popover = await screen.findByTestId('system-status-popover');
    const errorBanner = await within(popover).findByTestId('system-status-popover-error');
    expect(errorBanner).toHaveTextContent(/unable to load system status/i);
    expect(
      within(popover).queryByText(/no active unbak-worker instances detected/i),
    ).not.toBeInTheDocument();

    const retryButton = await within(errorBanner).findByRole('button', { name: 'Retry' });
    await waitFor(() => {
      expect(retryButton).toBeEnabled();
    });
    failWorkers = false;
    await user.click(retryButton);

    expect(await within(popover).findByText('worker-prod-east-1')).toBeInTheDocument();
    expect(within(popover).queryByTestId('system-status-popover-error')).not.toBeInTheDocument();
  });

  it('shows neutral checking states with zero green badges while /system/status is loading', async () => {
    let resolveStatus!: () => void;
    const statusGate = new Promise<void>((resolve) => {
      resolveStatus = resolve;
    });

    server.use(
      http.get(`${API_BASE}/system/status`, async () => {
        await statusGate;
        return HttpResponse.json({
          storage_mode: 'in_memory',
          ephemeral: true,
          ignored_database_url: false,
          active_workers_count: 0,
          stale_workers_count: 0,
          fleet_status: 'offline',
          last_worker_seen_at: null,
        });
      }),
      http.get(`${API_BASE}/system/workers`, async () => {
        await statusGate;
        return HttpResponse.json([]);
      }),
    );

    const user = userEvent.setup();
    renderAppAs('casey.admin', 'system');

    const panel = await screen.findByTestId('system-status-panel');
    const apiBadge = within(panel).getByTestId('system-status-api-badge');
    expect(apiBadge).toHaveTextContent('Checking…');
    expect(apiBadge.className).not.toContain('emerald');

    const storageBadge = within(panel).getByTestId('system-status-storage-badge');
    expect(storageBadge).toHaveTextContent('Checking…');
    expect(storageBadge.className).not.toContain('emerald');
    expect(within(panel).queryByText(/persistent metadata store/i)).not.toBeInTheDocument();

    const pill = screen.getByTestId('worker-fleet-header-pill');
    expect(pill).toHaveTextContent('Workers: …');
    expect(pill.className).not.toContain('emerald');

    await user.click(pill);
    const popover = await screen.findByTestId('system-status-popover');
    expect(within(popover).getByTestId('popover-api-status')).toHaveTextContent('Checking…');
    expect(within(popover).getByTestId('popover-api-status').className).not.toContain('emerald');
    expect(within(popover).getByTestId('popover-storage-status')).toHaveTextContent('Checking…');
    expect(within(popover).getByTestId('popover-storage-status').className).not.toContain(
      'emerald',
    );

    resolveStatus();
  });

  it('uses amber ephemeral storage styling, rose offline header pill, and dash uptime for offline workers in both views', async () => {
    const now = Date.now();
    setMockWorkers([
      {
        worker_id: 'worker-offline-9',
        status: 'offline',
        first_seen_at: new Date(now - 7200_000).toISOString(),
        last_seen_at: new Date(now - 180_000).toISOString(),
        uptime_secs: 7200,
        activity_kind: 'idle',
        active_job_id: null,
      },
    ]);

    const user = userEvent.setup();
    renderAppAs('casey.admin', 'system');

    const panel = await screen.findByTestId('system-status-panel');
    const pill = await screen.findByTestId('worker-fleet-header-pill');

    await waitFor(() => {
      expect(pill).toHaveTextContent(/0 workers online/i);
    });
    expect(pill.className).toContain('bg-rose-50');

    const panelStorageBadge = within(panel).getByTestId('system-status-storage-badge');
    expect(panelStorageBadge).toHaveTextContent('In-memory');
    expect(panelStorageBadge.className).toContain('bg-amber-50');

    expect(await within(panel).findByText('worker-offline-9')).toBeInTheDocument();
    const row = within(panel).getByText('worker-offline-9').closest('tr');
    expect(row).not.toBeNull();
    const cells = within(row!).getAllByRole('cell');
    expect(cells[2]).toHaveTextContent('—');
    expect(
      within(row!).getByTestId('system-status-worker-memory-worker-offline-9'),
    ).toHaveTextContent('—');

    await user.click(pill);
    const popover = await screen.findByTestId('system-status-popover');
    const popoverStorage = within(popover).getByTestId('popover-storage-status');
    expect(popoverStorage).toHaveTextContent('In-memory');
    expect(popoverStorage.className).toContain('text-amber-700');
    expect(popoverStorage.className).not.toContain('rose');

    expect(await within(popover).findByText('worker-offline-9')).toBeInTheDocument();
    expect(within(popover).getByText('Uptime —')).toBeInTheDocument();
  });

  it('polls /system/status and /system/workers every 10s while open even when WebSocket is connected, and stops polling workers when closed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

    let workersRequestCount = 0;
    let activityKind: 'idle' | 'partition' = 'idle';
    let activeJobId: string | null = null;

    server.use(
      http.get(`${API_BASE}/system/workers`, () => {
        workersRequestCount += 1;
        return HttpResponse.json([
          {
            worker_id: 'worker-live-1',
            status: 'online',
            first_seen_at: new Date(Date.now() - 300_000).toISOString(),
            last_seen_at: new Date(Date.now() - 1_000).toISOString(),
            uptime_secs: 300,
            activity_kind: activityKind,
            active_job_id: activeJobId,
          },
        ]);
      }),
    );

    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    // With popover closed and System Status tab unmounted, /system/workers must not be polled.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(11_000);
    });
    expect(workersRequestCount).toBe(0);

    // Open popover -> initial fetch + 10s active poll picks up updated activity_kind.
    const pill = await screen.findByTestId('worker-fleet-header-pill');
    await user.click(pill);
    const popover = await screen.findByTestId('system-status-popover');
    expect(await within(popover).findByText('Idle')).toBeInTheDocument();

    const countAfterOpen = workersRequestCount;
    activityKind = 'partition';
    activeJobId = 'run-live-99';

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_500);
    });

    await waitFor(() => {
      expect(workersRequestCount).toBeGreaterThan(countAfterOpen);
      expect(
        within(popover).getByText(/leased: run partition \(run-live-99\)/i),
      ).toBeInTheDocument();
    });

    // Close popover -> /system/workers polling stops.
    await user.click(pill);
    expect(screen.queryByTestId('system-status-popover')).not.toBeInTheDocument();
    const countAfterClose = workersRequestCount;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(workersRequestCount).toBe(countAfterClose);
  });

  it('polls every 10s in SystemStatusPanel and pauses heartbeat aging with stale annotation when a subsequent fetch fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    let shouldFail = false;
    let activityKind: 'idle' | 'discovery' = 'idle';
    let lastSeenIso = new Date(Date.now() - 2_000).toISOString();

    server.use(
      http.get(`${API_BASE}/system/workers`, () => {
        if (shouldFail) {
          return HttpResponse.json({ message: 'outage' }, { status: 503 });
        }
        return HttpResponse.json([
          {
            worker_id: 'worker-panel-poll-1',
            status: 'online',
            first_seen_at: new Date(Date.now() - 600_000).toISOString(),
            last_seen_at: lastSeenIso,
            uptime_secs: 600,
            activity_kind: activityKind,
            active_job_id: activityKind === 'discovery' ? 'disc-77' : null,
          },
        ]);
      }),
    );

    renderAppAs('casey.admin', 'system');

    const panel = await screen.findByTestId('system-status-panel');
    expect(await within(panel).findByText('worker-panel-poll-1')).toBeInTheDocument();
    expect(within(panel).getByText('Idle')).toBeInTheDocument();

    // Update worker state and verify 10s poll refreshes it in SystemStatusPanel.
    activityKind = 'discovery';
    lastSeenIso = new Date(Date.now() + 9_000).toISOString();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_500);
    });

    await waitFor(() => {
      expect(within(panel).getByText(/leased: discovery scan \(disc-77\)/i)).toBeInTheDocument();
    });

    // Trigger failure on the next 10s poll and verify heartbeat aging freezes with (stale) annotation.
    shouldFail = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_500);
    });

    await waitFor(() => {
      expect(within(panel).getByRole('alert')).toHaveTextContent(/unable to load worker list/i);
    });
    const row = within(panel).getByText('worker-panel-poll-1').closest('tr');
    expect(row).not.toBeNull();
    expect(within(row!).getByText('(stale)')).toBeInTheDocument();
    const frozenHeartbeatText = row!.cells[3]?.textContent;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(row!.cells[3]?.textContent).toBe(frozenHeartbeatText);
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

    expect(await screen.findByRole('heading', { name: 'System Status', level: 1 })).toBeVisible();
    expect(window.location.pathname + window.location.search).toBe('/system');
    expect(await screen.findByTestId('system-status-panel')).toBeInTheDocument();
    expect(await screen.findByTestId('worker-offline-remediation')).toBeInTheDocument();
    expect(screen.queryByTestId('security-tabs-permission-note')).not.toBeInTheDocument();

    unmount();
    window.history.replaceState(null, '', '/');

    renderAppAs('alex.steward', 'pipelines');
    await screen.findByRole('heading', { name: /pipelines/i, level: 2 });

    const pill = await screen.findByTestId('worker-fleet-header-pill');
    await user.click(pill);
    const popover = await screen.findByTestId('system-status-popover');
    await user.click(within(popover).getByRole('button', { name: /open system status/i }));

    expect(await screen.findByRole('heading', { name: 'System Status', level: 1 })).toBeVisible();
    expect(window.location.pathname + window.location.search).toBe('/system');
    expect(await screen.findByTestId('system-status-panel')).toBeInTheDocument();
  });

  it('lets a zero-permission user open /system directly without restricted-tab banners', async () => {
    server.use(
      http.get(`${API_BASE}/auth/me`, () =>
        HttpResponse.json({
          id: 'user-zero-perm',
          username: 'zero.user',
          roles: [],
          permissions: [],
          must_change_password: false,
        }),
      ),
    );
    window.history.replaceState(null, '', '/system');
    renderAppAs('pat.viewer');

    expect(await screen.findByRole('heading', { name: 'System Status', level: 1 })).toBeVisible();
    expect(await screen.findByTestId('system-status-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('security-tabs-permission-note')).not.toBeInTheDocument();
    expect(screen.queryByText(/permission required/i)).not.toBeInTheDocument();
  });

  it('navigates to /system from Primary navigation and preserves it across reloads', async () => {
    const user = userEvent.setup();
    const { unmount } = renderAppAs('casey.admin', 'security');

    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    await user.click(within(nav).getByRole('link', { name: /system status/i }));

    expect(await screen.findByTestId('system-status-panel')).toBeInTheDocument();
    expect(window.location.pathname + window.location.search).toBe('/system');

    // Simulate reload at /system.
    unmount();
    renderAppAs('casey.admin');

    expect(await screen.findByRole('heading', { name: 'System Status', level: 1 })).toBeVisible();
    expect(await screen.findByTestId('system-status-panel')).toBeInTheDocument();
  });

  it('exposes the popover worker list as a keyboard-focusable scrollable region without dismissing on Tab', async () => {
    const user = userEvent.setup();
    const now = Date.now();
    setMockWorkers(
      Array.from({ length: 8 }, (_, index) => ({
        worker_id: `worker-fleet-${index + 1}`,
        status: 'online' as const,
        first_seen_at: new Date(now - 3600_000).toISOString(),
        last_seen_at: new Date(now - 2_000).toISOString(),
        uptime_secs: 3600 + index * 60,
        activity_kind: index % 2 === 0 ? ('partition' as const) : ('idle' as const),
        active_job_id: index % 2 === 0 ? `run-fleet-${index + 1}` : null,
      })),
    );

    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const pill = await screen.findByTestId('worker-fleet-header-pill');
    await screen.findByText(/workers:\s*8 online/i);
    await user.click(pill);

    const popover = await screen.findByTestId('system-status-popover');
    expect(await within(popover).findByText('worker-fleet-1')).toBeInTheDocument();
    expect(within(popover).getByText('worker-fleet-8')).toBeInTheDocument();

    const workerRegion = within(popover).getByRole('region', {
      name: 'Tracked unbak-worker instances',
    });
    expect(workerRegion).toHaveAttribute('tabindex', '0');
    expect(workerRegion).toHaveClass('overflow-y-auto');

    const openTabButton = within(popover).getByRole('button', {
      name: /open system status/i,
    });
    openTabButton.focus();
    expect(openTabButton).toHaveFocus();

    await user.tab();
    expect(workerRegion).toHaveFocus();
    expect(screen.getByTestId('system-status-popover')).toBeInTheDocument();
    expect(pill).toHaveAttribute('aria-expanded', 'true');
  });

  it('shares one 5-second interval across SystemStatusPanel and WorkerFleetHeaderControl and refreshes immediately on open and Refresh', async () => {
    const user = userEvent.setup();
    let currentNowMs = Date.parse('2026-12-23T12:00:00.000Z');
    vi.spyOn(Date, 'now').mockImplementation(() => currentNowMs);
    const setIntervalSpy = vi.spyOn(window, 'setInterval');

    setMockWorkers([
      {
        worker_id: 'worker-shared-1',
        status: 'online',
        first_seen_at: new Date(currentNowMs - 600_000).toISOString(),
        last_seen_at: new Date(currentNowMs - 2_000).toISOString(),
        uptime_secs: 600,
        activity_kind: 'idle',
        active_job_id: null,
      },
    ]);

    renderAppAs('casey.admin', 'system');

    const panel = await screen.findByTestId('system-status-panel');
    expect(await within(panel).findByText('worker-shared-1')).toBeInTheDocument();
    expect(within(panel).getByText('2s ago')).toBeInTheDocument();

    const fiveSecondIntervalsBeforeOpen = setIntervalSpy.mock.calls.filter(
      ([, delay]) => delay === 5_000,
    );
    expect(fiveSecondIntervalsBeforeOpen).toHaveLength(1);

    // Advance wall clock by 3s (below the 5s interval) and open the header popover.
    currentNowMs += 3_000;
    const pill = screen.getByTestId('worker-fleet-header-pill');
    await user.click(pill);

    const popover = await screen.findByTestId('system-status-popover');
    expect(await within(popover).findByText('worker-shared-1')).toBeInTheDocument();
    expect(within(popover).getByText('Last seen 5s ago')).toBeInTheDocument();
    expect(within(panel).getByText('5s ago')).toBeInTheDocument();

    const fiveSecondIntervalsAfterOpen = setIntervalSpy.mock.calls.filter(
      ([, delay]) => delay === 5_000,
    );
    expect(fiveSecondIntervalsAfterOpen).toHaveLength(1);

    // Advance wall clock by 4s more and click Refresh in SystemStatusPanel.
    currentNowMs += 4_000;
    const refreshButton = within(panel).getByRole('button', { name: /refresh/i });
    await user.click(refreshButton);

    expect(within(panel).getByText('9s ago')).toBeInTheDocument();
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

    renderAppAs('casey.admin', 'system');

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

    const { unmount } = renderAppAs('casey.admin', 'system');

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
    renderAppAs('casey.admin', 'system');
    await screen.findByText(/no workers have polled this server yet/i);

    const emptyAnnouncer = screen.getByTestId('live-announcer');
    expect(emptyAnnouncer.textContent).not.toMatch(/no workers have polled this server yet/i);

    const emptyStatusSelect = screen.getByLabelText(/filter workers by health status/i);
    await user.selectOptions(emptyStatusSelect, 'online');
    expect(emptyAnnouncer).toHaveTextContent('No workers have polled this server yet');
  });

  it('aligns the System Status popover to the left edge when the pill sits near the left side of the viewport and updates alignment on resize', async () => {
    const user = userEvent.setup();
    let currentRect = new DOMRect(120, 64, 157, 32);
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(() => currentRect);

    try {
      renderAppAs('casey.admin', 'connections');
      await screen.findByRole('heading', { name: /connections/i, level: 2 });

      const pill = await screen.findByTestId('worker-fleet-header-pill');
      await user.click(pill);

      const popover = await screen.findByTestId('system-status-popover');
      expect(popover.className).toContain('sm:left-0');
      expect(popover.className).toContain('sm:right-auto');
      expect(popover.className).not.toContain('sm:right-0');

      // Resizing to an unwrapped desktop layout moves the pill right (>= 472px) and flips alignment back to right-0.
      currentRect = new DOMRect(720, 16, 157, 32);
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });

      expect(popover.className).toContain('sm:left-auto');
      expect(popover.className).toContain('sm:right-0');
      expect(popover.className).not.toContain('sm:left-0');

      // Resizing back to a wrapped header layout (< 472px) flips alignment back to left-0.
      currentRect = new DOMRect(120, 64, 157, 32);
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });

      expect(popover.className).toContain('sm:left-0');
      expect(popover.className).toContain('sm:right-auto');
    } finally {
      rectSpy.mockRestore();
    }
  });

  it('keeps the System Status popover right-aligned when there is enough space on the left', async () => {
    const user = userEvent.setup();
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(720, 16, 157, 32));

    try {
      renderAppAs('casey.admin', 'connections');
      await screen.findByRole('heading', { name: /connections/i, level: 2 });

      const pill = await screen.findByTestId('worker-fleet-header-pill');
      await user.click(pill);

      const popover = await screen.findByTestId('system-status-popover');
      expect(popover.className).toContain('sm:left-auto');
      expect(popover.className).toContain('sm:right-0');
      expect(popover.className).not.toContain('sm:left-0');
    } finally {
      rectSpy.mockRestore();
    }
  });

  it('builds worker remediation command with --token-file, --kek-file, --allowed-backup-dir, and dynamic origin, supports path editing, fail-closed warnings, clipboard feedback, and Account Settings navigation', async () => {
    expect(
      buildWorkerRemediationCommand({
        envServerUrl: '',
        isDev: false,
        windowOrigin: 'https://unbak.example.com/',
      }),
    ).toBe(
      "unbak-worker --server-url 'https://unbak.example.com' --worker-id worker-prod-1 --token-file /path/to/worker-token --kek-file '/path/to/kek.json' --allowed-backup-dir '/path/to/backups'",
    );
    expect(
      buildWorkerRemediationCommand({
        envServerUrl: '',
        isDev: true,
        windowOrigin: 'http://localhost:5173',
      }),
    ).toBe(
      "unbak-worker --server-url 'http://127.0.0.1:8080' --worker-id worker-prod-1 --token-file /path/to/worker-token --kek-file '/path/to/kek.json' --allowed-backup-dir '/path/to/backups'",
    );
    expect(
      buildWorkerRemediationCommand({
        envServerUrl: '',
        isDev: false,
        windowOrigin: 'https://unbak.example.com',
        kekFile: " /srv/team's keys/kek.json ",
        allowedBackupDir: "/var/backups/sql's dir",
      }),
    ).toBe(
      "unbak-worker --server-url 'https://unbak.example.com' --worker-id worker-prod-1 --token-file /path/to/worker-token --kek-file '/srv/team'\\''s keys/kek.json' --allowed-backup-dir '/var/backups/sql'\\''s dir'",
    );
    expect(
      buildWorkerRemediationCommand({
        envServerUrl: '',
        isDev: false,
        windowOrigin: 'https://unbak.example.com',
        kekFile: '',
        allowedBackupDir: null,
      }),
    ).toBe(
      "unbak-worker --server-url 'https://unbak.example.com' --worker-id worker-prod-1 --token-file /path/to/worker-token",
    );

    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);

    setMockWorkers([]);
    renderAppAs('casey.admin', 'system');

    const remediation = await screen.findByTestId('worker-offline-remediation');
    const kekInput = within(remediation).getByLabelText(/kek file path/i);
    const backupDirInput = within(remediation).getByLabelText(/allowed backup directory/i);
    expect(kekInput).toHaveValue('/path/to/kek.json');
    expect(backupDirInput).toHaveValue('/path/to/backups');

    const commandEl = within(remediation).getByTestId('worker-remediation-command');
    const expectedCommand = buildWorkerRemediationCommand();
    expect(commandEl).toHaveTextContent(expectedCommand);
    expect(commandEl.textContent).toContain('--token-file /path/to/worker-token');
    expect(commandEl.textContent).toContain("--kek-file '/path/to/kek.json'");
    expect(commandEl.textContent).toContain("--allowed-backup-dir '/path/to/backups'");
    expect(commandEl.textContent).not.toContain('--api-token-file');

    const copyButton = within(remediation).getByRole('button', { name: /copy command/i });
    await user.click(copyButton);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(expectedCommand);
      expect(within(remediation).getByRole('button', { name: /^copied$/i })).toBeInTheDocument();
    });
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'Worker start command copied to clipboard.',
    );

    // Verify clipboard failure feedback and live announcement.
    writeText.mockRejectedValueOnce(new Error('Clipboard blocked'));
    await user.click(within(remediation).getByRole('button', { name: /^copied$/i }));
    await waitFor(() => {
      expect(within(remediation).getByRole('button', { name: /copy failed/i })).toBeInTheDocument();
    });
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'Failed to copy worker start command to clipboard.',
    );

    // Custom paths with spaces and single quotes are POSIX-escaped in the live command.
    await user.clear(kekInput);
    await user.type(kekInput, "/etc/unbak/ops's kek.json");
    await user.clear(backupDirInput);
    await user.type(backupDirInput, "/mnt/sql backups/prod's");
    const customCommand = buildWorkerRemediationCommand({
      kekFile: "/etc/unbak/ops's kek.json",
      allowedBackupDir: "/mnt/sql backups/prod's",
    });
    expect(within(remediation).getByTestId('worker-remediation-command')).toHaveTextContent(
      customCommand,
    );
    await user.click(within(remediation).getByRole('button', { name: /copy command/i }));
    await waitFor(() => {
      expect(writeText).toHaveBeenLastCalledWith(customCommand);
    });

    // Clearing either field omits its flag and shows an inline fail-closed warning.
    await user.clear(kekInput);
    expect(
      within(remediation).getByText(
        /Empty: omits --kek-file\. Secret-backed probes stay disabled unless UNBAK_KEK_FILE is set\./i,
      ),
    ).toBeInTheDocument();
    expect(within(remediation).getByTestId('worker-remediation-command').textContent).not.toContain(
      '--kek-file',
    );

    await user.clear(backupDirInput);
    expect(
      within(remediation).getByText(
        /Empty: omits --allowed-backup-dir\. Local \.bak discovery and local Iceberg probes fail closed\./i,
      ),
    ).toBeInTheDocument();
    expect(within(remediation).getByTestId('worker-remediation-command').textContent).not.toContain(
      '--allowed-backup-dir',
    );

    // Control characters or newlines render in stably mounted polite live regions without role="alert".
    const kekHintId = `${kekInput.id}-hint`;
    const kekErrorId = `${kekInput.id}-error`;
    const backupDirHintId = `${backupDirInput.id}-hint`;
    const backupDirErrorId = `${backupDirInput.id}-error`;

    const kekHintNode = document.getElementById(kekHintId);
    const kekErrorNode = document.getElementById(kekErrorId);
    const backupDirHintNode = document.getElementById(backupDirHintId);
    const backupDirErrorNode = document.getElementById(backupDirErrorId);

    expect(kekHintNode).toBeInTheDocument();
    expect(kekHintNode).not.toHaveAttribute('role');
    expect(kekErrorNode).toBeInTheDocument();
    expect(kekErrorNode).toHaveAttribute('aria-live', 'polite');
    expect(kekErrorNode).toHaveAttribute('aria-atomic', 'true');
    expect(kekErrorNode).not.toHaveAttribute('role', 'alert');
    expect(kekErrorNode).toBeEmptyDOMElement();

    expect(backupDirHintNode).toBeInTheDocument();
    expect(backupDirHintNode).not.toHaveAttribute('role');
    expect(backupDirErrorNode).toBeInTheDocument();
    expect(backupDirErrorNode).toHaveAttribute('aria-live', 'polite');
    expect(backupDirErrorNode).toHaveAttribute('aria-atomic', 'true');
    expect(backupDirErrorNode).not.toHaveAttribute('role', 'alert');
    expect(backupDirErrorNode).toBeEmptyDOMElement();

    fireEvent.change(kekInput, { target: { value: '/etc/unbak/kek\t.json' } });
    expect(within(remediation).queryByRole('alert')).not.toBeInTheDocument();
    expect(document.getElementById(kekErrorId)).toBe(kekErrorNode);
    expect(kekErrorNode).toHaveTextContent(
      'KEK file path must not contain control characters or newlines.',
    );
    expect(document.getElementById(kekHintId)).toBe(kekHintNode);
    expect(kekHintNode).not.toHaveAttribute('role');
    expect(kekInput).toHaveAttribute('aria-invalid', 'true');
    expect(kekInput).toHaveAttribute('aria-describedby', `${kekHintId} ${kekErrorId}`);
    expect(within(remediation).getByRole('button', { name: /copy command/i })).toBeDisabled();

    fireEvent.change(kekInput, { target: { value: '\t' } });
    expect(within(remediation).queryByRole('alert')).not.toBeInTheDocument();
    expect(document.getElementById(kekErrorId)).toBe(kekErrorNode);
    expect(kekErrorNode).toHaveTextContent(
      'KEK file path must not contain control characters or newlines.',
    );
    expect(document.getElementById(kekHintId)).toBe(kekHintNode);
    expect(kekHintNode).toHaveTextContent(
      'Included as --kek-file for secret-backed probes. Clear to omit if UNBAK_KEK_FILE is set.',
    );
    expect(kekHintNode).not.toHaveTextContent(/Empty: omits --kek-file/i);
    expect(kekInput).toHaveAttribute('aria-invalid', 'true');
    expect(kekInput).toHaveAttribute('aria-describedby', `${kekHintId} ${kekErrorId}`);
    expect(within(remediation).getByRole('button', { name: /copy command/i })).toBeDisabled();

    fireEvent.change(kekInput, { target: { value: '/path/to/kek.json' } });
    expect(kekInput).not.toHaveAttribute('aria-invalid');
    expect(kekInput).toHaveAttribute('aria-describedby', kekHintId);
    expect(document.getElementById(kekErrorId)).toBe(kekErrorNode);
    expect(kekErrorNode).toBeEmptyDOMElement();
    expect(document.getElementById(kekHintId)).toBe(kekHintNode);

    fireEvent.change(backupDirInput, { target: { value: '/var/backups\0/sql' } });
    expect(within(remediation).queryByRole('alert')).not.toBeInTheDocument();
    expect(document.getElementById(backupDirErrorId)).toBe(backupDirErrorNode);
    expect(backupDirErrorNode).toHaveTextContent(
      'Allowed backup directory must not contain control characters or newlines.',
    );
    expect(document.getElementById(backupDirHintId)).toBe(backupDirHintNode);
    expect(backupDirHintNode).not.toHaveAttribute('role');
    expect(backupDirInput).toHaveAttribute('aria-invalid', 'true');
    expect(backupDirInput).toHaveAttribute(
      'aria-describedby',
      `${backupDirHintId} ${backupDirErrorId}`,
    );
    expect(within(remediation).getByRole('button', { name: /copy command/i })).toBeDisabled();

    fireEvent.change(backupDirInput, { target: { value: '\t' } });
    expect(within(remediation).queryByRole('alert')).not.toBeInTheDocument();
    expect(document.getElementById(backupDirErrorId)).toBe(backupDirErrorNode);
    expect(backupDirErrorNode).toHaveTextContent(
      'Allowed backup directory must not contain control characters or newlines.',
    );
    expect(document.getElementById(backupDirHintId)).toBe(backupDirHintNode);
    expect(backupDirHintNode).toHaveTextContent(
      'Included as --allowed-backup-dir for local .bak discovery and local Iceberg probes.',
    );
    expect(backupDirHintNode).not.toHaveTextContent(/Empty: omits --allowed-backup-dir/i);
    expect(backupDirInput).toHaveAttribute('aria-invalid', 'true');
    expect(backupDirInput).toHaveAttribute(
      'aria-describedby',
      `${backupDirHintId} ${backupDirErrorId}`,
    );
    expect(within(remediation).getByRole('button', { name: /copy command/i })).toBeDisabled();

    fireEvent.change(backupDirInput, { target: { value: '/path/to/backups' } });
    expect(backupDirInput).not.toHaveAttribute('aria-invalid');
    expect(backupDirInput).toHaveAttribute('aria-describedby', backupDirHintId);
    expect(document.getElementById(backupDirErrorId)).toBe(backupDirErrorNode);
    expect(backupDirErrorNode).toBeEmptyDOMElement();
    expect(document.getElementById(backupDirHintId)).toBe(backupDirHintNode);
    expect(within(remediation).getByRole('button', { name: /copy command/i })).toBeEnabled();

    // Clicking Account Settings navigates to the Account screen.
    const accountLink = within(remediation).getByRole('button', { name: /account settings/i });
    await user.click(accountLink);

    expect(await screen.findByRole('heading', { name: /account/i, level: 1 })).toBeVisible();
    expect(window.location.pathname).toBe('/account');
  });

  it('renders plain Account Settings text when SystemStatusPanel mounts without onNavigate', async () => {
    server.use(
      http.get(`${API_BASE}/system/status`, () =>
        HttpResponse.json({
          storage_mode: 'in_memory',
          ephemeral: true,
          ignored_database_url: false,
          active_workers_count: 0,
          stale_workers_count: 0,
          fleet_status: 'offline',
          last_worker_seen_at: null,
        }),
      ),
      http.get(`${API_BASE}/system/workers`, () => HttpResponse.json([])),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SystemStatusPanel />
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const remediation = await screen.findByTestId('worker-offline-remediation');
    expect(within(remediation).getByText('Account Settings')).toBeInTheDocument();
    expect(
      within(remediation).queryByRole('button', { name: /account settings/i }),
    ).not.toBeInTheDocument();
  });

  it('shows worker-list-only error copy while keeping Control Plane API Healthy when only /system/workers fails', async () => {
    server.use(
      http.get(`${API_BASE}/system/workers`, () =>
        HttpResponse.json({ message: 'workers endpoint failed' }, { status: 500 }),
      ),
    );

    renderAppAs('casey.admin', 'system');

    const panel = await screen.findByTestId('system-status-panel');

    await waitFor(() => {
      expect(within(panel).getByRole('alert')).toHaveTextContent(/unable to load worker list/i);
    });
    expect(within(panel).getByRole('alert')).not.toHaveTextContent(/unable to load system status/i);

    const apiBadge = within(panel).getByTestId('system-status-api-badge');
    expect(apiBadge).toHaveTextContent('Healthy');
    expect(apiBadge.className).toContain('bg-emerald-50');

    const workersUnavailable = within(panel).getByTestId('system-status-workers-unavailable');
    expect(workersUnavailable).toHaveTextContent(
      /unable to load the worker list while the control plane api remains reachable/i,
    );
    expect(workersUnavailable).not.toHaveTextContent(/control plane api is unreachable/i);
  });

  it('preserves focus on the Refresh button and suppresses duplicate activations during a manual refresh', async () => {
    const user = userEvent.setup();
    let statusRequests = 0;
    let workersRequests = 0;
    let resolveStatusRefresh = () => {};
    let resolveWorkersRefresh = () => {};
    const statusRefreshGate = new Promise<void>((resolve) => {
      resolveStatusRefresh = resolve;
    });
    const workersRefreshGate = new Promise<void>((resolve) => {
      resolveWorkersRefresh = resolve;
    });

    const statusPayload = {
      storage_mode: 'in_memory',
      ephemeral: true,
      ignored_database_url: false,
      active_workers_count: 1,
      stale_workers_count: 0,
      fleet_status: 'healthy',
      last_worker_seen_at: new Date(Date.now() - 2_000).toISOString(),
    };
    const workersPayload = [
      {
        worker_id: 'worker-refresh-focus-1',
        status: 'online',
        first_seen_at: new Date(Date.now() - 600_000).toISOString(),
        last_seen_at: new Date(Date.now() - 2_000).toISOString(),
        uptime_secs: 600,
        activity_kind: 'idle',
        active_job_id: null,
      },
    ];

    server.use(
      http.get(`${API_BASE}/system/status`, async () => {
        statusRequests += 1;
        if (statusRequests >= 2) {
          await statusRefreshGate;
        }
        return HttpResponse.json(statusPayload);
      }),
      http.get(`${API_BASE}/system/workers`, async () => {
        workersRequests += 1;
        if (workersRequests >= 2) {
          await workersRefreshGate;
        }
        return HttpResponse.json(workersPayload);
      }),
    );

    renderAppAs('casey.admin', 'system');

    const panel = await screen.findByTestId('system-status-panel');
    expect(await within(panel).findByText('worker-refresh-focus-1')).toBeInTheDocument();

    const refreshButton = within(panel).getByRole('button', { name: /refresh/i });
    await waitFor(() => {
      expect(refreshButton).not.toHaveAttribute('aria-busy');
    });

    const initialStatusRequests = statusRequests;
    const initialWorkersRequests = workersRequests;

    refreshButton.focus();
    expect(refreshButton).toHaveFocus();

    await user.click(refreshButton);

    await waitFor(() => {
      expect(refreshButton).toHaveAttribute('aria-disabled', 'true');
      expect(refreshButton).toHaveAttribute('aria-busy', 'true');
    });
    expect(refreshButton).not.toBeDisabled();
    expect(refreshButton).toHaveFocus();

    const inFlightStatusRequests = statusRequests;
    const inFlightWorkersRequests = workersRequests;
    expect(inFlightStatusRequests).toBe(initialStatusRequests + 1);
    expect(inFlightWorkersRequests).toBe(initialWorkersRequests + 1);

    // Duplicate click, Enter, and Space activations are ignored while pending.
    await user.click(refreshButton);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');

    expect(statusRequests).toBe(inFlightStatusRequests);
    expect(workersRequests).toBe(inFlightWorkersRequests);
    expect(refreshButton).toHaveFocus();

    resolveStatusRefresh();
    resolveWorkersRefresh();

    await waitFor(() => {
      expect(refreshButton).not.toHaveAttribute('aria-busy');
      expect(refreshButton).not.toHaveAttribute('aria-disabled');
    });
    expect(refreshButton).toBeEnabled();
    expect(refreshButton).toHaveFocus();
  });

  it('keeps focus on the Refresh button across a 10-second background poll', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    let holdNextPoll = false;
    let resolveStatusPoll = () => {};
    let resolveWorkersPoll = () => {};
    const statusPollGate = new Promise<void>((resolve) => {
      resolveStatusPoll = resolve;
    });
    const workersPollGate = new Promise<void>((resolve) => {
      resolveWorkersPoll = resolve;
    });
    let pollCount = 0;

    const statusPayload = {
      storage_mode: 'in_memory',
      ephemeral: true,
      ignored_database_url: false,
      active_workers_count: 1,
      stale_workers_count: 0,
      fleet_status: 'healthy',
      last_worker_seen_at: new Date(Date.now() - 2_000).toISOString(),
    };
    const workersPayload = [
      {
        worker_id: 'worker-poll-focus-1',
        status: 'online',
        first_seen_at: new Date(Date.now() - 600_000).toISOString(),
        last_seen_at: new Date(Date.now() - 2_000).toISOString(),
        uptime_secs: 600,
        activity_kind: 'idle',
        active_job_id: null,
      },
    ];

    server.use(
      http.get(`${API_BASE}/system/status`, async () => {
        if (holdNextPoll) {
          await statusPollGate;
        }
        return HttpResponse.json(statusPayload);
      }),
      http.get(`${API_BASE}/system/workers`, async () => {
        if (holdNextPoll) {
          pollCount += 1;
          await workersPollGate;
        }
        return HttpResponse.json(workersPayload);
      }),
    );

    renderAppAs('casey.admin', 'system');

    const panel = await screen.findByTestId('system-status-panel');
    expect(await within(panel).findByText('worker-poll-focus-1')).toBeInTheDocument();

    const refreshButton = within(panel).getByRole('button', { name: /refresh/i });
    await waitFor(() => {
      expect(refreshButton).not.toHaveAttribute('aria-busy');
    });

    refreshButton.focus();
    expect(refreshButton).toHaveFocus();

    holdNextPoll = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_500);
    });

    await waitFor(() => {
      expect(pollCount).toBeGreaterThanOrEqual(1);
      expect(refreshButton).toHaveAttribute('aria-disabled', 'true');
      expect(refreshButton).toHaveAttribute('aria-busy', 'true');
    });
    expect(refreshButton).not.toBeDisabled();
    expect(refreshButton).toHaveFocus();

    holdNextPoll = false;
    resolveStatusPoll();
    resolveWorkersPoll();

    await waitFor(() => {
      expect(refreshButton).not.toHaveAttribute('aria-busy');
      expect(refreshButton).not.toHaveAttribute('aria-disabled');
    });
    expect(refreshButton).toBeEnabled();
    expect(refreshButton).toHaveFocus();
  });
});
