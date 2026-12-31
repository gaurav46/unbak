import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../../api/client';
import type { Pipeline } from '../../api/types';
import { SessionProvider } from '../../context/SessionContext';
import type { WorkspaceDirtyGuard } from '../../lib/dirtyGuard';
import { summarizeOnlineWorkerMemory } from '../../lib/workerMemory';
import {
  CONN_CLINICAL,
  createInitialMockState,
  POLICY_CLINICAL,
  SINK_CLICKHOUSE,
} from '../../mocks/data';
import { issueMockSession } from '../../mocks/handlers';
import { server } from '../../mocks/server';
import { CreatePipelineForm } from './CreatePipelineForm';
import { EditPipelineForm } from './EditPipelineForm';

const WORKER_MEMORY = summarizeOnlineWorkerMemory([], 'ready');

const SAMPLE_PIPELINE: Pipeline = {
  ...createInitialMockState().pipelines[0]!,
  id: '00000000-0000-4000-8010-000000000701',
  name: 'clinical-eu-sync',
  policy_id: POLICY_CLINICAL,
  policy_version: 2,
  connection_id: CONN_CLINICAL,
  sink_id: SINK_CLICKHOUSE,
  worker_zone: 'eu-central',
  schedules: [],
  tags: [],
};

function renderWithProviders(ui: React.ReactElement) {
  const session = issueMockSession('casey.admin');
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider initialSession={session}>{ui}</SessionProvider>
    </QueryClientProvider>,
  );
}

describe('CreatePipelineForm worker zone validation and query errors', () => {
  it('disables submit, suppresses mismatch warning, and focuses custom input on invalid custom zone, then restores submission when switched back', async () => {
    const user = userEvent.setup();
    const capturedCreateBodies: Record<string, unknown>[] = [];

    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: CONN_CLINICAL,
            name: 'clinical-eu-pg',
            kind: 'postgres',
            config: { host: 'pg.synthetic.local', port: 5432, database: 'clinical' },
            secret_id: null,
            worker_zone: 'eu-central',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/sinks`, () =>
        HttpResponse.json([
          {
            id: SINK_CLICKHOUSE,
            name: 'analytics-eu-ch',
            kind: 'clickhouse',
            config: { endpoint: 'https://ch.synthetic.local:8443', database: 'analytics' },
            secret_id: null,
            worker_zone: 'eu-central',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.post(`${API_BASE}/pipelines`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedCreateBodies.push(body);
        return HttpResponse.json({ ...SAMPLE_PIPELINE, ...body }, { status: 201 });
      }),
    );

    const onDone = vi.fn();
    renderWithProviders(
      <CreatePipelineForm
        initialPolicyId={POLICY_CLINICAL}
        workerMemory={WORKER_MEMORY}
        onRetryWorkerMemory={vi.fn()}
        isRetryingWorkerMemory={false}
        workspaceTags={[]}
        workspaceTagsReady
        onDone={onDone}
      />,
    );

    const form = screen.getByRole('form', { name: /create pipeline/i });
    await within(form).findByRole('option', { name: /v2 \(approved\)/i });
    await user.type(within(form).getByLabelText(/pipeline name/i), 'regulated-eu-pipeline');

    const zoneSelect = within(form).getByTestId('create-pipeline-worker-zone-select');
    await user.selectOptions(zoneSelect, '__custom__');
    const customInput = within(form).getByTestId('create-pipeline-worker-zone-custom-input');
    await user.type(customInput, 'EU_Central');

    const submitBtn = within(form).getByRole('button', { name: /^create pipeline$/i });
    expect(submitBtn).toHaveAttribute('aria-disabled', 'true');
    expect(
      within(form).queryByTestId('create-pipeline-worker-zone-mismatch-warning'),
    ).not.toBeInTheDocument();

    // Triggering form submit while invalid focuses the custom input and does not mutate.
    fireEvent.submit(form);
    expect(customInput).toHaveFocus();
    expect(capturedCreateBodies).toHaveLength(0);

    // Switching back to a known zone clears the error and restores normal submission.
    await user.selectOptions(zoneSelect, 'eu-central');
    expect(submitBtn).not.toHaveAttribute('aria-disabled');

    await user.click(submitBtn);
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(capturedCreateBodies[0]?.worker_zone).toBe('eu-central');
  });

  it('renders retryable QueryErrorBanner alerts for workersQuery, connectionsQuery, and sinksQuery without blocking submit on workersQuery failure', async () => {
    const user = userEvent.setup();
    let failWorkers = true;
    let failConnections = true;
    let failSinks = true;
    let submitted = false;

    server.use(
      http.get(`${API_BASE}/system/workers`, () => {
        if (failWorkers) {
          return HttpResponse.json(
            { error: { code: 'UNAVAILABLE', message: 'Workers endpoint offline' } },
            { status: 503 },
          );
        }
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/connections`, () => {
        if (failConnections) {
          return HttpResponse.json(
            { error: { code: 'UNAVAILABLE', message: 'Connections endpoint offline' } },
            { status: 503 },
          );
        }
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/sinks`, () => {
        if (failSinks) {
          return HttpResponse.json(
            { error: { code: 'UNAVAILABLE', message: 'Sinks endpoint offline' } },
            { status: 503 },
          );
        }
        return HttpResponse.json([]);
      }),
      http.post(`${API_BASE}/pipelines`, async ({ request }) => {
        submitted = true;
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ ...SAMPLE_PIPELINE, ...body }, { status: 201 });
      }),
    );

    const onDone = vi.fn();
    renderWithProviders(
      <CreatePipelineForm
        initialPolicyId={POLICY_CLINICAL}
        workerMemory={WORKER_MEMORY}
        onRetryWorkerMemory={vi.fn()}
        isRetryingWorkerMemory={false}
        workspaceTags={[]}
        workspaceTagsReady
        onDone={onDone}
      />,
    );

    const form = screen.getByRole('form', { name: /create pipeline/i });
    const workersBanner = await within(form).findByTestId('create-pipeline-workers-error');
    const connectionsBanner = await within(form).findByTestId('create-pipeline-connections-error');
    const sinksBanner = await within(form).findByTestId('create-pipeline-sinks-error');

    expect(workersBanner).toHaveTextContent(/unable to load worker availability/i);
    expect(connectionsBanner).toHaveTextContent(/unable to load source connections/i);
    expect(sinksBanner).toHaveTextContent(/unable to load target sinks/i);

    // Retry connections and sinks so they clear, leaving workersQuery failed to prove submit is not blocked.
    failConnections = false;
    failSinks = false;
    await user.click(within(connectionsBanner).getByRole('button', { name: /retry/i }));
    await user.click(within(sinksBanner).getByRole('button', { name: /retry/i }));
    await waitFor(() => {
      expect(
        within(form).queryByTestId('create-pipeline-connections-error'),
      ).not.toBeInTheDocument();
      expect(within(form).queryByTestId('create-pipeline-sinks-error')).not.toBeInTheDocument();
    });

    await within(form).findByRole('option', { name: /v2 \(approved\)/i });
    await user.type(within(form).getByLabelText(/pipeline name/i), 'still-creatable-pipeline');
    const submitBtn = within(form).getByRole('button', { name: /^create pipeline$/i });
    expect(submitBtn).toBeEnabled();

    await user.click(submitBtn);
    await waitFor(() => expect(submitted).toBe(true));

    // Workers banner Retry action recovers when the endpoint succeeds.
    failWorkers = false;
    await user.click(within(workersBanner).getByRole('button', { name: /retry/i }));
    await waitFor(() => {
      expect(within(form).queryByTestId('create-pipeline-workers-error')).not.toBeInTheDocument();
    });
  });
});

describe('EditPipelineForm worker zone validation, dirty guard, and query errors', () => {
  it('marks the form dirty, populates saveDisabledReason, disables Save Changes, and focuses custom input on invalid custom zone', async () => {
    const user = userEvent.setup();
    let latestGuard: WorkspaceDirtyGuard | null = null;
    const onRegisterDirtyGuard = vi.fn((config: WorkspaceDirtyGuard | null) => {
      latestGuard = config;
    });
    const capturedPatchBodies: Record<string, unknown>[] = [];

    server.use(
      http.patch(`${API_BASE}/pipelines/${SAMPLE_PIPELINE.id}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedPatchBodies.push(body);
        return HttpResponse.json({ ...SAMPLE_PIPELINE, ...body });
      }),
    );

    const onDone = vi.fn();
    renderWithProviders(
      <EditPipelineForm
        pipeline={SAMPLE_PIPELINE}
        workerMemory={WORKER_MEMORY}
        onRetryWorkerMemory={vi.fn()}
        isRetryingWorkerMemory={false}
        workspaceTags={[]}
        workspaceTagsReady
        onRegisterDirtyGuard={onRegisterDirtyGuard}
        onDone={onDone}
      />,
    );

    const form = screen.getByRole('form', { name: /edit pipeline clinical-eu-sync/i });
    await within(form).findByRole('option', { name: /v2 \(approved\)/i });
    expect(latestGuard).toBeNull();

    const zoneSelect = within(form).getByTestId(
      `edit-pipeline-worker-zone-${SAMPLE_PIPELINE.id}-select`,
    );
    await user.selectOptions(zoneSelect, '__custom__');
    const customInput = within(form).getByTestId(
      `edit-pipeline-worker-zone-${SAMPLE_PIPELINE.id}-custom-input`,
    );
    await user.clear(customInput);
    await user.type(customInput, 'EU_Central');

    // Dirty guard is registered with canSave: false and saveDisabledReason set to the validation error.
    await waitFor(() => {
      expect(latestGuard).not.toBeNull();
    });
    expect(latestGuard!.canSave).toBe(false);
    expect(latestGuard!.saveDisabledReason).toMatch(/use lowercase letters, digits, and hyphens/i);

    const saveBtn = within(form).getByRole('button', { name: /save changes/i });
    expect(saveBtn).toHaveAttribute('aria-disabled', 'true');

    // Programmatic submit blocks mutation and focuses the custom input.
    fireEvent.submit(form);
    expect(customInput).toHaveFocus();
    expect(capturedPatchBodies).toHaveLength(0);

    // Switching back to Default clears the error and saves null worker_zone.
    await user.selectOptions(zoneSelect, '');
    expect(saveBtn).not.toHaveAttribute('aria-disabled');
    await waitFor(() => {
      expect(latestGuard?.canSave).toBe(true);
    });

    await user.click(saveBtn);
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(capturedPatchBodies[0]?.worker_zone).toBeNull();
  });

  it('renders retryable QueryErrorBanner alerts for workersQuery, connectionsQuery, and sinksQuery without blocking Save Changes on workersQuery failure', async () => {
    const user = userEvent.setup();
    let failWorkers = true;
    let failConnections = true;
    let failSinks = true;

    server.use(
      http.get(`${API_BASE}/system/workers`, () => {
        if (failWorkers) {
          return HttpResponse.json(
            { error: { code: 'UNAVAILABLE', message: 'Workers unavailable' } },
            { status: 503 },
          );
        }
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/connections`, () => {
        if (failConnections) {
          return HttpResponse.json(
            { error: { code: 'UNAVAILABLE', message: 'Connections unavailable' } },
            { status: 503 },
          );
        }
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/sinks`, () => {
        if (failSinks) {
          return HttpResponse.json(
            { error: { code: 'UNAVAILABLE', message: 'Sinks unavailable' } },
            { status: 503 },
          );
        }
        return HttpResponse.json([]);
      }),
    );

    renderWithProviders(
      <EditPipelineForm
        pipeline={SAMPLE_PIPELINE}
        workerMemory={WORKER_MEMORY}
        onRetryWorkerMemory={vi.fn()}
        isRetryingWorkerMemory={false}
        workspaceTags={[]}
        workspaceTagsReady
        onDone={vi.fn()}
      />,
    );

    const form = screen.getByRole('form', { name: /edit pipeline clinical-eu-sync/i });
    const workersBanner = await within(form).findByTestId(
      `edit-pipeline-workers-error-${SAMPLE_PIPELINE.id}`,
    );
    const connectionsBanner = await within(form).findByTestId(
      `edit-pipeline-connections-error-${SAMPLE_PIPELINE.id}`,
    );
    const sinksBanner = await within(form).findByTestId(
      `edit-pipeline-sinks-error-${SAMPLE_PIPELINE.id}`,
    );

    expect(workersBanner).toHaveTextContent(/unable to load worker availability/i);
    expect(connectionsBanner).toHaveTextContent(/unable to load source connections/i);
    expect(sinksBanner).toHaveTextContent(/unable to load target sinks/i);

    await within(form).findByRole('option', { name: /v2 \(approved\)/i });
    expect(within(form).getByRole('button', { name: /save changes/i })).toBeEnabled();

    failWorkers = false;
    failConnections = false;
    failSinks = false;
    await user.click(within(workersBanner).getByRole('button', { name: /retry/i }));
    await user.click(within(connectionsBanner).getByRole('button', { name: /retry/i }));
    await user.click(within(sinksBanner).getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(
        within(form).queryByTestId(`edit-pipeline-workers-error-${SAMPLE_PIPELINE.id}`),
      ).not.toBeInTheDocument();
      expect(
        within(form).queryByTestId(`edit-pipeline-connections-error-${SAMPLE_PIPELINE.id}`),
      ).not.toBeInTheDocument();
      expect(
        within(form).queryByTestId(`edit-pipeline-sinks-error-${SAMPLE_PIPELINE.id}`),
      ).not.toBeInTheDocument();
    });
  });
});
