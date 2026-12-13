import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

describe('ConnectionsSnapshotsScreen', () => {
  it('validates JSON object configs, handles cancel/secret_id, and surfaces server errors on forms', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'connections');
    await screen.findByText('clickhouse-lower-env');

    // Source connection form: non-object JSON (array) rejected locally.
    await user.click(screen.getByRole('button', { name: /add source/i }));
    const connForm = screen.getByRole('form', { name: /register source connection/i });
    await user.type(within(connForm).getByLabelText(/connection name/i), 'bad-array-conn');
    const connConfig = within(connForm).getByLabelText(/config \(json, no secrets\)/i);
    await user.clear(connConfig);
    await user.click(connConfig);
    await user.paste('[1, 2]');
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    expect(await within(connForm).findByRole('alert')).toHaveTextContent(
      /config must be a json object/i,
    );

    // Empty config parses as {} and secret_id is forwarded; trigger server error first.
    server.use(
      http.post(`${API_BASE}/connections`, () =>
        HttpResponse.json(
          { error: { code: 'conflict', message: 'connection name already registered' } },
          { status: 409 },
        ),
      ),
    );
    await user.clear(connConfig);
    await user.type(within(connForm).getByLabelText(/secret id/i), 'sec-001');
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    expect(await within(connForm).findByRole('alert')).toHaveTextContent(
      /connection name already registered/i,
    );

    // Allow creation to succeed with empty config and secret_id -> renders Secret badge and — config.
    server.resetHandlers();
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    expect(await screen.findByText('sec-001')).toBeInTheDocument();

    // Re-open connection form and click Cancel.
    await user.click(screen.getByRole('button', { name: /add source/i }));
    const reopenedConnForm = screen.getByRole('form', { name: /register source connection/i });
    await user.click(within(reopenedConnForm).getByRole('button', { name: /^cancel$/i }));
    expect(
      screen.queryByRole('form', { name: /register source connection/i }),
    ).not.toBeInTheDocument();

    // Sink form: malformed JSON config error, server validation error (bad URL), then Cancel.
    await user.click(screen.getByRole('button', { name: /add sink/i }));
    const sinkForm = screen.getByRole('form', { name: /register target sink/i });
    await user.type(within(sinkForm).getByLabelText(/sink name/i), 'bad-sink');
    const sinkConfig = within(sinkForm).getByLabelText(/sink config \(json, no secrets\)/i);
    await user.clear(sinkConfig);
    await user.type(sinkConfig, 'not-json');
    await user.click(within(sinkForm).getByRole('button', { name: /save sink/i }));
    expect(await within(sinkForm).findByRole('alert')).toHaveTextContent(/not valid json/i);

    await user.clear(sinkConfig);
    await user.click(sinkConfig);
    await user.paste('{"retries": 3}');
    await user.type(within(sinkForm).getByLabelText(/object store url/i), 'http://invalid-scheme');
    await user.click(within(sinkForm).getByRole('button', { name: /save sink/i }));
    expect(await within(sinkForm).findByRole('alert')).toHaveTextContent(
      /object store url must use/i,
    );

    await user.click(within(sinkForm).getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('form', { name: /register target sink/i })).not.toBeInTheDocument();
  });

  it('submits optional secret_id on Add Sink form, clears on success, and renders it in Target Sinks', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'connections');
    await screen.findByText('clickhouse-lower-env');

    const sinksSection = screen.getByRole('region', { name: /target sinks/i });

    // Submit with a Secret ID -> persisted by MSW, rendered in Target Sinks, and cleared on reopen.
    await user.click(within(sinksSection).getByRole('button', { name: /add sink/i }));
    const sinkForm = within(sinksSection).getByRole('form', { name: /register target sink/i });
    await user.type(within(sinkForm).getByLabelText(/sink name/i), 'auth-clickhouse-sink');
    await user.type(
      within(sinkForm).getByLabelText(/secret id/i),
      '  7f3c9a12-4b8e-4d21-9c0a-2e6f8b1d3a45  ',
    );
    await user.click(within(sinkForm).getByRole('button', { name: /save sink/i }));

    expect(
      await within(sinksSection).findByText('7f3c9a12-4b8e-4d21-9c0a-2e6f8b1d3a45'),
    ).toBeInTheDocument();
    expect(
      within(sinksSection).queryByRole('form', { name: /register target sink/i }),
    ).not.toBeInTheDocument();

    // Reopen form and verify the Secret ID input was cleared.
    await user.click(within(sinksSection).getByRole('button', { name: /add sink/i }));
    const reopenedForm = within(sinksSection).getByRole('form', { name: /register target sink/i });
    expect(within(reopenedForm).getByLabelText(/secret id/i)).toHaveValue('');

    // Verify exact request payloads: trimmed secret_id when provided, null when blank.
    const submittedPayloads: Array<{ name: string; secret_id?: string | null }> = [];
    server.use(
      http.post(`${API_BASE}/sinks`, async ({ request }) => {
        const body = (await request.json()) as {
          name: string;
          kind: string;
          config?: unknown;
          object_store_url?: string | null;
          secret_id?: string | null;
        };
        submittedPayloads.push({ name: body.name, secret_id: body.secret_id });
        return HttpResponse.json(
          {
            id: `sink-test-${submittedPayloads.length}`,
            name: body.name,
            kind: body.kind,
            config: body.config ?? {},
            object_store_url: body.object_store_url ?? null,
            secret_id: body.secret_id ?? null,
            created_by: 'u-operator',
            created_at: new Date().toISOString(),
          },
          { status: 201 },
        );
      }),
    );

    // Blank secret_id submits null.
    await user.type(within(reopenedForm).getByLabelText(/sink name/i), 'unauth-sink');
    await user.click(within(reopenedForm).getByRole('button', { name: /save sink/i }));
    await waitFor(() => {
      expect(
        within(sinksSection).queryByRole('form', { name: /register target sink/i }),
      ).not.toBeInTheDocument();
    });

    // Whitespace-padded secret_id submits trimmed string.
    await user.click(within(sinksSection).getByRole('button', { name: /add sink/i }));
    const thirdForm = within(sinksSection).getByRole('form', { name: /register target sink/i });
    await user.type(within(thirdForm).getByLabelText(/sink name/i), 'trimmed-secret-sink');
    await user.type(within(thirdForm).getByLabelText(/secret id/i), '  sec-sink-42  ');
    await user.click(within(thirdForm).getByRole('button', { name: /save sink/i }));
    await waitFor(() => {
      expect(
        within(sinksSection).queryByRole('form', { name: /register target sink/i }),
      ).not.toBeInTheDocument();
    });

    expect(submittedPayloads).toEqual([
      { name: 'unauth-sink', secret_id: null },
      { name: 'trimmed-secret-sink', secret_id: 'sec-sink-42' },
    ]);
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

    // Initial seeded completed job status strip is visible for clinical-backups-s3, and does NOT
    // carry a noisy live `role="status"` region on mount.
    const completedStrip = await screen.findByText(/last scan completed by/i);
    expect(completedStrip).toBeInTheDocument();
    expect(completedStrip.closest('[role="status"]')).toBeNull();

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
    const retryButtons = screen.getAllByRole('button', { name: /retry scan/i });
    await user.click(retryButtons[0]!);
    expect(retryCalled).toBe(1);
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
