import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { Connection, Permission, Pipeline, Policy, SinkRecord } from '../api/types';
import { server } from '../mocks/server';
import { GlobalCommandPalette, type GlobalCommandPaletteProps } from './GlobalCommandPalette';

const TEST_PIPELINES: Pipeline[] = [
  {
    id: 'pipe-nightly-1',
    name: 'prod-pg-nightly-mask',
    connection_id: 'conn-orders-1',
    sink_id: 'sink-s3-1',
    policy_id: 'pol-pii-1',
    policy_version: 4,
    target_mode: 'lake',
    destination_namespace_mode: 'destination_defined',
    drift_policy: 'block_breaking',
    schedule_enabled: true,
    schedule_cron: '0 2 * * *',
    consecutive_failures: 0,
    failure_auto_disable_window_hours: 24,
    failure_warning_window_hours: 24,
    pre_run_freshness_check_enabled: false,
    pre_run_freshness_limit_secs: 3600,
    retry_backoff_multiplier: 2,
    retry_initial_delay_secs: 5,
    retry_max_attempts: 3,
    retry_max_delay_secs: 60,
    post_job_scripts: [],
    tags: [],
    created_at: '2026-01-01T00:00:00Z',
    created_by: 'user-1',
  },
];

const TEST_POLICIES: Policy[] = [
  {
    id: 'pol-pii-1',
    name: 'prod-pii-strict-v4',
    description: 'Strict masking for billing and customer tables',
    connection_id: 'conn-orders-1',
    sink_id: 'sink-s3-1',
    environment: 'lower-env',
    target_mode: 'lake',
    latest_version: 4,
    latest_approved_version: 4,
    latest_version_state: 'approved',
    created_at: '2026-01-01T00:00:00Z',
    created_by: 'user-1',
  },
];

const TEST_CONNECTIONS: Connection[] = [
  {
    id: 'conn-orders-1',
    name: 'prod-orders-postgres',
    kind: 'postgres_dump',
    config: {},
    created_at: '2026-01-01T00:00:00Z',
  },
];

const TEST_SINKS: SinkRecord[] = [
  {
    id: 'sink-s3-1',
    name: 'prod-staging-iceberg-sink',
    kind: 'iceberg',
    config: {},
    created_at: '2026-01-01T00:00:00Z',
  },
];

function renderPalette(overrides: Partial<GlobalCommandPaletteProps> = {}) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
  const onClose = overrides.onClose ?? vi.fn();
  const onNavigate = overrides.onNavigate ?? vi.fn();
  const defaultPermissions: Permission[] = [
    'catalog:read',
    'keys:read',
    'audit:read',
    'users:manage',
    'notifications:manage',
  ];

  const props: GlobalCommandPaletteProps = {
    open: true,
    onClose,
    onNavigate,
    activeScreen: 'connections',
    permissions: defaultPermissions,
    ...overrides,
  };

  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  const view = render(<GlobalCommandPalette {...props} />, { wrapper: Wrapper });
  return { ...view, onClose, onNavigate, queryClient };
}

describe('GlobalCommandPalette', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps resource queries disabled while closed', () => {
    const requestedPaths: string[] = [];
    server.use(
      http.get(`${API_BASE}/pipelines`, () => {
        requestedPaths.push('/pipelines');
        return HttpResponse.json(TEST_PIPELINES);
      }),
      http.get(`${API_BASE}/policies`, () => {
        requestedPaths.push('/policies');
        return HttpResponse.json(TEST_POLICIES);
      }),
      http.get(`${API_BASE}/connections`, () => {
        requestedPaths.push('/connections');
        return HttpResponse.json(TEST_CONNECTIONS);
      }),
      http.get(`${API_BASE}/sinks`, () => {
        requestedPaths.push('/sinks');
        return HttpResponse.json(TEST_SINKS);
      }),
    );

    renderPalette({ open: false });

    expect(screen.queryByRole('dialog', { name: /command palette/i })).not.toBeInTheDocument();
    expect(requestedPaths).toEqual([]);
  });

  it('fetches resources when open with catalog:read, filters by name, description, and ID, and navigates via keyboard', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(TEST_PIPELINES)),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json(TEST_POLICIES)),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json(TEST_CONNECTIONS)),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json(TEST_SINKS)),
    );

    const onNavigate = vi.fn();
    renderPalette({ onNavigate });

    const dialog = screen.getByRole('dialog', { name: /command palette/i });
    const combobox = within(dialog).getByRole('combobox');
    expect(combobox).toHaveFocus();

    // Wait for all 4 resource sections to populate.
    expect(
      await within(dialog).findByRole('option', { name: /prod-pg-nightly-mask/i }),
    ).toBeVisible();
    expect(within(dialog).getByRole('option', { name: /prod-pii-strict-v4/i })).toBeVisible();
    expect(within(dialog).getByRole('option', { name: /prod-orders-postgres/i })).toBeVisible();
    expect(
      within(dialog).getByRole('option', { name: /prod-staging-iceberg-sink/i }),
    ).toBeVisible();

    const listbox = within(dialog).getByRole('listbox', { name: /command palette results/i });
    expect(combobox).toHaveAttribute('aria-controls', listbox.id);

    // First option is active by default; ArrowDown, ArrowUp, Home, End update aria-activedescendant.
    const options = within(listbox).getAllByRole('option');
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    expect(combobox).toHaveAttribute('aria-activedescendant', options[0]!.id);

    await user.keyboard('{ArrowDown}');
    expect(options[1]).toHaveAttribute('aria-selected', 'true');
    expect(combobox).toHaveAttribute('aria-activedescendant', options[1]!.id);

    await user.keyboard('{End}');
    const lastOption = options.at(-1)!;
    expect(lastOption).toHaveAttribute('aria-selected', 'true');
    expect(combobox).toHaveAttribute('aria-activedescendant', lastOption.id);

    await user.keyboard('{Home}');
    expect(options[0]).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{ArrowUp}');
    expect(lastOption).toHaveAttribute('aria-selected', 'true');

    // Filter case-insensitively by policy description and press Enter to navigate.
    await user.clear(combobox);
    await user.paste('BILLING AND CUSTOMER');
    const policyOption = within(listbox).getByRole('option', { name: /prod-pii-strict-v4/i });
    expect(policyOption).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{Enter}');
    expect(onNavigate).toHaveBeenCalledWith({
      screen: 'policies',
      params: { policyId: 'pol-pii-1' },
    });

    // Filter by resource ID (destination sink).
    await user.clear(combobox);
    await user.paste('sink-s3-1');
    const sinkOption = within(listbox).getByRole('option', { name: /prod-staging-iceberg-sink/i });
    expect(sinkOption).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Enter}');
    expect(onNavigate).toHaveBeenCalledWith({
      screen: 'connections',
      params: { sinkId: 'sink-s3-1' },
    });

    // Filter by source connection ID.
    await user.clear(combobox);
    await user.paste('conn-orders-1');
    const sourceOption = within(listbox).getByRole('option', { name: /prod-orders-postgres/i });
    expect(sourceOption).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Enter}');
    expect(onNavigate).toHaveBeenCalledWith({
      screen: 'connections',
      params: { connectionId: 'conn-orders-1' },
    });

    // Filter by pipeline ID.
    await user.clear(combobox);
    await user.paste('pipe-nightly-1');
    const pipelineOption = within(listbox).getByRole('option', { name: /prod-pg-nightly-mask/i });
    expect(pipelineOption).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Enter}');
    expect(onNavigate).toHaveBeenCalledWith({
      screen: 'pipelines',
      params: { pipelineId: 'pipe-nightly-1' },
    });
  });

  it('shows only permitted screens and triggers zero resource API calls when user lacks catalog:read', async () => {
    const user = userEvent.setup();
    const requestedPaths: string[] = [];
    server.use(
      http.get(`${API_BASE}/pipelines`, () => {
        requestedPaths.push('/pipelines');
        return HttpResponse.json(TEST_PIPELINES);
      }),
      http.get(`${API_BASE}/policies`, () => {
        requestedPaths.push('/policies');
        return HttpResponse.json(TEST_POLICIES);
      }),
      http.get(`${API_BASE}/connections`, () => {
        requestedPaths.push('/connections');
        return HttpResponse.json(TEST_CONNECTIONS);
      }),
      http.get(`${API_BASE}/sinks`, () => {
        requestedPaths.push('/sinks');
        return HttpResponse.json(TEST_SINKS);
      }),
    );

    const onNavigate = vi.fn();
    renderPalette({
      onNavigate,
      activeScreen: 'security',
      permissions: ['audit:read'],
    });

    const dialog = screen.getByRole('dialog', { name: /command palette/i });
    const listbox = within(dialog).getByRole('listbox');

    // Permitted screens for audit:read: Keys & Secrets, Audit Log, System Status, Account Settings.
    expect(within(listbox).getByRole('option', { name: /audit log/i })).toBeVisible();
    expect(within(listbox).getByRole('option', { name: /keys & secrets/i })).toBeVisible();
    expect(within(listbox).getByRole('option', { name: /system status/i })).toBeVisible();
    expect(within(listbox).getByRole('option', { name: /account settings/i })).toBeVisible();

    // Restricted catalog/admin screens are excluded.
    expect(
      within(listbox).queryByRole('option', { name: /connections & snapshots/i }),
    ).not.toBeInTheDocument();
    expect(
      within(listbox).queryByRole('option', { name: /pipelines & runs/i }),
    ).not.toBeInTheDocument();
    expect(
      within(listbox).queryByRole('option', { name: /users & access/i }),
    ).not.toBeInTheDocument();

    // Zero resource requests fired.
    expect(requestedPaths).toEqual([]);

    // Selecting a permitted screen navigates cleanly.
    await user.click(within(listbox).getByRole('option', { name: /system status/i }));
    expect(onNavigate).toHaveBeenCalledWith({ screen: 'system', params: {} });
  });

  it('keeps screens and loaded sections interactive while showing a quiet inline note when a resource query fails', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json({ error: 'backend unavailable' }, { status: 500 }),
      ),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json(TEST_POLICIES)),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json(TEST_CONNECTIONS)),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json(TEST_SINKS)),
    );

    const onNavigate = vi.fn();
    renderPalette({ onNavigate });

    const dialog = screen.getByRole('dialog', { name: /command palette/i });
    expect(await within(dialog).findByText('Unable to load pipelines.')).toBeVisible();

    // Other loaded sections and screens remain interactive.
    const policyOption = await within(dialog).findByRole('option', { name: /prod-pii-strict-v4/i });
    expect(policyOption).toBeVisible();
    expect(within(dialog).getByRole('option', { name: /system status/i })).toBeVisible();

    await user.click(policyOption);
    expect(onNavigate).toHaveBeenCalledWith({
      screen: 'policies',
      params: { policyId: 'pol-pii-1' },
    });
  });

  it('closes on Escape key via ModalDialog', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
    );

    const onClose = vi.fn();
    renderPalette({ onClose });

    await waitFor(() => {
      expect(screen.getByRole('combobox')).toHaveFocus();
    });
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders empty-state message outside role="listbox" and announces result counts via LiveStatusRegion', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(TEST_PIPELINES)),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json(TEST_POLICIES)),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json(TEST_CONNECTIONS)),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json(TEST_SINKS)),
    );

    renderPalette();

    const dialog = screen.getByRole('dialog', { name: /command palette/i });
    const combobox = within(dialog).getByRole('combobox');
    const liveStatus = within(dialog).getByTestId('command-palette-results-status');
    expect(liveStatus).toHaveAttribute('role', 'status');
    expect(liveStatus).toHaveAttribute('aria-live', 'polite');

    // Wait for resource sections to populate and verify total count announcement.
    expect(
      await within(dialog).findByRole('option', { name: /prod-pg-nightly-mask/i }),
    ).toBeVisible();
    const initialOptions = within(dialog).getAllByRole('option');
    expect(liveStatus).toHaveTextContent(`${initialOptions.length} results available.`);

    // Filter to a single result and verify singular announcement.
    await user.paste('pipe-nightly-1');
    expect(liveStatus).toHaveTextContent('1 result available for "pipe-nightly-1".');
    expect(combobox).toHaveAttribute('aria-expanded', 'true');
    expect(combobox).toHaveAttribute('aria-controls', 'global-command-palette-listbox');

    // Filter to no matches: listbox unmounts, aria-controls is omitted, empty state renders outside listbox.
    await user.clear(combobox);
    await user.paste('nonexistent-xyz');
    expect(within(dialog).queryByRole('listbox')).not.toBeInTheDocument();
    expect(combobox).toHaveAttribute('aria-expanded', 'false');
    expect(combobox).not.toHaveAttribute('aria-controls');
    expect(within(dialog).getByTestId('command-palette-empty-state')).toHaveTextContent(
      'No matching commands or resources for "nonexistent-xyz".',
    );
    expect(liveStatus).toHaveTextContent(
      'No matching commands or resources for "nonexistent-xyz".',
    );
  });
});
