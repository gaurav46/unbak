import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../../api/client';
import type {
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
import { CreatePipelineForm } from './CreatePipelineForm';
import { EditPipelineForm } from './EditPipelineForm';
import { computeIncrementalBackfillPreview } from './pipelineFormShared';

const WORKER_MEMORY: OnlineWorkerMemorySummary = {
  telemetryStatus: 'ready',
  onlineWorkerCount: 1,
  reportingWorkerCount: 1,
  lowestCeilingBytes: 4 * 1024 * 1024 * 1024,
  lowestCeilingMib: 4096,
  defaultMinMib: 512,
  defaultMaxMib: 4096,
  telemetryLabel: '1 online worker (4,096 MiB ceiling)',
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

  it('flags source-column replacement reusing an existing output_name as an added column', () => {
    const oldDef: PolicyDefinition = {
      tables: [
        {
          schema_name: 'public',
          table_name: 'orders',
          mode: 'incremental',
          columns: [
            { column: 'id', action: 'keep' },
            { column: 'legacy_code', output_name: 'account_code', action: 'keep' },
          ],
        },
      ],
    };
    const newDef: PolicyDefinition = {
      tables: [
        {
          schema_name: 'public',
          table_name: 'orders',
          mode: 'incremental',
          columns: [
            { column: 'id', action: 'keep' },
            { column: 'legacy_code', action: 'drop' },
            { column: 'new_code', output_name: 'account_code', action: 'keep' },
          ],
        },
      ],
    };

    const preview = computeIncrementalBackfillPreview(1, 2, oldDef, newDef);
    expect(preview).toEqual({
      fromVersion: 1,
      toVersion: 2,
      affectedTables: [
        {
          schemaName: 'public',
          tableName: 'orders',
          addedColumns: ['account_code'],
          renamedColumns: [],
        },
      ],
      unchangedIncrementalTables: [],
    });
  });
});

describe('Backfill new columns controls', () => {
  it('defaults Backfill new columns to off in CreatePipelineForm and submits true when toggled on', async () => {
    const user = userEvent.setup();
    const policyId = '00000000-0000-4000-8020-000000000088';
    const connectionId = '00000000-0000-4000-8010-000000000088';
    const sinkId = '00000000-0000-4000-8015-000000000088';
    const capturedBodies: CreatePipelineRequest[] = [];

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
            created_by: '00000000-0000-4000-8001-000000000001',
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
            created_by: '00000000-0000-4000-8001-000000000001',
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
        const body = (await request.json()) as CreatePipelineRequest;
        capturedBodies.push(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8030-000000009999',
            name: body.name,
            connection_id: body.connection_id,
            policy_id: body.policy_id,
            policy_version: body.policy_version,
            sink_id: body.sink_id,
            target_mode: body.target_mode,
            drift_policy: body.drift_policy ?? 'warn',
            pre_run_freshness_check_enabled: Boolean(body.pre_run_freshness_check_enabled),
            pre_run_freshness_limit_secs: body.pre_run_freshness_limit_secs ?? 900,
            backfill_new_columns: Boolean(body.backfill_new_columns),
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

    await waitFor(() => expect(capturedBodies).toHaveLength(1));
    expect(capturedBodies[0]?.backfill_new_columns).toBe(true);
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

    const capturedPatches: UpdatePipelineRequest[] = [];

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
            created_by: '00000000-0000-4000-8001-000000000001',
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
        const patch = (await request.json()) as UpdatePipelineRequest;
        capturedPatches.push(patch);
        return HttpResponse.json({
          ...pipeline,
          policy_version: patch.policy_version ?? pipeline.policy_version,
          backfill_new_columns: Boolean(patch.backfill_new_columns),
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
    await waitFor(() => expect(capturedPatches).toHaveLength(1));
    expect(capturedPatches[0]?.policy_version).toBe(2);
    expect(capturedPatches[0]?.backfill_new_columns).toBe(true);
    expect(onDone).toHaveBeenCalled();
  });
});
