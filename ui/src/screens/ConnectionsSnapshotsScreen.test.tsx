import { screen, within } from '@testing-library/react';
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
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.map((a) => a.textContent)).toEqual(
      expect.arrayContaining(['connections query failed', 'sinks query failed']),
    );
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
    expect(await screen.findAllByRole('alert')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ textContent: 'snapshot discovery failed' }),
      ]),
    );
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
});
