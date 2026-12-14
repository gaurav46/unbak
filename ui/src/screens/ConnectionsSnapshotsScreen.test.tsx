import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

describe('ConnectionsSnapshotsScreen', () => {
  it('validates typed per-kind forms, collapsed Advanced JSON, and surfaces server errors', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'connections');
    await screen.findByText('clickhouse-lower-env');

    // Source connection form: mssql-bak typed fields + non-object Advanced JSON rejected locally.
    await user.click(screen.getByRole('button', { name: /add source/i }));
    const connForm = screen.getByRole('form', { name: /register source connection/i });
    await user.type(within(connForm).getByLabelText(/connection name/i), 'bad-array-conn');
    await user.type(
      within(connForm).getByLabelText(/backup uri/i),
      's3://clinical-backups/prod/nightly.bak',
    );
    await user.click(
      within(connForm).getByRole('button', { name: /advanced json \(optional, no secrets\)/i }),
    );
    const connConfig = within(connForm).getByLabelText(/advanced json \(optional, no secrets\)/i);
    await user.click(connConfig);
    await user.paste('[1, 2]');
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    expect(await within(connForm).findByRole('alert')).toHaveTextContent(
      /config must be a json object/i,
    );

    // Operator lacks keys:read -> renders a TextInput fallback so they can still attach a secret_id UUID.
    const operatorSecretInput = within(connForm).getByLabelText(/credential secret \(optional\)/i);
    expect(operatorSecretInput).toBeEnabled();
    expect(operatorSecretInput.tagName).toBe('INPUT');
    expect(
      within(connForm).queryByRole('button', { name: /\+ new secret/i }),
    ).not.toBeInTheDocument();
    await user.type(operatorSecretInput, '00000000-0000-4000-8014-000000000002');

    // Clear Advanced JSON and trigger server 409 conflict error.
    server.use(
      http.post(`${API_BASE}/connections`, () =>
        HttpResponse.json(
          { error: { code: 'conflict', message: 'connection name already registered' } },
          { status: 409 },
        ),
      ),
    );
    await user.clear(connConfig);
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    expect(await within(connForm).findByRole('alert')).toHaveTextContent(
      /connection name already registered/i,
    );

    // Allow creation to succeed -> renders new connection and typed config summary.
    server.resetHandlers();
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    const sourcesSection = screen.getByRole('region', { name: /source connections/i });
    expect(await within(sourcesSection).findByText('bad-array-conn')).toBeInTheDocument();

    // Re-open connection form, switch to PostgreSQL, verify typed fields, then Cancel.
    await user.click(screen.getByRole('button', { name: /add source/i }));
    const reopenedConnForm = screen.getByRole('form', { name: /register source connection/i });
    await user.selectOptions(within(reopenedConnForm).getByLabelText(/source kind/i), 'postgres');
    expect(within(reopenedConnForm).getByLabelText(/^host$/i)).toBeInTheDocument();
    expect(within(reopenedConnForm).getByLabelText(/^port$/i)).toHaveValue(5432);
    expect(within(reopenedConnForm).getByLabelText(/^database$/i)).toBeInTheDocument();
    await user.click(within(reopenedConnForm).getByRole('button', { name: /^cancel$/i }));
    expect(
      screen.queryByRole('form', { name: /register source connection/i }),
    ).not.toBeInTheDocument();

    // Sink form: Iceberg malformed Advanced JSON error, server URL validation error, Operator secret TextInput fallback, then Cancel.
    await user.click(screen.getByRole('button', { name: /add sink/i }));
    const sinkForm = screen.getByRole('form', { name: /register target sink/i });
    const operatorSinkSecretInput = within(sinkForm).getByLabelText(
      /credential secret \(optional\)/i,
    );
    expect(operatorSinkSecretInput).toBeEnabled();
    expect(operatorSinkSecretInput.tagName).toBe('INPUT');
    await user.type(within(sinkForm).getByLabelText(/sink name/i), 'bad-sink');
    await user.selectOptions(within(sinkForm).getByLabelText(/sink engine/i), 'iceberg');
    await user.type(within(sinkForm).getByLabelText(/object store url/i), 'http://invalid-scheme');
    await user.type(within(sinkForm).getByLabelText(/^namespace$/i), 'lake_prod');
    await user.click(
      within(sinkForm).getByRole('button', { name: /advanced json \(optional, no secrets\)/i }),
    );
    const sinkConfig = within(sinkForm).getByLabelText(/advanced json \(optional, no secrets\)/i);
    await user.type(sinkConfig, 'not-json');
    await user.click(within(sinkForm).getByRole('button', { name: /save sink/i }));
    expect(await within(sinkForm).findByRole('alert')).toHaveTextContent(/not valid json/i);

    await user.clear(sinkConfig);
    await user.click(sinkConfig);
    await user.paste('{"retries": 3}');
    await user.click(within(sinkForm).getByRole('button', { name: /save sink/i }));
    expect(await within(sinkForm).findByRole('alert')).toHaveTextContent(
      /object store url must use/i,
    );

    await user.click(within(sinkForm).getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('form', { name: /register target sink/i })).not.toBeInTheDocument();
  });

  it('submits selected secret_id or null on Add Sink form and clears on success', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByText('clickhouse-lower-env');

    const sinksSection = screen.getByRole('region', { name: /target sinks/i });

    // Verify exact request payloads: null when blank, selected secret ID when chosen.
    const submittedPayloads: Array<{
      name: string;
      secret_id?: string | null;
      config?: unknown;
    }> = [];
    server.use(
      http.post(`${API_BASE}/sinks`, async ({ request }) => {
        const body = (await request.json()) as {
          name: string;
          kind: string;
          config?: unknown;
          object_store_url?: string | null;
          secret_id?: string | null;
        };
        submittedPayloads.push({
          name: body.name,
          secret_id: body.secret_id,
          config: body.config,
        });
        return HttpResponse.json(
          {
            id: `sink-test-${submittedPayloads.length}`,
            name: body.name,
            kind: body.kind,
            config: body.config ?? {},
            object_store_url: body.object_store_url ?? null,
            secret_id: body.secret_id ?? null,
            created_by: 'u-admin',
            created_at: new Date().toISOString(),
          },
          { status: 201 },
        );
      }),
    );

    // 1. Blank secret_id submits null.
    await user.click(within(sinksSection).getByRole('button', { name: /add sink/i }));
    const firstForm = within(sinksSection).getByRole('form', { name: /register target sink/i });
    await user.type(within(firstForm).getByLabelText(/sink name/i), 'unauth-sink');
    await user.type(within(firstForm).getByLabelText(/^endpoint$/i), 'https://ch.internal:8443');
    await user.type(within(firstForm).getByLabelText(/^database$/i), 'lower_env');
    await user.click(within(firstForm).getByRole('button', { name: /save sink/i }));
    await waitFor(() => {
      expect(
        within(sinksSection).queryByRole('form', { name: /register target sink/i }),
      ).not.toBeInTheDocument();
    });

    // 2. Selected secret_id from dropdown submits its ID and clears on reopen.
    await user.click(within(sinksSection).getByRole('button', { name: /add sink/i }));
    const secondForm = within(sinksSection).getByRole('form', { name: /register target sink/i });
    const secretSelect = within(secondForm).getByLabelText(/credential secret \(optional\)/i);
    expect(secretSelect).toHaveValue('');
    const s3Option = await within(secondForm).findByRole('option', {
      name: /s3-clinical-backups-cred/i,
    });
    const s3SecretId = s3Option.getAttribute('value') ?? '';
    await user.type(within(secondForm).getByLabelText(/sink name/i), 'auth-clickhouse-sink');
    await user.type(within(secondForm).getByLabelText(/^endpoint$/i), 'https://ch.internal:8443');
    await user.type(within(secondForm).getByLabelText(/^database$/i), 'clinical_lower');
    await user.selectOptions(secretSelect, s3SecretId);
    await user.click(within(secondForm).getByRole('button', { name: /save sink/i }));
    await waitFor(() => {
      expect(
        within(sinksSection).queryByRole('form', { name: /register target sink/i }),
      ).not.toBeInTheDocument();
    });

    expect(submittedPayloads).toEqual([
      {
        name: 'unauth-sink',
        secret_id: null,
        config: { endpoint: 'https://ch.internal:8443', database: 'lower_env' },
      },
      {
        name: 'auth-clickhouse-sink',
        secret_id: s3SecretId,
        config: { endpoint: 'https://ch.internal:8443', database: 'clinical_lower' },
      },
    ]);
  });

  it('lets admin create a secret inline via + New Secret and auto-selects it on Add Source', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
    await within(sourcesSection).findByText('clinical-backups-s3');

    // Open Add Source -> Credential Secret dropdown populated from /keys + "+ New Secret" button.
    await user.click(within(sourcesSection).getByRole('button', { name: /add source/i }));
    const connForm = within(sourcesSection).getByRole('form', {
      name: /register source connection/i,
    });
    const secretSelect = await within(connForm).findByLabelText(/credential secret \(optional\)/i);
    await within(connForm).findByRole('option', { name: /s3-clinical-backups-cred/i });

    // Create a new secret inline via + New Secret -> auto-selected in dropdown.
    await user.click(within(connForm).getByRole('button', { name: /\+ new secret/i }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/secret name/i), 'inline-s3-cred');
    await user.type(within(dialog).getByLabelText(/secret value/i), 'super-secret-token-value');
    await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(secretSelect).toHaveDisplayValue(/inline-s3-cred/i);

    await user.type(within(connForm).getByLabelText(/connection name/i), 'nightly-ehr-s3');
    await user.type(
      within(connForm).getByLabelText(/backup uri/i),
      's3://clinical-backups/nightly/',
    );
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));

    expect(await within(sourcesSection).findByText('nightly-ehr-s3')).toBeInTheDocument();
    // Plaintext secret must never appear anywhere in the DOM.
    expect(screen.queryByText(/super-secret-token-value/)).not.toBeInTheDocument();
  });

  it('shows alerts when connections, sinks, or snapshots queries fail', async () => {
    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'connections query failed' } },
          { status: 500 },
        ),
      ),
      http.get(`${API_BASE}/sinks`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'sinks query failed' } },
          { status: 500 },
        ),
      ),
    );
    const { unmount } = renderAppAs('riley.operator', 'connections');
    await waitFor(() => {
      const alerts = screen.getAllByRole('alert');
      expect(alerts.map((a) => a.textContent)).toEqual(
        expect.arrayContaining([
          expect.stringContaining('connections query failed'),
          expect.stringContaining('sinks query failed'),
        ]),
      );
      expect(screen.getAllByRole('button', { name: 'Retry' }).length).toBeGreaterThanOrEqual(2);
    });
    unmount();
    server.resetHandlers();

    server.use(
      http.get(`${API_BASE}/connections/:id/snapshots`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'snapshot discovery failed' } },
          { status: 500 },
        ),
      ),
    );
    renderAppAs('riley.operator', 'connections');
    await waitFor(() => {
      const snapshotAlerts = screen.getAllByRole('alert');
      expect(snapshotAlerts.map((a) => a.textContent)).toEqual(
        expect.arrayContaining([expect.stringContaining('snapshot discovery failed')]),
      );
      expect(screen.getAllByRole('button', { name: 'Retry' }).length).toBeGreaterThanOrEqual(1);
    });
  });

  it('enqueues a discovery scan, polls until completion, and refreshes discovered snapshots', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'connections');
    await screen.findByText('clickhouse-lower-env');

    // Initial seeded completed job status strip exposes a persistent polite `role="status"` region.
    const completedStrip = await screen.findByText(/last scan completed by/i);
    expect(completedStrip).toBeInTheDocument();
    const completedStatus = completedStrip.closest('[role="status"]');
    expect(completedStatus).not.toBeNull();
    expect(completedStatus).toHaveAttribute('aria-live', 'polite');
    expect(completedStatus).toHaveAttribute('aria-atomic', 'true');

    // Trigger a new scan on claims-postgres (which has no initial discovery job).
    const scanButton = screen.getByRole('button', {
      name: /scan for snapshots on claims-postgres/i,
    });
    expect(scanButton).toBeEnabled();
    await user.click(scanButton);

    // Mock handler advances pending -> leased -> completed asynchronously and adds a new snapshot.
    expect(await screen.findByText(/snap-.*-scan-/i, {}, { timeout: 6000 })).toBeInTheDocument();
  });

  it('disables Scan for Snapshots when the user lacks connections:manage', async () => {
    renderAppAs('pat.viewer', 'connections');
    await screen.findByText('clickhouse-lower-env');

    const scanButton = screen.getByRole('button', {
      name: /scan for snapshots on clinical-backups-s3/i,
    });
    expect(scanButton).toBeDisabled();
  });

  it('shows a timeout warning when a discovery job stays pending and supports Retry Scan on failure', async () => {
    const user = userEvent.setup();
    const staleCreatedAt = new Date(Date.now() - 30_000).toISOString();

    server.use(
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, ({ params }) =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8013-000000000099',
            connection_id: String(params.id),
            status: 'pending',
            requested_by: '00000000-0000-4000-8001-000000000001',
            lease_owner: null,
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: null,
            created_at: staleCreatedAt,
            started_at: null,
            finished_at: null,
          },
        ]),
      ),
    );

    const { unmount } = renderAppAs('riley.operator', 'connections');
    const warnings = await screen.findAllByText(/no active/i);
    expect(warnings.length).toBeGreaterThan(0);
    unmount();

    // Failed discovery job shows sanitized error detail and a Retry Scan button.
    let retryCalled = 0;
    server.use(
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, ({ params }) =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8013-000000000100',
            connection_id: String(params.id),
            status: 'failed',
            requested_by: '00000000-0000-4000-8001-000000000001',
            lease_owner: 'worker-local-1',
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: 'backup source path does not exist',
            created_at: staleCreatedAt,
            started_at: staleCreatedAt,
            finished_at: staleCreatedAt,
          },
        ]),
      ),
      http.post(`${API_BASE}/connections/:id/discover`, ({ params }) => {
        retryCalled += 1;
        const now = new Date().toISOString();
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8013-000000000101',
            connection_id: String(params.id),
            status: 'pending',
            requested_by: '00000000-0000-4000-8001-000000000001',
            lease_owner: null,
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: null,
            created_at: now,
            started_at: null,
            finished_at: null,
          },
          { status: 202 },
        );
      }),
    );

    renderAppAs('riley.operator', 'connections');
    const failureAlerts = await screen.findAllByText(/backup source path does not exist/i);
    expect(failureAlerts.length).toBeGreaterThan(0);
    const alertNode = failureAlerts[0]!.closest('[role="alert"]');
    expect(alertNode).not.toBeNull();
    expect(
      within(alertNode as HTMLElement).queryByRole('button', { name: /retry scan/i }),
    ).toBeNull();
    const retryButtons = screen.getAllByRole('button', { name: /retry scan/i });
    await user.click(retryButtons[0]!);
    expect(retryCalled).toBe(1);
  });

  it('reuses a persistent role="status" container as a discovery job transitions from leased to completed', async () => {
    let pollCount = 0;
    const startedAt = new Date().toISOString();

    server.use(
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, ({ params }) => {
        pollCount += 1;
        const isCompleted = pollCount > 2;
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8013-000000000202',
            connection_id: String(params.id),
            status: isCompleted ? 'completed' : 'leased',
            requested_by: '00000000-0000-4000-8001-000000000001',
            lease_owner: 'worker-scan-7',
            lease_expires_at: null,
            snapshot_id: isCompleted ? 'snap-202' : null,
            tables_discovered: isCompleted ? 6 : 0,
            suggestions_registered: isCompleted ? 9 : 0,
            error_detail: null,
            created_at: startedAt,
            started_at: startedAt,
            finished_at: isCompleted ? new Date().toISOString() : null,
          },
        ]);
      }),
    );

    renderAppAs('riley.operator', 'connections');
    const leasedTexts = await screen.findAllByText(/scanning source via/i);
    const statusContainer = leasedTexts[0]!.closest('[role="status"]');
    expect(statusContainer).not.toBeNull();
    expect(statusContainer).toHaveAttribute('aria-live', 'polite');
    expect(statusContainer).toHaveAttribute('aria-atomic', 'true');

    await waitFor(
      () => {
        expect(statusContainer).toHaveTextContent(
          /last scan completed by worker-scan-7 · 6 tables discovered · 9 classification suggestions ready/i,
        );
      },
      { timeout: 6000 },
    );
  });

  it('exposes LoadingStatus with role="status" while connections, sinks, and snapshots load', async () => {
    server.use(
      http.get(`${API_BASE}/connections`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return HttpResponse.json([
          {
            id: 'conn-loading-1',
            name: 'clinical-backups-s3',
            kind: 'mssql-bak',
            config: { uri: 's3://bucket/a.bak' },
            secret_id: null,
            created_by: 'u-admin',
            created_at: new Date().toISOString(),
          },
        ]);
      }),
      http.get(`${API_BASE}/sinks`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/connections/:id/snapshots`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('riley.operator', 'connections');
    const connLoading = await screen.findByText(/loading connections…/i);
    expect(connLoading).toHaveAttribute('role', 'status');
    expect(connLoading).toHaveAttribute('aria-live', 'polite');
    expect(connLoading).toHaveAttribute('aria-atomic', 'true');

    const sinkLoading = screen.getByText(/loading sinks…/i);
    expect(sinkLoading).toHaveAttribute('role', 'status');
    expect(sinkLoading).toHaveAttribute('aria-live', 'polite');
    expect(sinkLoading).toHaveAttribute('aria-atomic', 'true');

    const snapLoading = await screen.findByText(/^Loading…$/);
    expect(snapLoading).toHaveAttribute('role', 'status');
    expect(snapLoading).toHaveAttribute('aria-live', 'polite');
    expect(snapLoading).toHaveAttribute('aria-atomic', 'true');
  });

  it('exposes aria-expanded/aria-controls and restores focus on cancel and Escape for Add Source and Add Sink', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'connections');

    const addSourceBtn = await screen.findByRole('button', { name: /add source/i });
    expect(addSourceBtn).toHaveAttribute('aria-expanded', 'false');
    expect(addSourceBtn.getAttribute('aria-controls')).toBeTruthy();

    await user.click(addSourceBtn);
    expect(addSourceBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText(/connection name/i)).toHaveFocus();

    await user.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(addSourceBtn).toHaveAttribute('aria-expanded', 'false');
    expect(addSourceBtn).toHaveFocus();

    await user.click(addSourceBtn);
    await user.keyboard('{Escape}');
    expect(addSourceBtn).toHaveAttribute('aria-expanded', 'false');
    expect(addSourceBtn).toHaveFocus();

    const addSinkBtn = screen.getByRole('button', { name: /add sink/i });
    expect(addSinkBtn).toHaveAttribute('aria-expanded', 'false');
    expect(addSinkBtn.getAttribute('aria-controls')).toBeTruthy();

    await user.click(addSinkBtn);
    expect(addSinkBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText(/sink name/i)).toHaveFocus();

    await user.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(addSinkBtn).toHaveAttribute('aria-expanded', 'false');
    expect(addSinkBtn).toHaveFocus();
  });
});
