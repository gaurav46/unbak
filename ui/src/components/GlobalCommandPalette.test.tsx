import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
    isPlatformAdmin: true,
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

  it('omits Users & Access for workspace-scoped admins even when they hold users:manage and roles:manage', async () => {
    const user = userEvent.setup();
    renderPalette({
      isPlatformAdmin: false,
      permissions: [
        'catalog:read',
        'keys:manage',
        'audit:read',
        'users:manage',
        'roles:manage',
        'system:settings_manage',
        'notifications:manage',
      ],
    });

    const input = await screen.findByRole('combobox');
    await user.type(input, 'Users & Access');

    expect(screen.queryByRole('option', { name: /users & access/i })).not.toBeInTheDocument();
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

    const scrollRegion = within(dialog).getByRole('region', { name: /command palette results/i });
    Object.defineProperties(scrollRegion, {
      clientHeight: { configurable: true, value: 480 },
      scrollHeight: { configurable: true, value: 1200 },
    });
    scrollRegion.scrollTo = vi.fn((optionsOrX?: ScrollToOptions | number, y?: number) => {
      scrollRegion.scrollTop = typeof optionsOrX === 'number' ? (y ?? 0) : (optionsOrX?.top ?? 0);
      queueMicrotask(() => {
        scrollRegion.dispatchEvent(new Event('scroll'));
      });
    });

    await user.keyboard('{End}');
    let lastOptionId = '';
    await waitFor(() => {
      const last = within(listbox).getByRole('option', { selected: true });
      expect(last).toHaveAttribute('aria-posinset', last.getAttribute('aria-setsize')!);
      lastOptionId = last.id;
      expect(combobox).toHaveAttribute('aria-activedescendant', lastOptionId);
    });

    await user.keyboard('{Home}');
    await waitFor(() => {
      const first = within(listbox).getByRole('option', { selected: true });
      expect(first).toHaveAttribute('aria-posinset', '1');
    });

    await user.keyboard('{ArrowUp}');
    await waitFor(() => {
      const wrapped = within(listbox).getByRole('option', { selected: true });
      expect(wrapped.id).toBe(lastOptionId);
    });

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

  it('renders role="alert" error rows outside role="listbox" with per-category soft-disabled Retry buttons, preserves focus while refetching, refetches only the retried category, and returns focus to the search input on recovery', async () => {
    const user = userEvent.setup();
    const requestCounts = {
      pipelines: 0,
      policies: 0,
      connections: 0,
      sinks: 0,
    };
    let resolvePipelineRetry: (() => void) | null = null;

    server.use(
      http.get(`${API_BASE}/pipelines`, async () => {
        requestCounts.pipelines += 1;
        if (requestCounts.pipelines === 1) {
          return HttpResponse.json({ error: 'backend unavailable' }, { status: 500 });
        }
        await new Promise<void>((resolve) => {
          resolvePipelineRetry = resolve;
        });
        return HttpResponse.json(TEST_PIPELINES);
      }),
      http.get(`${API_BASE}/policies`, () => {
        requestCounts.policies += 1;
        return HttpResponse.json(TEST_POLICIES);
      }),
      http.get(`${API_BASE}/connections`, () => {
        requestCounts.connections += 1;
        return HttpResponse.json({ error: 'sources unavailable' }, { status: 500 });
      }),
      http.get(`${API_BASE}/sinks`, () => {
        requestCounts.sinks += 1;
        return HttpResponse.json(TEST_SINKS);
      }),
    );

    renderPalette();

    const dialog = screen.getByRole('dialog', { name: /command palette/i });
    const combobox = within(dialog).getByRole('combobox');

    // Both Pipelines and Sources fail and render role="alert" rows with individual Retry buttons.
    const alerts = await within(dialog).findAllByRole('alert');
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toHaveTextContent('Unable to load pipelines.');
    expect(alerts[1]).toHaveTextContent('Unable to load sources.');

    const retryPipelinesButton = within(alerts[0]!).getByRole('button', {
      name: /retry pipelines/i,
    });
    const retrySourcesButton = within(alerts[1]!).getByRole('button', {
      name: /retry sources/i,
    });

    // Alerts render outside role="listbox" so listbox only contains valid option groups.
    const listbox = within(dialog).getByRole('listbox', { name: /command palette results/i });
    expect(within(listbox).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(listbox).queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();

    // Retry buttons are reachable by Tab (after the scrollable results region) while ArrowDown keeps option selection on valid commands.
    expect(combobox).toHaveFocus();
    await user.tab();
    await user.tab();
    expect(retryPipelinesButton).toHaveFocus();
    await user.tab();
    expect(retrySourcesButton).toHaveFocus();

    // Tab from the last tabbable control wraps back to the combobox instead of escaping the dialog.
    await user.tab();
    expect(combobox).toHaveFocus();

    // Shift+Tab from the combobox wraps back to the last tabbable control, never onto a tabindex="-1" option.
    await user.tab({ shift: true });
    expect(retrySourcesButton).toHaveFocus();

    // Activate Retry on Pipelines via keyboard.
    await user.tab({ shift: true });
    expect(retryPipelinesButton).toHaveFocus();
    await user.keyboard('{Enter}');

    // Button uses soft-disabled semantics (aria-disabled + aria-busy) and preserves keyboard focus while refetch is in flight.
    await waitFor(() => {
      expect(retryPipelinesButton).toHaveAttribute('aria-disabled', 'true');
    });
    expect(retryPipelinesButton).not.toBeDisabled();
    expect(retryPipelinesButton).toHaveTextContent(/retrying…/i);
    expect(retryPipelinesButton).toHaveAttribute('aria-busy', 'true');
    expect(retryPipelinesButton).toHaveFocus();

    // Only pipelines was refetched; healthy categories and other failed categories were not.
    expect(requestCounts).toEqual({
      pipelines: 2,
      policies: 1,
      connections: 1,
      sinks: 1,
    });

    // Resolve the retry and verify Pipelines populates, alert removes, and focus returns to input.
    expect(resolvePipelineRetry).not.toBeNull();
    resolvePipelineRetry!();

    expect(
      await within(dialog).findByRole('option', { name: /prod-pg-nightly-mask/i }),
    ).toBeVisible();
    expect(within(dialog).queryByText('Unable to load pipelines.')).not.toBeInTheDocument();
    expect(within(dialog).getByText('Unable to load sources.')).toBeVisible();
    expect(combobox).toHaveFocus();
  });

  it('announces filtered result counts and empty-search states in a persistent polite live region', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(TEST_PIPELINES)),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json(TEST_POLICIES)),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json(TEST_CONNECTIONS)),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json(TEST_SINKS)),
    );

    renderPalette();

    const dialog = screen.getByRole('dialog', { name: /command palette/i });
    const statusRegion = within(dialog).getByRole('status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toHaveClass('sr-only');

    await within(dialog).findByRole('option', { name: /prod-pg-nightly-mask/i });
    expect(statusRegion).toHaveTextContent('18 results available.');

    const combobox = within(dialog).getByRole('combobox');
    await user.paste('prod-pii-strict-v4');
    expect(statusRegion).toHaveTextContent('1 result for "prod-pii-strict-v4".');

    await user.clear(combobox);
    await user.paste('nonexistent-resource-xyz');
    expect(statusRegion).toHaveTextContent(
      'No matching commands or resources for "nonexistent-resource-xyz".',
    );
    // Same persistent DOM node remains mounted across query updates.
    expect(within(dialog).getByRole('status')).toBe(statusRegion);
  });

  it('bounds mounted options on a 600-resource catalog, preserves role="group" semantics, scrolls to offset 0 on Home, and mounts off-screen targets before pointing aria-activedescendant', async () => {
    const user = userEvent.setup();
    const largePipelines: Pipeline[] = Array.from({ length: 150 }, (_, index) => ({
      ...TEST_PIPELINES[0]!,
      id: `pipe-large-${index}`,
      name: `prod-pipeline-${String(index).padStart(3, '0')}`,
      schedule_enabled: index % 2 === 0,
    }));
    const largePolicies: Policy[] = Array.from({ length: 150 }, (_, index) => ({
      ...TEST_POLICIES[0]!,
      id: `pol-large-${index}`,
      name: `prod-policy-${String(index).padStart(3, '0')}`,
      description: `Masking policy number ${index}`,
    }));
    const largeConnections: Connection[] = Array.from({ length: 150 }, (_, index) => ({
      ...TEST_CONNECTIONS[0]!,
      id: `conn-large-${index}`,
      name: `prod-source-${String(index).padStart(3, '0')}`,
    }));
    const largeSinks: SinkRecord[] = Array.from({ length: 150 }, (_, index) => ({
      ...TEST_SINKS[0]!,
      id: `sink-large-${index}`,
      name: `prod-sink-${String(index).padStart(3, '0')}`,
    }));

    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(largePipelines)),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json(largePolicies)),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json(largeConnections)),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json(largeSinks)),
    );

    const onNavigate = vi.fn();
    renderPalette({ onNavigate });

    const dialog = screen.getByRole('dialog', { name: /command palette/i });
    const combobox = within(dialog).getByRole('combobox');
    const scrollRegion = within(dialog).getByRole('region', { name: /command palette results/i });
    const listbox = within(dialog).getByRole('listbox', { name: /command palette results/i });

    // Wait for the 600 resources + 14 screens (614 total options) to load.
    expect(
      await within(listbox).findByRole('option', { name: /prod-pipeline-000/i }),
    ).toBeVisible();

    const statusRegion = within(dialog).getByRole('status');
    expect(statusRegion).toHaveTextContent('614 results available.');

    // Category groups retain role="group" with aria-labelledby referencing the mounted section header.
    const pipelinesGroup = within(listbox).getByRole('group', { name: 'Pipelines' });
    expect(pipelinesGroup).toHaveAttribute('aria-labelledby', 'command-palette-group-pipelines');
    expect(document.getElementById('command-palette-group-pipelines')).toHaveTextContent(
      'Pipelines',
    );
    expect(
      within(pipelinesGroup).getByRole('option', { name: /prod-pipeline-000/i }),
    ).toBeVisible();

    // Virtualization must bound mounted option buttons to viewport + overscan rather than 614.
    const mountedOptions = within(listbox).getAllByRole('option');
    expect(mountedOptions.length).toBeGreaterThan(0);
    expect(mountedOptions.length).toBeLessThan(40);

    // Every mounted option exposes accurate aria-setsize and 1-based aria-posinset.
    expect(mountedOptions[0]).toHaveAttribute('aria-setsize', '614');
    expect(mountedOptions[0]).toHaveAttribute('aria-posinset', '1');
    expect(mountedOptions[0]).toHaveAttribute('aria-selected', 'true');
    expect(combobox).toHaveAttribute('aria-activedescendant', mountedOptions[0]!.id);

    // Wire jsdom scrollTo so rowVirtualizer.scrollToIndex updates scrollTop and triggers virtual window updates.
    Object.defineProperties(scrollRegion, {
      clientHeight: { configurable: true, value: 480 },
      scrollHeight: { configurable: true, value: 25000 },
    });
    scrollRegion.scrollTo = vi.fn((optionsOrX?: ScrollToOptions | number, y?: number) => {
      scrollRegion.scrollTop = typeof optionsOrX === 'number' ? (y ?? 0) : (optionsOrX?.top ?? 0);
      queueMicrotask(() => {
        scrollRegion.dispatchEvent(new Event('scroll'));
      });
    });

    // ArrowDown advances within the mounted window.
    await user.keyboard('{ArrowDown}');
    expect(combobox).toHaveAttribute(
      'aria-activedescendant',
      'command-palette-option-pipeline-pipe-large-1',
    );
    expect(within(listbox).getByRole('option', { name: /prod-pipeline-001/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // Scrolling partway into Pipelines unmounts its header row but preserves the group's accessible name via aria-label.
    scrollRegion.scrollTop = 2000;
    fireEvent.scroll(scrollRegion);
    await waitFor(() => {
      expect(document.getElementById('command-palette-group-pipelines')).toBeNull();
      const scrolledPipelinesGroup = within(listbox).getByRole('group', { name: 'Pipelines' });
      expect(scrolledPipelinesGroup).not.toHaveAttribute('aria-labelledby');
      expect(scrolledPipelinesGroup).toHaveAttribute('aria-label', 'Pipelines');
    });

    // End jumps to the last off-screen option, scrolls the virtualizer, and mounts it before pointing aria-activedescendant.
    await user.keyboard('{End}');
    await waitFor(() => {
      const activeId = combobox.getAttribute('aria-activedescendant');
      expect(activeId).toBe('command-palette-option-screen-account');
      const activeEl = document.getElementById(activeId!);
      expect(activeEl).not.toBeNull();
      expect(activeEl).toHaveAttribute('aria-selected', 'true');
      expect(activeEl).toHaveAttribute('aria-posinset', '614');
      expect(activeEl).toHaveAttribute('aria-setsize', '614');
    });
    expect(scrollRegion.scrollTop).toBeGreaterThan(0);

    // Home returns to the first option and scrolls all the way to offset 0 so the first section header is not clipped.
    await user.keyboard('{Home}');
    await waitFor(() => {
      const activeId = combobox.getAttribute('aria-activedescendant');
      expect(activeId).toBe('command-palette-option-pipeline-pipe-large-0');
      const activeEl = document.getElementById(activeId!);
      expect(activeEl).not.toBeNull();
      expect(activeEl).toHaveAttribute('aria-selected', 'true');
      expect(activeEl).toHaveAttribute('aria-posinset', '1');
    });
    expect(scrollRegion.scrollTop).toBe(0);
    expect(document.getElementById('command-palette-group-pipelines')).toBeVisible();

    // ArrowUp wraps from index 0 to the last off-screen option and mounts it via scrollToIndex.
    await user.keyboard('{ArrowUp}');
    await waitFor(() => {
      const activeId = combobox.getAttribute('aria-activedescendant');
      expect(activeId).toBe('command-palette-option-screen-account');
      const activeEl = document.getElementById(activeId!);
      expect(activeEl).not.toBeNull();
      expect(activeEl).toHaveAttribute('aria-selected', 'true');
    });

    // Filtering narrows the 614-item catalog accurately, resets scroll offset, and selects on Enter.
    await user.paste('prod-sink-149');
    const matchedSink = within(listbox).getByRole('option', { name: /prod-sink-149/i });
    expect(matchedSink).toHaveAttribute('aria-selected', 'true');
    expect(matchedSink).toHaveAttribute('aria-setsize', '1');
    expect(matchedSink).toHaveAttribute('aria-posinset', '1');
    expect(combobox).toHaveAttribute('aria-activedescendant', matchedSink.id);

    await user.keyboard('{Enter}');
    expect(onNavigate).toHaveBeenCalledWith({
      screen: 'connections',
      params: { sinkId: 'sink-large-149' },
    });
  });

  it('does not re-scroll after manual scrolling when a background refetch shifts row indices', async () => {
    const user = userEvent.setup();
    let pipelines: Pipeline[] = Array.from({ length: 60 }, (_, index) => ({
      ...TEST_PIPELINES[0]!,
      id: `pipe-bg-${index}`,
      name: `prod-bg-pipeline-${String(index).padStart(2, '0')}`,
    }));

    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(pipelines)),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json(TEST_POLICIES)),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json(TEST_CONNECTIONS)),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json(TEST_SINKS)),
    );

    const { queryClient } = renderPalette();

    const dialog = screen.getByRole('dialog', { name: /command palette/i });
    const scrollRegion = within(dialog).getByRole('region', { name: /command palette results/i });
    const listbox = within(dialog).getByRole('listbox', { name: /command palette results/i });

    expect(
      await within(listbox).findByRole('option', { name: /prod-bg-pipeline-00/i }),
    ).toBeVisible();

    Object.defineProperties(scrollRegion, {
      clientHeight: { configurable: true, value: 480 },
      scrollHeight: { configurable: true, value: 4000 },
    });
    const scrollToSpy = vi.fn((optionsOrX?: ScrollToOptions | number, y?: number) => {
      scrollRegion.scrollTop = typeof optionsOrX === 'number' ? (y ?? 0) : (optionsOrX?.top ?? 0);
      queueMicrotask(() => {
        scrollRegion.dispatchEvent(new Event('scroll'));
      });
    });
    scrollRegion.scrollTo = scrollToSpy;

    // Keyboard navigation triggers one scroll intent.
    await user.keyboard('{ArrowDown}');
    scrollToSpy.mockClear();

    // User manually scrolls down to inspect later results.
    scrollRegion.scrollTop = 1200;
    fireEvent.scroll(scrollRegion);

    // Background refetch prepends a pipeline, shifting activeRowIndex after manual scroll.
    pipelines = [
      {
        ...TEST_PIPELINES[0]!,
        id: 'pipe-bg-new',
        name: 'prod-bg-pipeline-new',
      },
      ...pipelines,
    ];
    await queryClient.invalidateQueries({ queryKey: ['pipelines'] });

    await waitFor(() => {
      expect(within(dialog).getByRole('status')).toHaveTextContent('77 results available.');
    });

    // Consumed scroll intent must not yank the user back to activeRowIndex.
    expect(scrollToSpy).not.toHaveBeenCalled();
    expect(scrollRegion.scrollTop).toBe(1200);
  });

  it('unmounts role="listbox", clears aria-controls, and renders empty-search message outside listbox when no options match', async () => {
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

    await within(dialog).findByRole('option', { name: /prod-pg-nightly-mask/i });
    expect(combobox).toHaveAttribute('aria-expanded', 'true');
    expect(combobox).toHaveAttribute('aria-controls', 'global-command-palette-listbox');
    expect(within(dialog).getByRole('listbox')).toBeInTheDocument();

    await user.paste('nonexistent-resource-xyz');

    expect(within(dialog).queryByRole('listbox')).not.toBeInTheDocument();
    expect(combobox).toHaveAttribute('aria-expanded', 'false');
    expect(combobox).not.toHaveAttribute('aria-controls');
    expect(combobox).not.toHaveAttribute('aria-activedescendant');
    const emptyMatches = within(dialog).getAllByText(
      'No matching commands or resources for "nonexistent-resource-xyz".',
    );
    const visibleEmpty = emptyMatches.find((el) => !el.classList.contains('sr-only'));
    expect(visibleEmpty).toBeDefined();
    expect(visibleEmpty).toBeVisible();
  });

  it('renders category loading notes outside role="listbox" while resource queries are pending', async () => {
    let resolvePipelines: (() => void) | undefined;
    const pipelinesGate = new Promise<void>((resolve) => {
      resolvePipelines = resolve;
    });
    server.use(
      http.get(`${API_BASE}/pipelines`, async () => {
        await pipelinesGate;
        return HttpResponse.json(TEST_PIPELINES);
      }),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json(TEST_POLICIES)),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json(TEST_CONNECTIONS)),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json(TEST_SINKS)),
    );

    renderPalette();

    const dialog = screen.getByRole('dialog', { name: /command palette/i });
    const loadingNote = await within(dialog).findByText('Loading pipelines…');
    expect(loadingNote).toBeVisible();

    const listbox = within(dialog).getByRole('listbox', { name: /command palette results/i });
    expect(within(listbox).queryByText('Loading pipelines…')).not.toBeInTheDocument();

    resolvePipelines?.();
    expect(
      await within(dialog).findByRole('option', { name: /prod-pg-nightly-mask/i }),
    ).toBeVisible();
  });

  it('omits Users & Access from screen results when isPlatformAdmin is false even if users:manage is present', async () => {
    const user = userEvent.setup();
    renderPalette({
      isPlatformAdmin: false,
      permissions: ['catalog:read', 'users:manage', 'roles:manage'],
    });

    const dialog = screen.getByRole('dialog', { name: /command palette/i });
    const searchInput = within(dialog).getByRole('combobox');
    await user.type(searchInput, 'Users & Access');

    expect(
      within(dialog).queryByRole('option', { name: /users & access/i }),
    ).not.toBeInTheDocument();
  });
});
