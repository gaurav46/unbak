import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../../api/client';
import type {
  ClonePipelineRequest,
  CreatePipelineRequest,
  Pipeline,
  PolicyDefinition,
  PolicyVersion,
  PolicyVersionSummary,
  UpdatePipelineRequest,
} from '../../api/types';
import { SessionProvider } from '../../context/SessionContext';
import { LiveAnnouncerProvider } from '../../context/LiveAnnouncerContext';
import type { OnlineWorkerMemorySummary } from '../../lib/workerMemory';
import { server } from '../../mocks/server';
import { ClonePipelineModal } from './ClonePipelineModal';
import { CreatePipelineForm } from './CreatePipelineForm';
import { EditPipelineForm } from './EditPipelineForm';
import { computeIncrementalBackfillPreview } from './pipelineFormShared';

const WORKER_MEMORY: OnlineWorkerMemorySummary = {
  telemetryStatus: 'ready',
  onlineWorkerCount: 1,
  reportingWorkerCount: 1,
  lowestCeilingBytes: 8 * 1024 * 1024 * 1024,
  lowestCeilingMib: 8192,
  defaultMinMib: 1,
  defaultMaxMib: 8192,
  telemetryLabel: '1/1 online worker reporting',
};

const POLICY_V1_DEF: PolicyDefinition = {
  tables: [
    {
      schema_name: 'public',
      table_name: 'orders',
      mode: 'incremental',
      columns: [
        { column: 'id', action: 'keep' },
        { column: 'total_cents', action: 'keep' },
      ],
    },
    {
      schema_name: 'public',
      table_name: 'order_items',
      mode: 'incremental',
      columns: [
        { column: 'id', action: 'keep' },
        { column: 'sku', action: 'keep' },
      ],
    },
    {
      schema_name: 'public',
      table_name: 'audit_events',
      mode: 'incremental',
      columns: [{ column: 'id', action: 'keep' }],
    },
    {
      schema_name: 'public',
      table_name: 'customers',
      mode: 'de_identify',
      columns: [{ column: 'id', action: 'keep' }],
    },
  ],
};

const POLICY_V2_DEF: PolicyDefinition = {
  tables: [
    {
      schema_name: 'public',
      table_name: 'orders',
      mode: 'incremental',
      columns: [
        { column: 'id', action: 'keep' },
        { column: 'total_cents', action: 'keep' },
        { column: 'discount_tier', action: 'keep' },
      ],
    },
    {
      schema_name: 'public',
      table_name: 'order_items',
      mode: 'incremental',
      columns: [
        { column: 'id', action: 'keep' },
        { column: 'sku', output_name: 'product_sku', action: 'keep' },
      ],
    },
    {
      schema_name: 'public',
      table_name: 'audit_events',
      mode: 'incremental',
      columns: [{ column: 'id', action: 'keep' }],
    },
    {
      schema_name: 'public',
      table_name: 'customers',
      mode: 'de_identify',
      columns: [
        { column: 'id', action: 'keep' },
        { column: 'loyalty_tier', action: 'keep' },
      ],
    },
  ],
};

function renderWithProviders(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <LiveAnnouncerProvider>
        <SessionProvider>{ui}</SessionProvider>
      </LiveAnnouncerProvider>
    </QueryClientProvider>,
  );
}

describe('computeIncrementalBackfillPreview', () => {
  it('detects added and renamed columns only on incremental tables and lists unchanged incremental tables', () => {
    const preview = computeIncrementalBackfillPreview(1, 2, POLICY_V1_DEF, POLICY_V2_DEF);
    expect(preview).toEqual({
      fromVersion: 1,
      toVersion: 2,
      affectedTables: [
        {
          schemaName: 'public',
          tableName: 'order_items',
          addedColumns: [],
          renamedColumns: [
            {
              sourceColumn: 'sku',
              fromOutputName: 'sku',
              toOutputName: 'product_sku',
            },
          ],
        },
        {
          schemaName: 'public',
          tableName: 'orders',
          addedColumns: ['discount_tier'],
          renamedColumns: [],
        },
      ],
      unchangedIncrementalTables: ['public.audit_events'],
    });
  });

  it('returns null when version does not advance', () => {
    expect(computeIncrementalBackfillPreview(2, 2, POLICY_V1_DEF, POLICY_V2_DEF)).toBeNull();
    expect(computeIncrementalBackfillPreview(3, 2, POLICY_V1_DEF, POLICY_V2_DEF)).toBeNull();
  });
});

describe('Backfill new columns controls', () => {
  it('defaults Backfill new columns to off in CreatePipelineForm and submits true when toggled on', async () => {
    const user = userEvent.setup();
    const policyId = '00000000-0000-4000-8020-000000000088';
    const connectionId = '00000000-0000-4000-8010-000000000088';
    const sinkId = '00000000-0000-4000-8015-000000000088';
    let capturedBody: CreatePipelineRequest | null = null;

    server.use(
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json([
          {
            id: policyId,
            name: 'orders-incremental-policy',
            connection_id: connectionId,
            sink_id: sinkId,
            target_mode: 'lake',
            environment: 'analytics',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T10:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${policyId}/versions`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8021-000000000088',
            policy_id: policyId,
            version: 1,
            state: 'approved',
            definition_hash: 'sha-v1',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T10:00:00Z',
          } satisfies PolicyVersionSummary,
        ]),
      ),
      http.get(`${API_BASE}/policies/${policyId}/export`, () =>
        HttpResponse.json({
          policy: {
            id: policyId,
            name: 'orders-incremental-policy',
            connection_id: connectionId,
            sink_id: sinkId,
            target_mode: 'lake',
            environment: 'analytics',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T10:00:00Z',
          },
          version: {
            id: '00000000-0000-4000-8021-000000000088',
            policy_id: policyId,
            version: 1,
            state: 'approved',
            definition_hash: 'sha-v1',
            definition: POLICY_V1_DEF,
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T10:00:00Z',
          },
          approvals: [],
        }),
      ),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/system/workers`, () => HttpResponse.json([])),
      http.post(`${API_BASE}/pipelines`, async ({ request }) => {
        capturedBody = (await request.json()) as CreatePipelineRequest;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8030-000000009999',
            name: capturedBody.name,
            connection_id: capturedBody.connection_id,
            policy_id: capturedBody.policy_id,
            policy_version: capturedBody.policy_version,
            sink_id: capturedBody.sink_id,
            target_mode: capturedBody.target_mode,
            drift_policy: capturedBody.drift_policy ?? 'warn',
            pre_run_freshness_check_enabled: Boolean(capturedBody.pre_run_freshness_check_enabled),
            pre_run_freshness_limit_secs: capturedBody.pre_run_freshness_limit_secs ?? 900,
            backfill_new_columns: Boolean(capturedBody.backfill_new_columns),
            schedule_cron: null,
            schedule_timezone: null,
            schedule_enabled: false,
            next_run_at: null,
            last_scheduled_at: null,
            schedules: [],
            consecutive_failures: 0,
            failure_warning_count: 20,
            failure_warning_window_hours: 96,
            failure_auto_disable_count: 30,
            failure_auto_disable_window_hours: 168,
            post_job_scripts: [],
            retry_max_attempts: 5,
            retry_initial_delay_secs: 10,
            retry_max_delay_secs: 300,
            retry_backoff_multiplier: 2,
            destination_namespace_mode: 'destination_defined',
            include_destination_metadata_columns: false,
            tags: [],
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T10:00:00Z',
          } satisfies Pipeline,
          { status: 201 },
        );
      }),
    );

    const onDone = vi.fn();
    renderWithProviders(
      <CreatePipelineForm
        workerMemory={WORKER_MEMORY}
        onRetryWorkerMemory={vi.fn()}
        isRetryingWorkerMemory={false}
        workspaceTags={[]}
        workspaceTagsReady={true}
        onDone={onDone}
      />,
    );

    const toggle = await screen.findByRole('switch', { name: 'Backfill new columns' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'true');

    const nameInput = screen.getByLabelText(/Pipeline name/i);
    await user.type(nameInput, 'orders-auto-backfill');

    const submitBtn = screen.getByRole('button', { name: /Create pipeline/i });
    await waitFor(() => expect(submitBtn).toBeEnabled());
    await user.click(submitBtn);

    await waitFor(() => expect(capturedBody).not.toBeNull());
    expect((capturedBody as CreatePipelineRequest | null)?.backfill_new_columns).toBe(true);
    expect(onDone).toHaveBeenCalled();
  });

  it('shows inline backfill preview in EditPipelineForm when advancing policy version with toggle enabled', async () => {
    const user = userEvent.setup();
    const policyId = '00000000-0000-4000-8020-000000000099';
    const pipelineId = '00000000-0000-4000-8030-000000000099';

    const pipeline: Pipeline = {
      id: pipelineId,
      name: 'prod_orders_to_warehouse',
      connection_id: '00000000-0000-4000-8010-000000000001',
      policy_id: policyId,
      policy_version: 1,
      sink_id: '00000000-0000-4000-8015-000000000001',
      target_mode: 'lake',
      drift_policy: 'block_breaking',
      pre_run_freshness_check_enabled: false,
      pre_run_freshness_limit_secs: 900,
      backfill_new_columns: false,
      schedule_cron: null,
      schedule_timezone: null,
      schedule_enabled: false,
      next_run_at: null,
      last_scheduled_at: null,
      schedules: [],
      consecutive_failures: 0,
      failure_warning_count: 20,
      failure_warning_window_hours: 96,
      failure_auto_disable_count: 30,
      failure_auto_disable_window_hours: 168,
      post_job_scripts: [],
      retry_max_attempts: 5,
      retry_initial_delay_secs: 10,
      retry_max_delay_secs: 300,
      retry_backoff_multiplier: 2,
      destination_namespace_mode: 'destination_defined',
      include_destination_metadata_columns: false,
      tags: [],
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-20T10:00:00Z',
    };

    const summaries: PolicyVersionSummary[] = [
      {
        id: '00000000-0000-4000-8021-000000000002',
        policy_id: policyId,
        version: 2,
        state: 'approved',
        definition_hash: 'sha-v2',
        author_id: '00000000-0000-4000-8001-000000000001',
        created_at: '2026-12-21T10:00:00Z',
      },
      {
        id: '00000000-0000-4000-8021-000000000001',
        policy_id: policyId,
        version: 1,
        state: 'approved',
        definition_hash: 'sha-v1',
        author_id: '00000000-0000-4000-8001-000000000001',
        created_at: '2026-12-20T10:00:00Z',
      },
    ];

    const v1: PolicyVersion = {
      ...summaries[1]!,
      definition: POLICY_V1_DEF,
    };
    const v2: PolicyVersion = {
      ...summaries[0]!,
      definition: POLICY_V2_DEF,
    };

    let capturedPatch: UpdatePipelineRequest | null = null;

    server.use(
      http.get(`${API_BASE}/policies/${policyId}/versions`, () => HttpResponse.json(summaries)),
      http.get(`${API_BASE}/policies/${policyId}/export`, ({ request }) => {
        const versionParam = new URL(request.url).searchParams.get('version');
        const selected = versionParam === '1' ? v1 : v2;
        return HttpResponse.json({
          policy: {
            id: policyId,
            name: 'orders-incremental-policy',
            connection_id: pipeline.connection_id,
            sink_id: pipeline.sink_id,
            target_mode: 'lake',
            environment: 'analytics',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T10:00:00Z',
          },
          version: selected,
          approvals: [],
        });
      }),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([pipeline])),
      http.get(`${API_BASE}/system/workers`, () => HttpResponse.json([])),
      http.patch(`${API_BASE}/pipelines/${pipelineId}`, async ({ request }) => {
        capturedPatch = (await request.json()) as UpdatePipelineRequest;
        return HttpResponse.json({
          ...pipeline,
          policy_version: capturedPatch.policy_version ?? pipeline.policy_version,
          backfill_new_columns: Boolean(capturedPatch.backfill_new_columns),
        } satisfies Pipeline);
      }),
    );

    const onDone = vi.fn();
    renderWithProviders(
      <EditPipelineForm
        pipeline={pipeline}
        workerMemory={WORKER_MEMORY}
        onRetryWorkerMemory={vi.fn()}
        isRetryingWorkerMemory={false}
        workspaceTags={[]}
        workspaceTagsReady={true}
        onDone={onDone}
      />,
    );

    const versionSelect = await screen.findByLabelText(/Policy version \(approved\)/i);
    await waitFor(() => expect(versionSelect).toBeEnabled());

    // Selecting v2 while toggle is off does not show the inline backfill preview.
    await user.selectOptions(versionSelect, '2');
    expect(
      screen.queryByTestId(`edit-pipeline-${pipelineId}-backfill-preview`),
    ).not.toBeInTheDocument();

    // Toggling Backfill new columns on displays the inline preview for v1 -> v2.
    const toggle = screen.getByRole('switch', { name: 'Backfill new columns' });
    await user.click(toggle);

    const previewBox = await screen.findByTestId(`edit-pipeline-${pipelineId}-backfill-preview`);
    expect(previewBox).toHaveTextContent('One-time full backfill queued on save (v1 -> v2)');
    expect(within(previewBox).getByText('public.orders')).toBeInTheDocument();
    expect(previewBox).toHaveTextContent('Added column discount_tier');
    expect(within(previewBox).getByText('public.order_items')).toBeInTheDocument();
    expect(previewBox).toHaveTextContent('Renamed column sku -> product_sku');
    expect(screen.getByText(/Unchanged incremental tables/i)).toHaveTextContent(
      'public.audit_events',
    );

    await user.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(capturedPatch).not.toBeNull());
    expect((capturedPatch as UpdatePipelineRequest | null)?.policy_version).toBe(2);
    expect((capturedPatch as UpdatePipelineRequest | null)?.backfill_new_columns).toBe(true);
    expect(onDone).toHaveBeenCalled();
  });

  it('shows a loading skeleton and disables Save Changes while backfill preview queries are pending', async () => {
    const user = userEvent.setup();
    const policyId = '00000000-0000-4000-8020-000000000101';
    const pipelineId = '00000000-0000-4000-8030-000000000101';

    const pipeline: Pipeline = {
      id: pipelineId,
      name: 'prod_orders_loading',
      connection_id: '00000000-0000-4000-8010-000000000001',
      policy_id: policyId,
      policy_version: 1,
      sink_id: '00000000-0000-4000-8015-000000000001',
      target_mode: 'lake',
      drift_policy: 'block_breaking',
      pre_run_freshness_check_enabled: false,
      pre_run_freshness_limit_secs: 900,
      backfill_new_columns: false,
      schedule_cron: null,
      schedule_timezone: null,
      schedule_enabled: false,
      next_run_at: null,
      last_scheduled_at: null,
      schedules: [],
      consecutive_failures: 0,
      failure_warning_count: 20,
      failure_warning_window_hours: 96,
      failure_auto_disable_count: 30,
      failure_auto_disable_window_hours: 168,
      post_job_scripts: [],
      retry_max_attempts: 5,
      retry_initial_delay_secs: 10,
      retry_max_delay_secs: 300,
      retry_backoff_multiplier: 2,
      destination_namespace_mode: 'destination_defined',
      include_destination_metadata_columns: false,
      tags: [],
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-20T10:00:00Z',
    };

    const summaries: PolicyVersionSummary[] = [
      {
        id: '00000000-0000-4000-8021-000000000102',
        policy_id: policyId,
        version: 2,
        state: 'approved',
        definition_hash: 'sha-v2',
        author_id: '00000000-0000-4000-8001-000000000001',
        created_at: '2026-12-21T10:00:00Z',
      },
      {
        id: '00000000-0000-4000-8021-000000000101',
        policy_id: policyId,
        version: 1,
        state: 'approved',
        definition_hash: 'sha-v1',
        author_id: '00000000-0000-4000-8001-000000000001',
        created_at: '2026-12-20T10:00:00Z',
      },
    ];

    let resolveV2: (() => void) | undefined;
    const v2Deferred = new Promise<void>((resolve) => {
      resolveV2 = resolve;
    });

    server.use(
      http.get(`${API_BASE}/policies/${policyId}/versions`, () => HttpResponse.json(summaries)),
      http.get(`${API_BASE}/policies/${policyId}/export`, async ({ request }) => {
        const versionParam = new URL(request.url).searchParams.get('version');
        if (versionParam === '2') {
          await v2Deferred;
        }
        const selected: PolicyVersion =
          versionParam === '1'
            ? { ...summaries[1]!, definition: POLICY_V1_DEF }
            : { ...summaries[0]!, definition: POLICY_V2_DEF };
        return HttpResponse.json({
          policy: {
            id: policyId,
            name: 'orders-incremental-policy',
            connection_id: pipeline.connection_id,
            sink_id: pipeline.sink_id,
            target_mode: 'lake',
            environment: 'analytics',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T10:00:00Z',
          },
          version: selected,
          approvals: [],
        });
      }),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([pipeline])),
      http.get(`${API_BASE}/system/workers`, () => HttpResponse.json([])),
    );

    renderWithProviders(
      <EditPipelineForm
        pipeline={pipeline}
        workerMemory={WORKER_MEMORY}
        onRetryWorkerMemory={vi.fn()}
        isRetryingWorkerMemory={false}
        workspaceTags={[]}
        workspaceTagsReady={true}
        onDone={vi.fn()}
      />,
    );

    const versionSelect = await screen.findByLabelText(/Policy version \(approved\)/i);
    await waitFor(() => expect(versionSelect).toBeEnabled());

    await user.selectOptions(versionSelect, '2');
    await user.click(screen.getByRole('switch', { name: 'Backfill new columns' }));

    const loadingBox = await screen.findByTestId(
      `edit-pipeline-${pipelineId}-backfill-preview-loading`,
    );
    expect(loadingBox).toHaveAttribute('aria-busy', 'true');
    expect(loadingBox).toHaveTextContent('Checking incremental table impact (v1 -> v2)');
    expect(screen.getByRole('button', { name: /Save changes/i })).toBeDisabled();

    resolveV2?.();

    const previewBox = await screen.findByTestId(`edit-pipeline-${pipelineId}-backfill-preview`);
    expect(previewBox).toHaveTextContent('One-time full backfill queued on save (v1 -> v2)');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Save changes/i })).toBeEnabled(),
    );
  });

  it('shows a retryable error banner when backfill preview fails, refetches on Retry, and unblocks immediately when backfill is toggled off', async () => {
    const user = userEvent.setup();
    const policyId = '00000000-0000-4000-8020-000000000102';
    const pipelineId = '00000000-0000-4000-8030-000000000102';

    const pipeline: Pipeline = {
      id: pipelineId,
      name: 'prod_orders_error_retry',
      connection_id: '00000000-0000-4000-8010-000000000001',
      policy_id: policyId,
      policy_version: 1,
      sink_id: '00000000-0000-4000-8015-000000000001',
      target_mode: 'lake',
      drift_policy: 'block_breaking',
      pre_run_freshness_check_enabled: false,
      pre_run_freshness_limit_secs: 900,
      backfill_new_columns: true,
      schedule_cron: null,
      schedule_timezone: null,
      schedule_enabled: false,
      next_run_at: null,
      last_scheduled_at: null,
      schedules: [],
      consecutive_failures: 0,
      failure_warning_count: 20,
      failure_warning_window_hours: 96,
      failure_auto_disable_count: 30,
      failure_auto_disable_window_hours: 168,
      post_job_scripts: [],
      retry_max_attempts: 5,
      retry_initial_delay_secs: 10,
      retry_max_delay_secs: 300,
      retry_backoff_multiplier: 2,
      destination_namespace_mode: 'destination_defined',
      include_destination_metadata_columns: false,
      tags: [],
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-20T10:00:00Z',
    };

    const summaries: PolicyVersionSummary[] = [
      {
        id: '00000000-0000-4000-8021-000000000202',
        policy_id: policyId,
        version: 2,
        state: 'approved',
        definition_hash: 'sha-v2',
        author_id: '00000000-0000-4000-8001-000000000001',
        created_at: '2026-12-21T10:00:00Z',
      },
      {
        id: '00000000-0000-4000-8021-000000000201',
        policy_id: policyId,
        version: 1,
        state: 'approved',
        definition_hash: 'sha-v1',
        author_id: '00000000-0000-4000-8001-000000000001',
        created_at: '2026-12-20T10:00:00Z',
      },
    ];

    let failV2 = true;
    let v2Attempts = 0;

    server.use(
      http.get(`${API_BASE}/policies/${policyId}/versions`, () => HttpResponse.json(summaries)),
      http.get(`${API_BASE}/policies/${policyId}/export`, ({ request }) => {
        const versionParam = new URL(request.url).searchParams.get('version');
        if (versionParam === '2') {
          v2Attempts += 1;
          if (failV2) {
            return HttpResponse.json(
              { error: { code: 'INTERNAL', message: 'Policy v2 export unavailable' } },
              { status: 500 },
            );
          }
        }
        const selected: PolicyVersion =
          versionParam === '1'
            ? { ...summaries[1]!, definition: POLICY_V1_DEF }
            : { ...summaries[0]!, definition: POLICY_V2_DEF };
        return HttpResponse.json({
          policy: {
            id: policyId,
            name: 'orders-incremental-policy',
            connection_id: pipeline.connection_id,
            sink_id: pipeline.sink_id,
            target_mode: 'lake',
            environment: 'analytics',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T10:00:00Z',
          },
          version: selected,
          approvals: [],
        });
      }),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([pipeline])),
      http.get(`${API_BASE}/system/workers`, () => HttpResponse.json([])),
    );

    renderWithProviders(
      <EditPipelineForm
        pipeline={pipeline}
        workerMemory={WORKER_MEMORY}
        onRetryWorkerMemory={vi.fn()}
        isRetryingWorkerMemory={false}
        workspaceTags={[]}
        workspaceTagsReady={true}
        onDone={vi.fn()}
      />,
    );

    const versionSelect = await screen.findByLabelText(/Policy version \(approved\)/i);
    await waitFor(() => expect(versionSelect).toBeEnabled());

    await user.selectOptions(versionSelect, '2');

    const errorBanner = await screen.findByTestId(
      `edit-pipeline-${pipelineId}-backfill-preview-error`,
    );
    expect(errorBanner).toHaveTextContent(/Unable to load policy versions for backfill preview/i);
    expect(errorBanner).toHaveTextContent('Policy v2 export unavailable');
    const saveBtn = screen.getByRole('button', { name: /Save changes/i });
    expect(saveBtn).toBeDisabled();

    // Turning off Backfill new columns immediately unblocks Save Changes even while v2 query failed
    const toggle = screen.getByRole('switch', { name: 'Backfill new columns' });
    await user.click(toggle);
    expect(
      screen.queryByTestId(`edit-pipeline-${pipelineId}-backfill-preview-error`),
    ).not.toBeInTheDocument();
    expect(saveBtn).toBeEnabled();

    // Turning Backfill new columns back on restores the error state and blocks Save Changes again
    await user.click(toggle);
    const restoredBanner = await screen.findByTestId(
      `edit-pipeline-${pipelineId}-backfill-preview-error`,
    );
    expect(saveBtn).toBeDisabled();

    // Clicking Retry refetches the failed v2 query and recovers to affected tables preview
    const attemptsBeforeRetry = v2Attempts;
    failV2 = false;
    await user.click(within(restoredBanner).getByRole('button', { name: /Retry/i }));

    const previewBox = await screen.findByTestId(`edit-pipeline-${pipelineId}-backfill-preview`);
    expect(v2Attempts).toBeGreaterThan(attemptsBeforeRetry);
    expect(previewBox).toHaveTextContent('One-time full backfill queued on save (v1 -> v2)');
    await waitFor(() => expect(saveBtn).toBeEnabled());
  });

  it('shows an explicit zero-impact confirmation when preview succeeds with no affected incremental tables', async () => {
    const user = userEvent.setup();
    const policyId = '00000000-0000-4000-8020-000000000103';
    const pipelineId = '00000000-0000-4000-8030-000000000103';

    const pipeline: Pipeline = {
      id: pipelineId,
      name: 'prod_orders_zero_impact',
      connection_id: '00000000-0000-4000-8010-000000000001',
      policy_id: policyId,
      policy_version: 1,
      sink_id: '00000000-0000-4000-8015-000000000001',
      target_mode: 'lake',
      drift_policy: 'block_breaking',
      pre_run_freshness_check_enabled: false,
      pre_run_freshness_limit_secs: 900,
      backfill_new_columns: true,
      schedule_cron: null,
      schedule_timezone: null,
      schedule_enabled: false,
      next_run_at: null,
      last_scheduled_at: null,
      schedules: [],
      consecutive_failures: 0,
      failure_warning_count: 20,
      failure_warning_window_hours: 96,
      failure_auto_disable_count: 30,
      failure_auto_disable_window_hours: 168,
      post_job_scripts: [],
      retry_max_attempts: 5,
      retry_initial_delay_secs: 10,
      retry_max_delay_secs: 300,
      retry_backoff_multiplier: 2,
      destination_namespace_mode: 'destination_defined',
      include_destination_metadata_columns: false,
      tags: [],
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-20T10:00:00Z',
    };

    const summaries: PolicyVersionSummary[] = [
      {
        id: '00000000-0000-4000-8021-000000000302',
        policy_id: policyId,
        version: 2,
        state: 'approved',
        definition_hash: 'sha-v2-same',
        author_id: '00000000-0000-4000-8001-000000000001',
        created_at: '2026-12-21T10:00:00Z',
      },
      {
        id: '00000000-0000-4000-8021-000000000301',
        policy_id: policyId,
        version: 1,
        state: 'approved',
        definition_hash: 'sha-v1',
        author_id: '00000000-0000-4000-8001-000000000001',
        created_at: '2026-12-20T10:00:00Z',
      },
    ];

    server.use(
      http.get(`${API_BASE}/policies/${policyId}/versions`, () => HttpResponse.json(summaries)),
      http.get(`${API_BASE}/policies/${policyId}/export`, ({ request }) => {
        const versionParam = new URL(request.url).searchParams.get('version');
        const selected: PolicyVersion =
          versionParam === '1'
            ? { ...summaries[1]!, definition: POLICY_V1_DEF }
            : { ...summaries[0]!, definition: POLICY_V1_DEF };
        return HttpResponse.json({
          policy: {
            id: policyId,
            name: 'orders-incremental-policy',
            connection_id: pipeline.connection_id,
            sink_id: pipeline.sink_id,
            target_mode: 'lake',
            environment: 'analytics',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T10:00:00Z',
          },
          version: selected,
          approvals: [],
        });
      }),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([pipeline])),
      http.get(`${API_BASE}/system/workers`, () => HttpResponse.json([])),
    );

    renderWithProviders(
      <EditPipelineForm
        pipeline={pipeline}
        workerMemory={WORKER_MEMORY}
        onRetryWorkerMemory={vi.fn()}
        isRetryingWorkerMemory={false}
        workspaceTags={[]}
        workspaceTagsReady={true}
        onDone={vi.fn()}
      />,
    );

    const versionSelect = await screen.findByLabelText(/Policy version \(approved\)/i);
    await waitFor(() => expect(versionSelect).toBeEnabled());

    await user.selectOptions(versionSelect, '2');

    const emptyPreview = await screen.findByTestId(
      `edit-pipeline-${pipelineId}-backfill-preview-empty`,
    );
    expect(emptyPreview).toHaveTextContent('No incremental watermark resets required (v1 -> v2)');
    expect(emptyPreview).toHaveTextContent(/Existing watermarks stay intact/i);
    expect(emptyPreview).toHaveTextContent('public.orders');
    expect(screen.getByRole('button', { name: /Save changes/i })).toBeEnabled();
  });

  it('initializes Backfill new columns from source pipeline in ClonePipelineModal and submits the selected value', async () => {
    const user = userEvent.setup();
    const policyId = '00000000-0000-4000-8020-000000000104';
    const pipelineId = '00000000-0000-4000-8030-000000000104';
    const source: Pipeline = {
      id: pipelineId,
      name: 'prod_orders_source',
      connection_id: '00000000-0000-4000-8010-000000000001',
      policy_id: policyId,
      policy_version: 1,
      sink_id: '00000000-0000-4000-8015-000000000001',
      target_mode: 'lake',
      drift_policy: 'warn',
      pre_run_freshness_check_enabled: false,
      pre_run_freshness_limit_secs: 900,
      backfill_new_columns: true,
      schedule_cron: null,
      schedule_timezone: null,
      schedule_enabled: false,
      next_run_at: null,
      last_scheduled_at: null,
      schedules: [],
      consecutive_failures: 0,
      failure_warning_count: 20,
      failure_warning_window_hours: 96,
      failure_auto_disable_count: 30,
      failure_auto_disable_window_hours: 168,
      post_job_scripts: [],
      retry_max_attempts: 5,
      retry_initial_delay_secs: 10,
      retry_max_delay_secs: 300,
      retry_backoff_multiplier: 2,
      destination_namespace_mode: 'destination_defined',
      include_destination_metadata_columns: false,
      tags: [],
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-20T10:00:00Z',
    };

    let capturedCloneBody: ClonePipelineRequest | null = null;

    server.use(
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json([
          {
            id: policyId,
            name: 'orders-incremental-policy',
            connection_id: source.connection_id,
            sink_id: source.sink_id,
            target_mode: 'lake',
            environment: 'analytics',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T10:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${policyId}/versions`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8021-000000000401',
            policy_id: policyId,
            version: 1,
            state: 'approved',
            definition_hash: 'sha-v1',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T10:00:00Z',
          } satisfies PolicyVersionSummary,
        ]),
      ),
      http.get(`${API_BASE}/policies/${policyId}/export`, () =>
        HttpResponse.json({
          policy: {
            id: policyId,
            name: 'orders-incremental-policy',
            connection_id: source.connection_id,
            sink_id: source.sink_id,
            target_mode: 'lake',
            environment: 'analytics',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T10:00:00Z',
          },
          version: {
            id: '00000000-0000-4000-8021-000000000401',
            policy_id: policyId,
            version: 1,
            state: 'approved',
            definition_hash: 'sha-v1',
            definition: POLICY_V1_DEF,
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T10:00:00Z',
          },
          approvals: [],
        }),
      ),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([source])),
      http.post(`${API_BASE}/pipelines/${pipelineId}/clone`, async ({ request }) => {
        capturedCloneBody = (await request.json()) as ClonePipelineRequest;
        return HttpResponse.json(
          {
            ...source,
            id: '00000000-0000-4000-8030-000000000999',
            name: capturedCloneBody.name ?? `${source.name} (Copy)`,
            backfill_new_columns: Boolean(capturedCloneBody.backfill_new_columns),
          } satisfies Pipeline,
          { status: 201 },
        );
      }),
    );

    const onCloned = vi.fn();
    renderWithProviders(
      <ClonePipelineModal
        source={source}
        workspaceTags={[]}
        workspaceTagsReady={true}
        onClose={vi.fn()}
        onCloned={onCloned}
      />,
    );

    const toggle = await screen.findByRole('switch', { name: 'Backfill new columns' });
    expect(toggle).toHaveAttribute('aria-checked', 'true');

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    const submitBtn = screen.getByRole('button', { name: /^Clone Pipeline$/i });
    await waitFor(() => expect(submitBtn).toBeEnabled());
    await user.click(submitBtn);

    await waitFor(() => expect(capturedCloneBody).not.toBeNull());
    expect((capturedCloneBody as ClonePipelineRequest | null)?.backfill_new_columns).toBe(false);
    expect(onCloned).toHaveBeenCalled();
  });
});
