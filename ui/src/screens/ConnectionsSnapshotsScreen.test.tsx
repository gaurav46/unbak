import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { SECRET_CLICKHOUSE_INGEST, SECRET_PG_CLAIMS } from '../mocks/data';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

describe('ConnectionsSnapshotsScreen', () => {
  it('validates structured source & sink forms, handles UUID fallback validation, and surfaces server errors', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'connections');
    await screen.findByText('clickhouse-lower-env');

    // Source connection form (mssql-bak default): invalid Backup URI scheme rejected locally.
    await user.click(screen.getByRole('button', { name: /add source/i }));
    const connForm = screen.getByRole('form', { name: /register source connection/i });
    await user.type(within(connForm).getByLabelText(/connection name/i), 'bad-uri-conn');
    await user.type(within(connForm).getByLabelText(/backup uri/i), 'http://invalid-scheme/bak/');
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    expect(await within(connForm).findByRole('alert')).toHaveTextContent(
      /backup uri must start with/i,
    );

    // Operator lacks keys:read -> gets Secret ID text input with client-side UUID validation.
    const backupUri = within(connForm).getByLabelText(/backup uri/i);
    await user.clear(backupUri);
    await user.type(backupUri, 'gs://synthetic-backups/clinical/');
    const secretInput = within(connForm).getByLabelText(/secret id \(optional uuid\)/i);
    await user.type(secretInput, 'not-a-uuid');
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    expect(await within(connForm).findByRole('alert')).toHaveTextContent(
      /secret id must be a valid uuid/i,
    );

    // Valid UUID + trigger server 409 conflict error first.
    server.use(
      http.post(`${API_BASE}/connections`, () =>
        HttpResponse.json(
          { error: { code: 'conflict', message: 'connection name already registered' } },
          { status: 409 },
        ),
      ),
    );
    await user.clear(secretInput);
    await user.type(secretInput, SECRET_PG_CLAIMS);
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    expect(await within(connForm).findByRole('alert')).toHaveTextContent(
      /connection name already registered/i,
    );

    // Allow creation to succeed -> renders created connection and its secret_id.
    server.resetHandlers();
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    expect(await screen.findByText(SECRET_PG_CLAIMS)).toBeInTheDocument();

    // Re-open connection form and click Cancel.
    await user.click(screen.getByRole('button', { name: /add source/i }));
    const reopenedConnForm = screen.getByRole('form', { name: /register source connection/i });
    await user.click(within(reopenedConnForm).getByRole('button', { name: /^cancel$/i }));
    expect(
      screen.queryByRole('form', { name: /register source connection/i }),
    ).not.toBeInTheDocument();

    // Sink form (clickhouse default -> switch to iceberg): bad URL scheme rejected locally, then Cancel.
    await user.click(screen.getByRole('button', { name: /add sink/i }));
    const sinkForm = screen.getByRole('form', { name: /register target sink/i });
    await user.type(within(sinkForm).getByLabelText(/sink name/i), 'bad-sink');
    await user.selectOptions(within(sinkForm).getByLabelText(/sink engine/i), 'iceberg');
    await user.type(within(sinkForm).getByLabelText(/object store url/i), 'http://invalid-scheme');
    await user.type(within(sinkForm).getByLabelText(/namespace/i), 'qa_lake');
    await user.click(within(sinkForm).getByRole('button', { name: /save sink/i }));
    expect(await within(sinkForm).findByRole('alert')).toHaveTextContent(
      /object store url must use/i,
    );

    await user.click(within(sinkForm).getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('form', { name: /register target sink/i })).not.toBeInTheDocument();
  });

  it('populates Secret Key selector from GET /keys for Admin and saves selected secret_id', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByText('clickhouse-lower-env');

    const sinksSection = screen.getByRole('region', { name: /target sinks/i });
    await user.click(within(sinksSection).getByRole('button', { name: /add sink/i }));
    const sinkForm = within(sinksSection).getByRole('form', { name: /register target sink/i });

    await user.type(within(sinkForm).getByLabelText(/sink name/i), 'auth-clickhouse-sink');
    await user.type(
      within(sinkForm).getByLabelText(/endpoint url/i),
      'http://ch-auth.synthetic.example:8123',
    );
    await user.type(within(sinkForm).getByLabelText(/^database$/i), 'analytics_auth');

    const secretSelect = within(sinkForm).getByLabelText(/^secret key$/i);
    await waitFor(() => {
      expect(
        within(secretSelect).getByRole('option', { name: /clickhouse-ingest-key \(v1\)/i }),
      ).toBeInTheDocument();
    });
    await user.selectOptions(secretSelect, SECRET_CLICKHOUSE_INGEST);
    await user.click(within(sinkForm).getByRole('button', { name: /save sink/i }));

    expect(await within(sinksSection).findByText('auth-clickhouse-sink')).toBeInTheDocument();
    expect(within(sinksSection).getByText('clickhouse-ingest-key (v1)')).toBeInTheDocument();
  });

  it('supports inline Test probe, expandable inline Edit with Test and Save, and name-confirmed Delete (including 409 Conflict)', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');

    const connectionsSection = screen.getByRole('region', { name: /source connections/i });
    await within(connectionsSection).findByText('claims-postgres');

    // Row Test action on claims-postgres renders 3-step probe result.
    await user.click(
      within(connectionsSection).getByRole('button', { name: /^test claims-postgres$/i }),
    );
    const probeStatus = await within(connectionsSection).findByRole('status');
    expect(probeStatus).toHaveTextContent(/configuration valid/i);
    expect(probeStatus).toHaveTextContent(/secret reference/i);
    expect(probeStatus).toHaveTextContent(/network reachability/i);

    await user.click(within(probeStatus).getByRole('button', { name: /dismiss test result/i }));
    expect(within(connectionsSection).queryByRole('status')).not.toBeInTheDocument();

    // Expand inline Edit on claims-postgres -> unreachable host blocks Test and Save.
    await user.click(
      within(connectionsSection).getByRole('button', { name: /^edit claims-postgres$/i }),
    );
    const editForm = within(connectionsSection).getByRole('form', {
      name: /edit source connection claims-postgres/i,
    });
    const hostInput = within(editForm).getByLabelText(/^host$/i);
    await user.clear(hostInput);
    await user.type(hostInput, 'unreachable.synthetic.example');
    await user.click(within(editForm).getByRole('button', { name: /test and save/i }));

    // Probe fails -> form stays open and displays fatal alert with hint.
    expect(await within(editForm).findByRole('alert')).toHaveTextContent(/timed out/i);
    expect(editForm).toBeInTheDocument();

    // Fix host & attach Secret Key -> Test and Save succeeds and closes inline edit form.
    await user.clear(hostInput);
    await user.type(hostInput, 'pg-v2.synthetic.example');
    await user.selectOptions(within(editForm).getByLabelText(/^secret key$/i), SECRET_PG_CLAIMS);
    await user.click(within(editForm).getByRole('button', { name: /test and save/i }));

    await waitFor(() => {
      expect(
        within(connectionsSection).queryByRole('form', {
          name: /edit source connection claims-postgres/i,
        }),
      ).not.toBeInTheDocument();
    });
    expect(
      within(connectionsSection).getByText(/host=pg-v2\.synthetic\.example/),
    ).toBeInTheDocument();
    expect(within(connectionsSection).getByText('pg-claims-ro-key (v2)')).toBeInTheDocument();

    // Deleting a referenced connection (claims-postgres has snapshots) surfaces 409 Conflict inside dialog.
    await user.click(
      within(connectionsSection).getByRole('button', { name: /^delete claims-postgres$/i }),
    );
    const deleteDialog = screen.getByRole('dialog', { name: /delete source connection/i });
    const confirmDeleteBtn = within(deleteDialog).getByRole('button', {
      name: /delete source connection/i,
    });
    expect(confirmDeleteBtn).toBeDisabled();
    await user.type(
      within(deleteDialog).getByLabelText(/type claims-postgres to confirm/i),
      'claims-postgres',
    );
    expect(confirmDeleteBtn).toBeEnabled();
    await user.click(confirmDeleteBtn);
    expect(await within(deleteDialog).findByRole('alert')).toHaveTextContent(
      /cannot be deleted while/i,
    );
    await user.click(within(deleteDialog).getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Create an unreferenced connection, then delete it via the name-confirmation dialog.
    await user.click(within(connectionsSection).getByRole('button', { name: /add source/i }));
    const addForm = within(connectionsSection).getByRole('form', {
      name: /register source connection/i,
    });
    await user.type(within(addForm).getByLabelText(/connection name/i), 'temp-removable-conn');
    await user.type(within(addForm).getByLabelText(/backup uri/i), 's3://synthetic-temp/bak/');
    await user.click(within(addForm).getByRole('button', { name: /save source connection/i }));
    expect(await within(connectionsSection).findByText('temp-removable-conn')).toBeInTheDocument();

    await user.click(
      within(connectionsSection).getByRole('button', { name: /^delete temp-removable-conn$/i }),
    );
    const tempDialog = screen.getByRole('dialog', { name: /delete source connection/i });
    await user.type(
      within(tempDialog).getByLabelText(/type temp-removable-conn to confirm/i),
      'temp-removable-conn',
    );
    await user.click(within(tempDialog).getByRole('button', { name: /delete source connection/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(within(connectionsSection).queryByText('temp-removable-conn')).not.toBeInTheDocument();
    });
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
