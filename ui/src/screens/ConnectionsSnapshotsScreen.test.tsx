import { type InfiniteData, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { API_BASE } from '../api/client';
import {
  CONNECTIONS_HYDRATION_STALE_TIME_MS,
  DEFAULT_PROBE_POLL_INTERVAL_MS,
  setProbePollIntervalMs,
} from '../api/hooks';
import type {
  ClassificationListResponse,
  Connection,
  DiscoveryJob,
  RealtimeEventKind,
} from '../api/types';
import {
  allowedConnectorSecretPurposes,
  creatableConnectorSecretPurposes,
} from '../lib/connectorFormState';
import * as FormControlsModule from '../components/FormControls';
import { RealtimeConnectionContext, RealtimeProvider } from '../context/RealtimeContext';
import { SessionProvider } from '../context/SessionContext';
import { emitSimulatedRemotePacket } from '../lib/realtime/mockRealtimeBus';
import * as useLiveClockModule from '../lib/useLiveClock';
import { DEFAULT_WORKSPACE_ID, SECRET_CLICKHOUSE_INGEST, SECRET_PG_CLAIMS } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import { ConnectionsSnapshotsScreen } from './ConnectionsSnapshotsScreen';

describe('ConnectionsSnapshotsScreen', () => {
  it('validates structured source & sink forms, collapsed Advanced JSON, UUID fallback, and surfaces server errors', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'connections');
    await screen.findByText('clickhouse-lower-env');

    // Source connection form (mssql-bak default): invalid Backup URI scheme rejected locally.
    await user.click(screen.getByRole('button', { name: /add source/i }));
    const connForm = screen.getByRole('form', { name: /register source connection/i });
    expect(await within(connForm).findByLabelText(/database filter/i)).toBeInTheDocument();
    await user.type(within(connForm).getByLabelText(/connection name/i), 'bad-uri-conn');
    const backupUriInput = within(connForm).getByLabelText(/backup uri/i);
    await user.click(backupUriInput);
    await user.paste('http://invalid-scheme/bak/');
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    expect(await within(connForm).findByRole('alert')).toHaveTextContent(
      /backup uri must start with/i,
    );

    // Valid Backup URI + optional Database Filter + non-object Advanced JSON rejected locally.
    const backupUri = within(connForm).getByLabelText(/backup uri/i);
    await user.clear(backupUri);
    await user.click(backupUri);
    await user.paste('gs://synthetic-backups/clinical/');
    await user.type(within(connForm).getByLabelText(/database filter/i), 'ClaimsDB');
    await user.click(
      within(connForm).getByRole('button', { name: /advanced json \(optional, no secrets\)/i }),
    );
    const connConfig = within(connForm).getByLabelText(/advanced json \(optional, no secrets\)/i);
    await user.click(connConfig);
    await user.paste('[1, 2]');
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    expect(await within(connForm).findByRole('alert')).toHaveTextContent(/must be a json object/i);
    await user.clear(connConfig);

    // Operator has connections:manage (without keys:read) -> gets scoped credential-keys
    // Secret Key dropdown, disabled + New Secret button, and helper copy without CLI references.
    const secretSelect = within(connForm).getByLabelText(/^secret key$/i);
    expect(secretSelect).toBeEnabled();
    expect(secretSelect.tagName).toBe('SELECT');
    await waitFor(() => {
      expect(
        within(secretSelect).getByRole('option', {
          name: /pg-claims-readonly-cred \(connection credential · v1\)/i,
        }),
      ).toBeInTheDocument();
    });
    expect(
      within(secretSelect).queryByRole('option', { name: /patient-token-key/i }),
    ).not.toBeInTheDocument();
    expect(
      within(secretSelect).queryByRole('option', { name: /dob-date-shift-key/i }),
    ).not.toBeInTheDocument();
    const newSecretBtn = within(connForm).getByRole('button', { name: /\+ new secret/i });
    expect(newSecretBtn).toHaveAttribute('aria-disabled', 'true');
    expect(connForm).not.toHaveTextContent(/\bCLI\b/i);
    expect(connForm).toHaveTextContent(/Keys & Secrets/i);

    // Select a connection_credential secret + trigger server 409 conflict error first.
    server.use(
      http.post(`${API_BASE}/connections`, () =>
        HttpResponse.json(
          { error: { code: 'conflict', message: 'connection name already registered' } },
          { status: 409 },
        ),
      ),
    );
    await user.selectOptions(secretSelect, SECRET_PG_CLAIMS);
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    expect(await within(connForm).findByRole('alert')).toHaveTextContent(
      /connection name already registered/i,
    );

    // Allow creation to succeed -> renders created connection and its resolved credential label.
    server.resetHandlers();
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    const sourcesSection = screen.getByRole('region', { name: /source connections/i });
    expect(await within(sourcesSection).findByText('bad-uri-conn')).toBeInTheDocument();
    expect(
      within(sourcesSection).getAllByText('pg-claims-readonly-cred (v1)').length,
    ).toBeGreaterThan(0);

    // Re-open connection form, switch to PostgreSQL, verify typed fields, then Cancel.
    await user.click(screen.getByRole('button', { name: /add source/i }));
    const reopenedConnForm = screen.getByRole('form', { name: /register source connection/i });
    await user.selectOptions(within(reopenedConnForm).getByLabelText(/source kind/i), 'postgres');
    expect(within(reopenedConnForm).getByLabelText(/^host$/i)).toBeInTheDocument();
    expect(within(reopenedConnForm).getByLabelText(/^port$/i)).toHaveValue('5432');
    expect(within(reopenedConnForm).getByLabelText(/^database$/i)).toBeInTheDocument();
    expect(within(reopenedConnForm).getByLabelText(/ssl mode/i)).toHaveValue('require');
    await user.click(within(reopenedConnForm).getByRole('button', { name: /^cancel$/i }));
    const cancelConnDialog = await screen.findByRole('dialog', {
      name: /unsaved connection changes/i,
    });
    await user.click(within(cancelConnDialog).getByRole('button', { name: /discard changes/i }));
    expect(
      screen.queryByRole('form', { name: /register source connection/i }),
    ).not.toBeInTheDocument();

    // Sink form (clickhouse default -> switch to iceberg): malformed Advanced JSON and bad URL scheme rejected locally, then Cancel.
    await user.click(screen.getByRole('button', { name: /add sink/i }));
    const sinkForm = screen.getByRole('form', { name: /register target sink/i });
    const operatorSinkSecretSelect = await within(sinkForm).findByLabelText(/^secret key$/i);
    expect(operatorSinkSecretSelect).toBeEnabled();
    expect(operatorSinkSecretSelect.tagName).toBe('SELECT');
    expect(sinkForm).not.toHaveTextContent(/\bCLI\b/i);
    await user.type(within(sinkForm).getByLabelText(/sink name/i), 'bad-sink');
    await user.selectOptions(within(sinkForm).getByLabelText(/sink engine/i), 'iceberg');
    const objectStoreInput = within(sinkForm).getByLabelText(/object store url/i);
    await user.click(objectStoreInput);
    await user.paste('http://invalid-scheme');
    await user.type(within(sinkForm).getByLabelText(/^namespace$/i), 'lake_prod');
    await user.click(
      within(sinkForm).getByRole('button', { name: /advanced json \(optional, no secrets\)/i }),
    );
    const sinkConfig = within(sinkForm).getByLabelText(/advanced json \(optional, no secrets\)/i);
    await user.click(sinkConfig);
    await user.paste('not-json');
    await user.click(within(sinkForm).getByRole('button', { name: /save sink/i }));
    const sinkAlerts = await within(sinkForm).findAllByRole('alert');
    expect(sinkAlerts.map((el) => el.textContent).join(' ')).toMatch(/not valid json/i);
    expect(sinkAlerts.map((el) => el.textContent).join(' ')).toMatch(/object store url must use/i);

    await user.clear(sinkConfig);
    await user.click(sinkConfig);
    await user.paste('{"retries": 3}');
    await user.click(within(sinkForm).getByRole('button', { name: /save sink/i }));
    expect(await within(sinkForm).findByRole('alert')).toHaveTextContent(
      /object store url must use/i,
    );

    await user.click(within(sinkForm).getByRole('button', { name: /^cancel$/i }));
    const cancelSinkDialog = await screen.findByRole('dialog', {
      name: /unsaved sink changes/i,
    });
    await user.click(within(cancelSinkDialog).getByRole('button', { name: /discard changes/i }));
    expect(screen.queryByRole('form', { name: /register target sink/i })).not.toBeInTheDocument();
  });

  it('populates Secret Key selector from GET /keys for Admin, submits null or selected secret_id, and clears on success', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByText('clickhouse-lower-env');

    const sinksSection = screen.getByRole('region', { name: /target sinks/i });

    // 1. Blank secret_id submits null.
    await user.click(within(sinksSection).getByRole('button', { name: /add sink/i }));
    const firstForm = within(sinksSection).getByRole('form', { name: /register target sink/i });
    await user.type(await within(firstForm).findByLabelText(/sink name/i), 'unauth-sink');
    await user.type(within(firstForm).getByLabelText(/endpoint url/i), 'https://ch.internal:8443');
    await user.type(within(firstForm).getByLabelText(/^database$/i), 'lower_env');
    await user.click(within(firstForm).getByRole('button', { name: /save sink/i }));
    expect(await within(sinksSection).findByText('unauth-sink')).toBeInTheDocument();

    // 2. Selected secret_id from dropdown submits its ID and displays label.
    await user.click(within(sinksSection).getByRole('button', { name: /add sink/i }));
    const sinkForm = within(sinksSection).getByRole('form', { name: /register target sink/i });
    const secretSelect = within(sinkForm).getByLabelText(/^secret key$/i);
    expect(secretSelect).toHaveValue('');
    await waitFor(() => {
      expect(
        within(secretSelect).getByRole('option', {
          name: /clickhouse-ingest-key \(connection credential · v1\)/i,
        }),
      ).toBeInTheDocument();
    });
    expect(
      within(secretSelect).queryByRole('option', { name: /patient-token-key/i }),
    ).not.toBeInTheDocument();
    await user.type(within(sinkForm).getByLabelText(/sink name/i), 'auth-clickhouse-sink');
    await user.type(
      within(sinkForm).getByLabelText(/endpoint url/i),
      'http://ch-auth.synthetic.example:8123',
    );
    await user.type(within(sinkForm).getByLabelText(/^database$/i), 'analytics_auth');
    await user.selectOptions(secretSelect, SECRET_CLICKHOUSE_INGEST);
    await user.click(within(sinkForm).getByRole('button', { name: /save sink/i }));

    expect(await within(sinksSection).findByText('auth-clickhouse-sink')).toBeInTheDocument();
    expect(within(sinksSection).getByText('clickhouse-ingest-key (v1)')).toBeInTheDocument();
  });

  it('supports inline Test probe, decoupled inline Edit with Test Connection and Save Changes, and name-confirmed Delete (including 409 Conflict)', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');

    const connectionsSection = screen.getByRole('region', { name: /source connections/i });
    await within(connectionsSection).findByText('claims-postgres');

    // Row Test action on claims-postgres (ambient/no secret attached) renders worker probe card with Partial check.
    await user.click(
      within(connectionsSection).getByRole('button', { name: /^test claims-postgres$/i }),
    );
    const probeCard = await within(connectionsSection).findByRole('region', {
      name: /partial check/i,
    });
    expect(probeCard).toHaveTextContent(/partial check/i);
    expect(probeCard).toHaveTextContent(/worker-local-1/i);
    expect(probeCard).toHaveTextContent(/configuration valid/i);
    expect(probeCard).toHaveTextContent(/secret reference/i);
    expect(probeCard).toHaveTextContent(/tls & credentials/i);
    expect(probeCard).toHaveTextContent(/read access/i);
    expect(probeCard).toHaveTextContent(/credentials unwrapped on worker only \(adr 0008\)/i);
    expect(within(probeCard).getByRole('button', { name: /retry on worker/i })).toBeInTheDocument();

    await user.click(within(probeCard).getByRole('button', { name: /dismiss test result/i }));
    expect(
      within(connectionsSection).queryByRole('region', { name: /partial check/i }),
    ).not.toBeInTheDocument();

    // Expand inline Edit on claims-postgres -> exposes Cancel, Test Connection, and Save Changes.
    await user.click(
      within(connectionsSection).getByRole('button', { name: /^edit claims-postgres$/i }),
    );
    const editForm = within(connectionsSection).getByRole('form', {
      name: /edit source connection claims-postgres/i,
    });
    expect(within(editForm).getByRole('button', { name: /^cancel$/i })).toBeInTheDocument();
    expect(within(editForm).getByRole('button', { name: /test connection/i })).toBeInTheDocument();
    const saveChangesBtn = within(editForm).getByRole('button', { name: /save changes/i });
    expect(saveChangesBtn).toBeEnabled();

    // Missing required field blocks Save Changes with a validation alert.
    const hostInput = within(editForm).getByLabelText(/^host$/i);
    await user.clear(hostInput);
    await user.click(saveChangesBtn);
    expect(await within(editForm).findByRole('alert')).toHaveTextContent(/host is required/i);
    expect(editForm).toBeInTheDocument();

    // Unreachable host fails Test Connection, but Save Changes still persists and closes the form.
    await user.click(hostInput);
    await user.paste('unreachable.synthetic.example');
    await user.click(within(editForm).getByRole('button', { name: /test connection/i }));

    // Probe fails -> form stays open and displays fatal alert with hint, while Save Changes stays enabled.
    expect(await within(editForm).findByRole('alert')).toHaveTextContent(/timed out/i);
    expect(editForm).toBeInTheDocument();
    expect(saveChangesBtn).toBeEnabled();

    // Attach Secret Key and click Save Changes even though the probe failed -> persists and closes!
    await user.selectOptions(within(editForm).getByLabelText(/^secret key$/i), SECRET_PG_CLAIMS);
    await user.click(saveChangesBtn);

    await waitFor(() => {
      expect(
        within(connectionsSection).queryByRole('form', {
          name: /edit source connection claims-postgres/i,
        }),
      ).not.toBeInTheDocument();
    });
    expect(
      within(connectionsSection).getByText(/host=unreachable\.synthetic\.example/),
    ).toBeInTheDocument();
    expect(
      within(connectionsSection).getByText('pg-claims-readonly-cred (v1)'),
    ).toBeInTheDocument();

    // Inline Edit on a target sink also exposes Cancel, Test Sink, and Save Changes,
    // rejects embedded credentials, and saves edits even when the target host fails probing.
    const sinksSection = screen.getByRole('region', { name: /target sinks/i });
    await within(sinksSection).findByText('clickhouse-lower-env');
    await user.click(
      within(sinksSection).getByRole('button', { name: /^edit clickhouse-lower-env$/i }),
    );
    const editSinkForm = within(sinksSection).getByRole('form', {
      name: /edit target sink clickhouse-lower-env/i,
    });
    expect(within(editSinkForm).getByRole('button', { name: /^cancel$/i })).toBeInTheDocument();
    expect(within(editSinkForm).getByRole('button', { name: /test sink/i })).toBeInTheDocument();
    const saveSinkChangesBtn = within(editSinkForm).getByRole('button', { name: /save changes/i });
    expect(saveSinkChangesBtn).toBeEnabled();

    // Embedded credentials in endpoint URL are rejected before saving (ADR 0008).
    const endpointInput = within(editSinkForm).getByLabelText(/endpoint url/i);
    await user.clear(endpointInput);
    await user.click(endpointInput);
    await user.paste('http://user:pass@clickhouse.synthetic.example:8123');
    await user.click(saveSinkChangesBtn);
    expect(await within(editSinkForm).findByRole('alert')).toHaveTextContent(/credentials/i);
    expect(editSinkForm).toBeInTheDocument();

    // Unreachable sink endpoint fails Test Sink, yet Save Changes persists and closes the form.
    await user.clear(endpointInput);
    await user.click(endpointInput);
    await user.paste('http://unreachable.synthetic.example:8123');
    await user.click(within(editSinkForm).getByRole('button', { name: /test sink/i }));
    expect(await within(editSinkForm).findByRole('alert')).toHaveTextContent(/timed out/i);
    expect(saveSinkChangesBtn).toBeEnabled();

    await user.click(saveSinkChangesBtn);
    await waitFor(() => {
      expect(
        within(sinksSection).queryByRole('form', {
          name: /edit target sink clickhouse-lower-env/i,
        }),
      ).not.toBeInTheDocument();
    });
    expect(
      within(sinksSection).getByText(/endpoint=http:\/\/unreachable\.synthetic\.example:8123/),
    ).toBeInTheDocument();

    // Deleting a referenced connection (claims-postgres has snapshots) surfaces 409 Conflict inside dialog.
    await user.click(
      within(connectionsSection).getByRole('button', { name: /^delete claims-postgres$/i }),
    );
    const confirmDeleteBtn = await screen.findByRole('button', {
      name: /delete source connection/i,
    });
    const deleteDialog = screen.getByRole('dialog', { name: /delete source connection/i });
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

  it('lets admin create a secret inline via + New Secret and auto-selects it on Add Source', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
    await within(sourcesSection).findByText('clinical-backups-s3');

    // Open Add Source -> Secret Key dropdown populated from /keys + "+ New Secret" button.
    await user.click(within(sourcesSection).getByRole('button', { name: /add source/i }));
    const connForm = within(sourcesSection).getByRole('form', {
      name: /register source connection/i,
    });
    const secretSelect = await within(connForm).findByLabelText(/^secret key$/i);
    await within(connForm).findByRole('option', { name: /s3-clinical-backups-cred/i });

    // Create a new secret inline via + New Secret -> auto-selected in dropdown.
    await user.click(within(connForm).getByRole('button', { name: /\+ new secret/i }));
    const secretNameInput = await screen.findByLabelText(/secret name/i);
    const dialog = screen.getByRole('dialog');
    await user.type(secretNameInput, 'inline-s3-cred');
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
      http.get(`${API_BASE}/connections/overview`, () =>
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

    const failingConnId = '00000000-0000-4000-8002-000000000001';
    server.use(
      http.get(`${API_BASE}/connections/:id/snapshots`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'snapshot discovery failed' } },
          { status: 500 },
        ),
      ),
    );
    renderAppAs('riley.operator', 'connections');
    await screen.findByText('clickhouse-lower-env');
    // Trigger a targeted snapshot refetch via realtime invalidation to surface per-connection error.
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000301',
          seq: 9001,
          occurred_at: new Date().toISOString(),
          kind: 'snapshot_discovered',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000001',
          actor_username: 'riley.operator',
          actor_role: 'operator',
          resource_kind: 'snapshot',
          resource_id: '00000000-0000-4000-8004-000000000301',
          parent_id: failingConnId,
          summary: 'Snapshot discovered',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });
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
    expect(scanButton).toHaveAttribute('aria-disabled', 'true');
  });

  it('shows a timeout warning when a discovery job stays pending and supports Retry Scan on failure', async () => {
    const user = userEvent.setup();
    const staleCreatedAt = new Date(Date.now() - 30_000).toISOString();

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: '00000000-0000-4000-8002-000000000099',
              name: 'pending-source',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/pending.bak' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: staleCreatedAt,
            },
            snapshots: [],
            discovery_jobs: [
              {
                id: '00000000-0000-4000-8013-000000000099',
                connection_id: '00000000-0000-4000-8002-000000000099',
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
            ],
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
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: '00000000-0000-4000-8002-000000000100',
              name: 'failed-source',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/failed.bak' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: staleCreatedAt,
            },
            snapshots: [],
            discovery_jobs: [
              {
                id: '00000000-0000-4000-8013-000000000100',
                connection_id: '00000000-0000-4000-8002-000000000100',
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
            ],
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
    const connId = '00000000-0000-4000-8002-000000000202';
    const startedAt = new Date().toISOString();
    let scanCompleted = false;

    const leasedJob = {
      id: '00000000-0000-4000-8013-000000000202',
      connection_id: connId,
      status: 'leased',
      requested_by: '00000000-0000-4000-8001-000000000001',
      lease_owner: 'worker-scan-7',
      lease_expires_at: null,
      snapshot_id: null,
      tables_discovered: 0,
      suggestions_registered: 0,
      error_detail: null,
      created_at: startedAt,
      started_at: startedAt,
      finished_at: null,
    };

    const completedJob = (connectionId: string) => ({
      id: '00000000-0000-4000-8013-000000000202',
      connection_id: connectionId,
      status: 'completed',
      requested_by: '00000000-0000-4000-8001-000000000001',
      lease_owner: 'worker-scan-7',
      lease_expires_at: null,
      snapshot_id: 'snap-202',
      tables_discovered: 6,
      suggestions_registered: 9,
      error_detail: null,
      created_at: startedAt,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
    });

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'scanning-source',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/scan.bak' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: startedAt,
            },
            snapshots: [],
            discovery_jobs: [scanCompleted ? completedJob(connId) : leasedJob],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, ({ params }) =>
        HttpResponse.json([completedJob(String(params.id))]),
      ),
    );

    renderAppAs('riley.operator', 'connections');
    const leasedTexts = await screen.findAllByText(/scanning source via/i);
    const statusContainer = leasedTexts[0]!.closest('[role="status"]');
    expect(statusContainer).not.toBeNull();
    expect(statusContainer).toHaveAttribute('aria-live', 'polite');
    expect(statusContainer).toHaveAttribute('aria-atomic', 'true');
    expect(
      within(statusContainer as HTMLElement).queryByRole('button', { name: /cancel scan/i }),
    ).toBeNull();
    expect(statusContainer?.textContent).not.toMatch(/just now|\d+[smhd] ago/i);

    // Server emits snapshot_discovered over WebSocket when the worker completes the job.
    scanCompleted = true;
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000202',
          seq: 9002,
          occurred_at: new Date().toISOString(),
          kind: 'snapshot_discovered',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000001',
          actor_username: 'riley.operator',
          actor_role: 'operator',
          resource_kind: 'snapshot',
          resource_id: 'snap-202',
          parent_id: connId,
          summary: 'worker-scan-7 discovered snapshot',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });

    await waitFor(
      () => {
        expect(statusContainer).toHaveTextContent(
          /last scan completed by worker-scan-7 · 6 tables discovered · 9 classification suggestions ready/i,
        );
      },
      { timeout: 6000 },
    );
    expect(statusContainer?.textContent).not.toMatch(/just now|\d+[smhd] ago/i);
  });

  it('ticks pending elapsed time every second, shows Queued (no worker) after 15s, cancels scan, and allows Scan Again', async () => {
    const user = userEvent.setup();
    const connId = '00000000-0000-4000-8002-000000000303';
    const jobId = '00000000-0000-4000-8013-000000000303';
    const createdAt = new Date(Date.now() - 42_000).toISOString();
    let currentStatus: 'pending' | 'cancelled' = 'pending';
    let finishedAt: string | null = null;
    let cancelCalls = 0;
    let rescanCalls = 0;

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'prod-postgres',
              kind: 'postgres',
              config: { host: 'db.example.com', port: 5432, database: 'prod' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: createdAt,
            },
            snapshots: [],
            discovery_jobs: [
              {
                id: jobId,
                connection_id: connId,
                status: currentStatus,
                requested_by: '00000000-0000-4000-8001-000000000001',
                lease_owner: null,
                lease_expires_at: null,
                snapshot_id: null,
                tables_discovered: 0,
                suggestions_registered: 0,
                error_detail: null,
                created_at: createdAt,
                started_at: null,
                finished_at: finishedAt,
              },
            ],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, () =>
        HttpResponse.json([
          {
            id: jobId,
            connection_id: connId,
            status: currentStatus,
            requested_by: '00000000-0000-4000-8001-000000000001',
            lease_owner: null,
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: null,
            created_at: createdAt,
            started_at: null,
            finished_at: finishedAt,
          },
        ]),
      ),
      http.post(`${API_BASE}/connections/:id/discovery-jobs/:jobId/cancel`, () => {
        cancelCalls += 1;
        currentStatus = 'cancelled';
        finishedAt = new Date().toISOString();
        return HttpResponse.json({
          id: jobId,
          connection_id: connId,
          status: 'cancelled',
          requested_by: '00000000-0000-4000-8001-000000000001',
          lease_owner: null,
          lease_expires_at: null,
          snapshot_id: null,
          tables_discovered: 0,
          suggestions_registered: 0,
          error_detail: null,
          created_at: createdAt,
          started_at: null,
          finished_at: finishedAt,
        });
      }),
      http.post(`${API_BASE}/connections/:id/discover`, () => {
        rescanCalls += 1;
        const now = new Date().toISOString();
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8013-000000000304',
            connection_id: connId,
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

    // Header button stops spinning and shows calm Queued (no worker) pill.
    const queuedPill = await screen.findByRole('button', {
      name: /scan queued \(no worker\) on prod-postgres/i,
    });
    expect(queuedPill).toHaveAttribute('aria-disabled', 'true');
    expect(queuedPill).toHaveTextContent('Queued (no worker)');

    // Polite status region excludes elapsed timestamp and buttons, and stays constant across 1s ticks.
    const timeoutMessage = await screen.findByText(/has picked up this scan yet/i);
    const statusContainer = timeoutMessage.closest('[role="status"]');
    expect(statusContainer).not.toBeNull();
    const initialStatusText = statusContainer?.textContent ?? '';
    expect(initialStatusText).not.toMatch(/queued 4\ds ago/i);
    expect(
      within(statusContainer as HTMLElement).queryByRole('button', { name: /cancel scan/i }),
    ).toBeNull();

    // Elapsed timestamp ticks live past its initial value while pending.
    const initialElapsed = await screen.findByText(/queued 4\ds ago/i);
    const initialText = initialElapsed.textContent ?? '';
    await waitFor(
      () => {
        expect(initialElapsed.textContent).not.toBe(initialText);
      },
      { timeout: 3000 },
    );
    expect(statusContainer?.textContent).toBe(initialStatusText);

    // Click Cancel Scan -> calls cancel endpoint, shows neutral cancelled banner & unlocks Scan for Snapshots.
    const cancelBtn = screen.getByRole('button', { name: /cancel scan/i });
    await user.click(cancelBtn);
    expect(cancelCalls).toBe(1);

    await screen.findByText(/discovery scan cancelled\./i);
    expect(statusContainer).toHaveTextContent('Discovery scan cancelled.');
    expect(
      within(statusContainer as HTMLElement).queryByRole('button', { name: /scan again/i }),
    ).toBeNull();

    const unlockedScanBtn = await screen.findByRole('button', {
      name: /scan for snapshots on prod-postgres/i,
    });
    expect(unlockedScanBtn).not.toBeDisabled();

    // Clicking Scan Again triggers a new discovery scan.
    const scanAgainBtn = screen.getByRole('button', { name: /scan again/i });
    await waitFor(() => {
      expect(scanAgainBtn).toHaveFocus();
    });
    await user.click(scanAgainBtn);
    expect(rescanCalls).toBe(1);
  });

  it('restores keyboard focus from Cancel Scan to Scan for Snapshots on completion', async () => {
    const connId = '00000000-0000-4000-8002-000000000401';
    const jobId = '00000000-0000-4000-8013-000000000401';
    const startedAt = new Date().toISOString();
    let jobStatus: 'leased' | 'completed' = 'leased';

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'focus-restore-source',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/focus.bak' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: startedAt,
            },
            snapshots: [],
            discovery_jobs: [
              {
                id: jobId,
                connection_id: connId,
                status: jobStatus,
                requested_by: '00000000-0000-4000-8001-000000000001',
                lease_owner: 'worker-focus-1',
                lease_expires_at: null,
                snapshot_id: jobStatus === 'completed' ? 'snap-401' : null,
                tables_discovered: jobStatus === 'completed' ? 4 : 0,
                suggestions_registered: jobStatus === 'completed' ? 2 : 0,
                error_detail: null,
                created_at: startedAt,
                started_at: startedAt,
                finished_at: jobStatus === 'completed' ? new Date().toISOString() : null,
              },
            ],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, ({ params }) =>
        HttpResponse.json([
          {
            id: jobId,
            connection_id: String(params.id),
            status: jobStatus,
            requested_by: '00000000-0000-4000-8001-000000000001',
            lease_owner: 'worker-focus-1',
            lease_expires_at: null,
            snapshot_id: jobStatus === 'completed' ? 'snap-401' : null,
            tables_discovered: jobStatus === 'completed' ? 4 : 0,
            suggestions_registered: jobStatus === 'completed' ? 2 : 0,
            error_detail: null,
            created_at: startedAt,
            started_at: startedAt,
            finished_at: jobStatus === 'completed' ? new Date().toISOString() : null,
          },
        ]),
      ),
    );

    renderAppAs('riley.operator', 'connections');
    const cancelBtn = await screen.findByRole('button', { name: /cancel scan/i });
    const heading = screen.getByRole('heading', { level: 3, name: 'focus-restore-source' });
    expect(heading).toHaveAttribute('tabindex', '-1');

    act(() => {
      cancelBtn.focus();
    });
    expect(cancelBtn).toHaveFocus();

    jobStatus = 'completed';
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000401',
          seq: 9401,
          occurred_at: new Date().toISOString(),
          kind: 'snapshot_discovered',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000001',
          actor_username: 'riley.operator',
          actor_role: 'operator',
          resource_kind: 'snapshot',
          resource_id: 'snap-401',
          parent_id: connId,
          summary: 'worker-focus-1 discovered snapshot',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });

    await screen.findByText(/last scan completed by/i);
    const scanTrigger = screen.getByRole('button', {
      name: /scan for snapshots on focus-restore-source/i,
    });
    await waitFor(() => {
      expect(scanTrigger).toHaveFocus();
    });
  });

  it('restores keyboard focus to Retry Scan on failure and leaves polite role="status" empty', async () => {
    const connId = '00000000-0000-4000-8002-000000000402';
    const jobId = '00000000-0000-4000-8013-000000000402';
    const startedAt = new Date().toISOString();
    let jobStatus: 'leased' | 'failed' = 'leased';

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'failing-focus-source',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/fail.bak' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: startedAt,
            },
            snapshots: [],
            discovery_jobs: [
              {
                id: jobId,
                connection_id: connId,
                status: jobStatus,
                requested_by: '00000000-0000-4000-8001-000000000001',
                lease_owner: 'worker-fail-1',
                lease_expires_at: null,
                snapshot_id: null,
                tables_discovered: 0,
                suggestions_registered: 0,
                error_detail: jobStatus === 'failed' ? 'Connection refused by source' : null,
                created_at: startedAt,
                started_at: startedAt,
                finished_at: jobStatus === 'failed' ? new Date().toISOString() : null,
              },
            ],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, ({ params }) =>
        HttpResponse.json([
          {
            id: jobId,
            connection_id: String(params.id),
            status: jobStatus,
            requested_by: '00000000-0000-4000-8001-000000000001',
            lease_owner: 'worker-fail-1',
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: jobStatus === 'failed' ? 'Connection refused by source' : null,
            created_at: startedAt,
            started_at: startedAt,
            finished_at: jobStatus === 'failed' ? new Date().toISOString() : null,
          },
        ]),
      ),
    );

    renderAppAs('riley.operator', 'connections');
    const leasedText = await screen.findByText(/scanning source via/i);
    const statusContainer = leasedText.closest('[role="status"]');
    expect(statusContainer).not.toBeNull();

    const cancelBtn = screen.getByRole('button', { name: /cancel scan/i });
    act(() => {
      cancelBtn.focus();
    });
    expect(cancelBtn).toHaveFocus();

    jobStatus = 'failed';
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000402',
          seq: 9402,
          occurred_at: new Date().toISOString(),
          kind: 'snapshot_discovered',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000001',
          actor_username: 'riley.operator',
          actor_role: 'operator',
          resource_kind: 'snapshot',
          resource_id: jobId,
          parent_id: connId,
          summary: 'worker-fail-1 failed discovery',
          affected_user_ids: null,
          severity: 'warning',
        },
      });
    });

    const retryBtn = await screen.findByRole('button', { name: /retry scan/i });
    await waitFor(() => {
      expect(retryBtn).toHaveFocus();
    });
    expect(statusContainer).toHaveTextContent('');
    const alertNode = screen.getByText(/connection refused by source/i).closest('[role="alert"]');
    expect(alertNode).not.toBeNull();
    expect(
      within(alertNode as HTMLElement).queryByRole('button', { name: /retry scan/i }),
    ).toBeNull();
  });

  it('restores keyboard focus to Cancel Scan when Scan Again restarts discovery to pending', async () => {
    const user = userEvent.setup();
    const connId = '00000000-0000-4000-8002-000000000403';
    const createdAt = new Date().toISOString();
    let activeJob = {
      id: '00000000-0000-4000-8013-000000000403',
      connection_id: connId,
      status: 'cancelled' as 'cancelled' | 'pending',
      requested_by: '00000000-0000-4000-8001-000000000001',
      lease_owner: null,
      lease_expires_at: null,
      snapshot_id: null,
      tables_discovered: 0,
      suggestions_registered: 0,
      error_detail: null,
      created_at: createdAt,
      started_at: null,
      finished_at: createdAt as string | null,
    };

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'restart-focus-source',
              kind: 'postgres',
              config: { host: 'db.example.com', port: 5432, database: 'restart' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: createdAt,
            },
            snapshots: [],
            discovery_jobs: [activeJob],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, () => HttpResponse.json([activeJob])),
      http.post(`${API_BASE}/connections/:id/discover`, () => {
        activeJob = {
          ...activeJob,
          id: '00000000-0000-4000-8013-000000000404',
          status: 'pending',
          created_at: new Date().toISOString(),
          finished_at: null,
        };
        return HttpResponse.json(activeJob, { status: 202 });
      }),
    );

    renderAppAs('riley.operator', 'connections');
    const scanAgainBtn = await screen.findByRole('button', { name: /scan again/i });
    await user.click(scanAgainBtn);

    const cancelBtn = await screen.findByRole('button', { name: /cancel scan/i });
    await waitFor(() => {
      expect(cancelBtn).toHaveFocus();
    });
  });

  it('does not steal focus on completion when the user tabbed away from Cancel Scan', async () => {
    const connId = '00000000-0000-4000-8002-000000000405';
    const jobId = '00000000-0000-4000-8013-000000000405';
    const startedAt = new Date().toISOString();
    let jobStatus: 'leased' | 'completed' = 'leased';

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'no-steal-source',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/nosteal.bak' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: startedAt,
            },
            snapshots: [],
            discovery_jobs: [
              {
                id: jobId,
                connection_id: connId,
                status: jobStatus,
                requested_by: '00000000-0000-4000-8001-000000000001',
                lease_owner: 'worker-nosteal-1',
                lease_expires_at: null,
                snapshot_id: jobStatus === 'completed' ? 'snap-405' : null,
                tables_discovered: jobStatus === 'completed' ? 3 : 0,
                suggestions_registered: jobStatus === 'completed' ? 1 : 0,
                error_detail: null,
                created_at: startedAt,
                started_at: startedAt,
                finished_at: jobStatus === 'completed' ? new Date().toISOString() : null,
              },
            ],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, ({ params }) =>
        HttpResponse.json([
          {
            id: jobId,
            connection_id: String(params.id),
            status: jobStatus,
            requested_by: '00000000-0000-4000-8001-000000000001',
            lease_owner: 'worker-nosteal-1',
            lease_expires_at: null,
            snapshot_id: jobStatus === 'completed' ? 'snap-405' : null,
            tables_discovered: jobStatus === 'completed' ? 3 : 0,
            suggestions_registered: jobStatus === 'completed' ? 1 : 0,
            error_detail: null,
            created_at: startedAt,
            started_at: startedAt,
            finished_at: jobStatus === 'completed' ? new Date().toISOString() : null,
          },
        ]),
      ),
    );

    renderAppAs('riley.operator', 'connections');
    const cancelBtn = await screen.findByRole('button', { name: /cancel scan/i });
    const otherControl = screen.getByRole('button', { name: /add source/i });

    act(() => {
      cancelBtn.focus();
    });
    expect(cancelBtn).toHaveFocus();

    // User tabs away to another control outside the status strip before completion.
    act(() => {
      otherControl.focus();
    });
    expect(otherControl).toHaveFocus();

    jobStatus = 'completed';
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000405',
          seq: 9405,
          occurred_at: new Date().toISOString(),
          kind: 'snapshot_discovered',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000001',
          actor_username: 'riley.operator',
          actor_role: 'operator',
          resource_kind: 'snapshot',
          resource_id: 'snap-405',
          parent_id: connId,
          summary: 'worker-nosteal-1 discovered snapshot',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });

    await screen.findByText(/last scan completed by/i);
    expect(otherControl).toHaveFocus();
  });

  it('falls back to the connection heading when Cancel Scan unmounts and Scan for Snapshots is disabled', async () => {
    const connId = '00000000-0000-4000-8002-000000000406';
    const jobId = '00000000-0000-4000-8013-000000000406';
    const startedAt = new Date().toISOString();
    let jobStatus: 'leased' | 'completed' = 'leased';

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'heading-fallback-source',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/fallback.bak' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: startedAt,
            },
            snapshots: [],
            discovery_jobs: [
              {
                id: jobId,
                connection_id: connId,
                status: jobStatus,
                requested_by: '00000000-0000-4000-8001-000000000001',
                lease_owner: 'worker-fallback-1',
                lease_expires_at: null,
                snapshot_id: jobStatus === 'completed' ? 'snap-406' : null,
                tables_discovered: jobStatus === 'completed' ? 2 : 0,
                suggestions_registered: jobStatus === 'completed' ? 1 : 0,
                error_detail: null,
                created_at: startedAt,
                started_at: startedAt,
                finished_at: jobStatus === 'completed' ? new Date().toISOString() : null,
              },
            ],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, ({ params }) =>
        HttpResponse.json([
          {
            id: jobId,
            connection_id: String(params.id),
            status: jobStatus,
            requested_by: '00000000-0000-4000-8001-000000000001',
            lease_owner: 'worker-fallback-1',
            lease_expires_at: null,
            snapshot_id: jobStatus === 'completed' ? 'snap-406' : null,
            tables_discovered: jobStatus === 'completed' ? 2 : 0,
            suggestions_registered: jobStatus === 'completed' ? 1 : 0,
            error_detail: null,
            created_at: startedAt,
            started_at: startedAt,
            finished_at: jobStatus === 'completed' ? new Date().toISOString() : null,
          },
        ]),
      ),
    );

    renderAppAs('riley.operator', 'connections');
    const cancelBtn = await screen.findByRole('button', { name: /cancel scan/i });
    const heading = screen.getByRole('heading', { level: 3, name: 'heading-fallback-source' });
    const scanTrigger = screen.getByRole('button', {
      name: /scanning… for snapshots on heading-fallback-source/i,
    });

    act(() => {
      cancelBtn.focus();
    });
    expect(cancelBtn).toHaveFocus();

    // Simulate trigger button being unavailable/disabled at completion time.
    Object.defineProperty(scanTrigger, 'disabled', { configurable: true, value: true });

    jobStatus = 'completed';
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000406',
          seq: 9406,
          occurred_at: new Date().toISOString(),
          kind: 'snapshot_discovered',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000001',
          actor_username: 'riley.operator',
          actor_role: 'operator',
          resource_kind: 'snapshot',
          resource_id: 'snap-406',
          parent_id: connId,
          summary: 'worker-fallback-1 discovered snapshot',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });

    await screen.findByText(/last scan completed by/i);
    await waitFor(() => {
      expect(heading).toHaveFocus();
    });
  });

  it('exposes LoadingStatus with role="status" while connections, sinks, and snapshots load', async () => {
    server.use(
      http.get(`${API_BASE}/connections/overview`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return HttpResponse.json([
          {
            connection: {
              id: 'conn-loading-1',
              name: 'clinical-backups-s3',
              kind: 'mssql-bak',
              config: { uri: 's3://bucket/a.bak' },
              secret_id: null,
              created_by: 'u-admin',
              created_at: new Date().toISOString(),
            },
            snapshots: [],
            discovery_jobs: [],
          },
        ]);
      }),
      http.get(`${API_BASE}/sinks`, async () => {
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

    const snapLoading = screen.getByText(/loading discovered snapshots…/i);
    expect(snapLoading).toHaveAttribute('role', 'status');
    expect(snapLoading).toHaveAttribute('aria-live', 'polite');
    expect(snapLoading).toHaveAttribute('aria-atomic', 'true');
  });

  it('exposes aria-expanded/aria-controls and restores focus on cancel and Escape for Add Source and Add Sink', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'connections');

    const addSourceBtn = await screen.findByRole('button', { name: /add source/i });
    expect(addSourceBtn).toHaveAttribute('aria-expanded', 'false');
    expect(addSourceBtn).not.toHaveAttribute('aria-controls');

    await user.click(addSourceBtn);
    expect(addSourceBtn).toHaveAttribute('aria-expanded', 'true');
    expect(addSourceBtn.getAttribute('aria-controls')).toBeTruthy();
    expect(document.getElementById(addSourceBtn.getAttribute('aria-controls')!)).not.toBeNull();
    expect(screen.getByLabelText(/connection name/i)).toHaveFocus();

    await user.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(addSourceBtn).toHaveAttribute('aria-expanded', 'false');
    expect(addSourceBtn).not.toHaveAttribute('aria-controls');
    expect(addSourceBtn).toHaveFocus();

    await user.click(addSourceBtn);
    await user.keyboard('{Escape}');
    expect(addSourceBtn).toHaveAttribute('aria-expanded', 'false');
    expect(addSourceBtn).not.toHaveAttribute('aria-controls');
    expect(addSourceBtn).toHaveFocus();

    const addSinkBtn = screen.getByRole('button', { name: /add sink/i });
    expect(addSinkBtn).toHaveAttribute('aria-expanded', 'false');
    expect(addSinkBtn).not.toHaveAttribute('aria-controls');

    await user.click(addSinkBtn);
    expect(addSinkBtn).toHaveAttribute('aria-expanded', 'true');
    expect(addSinkBtn.getAttribute('aria-controls')).toBeTruthy();
    expect(document.getElementById(addSinkBtn.getAttribute('aria-controls')!)).not.toBeNull();
    expect(screen.getByLabelText(/sink name/i)).toHaveFocus();

    await user.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(addSinkBtn).toHaveAttribute('aria-expanded', 'false');
    expect(addSinkBtn).toHaveFocus();
  });

  it('renders structured empty states with RBAC-gated registration CTAs and Saving… pending feedback', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/connections/overview`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
    );

    // Viewer lacks connections:manage -> sees empty states without enabled Add Source/Add Sink CTAs.
    const { unmount } = renderAppAs('pat.viewer', 'connections');
    const viewerSources = screen.getByRole('region', { name: /source connections/i });
    const viewerSinks = screen.getByRole('region', { name: /target sinks/i });
    expect(
      await within(viewerSources).findByText(/no source connections yet/i),
    ).toBeInTheDocument();
    expect(await within(viewerSinks).findByText(/no target sinks yet/i)).toBeInTheDocument();
    const viewerAddSources = within(viewerSources).getAllByRole('button', { name: /add source/i });
    expect(viewerAddSources).toHaveLength(1);
    expect(viewerAddSources[0]).toHaveAttribute('aria-disabled', 'true');
    const viewerAddSinks = within(viewerSinks).getAllByRole('button', { name: /add sink/i });
    expect(viewerAddSinks).toHaveLength(1);
    expect(viewerAddSinks[0]).toHaveAttribute('aria-disabled', 'true');
    unmount();

    // Operator with connections:manage -> empty state CTA opens the form and shows Saving… while pending.
    let resolveSave!: () => void;
    server.use(
      http.get(`${API_BASE}/connections/overview`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.post(`${API_BASE}/connections`, async () => {
        await new Promise<void>((r) => {
          resolveSave = r;
        });
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8002-000000000090',
            name: 'pending-source',
            kind: 'mssql-bak',
            config: { bucket: 's3://synthetic-backups/nightly.bak' },
            secret_id: null,
            created_at: '2026-12-01T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('riley.operator', 'connections');
    const sourcesSection = screen.getByRole('region', { name: /source connections/i });
    expect(
      await within(sourcesSection).findByText(/no source connections yet/i),
    ).toBeInTheDocument();

    await user.click(
      within(sourcesSection).getByRole('button', { name: /register first source/i }),
    );

    const connForm = screen.getByRole('form', { name: /register source connection/i });
    await user.type(within(connForm).getByLabelText(/connection name/i), 'pending-source');
    await user.type(
      within(connForm).getByLabelText(/backup uri/i),
      's3://synthetic-backups/nightly.bak',
    );
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));

    const savingBtn = await within(connForm).findByRole('button', { name: /saving…/i });
    expect(savingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(savingBtn).toHaveAttribute('aria-busy', 'true');

    resolveSave();
    await waitFor(() =>
      expect(
        screen.queryByRole('form', { name: /register source connection/i }),
      ).not.toBeInTheDocument(),
    );
  });

  it('renders Next step strip, single 6-stage progress bar, and EmptyState panels on a fresh server and allows dismissing', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/governance/readiness`, () =>
        HttpResponse.json({
          has_connections: false,
          has_snapshots: false,
          has_approver: false,
        }),
      ),
      http.get(`${API_BASE}/connections/overview`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
    );

    renderAppAs('riley.operator', 'connections');

    const nextStep = await screen.findByRole('region', { name: /next step/i });
    expect(screen.getByText('0 of 6 complete')).toBeInTheDocument();
    expect(screen.queryByText(/of 5 complete/i)).not.toBeInTheDocument();
    expect(within(nextStep).getByRole('button', { name: /add source/i })).toBeInTheDocument();
    expect(
      within(nextStep).getByRole('button', { name: /load sample dataset/i }),
    ).toBeInTheDocument();

    const sourcesSection = screen.getByRole('region', { name: /source connections/i });
    expect(within(sourcesSection).getByText('No source connections yet')).toBeInTheDocument();
    await user.click(
      within(sourcesSection).getByRole('button', { name: /register first source/i }),
    );
    expect(
      within(sourcesSection).getByRole('form', { name: /register source connection/i }),
    ).toBeInTheDocument();
    expect(within(sourcesSection).getByText(/\/api\/keys/i)).toBeInTheDocument();
    await user.click(within(sourcesSection).getByRole('button', { name: /^cancel$/i }));

    const sinksSection = screen.getByRole('region', { name: /target sinks/i });
    expect(within(sinksSection).getByText('No target sinks yet')).toBeInTheDocument();
    await user.click(within(sinksSection).getByRole('button', { name: /register target sink/i }));
    expect(
      within(sinksSection).getByRole('form', { name: /register target sink/i }),
    ).toBeInTheDocument();
    await user.click(within(sinksSection).getByRole('button', { name: /^cancel$/i }));

    const snapshotsSection = screen.getByRole('region', { name: /discovered snapshots/i });
    expect(within(snapshotsSection).getByText('No snapshots discovered yet')).toBeInTheDocument();

    // Dismissing Next step hides the strip.
    await user.click(within(nextStep).getByRole('button', { name: /dismiss next step/i }));
    expect(screen.queryByRole('region', { name: /next step/i })).not.toBeInTheDocument();
  });

  it('advances the Next step strip to Add Sink once a source connection exists', async () => {
    server.use(
      http.get(`${API_BASE}/governance/readiness`, () =>
        HttpResponse.json({
          has_connections: true,
          has_snapshots: false,
          has_approver: false,
        }),
      ),
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: '00000000-0000-4000-8002-000000000901',
              name: 'onboarding-source',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/onboarding.bak' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: '2026-12-01T00:00:00Z',
            },
            snapshots: [],
            discovery_jobs: [],
          },
        ]),
      ),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
    );

    renderAppAs('riley.operator', 'connections');

    const nextStep = await screen.findByRole('region', { name: /next step/i });
    expect(screen.getByText('1 of 6 complete')).toBeInTheDocument();
    expect(screen.queryByText(/of 5 complete/i)).not.toBeInTheDocument();
    expect(within(nextStep).getByRole('button', { name: /add sink/i })).toBeInTheDocument();
    expect(nextStep).toHaveTextContent(/register a clickhouse or apache iceberg target sink/i);
  });

  it('hides onboarding and empty-state registration actions for viewers without connections:manage', async () => {
    server.use(
      http.get(`${API_BASE}/connections/overview`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
    );

    renderAppAs('pat.viewer', 'connections');

    const onboarding = await screen.findByRole('region', { name: /next step/i });
    expect(
      within(onboarding).queryByRole('button', { name: /add source/i }),
    ).not.toBeInTheDocument();
    expect(within(onboarding).getByRole('note')).toHaveTextContent(
      /requires operator or admin role/i,
    );

    const sourcesSection = screen.getByRole('region', { name: /source connections/i });
    expect(within(sourcesSection).getByText('No source connections yet')).toBeInTheDocument();
    expect(
      within(sourcesSection).queryByRole('button', { name: /register first source/i }),
    ).not.toBeInTheDocument();

    const sinksSection = screen.getByRole('region', { name: /target sinks/i });
    expect(within(sinksSection).getByText('No target sinks yet')).toBeInTheDocument();
    expect(
      within(sinksSection).queryByRole('button', { name: /register target sink/i }),
    ).not.toBeInTheDocument();
  });

  it('skips catalog fetches and renders PermissionGateNotice when the signed-in user lacks catalog:read permission', async () => {
    let overviewRequests = 0;
    let sinksRequests = 0;
    let policiesRequests = 0;
    server.use(
      http.get(`${API_BASE}/connections/overview`, () => {
        overviewRequests += 1;
        return HttpResponse.json(
          { error: { code: 'forbidden', message: 'missing catalog:read' } },
          { status: 403 },
        );
      }),
      http.get(`${API_BASE}/sinks`, () => {
        sinksRequests += 1;
        return HttpResponse.json(
          { error: { code: 'forbidden', message: 'missing catalog:read' } },
          { status: 403 },
        );
      }),
      http.get(`${API_BASE}/policies`, () => {
        policiesRequests += 1;
        return HttpResponse.json(
          { error: { code: 'forbidden', message: 'missing catalog:read' } },
          { status: 403 },
        );
      }),
    );

    const baseSession = issueMockSession('pat.viewer');
    const sessionWithoutCatalogRead = {
      ...baseSession,
      user: {
        ...baseSession.user,
        permissions: baseSession.user.permissions.filter((p) => p !== 'catalog:read'),
      },
    };

    render(<App initialScreen="connections" initialSession={sessionWithoutCatalogRead} />);

    expect(
      await screen.findByRole('heading', { level: 2, name: /catalog read permission required/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /source connections/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /next step/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(overviewRequests).toBe(0);
    expect(sinksRequests).toBe(0);
    expect(policiesRequests).toBe(0);
  });

  it('loads N >= 5 connections in a single GET /api/connections/overview request with zero per-connection fetches', async () => {
    let overviewCount = 0;
    let connectionsCount = 0;
    let snapshotsCount = 0;
    let discoveryJobsCount = 0;

    const overviewPayload = Array.from({ length: 5 }, (_, idx) => {
      const connId = `00000000-0000-4000-8002-00000000050${idx + 1}`;
      const snapId = `00000000-0000-4000-8004-00000000050${idx + 1}`;
      return {
        connection: {
          id: connId,
          name: `overview-source-${idx + 1}`,
          kind: 'mssql-bak',
          config: { uri: `s3://synthetic-backups/src-${idx + 1}.bak` },
          secret_id: null,
          created_by: '00000000-0000-4000-8001-000000000001',
          created_at: '2026-12-14T00:00:00Z',
        },
        snapshots: [
          {
            id: snapId,
            connection_id: connId,
            snapshot_key: `snap-overview-${idx + 1}`,
            database_name: `ClinicDB${idx + 1}`,
            backup_lsn: '00000010:00000001:0001',
            content_hash: `sha256:overview-${idx + 1}`,
            discovered_at: '2026-12-14T00:01:00Z',
          },
        ],
        discovery_jobs: [],
      };
    });

    server.use(
      http.get(`${API_BASE}/connections/overview`, () => {
        overviewCount += 1;
        return HttpResponse.json(overviewPayload);
      }),
      http.get(`${API_BASE}/connections`, () => {
        connectionsCount += 1;
        return HttpResponse.json(overviewPayload.map((e) => e.connection));
      }),
      http.get(`${API_BASE}/connections/:id/snapshots`, () => {
        snapshotsCount += 1;
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, () => {
        discoveryJobsCount += 1;
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('riley.operator', 'connections');

    for (let idx = 1; idx <= 5; idx += 1) {
      expect((await screen.findAllByText(`overview-source-${idx}`)).length).toBeGreaterThanOrEqual(
        1,
      );
      expect(await screen.findByText(`snap-overview-${idx}`)).toBeInTheDocument();
    }

    expect(overviewCount).toBe(1);
    expect(connectionsCount).toBe(0);
    expect(snapshotsCount).toBe(0);
    expect(discoveryJobsCount).toBe(0);
  });

  it('shows total_snapshot_count and fetches full snapshot history on demand when Show all snapshots is clicked', async () => {
    const user = userEvent.setup();
    const conn1Id = '00000000-0000-4000-8002-000000000511';
    const conn2Id = '00000000-0000-4000-8002-000000000512';
    const fetchedSnapshotConnectionIds: string[] = [];

    const allConn1Snapshots = Array.from({ length: 25 }, (_, idx) => ({
      id: `00000000-0000-4000-8004-00000000${String(idx + 1).padStart(4, '0')}`,
      connection_id: conn1Id,
      snapshot_key: `snap-history-${String(idx + 1).padStart(2, '0')}`,
      database_name: 'SyntheticHistoryDB',
      backup_lsn: `00000010:00000001:${String(idx + 1).padStart(4, '0')}`,
      content_hash: `sha256:history-${idx + 1}`,
      discovered_at: `2026-12-14T00:${String(idx).padStart(2, '0')}:00Z`,
    }));

    const recentConn1Snapshots = allConn1Snapshots.slice(-20);

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: conn1Id,
              name: 'history-heavy-source',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/history.bak' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: '2026-12-14T00:00:00Z',
              latest_snapshot_id: allConn1Snapshots[24]!.id,
            },
            snapshots: recentConn1Snapshots,
            total_snapshot_count: 25,
            has_more_snapshots: true,
            discovery_jobs: [],
          },
          {
            connection: {
              id: conn2Id,
              name: 'small-history-source',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/small.bak' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: '2026-12-14T00:00:00Z',
              latest_snapshot_id: null,
            },
            snapshots: [],
            total_snapshot_count: 0,
            has_more_snapshots: false,
            discovery_jobs: [],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/:id/snapshots`, ({ params }) => {
        const id = String(params.id);
        fetchedSnapshotConnectionIds.push(id);
        if (id === conn1Id) {
          return HttpResponse.json(allConn1Snapshots);
        }
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('riley.operator', 'connections');

    // Initial mount renders total_snapshot_count (25) and the 20 newest snapshots without extra fetches.
    expect(await screen.findByText('(25 snapshots)')).toBeInTheDocument();
    expect(screen.getByText('snap-history-25')).toBeInTheDocument();
    expect(screen.getByText('snap-history-06')).toBeInTheDocument();
    expect(screen.queryByText('snap-history-01')).not.toBeInTheDocument();
    expect(screen.getByText(/showing 20 most recent of 25 snapshots/i)).toBeInTheDocument();
    expect(fetchedSnapshotConnectionIds).toEqual([]);

    // Clicking "Show all snapshots" fetches GET /api/connections/{id}/snapshots only for conn1.
    const showAllBtn = screen.getByRole('button', {
      name: /show all snapshots for history-heavy-source/i,
    });
    const connectionHeading = screen.getByRole('heading', {
      name: 'history-heavy-source',
      level: 3,
    });
    const connectionCard = connectionHeading.closest('.p-4');
    expect(connectionCard).not.toBeNull();
    const statusRegionBefore = within(connectionCard as HTMLElement).getByRole('status');
    expect(statusRegionBefore).toHaveAttribute('aria-live', 'polite');
    expect(statusRegionBefore).toHaveTextContent('');

    await user.click(showAllBtn);

    expect(await screen.findByText('snap-history-01')).toBeInTheDocument();
    expect(fetchedSnapshotConnectionIds).toEqual([conn1Id]);
    expect(
      screen.queryByRole('button', { name: /show all snapshots for history-heavy-source/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByText('(25 snapshots)')).toBeInTheDocument();

    // Focus moves to the first newly revealed snapshot's Inspect Catalog button (snap-history-05 in
    // reverse-chronological display order) and the persistent polite live region announces the count.
    const firstNewInspectBtn = screen.getByRole('button', {
      name: /inspect catalog of snap-history-05/i,
    });
    await waitFor(() => {
      expect(firstNewInspectBtn).toHaveFocus();
    });
    expect(within(connectionCard as HTMLElement).getByRole('status')).toBe(statusRegionBefore);
    expect(statusRegionBefore).toHaveTextContent(
      'Showing all 25 snapshots for history-heavy-source.',
    );
  });

  it('falls back focus to the connection heading when Show all snapshots returns no new rows, preserves focus on refetch error, and does not steal focus when the user tabs away', async () => {
    const user = userEvent.setup();
    const conn1Id = '00000000-0000-4000-8002-000000000513';
    const conn2Id = '00000000-0000-4000-8002-000000000514';
    const conn3Id = '00000000-0000-4000-8002-000000000515';

    const makeSnapshots = (connId: string, prefix: string, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        id: `${connId.slice(0, -4)}${String(idx + 1).padStart(4, '0')}`,
        connection_id: connId,
        snapshot_key: `${prefix}-${String(idx + 1).padStart(2, '0')}`,
        database_name: 'SyntheticEdgeDB',
        backup_lsn: `00000010:00000002:${String(idx + 1).padStart(4, '0')}`,
        content_hash: `sha256:${prefix}-${idx + 1}`,
        discovered_at: `2026-12-14T01:${String(idx).padStart(2, '0')}:00Z`,
      }));

    const conn1Recent = makeSnapshots(conn1Id, 'snap-no-new', 2);
    const conn2Recent = makeSnapshots(conn2Id, 'snap-err', 2);
    const conn3All = makeSnapshots(conn3Id, 'snap-tab-away', 4);
    const conn3Recent = conn3All.slice(-2);

    let resolveConn3Refetch: (() => void) | null = null;

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: conn1Id,
              name: 'no-new-rows-source',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/no-new.bak' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: '2026-12-14T00:00:00Z',
              latest_snapshot_id: conn1Recent[1]!.id,
            },
            snapshots: conn1Recent,
            total_snapshot_count: 5,
            has_more_snapshots: true,
            discovery_jobs: [],
          },
          {
            connection: {
              id: conn2Id,
              name: 'refetch-error-source',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/err.bak' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: '2026-12-14T00:00:00Z',
              latest_snapshot_id: conn2Recent[1]!.id,
            },
            snapshots: conn2Recent,
            total_snapshot_count: 5,
            has_more_snapshots: true,
            discovery_jobs: [],
          },
          {
            connection: {
              id: conn3Id,
              name: 'tab-away-source',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/tab-away.bak' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: '2026-12-14T00:00:00Z',
              latest_snapshot_id: conn3Recent[1]!.id,
            },
            snapshots: conn3Recent,
            total_snapshot_count: 4,
            has_more_snapshots: true,
            discovery_jobs: [],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/:id/snapshots`, async ({ params }) => {
        const id = String(params.id);
        if (id === conn1Id) {
          // Succeeds with the exact same snapshot IDs already visible.
          return HttpResponse.json(conn1Recent);
        }
        if (id === conn2Id) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Snapshot history temporarily unavailable' } },
            { status: 500 },
          );
        }
        if (id === conn3Id) {
          await new Promise<void>((resolve) => {
            resolveConn3Refetch = resolve;
          });
          return HttpResponse.json(conn3All);
        }
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('riley.operator', 'connections');

    // 1. Refetch succeeds without adding new rows -> focus falls back to the connection heading.
    const noNewShowAll = await screen.findByRole('button', {
      name: /show all snapshots for no-new-rows-source/i,
    });
    const noNewHeading = screen.getByRole('heading', {
      name: 'no-new-rows-source',
      level: 3,
    });
    const noNewCard = noNewHeading.closest('.p-4') as HTMLElement;
    await user.click(noNewShowAll);

    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /show all snapshots for no-new-rows-source/i }),
      ).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(noNewHeading).toHaveFocus();
    });
    expect(within(noNewCard).getByRole('status')).toHaveTextContent(
      'Showing all 2 snapshots for no-new-rows-source.',
    );

    // 2. Refetch fails -> button remains mounted and focused while role="alert" announces the error.
    const errShowAll = screen.getByRole('button', {
      name: /show all snapshots for refetch-error-source/i,
    });
    const errCard = screen
      .getByRole('heading', { name: 'refetch-error-source', level: 3 })
      .closest('.p-4') as HTMLElement;
    await user.click(errShowAll);

    await waitFor(() => {
      expect(within(errCard).getByRole('alert')).toHaveTextContent(
        /snapshot history temporarily unavailable/i,
      );
    });
    expect(errShowAll).toBeInTheDocument();
    expect(errShowAll).toHaveFocus();
    expect(within(errCard).getByRole('status')).toHaveTextContent('');

    // 3. User tabs away during a slow refetch -> focus is never stolen when the refetch resolves.
    const tabAwayShowAll = screen.getByRole('button', {
      name: /show all snapshots for tab-away-source/i,
    });
    const tabAwayCard = screen
      .getByRole('heading', { name: 'tab-away-source', level: 3 })
      .closest('.p-4') as HTMLElement;
    const otherControl = within(tabAwayCard).getByRole('button', {
      name: /inspect catalog of snap-tab-away-04/i,
    });
    await user.click(tabAwayShowAll);
    await waitFor(() => {
      expect(resolveConn3Refetch).not.toBeNull();
    });

    otherControl.focus();
    expect(otherControl).toHaveFocus();

    resolveConn3Refetch!();
    expect(await screen.findByText('snap-tab-away-01')).toBeInTheDocument();
    expect(otherControl).toHaveFocus();
    expect(within(tabAwayCard).getByRole('status')).toHaveTextContent(
      'Showing all 4 snapshots for tab-away-source.',
    );
  });

  it('reuses cached overview with zero HTTP requests when remounted within 30 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let overviewCount = 0;
      let connectionsCount = 0;
      let snapshotsCount = 0;
      let discoveryJobsCount = 0;

      const overviewPayload = Array.from({ length: 5 }, (_, idx) => {
        const connId = `00000000-0000-4000-8002-00000000051${idx + 1}`;
        const snapId = `00000000-0000-4000-8004-00000000051${idx + 1}`;
        return {
          connection: {
            id: connId,
            name: `fresh-remount-source-${idx + 1}`,
            kind: 'mssql-bak',
            config: { uri: `s3://synthetic-backups/fresh-${idx + 1}.bak` },
            secret_id: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-14T00:00:00Z',
          },
          snapshots: [
            {
              id: snapId,
              connection_id: connId,
              snapshot_key: `snap-fresh-${idx + 1}`,
              database_name: `ClinicDB${idx + 1}`,
              backup_lsn: '00000010:00000001:0001',
              content_hash: `sha256:fresh-${idx + 1}`,
              discovered_at: '2026-12-14T00:01:00Z',
            },
          ],
          discovery_jobs: [],
        };
      });

      server.use(
        http.get(`${API_BASE}/connections/overview`, () => {
          overviewCount += 1;
          return HttpResponse.json(overviewPayload);
        }),
        http.get(`${API_BASE}/connections`, () => {
          connectionsCount += 1;
          return HttpResponse.json(overviewPayload.map((e) => e.connection));
        }),
        http.get(`${API_BASE}/connections/:id/snapshots`, () => {
          snapshotsCount += 1;
          return HttpResponse.json([]);
        }),
        http.get(`${API_BASE}/connections/:id/discovery-jobs`, () => {
          discoveryJobsCount += 1;
          return HttpResponse.json([]);
        }),
      );

      const queryClient = new QueryClient({
        defaultOptions: {
          queries: { retry: false },
          mutations: { retry: false },
        },
      });
      const session = issueMockSession('riley.operator');
      const renderScreen = () =>
        render(
          <QueryClientProvider client={queryClient}>
            <SessionProvider initialSession={session}>
              <RealtimeProvider>
                <ConnectionsSnapshotsScreen onInspectSnapshot={() => {}} />
              </RealtimeProvider>
            </SessionProvider>
          </QueryClientProvider>,
        );

      const firstRender = renderScreen();
      for (let idx = 1; idx <= 5; idx += 1) {
        expect(
          (await screen.findAllByText(`fresh-remount-source-${idx}`)).length,
        ).toBeGreaterThanOrEqual(1);
        expect(await screen.findByText(`snap-fresh-${idx}`)).toBeInTheDocument();
      }
      expect(overviewCount).toBe(1);
      expect(connectionsCount).toBe(0);
      expect(snapshotsCount).toBe(0);
      expect(discoveryJobsCount).toBe(0);

      firstRender.unmount();

      // Remount within the 30-second hydration window: zero HTTP requests should fire.
      vi.advanceTimersByTime(CONNECTIONS_HYDRATION_STALE_TIME_MS - 1_000);
      renderScreen();

      for (let idx = 1; idx <= 5; idx += 1) {
        expect(screen.getAllByText(`fresh-remount-source-${idx}`).length).toBeGreaterThanOrEqual(1);
        expect(screen.getByText(`snap-fresh-${idx}`)).toBeInTheDocument();
      }

      // Flush microtasks/effects to confirm no delayed fetches are scheduled.
      await act(async () => {
        await Promise.resolve();
      });

      expect(overviewCount).toBe(1);
      expect(connectionsCount).toBe(0);
      expect(snapshotsCount).toBe(0);
      expect(discoveryJobsCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gates child queries on overview refetch completion when remounted after 30 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let overviewCount = 0;
      let connectionsCount = 0;
      let snapshotsCount = 0;
      let discoveryJobsCount = 0;
      let resolveSecondOverview: (() => void) | null = null;

      const buildOverview = (snapPrefix: string) =>
        Array.from({ length: 5 }, (_, idx) => {
          const connId = `00000000-0000-4000-8002-00000000052${idx + 1}`;
          const snapId = `00000000-0000-4000-8004-00000000052${idx + 1}`;
          return {
            connection: {
              id: connId,
              name: `stale-remount-source-${idx + 1}`,
              kind: 'mssql-bak',
              config: { uri: `s3://synthetic-backups/stale-${idx + 1}.bak` },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: '2026-12-14T00:00:00Z',
            },
            snapshots: [
              {
                id: snapId,
                connection_id: connId,
                snapshot_key: `${snapPrefix}-${idx + 1}`,
                database_name: `ClinicDB${idx + 1}`,
                backup_lsn: '00000010:00000001:0001',
                content_hash: `sha256:${snapPrefix}-${idx + 1}`,
                discovered_at: '2026-12-14T00:01:00Z',
              },
            ],
            discovery_jobs: [],
          };
        });

      const initialOverview = buildOverview('snap-initial');
      const refreshedOverview = buildOverview('snap-refreshed');

      server.use(
        http.get(`${API_BASE}/connections/overview`, async () => {
          overviewCount += 1;
          if (overviewCount === 1) {
            return HttpResponse.json(initialOverview);
          }
          await new Promise<void>((resolve) => {
            resolveSecondOverview = resolve;
          });
          return HttpResponse.json(refreshedOverview);
        }),
        http.get(`${API_BASE}/connections`, () => {
          connectionsCount += 1;
          return HttpResponse.json(initialOverview.map((e) => e.connection));
        }),
        http.get(`${API_BASE}/connections/:id/snapshots`, () => {
          snapshotsCount += 1;
          return HttpResponse.json([]);
        }),
        http.get(`${API_BASE}/connections/:id/discovery-jobs`, () => {
          discoveryJobsCount += 1;
          return HttpResponse.json([]);
        }),
      );

      const queryClient = new QueryClient({
        defaultOptions: {
          queries: { retry: false },
          mutations: { retry: false },
        },
      });
      const session = issueMockSession('riley.operator');
      const renderScreen = () =>
        render(
          <QueryClientProvider client={queryClient}>
            <SessionProvider initialSession={session}>
              <RealtimeProvider>
                <ConnectionsSnapshotsScreen onInspectSnapshot={() => {}} />
              </RealtimeProvider>
            </SessionProvider>
          </QueryClientProvider>,
        );

      const firstRender = renderScreen();
      for (let idx = 1; idx <= 5; idx += 1) {
        expect(
          (await screen.findAllByText(`stale-remount-source-${idx}`)).length,
        ).toBeGreaterThanOrEqual(1);
        expect(await screen.findByText(`snap-initial-${idx}`)).toBeInTheDocument();
      }
      expect(overviewCount).toBe(1);
      expect(connectionsCount).toBe(0);
      expect(snapshotsCount).toBe(0);
      expect(discoveryJobsCount).toBe(0);

      firstRender.unmount();

      // Advance past the 30-second stale window and remount.
      vi.advanceTimersByTime(CONNECTIONS_HYDRATION_STALE_TIME_MS + 1_000);
      renderScreen();

      // Cached cards remain visible immediately while the single overview refetch is in flight.
      for (let idx = 1; idx <= 5; idx += 1) {
        expect(screen.getAllByText(`stale-remount-source-${idx}`).length).toBeGreaterThanOrEqual(1);
        expect(screen.getByText(`snap-initial-${idx}`)).toBeInTheDocument();
      }

      await waitFor(() => {
        expect(overviewCount).toBe(2);
      });
      expect(connectionsCount).toBe(0);
      expect(snapshotsCount).toBe(0);
      expect(discoveryJobsCount).toBe(0);

      // Resolve the overview refetch and verify refreshed data appears with zero child requests.
      act(() => {
        resolveSecondOverview?.();
      });

      for (let idx = 1; idx <= 5; idx += 1) {
        expect(await screen.findByText(`snap-refreshed-${idx}`)).toBeInTheDocument();
      }

      expect(overviewCount).toBe(2);
      expect(connectionsCount).toBe(0);
      expect(snapshotsCount).toBe(0);
      expect(discoveryJobsCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never invalidates the broad ["snapshots"] prefix when a discovery job completes in ConnectionSnapshots', async () => {
    const connId = '00000000-0000-4000-8002-000000000601';
    const completedSnapId = '00000000-0000-4000-8004-000000000601';
    const unrelatedSnapId = '00000000-0000-4000-8004-000000000999';

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'scoped-complete-src',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/scoped.bak' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: '2026-12-14T00:00:00Z',
            },
            snapshots: [],
            discovery_jobs: [
              {
                id: '00000000-0000-4000-8013-000000000601',
                connection_id: connId,
                status: 'completed',
                requested_by: '00000000-0000-4000-8001-000000000001',
                lease_owner: 'worker-local-1',
                lease_expires_at: null,
                snapshot_id: completedSnapId,
                tables_discovered: 3,
                suggestions_registered: 2,
                error_detail: null,
                created_at: '2026-12-14T00:00:00Z',
                started_at: '2026-12-14T00:00:01Z',
                finished_at: '2026-12-14T00:00:05Z',
              },
            ],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/${connId}/snapshots`, () =>
        HttpResponse.json([
          {
            id: completedSnapId,
            connection_id: connId,
            snapshot_key: 'snap-scoped-601',
            database_name: 'ScopedDB',
            backup_lsn: null,
            content_hash: null,
            discovered_at: '2026-12-14T00:00:05Z',
          },
        ]),
      ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(['snapshots', unrelatedSnapId, 'catalog'], { tables: [] });
    queryClient.setQueryData(['snapshots', unrelatedSnapId, 'classifications'], []);
    queryClient.setQueryData(['snapshots', completedSnapId, 'catalog'], { tables: [] });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={issueMockSession('riley.operator')}>
          <RealtimeConnectionContext
            value={{ connectionState: 'connected', transportKind: 'direct-ws' }}
          >
            <ConnectionsSnapshotsScreen onInspectSnapshot={() => {}} />
          </RealtimeConnectionContext>
        </SessionProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('snap-scoped-601')).toBeInTheDocument();

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['connections', connId, 'snapshots'],
      exact: true,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['snapshots', completedSnapId],
    });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['snapshots'] });
    expect(
      queryClient.getQueryState(['snapshots', completedSnapId, 'catalog'])?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['snapshots', unrelatedSnapId, 'catalog'])?.isInvalidated,
    ).toBe(false);
    expect(
      queryClient.getQueryState(['snapshots', unrelatedSnapId, 'classifications'])?.isInvalidated,
    ).toBe(false);
  });

  it('shows PermissionNotice and disabledReason on all management and scan buttons for Viewers', async () => {
    renderAppAs('pat.viewer', 'connections');

    await screen.findByRole('heading', { name: /source connections/i });
    await screen.findByRole('button', { name: /test clinical-backups-s3/i });

    const notice = screen.getByRole('note');
    expect(notice).toHaveTextContent(/read-only connections view/i);
    expect(notice).toHaveTextContent(/operator or admin role/i);

    const addSource = screen.getByRole('button', { name: /add source/i });
    expect(addSource).toHaveAttribute('aria-disabled', 'true');
    expect(addSource).toHaveAccessibleDescription(
      'Registering source connections requires the Operator or Admin role.',
    );

    const addSink = screen.getByRole('button', { name: /add sink/i });
    expect(addSink).toHaveAttribute('aria-disabled', 'true');
    expect(addSink).toHaveAccessibleDescription(
      'Registering target sinks requires the Operator or Admin role.',
    );

    const testSource = screen.getByRole('button', { name: /test clinical-backups-s3/i });
    expect(testSource).toHaveAttribute('aria-disabled', 'true');
    expect(testSource).toHaveAccessibleDescription(
      'Testing source connections requires the Operator or Admin role.',
    );

    const editSource = screen.getByRole('button', { name: /edit clinical-backups-s3/i });
    expect(editSource).toHaveAttribute('aria-disabled', 'true');
    expect(editSource).toHaveAccessibleDescription(
      'Editing source connections requires the Operator or Admin role.',
    );

    const deleteSource = screen.getByRole('button', { name: /delete clinical-backups-s3/i });
    expect(deleteSource).toHaveAttribute('aria-disabled', 'true');
    expect(deleteSource).toHaveAccessibleDescription(
      'Deleting source connections requires the Operator or Admin role.',
    );

    const scanBtn = screen.getByRole('button', {
      name: /scan for snapshots on clinical-backups-s3/i,
    });
    expect(scanBtn).toHaveAttribute('aria-disabled', 'true');
    expect(scanBtn).toHaveAccessibleDescription(
      'Scanning sources requires the Operator or Admin role.',
    );
  });

  it('activates Step 3 Jump to Snapshot Discovery with focus handoff and shows role-aware ConnectionSnapshots empty states', async () => {
    const user = userEvent.setup();
    const connId = '00000000-0000-4000-8002-000000000701';
    const sinkId = '00000000-0000-4000-8003-000000000701';
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    const overviewWithNoSnapshots = [
      {
        connection: {
          id: connId,
          name: 'clinical-backups-s3',
          kind: 'mssql-bak',
          config: { uri: 's3://synthetic-backups/mssql/clinical/' },
          secret_id: null,
          created_by: '00000000-0000-4000-8001-000000000006',
          created_at: '2026-12-14T00:00:00Z',
        },
        snapshots: [],
        discovery_jobs: [],
      },
    ];
    const sinksPayload = [
      {
        id: sinkId,
        name: 'clickhouse-lower-env',
        kind: 'clickhouse',
        config: { endpoint: 'http://clickhouse.synthetic.example:8123', database: 'lower_env' },
        object_store_url: null,
        secret_id: null,
        created_by: '00000000-0000-4000-8001-000000000006',
        created_at: '2026-12-14T00:00:00Z',
      },
    ];

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json(overviewWithNoSnapshots),
      ),
      http.get(`${API_BASE}/connections/${connId}/snapshots`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json(sinksPayload)),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
    );

    // Admin sees single 6-stage progress bar and Discover Snapshots in the Next step strip.
    const { unmount } = renderAppAs('casey.admin', 'connections');
    const onboarding = await screen.findByRole('region', { name: /next step/i });
    expect(screen.getByText('1 of 6 complete')).toBeInTheDocument();
    expect(screen.queryByText(/of 5 complete/i)).not.toBeInTheDocument();

    const jumpBtn = within(onboarding).getByRole('button', {
      name: /discover snapshots/i,
    });
    await user.click(jumpBtn);
    expect(scrollIntoViewMock).toHaveBeenCalled();
    const scanBtn = screen.getByRole('button', {
      name: /scan for snapshots on clinical-backups-s3/i,
    });
    expect(scanBtn).toHaveFocus();
    unmount();

    // Data Steward lacks connections:manage -> sees role note on Next step, disabled button descriptions, and role-aware empty state.
    renderAppAs('alex.steward', 'connections');
    const stewardOnboarding = await screen.findByRole('region', { name: /next step/i });
    expect(
      within(stewardOnboarding).queryByRole('button', { name: /discover snapshots/i }),
    ).not.toBeInTheDocument();
    expect(within(stewardOnboarding).getByRole('note')).toHaveTextContent(
      /requires operator or admin role to run discovery scans/i,
    );

    const addSourceBtn = screen.getByRole('button', { name: /add source/i });
    expect(addSourceBtn).toHaveAttribute('aria-disabled', 'true');
    expect(addSourceBtn).toHaveAccessibleDescription(
      'Registering source connections requires the Operator or Admin role.',
    );

    const addSinkBtn = screen.getByRole('button', { name: /add sink/i });
    expect(addSinkBtn).toHaveAttribute('aria-disabled', 'true');
    expect(addSinkBtn).toHaveAccessibleDescription(
      'Registering target sinks requires the Operator or Admin role.',
    );

    const disabledScanBtn = screen.getByRole('button', {
      name: /scan for snapshots on clinical-backups-s3/i,
    });
    expect(disabledScanBtn).toHaveAttribute('aria-disabled', 'true');
    expect(disabledScanBtn).toHaveAccessibleDescription(
      'Scanning sources requires the Operator or Admin role.',
    );

    const snapshotsSection = screen.getByRole('region', { name: /discovered snapshots/i });
    expect(
      within(snapshotsSection).queryByText(/click scan for snapshots/i),
    ).not.toBeInTheDocument();
    expect(
      within(snapshotsSection).getByText(/no snapshots have been discovered for this source yet/i),
    ).toBeInTheDocument();
  });

  it('offers Review Classifications in the Next step strip at 2/6 complete, preserves snapshot params, and makes zero GET /api/users requests for non-admins', async () => {
    const user = userEvent.setup();
    let usersCalls = 0;
    server.use(
      http.get(`${API_BASE}/governance/readiness`, () =>
        HttpResponse.json({
          has_connections: true,
          has_snapshots: true,
          has_approver: false,
        }),
      ),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/users`, () => {
        usersCalls += 1;
        return HttpResponse.json([], { status: 403 });
      }),
    );

    // Non-admin Data Steward sees Review Classifications in Next step, at most one Open Catalog button (in StageHandoffBar), and zero GET /api/users requests.
    const stewardView = renderAppAs('alex.steward', 'connections');
    const stewardOnboarding = await screen.findByRole('region', { name: /next step/i });
    expect(screen.getByText('2 of 6 complete')).toBeInTheDocument();
    expect(
      within(stewardOnboarding).getByRole('button', { name: /review classifications/i }),
    ).toBeInTheDocument();
    expect(
      within(stewardOnboarding).queryByRole('button', { name: /open catalog/i }),
    ).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^open catalog$/i })).toHaveLength(1);
    expect(usersCalls).toBe(0);
    stewardView.unmount();

    // Admin clicks Review Classifications and navigates directly to Classification Queue with discovered snapshot context.
    window.history.replaceState(null, '', '/');
    renderAppAs('casey.admin', 'connections');
    const adminOnboarding = await screen.findByRole('region', { name: /next step/i });
    await user.click(
      within(adminOnboarding).getByRole('button', { name: /review classifications/i }),
    );
    expect(
      await screen.findByRole('heading', { level: 1, name: /classification queue/i }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/classifications');
    const params = new URLSearchParams(window.location.search);
    expect(params.get('connectionId')).toBeTruthy();
    expect(params.get('snapshotId')).toBeTruthy();
  });

  it('keeps the Next step strip stage-aware across 2/6 through 5/6 without duplicating Open Catalog and hides it at 6/6', async () => {
    const user = userEvent.setup();

    // Case 1 (2/6): Sources, sinks, and snapshots exist, 0 policies and 0 pipelines.
    // Operator lacks classifications:review -> sees RBAC note and only 1 Open Catalog button (in StageHandoffBar).
    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
    );

    const incompleteView = renderAppAs('riley.operator', 'connections');
    const incompleteStrip = await screen.findByRole('region', { name: /next step/i });
    expect(screen.getByText('2 of 6 complete')).toBeInTheDocument();
    expect(
      within(incompleteStrip).queryByRole('button', { name: /open catalog/i }),
    ).not.toBeInTheDocument();
    expect(within(incompleteStrip).getByRole('note')).toHaveTextContent(
      /requires data steward or admin role to review classification suggestions/i,
    );
    expect(screen.getAllByRole('button', { name: /^open catalog$/i })).toHaveLength(1);
    incompleteView.unmount();

    // Case 2 (5/6): Approved policies exist, 0 pipelines -> Operator sees Open Pipelines and navigates directly to Pipelines.
    server.resetHandlers();
    server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])));
    window.history.replaceState(null, '', '/');

    const noPipelinesView = renderAppAs('riley.operator', 'connections');
    const pipelinesStrip = await screen.findByRole('region', { name: /next step/i });
    expect(screen.getByText('5 of 6 complete')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^open catalog$/i })).toHaveLength(1);
    await user.click(within(pipelinesStrip).getByRole('button', { name: /^open pipelines$/i }));
    expect(
      await screen.findByRole('heading', { level: 1, name: /pipelines & runs/i }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/pipelines');
    noPipelinesView.unmount();

    // Case 3 (6/6): Default seeded workspace has all 6 stages complete -> Next step strip is hidden.
    server.resetHandlers();
    window.history.replaceState(null, '', '/');
    renderAppAs('riley.operator', 'connections');
    await screen.findByText('6 of 6 complete');
    expect(screen.queryByRole('region', { name: /next step/i })).not.toBeInTheDocument();
  });

  it('shows stage-aware actions at 3/6 and 4/6 and accurate RBAC role notes for Viewer and Approver', async () => {
    const user = userEvent.setup();
    const unapprovedPolicy = {
      id: '00000000-0000-4000-8008-000000000099',
      name: 'Pending Clinical De-ID',
      description: 'Draft awaiting peer approval',
      environment: 'lower-env' as const,
      target_mode: 'lake' as const,
      connection_id: '00000000-0000-4000-8002-000000000001',
      sink_id: '00000000-0000-4000-8004-000000000001',
      latest_version: 1,
      latest_version_state: 'in_review' as const,
      latest_approved_version: null,
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-12-05T09:00:00Z',
    };

    // 1. 3/6 complete (classifications reviewed in cache, no policies yet):
    // Data Steward sees Open Policy Editor; clicking opens Policy Editor.
    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
    );
    const qc3of6 = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const reviewedClassificationsCache: InfiniteData<ClassificationListResponse, number> = {
      pages: [
        {
          items: [
            {
              id: '00000000-0000-4000-8007-000000000001',
              snapshot_id: '00000000-0000-4000-8003-000000000001',
              column_id: '00000000-0000-4000-8006-000000000001',
              table_ref: 'dbo.patients',
              column_name: 'ssn',
              suggested_label: 'phi.direct',
              score: 0.99,
              detector: 'hipaa_ssn',
              evidence_hash: 'sha256:synthetic',
              masked_samples: ['***-**-0000'],
              status: 'accepted',
              approved_classification: null,
              recommended_action: 'drop',
            },
          ],
          total: 1,
          snapshot_total: 1,
          limit: 50,
          offset: 0,
          has_more: false,
          has_reviewed: true,
          tables: ['dbo.patients'],
        },
      ],
      pageParams: [0],
    };
    qc3of6.setQueryData(
      ['snapshots', '00000000-0000-4000-8003-000000000001', 'classifications', {}],
      reviewedClassificationsCache,
    );
    const stewardSession = issueMockSession('alex.steward');
    const view3of6 = render(
      <QueryClientProvider client={qc3of6}>
        <SessionProvider initialSession={stewardSession}>
          <RealtimeProvider>
            <ConnectionsSnapshotsScreen
              onInspectSnapshot={() => {}}
              onNavigate={(route) => {
                window.history.pushState(null, '', `/${route.screen}`);
                return true;
              }}
            />
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );
    const strip3of6 = await screen.findByRole('region', { name: /next step/i });
    expect(screen.getByText('3 of 6 complete')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^open catalog$/i })).toHaveLength(1);
    await user.click(within(strip3of6).getByRole('button', { name: /^open policy editor$/i }));
    expect(window.location.pathname).toBe('/policies');
    view3of6.unmount();

    // 2. 4/6 complete with has_approver: false -> Admin sees Open Users & Access; Viewer sees Admin role note.
    server.resetHandlers();
    server.use(
      http.get(`${API_BASE}/governance/readiness`, () =>
        HttpResponse.json({
          has_connections: true,
          has_snapshots: true,
          has_approver: false,
        }),
      ),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([unapprovedPolicy])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
    );
    window.history.replaceState(null, '', '/');

    const admin4of6NoApprover = renderAppAs('casey.admin', 'connections');
    const strip4of6Admin = await screen.findByRole('region', { name: /next step/i });
    expect(screen.getByText('4 of 6 complete')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^open catalog$/i })).toHaveLength(1);
    await user.click(
      within(strip4of6Admin).getByRole('button', { name: /^open users & access$/i }),
    );
    expect(
      await screen.findByRole('heading', { level: 1, name: /users & access/i }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/users');
    admin4of6NoApprover.unmount();

    window.history.replaceState(null, '', '/');
    const viewer4of6NoApprover = renderAppAs('pat.viewer', 'connections');
    const strip4of6Viewer = await screen.findByRole('region', { name: /next step/i });
    expect(
      within(strip4of6Viewer).queryByRole('button', { name: /open users/i }),
    ).not.toBeInTheDocument();
    expect(within(strip4of6Viewer).getByRole('note')).toHaveTextContent(
      /requires admin role to provision an approver account/i,
    );
    viewer4of6NoApprover.unmount();

    // 3. 4/6 complete with has_approver: true -> Approver sees Open Approvals; Viewer sees Approver role note.
    server.resetHandlers();
    server.use(
      http.get(`${API_BASE}/governance/readiness`, () =>
        HttpResponse.json({
          has_connections: true,
          has_snapshots: true,
          has_approver: true,
        }),
      ),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([unapprovedPolicy])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
    );
    window.history.replaceState(null, '', '/');

    const approver4of6 = renderAppAs('morgan.approver', 'connections');
    const strip4of6Approver = await screen.findByRole('region', { name: /next step/i });
    expect(screen.getByText('4 of 6 complete')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^open catalog$/i })).toHaveLength(1);
    await user.click(within(strip4of6Approver).getByRole('button', { name: /^open approvals$/i }));
    expect(
      await screen.findByRole('heading', { level: 1, name: /approvals/i }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/approvals');
    approver4of6.unmount();

    window.history.replaceState(null, '', '/');
    const viewer4of6Approvals = renderAppAs('pat.viewer', 'connections');
    const strip4of6ViewerApprovals = await screen.findByRole('region', { name: /next step/i });
    expect(
      within(strip4of6ViewerApprovals).queryByRole('button', { name: /open approvals/i }),
    ).not.toBeInTheDocument();
    expect(within(strip4of6ViewerApprovals).getByRole('note')).toHaveTextContent(
      /requires approver or admin role to approve policy versions/i,
    );
    viewer4of6Approvals.unmount();

    // 4. 5/6 complete -> Approver and Viewer both lack pipelines:manage and see Operator/Admin role note.
    server.resetHandlers();
    server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])));
    window.history.replaceState(null, '', '/');

    const approver5of6 = renderAppAs('morgan.approver', 'connections');
    const strip5of6Approver = await screen.findByRole('region', { name: /next step/i });
    expect(
      within(strip5of6Approver).queryByRole('button', { name: /open pipelines/i }),
    ).not.toBeInTheDocument();
    expect(within(strip5of6Approver).getByRole('note')).toHaveTextContent(
      /requires operator or admin role to create pipelines/i,
    );
    approver5of6.unmount();
  });

  it('waits for governanceReadiness.isReady before rendering downstream Next step prompts', async () => {
    let resolveReadiness!: () => void;
    const readinessPromise = new Promise<void>((resolve) => {
      resolveReadiness = resolve;
    });
    const unapprovedPolicy = {
      id: '00000000-0000-4000-8008-000000000099',
      name: 'Pending Clinical De-ID',
      description: 'Draft awaiting peer approval',
      environment: 'lower-env' as const,
      target_mode: 'lake' as const,
      connection_id: '00000000-0000-4000-8002-000000000001',
      sink_id: '00000000-0000-4000-8004-000000000001',
      latest_version: 1,
      latest_version_state: 'in_review' as const,
      latest_approved_version: null,
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-12-05T09:00:00Z',
    };

    server.use(
      http.get(`${API_BASE}/governance/readiness`, async () => {
        await readinessPromise;
        return HttpResponse.json({
          has_connections: true,
          has_snapshots: true,
          has_approver: false,
        });
      }),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([unapprovedPolicy])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
    );

    renderAppAs('casey.admin', 'connections');
    await screen.findByText('clickhouse-lower-env');
    // Readiness query is still pending -> Next step strip must not flash Open Approvals before has_approver resolves.
    expect(screen.queryByRole('region', { name: /next step/i })).not.toBeInTheDocument();

    resolveReadiness();
    const strip = await screen.findByRole('region', { name: /next step/i });
    expect(
      within(strip).getByRole('button', { name: /^open users & access$/i }),
    ).toBeInTheDocument();
  });

  it('persists Next step dismissal per (user, workspace) in localStorage across reloads without hiding other workspaces', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/connections/overview`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
    );

    const operatorSession = issueMockSession('riley.operator');
    const defaultWorkspaceId = operatorSession.user.active_workspace_id ?? 'default';
    const firstMount = render(<App initialScreen="connections" initialSession={operatorSession} />);
    const onboarding = await screen.findByRole('region', { name: /next step/i });
    await user.click(within(onboarding).getByRole('button', { name: /dismiss next step/i }));
    expect(screen.queryByRole('region', { name: /next step/i })).not.toBeInTheDocument();
    expect(
      window.localStorage.getItem(
        `unbak.onboardingDismissed.v2:${operatorSession.user.id}:${defaultWorkspaceId}`,
      ),
    ).toBe('true');
    firstMount.unmount();

    // Remounting as the same user in the same workspace keeps Next step dismissed.
    const secondMount = render(
      <App initialScreen="connections" initialSession={operatorSession} />,
    );
    const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
    expect(
      await within(sourcesSection).findByText('No source connections yet'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /next step/i })).not.toBeInTheDocument();
    secondMount.unmount();

    // Same user in a different workspace still sees Next step.
    const otherWorkspaceSession = {
      ...operatorSession,
      user: {
        ...operatorSession.user,
        active_workspace_id: '00000000-0000-0000-0000-000000000002',
      },
    };
    const thirdMount = render(
      <App initialScreen="connections" initialSession={otherWorkspaceSession} />,
    );
    expect(await screen.findByRole('region', { name: /next step/i })).toBeInTheDocument();
    thirdMount.unmount();

    // Another user in the same browser still sees Next step.
    renderAppAs('casey.admin', 'connections');
    expect(await screen.findByRole('region', { name: /next step/i })).toBeInTheDocument();
  });

  it('accepts relative local .bak paths, rejects .. traversal client-side, and shows discovery readiness probe steps', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'connections');
    await screen.findByText('clickhouse-lower-env');

    await user.click(screen.getByRole('button', { name: /add source/i }));
    const connForm = screen.getByRole('form', { name: /register source connection/i });

    // Local-first helper copy is visible under Backup URI.
    expect(
      within(connForm).getByText(
        /enter a relative path \(e\.g\. sample\.bak\) or a file:\/\/\/ uri inside the configured backup directory/i,
      ),
    ).toBeInTheDocument();

    // Parent-directory traversal is rejected client-side.
    await user.type(within(connForm).getByLabelText(/connection name/i), 'local-clinical-bak');
    const backupUri = within(connForm).getByLabelText(/backup uri/i);
    await user.type(backupUri, '../outside/secret.bak');
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    expect(await within(connForm).findByRole('alert')).toHaveTextContent(
      /must not contain "\.\." parent-directory traversal/i,
    );

    // Relative local .bak path passes probe with Worker discovery pass step and saves cleanly.
    await user.clear(backupUri);
    await user.type(backupUri, 'sample.bak');
    await user.click(within(connForm).getByRole('button', { name: /test connection/i }));
    expect(
      await within(connForm).findByText(/verification passed|partial check/i),
    ).toBeInTheDocument();
    expect(
      within(connForm).getByText(/ready for local \.bak snapshot discovery/i),
    ).toBeInTheDocument();

    // Cloud URI probe returns a Worker discovery warning.
    await user.clear(backupUri);
    await user.type(backupUri, 's3://synthetic-backups/sample.bak');
    await user.click(within(connForm).getByRole('button', { name: /test connection/i }));
    expect(
      await within(connForm).findByText(
        /unbak-worker currently discovers local \.bak files only; cloud object-store uri discovery is not yet enabled/i,
      ),
    ).toBeInTheDocument();

    // Switching to PostgreSQL shows the capability note and warns on Worker discovery during probe.
    await user.selectOptions(within(connForm).getByLabelText(/source kind/i), 'postgres');
    expect(
      within(connForm).getByText(
        /unbak-worker currently discovers local \.bak files only\. postgresql sources can be registered/i,
      ),
    ).toBeInTheDocument();
    await user.type(within(connForm).getByLabelText(/^host$/i), 'pg.synthetic.example');
    await user.type(within(connForm).getByLabelText(/^database$/i), 'claims');
    await user.click(within(connForm).getByRole('button', { name: /test connection/i }));
    expect(
      await within(connForm).findByText(
        /unbak-worker currently discovers local \.bak files only; live postgresql snapshot discovery is not yet enabled/i,
      ),
    ).toBeInTheDocument();

    // Switch back to mssql-bak with relative path and save.
    await user.selectOptions(within(connForm).getByLabelText(/source kind/i), 'mssql-bak');
    const backupUriAgain = within(connForm).getByLabelText(/backup uri/i);
    await user.clear(backupUriAgain);
    await user.type(backupUriAgain, 'sample.bak');
    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    const sourcesSection = screen.getByRole('region', { name: /source connections/i });
    expect(await within(sourcesSection).findByText('local-clinical-bak')).toBeInTheDocument();
  });

  it('renders snapshot action button wrappers with flex-wrap, min-w-0, and max-w-full without shrink-0', async () => {
    renderAppAs('casey.admin', 'connections');

    const inspectButton = await screen.findByRole('button', {
      name: /inspect catalog of ClinicalDW_full_20261201\.bak/i,
    });
    const reviewButton = screen.getByRole('button', {
      name: /review classifications of ClinicalDW_full_20261201\.bak/i,
    });

    const actionWrapper = inspectButton.parentElement;
    expect(actionWrapper).not.toBeNull();
    expect(actionWrapper).toBe(reviewButton.parentElement);
    expect(actionWrapper).toHaveClass('flex', 'flex-wrap', 'min-w-0', 'max-w-full');
    expect(actionWrapper).not.toHaveClass('shrink-0');
    expect(inspectButton).toHaveClass('max-w-full');
    expect(reviewButton).toHaveClass('max-w-full');
  });

  it('polls queued probe jobs via useProbeJob from pending to leased to completed and stops polling', async () => {
    const user = userEvent.setup();
    const jobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    let pollCount = 0;

    server.use(
      http.post(`${API_BASE}/connections/test`, () =>
        HttpResponse.json({
          ok: false,
          status: 'warning',
          total_latency_ms: 5010,
          job_id: jobId,
          steps: [
            {
              name: 'Configuration',
              status: 'pass',
              message: 'Local backup path verified',
              latency_ms: 0,
            },
            {
              name: 'Secret reference',
              status: 'pass',
              message: 'No secret required',
              latency_ms: 0,
            },
            {
              name: 'Worker discovery',
              status: 'pass',
              message: 'Ready for local .bak snapshot discovery.',
              latency_ms: 0,
            },
            {
              name: 'Worker verification',
              status: 'warning',
              message: 'Live worker verification timed out; no active worker leased this probe job',
              latency_ms: 5010,
            },
            {
              name: 'TLS & Credentials',
              status: 'skipped',
              message: 'Skipped until an active worker leases this probe',
            },
            {
              name: 'Read Access',
              status: 'skipped',
              message: 'Skipped until an active worker leases this probe',
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/probe-jobs/${jobId}`, () => {
        pollCount += 1;
        if (pollCount === 1) {
          return HttpResponse.json({
            id: jobId,
            target_kind: 'connection',
            connector_kind: 'mssql-bak',
            status: 'leased',
            lease_owner: 'worker-local-1',
            steps: [
              {
                name: 'Configuration',
                status: 'pass',
                message: 'Local backup path verified',
                latency_ms: 0,
              },
              {
                name: 'Secret reference',
                status: 'pass',
                message: 'No secret required',
                latency_ms: 0,
              },
              {
                name: 'Worker discovery',
                status: 'pass',
                message: 'Ready for local .bak snapshot discovery.',
                latency_ms: 0,
              },
            ],
            created_at: '2026-12-21T00:00:00Z',
            started_at: '2026-12-21T00:00:05Z',
          });
        }
        return HttpResponse.json({
          id: jobId,
          target_kind: 'connection',
          connector_kind: 'mssql-bak',
          status: 'completed',
          lease_owner: 'worker-local-1',
          steps: [],
          result: {
            ok: true,
            status: 'pass',
            total_latency_ms: 6120,
            job_id: jobId,
            worker_id: 'worker-local-1',
            steps: [
              {
                name: 'Configuration',
                status: 'pass',
                message: 'Local backup path verified',
                latency_ms: 0,
              },
              {
                name: 'Secret reference',
                status: 'pass',
                message: 'No secret required',
                latency_ms: 0,
              },
              {
                name: 'Worker discovery',
                status: 'pass',
                message: 'Ready for local .bak snapshot discovery.',
                latency_ms: 0,
              },
              {
                name: 'TLS & Credentials',
                status: 'pass',
                message: 'Verified local backup storage access',
                latency_ms: 14,
              },
              {
                name: 'Read Access',
                status: 'pass',
                message: 'Verified readable .bak header on worker',
                latency_ms: 19,
              },
            ],
          },
          created_at: '2026-12-21T00:00:00Z',
          started_at: '2026-12-21T00:00:05Z',
          finished_at: '2026-12-21T00:00:06Z',
        });
      }),
    );

    renderAppAs('riley.operator', 'connections');
    await screen.findByText('clickhouse-lower-env');

    await user.click(screen.getByRole('button', { name: /add source/i }));
    const connForm = screen.getByRole('form', { name: /register source connection/i });
    await user.type(within(connForm).getByLabelText(/backup uri/i), 'sample.bak');
    await user.click(within(connForm).getByRole('button', { name: /test connection/i }));

    // Transitions into Verifying on worker once first poll returns leased status.
    expect(await within(connForm).findByText(/^verifying on worker$/i)).toBeInTheDocument();
    expect(within(connForm).getByText('worker-local-1')).toBeInTheDocument();
    expect(
      within(connForm).getByText(
        /worker worker-local-1 is verifying tls handshake and credentials/i,
      ),
    ).toBeInTheDocument();

    // Realtime probe_job_updated event triggers immediate invalidation -> Verification passed.
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000901',
          seq: 9010,
          occurred_at: new Date().toISOString(),
          kind: 'probe_job_updated',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000001',
          actor_username: 'riley.operator',
          actor_role: 'operator',
          resource_kind: 'probe_job',
          resource_id: jobId,
          parent_id: null,
          summary: 'Worker completed verification probe',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });

    expect(await within(connForm).findByText(/verification passed/i)).toBeInTheDocument();
    expect(
      within(connForm).getByText(/verified readable \.bak header on worker/i),
    ).toBeInTheDocument();
    const countAfterComplete = pollCount;
    await new Promise((r) => setTimeout(r, 1200));
    expect(pollCount).toBe(countAfterComplete);
  });

  it('shows Save without live verification on Add Source and Add Sink forms for partial checks and saves directly', async () => {
    const user = userEvent.setup();
    const connJobId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const sinkJobId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    server.use(
      http.post(`${API_BASE}/connections/test`, () =>
        HttpResponse.json({
          ok: false,
          status: 'warning',
          total_latency_ms: 5005,
          job_id: connJobId,
          steps: [
            {
              name: 'Configuration',
              status: 'pass',
              message: 'Local backup path verified',
              latency_ms: 0,
            },
            {
              name: 'Worker verification',
              status: 'warning',
              message: 'Live worker verification timed out; no active worker leased this probe job',
              latency_ms: 5005,
            },
          ],
        }),
      ),
      http.post(`${API_BASE}/sinks/test`, () =>
        HttpResponse.json({
          ok: false,
          status: 'warning',
          total_latency_ms: 5008,
          job_id: sinkJobId,
          steps: [
            {
              name: 'Configuration',
              status: 'pass',
              message: 'ClickHouse endpoint verified',
              latency_ms: 0,
            },
            {
              name: 'Worker verification',
              status: 'warning',
              message: 'Live worker verification timed out; no active worker leased this probe job',
              latency_ms: 5008,
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/probe-jobs/:job_id`, ({ params }) => {
        const isSink = params.job_id === sinkJobId;
        return HttpResponse.json({
          id: String(params.job_id),
          target_kind: isSink ? 'sink' : 'connection',
          connector_kind: isSink ? 'clickhouse' : 'mssql-bak',
          status: 'completed',
          steps: [],
          result: {
            ok: false,
            status: 'warning',
            total_latency_ms: isSink ? 5008 : 5005,
            job_id: String(params.job_id),
            steps: [
              {
                name: 'Configuration',
                status: 'pass',
                message: isSink ? 'ClickHouse endpoint verified' : 'Local backup path verified',
                latency_ms: 0,
              },
              {
                name: 'Worker verification',
                status: 'warning',
                message:
                  'Live worker verification timed out; no active worker leased this probe job',
                latency_ms: isSink ? 5008 : 5005,
              },
            ],
          },
          created_at: '2026-12-21T00:00:00Z',
          finished_at: '2026-12-21T00:00:05Z',
        });
      }),
    );

    renderAppAs('riley.operator', 'connections');
    await screen.findByText('clickhouse-lower-env');

    // Add Source: Test Connection -> Partial check -> Save without live verification
    await user.click(screen.getByRole('button', { name: /add source/i }));
    const connForm = screen.getByRole('form', { name: /register source connection/i });
    await user.type(within(connForm).getByLabelText(/connection name/i), 'partial-add-source');
    await user.type(within(connForm).getByLabelText(/backup uri/i), 'sample.bak');
    await user.click(within(connForm).getByRole('button', { name: /test connection/i }));

    const saveConnShortcut = await within(connForm).findByRole('button', {
      name: /save without live verification/i,
    });
    await user.click(saveConnShortcut);
    const sourcesSection = screen.getByRole('region', { name: /source connections/i });
    expect(await within(sourcesSection).findByText('partial-add-source')).toBeInTheDocument();

    // Add Sink: Test Sink -> Partial check -> Save without live verification
    await user.click(screen.getByRole('button', { name: /add sink/i }));
    const sinkForm = screen.getByRole('form', { name: /register target sink/i });
    await user.type(within(sinkForm).getByLabelText(/sink name/i), 'partial-add-sink');
    await user.type(
      within(sinkForm).getByLabelText(/endpoint url/i),
      'https://ch.synthetic.example:8443',
    );
    await user.type(within(sinkForm).getByLabelText(/^database$/i), 'analytics');
    await user.click(within(sinkForm).getByRole('button', { name: /test sink/i }));

    const saveSinkShortcut = await within(sinkForm).findByRole('button', {
      name: /save without live verification/i,
    });
    await user.click(saveSinkShortcut);
    const sinksSection = screen.getByRole('region', { name: /target sinks/i });
    expect(await within(sinksSection).findByText('partial-add-sink')).toBeInTheDocument();
  });

  it('fires 1 GET /connections and 0 per-connection refetches on edit, delete, and realtime events with N = 5 connections', async () => {
    const user = userEvent.setup();
    let connections: Connection[] = Array.from({ length: 5 }, (_, idx) => ({
      id: `00000000-0000-4000-8002-00000000090${idx}`,
      name: `scoped-source-${idx + 1}`,
      kind: 'postgres',
      config: { host: `db-${idx + 1}.synthetic.example`, port: 5432, database: 'claims' },
      secret_id: null,
      created_by: null,
      created_at: '2026-12-14T00:00:00Z',
    }));

    let getOverviewCount = 0;
    let getConnectionsCount = 0;
    let getSnapshotsCount = 0;
    let getDiscoveryJobsCount = 0;

    const resetCounts = () => {
      getOverviewCount = 0;
      getConnectionsCount = 0;
      getSnapshotsCount = 0;
      getDiscoveryJobsCount = 0;
    };

    server.use(
      http.get(`${API_BASE}/connections/overview`, () => {
        getOverviewCount += 1;
        return HttpResponse.json(
          connections.map((connection) => ({
            connection,
            snapshots: [],
            discovery_jobs: [],
          })),
        );
      }),
      http.get(`${API_BASE}/connections`, () => {
        getConnectionsCount += 1;
        return HttpResponse.json(connections);
      }),
      http.get(`${API_BASE}/connections/:id/snapshots`, () => {
        getSnapshotsCount += 1;
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, () => {
        getDiscoveryJobsCount += 1;
        return HttpResponse.json([]);
      }),
      http.patch(`${API_BASE}/connections/:id`, async ({ params, request }) => {
        const body = (await request.json()) as Partial<Connection>;
        const updated = connections.find((c) => c.id === params.id);
        if (!updated) {
          return HttpResponse.json(
            { error: { code: 'not_found', message: 'missing' } },
            { status: 404 },
          );
        }
        const next: Connection = {
          ...updated,
          name: body.name ?? updated.name,
          config: body.config ?? updated.config,
          secret_id: body.secret_id !== undefined ? body.secret_id : updated.secret_id,
        };
        connections = connections.map((c) => (c.id === params.id ? next : c));
        return HttpResponse.json(next);
      }),
      http.delete(`${API_BASE}/connections/:id`, ({ params }) => {
        connections = connections.filter((c) => c.id !== params.id);
        return HttpResponse.json({ deleted: true });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={issueMockSession('riley.operator')}>
          <RealtimeProvider>
            <ConnectionsSnapshotsScreen onInspectSnapshot={() => {}} />
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );
    const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
    expect(await within(sourcesSection).findByText('scoped-source-5')).toBeInTheDocument();

    // Initial load hydrated all 5 connections via 1 overview request with 0 per-connection fetches.
    expect(getOverviewCount).toBe(1);
    expect(getSnapshotsCount).toBe(0);
    expect(getDiscoveryJobsCount).toBe(0);

    // 1. Editing a connection triggers 1 GET /connections + 1 GET /connections/overview and 0 child refetches.
    resetCounts();
    await user.click(
      within(sourcesSection).getByRole('button', { name: /^edit scoped-source-1$/i }),
    );
    const editForm = within(sourcesSection).getByRole('form', {
      name: /edit source connection scoped-source-1/i,
    });
    const hostInput = within(editForm).getByLabelText(/^host$/i);
    await user.clear(hostInput);
    await user.type(hostInput, 'db-1-updated.synthetic.example');
    await user.click(within(editForm).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(getConnectionsCount).toBe(1);
      expect(getOverviewCount).toBe(1);
    });
    expect(getSnapshotsCount).toBe(0);
    expect(getDiscoveryJobsCount).toBe(0);

    // 2. Each of the six realtime events triggers 1 GET /connections (plus 1 overview refresh for
    //    connection/pipeline events) and 0 per-connection child refetches.
    const realtimeKinds: RealtimeEventKind[] = [
      'connection_updated',
      'connection_deleted',
      'schema_drift_detected',
      'pipeline_created',
      'pipeline_updated',
      'pipeline_deleted',
    ];
    for (let i = 0; i < realtimeKinds.length; i += 1) {
      const kind = realtimeKinds[i]!;
      const expectedOverviewCount = kind === 'schema_drift_detected' ? 0 : 1;
      resetCounts();
      act(() => {
        emitSimulatedRemotePacket({
          event: {
            id: `00000000-0000-4000-8fff-scoped00000${i}`,
            seq: 200 + i,
            occurred_at: '2026-12-14T12:00:00Z',
            kind,
            screen: kind.startsWith('pipeline_') ? 'pipelines' : 'connections',
            actor_id: '00000000-0000-4000-8001-000000000002',
            actor_username: 'alex.steward',
            actor_role: 'data_steward',
            resource_kind: kind.startsWith('pipeline_') ? 'pipeline' : 'connection',
            resource_id: connections[0]!.id,
            parent_id: null,
            summary: `scoped realtime test ${kind}`,
            affected_user_ids: null,
            severity: 'info',
          },
        });
      });

      await waitFor(() => {
        expect(getConnectionsCount).toBe(1);
        expect(getOverviewCount).toBe(expectedOverviewCount);
      });
      expect(getSnapshotsCount).toBe(0);
      expect(getDiscoveryJobsCount).toBe(0);
    }

    // 3. Deleting a connection removes its child caches without refetching remaining connections.
    const deletedConnId = connections[4]!.id;
    expect(queryClient.getQueryState(['connections', deletedConnId, 'snapshots'])).toBeDefined();
    expect(
      queryClient.getQueryState(['connections', deletedConnId, 'discovery-jobs']),
    ).toBeDefined();

    resetCounts();
    await user.click(
      within(sourcesSection).getByRole('button', { name: /^delete scoped-source-5$/i }),
    );
    const deleteDialog = screen.getByRole('dialog', { name: /delete source connection/i });
    await user.type(
      within(deleteDialog).getByLabelText(/type scoped-source-5 to confirm/i),
      'scoped-source-5',
    );
    await user.click(
      within(deleteDialog).getByRole('button', { name: /delete source connection/i }),
    );

    await waitFor(() => {
      expect(within(sourcesSection).queryByText('scoped-source-5')).not.toBeInTheDocument();
      expect(getOverviewCount).toBe(1);
    });
    expect(getConnectionsCount).toBe(1);
    expect(getSnapshotsCount).toBe(0);
    expect(getDiscoveryJobsCount).toBe(0);
    expect(queryClient.getQueryState(['connections', deletedConnId, 'snapshots'])).toBeUndefined();
    expect(
      queryClient.getQueryState(['connections', deletedConnId, 'discovery-jobs']),
    ).toBeUndefined();
  });

  it('wires aria-controls and restores focus on Cancel/Escape for source and sink inline editors, TestResultBox dismiss, and Getting Started dismiss', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={issueMockSession('riley.operator')}>
          <RealtimeProvider>
            <ConnectionsSnapshotsScreen onInspectSnapshot={() => {}} />
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
    const sinksSection = await screen.findByRole('region', { name: /target sinks/i });

    // Source inline editor: aria-controls matches open panel id, Cancel and Escape restore focus.
    const editSourceBtn = await within(sourcesSection).findByRole('button', {
      name: /^edit clinical-backups-s3$/i,
    });
    expect(editSourceBtn).toHaveAttribute('aria-expanded', 'false');
    expect(editSourceBtn).not.toHaveAttribute('aria-controls');

    await user.click(editSourceBtn);
    expect(editSourceBtn).toHaveAttribute('aria-expanded', 'true');
    const sourcePanelId = editSourceBtn.getAttribute('aria-controls');
    expect(sourcePanelId).toBeTruthy();
    const sourceEditForm = within(sourcesSection).getByRole('form', {
      name: /edit source connection clinical-backups-s3/i,
    });
    expect(document.getElementById(sourcePanelId!)).toContainElement(sourceEditForm);

    await user.click(within(sourceEditForm).getByRole('button', { name: /^cancel$/i }));
    expect(editSourceBtn).toHaveAttribute('aria-expanded', 'false');
    expect(editSourceBtn).not.toHaveAttribute('aria-controls');
    expect(editSourceBtn).toHaveFocus();

    await user.click(editSourceBtn);
    await user.keyboard('{Escape}');
    expect(editSourceBtn).toHaveAttribute('aria-expanded', 'false');
    expect(editSourceBtn).not.toHaveAttribute('aria-controls');
    expect(editSourceBtn).toHaveFocus();

    // Sink inline editor: aria-controls matches open panel id, Cancel and Escape restore focus.
    const editSinkBtn = await within(sinksSection).findByRole('button', {
      name: /^edit clickhouse-lower-env$/i,
    });
    expect(editSinkBtn).toHaveAttribute('aria-expanded', 'false');
    expect(editSinkBtn).not.toHaveAttribute('aria-controls');

    await user.click(editSinkBtn);
    expect(editSinkBtn).toHaveAttribute('aria-expanded', 'true');
    const sinkPanelId = editSinkBtn.getAttribute('aria-controls');
    expect(sinkPanelId).toBeTruthy();
    const sinkEditForm = within(sinksSection).getByRole('form', {
      name: /edit target sink clickhouse-lower-env/i,
    });
    expect(document.getElementById(sinkPanelId!)).toContainElement(sinkEditForm);

    await user.keyboard('{Escape}');
    expect(editSinkBtn).toHaveAttribute('aria-expanded', 'false');
    expect(editSinkBtn).toHaveFocus();

    // TestResultBox dismiss restores focus to the row Test button instead of document.body.
    const testSourceBtn = within(sourcesSection).getByRole('button', {
      name: /^test clinical-backups-s3$/i,
    });
    await user.click(testSourceBtn);
    const dismissTestResultBtn = await within(sourcesSection).findByRole('button', {
      name: /dismiss test result/i,
    });
    await user.click(dismissTestResultBtn);
    expect(testSourceBtn).toHaveFocus();

    // Next step dismiss moves focus to Source Connections heading instead of BODY.
    const dismissNextStep = await screen.findByRole('button', {
      name: /dismiss next step/i,
    });
    await user.click(dismissNextStep);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.getElementById('connections-heading')).toHaveFocus();
  });

  it('clears stale row probes and row errors on save, clears form probes on edit or failed re-test, and allows dismissing form probes', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');

    const connectionsSection = screen.getByRole('region', { name: /source connections/i });
    await within(connectionsSection).findByText('claims-postgres');

    // 1. Trigger a row-level Test probe on claims-postgres -> displays row TestResultBox.
    await user.click(
      within(connectionsSection).getByRole('button', { name: /^test claims-postgres$/i }),
    );
    expect(
      await within(connectionsSection).findByRole('region', { name: /partial check/i }),
    ).toHaveTextContent(/partial check/i);

    // 2. Open Edit mode -> run Test Connection -> edit a field -> form probe clears immediately.
    await user.click(
      within(connectionsSection).getByRole('button', { name: /^edit claims-postgres$/i }),
    );
    const editForm = within(connectionsSection).getByRole('form', {
      name: /edit source connection claims-postgres/i,
    });
    await user.click(within(editForm).getByRole('button', { name: /test connection/i }));
    const editProbeCard = await within(editForm).findByRole('region', { name: /partial check/i });
    expect(editProbeCard).toHaveTextContent(/partial check/i);

    // Dismiss button on form TestResultBox dismisses the probe.
    await user.click(within(editProbeCard).getByRole('button', { name: /dismiss test result/i }));
    expect(within(editForm).queryByTestId('test-result-box')).not.toBeInTheDocument();

    // Run Test Connection again, then edit Host -> stale form probe clears on change.
    await user.click(within(editForm).getByRole('button', { name: /test connection/i }));
    expect(
      await within(editForm).findByRole('region', { name: /partial check/i }),
    ).toHaveTextContent(/partial check/i);

    const hostInput = within(editForm).getByLabelText(/^host$/i);
    await user.type(hostInput, '.updated');
    expect(within(editForm).queryByTestId('test-result-box')).not.toBeInTheDocument();

    // 3. Save Changes closes edit mode and clears the pre-edit row TestResultBox!
    await user.click(within(editForm).getByRole('button', { name: /save changes/i }));
    await waitFor(() => {
      expect(
        within(connectionsSection).queryByRole('form', {
          name: /edit source connection claims-postgres/i,
        }),
      ).not.toBeInTheDocument();
    });
    expect(within(connectionsSection).queryByTestId('test-result-box')).not.toBeInTheDocument();

    // 4. Same stale-row-probe cleanup for Target Sinks (including row probe error).
    const sinksSection = screen.getByRole('region', { name: /target sinks/i });
    await within(sinksSection).findByText('clickhouse-lower-env');

    server.use(
      http.post(`${API_BASE}/sinks/:id/test`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'sink probe transport error' } },
          { status: 500 },
        ),
      ),
    );
    await user.click(
      within(sinksSection).getByRole('button', { name: /^test clickhouse-lower-env$/i }),
    );
    expect(await within(sinksSection).findByRole('alert')).toHaveTextContent(
      /sink probe transport error/i,
    );

    server.resetHandlers();
    await user.click(
      within(sinksSection).getByRole('button', { name: /^edit clickhouse-lower-env$/i }),
    );
    const editSinkForm = within(sinksSection).getByRole('form', {
      name: /edit target sink clickhouse-lower-env/i,
    });
    await user.click(within(editSinkForm).getByRole('button', { name: /save changes/i }));
    await waitFor(() => {
      expect(
        within(sinksSection).queryByRole('form', {
          name: /edit target sink clickhouse-lower-env/i,
        }),
      ).not.toBeInTheDocument();
    });
    expect(within(sinksSection).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('expands Advanced JSON by default when custom keys exist and removes deleted keys from saved payload', async () => {
    const user = userEvent.setup();
    const capturedPatches: Array<Record<string, unknown>> = [];
    const customConnId = '00000000-0000-4000-8002-000000000777';

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: customConnId,
              name: 'custom-json-s3',
              kind: 'mssql-bak',
              config: {
                uri: 's3://synthetic-backups/mssql/custom/',
                connect_timeout_secs: 15,
                legacy_flag: true,
              },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000005',
              created_at: '2026-12-10T09:00:00Z',
            },
            snapshots: [],
            discovery_jobs: [],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: customConnId,
            name: 'custom-json-s3',
            kind: 'mssql-bak',
            config: {
              uri: 's3://synthetic-backups/mssql/custom/',
              connect_timeout_secs: 15,
              legacy_flag: true,
            },
            secret_id: null,
            created_by: '00000000-0000-4000-8001-000000000005',
            created_at: '2026-12-10T09:00:00Z',
          },
        ]),
      ),
      http.patch(`${API_BASE}/connections/:id`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedPatches.push(body);
        return HttpResponse.json({
          id: customConnId,
          name: typeof body.name === 'string' ? body.name : 'custom-json-s3',
          kind: typeof body.kind === 'string' ? body.kind : 'mssql-bak',
          config: body.config ?? {},
          secret_id: body.secret_id ?? null,
          created_by: '00000000-0000-4000-8001-000000000005',
          created_at: '2026-12-10T09:00:00Z',
        });
      }),
    );

    renderAppAs('casey.admin', 'connections');
    const sourcesSection = screen.getByRole('region', { name: /source connections/i });
    await within(sourcesSection).findByText('custom-json-s3');

    await user.click(
      within(sourcesSection).getByRole('button', { name: /^edit custom-json-s3$/i }),
    );
    const editForm = within(sourcesSection).getByRole('form', {
      name: /edit source connection custom-json-s3/i,
    });

    // Advanced JSON is expanded by default and displays the custom key count hint.
    const toggleBtn = within(editForm).getByRole('button', {
      name: /advanced json \(optional, no secrets\)/i,
    });
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    expect(within(editForm).getByText('2 custom keys')).toBeInTheDocument();

    const jsonInput = within(editForm).getByLabelText(/advanced json \(optional, no secrets\)/i);
    await user.clear(jsonInput);
    await user.click(jsonInput);
    await user.paste('{"connect_timeout_secs": 30}');
    expect(within(editForm).getByText('1 custom key')).toBeInTheDocument();

    await user.click(within(editForm).getByRole('button', { name: /save changes/i }));
    await waitFor(() => {
      expect(capturedPatches).toHaveLength(1);
    });

    // Deleted key `legacy_flag` must NOT be resurrected in the saved config payload.
    const savedConfig = capturedPatches[0]?.config as Record<string, unknown>;
    expect(savedConfig.connect_timeout_secs).toBe(30);
    expect('legacy_flag' in savedConfig).toBe(false);
  });

  it('filters SecretKeyField to credential purposes, warns on legacy masking key, and scopes inline CreateSecretDialog', async () => {
    const user = userEvent.setup();
    const legacyMaskingKeyId = '00000000-0000-4000-8014-000000000001'; // patient-token-key (tokenization)
    const backupCertKeyId = '00000000-0000-4000-8014-000000000099';
    const legacyConnId = '00000000-0000-4000-8002-000000000888';
    const pgConnId = '00000000-0000-4000-8002-000000000889';
    const clickhouseSinkId = '00000000-0000-4000-8003-000000000888';
    const icebergSinkId = '00000000-0000-4000-8003-000000000889';

    expect(allowedConnectorSecretPurposes('connection', 'mssql-bak')).toEqual([
      'connection_credential',
      'backup_cert',
      'connection_auth',
    ]);
    expect(allowedConnectorSecretPurposes('connection', 'postgres')).toEqual([
      'connection_credential',
      'connection_auth',
    ]);
    expect(allowedConnectorSecretPurposes('sink', 'clickhouse')).toEqual([
      'connection_credential',
      'sink_credential',
      'connection_auth',
    ]);
    expect(creatableConnectorSecretPurposes('connection', 'mssql-bak')).toEqual([
      'connection_credential',
      'backup_cert',
    ]);
    expect(creatableConnectorSecretPurposes('connection', 'postgres')).toEqual([
      'connection_credential',
    ]);
    expect(creatableConnectorSecretPurposes('sink', 'clickhouse')).toEqual([
      'connection_credential',
    ]);
    expect(creatableConnectorSecretPurposes('sink', 'iceberg')).toEqual(['connection_credential']);

    const customConnections = [
      {
        id: legacyConnId,
        name: 'legacy-masked-conn',
        kind: 'mssql-bak',
        config: { uri: 's3://synthetic-backups/mssql/legacy/' },
        secret_id: legacyMaskingKeyId,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-12-10T09:00:00Z',
      },
      {
        id: pgConnId,
        name: 'pg-bad-cert-conn',
        kind: 'postgres',
        config: {
          host: 'pg.synthetic.example',
          port: 5432,
          database: 'claims',
          sslmode: 'require',
        },
        secret_id: backupCertKeyId,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-12-10T09:05:00Z',
      },
    ];

    const customSinks = [
      {
        id: clickhouseSinkId,
        name: 'clickhouse-bad-cert-sink',
        kind: 'clickhouse',
        config: {
          endpoint: 'http://clickhouse.synthetic.example:8123',
          database: 'clinical_sandbox',
        },
        object_store_url: null,
        secret_id: backupCertKeyId,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-12-10T09:10:00Z',
      },
      {
        id: icebergSinkId,
        name: 'iceberg-scoped-sink',
        kind: 'iceberg',
        config: { namespace: 'claims_lake' },
        object_store_url: 's3://synthetic-warehouse/iceberg/',
        secret_id: null,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-12-10T09:15:00Z',
      },
    ];

    server.use(
      http.get(`${API_BASE}/keys`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8013-000000000001',
            name: 's3-clinical-backups-cred',
            purpose: 'connection_credential',
            kek_id: 'kek-primary-2026',
            algorithm: 'AES-256-GCM',
            version: 1,
            created_by: '00000000-0000-4000-8001-000000000005',
            created_at: '2026-11-02T09:45:00Z',
            rotated_at: null,
            used_by: [],
          },
          {
            id: backupCertKeyId,
            name: 'mssql-tde-cert',
            purpose: 'backup_cert',
            kek_id: 'kek-primary-2026',
            algorithm: 'AES-256-GCM',
            version: 1,
            created_by: '00000000-0000-4000-8001-000000000005',
            created_at: '2026-11-02T09:46:00Z',
            rotated_at: null,
            used_by: [],
          },
          {
            id: legacyMaskingKeyId,
            name: 'patient-token-key',
            purpose: 'tokenization',
            kek_id: 'kek-primary-2026',
            algorithm: 'AES-256-GCM',
            version: 1,
            created_by: '00000000-0000-4000-8001-000000000005',
            created_at: '2026-11-02T09:47:00Z',
            rotated_at: null,
            used_by: [],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json(
          customConnections.map((connection) => ({
            connection,
            snapshots: [],
            discovery_jobs: [],
          })),
        ),
      ),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json(customConnections)),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json(customSinks)),
    );

    const openAndReadSecretDialogPurposes = async (container: HTMLElement) => {
      await user.click(within(container).getByRole('button', { name: /\+ new secret/i }));
      const secretDialog = await screen.findByRole('dialog');
      const purposeOptions = within(within(secretDialog).getByLabelText(/^purpose$/i))
        .getAllByRole('option')
        .map((opt) => (opt as HTMLOptionElement).value);
      await user.click(within(secretDialog).getByRole('button', { name: /^cancel$/i }));
      return purposeOptions;
    };

    renderAppAs('casey.admin', 'connections');
    const sourcesSection = screen.getByRole('region', { name: /source connections/i });
    const sinksSection = screen.getByRole('region', { name: /target sinks/i });
    await within(sourcesSection).findByText('legacy-masked-conn');
    await within(sinksSection).findByText('clickhouse-bad-cert-sink');

    // 1. Add Source (mssql-bak default) hides tokenization keys and permits backup_cert.
    await user.click(within(sourcesSection).getByRole('button', { name: /add source/i }));
    const addForm = within(sourcesSection).getByRole('form', {
      name: /register source connection/i,
    });
    const addSecretSelect = await within(addForm).findByLabelText(/^secret key$/i);
    await within(addSecretSelect).findByRole('option', {
      name: /s3-clinical-backups-cred \(connection credential · v1\)/i,
    });
    expect(
      within(addSecretSelect).queryByRole('option', { name: /patient-token-key/i }),
    ).not.toBeInTheDocument();

    expect(await openAndReadSecretDialogPurposes(addForm)).toEqual([
      'connection_credential',
      'backup_cert',
    ]);

    // 2. Switching Add Source from mssql-bak to postgres while a backup_cert key is selected
    //    clears the incompatible secret, shows an inline notice, and scopes "+ New Secret" to connection_credential.
    await user.selectOptions(addSecretSelect, backupCertKeyId);
    expect(within(addForm).queryByRole('alert')).not.toBeInTheDocument();
    await user.selectOptions(within(addForm).getByLabelText(/source kind/i), 'postgres');

    expect(await openAndReadSecretDialogPurposes(addForm)).toEqual(['connection_credential']);
    expect(within(addForm).getByLabelText(/^secret key$/i)).toHaveValue('');
    const clearedNotice = within(addForm)
      .getAllByRole('status')
      .find((el) => /backup \/ tde certificate/i.test(el.textContent ?? ''));
    expect(clearedNotice).toBeDefined();
    expect(clearedNotice).toHaveTextContent(/backup \/ tde certificate/i);
    expect(clearedNotice).toHaveTextContent(/postgresql/i);
    await user.click(within(addForm).getByRole('button', { name: /^cancel$/i }));
    const discardAddDialog = await screen.findByRole('dialog', {
      name: /unsaved connection changes/i,
    });
    await user.click(within(discardAddDialog).getByRole('button', { name: /discard changes/i }));

    // 3. Edit mode on mssql-bak with a bound tokenization key offers both purposes and suggests both.
    await user.click(
      within(sourcesSection).getByRole('button', { name: /^edit legacy-masked-conn$/i }),
    );
    const editMssqlForm = within(sourcesSection).getByRole('form', {
      name: /edit source connection legacy-masked-conn/i,
    });
    const editSecretSelect = within(editMssqlForm).getByLabelText(/^secret key$/i);
    expect(editSecretSelect).toHaveValue(legacyMaskingKeyId);
    expect(
      within(editSecretSelect).getByRole('option', {
        name: /patient-token-key \(tokenization key · v1 — not allowed for connectors\)/i,
      }),
    ).toBeInTheDocument();
    expect(within(editMssqlForm).getByRole('alert')).toHaveTextContent(
      /has purpose tokenization key and cannot be used as a connector credential\. Select a Connection credential or Backup \/ TDE certificate key\./i,
    );
    expect(await openAndReadSecretDialogPurposes(editMssqlForm)).toEqual([
      'connection_credential',
      'backup_cert',
    ]);
    await user.click(within(editMssqlForm).getByRole('button', { name: /^cancel$/i }));

    // 4. Edit mode on postgres with a bound backup_cert key scopes "+ New Secret" and alert copy.
    await user.click(
      within(sourcesSection).getByRole('button', { name: /^edit pg-bad-cert-conn$/i }),
    );
    const editPgForm = within(sourcesSection).getByRole('form', {
      name: /edit source connection pg-bad-cert-conn/i,
    });
    const pgAlert = within(editPgForm).getByRole('alert');
    expect(pgAlert).toHaveTextContent(
      /has purpose backup \/ tde certificate and cannot be used as a connector credential\. Select a Connection credential key\./i,
    );
    expect(await openAndReadSecretDialogPurposes(editPgForm)).toEqual(['connection_credential']);
    await user.click(within(editPgForm).getByRole('button', { name: /^cancel$/i }));

    // 5. Add Sink scopes "+ New Secret" to connection_credential for both ClickHouse and Iceberg.
    await user.click(within(sinksSection).getByRole('button', { name: /add sink/i }));
    const addSinkForm = within(sinksSection).getByRole('form', { name: /register target sink/i });
    expect(await openAndReadSecretDialogPurposes(addSinkForm)).toEqual(['connection_credential']);
    await user.selectOptions(within(addSinkForm).getByLabelText(/sink engine/i), 'iceberg');
    expect(await openAndReadSecretDialogPurposes(addSinkForm)).toEqual(['connection_credential']);
    await user.click(within(addSinkForm).getByRole('button', { name: /^cancel$/i }));
    const discardAddSinkDialog = await screen.findByRole('dialog', {
      name: /unsaved sink changes/i,
    });
    await user.click(
      within(discardAddSinkDialog).getByRole('button', { name: /discard changes/i }),
    );

    // 6. Edit Sink (ClickHouse with bound backup_cert and Iceberg) scopes "+ New Secret" and alert copy.
    await user.click(
      within(sinksSection).getByRole('button', { name: /^edit clickhouse-bad-cert-sink$/i }),
    );
    const editClickhouseForm = within(sinksSection).getByRole('form', {
      name: /edit target sink clickhouse-bad-cert-sink/i,
    });
    const clickhouseAlert = within(editClickhouseForm).getByRole('alert');
    expect(clickhouseAlert).toHaveTextContent(
      /has purpose backup \/ tde certificate and cannot be used as a connector credential\. Select a Connection credential key\./i,
    );
    expect(await openAndReadSecretDialogPurposes(editClickhouseForm)).toEqual([
      'connection_credential',
    ]);
    await user.click(within(editClickhouseForm).getByRole('button', { name: /^cancel$/i }));

    await user.click(
      within(sinksSection).getByRole('button', { name: /^edit iceberg-scoped-sink$/i }),
    );
    const editIcebergForm = within(sinksSection).getByRole('form', {
      name: /edit target sink iceberg-scoped-sink/i,
    });
    expect(await openAndReadSecretDialogPurposes(editIcebergForm)).toEqual([
      'connection_credential',
    ]);
  });

  it('guards unsaved connection and sink edits when switching Edit targets and disables Save & continue when required fields are missing', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'connections');

    const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
    const sinksSection = await screen.findByRole('region', { name: /target sinks/i });
    await within(sourcesSection).findByText('claims-postgres');
    await within(sinksSection).findByText('clickhouse-lower-env');

    // Open Edit on claims-postgres and modify its name.
    await user.click(
      within(sourcesSection).getByRole('button', { name: /^edit claims-postgres$/i }),
    );
    const connForm = within(sourcesSection).getByRole('form', {
      name: /edit source connection claims-postgres/i,
    });
    const connNameInput = within(connForm).getByLabelText(/connection name/i);
    await user.type(connNameInput, '-staging');

    // Clicking Edit on a sink while connection edit is dirty opens UnsavedChangesDialog.
    await user.click(
      within(sinksSection).getByRole('button', { name: /^edit clickhouse-lower-env$/i }),
    );
    const connDialog = await screen.findByRole('dialog', {
      name: /unsaved connection changes/i,
    });
    expect(connDialog).toHaveTextContent(/claims-postgres/i);
    await user.click(within(connDialog).getByRole('button', { name: /^stay$/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(connNameInput).toHaveValue('claims-postgres-staging');

    // Clicking Edit on the sink again and choosing Discard changes opens the sink editor.
    await user.click(
      within(sinksSection).getByRole('button', { name: /^edit clickhouse-lower-env$/i }),
    );
    const discardConnDialog = await screen.findByRole('dialog', {
      name: /unsaved connection changes/i,
    });
    await user.click(within(discardConnDialog).getByRole('button', { name: /discard changes/i }));

    const sinkForm = await within(sinksSection).findByRole('form', {
      name: /edit target sink clickhouse-lower-env/i,
    });
    const sinkNameInput = within(sinkForm).getByLabelText(/sink name/i);

    // Clearing the required sink name disables Save & continue in UnsavedChangesDialog.
    await user.clear(sinkNameInput);
    await user.click(
      within(sourcesSection).getByRole('button', { name: /^edit claims-postgres$/i }),
    );
    const invalidSinkDialog = await screen.findByRole('dialog', {
      name: /unsaved sink changes/i,
    });
    expect(
      within(invalidSinkDialog).getByRole('button', { name: /save & continue/i }),
    ).toHaveAttribute('aria-disabled', 'true');
    expect(within(invalidSinkDialog).getByRole('button', { name: /^stay$/i })).toBeEnabled();
    expect(
      within(invalidSinkDialog).getByRole('button', { name: /discard changes/i }),
    ).toBeEnabled();
    await user.click(within(invalidSinkDialog).getByRole('button', { name: /discard changes/i }));
    expect(
      await within(sourcesSection).findByRole('form', {
        name: /edit source connection claims-postgres/i,
      }),
    ).toBeInTheDocument();
  });

  it('does not duplicate the ephemeral-storage notice inside Connections & Snapshots when ephemeral is true', async () => {
    server.use(
      http.get(`${API_BASE}/connections/overview`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/system/status`, () =>
        HttpResponse.json({
          storage_mode: 'in_memory',
          ephemeral: true,
          ignored_database_url: true,
        }),
      ),
    );

    const { unmount } = renderAppAs('casey.admin', 'connections');
    await screen.findByRole('region', { name: /next step/i });
    expect(screen.queryByTestId('getting-started-ephemeral-note')).not.toBeInTheDocument();
    const globalBanner = await screen.findByTestId('ephemeral-storage-banner');
    expect(globalBanner).toHaveTextContent(
      /Temporary storage mode: connections, policies, and keys clear when the server restarts\./i,
    );
    expect(globalBanner).not.toHaveTextContent(/DATABASE_URL|unbak-server/i);
    unmount();

    server.use(
      http.get(`${API_BASE}/connections/overview`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/system/status`, () =>
        HttpResponse.json({
          storage_mode: 'postgres',
          ephemeral: false,
          ignored_database_url: false,
        }),
      ),
    );

    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('region', { name: /next step/i });
    expect(screen.queryByTestId('getting-started-ephemeral-note')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ephemeral-storage-banner')).not.toBeInTheDocument();
  });

  describe('probe polling error recovery for Source Connections and Target Sinks', () => {
    afterEach(() => {
      setProbePollIntervalMs(DEFAULT_PROBE_POLL_INTERVAL_MS);
    });

    it('stops polling on 404 for Source Connections and lets operators re-run the connection test', async () => {
      setProbePollIntervalMs(40);
      const user = userEvent.setup();
      const firstJobId = 'dddddddd-dddd-4ddd-8ddd-000000000404';
      const secondJobId = 'dddddddd-dddd-4ddd-8ddd-000000000200';
      let testPostCount = 0;
      let firstJobPollCount = 0;

      server.use(
        http.post(`${API_BASE}/connections/:id/test`, () => {
          testPostCount += 1;
          if (testPostCount === 1) {
            return HttpResponse.json({
              ok: false,
              status: 'warning',
              total_latency_ms: 42,
              job_id: firstJobId,
              worker_id: 'worker-01',
              steps: [
                {
                  name: 'Config Validation',
                  status: 'pass',
                  message: 'Endpoint and secret reference verified',
                  latency_ms: 14,
                },
                {
                  name: 'Worker verification',
                  status: 'warning',
                  message: 'Queued for worker execution',
                  latency_ms: 28,
                },
              ],
            });
          }
          return HttpResponse.json({
            ok: true,
            status: 'pass',
            total_latency_ms: 35,
            job_id: secondJobId,
            worker_id: 'worker-01',
            steps: [
              {
                name: 'Config Validation',
                status: 'pass',
                message: 'Endpoint and secret reference verified',
                latency_ms: 10,
              },
              {
                name: 'TLS & Credentials',
                status: 'pass',
                message: 'Verified TLS and credentials on worker',
                latency_ms: 12,
              },
              {
                name: 'Read Access',
                status: 'pass',
                message: 'Verified read access on worker',
                latency_ms: 13,
              },
            ],
          });
        }),
        http.get(`${API_BASE}/probe-jobs/${firstJobId}`, () => {
          firstJobPollCount += 1;
          return HttpResponse.json(
            { error: { code: 'not_found', message: 'Probe job not found' } },
            { status: 404 },
          );
        }),
      );

      renderAppAs('riley.operator', 'connections');
      const sourcesSection = screen.getByRole('region', { name: /source connections/i });
      await within(sourcesSection).findByText('claims-postgres');

      await user.click(
        within(sourcesSection).getByRole('button', { name: /^test claims-postgres$/i }),
      );

      const alert = await within(sourcesSection).findByRole('alert');
      const resultBox = within(sourcesSection).getByTestId('test-result-box');
      expect(await within(resultBox).findByText('Status check failed')).toBeInTheDocument();
      expect(
        within(alert).getByText(/verification job expired or the server restarted/i),
      ).toBeInTheDocument();
      expect(resultBox.querySelector('.animate-spin')).toBeNull();
      expect(firstJobPollCount).toBe(1);

      await new Promise((r) => setTimeout(r, 150));
      expect(firstJobPollCount).toBe(1);

      await user.click(within(resultBox).getByRole('button', { name: /re-run connection test/i }));
      expect(await within(sourcesSection).findByText('Verification passed')).toBeInTheDocument();
      expect(testPostCount).toBe(2);
    });

    it('stops polling immediately on 403 for Target Sinks with permission guidance', async () => {
      setProbePollIntervalMs(40);
      const user = userEvent.setup();
      const sinkJobId = 'eeeeeeee-eeee-4eee-8eee-000000000403';
      let pollCount = 0;

      server.use(
        http.post(`${API_BASE}/sinks/:id/test`, () =>
          HttpResponse.json({
            ok: false,
            status: 'warning',
            total_latency_ms: 30,
            job_id: sinkJobId,
            steps: [
              {
                name: 'Config Validation',
                status: 'pass',
                message: 'Sink endpoint verified',
                latency_ms: 8,
              },
              {
                name: 'Worker verification',
                status: 'warning',
                message: 'Queued for worker execution',
                latency_ms: 22,
              },
            ],
          }),
        ),
        http.get(`${API_BASE}/probe-jobs/${sinkJobId}`, () => {
          pollCount += 1;
          return HttpResponse.json(
            { error: { code: 'forbidden', message: 'Permission denied' } },
            { status: 403 },
          );
        }),
      );

      renderAppAs('riley.operator', 'connections');
      const sinksSection = screen.getByRole('region', { name: /target sinks/i });
      await within(sinksSection).findByText('clickhouse-lower-env');

      await user.click(
        within(sinksSection).getByRole('button', { name: /^test clickhouse-lower-env$/i }),
      );

      const alert = await within(sinksSection).findByRole('alert');
      const resultBox = within(sinksSection).getByTestId('test-result-box');
      expect(await within(resultBox).findByText('Status check failed')).toBeInTheDocument();
      expect(
        within(alert).getByText(/permission is required to check verification status/i),
      ).toBeInTheDocument();
      expect(resultBox.querySelector('.animate-spin')).toBeNull();
      expect(pollCount).toBe(1);

      await new Promise((r) => setTimeout(r, 150));
      expect(pollCount).toBe(1);
    });

    it('bounds retries on 500 and network errors for Target Sinks and recovers via Retry check', async () => {
      setProbePollIntervalMs(40);
      const user = userEvent.setup();
      const serverErrJobId = 'ffffffff-ffff-4fff-8fff-000000000500';
      const networkErrJobId = 'ffffffff-ffff-4fff-8fff-000000000999';
      let serverErrPollCount = 0;
      let serverErrRecover = false;
      let networkErrPollCount = 0;

      server.use(
        http.post(`${API_BASE}/sinks/test`, () =>
          HttpResponse.json({
            ok: false,
            status: 'warning',
            total_latency_ms: 28,
            job_id: serverErrJobId,
            worker_id: 'worker-02',
            steps: [
              {
                name: 'Config Validation',
                status: 'pass',
                message: 'ClickHouse endpoint verified',
                latency_ms: 6,
              },
              {
                name: 'Worker verification',
                status: 'warning',
                message: 'Queued for worker execution',
                latency_ms: 22,
              },
            ],
          }),
        ),
        http.get(`${API_BASE}/probe-jobs/${serverErrJobId}`, () => {
          serverErrPollCount += 1;
          if (serverErrRecover) {
            return HttpResponse.json({
              id: serverErrJobId,
              target_kind: 'sink',
              connector_kind: 'clickhouse',
              status: 'completed',
              lease_owner: 'worker-02',
              steps: [],
              result: {
                ok: true,
                status: 'pass',
                total_latency_ms: 64,
                job_id: serverErrJobId,
                worker_id: 'worker-02',
                steps: [
                  {
                    name: 'Config Validation',
                    status: 'pass',
                    message: 'ClickHouse endpoint verified',
                    latency_ms: 6,
                  },
                  {
                    name: 'Write Access',
                    status: 'pass',
                    message: 'Verified ClickHouse write access',
                    latency_ms: 58,
                  },
                ],
              },
              created_at: '2026-12-21T00:00:00Z',
              finished_at: '2026-12-21T00:00:01Z',
            });
          }
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Temporary outage' } },
            { status: 500 },
          );
        }),
        http.post(`${API_BASE}/connections/test`, () =>
          HttpResponse.json({
            ok: false,
            status: 'warning',
            total_latency_ms: 19,
            job_id: networkErrJobId,
            steps: [
              {
                name: 'Config Validation',
                status: 'pass',
                message: 'Local backup path verified',
                latency_ms: 4,
              },
              {
                name: 'Worker verification',
                status: 'warning',
                message: 'Queued for worker execution',
                latency_ms: 15,
              },
            ],
          }),
        ),
        http.get(`${API_BASE}/probe-jobs/${networkErrJobId}`, () => {
          networkErrPollCount += 1;
          return HttpResponse.error();
        }),
      );

      renderAppAs('riley.operator', 'connections');
      await screen.findByText('clickhouse-lower-env');

      // Target Sink Add form: 500 error -> exhausts 3 attempts -> Retry check recovers.
      await user.click(screen.getByRole('button', { name: /add sink/i }));
      const sinkForm = screen.getByRole('form', { name: /register target sink/i });
      await user.type(
        within(sinkForm).getByLabelText(/endpoint url/i),
        'https://ch.synthetic.example:8443',
      );
      await user.type(within(sinkForm).getByLabelText(/^database$/i), 'analytics');
      await user.click(within(sinkForm).getByRole('button', { name: /test sink/i }));

      const sinkAlert = await within(sinkForm).findByRole('alert');
      const sinkResultBox = within(sinkForm).getByTestId('test-result-box');
      expect(await within(sinkResultBox).findByText('Status check failed')).toBeInTheDocument();
      expect(
        within(sinkAlert).getByText(
          /server could not return probe status after multiple attempts/i,
        ),
      ).toBeInTheDocument();
      expect(sinkResultBox.querySelector('.animate-spin')).toBeNull();
      expect(serverErrPollCount).toBe(3);

      await new Promise((r) => setTimeout(r, 150));
      expect(serverErrPollCount).toBe(3);

      serverErrRecover = true;
      await user.click(within(sinkResultBox).getByRole('button', { name: /retry check/i }));
      expect(await within(sinkForm).findByText('Verification passed')).toBeInTheDocument();

      // Source Connection Add form: network error -> exhausts 3 attempts -> stops polling.
      await user.click(screen.getByRole('button', { name: /add source/i }));
      const connForm = screen.getByRole('form', { name: /register source connection/i });
      await user.type(within(connForm).getByLabelText(/backup uri/i), 'sample.bak');
      await user.click(within(connForm).getByRole('button', { name: /test connection/i }));

      const connAlert = await within(connForm).findByRole('alert');
      const connResultBox = within(connForm).getByTestId('test-result-box');
      expect(await within(connResultBox).findByText('Status check failed')).toBeInTheDocument();
      expect(
        within(connAlert).getByText(/could not reach the server to refresh probe status/i),
      ).toBeInTheDocument();
      expect(connResultBox.querySelector('.animate-spin')).toBeNull();
      expect(networkErrPollCount).toBe(3);

      await new Promise((r) => setTimeout(r, 150));
      expect(networkErrPollCount).toBe(3);
    });
  });

  it('surfaces initial discovery-jobs query failure with Retry recovery and pending feedback', async () => {
    const user = userEvent.setup();
    const connId = '00000000-0000-4000-8002-000000000951';
    const conn: Connection = {
      id: connId,
      name: 'initial-error-source',
      kind: 'mssql-bak',
      config: { uri: 's3://synthetic-backups/mssql/clinical/' },
      secret_id: null,
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-01T00:00:00Z',
    };

    let shouldFail = true;
    let resolveRetry: (() => void) | null = null;
    let fetchCount = 0;

    server.use(
      http.get(`${API_BASE}/connections/:id/snapshots`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, async ({ params }) => {
        if (params.id !== connId) return HttpResponse.json([]);
        fetchCount += 1;
        if (shouldFail) {
          return HttpResponse.json(
            {
              error: {
                code: 'unavailable',
                message: 'Service temporarily unavailable. Please retry.',
              },
            },
            { status: 503 },
          );
        }
        await new Promise<void>((resolve) => {
          resolveRetry = resolve;
        });
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8013-000000000951',
            connection_id: connId,
            status: 'completed',
            requested_by: '00000000-0000-4000-8001-000000000001',
            lease_owner: 'worker-recovered-1',
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 3,
            suggestions_registered: 1,
            error_detail: null,
            created_at: '2026-12-04T03:00:00Z',
            started_at: '2026-12-04T03:00:01Z',
            finished_at: '2026-12-04T03:00:05Z',
          },
        ]);
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
    queryClient.setQueryData(['connections', 'overview'], []);
    queryClient.setQueryData(['connections'], [conn]);

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={issueMockSession('riley.operator')}>
          <RealtimeProvider>
            <ConnectionsSnapshotsScreen onInspectSnapshot={() => {}} />
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Unable to check discovery scan status:');
    expect(alert).toHaveTextContent('Service temporarily unavailable. Please retry.');
    expect(fetchCount).toBe(1);

    const scanBtn = screen.getByRole('button', {
      name: /scan for snapshots on initial-error-source/i,
    });
    expect(scanBtn).toBeEnabled();
    expect(scanBtn).toHaveTextContent('Scan for Snapshots');

    // Click Retry -> triggers refetch and recovers to DiscoveryStatusStrip.
    shouldFail = false;
    const retryBtn = within(alert).getByRole('button', { name: /^retry$/i });
    await user.click(retryBtn);

    await waitFor(() => {
      expect(fetchCount).toBe(2);
    });

    // Resolve retry -> recovered DiscoveryStatusStrip renders and error alert stays cleared.
    act(() => {
      resolveRetry?.();
    });

    await screen.findByText(/last scan completed by/i);
    expect(screen.queryByText(/unable to check discovery scan status/i)).not.toBeInTheDocument();
  });

  it('clears stuck Scanning state and hides DiscoveryStatusStrip when discovery-jobs polling fails', async () => {
    const user = userEvent.setup();
    const connId = '00000000-0000-4000-8002-000000000952';
    const jobId = '00000000-0000-4000-8013-000000000952';
    const startedAt = new Date().toISOString();
    let failPoll = true;
    let resolveRetry: (() => void) | null = null;

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'polling-error-source',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/mssql/clinical/' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: startedAt,
            },
            snapshots: [],
            discovery_jobs: [
              {
                id: jobId,
                connection_id: connId,
                status: 'leased',
                requested_by: '00000000-0000-4000-8001-000000000001',
                lease_owner: 'worker-poll-1',
                lease_expires_at: null,
                snapshot_id: null,
                tables_discovered: 0,
                suggestions_registered: 0,
                error_detail: null,
                created_at: startedAt,
                started_at: startedAt,
                finished_at: null,
              },
            ],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, async () => {
        if (failPoll) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Discovery polling failed' } },
            { status: 503 },
          );
        }
        await new Promise<void>((resolve) => {
          resolveRetry = resolve;
        });
        return HttpResponse.json([
          {
            id: jobId,
            connection_id: connId,
            status: 'completed',
            requested_by: '00000000-0000-4000-8001-000000000001',
            lease_owner: 'worker-poll-1',
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 5,
            suggestions_registered: 2,
            error_detail: null,
            created_at: startedAt,
            started_at: startedAt,
            finished_at: new Date().toISOString(),
          },
        ]);
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={issueMockSession('riley.operator')}>
          <RealtimeConnectionContext
            value={{ connectionState: 'reconnecting', transportKind: 'mock-bus' }}
          >
            <ConnectionsSnapshotsScreen onInspectSnapshot={() => {}} />
          </RealtimeConnectionContext>
        </SessionProvider>
      </QueryClientProvider>,
    );

    // Initially hydrated with leased job -> Scan for Snapshots shows Scanning… with focus-preserving aria-disabled.
    const scanBtn = await screen.findByRole('button', {
      name: /scanning… for snapshots on polling-error-source/i,
    });
    expect(scanBtn).not.toBeDisabled();
    expect(scanBtn).toHaveAttribute('aria-disabled', 'true');
    expect(scanBtn).toHaveAttribute('aria-busy', 'true');
    expect(scanBtn).toHaveTextContent('Scanning…');
    expect(screen.getByRole('button', { name: /cancel scan/i })).toBeInTheDocument();

    // After fallback 1,500 ms poll fails -> error alert appears, DiscoveryStatusStrip hides, and Scan button unlocks.
    const alert = await screen.findByRole('alert', undefined, { timeout: 4000 });
    expect(alert).toHaveTextContent('Unable to check discovery scan status:');
    expect(alert).toHaveTextContent('Discovery polling failed');
    expect(screen.queryByRole('button', { name: /cancel scan/i })).not.toBeInTheDocument();
    expect(scanBtn).toBeEnabled();
    expect(scanBtn).not.toHaveAttribute('aria-disabled', 'true');
    expect(scanBtn).toHaveTextContent('Scan for Snapshots');

    // Retry shows pending feedback ("Retrying…") while refetching via aria-disabled and recovers once resolved.
    failPoll = false;
    await user.click(within(alert).getByRole('button', { name: /^retry$/i }));
    await waitFor(() => {
      const retryingBtn = within(alert).getByRole('button', { name: /retrying…/i });
      expect(retryingBtn).not.toBeDisabled();
      expect(retryingBtn).toHaveAttribute('aria-disabled', 'true');
      expect(retryingBtn).toHaveAttribute('aria-busy', 'true');
    });

    act(() => {
      resolveRetry?.();
    });

    await screen.findByText(/last scan completed by/i);
    expect(screen.queryByText(/unable to check discovery scan status/i)).not.toBeInTheDocument();
  });

  it('sorts discovered snapshots newest-first and preserves server order on equal timestamps', async () => {
    const connId = '00000000-0000-4000-8002-000000000953';

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'clinical-backups-s3',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/mssql/clinical/' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: '2026-12-01T00:00:00Z',
            },
            snapshots: [
              {
                id: '00000000-0000-4000-8003-000000000951',
                connection_id: connId,
                snapshot_key: 'ClinicalDW_full_20261201.bak',
                database_name: 'ClinicalDW',
                backup_lsn: '42000000012400001',
                content_hash: 'a3f1c9e07b2d00000000000000003d5f',
                discovered_at: '2026-12-01T03:10:00Z',
              },
              {
                id: '00000000-0000-4000-8003-000000000952',
                connection_id: connId,
                snapshot_key: 'ClinicalDW_diff_20261204_a.bak',
                database_name: 'ClinicalDW',
                backup_lsn: '42000000012800004',
                content_hash: '7b4e2f19a8c100000000000000009e2a',
                discovered_at: '2026-12-04T03:10:00Z',
              },
              {
                id: '00000000-0000-4000-8003-000000000953',
                connection_id: connId,
                snapshot_key: 'ClinicalDW_diff_20261204_b.bak',
                database_name: 'ClinicalDW',
                backup_lsn: '42000000012800005',
                content_hash: '8c5f3a20b9d200000000000000004f6b',
                discovered_at: '2026-12-04T03:10:00Z',
              },
            ],
            discovery_jobs: [],
          },
        ]),
      ),
    );

    renderAppAs('riley.operator', 'connections');

    await screen.findByText('ClinicalDW_diff_20261204_a.bak');
    const snapshotsSection = screen.getByRole('region', { name: /discovered snapshots/i });
    const items = within(snapshotsSection).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining('ClinicalDW_diff_20261204_a.bak'),
      expect.stringContaining('ClinicalDW_diff_20261204_b.bak'),
      expect.stringContaining('ClinicalDW_full_20261201.bak'),
    ]);
  });

  describe('Onboarding sample dataset', () => {
    it('lets an Operator load and remove the synthetic sample dataset with Sample badges', async () => {
      const user = userEvent.setup();
      // Start with an empty workspace so Getting Started and empty Source Connections both show Load Sample Dataset.
      let seeded = false;
      server.use(
        http.get(`${API_BASE}/governance/readiness`, () =>
          HttpResponse.json({
            has_connections: seeded,
            has_snapshots: seeded,
            has_approver: false,
          }),
        ),
        http.get(`${API_BASE}/connections/overview`, () =>
          HttpResponse.json(
            seeded
              ? [
                  {
                    connection: {
                      id: '5a000000-0000-4000-8000-000000000001',
                      name: 'sample-clinical-bak',
                      kind: 'mssql-bak',
                      config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
                      secret_id: null,
                      created_at: '2026-12-01T00:00:00Z',
                      latest_snapshot_id: '5a000000-0000-4000-8000-000000000003',
                      is_sample: true,
                    },
                    snapshots: [
                      {
                        id: '5a000000-0000-4000-8000-000000000003',
                        connection_id: '5a000000-0000-4000-8000-000000000001',
                        snapshot_key: 'ClinicalDW_full_20261201.bak',
                        database_name: 'ClinicalDW',
                        discovered_at: '2026-12-01T00:00:00Z',
                        is_sample: true,
                      },
                    ],
                    discovery_jobs: [],
                  },
                ]
              : [],
          ),
        ),
        http.get(`${API_BASE}/connections`, () =>
          HttpResponse.json(
            seeded
              ? [
                  {
                    id: '5a000000-0000-4000-8000-000000000001',
                    name: 'sample-clinical-bak',
                    kind: 'mssql-bak',
                    config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
                    secret_id: null,
                    created_at: '2026-12-01T00:00:00Z',
                    latest_snapshot_id: '5a000000-0000-4000-8000-000000000003',
                    is_sample: true,
                  },
                ]
              : [],
          ),
        ),
        http.get(`${API_BASE}/connections/5a000000-0000-4000-8000-000000000001/snapshots`, () =>
          HttpResponse.json(
            seeded
              ? [
                  {
                    id: '5a000000-0000-4000-8000-000000000003',
                    connection_id: '5a000000-0000-4000-8000-000000000001',
                    snapshot_key: 'ClinicalDW_full_20261201.bak',
                    database_name: 'ClinicalDW',
                    discovered_at: '2026-12-01T00:00:00Z',
                    is_sample: true,
                  },
                ]
              : [],
          ),
        ),
        http.get(`${API_BASE}/sinks`, () =>
          HttpResponse.json(
            seeded
              ? [
                  {
                    id: '5a000000-0000-4000-8000-000000000002',
                    name: 'sample-clickhouse-sandbox',
                    kind: 'clickhouse',
                    object_store_url: null,
                    config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
                    secret_id: null,
                    created_at: '2026-12-01T00:00:00Z',
                    is_sample: true,
                  },
                ]
              : [],
          ),
        ),
        http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
        http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
        http.post(`${API_BASE}/onboarding/sample-dataset`, () => {
          seeded = true;
          return HttpResponse.json({
            created: true,
            connection: {
              id: '5a000000-0000-4000-8000-000000000001',
              name: 'sample-clinical-bak',
              kind: 'mssql-bak',
              config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
              secret_id: null,
              created_at: '2026-12-01T00:00:00Z',
              latest_snapshot_id: '5a000000-0000-4000-8000-000000000003',
              is_sample: true,
            },
            sink: {
              id: '5a000000-0000-4000-8000-000000000002',
              name: 'sample-clickhouse-sandbox',
              kind: 'clickhouse',
              object_store_url: null,
              config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
              secret_id: null,
              created_at: '2026-12-01T00:00:00Z',
              is_sample: true,
            },
            snapshot: {
              id: '5a000000-0000-4000-8000-000000000003',
              connection_id: '5a000000-0000-4000-8000-000000000001',
              snapshot_key: 'ClinicalDW_full_20261201.bak',
              database_name: 'ClinicalDW',
              discovered_at: '2026-12-01T00:00:00Z',
              is_sample: true,
            },
            tables_count: 4,
            suggestions_count: 5,
          });
        }),
        http.delete(`${API_BASE}/onboarding/sample-dataset`, () => {
          seeded = false;
          return HttpResponse.json({
            deleted: true,
            connections_deleted: 1,
            sinks_deleted: 1,
            snapshots_deleted: 1,
          });
        }),
      );

      renderAppAs('riley.operator', 'connections');
      const onboarding = await screen.findByRole('region', { name: /next step/i });
      const sourcesSection = screen.getByRole('region', { name: /source connections/i });

      // Both Next step strip and empty Source Connections state expose Load Sample Dataset.
      expect(
        within(onboarding).getByRole('button', { name: /load sample dataset/i }),
      ).toBeInTheDocument();
      expect(
        within(sourcesSection).getByRole('button', { name: /load sample dataset/i }),
      ).toBeInTheDocument();

      // Click Load Sample Dataset from Getting Started.
      await user.click(within(onboarding).getByRole('button', { name: /load sample dataset/i }));

      // Sample source, sink, and snapshot appear with Sample badges.
      expect(await within(sourcesSection).findByText('sample-clinical-bak')).toBeInTheDocument();
      expect(within(sourcesSection).getByTestId('sample-badge')).toHaveTextContent('Sample');
      const sinksSection = screen.getByRole('region', { name: /target sinks/i });
      expect(
        await within(sinksSection).findByText('sample-clickhouse-sandbox'),
      ).toBeInTheDocument();
      expect(within(sinksSection).getByTestId('sample-badge')).toHaveTextContent('Sample');
      expect(await screen.findByText('ClinicalDW_full_20261201.bak')).toBeInTheDocument();

      // Header transitions to Remove Sample Data + Reload Sample Dataset.
      expect(
        within(onboarding).getByRole('button', { name: /reload sample dataset/i }),
      ).toBeInTheDocument();
      const removeBtn = within(onboarding).getByRole('button', { name: /remove sample data/i });
      await user.click(removeBtn);

      const removeDialog = await screen.findByTestId('remove-sample-dataset-dialog');
      await user.click(within(removeDialog).getByRole('button', { name: /remove sample data/i }));

      // Sample records are removed and empty state returns.
      await waitFor(() => {
        expect(within(sourcesSection).queryByText('sample-clinical-bak')).not.toBeInTheDocument();
      });
      expect(
        within(onboarding).getByRole('button', { name: /load sample dataset/i }),
      ).toBeInTheDocument();
    });

    it('hides sample dataset actions for Viewers and displays a permission note', async () => {
      server.use(
        http.get(`${API_BASE}/governance/readiness`, () =>
          HttpResponse.json({
            has_connections: false,
            has_snapshots: false,
            has_approver: false,
          }),
        ),
        http.get(`${API_BASE}/connections/overview`, () => HttpResponse.json([])),
        http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
        http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
        http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
        http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      );

      renderAppAs('pat.viewer', 'connections');
      const onboarding = await screen.findByRole('region', { name: /next step/i });

      expect(
        within(onboarding).queryByRole('button', { name: /load sample dataset/i }),
      ).not.toBeInTheDocument();
      expect(
        within(onboarding).queryByRole('button', { name: /remove sample data/i }),
      ).not.toBeInTheDocument();
      expect(within(onboarding).getByRole('note')).toHaveTextContent(
        /requires operator or admin role/i,
      );
    });

    it('shows the persistent Sample Dataset bar after dismissing Getting Started and lets an Operator reload or remove sample data', async () => {
      const user = userEvent.setup();
      let seeded = true;
      let readinessFetches = 0;

      server.use(
        http.get(`${API_BASE}/governance/readiness`, () => {
          readinessFetches += 1;
          return HttpResponse.json({
            has_connections: seeded,
            has_snapshots: seeded,
            has_approver: false,
          });
        }),
        http.get(`${API_BASE}/connections/overview`, () =>
          HttpResponse.json(
            seeded
              ? [
                  {
                    connection: {
                      id: '5a000000-0000-4000-8000-000000000001',
                      name: 'sample-clinical-bak',
                      kind: 'mssql-bak',
                      config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
                      secret_id: null,
                      created_at: '2026-12-01T00:00:00Z',
                      latest_snapshot_id: '5a000000-0000-4000-8000-000000000003',
                      is_sample: true,
                    },
                    snapshots: [
                      {
                        id: '5a000000-0000-4000-8000-000000000003',
                        connection_id: '5a000000-0000-4000-8000-000000000001',
                        snapshot_key: 'ClinicalDW_full_20261201.bak',
                        database_name: 'ClinicalDW',
                        discovered_at: '2026-12-01T00:00:00Z',
                        is_sample: true,
                      },
                    ],
                    discovery_jobs: [],
                  },
                ]
              : [],
          ),
        ),
        http.get(`${API_BASE}/connections`, () =>
          HttpResponse.json(
            seeded
              ? [
                  {
                    id: '5a000000-0000-4000-8000-000000000001',
                    name: 'sample-clinical-bak',
                    kind: 'mssql-bak',
                    config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
                    secret_id: null,
                    created_at: '2026-12-01T00:00:00Z',
                    latest_snapshot_id: '5a000000-0000-4000-8000-000000000003',
                    is_sample: true,
                  },
                ]
              : [],
          ),
        ),
        http.get(`${API_BASE}/connections/5a000000-0000-4000-8000-000000000001/snapshots`, () =>
          HttpResponse.json(
            seeded
              ? [
                  {
                    id: '5a000000-0000-4000-8000-000000000003',
                    connection_id: '5a000000-0000-4000-8000-000000000001',
                    snapshot_key: 'ClinicalDW_full_20261201.bak',
                    database_name: 'ClinicalDW',
                    discovered_at: '2026-12-01T00:00:00Z',
                    is_sample: true,
                  },
                ]
              : [],
          ),
        ),
        http.get(`${API_BASE}/sinks`, () =>
          HttpResponse.json(
            seeded
              ? [
                  {
                    id: '5a000000-0000-4000-8000-000000000002',
                    name: 'sample-clickhouse-sandbox',
                    kind: 'clickhouse',
                    object_store_url: null,
                    config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
                    secret_id: null,
                    created_at: '2026-12-01T00:00:00Z',
                    is_sample: true,
                  },
                ]
              : [],
          ),
        ),
        http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
        http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
        http.delete(`${API_BASE}/onboarding/sample-dataset`, () => {
          seeded = false;
          return HttpResponse.json({
            deleted: true,
            connections_deleted: 1,
            sinks_deleted: 1,
            snapshots_deleted: 1,
          });
        }),
      );

      renderAppAs('riley.operator', 'connections');
      const onboarding = await screen.findByRole('region', { name: /next step/i });

      // While Next step is visible, the persistent bar must not duplicate controls.
      expect(screen.queryByTestId('sample-dataset-bar')).not.toBeInTheDocument();

      // Dismiss Next step -> persistent Sample Dataset Active bar appears.
      await user.click(within(onboarding).getByRole('button', { name: /dismiss next step/i }));
      const sampleBar = await screen.findByTestId('sample-dataset-bar');
      expect(sampleBar).toHaveTextContent(/sample dataset active/i);
      expect(sampleBar).toHaveTextContent(/1 source, 1 sink, 1 snapshot/i);
      expect(
        within(sampleBar).getByRole('button', { name: /reload sample dataset/i }),
      ).toBeInTheDocument();

      const fetchesBeforeDelete = readinessFetches;
      await user.click(within(sampleBar).getByRole('button', { name: /remove sample data/i }));
      const removeDialog = await screen.findByTestId('remove-sample-dataset-dialog');
      await user.click(within(removeDialog).getByRole('button', { name: /remove sample data/i }));

      await waitFor(() => {
        expect(screen.queryByTestId('sample-dataset-bar')).not.toBeInTheDocument();
      });
      await waitFor(() => {
        expect(readinessFetches).toBeGreaterThan(fetchesBeforeDelete);
      });
      expect(screen.getByRole('button', { name: /open catalog/i })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
    });

    it('shows the persistent Sample Dataset bar when all five onboarding steps are complete and displays RBAC note for Viewers', async () => {
      server.use(
        http.get(`${API_BASE}/governance/readiness`, () =>
          HttpResponse.json({
            has_connections: true,
            has_snapshots: true,
            has_approver: true,
          }),
        ),
        http.get(`${API_BASE}/connections/overview`, () =>
          HttpResponse.json([
            {
              connection: {
                id: '5a000000-0000-4000-8000-000000000001',
                name: 'sample-clinical-bak',
                kind: 'mssql-bak',
                config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
                secret_id: null,
                created_at: '2026-12-01T00:00:00Z',
                latest_snapshot_id: '5a000000-0000-4000-8000-000000000003',
                is_sample: true,
              },
              snapshots: [
                {
                  id: '5a000000-0000-4000-8000-000000000003',
                  connection_id: '5a000000-0000-4000-8000-000000000001',
                  snapshot_key: 'ClinicalDW_full_20261201.bak',
                  database_name: 'ClinicalDW',
                  discovered_at: '2026-12-01T00:00:00Z',
                  is_sample: true,
                },
              ],
              discovery_jobs: [],
            },
          ]),
        ),
        http.get(`${API_BASE}/connections`, () =>
          HttpResponse.json([
            {
              id: '5a000000-0000-4000-8000-000000000001',
              name: 'sample-clinical-bak',
              kind: 'mssql-bak',
              config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
              secret_id: null,
              created_at: '2026-12-01T00:00:00Z',
              latest_snapshot_id: '5a000000-0000-4000-8000-000000000003',
              is_sample: true,
            },
          ]),
        ),
        http.get(`${API_BASE}/connections/5a000000-0000-4000-8000-000000000001/snapshots`, () =>
          HttpResponse.json([
            {
              id: '5a000000-0000-4000-8000-000000000003',
              connection_id: '5a000000-0000-4000-8000-000000000001',
              snapshot_key: 'ClinicalDW_full_20261201.bak',
              database_name: 'ClinicalDW',
              discovered_at: '2026-12-01T00:00:00Z',
              is_sample: true,
            },
          ]),
        ),
        http.get(`${API_BASE}/sinks`, () =>
          HttpResponse.json([
            {
              id: '5a000000-0000-4000-8000-000000000002',
              name: 'sample-clickhouse-sandbox',
              kind: 'clickhouse',
              object_store_url: null,
              config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
              secret_id: null,
              created_at: '2026-12-01T00:00:00Z',
              is_sample: true,
            },
          ]),
        ),
        http.get(`${API_BASE}/policies`, () =>
          HttpResponse.json([
            {
              id: '00000000-0000-4000-8008-000000000001',
              name: 'clinical-policy',
              description: null,
              latest_approved_version: 1,
              latest_version_state: 'approved',
              created_at: '2026-12-01T00:00:00Z',
            },
          ]),
        ),
        http.get(`${API_BASE}/pipelines`, () =>
          HttpResponse.json([
            {
              id: '00000000-0000-4000-800a-000000000001',
              name: 'clinical-pipeline',
              connection_id: '5a000000-0000-4000-8000-000000000001',
              sink_id: '5a000000-0000-4000-8000-000000000002',
              policy_id: '00000000-0000-4000-8008-000000000001',
              schedule: null,
              enabled: true,
              created_at: '2026-12-01T00:00:00Z',
            },
          ]),
        ),
      );

      renderAppAs('pat.viewer', 'connections');

      const sampleBar = await screen.findByTestId('sample-dataset-bar');
      expect(screen.queryByRole('region', { name: /next step/i })).not.toBeInTheDocument();
      expect(
        within(sampleBar).queryByRole('button', { name: /reload sample dataset/i }),
      ).not.toBeInTheDocument();
      expect(
        within(sampleBar).queryByRole('button', { name: /remove sample data/i }),
      ).not.toBeInTheDocument();
      expect(within(sampleBar).getByText(/load or remove sample data/i)).toBeInTheDocument();
    });

    it('renders a visible and dismissible alert when empty-state Load Sample Dataset fails after Getting Started is dismissed', async () => {
      const user = userEvent.setup();
      server.use(
        http.get(`${API_BASE}/governance/readiness`, () =>
          HttpResponse.json({
            has_connections: false,
            has_snapshots: false,
            has_approver: false,
          }),
        ),
        http.get(`${API_BASE}/connections/overview`, () => HttpResponse.json([])),
        http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
        http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
        http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
        http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
        http.post(`${API_BASE}/onboarding/sample-dataset`, () =>
          HttpResponse.json(
            { error: { code: 'internal', message: 'Sample fixture storage is unavailable.' } },
            { status: 500 },
          ),
        ),
      );

      renderAppAs('riley.operator', 'connections');
      const onboarding = await screen.findByRole('region', { name: /next step/i });
      await user.click(within(onboarding).getByRole('button', { name: /dismiss next step/i }));

      const sourcesSection = screen.getByRole('region', { name: /source connections/i });
      await user.click(
        within(sourcesSection).getByRole('button', { name: /load sample dataset/i }),
      );

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(/sample fixture storage is unavailable/i);

      await user.click(
        within(alert).getByRole('button', { name: /dismiss sample dataset error/i }),
      );
      expect(screen.queryByText(/sample fixture storage is unavailable/i)).not.toBeInTheDocument();
    });

    it('disables row and edit-form Test buttons with an explanatory reason for synthetic sample connectors', async () => {
      const user = userEvent.setup();
      let testRequests = 0;

      server.use(
        http.get(`${API_BASE}/governance/readiness`, () =>
          HttpResponse.json({
            has_connections: true,
            has_snapshots: true,
            has_approver: false,
          }),
        ),
        http.get(`${API_BASE}/connections/overview`, () =>
          HttpResponse.json([
            {
              connection: {
                id: '5a000000-0000-4000-8000-000000000001',
                name: 'sample-clinical-bak',
                kind: 'mssql-bak',
                config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
                secret_id: null,
                created_at: '2026-12-01T00:00:00Z',
                latest_snapshot_id: '5a000000-0000-4000-8000-000000000003',
                is_sample: true,
              },
              snapshots: [
                {
                  id: '5a000000-0000-4000-8000-000000000003',
                  connection_id: '5a000000-0000-4000-8000-000000000001',
                  snapshot_key: 'ClinicalDW_full_20261201.bak',
                  database_name: 'ClinicalDW',
                  discovered_at: '2026-12-01T00:00:00Z',
                  is_sample: true,
                },
              ],
              discovery_jobs: [],
            },
          ]),
        ),
        http.get(`${API_BASE}/connections`, () =>
          HttpResponse.json([
            {
              id: '5a000000-0000-4000-8000-000000000001',
              name: 'sample-clinical-bak',
              kind: 'mssql-bak',
              config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
              secret_id: null,
              created_at: '2026-12-01T00:00:00Z',
              latest_snapshot_id: '5a000000-0000-4000-8000-000000000003',
              is_sample: true,
            },
          ]),
        ),
        http.get(`${API_BASE}/connections/5a000000-0000-4000-8000-000000000001/snapshots`, () =>
          HttpResponse.json([
            {
              id: '5a000000-0000-4000-8000-000000000003',
              connection_id: '5a000000-0000-4000-8000-000000000001',
              snapshot_key: 'ClinicalDW_full_20261201.bak',
              database_name: 'ClinicalDW',
              discovered_at: '2026-12-01T00:00:00Z',
              is_sample: true,
            },
          ]),
        ),
        http.get(`${API_BASE}/sinks`, () =>
          HttpResponse.json([
            {
              id: '5a000000-0000-4000-8000-000000000002',
              name: 'sample-clickhouse-sandbox',
              kind: 'clickhouse',
              object_store_url: null,
              config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
              secret_id: null,
              created_at: '2026-12-01T00:00:00Z',
              is_sample: true,
            },
          ]),
        ),
        http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
        http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
        http.post(`${API_BASE}/connections/:id/test`, () => {
          testRequests += 1;
          return HttpResponse.json({ ok: true });
        }),
        http.post(`${API_BASE}/connections/test`, () => {
          testRequests += 1;
          return HttpResponse.json({ ok: true });
        }),
        http.post(`${API_BASE}/sinks/:id/test`, () => {
          testRequests += 1;
          return HttpResponse.json({ ok: true });
        }),
        http.post(`${API_BASE}/sinks/test`, () => {
          testRequests += 1;
          return HttpResponse.json({ ok: true });
        }),
      );

      renderAppAs('riley.operator', 'connections');
      const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
      const sinksSection = screen.getByRole('region', { name: /target sinks/i });

      await within(sourcesSection).findByText('sample-clinical-bak');
      await within(sinksSection).findByText('sample-clickhouse-sandbox');

      const sourceRowTestBtn = within(sourcesSection).getByRole('button', {
        name: /test sample-clinical-bak/i,
      });
      expect(sourceRowTestBtn).toHaveAttribute('aria-disabled', 'true');
      expect(sourceRowTestBtn).not.toHaveAttribute('title');
      expect(sourceRowTestBtn).toHaveAccessibleDescription(/synthetic sample connectors/i);

      const sinkRowTestBtn = within(sinksSection).getByRole('button', {
        name: /test sample-clickhouse-sandbox/i,
      });
      expect(sinkRowTestBtn).toHaveAttribute('aria-disabled', 'true');
      expect(sinkRowTestBtn).not.toHaveAttribute('title');
      expect(sinkRowTestBtn).toHaveAccessibleDescription(/synthetic sample connectors/i);

      // Open both edit forms and confirm their Test buttons are also disabled with disabledReason.
      await user.click(
        within(sourcesSection).getByRole('button', { name: /edit sample-clinical-bak/i }),
      );
      const sourceEditForm = within(sourcesSection).getByRole('form', {
        name: /edit source connection sample-clinical-bak/i,
      });
      const sourceEditTestBtn = within(sourceEditForm).getByRole('button', {
        name: /test connection/i,
      });
      expect(sourceEditTestBtn).toHaveAttribute('aria-disabled', 'true');
      expect(sourceEditTestBtn).not.toHaveAttribute('title');
      expect(sourceEditTestBtn).toHaveAccessibleDescription(/synthetic sample connectors/i);

      await user.click(
        within(sinksSection).getByRole('button', { name: /edit sample-clickhouse-sandbox/i }),
      );
      const sinkEditForm = within(sinksSection).getByRole('form', {
        name: /edit target sink sample-clickhouse-sandbox/i,
      });
      const sinkEditTestBtn = within(sinkEditForm).getByRole('button', {
        name: /test sink/i,
      });
      expect(sinkEditTestBtn).toHaveAttribute('aria-disabled', 'true');
      expect(sinkEditTestBtn).not.toHaveAttribute('title');
      expect(sinkEditTestBtn).toHaveAccessibleDescription(/synthetic sample connectors/i);

      expect(testRequests).toBe(0);
    });
  });

  it('renders mode-aware PostgreSQL TLS panel across non-disable SSL modes with strict PEM validation and mTLS disclosure', async () => {
    const user = userEvent.setup();
    const validCaPem = '-----BEGIN CERTIFICATE-----\nMAMCAQE=\n-----END CERTIFICATE-----';
    const tlsSecretId = '00000000-0000-4000-8013-000000000777';
    const capturedPayloads: Array<Record<string, unknown>> = [];

    server.use(
      http.get(`${API_BASE}/keys`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8013-000000000001',
            name: 'pg-claims-readonly',
            purpose: 'connection_credential',
            kek_id: 'kek-primary-2026',
            algorithm: 'AES-256-GCM',
            version: 1,
            created_by: '00000000-0000-4000-8001-000000000005',
            created_at: '2026-11-02T09:45:00Z',
            rotated_at: null,
            used_by: [],
          },
          {
            id: tlsSecretId,
            name: 'pg-claims-mtls-client',
            purpose: 'tls_client_cert',
            kek_id: 'kek-primary-2026',
            algorithm: 'AES-256-GCM',
            version: 1,
            created_by: '00000000-0000-4000-8001-000000000005',
            created_at: '2026-11-02T09:46:00Z',
            rotated_at: null,
            used_by: [],
          },
        ]),
      ),
      http.post(`${API_BASE}/connections`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedPayloads.push(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8002-000000000777',
            name: String(body.name),
            kind: String(body.kind),
            config: body.config,
            secret_id: body.secret_id ?? null,
            created_by: '00000000-0000-4000-8001-000000000005',
            created_at: '2026-12-20T09:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /source connections/i });

    await user.click(screen.getByRole('button', { name: /add source/i }));
    const addForm = screen.getByRole('form', { name: /register source connection/i });

    await user.type(within(addForm).getByLabelText(/connection name/i), 'prod-claims-pg');
    await user.selectOptions(within(addForm).getByLabelText(/source kind/i), 'postgres');
    await user.type(within(addForm).getByLabelText(/^host$/i), 'pg.synthetic.example');
    await user.type(within(addForm).getByLabelText(/^database$/i), 'claims');

    // Visible by default on sslmode=require with optional badge and WebPKI roots note.
    expect(within(addForm).getByLabelText(/ca certificate \(pem\)/i)).toBeInTheDocument();
    expect(within(addForm).getByText(/optional for require/i)).toBeInTheDocument();
    expect(within(addForm).getByText(/leave blank to use webpki roots/i)).toBeInTheDocument();

    // Selecting verify-full marks CA Certificate as required.
    await user.selectOptions(within(addForm).getByLabelText(/ssl mode/i), 'verify-full');
    const caTextarea = within(addForm).getByLabelText(/ca certificate \(pem\)/i);
    expect(within(addForm).getByText(/required for verify-full/i)).toBeInTheDocument();

    // Submitting with empty CA PEM shows inline validation error.
    await user.click(within(addForm).getByRole('button', { name: /save source connection/i }));
    expect(
      within(addForm).getByText(/ca certificate \(pem\) is required when ssl mode is verify-full/i),
    ).toBeInTheDocument();

    // Rejects empty PEM blocks via hasPemCertificateBlock.
    await user.type(caTextarea, '-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----');
    await user.click(within(addForm).getByRole('button', { name: /save source connection/i }));
    expect(
      within(addForm).getByText(/ca certificate must contain at least one pem certificate block/i),
    ).toBeInTheDocument();

    // Rejects reversed PEM blocks via hasPemCertificateBlock.
    await user.clear(caTextarea);
    await user.type(caTextarea, '-----END CERTIFICATE-----\nMAMCAQE=\n-----BEGIN CERTIFICATE-----');
    await user.click(within(addForm).getByRole('button', { name: /save source connection/i }));
    expect(
      within(addForm).getByText(/ca certificate must contain at least one pem certificate block/i),
    ).toBeInTheDocument();

    // Rejects PRIVATE KEY blocks (ADR 0008).
    await user.clear(caTextarea);
    await user.type(caTextarea, '-----BEGIN PRIVATE KEY-----\nMAMCAQE=\n-----END PRIVATE KEY-----');
    await user.click(within(addForm).getByRole('button', { name: /save source connection/i }));
    expect(
      within(addForm).getByText(/ca certificate must not contain a private key/i),
    ).toBeInTheDocument();
    expect(capturedPayloads).toHaveLength(0);

    // Switching to disable hides the TLS panel and shows an inline warning because CA text is present.
    await user.selectOptions(within(addForm).getByLabelText(/ssl mode/i), 'disable');
    expect(within(addForm).queryByLabelText(/ca certificate \(pem\)/i)).not.toBeInTheDocument();
    expect(within(addForm).getByRole('alert')).toHaveTextContent(
      /tls is disabled.*saving with disable will omit/i,
    );

    // Switch to verify-ca, enter valid PEM, expand mTLS disclosure, select tls_client_cert secret, and save.
    await user.selectOptions(within(addForm).getByLabelText(/ssl mode/i), 'verify-ca');
    const caTextarea2 = within(addForm).getByLabelText(/ca certificate \(pem\)/i);
    await user.clear(caTextarea2);
    await user.type(caTextarea2, validCaPem);

    const mtlsToggle = within(addForm).getByRole('button', {
      name: /client authentication \(mtls, optional\)/i,
    });
    expect(mtlsToggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(mtlsToggle);
    expect(mtlsToggle).toHaveAttribute('aria-expanded', 'true');

    const tlsSecretSelect = within(addForm).getByLabelText(/tls client certificate secret/i);
    await user.selectOptions(tlsSecretSelect, tlsSecretId);
    expect(
      within(addForm).getByText(/valid tls_client_cert secret — preserved on save/i),
    ).toBeInTheDocument();

    await user.click(within(addForm).getByRole('button', { name: /save source connection/i }));

    await waitFor(() => {
      expect(capturedPayloads).toHaveLength(1);
    });
    expect(capturedPayloads[0]?.config).toEqual({
      host: 'pg.synthetic.example',
      port: 5432,
      database: 'claims',
      sslmode: 'verify-ca',
      ca_certificate: validCaPem,
      tls_client_secret_id: tlsSecretId,
    });
  });

  it('preserves ca_certificate and tls_client_secret_id when editing a PostgreSQL connection under sslmode=require', async () => {
    const user = userEvent.setup();
    const validCaPem = '-----BEGIN CERTIFICATE-----\nMAMCAQE=\n-----END CERTIFICATE-----';
    const tlsSecretId = '00000000-0000-4000-8013-000000000780';
    const connId = '00000000-0000-4000-8002-000000000780';
    const capturedUpdates: Array<Record<string, unknown>> = [];

    server.use(
      http.get(`${API_BASE}/keys`, () =>
        HttpResponse.json([
          {
            id: tlsSecretId,
            name: 'pg-mtls-client',
            purpose: 'tls_client_cert',
            kek_id: 'kek-primary-2026',
            algorithm: 'AES-256-GCM',
            version: 2,
            created_by: '00000000-0000-4000-8001-000000000005',
            created_at: '2026-11-02T09:46:00Z',
            rotated_at: null,
            used_by: [],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'prod-claims-pg-require',
              kind: 'postgres',
              config: {
                host: 'pg.synthetic.example',
                port: 5432,
                database: 'claims',
                sslmode: 'require',
                ca_certificate: validCaPem,
                tls_client_secret_id: tlsSecretId,
              },
              secret_id: null,
              created_at: '2026-12-01T00:00:00Z',
            },
            snapshots: [],
            discovery_jobs: [],
          },
        ]),
      ),
      http.patch(`${API_BASE}/connections/${connId}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedUpdates.push(body);
        return HttpResponse.json({
          id: connId,
          name: String(body.name),
          kind: String(body.kind),
          config: body.config,
          secret_id: body.secret_id ?? null,
          created_by: '00000000-0000-4000-8001-000000000005',
          created_at: '2026-12-01T00:00:00Z',
        });
      }),
    );

    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: 'prod-claims-pg-require' });

    await user.click(screen.getByRole('button', { name: /^edit prod-claims-pg-require$/i }));
    const editForm = screen.getByRole('form', {
      name: /edit source connection prod-claims-pg-require/i,
    });

    // TLS panel is visible for require, marked optional, and mTLS is auto-expanded with the secret selected.
    expect(within(editForm).getByText(/optional for require/i)).toBeInTheDocument();
    expect(within(editForm).getByLabelText(/ca certificate \(pem\)/i)).toHaveValue(validCaPem);
    const mtlsToggle = within(editForm).getByRole('button', {
      name: /client authentication \(mtls, optional\)/i,
    });
    expect(mtlsToggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(editForm).getByLabelText(/tls client certificate secret/i)).toHaveValue(
      tlsSecretId,
    );
    expect(
      within(editForm).getByText(
        /valid tls_client_cert secret — preserved on save for sslmode=require/i,
      ),
    ).toBeInTheDocument();

    // Update port and save -> both ca_certificate and tls_client_secret_id are preserved.
    const portInput = within(editForm).getByLabelText(/^port$/i);
    await user.clear(portInput);
    await user.type(portInput, '5433');
    await user.click(within(editForm).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(capturedUpdates).toHaveLength(1);
    });
    expect(capturedUpdates[0]?.config).toEqual({
      host: 'pg.synthetic.example',
      port: 5433,
      database: 'claims',
      sslmode: 'require',
      ca_certificate: validCaPem,
      tls_client_secret_id: tlsSecretId,
    });
  });

  it('blocks submit for disallowed mTLS secret purposes and allows collapsing/expanding after selecting a valid secret', async () => {
    const user = userEvent.setup();
    const validCaPem = '-----BEGIN CERTIFICATE-----\nMAMCAQE=\n-----END CERTIFICATE-----';
    const tlsSecretId = '00000000-0000-4000-8013-000000000778';
    const backupCertSecretId = '00000000-0000-4000-8013-000000000779';
    const connId = '00000000-0000-4000-8002-000000000778';
    let updateRequests = 0;

    server.use(
      http.get(`${API_BASE}/keys`, () =>
        HttpResponse.json([
          {
            id: tlsSecretId,
            name: 'pg-claims-mtls-client',
            purpose: 'tls_client_cert',
            kek_id: 'kek-primary-2026',
            algorithm: 'AES-256-GCM',
            version: 2,
            created_by: '00000000-0000-4000-8001-000000000005',
            created_at: '2026-11-02T09:46:00Z',
            rotated_at: null,
            used_by: [],
          },
          {
            id: backupCertSecretId,
            name: 'prod-backup-key',
            purpose: 'backup_cert',
            kek_id: 'kek-primary-2026',
            algorithm: 'AES-256-GCM',
            version: 1,
            created_by: '00000000-0000-4000-8001-000000000005',
            created_at: '2026-11-02T09:47:00Z',
            rotated_at: null,
            used_by: [],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'prod-claims-pg-mtls',
              kind: 'postgres',
              config: {
                host: 'pg.synthetic.example',
                port: 5432,
                database: 'claims',
                sslmode: 'verify-full',
                ca_certificate: validCaPem,
                tls_client_secret_id: backupCertSecretId,
              },
              secret_id: null,
              created_at: '2026-12-01T00:00:00Z',
            },
            snapshots: [],
            discovery_jobs: [],
          },
        ]),
      ),
      http.patch(`${API_BASE}/connections/${connId}`, () => {
        updateRequests += 1;
        return HttpResponse.json({ id: connId }, { status: 200 });
      }),
    );

    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: 'prod-claims-pg-mtls' });

    // Open Edit for the connection bound to a disallowed backup_cert secret.
    await user.click(screen.getByRole('button', { name: /^edit prod-claims-pg-mtls$/i }));
    const editForm = screen.getByRole('form', {
      name: /edit source connection prod-claims-pg-mtls/i,
    });

    const mtlsToggle = within(editForm).getByRole('button', {
      name: /client authentication \(mtls, optional\)/i,
    });
    // Auto-expanded and shows the inline amber warning banner naming the secret and its purpose.
    expect(mtlsToggle).toHaveAttribute('aria-expanded', 'true');
    const warningAlert = within(editForm).getByRole('alert');
    expect(warningAlert).toHaveTextContent(
      /selected key prod-backup-key has purpose backup \/ tde certificate and cannot be used for postgresql mtls/i,
    );

    // Attempting to save with the disallowed secret blocks submission with an inline field error.
    await user.click(within(editForm).getByRole('button', { name: /save changes/i }));
    expect(updateRequests).toBe(0);
    expect(within(editForm).getByLabelText(/tls client certificate secret/i)).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    expect(
      within(editForm).getByText(
        /selected key prod-backup-key has purpose backup_cert and cannot be used for postgresql mtls/i,
      ),
    ).toBeInTheDocument();

    // Switch to a valid tls_client_cert secret -> warning clears, and accordion can be collapsed and re-expanded.
    const tlsSecretSelect = within(editForm).getByLabelText(/tls client certificate secret/i);
    await user.selectOptions(tlsSecretSelect, tlsSecretId);
    expect(within(editForm).queryByRole('alert')).not.toBeInTheDocument();

    await user.click(mtlsToggle);
    expect(mtlsToggle).toHaveAttribute('aria-expanded', 'false');
    expect(
      within(editForm).queryByLabelText(/tls client certificate secret/i),
    ).not.toBeInTheDocument();
    // Collapsed header still displays the selected secret name.
    expect(within(mtlsToggle).getByText('pg-claims-mtls-client')).toBeInTheDocument();

    await user.click(mtlsToggle);
    expect(mtlsToggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(editForm).getByLabelText(/tls client certificate secret/i)).toHaveValue(
      tlsSecretId,
    );
  });

  it('attributes scheduler-initiated discovery jobs to System scheduler in DiscoveryStatusStrip', async () => {
    const connId = '00000000-0000-4000-8002-000000000960';
    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'prod-billing-mssql',
              kind: 'mssql-bak',
              config: { bucket: 's3://synthetic-backups/billing.bak' },
              secret_id: null,
              created_at: '2026-12-01T00:00:00Z',
            },
            snapshots: [],
            discovery_jobs: [
              {
                id: '00000000-0000-4000-8009-000000000961',
                connection_id: connId,
                status: 'pending',
                trigger_source: 'scheduler',
                requested_by: null,
                lease_owner: null,
                lease_expires_at: null,
                snapshot_id: null,
                tables_discovered: 0,
                suggestions_registered: 0,
                error_detail: null,
                created_at: new Date().toISOString(),
                started_at: null,
                finished_at: null,
              },
            ],
          },
        ]),
      ),
    );

    renderAppAs('riley.operator', 'connections');

    expect(await screen.findByTestId('discovery-trigger-source')).toHaveTextContent(
      'System scheduler',
    );
    expect(
      screen.getByText(/discovery scan queued — waiting for an active unbak-worker…/i),
    ).toBeInTheDocument();
  });

  describe('guided SSH tunnel setup', () => {
    it('shows upfront ssh-keyscan helper command with copy button, omits internal jargon, and defaults inline CreateSecretDialog to Bastion Password mode', async () => {
      const user = userEvent.setup();
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
      });

      renderAppAs('casey.admin', 'connections');
      const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
      await within(sourcesSection).findByText('claims-postgres');

      await user.click(within(sourcesSection).getByRole('button', { name: /add source/i }));
      const addForm = within(sourcesSection).getByRole('form', {
        name: /register source connection/i,
      });

      await user.selectOptions(within(addForm).getByLabelText(/source kind/i), 'postgres');
      await user.selectOptions(within(addForm).getByLabelText(/ssh tunnel method/i), 'password');

      // Upfront ssh-keyscan command updates dynamically with entered host and port before submission.
      const hostInput = within(addForm).getByLabelText(/tunnel host/i);
      const portInput = within(addForm).getByLabelText(/tunnel port/i);
      await user.click(hostInput);
      await user.paste('bastion.prod.example.com');
      await user.clear(portInput);
      await user.paste('2222');

      const expectedCommand = 'ssh-keyscan -p 2222 bastion.prod.example.com | ssh-keygen -lf -';
      expect(within(addForm).getByText(expectedCommand)).toBeInTheDocument();

      // Copy button writes the dynamic ssh-keyscan command to the clipboard.
      await user.click(within(addForm).getByRole('button', { name: /copy ssh-keyscan command/i }));
      expect(writeText).toHaveBeenCalledWith(expectedCommand);

      // SSH tunnel helper text omits internal ADR 0008 and unbak-worker jargon.
      const sshSection = within(addForm)
        .getByLabelText(/ssh tunnel method/i)
        .closest('div.rounded-lg');
      expect(sshSection).not.toBeNull();
      expect(sshSection).not.toHaveTextContent(/ADR 0008/i);
      expect(sshSection).not.toHaveTextContent(/unbak-worker/i);

      // Clicking + New Secret inside SSH Tunnel opens CreateSecretDialog defaulting to Bastion Password mode.
      const newSecretBtns = within(addForm).getAllByRole('button', { name: /\+ new secret/i });
      await user.click(newSecretBtns[0]!);
      const secretDialog = await screen.findByRole('dialog');
      expect(
        within(secretDialog).getByRole('button', { name: /bastion password/i }),
      ).toHaveAttribute('aria-pressed', 'true');
      expect(
        within(secretDialog).getByLabelText(/bastion password \(write-only\)/i),
      ).toHaveAttribute('type', 'password');
    });

    it('pre-selects matching connection credential format in inline CreateSecretDialog for s3://, az://, postgres, and clickhouse', async () => {
      const user = userEvent.setup();
      renderAppAs('casey.admin', 'connections');

      const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
      await within(sourcesSection).findByText('claims-postgres');

      await user.click(within(sourcesSection).getByRole('button', { name: /add source/i }));
      const addSourceForm = within(sourcesSection).getByRole('form', {
        name: /register source connection/i,
      });

      // 1. mssql-bak with s3:// URI -> AWS / S3 Access Keys
      const uriInput = within(addSourceForm).getByLabelText(/backup uri/i);
      await user.clear(uriInput);
      await user.paste('s3://clinical-backups/prod/');
      await user.click(within(addSourceForm).getByRole('button', { name: /\+ new secret/i }));
      let dialog = await screen.findByRole('dialog');
      expect(
        within(dialog).getByRole('button', { name: /aws \/ s3 access keys/i }),
      ).toHaveAttribute('aria-pressed', 'true');
      await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));

      // 2. mssql-bak with az:// URI -> Azure Blob SAS / Token
      await user.clear(uriInput);
      await user.paste('az://clinical-container/backups/');
      await user.click(within(addSourceForm).getByRole('button', { name: /\+ new secret/i }));
      dialog = await screen.findByRole('dialog');
      expect(
        within(dialog).getByRole('button', { name: /azure blob sas \/ token/i }),
      ).toHaveAttribute('aria-pressed', 'true');
      await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));

      // 3. postgres source (add) -> Database Credentials with PostgreSQL username guidance
      await user.selectOptions(within(addSourceForm).getByLabelText(/source kind/i), 'postgres');
      await user.click(within(addSourceForm).getByRole('button', { name: /\+ new secret/i }));
      dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByRole('button', { name: /database credentials/i })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(within(dialog).getByLabelText(/username \(optional\)/i)).toHaveAttribute(
        'placeholder',
        'e.g. unbak_ro',
      );
      expect(within(dialog).getByText('Leave blank to default to postgres.')).toBeInTheDocument();
      await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));

      // 4. clickhouse sink (add) -> Database Credentials with ClickHouse username guidance
      const sinksSection = await screen.findByRole('region', { name: /target sinks/i });
      await user.click(within(sinksSection).getByRole('button', { name: /add sink/i }));
      const addSinkForm = within(sinksSection).getByRole('form', {
        name: /register target sink/i,
      });
      await user.click(within(addSinkForm).getByRole('button', { name: /\+ new secret/i }));
      dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByRole('button', { name: /database credentials/i })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(within(dialog).getByLabelText(/username \(optional\)/i)).toHaveAttribute(
        'placeholder',
        'e.g. unbak_writer',
      );
      expect(
        within(dialog).getByText('Leave blank to use the ClickHouse default user.'),
      ).toBeInTheDocument();
      expect(dialog.textContent).not.toMatch(/postgres|unbak_reader/i);
    });

    it('passes active connectorKind from edit PostgreSQL source and edit ClickHouse sink forms to inline CreateSecretDialog', async () => {
      const user = userEvent.setup();
      renderAppAs('casey.admin', 'connections');

      const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
      await within(sourcesSection).findByText('claims-postgres');
      const sinksSection = await screen.findByRole('region', { name: /target sinks/i });
      await within(sinksSection).findByText('clickhouse-lower-env');

      // 1. postgres source (edit) -> Database Credentials with PostgreSQL username guidance
      await user.click(
        within(sourcesSection).getByRole('button', { name: /^edit claims-postgres$/i }),
      );
      const editSourceForm = within(sourcesSection).getByRole('form', {
        name: /edit source connection claims-postgres/i,
      });
      await user.click(within(editSourceForm).getByRole('button', { name: /\+ new secret/i }));
      let dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByLabelText(/username \(optional\)/i)).toHaveAttribute(
        'placeholder',
        'e.g. unbak_ro',
      );
      expect(within(dialog).getByText('Leave blank to default to postgres.')).toBeInTheDocument();
      await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));

      // 2. clickhouse sink (edit) -> Database Credentials with ClickHouse username guidance
      await user.click(
        within(sinksSection).getByRole('button', { name: /^edit clickhouse-lower-env$/i }),
      );
      const editSinkForm = within(sinksSection).getByRole('form', {
        name: /edit target sink clickhouse-lower-env/i,
      });
      await user.click(within(editSinkForm).getByRole('button', { name: /\+ new secret/i }));
      dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByLabelText(/username \(optional\)/i)).toHaveAttribute(
        'placeholder',
        'e.g. unbak_writer',
      );
      expect(
        within(dialog).getByText('Leave blank to use the ClickHouse default user.'),
      ).toBeInTheDocument();
      expect(dialog.textContent).not.toMatch(/postgres|unbak_reader/i);
    });

    it('restores keyboard focus after sample dataset actions without stealing focus from Getting Started', async () => {
      const user = userEvent.setup();
      let seeded = false;
      const sampleConnection = {
        id: '5a000000-0000-4000-8000-000000000001',
        name: 'sample-clinical-bak',
        kind: 'mssql-bak',
        config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        latest_snapshot_id: '5a000000-0000-4000-8000-000000000003',
        is_sample: true,
      };
      const sampleSnapshot = {
        id: '5a000000-0000-4000-8000-000000000003',
        connection_id: sampleConnection.id,
        snapshot_key: 'ClinicalDW_full_20261201.bak',
        database_name: 'ClinicalDW',
        discovered_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };
      const sampleSink = {
        id: '5a000000-0000-4000-8000-000000000002',
        name: 'sample-clickhouse-sandbox',
        kind: 'clickhouse',
        object_store_url: null,
        config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };

      server.use(
        http.get(`${API_BASE}/governance/readiness`, () =>
          HttpResponse.json({
            has_connections: seeded,
            has_snapshots: seeded,
            has_approver: false,
          }),
        ),
        http.get(`${API_BASE}/connections/overview`, () =>
          HttpResponse.json(
            seeded
              ? [
                  {
                    connection: sampleConnection,
                    snapshots: [sampleSnapshot],
                    discovery_jobs: [],
                  },
                ]
              : [],
          ),
        ),
        http.get(`${API_BASE}/connections`, () =>
          HttpResponse.json(seeded ? [sampleConnection] : []),
        ),
        http.get(`${API_BASE}/connections/${sampleConnection.id}/snapshots`, () =>
          HttpResponse.json(seeded ? [sampleSnapshot] : []),
        ),
        http.get(`${API_BASE}/sinks`, () => HttpResponse.json(seeded ? [sampleSink] : [])),
        http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
        http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
        http.post(`${API_BASE}/onboarding/sample-dataset`, () => {
          seeded = true;
          return HttpResponse.json({
            created: true,
            connection: sampleConnection,
            sink: sampleSink,
            snapshot: sampleSnapshot,
            tables_count: 4,
            suggestions_count: 5,
          });
        }),
        http.delete(`${API_BASE}/onboarding/sample-dataset`, () => {
          seeded = false;
          return HttpResponse.json({
            deleted: true,
            connections_deleted: 1,
            sinks_deleted: 1,
            snapshots_deleted: 1,
          });
        }),
      );

      renderAppAs('riley.operator', 'connections');
      const onboarding = await screen.findByRole('region', { name: /next step/i });
      const sourcesSection = screen.getByRole('region', { name: /source connections/i });
      const sourcesHeading = screen.getByRole('heading', {
        level: 2,
        name: /source connections/i,
      });

      // 1. Load Sample Dataset from Source Connections EmptyState via Enter moves focus to #connections-heading.
      const emptyStateLoadBtn = within(sourcesSection).getByRole('button', {
        name: /load sample dataset/i,
      });
      emptyStateLoadBtn.focus();
      await user.keyboard('{Enter}');

      expect(await within(sourcesSection).findByText('sample-clinical-bak')).toBeInTheDocument();
      await waitFor(() => {
        expect(document.activeElement).not.toBe(document.body);
        expect(sourcesHeading).toHaveFocus();
      });

      // 2. Remove Sample Data from Getting Started via Space opens confirmation dialog and confirming moves focus to Load Sample Dataset in Getting Started.
      const removeBtn = within(onboarding).getByRole('button', { name: /remove sample data/i });
      removeBtn.focus();
      await user.keyboard(' ');

      const removeDialog = await screen.findByTestId('remove-sample-dataset-dialog');
      await user.click(within(removeDialog).getByRole('button', { name: /remove sample data/i }));

      await waitFor(() => {
        expect(within(sourcesSection).queryByText('sample-clinical-bak')).not.toBeInTheDocument();
      });
      const gettingStartedLoadBtn = within(onboarding).getByRole('button', {
        name: /load sample dataset/i,
      });
      await waitFor(() => {
        expect(document.activeElement).not.toBe(document.body);
        expect(gettingStartedLoadBtn).toHaveFocus();
      });

      // 3. Load Sample Dataset from Getting Started via Enter stays mounted and does not jump to #connections-heading.
      gettingStartedLoadBtn.focus();
      await user.keyboard('{Enter}');

      expect(await within(sourcesSection).findByText('sample-clinical-bak')).toBeInTheDocument();
      const reloadBtn = await within(onboarding).findByRole('button', {
        name: /reload sample dataset/i,
      });
      await waitFor(() => {
        expect(sourcesHeading).not.toHaveFocus();
        expect(reloadBtn).toHaveFocus();
      });
    });

    it('lists dependent policies and pipelines in the confirmation modal, cancels cleanly, and invokes cascade deletion on confirmation', async () => {
      const user = userEvent.setup();
      let seeded = true;
      const deleteRequests: (string | null)[] = [];

      const sampleConnId = '5a000000-0000-4000-8000-000000000001';
      const sampleSinkId = '5a000000-0000-4000-8000-000000000002';
      const sampleSnapId = '5a000000-0000-4000-8000-000000000003';
      const sampleConnection = {
        id: sampleConnId,
        name: 'sample-clinical-bak',
        kind: 'mssql-bak',
        config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        latest_snapshot_id: sampleSnapId,
        is_sample: true,
      };
      const sampleSink = {
        id: sampleSinkId,
        name: 'sample-clickhouse-sandbox',
        kind: 'clickhouse',
        object_store_url: null,
        config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };
      const sampleSnapshot = {
        id: sampleSnapId,
        connection_id: sampleConnId,
        snapshot_key: 'ClinicalDW_full_20261201.bak',
        database_name: 'ClinicalDW',
        discovered_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };
      const dependentPolicy = {
        id: 'pol-sample-1',
        name: 'clinical-pii-masking',
        description: 'Sample masking policy',
        connection_id: sampleConnId,
        sink_id: sampleSinkId,
        environment: 'lower-env',
        target_mode: 'lake',
        latest_approved_version: 1,
        latest_version_state: 'approved',
        created_by: 'u-admin',
        created_at: '2026-12-01T00:00:00Z',
        archived_at: null,
        archived_by: null,
      };
      const dependentPipeline = {
        id: 'pipe-sample-1',
        name: 'clinical-sandbox-sync',
        connection_id: sampleConnId,
        sink_id: sampleSinkId,
        policy_id: dependentPolicy.id,
        policy_version: 1,
        target_mode: 'lake',
        drift_policy: 'block_breaking',
        pre_run_freshness_check_enabled: false,
        pre_run_freshness_limit_secs: 3600,
        schedule_cron: null,
        schedule_timezone: 'UTC',
        schedule_enabled: false,
        next_run_at: null,
        last_scheduled_at: null,
        consecutive_failures: 0,
        created_by: 'u-admin',
        created_at: '2026-12-01T00:00:00Z',
      };

      server.use(
        http.get(`${API_BASE}/governance/readiness`, () =>
          HttpResponse.json({
            has_connections: seeded,
            has_snapshots: seeded,
            has_approver: true,
          }),
        ),
        http.get(`${API_BASE}/connections/overview`, () =>
          HttpResponse.json(
            seeded
              ? [
                  {
                    connection: sampleConnection,
                    snapshots: [sampleSnapshot],
                    discovery_jobs: [],
                  },
                ]
              : [],
          ),
        ),
        http.get(`${API_BASE}/connections`, () =>
          HttpResponse.json(seeded ? [sampleConnection] : []),
        ),
        http.get(`${API_BASE}/connections/${sampleConnId}/snapshots`, () =>
          HttpResponse.json(seeded ? [sampleSnapshot] : []),
        ),
        http.get(`${API_BASE}/sinks`, () => HttpResponse.json(seeded ? [sampleSink] : [])),
        http.get(`${API_BASE}/policies`, () => HttpResponse.json(seeded ? [dependentPolicy] : [])),
        http.get(`${API_BASE}/pipelines`, () =>
          HttpResponse.json(seeded ? [dependentPipeline] : []),
        ),
        http.delete(`${API_BASE}/onboarding/sample-dataset`, ({ request }) => {
          const cascade = new URL(request.url).searchParams.get('cascade');
          deleteRequests.push(cascade);
          seeded = false;
          return HttpResponse.json({
            deleted: true,
            connections_deleted: 1,
            sinks_deleted: 1,
            snapshots_deleted: 1,
            suggestions_deleted: 5,
            policies_deleted: 1,
            pipelines_deleted: 1,
          });
        }),
      );

      renderAppAs('casey.admin', 'connections');
      const sampleBar = await screen.findByTestId('sample-dataset-bar');
      await user.click(within(sampleBar).getByRole('button', { name: /remove sample data/i }));

      const dialog = await screen.findByTestId('remove-sample-dataset-dialog');
      expect(dialog).toHaveTextContent(/remove sample dataset and dependents/i);
      expect(dialog).toHaveTextContent(/1 policy and 1 pipeline still reference/i);
      expect(dialog).toHaveTextContent(
        /sample-clinical-bak, sample-clickhouse-sandbox, 1 snapshot/i,
      );
      expect(dialog).toHaveTextContent(
        /clinical-pii-masking \(Policy\), clinical-sandbox-sync \(Pipeline\)/i,
      );

      // Canceling closes the dialog without invoking DELETE.
      await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
      await waitFor(() => {
        expect(screen.queryByTestId('remove-sample-dataset-dialog')).not.toBeInTheDocument();
      });
      expect(deleteRequests).toEqual([]);

      // Re-open and confirm cascading removal.
      await user.click(within(sampleBar).getByRole('button', { name: /remove sample data/i }));
      const dialog2 = await screen.findByTestId('remove-sample-dataset-dialog');
      await user.click(
        within(dialog2).getByRole('button', { name: /remove sample data & dependents/i }),
      );

      await waitFor(() => {
        expect(screen.queryByTestId('remove-sample-dataset-dialog')).not.toBeInTheDocument();
      });
      expect(deleteRequests).toEqual(['true']);
      await waitFor(() => {
        expect(screen.queryByTestId('sample-dataset-bar')).not.toBeInTheDocument();
      });
    });

    it('displays server 409 Conflict errors inside the remove sample dataset modal without closing it', async () => {
      const user = userEvent.setup();
      const sampleConnId = '5a000000-0000-4000-8000-000000000001';
      const sampleSinkId = '5a000000-0000-4000-8000-000000000002';
      const sampleSnapId = '5a000000-0000-4000-8000-000000000003';
      const sampleConnection = {
        id: sampleConnId,
        name: 'sample-clinical-bak',
        kind: 'mssql-bak',
        config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        latest_snapshot_id: sampleSnapId,
        is_sample: true,
      };
      const sampleSink = {
        id: sampleSinkId,
        name: 'sample-clickhouse-sandbox',
        kind: 'clickhouse',
        object_store_url: null,
        config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };
      const sampleSnapshot = {
        id: sampleSnapId,
        connection_id: sampleConnId,
        snapshot_key: 'ClinicalDW_full_20261201.bak',
        database_name: 'ClinicalDW',
        discovered_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };

      server.use(
        http.get(`${API_BASE}/governance/readiness`, () =>
          HttpResponse.json({
            has_connections: true,
            has_snapshots: true,
            has_approver: true,
          }),
        ),
        http.get(`${API_BASE}/connections/overview`, () =>
          HttpResponse.json([
            {
              connection: sampleConnection,
              snapshots: [sampleSnapshot],
              discovery_jobs: [],
            },
          ]),
        ),
        http.get(`${API_BASE}/connections`, () => HttpResponse.json([sampleConnection])),
        http.get(`${API_BASE}/connections/${sampleConnId}/snapshots`, () =>
          HttpResponse.json([sampleSnapshot]),
        ),
        http.get(`${API_BASE}/sinks`, () => HttpResponse.json([sampleSink])),
        http.get(`${API_BASE}/policies`, () =>
          HttpResponse.json([
            {
              id: 'pol-sample-1',
              name: 'clinical-pii-masking',
              description: 'Sample masking policy',
              connection_id: sampleConnId,
              sink_id: sampleSinkId,
              environment: 'lower-env',
              target_mode: 'lake',
              latest_approved_version: 1,
              latest_version_state: 'approved',
              created_by: 'u-admin',
              created_at: '2026-12-01T00:00:00Z',
              archived_at: null,
              archived_by: null,
            },
          ]),
        ),
        http.get(`${API_BASE}/pipelines`, () =>
          HttpResponse.json([
            {
              id: 'pipe-sample-1',
              name: 'clinical-sandbox-sync',
              connection_id: sampleConnId,
              sink_id: sampleSinkId,
              policy_id: 'pol-sample-1',
              policy_version: 1,
              target_mode: 'lake',
              drift_policy: 'block_breaking',
              pre_run_freshness_check_enabled: false,
              pre_run_freshness_limit_secs: 3600,
              schedule_cron: null,
              schedule_timezone: 'UTC',
              schedule_enabled: false,
              next_run_at: null,
              last_scheduled_at: null,
              consecutive_failures: 0,
              created_by: 'u-admin',
              created_at: '2026-12-01T00:00:00Z',
            },
          ]),
        ),
        http.delete(`${API_BASE}/onboarding/sample-dataset`, () =>
          HttpResponse.json(
            {
              error: {
                code: 'conflict',
                message:
                  'cannot remove sample dataset while pipeline `clinical-sandbox-sync` has active run `run-123` (running)',
              },
            },
            { status: 409 },
          ),
        ),
      );

      renderAppAs('casey.admin', 'connections');
      const sampleBar = await screen.findByTestId('sample-dataset-bar');
      await user.click(within(sampleBar).getByRole('button', { name: /remove sample data/i }));

      const dialog = await screen.findByTestId('remove-sample-dataset-dialog');
      await user.click(
        within(dialog).getByRole('button', { name: /remove sample data & dependents/i }),
      );

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        /clinical-sandbox-sync.*run-123/i,
      );
      expect(screen.getByTestId('remove-sample-dataset-dialog')).toBeInTheDocument();
    });

    it('queries archived policies with include_archived=true, labels them Archived Policy, and removes with cascade=true while keeping onboarding based on active policies', async () => {
      const user = userEvent.setup();
      let seeded = true;
      const deleteRequests: (string | null)[] = [];
      const policyIncludeArchivedQueries: (string | null)[] = [];

      const sampleConnId = '5a000000-0000-4000-8000-000000000001';
      const sampleSinkId = '5a000000-0000-4000-8000-000000000002';
      const sampleSnapId = '5a000000-0000-4000-8000-000000000003';
      const sampleConnection = {
        id: sampleConnId,
        name: 'sample-clinical-bak',
        kind: 'mssql-bak',
        config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        latest_snapshot_id: sampleSnapId,
        is_sample: true,
      };
      const sampleSink = {
        id: sampleSinkId,
        name: 'sample-clickhouse-sandbox',
        kind: 'clickhouse',
        object_store_url: null,
        config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };
      const sampleSnapshot = {
        id: sampleSnapId,
        connection_id: sampleConnId,
        snapshot_key: 'ClinicalDW_full_20261201.bak',
        database_name: 'ClinicalDW',
        discovered_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };
      const archivedPolicy = {
        id: 'pol-sample-archived-1',
        name: 'HIPAA Clinical Masking',
        description: 'Archived sample masking policy',
        connection_id: sampleConnId,
        sink_id: sampleSinkId,
        environment: 'lower-env',
        target_mode: 'lake',
        created_by: 'u-admin',
        created_at: '2026-12-01T00:00:00Z',
        archived_at: '2026-12-05T12:00:00Z',
        archived_by: 'u-admin',
      };

      server.use(
        http.get(`${API_BASE}/governance/readiness`, () =>
          HttpResponse.json({
            has_connections: seeded,
            has_snapshots: seeded,
            has_approver: true,
          }),
        ),
        http.get(`${API_BASE}/connections/overview`, () =>
          HttpResponse.json(
            seeded
              ? [
                  {
                    connection: sampleConnection,
                    snapshots: [sampleSnapshot],
                    discovery_jobs: [],
                  },
                ]
              : [],
          ),
        ),
        http.get(`${API_BASE}/connections`, () =>
          HttpResponse.json(seeded ? [sampleConnection] : []),
        ),
        http.get(`${API_BASE}/connections/${sampleConnId}/snapshots`, () =>
          HttpResponse.json(seeded ? [sampleSnapshot] : []),
        ),
        http.get(`${API_BASE}/sinks`, () => HttpResponse.json(seeded ? [sampleSink] : [])),
        http.get(`${API_BASE}/policies`, ({ request }) => {
          const includeArchived = new URL(request.url).searchParams.get('include_archived');
          policyIncludeArchivedQueries.push(includeArchived);
          if (!seeded) return HttpResponse.json([]);
          return HttpResponse.json(includeArchived === 'true' ? [archivedPolicy] : []);
        }),
        http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
        http.delete(`${API_BASE}/onboarding/sample-dataset`, ({ request }) => {
          const cascade = new URL(request.url).searchParams.get('cascade');
          deleteRequests.push(cascade);
          seeded = false;
          return HttpResponse.json({
            deleted: true,
            connections_deleted: 1,
            sinks_deleted: 1,
            snapshots_deleted: 1,
            suggestions_deleted: 5,
            policies_deleted: 1,
            pipelines_deleted: 0,
          });
        }),
      );

      renderAppAs('casey.admin', 'connections');
      // Onboarding remains visible because archived policies do not complete downstream governance stages.
      const onboarding = await screen.findByRole('region', { name: /next step/i });
      expect(screen.queryByText(/of 5 complete/i)).not.toBeInTheDocument();

      await user.click(within(onboarding).getByRole('button', { name: /remove sample data/i }));
      const dialog = await screen.findByTestId('remove-sample-dataset-dialog');

      await waitFor(() => {
        expect(policyIncludeArchivedQueries).toContain('true');
        expect(dialog).toHaveTextContent(/HIPAA Clinical Masking/);
        expect(dialog).toHaveTextContent(/Archived Policy/);
      });
      expect(dialog).toHaveTextContent(/remove sample dataset and dependents/i);

      await user.click(
        within(dialog).getByRole('button', { name: /remove sample data & dependents/i }),
      );

      await waitFor(() => {
        expect(screen.queryByTestId('remove-sample-dataset-dialog')).not.toBeInTheDocument();
      });
      expect(deleteRequests).toEqual(['true']);
    });

    it('disables confirmation and shows an inline loading message while dependent queries are loading', async () => {
      const user = userEvent.setup();
      let resolveArchivedPolicies!: () => void;
      const archivedPoliciesGate = new Promise<void>((resolve) => {
        resolveArchivedPolicies = resolve;
      });

      const sampleConnId = '5a000000-0000-4000-8000-000000000001';
      const sampleSinkId = '5a000000-0000-4000-8000-000000000002';
      const sampleSnapId = '5a000000-0000-4000-8000-000000000003';
      const sampleConnection = {
        id: sampleConnId,
        name: 'sample-clinical-bak',
        kind: 'mssql-bak',
        config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        latest_snapshot_id: sampleSnapId,
        is_sample: true,
      };
      const sampleSink = {
        id: sampleSinkId,
        name: 'sample-clickhouse-sandbox',
        kind: 'clickhouse',
        object_store_url: null,
        config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };
      const sampleSnapshot = {
        id: sampleSnapId,
        connection_id: sampleConnId,
        snapshot_key: 'ClinicalDW_full_20261201.bak',
        database_name: 'ClinicalDW',
        discovered_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };
      const archivedPolicy = {
        id: 'pol-sample-archived-loading',
        name: 'HIPAA Clinical Masking',
        description: 'Archived sample masking policy',
        connection_id: sampleConnId,
        sink_id: sampleSinkId,
        environment: 'lower-env',
        target_mode: 'lake',
        created_by: 'u-admin',
        created_at: '2026-12-01T00:00:00Z',
        archived_at: '2026-12-05T12:00:00Z',
        archived_by: 'u-admin',
      };

      server.use(
        http.get(`${API_BASE}/governance/readiness`, () =>
          HttpResponse.json({
            has_connections: true,
            has_snapshots: true,
            has_approver: true,
          }),
        ),
        http.get(`${API_BASE}/connections/overview`, () =>
          HttpResponse.json([
            {
              connection: sampleConnection,
              snapshots: [sampleSnapshot],
              discovery_jobs: [],
            },
          ]),
        ),
        http.get(`${API_BASE}/connections`, () => HttpResponse.json([sampleConnection])),
        http.get(`${API_BASE}/connections/${sampleConnId}/snapshots`, () =>
          HttpResponse.json([sampleSnapshot]),
        ),
        http.get(`${API_BASE}/sinks`, () => HttpResponse.json([sampleSink])),
        http.get(`${API_BASE}/policies`, async ({ request }) => {
          const includeArchived = new URL(request.url).searchParams.get('include_archived');
          if (includeArchived === 'true') {
            await archivedPoliciesGate;
            return HttpResponse.json([archivedPolicy]);
          }
          return HttpResponse.json([]);
        }),
        http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      );

      renderAppAs('casey.admin', 'connections');
      const onboarding = await screen.findByRole('region', { name: /next step/i });
      await user.click(within(onboarding).getByRole('button', { name: /remove sample data/i }));

      const dialog = await screen.findByTestId('remove-sample-dataset-dialog');
      expect(within(dialog).getByTestId('remove-sample-dataset-loading')).toHaveTextContent(
        /checking dependent policies and pipelines/i,
      );
      expect(within(dialog).getByRole('button', { name: /remove sample data/i })).toHaveAttribute(
        'aria-disabled',
        'true',
      );

      resolveArchivedPolicies();

      await waitFor(() => {
        expect(
          within(dialog).queryByTestId('remove-sample-dataset-loading'),
        ).not.toBeInTheDocument();
      });
      expect(dialog).toHaveTextContent(/HIPAA Clinical Masking/);
      expect(dialog).toHaveTextContent(/Archived Policy/);
      expect(
        within(dialog).getByRole('button', { name: /remove sample data & dependents/i }),
      ).toBeEnabled();
    });

    it('recovers from a concurrent 409 Conflict without exposing raw cascade=true syntax via Retry with Cascade Removal', async () => {
      const user = userEvent.setup();
      let seeded = true;
      const deleteRequests: (string | null)[] = [];

      const sampleConnId = '5a000000-0000-4000-8000-000000000001';
      const sampleSinkId = '5a000000-0000-4000-8000-000000000002';
      const sampleSnapId = '5a000000-0000-4000-8000-000000000003';
      const sampleConnection = {
        id: sampleConnId,
        name: 'sample-clinical-bak',
        kind: 'mssql-bak',
        config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        latest_snapshot_id: sampleSnapId,
        is_sample: true,
      };
      const sampleSink = {
        id: sampleSinkId,
        name: 'sample-clickhouse-sandbox',
        kind: 'clickhouse',
        object_store_url: null,
        config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };
      const sampleSnapshot = {
        id: sampleSnapId,
        connection_id: sampleConnId,
        snapshot_key: 'ClinicalDW_full_20261201.bak',
        database_name: 'ClinicalDW',
        discovered_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };

      server.use(
        http.get(`${API_BASE}/governance/readiness`, () =>
          HttpResponse.json({
            has_connections: seeded,
            has_snapshots: seeded,
            has_approver: true,
          }),
        ),
        http.get(`${API_BASE}/connections/overview`, () =>
          HttpResponse.json(
            seeded
              ? [
                  {
                    connection: sampleConnection,
                    snapshots: [sampleSnapshot],
                    discovery_jobs: [],
                  },
                ]
              : [],
          ),
        ),
        http.get(`${API_BASE}/connections`, () =>
          HttpResponse.json(seeded ? [sampleConnection] : []),
        ),
        http.get(`${API_BASE}/connections/${sampleConnId}/snapshots`, () =>
          HttpResponse.json(seeded ? [sampleSnapshot] : []),
        ),
        http.get(`${API_BASE}/sinks`, () => HttpResponse.json(seeded ? [sampleSink] : [])),
        http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
        http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
        http.delete(`${API_BASE}/onboarding/sample-dataset`, ({ request }) => {
          const cascade = new URL(request.url).searchParams.get('cascade');
          deleteRequests.push(cascade);
          if (cascade !== 'true') {
            return HttpResponse.json(
              {
                error: {
                  code: 'conflict',
                  message:
                    'cannot remove sample dataset while referenced by 1 policy(ies) and 0 pipeline(s); pass cascade=true to remove sample-bound dependents',
                },
              },
              { status: 409 },
            );
          }
          seeded = false;
          return HttpResponse.json({
            deleted: true,
            connections_deleted: 1,
            sinks_deleted: 1,
            snapshots_deleted: 1,
            suggestions_deleted: 5,
            policies_deleted: 1,
            pipelines_deleted: 0,
          });
        }),
      );

      renderAppAs('casey.admin', 'connections');
      const onboarding = await screen.findByRole('region', { name: /next step/i });
      await user.click(within(onboarding).getByRole('button', { name: /remove sample data/i }));

      const dialog = await screen.findByTestId('remove-sample-dataset-dialog');
      await user.click(within(dialog).getByRole('button', { name: /^remove sample data$/i }));

      const conflictAlert = await within(dialog).findByTestId('remove-sample-cascade-conflict');
      expect(conflictAlert).toHaveTextContent(/dependent resources changed before removal/i);
      expect(dialog.textContent).not.toMatch(/pass cascade=true|cascade=true/i);

      const retryButton = within(conflictAlert).getByRole('button', {
        name: /retry with cascade removal/i,
      });
      await user.click(retryButton);

      await waitFor(() => {
        expect(screen.queryByTestId('remove-sample-dataset-dialog')).not.toBeInTheDocument();
      });
      expect(deleteRequests).toEqual([null, 'true']);
    });

    it('shows the missing RBAC permission notice instead of Retry with Cascade Removal on 409 Conflict when unauthorized', async () => {
      const user = userEvent.setup();
      const deleteRequests: (string | null)[] = [];

      const sampleConnId = '5a000000-0000-4000-8000-000000000001';
      const sampleSinkId = '5a000000-0000-4000-8000-000000000002';
      const sampleSnapId = '5a000000-0000-4000-8000-000000000003';
      const sampleConnection = {
        id: sampleConnId,
        name: 'sample-clinical-bak',
        kind: 'mssql-bak',
        config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        latest_snapshot_id: sampleSnapId,
        is_sample: true,
      };
      const sampleSink = {
        id: sampleSinkId,
        name: 'sample-clickhouse-sandbox',
        kind: 'clickhouse',
        object_store_url: null,
        config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };
      const sampleSnapshot = {
        id: sampleSnapId,
        connection_id: sampleConnId,
        snapshot_key: 'ClinicalDW_full_20261201.bak',
        database_name: 'ClinicalDW',
        discovered_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };

      server.use(
        http.get(`${API_BASE}/governance/readiness`, () =>
          HttpResponse.json({
            has_connections: true,
            has_snapshots: true,
            has_approver: true,
          }),
        ),
        http.get(`${API_BASE}/connections/overview`, () =>
          HttpResponse.json([
            {
              connection: sampleConnection,
              snapshots: [sampleSnapshot],
              discovery_jobs: [],
            },
          ]),
        ),
        http.get(`${API_BASE}/connections`, () => HttpResponse.json([sampleConnection])),
        http.get(`${API_BASE}/connections/${sampleConnId}/snapshots`, () =>
          HttpResponse.json([sampleSnapshot]),
        ),
        http.get(`${API_BASE}/sinks`, () => HttpResponse.json([sampleSink])),
        http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
        http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
        http.delete(`${API_BASE}/onboarding/sample-dataset`, ({ request }) => {
          deleteRequests.push(new URL(request.url).searchParams.get('cascade'));
          return HttpResponse.json(
            {
              error: {
                code: 'conflict',
                message:
                  'cannot remove sample dataset while referenced by 1 policy(ies) and 0 pipeline(s); pass cascade=true to remove sample-bound dependents',
              },
            },
            { status: 409 },
          );
        }),
      );

      // riley.operator has connections:manage and pipelines:manage, but lacks policies:author.
      renderAppAs('riley.operator', 'connections');
      const onboarding = await screen.findByRole('region', { name: /next step/i });
      await user.click(within(onboarding).getByRole('button', { name: /remove sample data/i }));

      const dialog = await screen.findByTestId('remove-sample-dataset-dialog');
      const permissionStatus = within(dialog).getByTestId('remove-sample-permission-status');
      expect(permissionStatus).toHaveAttribute('role', 'status');
      expect(permissionStatus).toHaveAttribute('aria-live', 'polite');
      expect(permissionStatus).toHaveAttribute('aria-atomic', 'true');
      expect(permissionStatus).toBeEmptyDOMElement();

      await user.click(within(dialog).getByRole('button', { name: /^remove sample data$/i }));

      const conflictAlert = await within(dialog).findByTestId('remove-sample-cascade-conflict');
      expect(conflictAlert).toHaveTextContent(/dependent resources changed before removal/i);
      expect(dialog.textContent).not.toMatch(/pass cascade=true|cascade=true/i);
      expect(
        within(dialog).queryByRole('button', { name: /retry with cascade removal/i }),
      ).not.toBeInTheDocument();
      expect(permissionStatus).toHaveTextContent(/policies:author/i);
      const confirmButton = within(dialog).getByRole('button', {
        name: /remove sample data & dependents/i,
      });
      expect(confirmButton).toHaveAttribute('aria-disabled', 'true');
      expect(confirmButton).not.toHaveAttribute('title');
      expect(confirmButton).toHaveAccessibleDescription(/policies:author/i);
      expect(deleteRequests).toEqual([null]);
    });

    it('clears inline edits for deleted sample connectors and disarms dirty guard while preserving edits on user-owned connectors', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const user = userEvent.setup();
        let seeded = true;

        const userConnId = '11111111-1111-4111-8111-111111111111';
        const sampleConnId = '5a000000-0000-4000-8000-000000000001';
        const sampleSinkId = '5a000000-0000-4000-8000-000000000002';
        const sampleSnapId = '5a000000-0000-4000-8000-000000000003';
        const userConnection = {
          id: userConnId,
          name: 'prod-claims-pg',
          kind: 'postgres',
          config: {
            host: 'pg.synthetic.example',
            port: 5432,
            database: 'claims',
            sslmode: 'require',
          },
          secret_id: null,
          created_at: '2026-12-01T00:00:00Z',
          latest_snapshot_id: null,
          is_sample: false,
        };
        const sampleConnection = {
          id: sampleConnId,
          name: 'sample-clinical-bak',
          kind: 'mssql-bak',
          config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
          secret_id: null,
          created_at: '2026-12-01T00:00:00Z',
          latest_snapshot_id: sampleSnapId,
          is_sample: true,
        };
        const sampleSink = {
          id: sampleSinkId,
          name: 'sample-clickhouse-sandbox',
          kind: 'clickhouse',
          object_store_url: null,
          config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
          secret_id: null,
          created_at: '2026-12-01T00:00:00Z',
          is_sample: true,
        };
        const sampleSnapshot = {
          id: sampleSnapId,
          connection_id: sampleConnId,
          snapshot_key: 'ClinicalDW_full_20261201.bak',
          database_name: 'ClinicalDW',
          discovered_at: '2026-12-01T00:00:00Z',
          is_sample: true,
        };

        server.use(
          http.get(`${API_BASE}/governance/readiness`, () =>
            HttpResponse.json({
              has_connections: true,
              has_snapshots: seeded,
              has_approver: true,
            }),
          ),
          http.get(`${API_BASE}/connections/overview`, () =>
            HttpResponse.json(
              seeded
                ? [
                    { connection: userConnection, snapshots: [], discovery_jobs: [] },
                    {
                      connection: sampleConnection,
                      snapshots: [sampleSnapshot],
                      discovery_jobs: [],
                    },
                  ]
                : [{ connection: userConnection, snapshots: [], discovery_jobs: [] }],
            ),
          ),
          http.get(`${API_BASE}/connections`, () =>
            HttpResponse.json(seeded ? [userConnection, sampleConnection] : [userConnection]),
          ),
          http.get(`${API_BASE}/connections/${userConnId}/snapshots`, () => HttpResponse.json([])),
          http.get(`${API_BASE}/connections/${sampleConnId}/snapshots`, () =>
            HttpResponse.json(seeded ? [sampleSnapshot] : []),
          ),
          http.get(`${API_BASE}/sinks`, () => HttpResponse.json(seeded ? [sampleSink] : [])),
          http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
          http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
          http.delete(`${API_BASE}/onboarding/sample-dataset`, () => {
            seeded = false;
            return HttpResponse.json({
              deleted: true,
              connections_deleted: 1,
              sinks_deleted: 1,
              snapshots_deleted: 1,
              suggestions_deleted: 5,
              policies_deleted: 0,
              pipelines_deleted: 0,
            });
          }),
        );

        renderAppAs('casey.admin', 'connections');
        const onboarding = await screen.findByRole('region', { name: /next step/i });
        const sinksSection = screen.getByRole('region', { name: /target sinks/i });

        // Start editing the sample sink and dirty the form.
        await user.click(
          within(sinksSection).getByRole('button', { name: /^edit sample-clickhouse-sandbox$/i }),
        );
        const sinkEditForm = within(sinksSection).getByRole('form', {
          name: /edit target sink sample-clickhouse-sandbox/i,
        });
        await user.type(within(sinkEditForm).getByLabelText(/sink name/i), '-dirty');

        // Remove sample dataset while the sample sink edit form is dirty.
        await user.click(within(onboarding).getByRole('button', { name: /remove sample data/i }));
        const dialog = await screen.findByTestId('remove-sample-dataset-dialog');
        await user.click(within(dialog).getByRole('button', { name: /^remove sample data$/i }));

        await waitFor(() => {
          expect(screen.queryByTestId('remove-sample-dataset-dialog')).not.toBeInTheDocument();
        });

        // Navigating away should proceed immediately with zero unsaved-changes prompt.
        const nav = screen.getByRole('navigation', { name: /primary navigation/i });
        await user.click(within(nav).getByRole('link', { name: /policy editor|policies/i }));
        expect(
          screen.queryByRole('dialog', { name: /unsaved sink changes/i }),
        ).not.toBeInTheDocument();

        // Re-seed and verify editing a user-owned connection is preserved when removing sample data.
        // Advance past the 30-second overview cache window so navigating back refetches the updated mock state.
        seeded = true;
        vi.advanceTimersByTime(CONNECTIONS_HYDRATION_STALE_TIME_MS + 1_000);
        await user.click(within(nav).getByRole('link', { name: /connections & snapshots/i }));
        const sourcesSection2 = await screen.findByRole('region', { name: /source connections/i });
        await within(sourcesSection2).findByText('sample-clinical-bak');

        await user.click(
          within(sourcesSection2).getByRole('button', { name: /^edit prod-claims-pg$/i }),
        );
        const userConnForm = within(sourcesSection2).getByRole('form', {
          name: /edit source connection prod-claims-pg/i,
        });
        const userConnNameInput = within(userConnForm).getByLabelText(/connection name/i);
        await user.type(userConnNameInput, '-edited');

        const onboarding2 = await screen.findByRole('region', { name: /next step/i });
        await user.click(within(onboarding2).getByRole('button', { name: /remove sample data/i }));
        const dialog2 = await screen.findByTestId('remove-sample-dataset-dialog');
        await user.click(within(dialog2).getByRole('button', { name: /^remove sample data$/i }));

        await waitFor(() => {
          expect(screen.queryByTestId('remove-sample-dataset-dialog')).not.toBeInTheDocument();
        });
        expect(userConnNameInput).toHaveValue('prod-claims-pg-edited');
      } finally {
        vi.useRealTimers();
      }
    });

    it('restores focus to the sample-dataset-bar trigger on cancel and to sourcesHeadingRef after deletion', async () => {
      const user = userEvent.setup();
      let seeded = true;

      const sampleConnId = '5a000000-0000-4000-8000-000000000001';
      const sampleSinkId = '5a000000-0000-4000-8000-000000000002';
      const sampleSnapId = '5a000000-0000-4000-8000-000000000003';
      const sampleConnection = {
        id: sampleConnId,
        name: 'sample-clinical-bak',
        kind: 'mssql-bak',
        config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        latest_snapshot_id: sampleSnapId,
        is_sample: true,
      };
      const sampleSink = {
        id: sampleSinkId,
        name: 'sample-clickhouse-sandbox',
        kind: 'clickhouse',
        object_store_url: null,
        config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
        secret_id: null,
        created_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };
      const sampleSnapshot = {
        id: sampleSnapId,
        connection_id: sampleConnId,
        snapshot_key: 'ClinicalDW_full_20261201.bak',
        database_name: 'ClinicalDW',
        discovered_at: '2026-12-01T00:00:00Z',
        is_sample: true,
      };

      server.use(
        http.get(`${API_BASE}/governance/readiness`, () =>
          HttpResponse.json({
            has_connections: seeded,
            has_snapshots: seeded,
            has_approver: true,
          }),
        ),
        http.get(`${API_BASE}/connections/overview`, () =>
          HttpResponse.json(
            seeded
              ? [
                  {
                    connection: sampleConnection,
                    snapshots: [sampleSnapshot],
                    discovery_jobs: [],
                  },
                ]
              : [],
          ),
        ),
        http.get(`${API_BASE}/connections`, () =>
          HttpResponse.json(seeded ? [sampleConnection] : []),
        ),
        http.get(`${API_BASE}/connections/${sampleConnId}/snapshots`, () =>
          HttpResponse.json(seeded ? [sampleSnapshot] : []),
        ),
        http.get(`${API_BASE}/sinks`, () => HttpResponse.json(seeded ? [sampleSink] : [])),
        http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
        http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
        http.delete(`${API_BASE}/onboarding/sample-dataset`, () => {
          seeded = false;
          return HttpResponse.json({
            deleted: true,
            connections_deleted: 1,
            sinks_deleted: 1,
            snapshots_deleted: 1,
            suggestions_deleted: 5,
            policies_deleted: 0,
            pipelines_deleted: 0,
          });
        }),
      );

      renderAppAs('casey.admin', 'connections');
      // Dismiss Next step so the persistent sample-dataset-bar is rendered.
      const onboarding = await screen.findByRole('region', { name: /next step/i });
      await user.click(within(onboarding).getByRole('button', { name: /dismiss next step/i }));

      const sampleBar = await screen.findByTestId('sample-dataset-bar');
      const removeButton = within(sampleBar).getByRole('button', { name: /remove sample data/i });
      const sourcesHeading = screen.getByRole('heading', {
        level: 2,
        name: /source connections/i,
      });

      // 1. Canceling restores focus to the triggering Remove Sample Data button in sample-dataset-bar.
      removeButton.focus();
      await user.keyboard('{Enter}');
      const dialog = await screen.findByTestId('remove-sample-dataset-dialog');
      await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));

      await waitFor(() => {
        expect(screen.queryByTestId('remove-sample-dataset-dialog')).not.toBeInTheDocument();
        expect(document.activeElement).not.toBe(document.body);
        expect(removeButton).toHaveFocus();
      });

      // 2. Confirming deletion unmounts sample-dataset-bar and moves focus to sourcesHeadingRef.
      await user.keyboard('{Enter}');
      const dialog2 = await screen.findByTestId('remove-sample-dataset-dialog');
      await user.click(within(dialog2).getByRole('button', { name: /^remove sample data$/i }));

      await waitFor(() => {
        expect(screen.queryByTestId('remove-sample-dataset-dialog')).not.toBeInTheDocument();
        expect(screen.queryByTestId('sample-dataset-bar')).not.toBeInTheDocument();
        expect(document.activeElement).not.toBe(document.body);
        expect(sourcesHeading).toHaveFocus();
      });
    });
  });

  it('highlights the matching Target Sink row when deep-linked via /connections?sinkId=<id>', async () => {
    const icebergSinkId = '00000000-0000-4000-8003-000000000002';
    window.history.replaceState(null, '', `/connections?sinkId=${icebergSinkId}`);
    try {
      renderAppAs('casey.admin', 'connections');
      const sinksSection = await screen.findByRole('region', { name: /target sinks/i });
      const icebergLabel = await within(sinksSection).findByText('iceberg-lake');
      const clickhouseLabel = await within(sinksSection).findByText('clickhouse-lower-env');

      const icebergRow = icebergLabel.closest('[data-selected="true"]');
      expect(icebergRow).not.toBeNull();
      expect(icebergRow).toHaveClass('ring-indigo-500/70');
      expect(clickhouseLabel.closest('[data-selected="true"]')).toBeNull();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('shows inline warning and retries failed sample dependency checks before cascade removal', async () => {
    const user = userEvent.setup();
    const sampleConnId = '5a000000-0000-4000-8000-000000000021';
    const sampleSinkId = '5a000000-0000-4000-8000-000000000022';
    const sampleSnapId = '5a000000-0000-4000-8000-000000000023';
    const sampleConnection = {
      id: sampleConnId,
      name: 'sample-clinical-bak',
      kind: 'mssql-bak',
      config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
      secret_id: null,
      created_at: '2026-12-01T00:00:00Z',
      latest_snapshot_id: sampleSnapId,
      is_sample: true,
    };
    const sampleSink = {
      id: sampleSinkId,
      name: 'sample-clickhouse-sandbox',
      kind: 'clickhouse',
      object_store_url: null,
      config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
      secret_id: null,
      created_at: '2026-12-01T00:00:00Z',
      is_sample: true,
    };
    const sampleSnapshot = {
      id: sampleSnapId,
      connection_id: sampleConnId,
      snapshot_key: 'ClinicalDW_full_20261201.bak',
      database_name: 'ClinicalDW',
      discovered_at: '2026-12-01T00:00:00Z',
      is_sample: true,
    };
    const archivedSamplePolicy = {
      id: 'pol-sample-archived-retry',
      name: 'clinical-pii-masking',
      description: 'Archived sample masking policy',
      connection_id: sampleConnId,
      sink_id: sampleSinkId,
      environment: 'lower-env',
      target_mode: 'lake',
      created_by: 'u-admin',
      created_at: '2026-12-01T00:00:00Z',
      archived_at: '2026-12-02T00:00:00Z',
      archived_by: 'u-admin',
    };

    let resolveFirstPolicies!: () => void;
    const firstPoliciesGate = new Promise<void>((resolve) => {
      resolveFirstPolicies = resolve;
    });
    let failArchivedPolicies = true;

    server.use(
      http.get(`${API_BASE}/governance/readiness`, () =>
        HttpResponse.json({
          has_connections: true,
          has_snapshots: true,
          has_approver: true,
        }),
      ),
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: sampleConnection,
            snapshots: [sampleSnapshot],
            discovery_jobs: [],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([sampleConnection])),
      http.get(`${API_BASE}/connections/${sampleConnId}/snapshots`, () =>
        HttpResponse.json([sampleSnapshot]),
      ),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([sampleSink])),
      http.get(`${API_BASE}/policies`, async ({ request }) => {
        const includeArchived = new URL(request.url).searchParams.get('include_archived');
        if (includeArchived !== 'true') {
          return HttpResponse.json([]);
        }
        if (failArchivedPolicies) {
          await firstPoliciesGate;
          return HttpResponse.json(
            { error: { code: 'bad_request', message: 'policy catalog temporarily offline' } },
            { status: 400 },
          );
        }
        return HttpResponse.json([archivedSamplePolicy]);
      }),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
    );

    renderAppAs('casey.admin', 'connections');
    const onboarding = await screen.findByRole('region', { name: /next step/i });
    await user.click(within(onboarding).getByRole('button', { name: /remove sample data/i }));

    const dialog = await screen.findByTestId('remove-sample-dataset-dialog');
    expect(dialog).toHaveTextContent(/checking dependent policies and pipelines/i);
    expect(within(dialog).getByRole('button', { name: /remove sample data/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );

    resolveFirstPolicies();
    const errorAlert = await within(dialog).findByTestId('remove-sample-dependents-error');
    expect(errorAlert).toHaveAttribute('role', 'alert');
    expect(errorAlert).toHaveTextContent(/could not check dependent policies or pipelines/i);
    expect(errorAlert).toHaveTextContent(/policy catalog temporarily offline/i);

    failArchivedPolicies = false;
    await user.click(within(errorAlert).getByRole('button', { name: /^retry$/i }));
    await waitFor(() => {
      expect(
        within(dialog).queryByTestId('remove-sample-dependents-error'),
      ).not.toBeInTheDocument();
    });
    expect(within(dialog).getByRole('button', { name: /^cancel$/i })).toHaveFocus();
    expect(dialog).toHaveTextContent('clinical-pii-masking');
    expect(dialog).toHaveTextContent('Archived Policy');
    expect(
      within(dialog).getByRole('button', { name: /remove sample data & dependents/i }),
    ).toBeEnabled();
  });

  it('keeps focus on the dialog heading while Retry with Cascade Removal is in flight', async () => {
    const user = userEvent.setup();
    const sampleConnId = '5a000000-0000-4000-8000-000000000031';
    const sampleSinkId = '5a000000-0000-4000-8000-000000000032';
    const sampleSnapId = '5a000000-0000-4000-8000-000000000033';
    const sampleConnection = {
      id: sampleConnId,
      name: 'sample-clinical-bak',
      kind: 'mssql-bak',
      config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
      secret_id: null,
      created_at: '2026-12-01T00:00:00Z',
      latest_snapshot_id: sampleSnapId,
      is_sample: true,
    };
    const sampleSink = {
      id: sampleSinkId,
      name: 'sample-clickhouse-sandbox',
      kind: 'clickhouse',
      object_store_url: null,
      config: { endpoint: 'http://clickhouse.synthetic.example:8123' },
      secret_id: null,
      created_at: '2026-12-01T00:00:00Z',
      is_sample: true,
    };
    const sampleSnapshot = {
      id: sampleSnapId,
      connection_id: sampleConnId,
      snapshot_key: 'ClinicalDW_full_20261201.bak',
      database_name: 'ClinicalDW',
      discovered_at: '2026-12-01T00:00:00Z',
      is_sample: true,
    };

    let resolveCascadeDelete!: () => void;
    const cascadeDeleteGate = new Promise<void>((resolve) => {
      resolveCascadeDelete = resolve;
    });
    let seeded = true;

    server.use(
      http.get(`${API_BASE}/governance/readiness`, () =>
        HttpResponse.json({
          has_connections: seeded,
          has_snapshots: seeded,
          has_approver: true,
        }),
      ),
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json(
          seeded
            ? [
                {
                  connection: sampleConnection,
                  snapshots: [sampleSnapshot],
                  discovery_jobs: [],
                },
              ]
            : [],
        ),
      ),
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json(seeded ? [sampleConnection] : []),
      ),
      http.get(`${API_BASE}/connections/${sampleConnId}/snapshots`, () =>
        HttpResponse.json(seeded ? [sampleSnapshot] : []),
      ),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json(seeded ? [sampleSink] : [])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      http.delete(`${API_BASE}/onboarding/sample-dataset`, async ({ request }) => {
        const cascade = new URL(request.url).searchParams.get('cascade');
        if (cascade !== 'true') {
          return HttpResponse.json(
            {
              error: {
                code: 'conflict',
                message:
                  'cannot remove sample dataset while referenced by 1 policy(ies) and 0 pipeline(s); pass cascade=true to remove sample-bound dependents',
              },
            },
            { status: 409 },
          );
        }
        await cascadeDeleteGate;
        seeded = false;
        return HttpResponse.json({
          deleted: true,
          connections_deleted: 1,
          sinks_deleted: 1,
          snapshots_deleted: 1,
          suggestions_deleted: 5,
          policies_deleted: 1,
          pipelines_deleted: 0,
        });
      }),
    );

    renderAppAs('casey.admin', 'connections');
    const onboarding = await screen.findByRole('region', { name: /next step/i });
    await user.click(within(onboarding).getByRole('button', { name: /remove sample data/i }));

    const dialog = await screen.findByTestId('remove-sample-dataset-dialog');
    await user.click(within(dialog).getByRole('button', { name: /^remove sample data$/i }));

    const conflictAlert = await within(dialog).findByTestId('remove-sample-cascade-conflict');
    await user.click(
      within(conflictAlert).getByRole('button', { name: /retry with cascade removal/i }),
    );

    // While deleting is true, Cancel and Confirm are disabled, so focus falls back to the dialog heading.
    const dialogHeading = within(dialog).getByRole('heading', { level: 2 });
    await waitFor(() => {
      expect(
        within(dialog).queryByTestId('remove-sample-cascade-conflict'),
      ).not.toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: /^cancel$/i })).toBeDisabled();
      expect(dialogHeading).toHaveFocus();
      expect(dialog.contains(document.activeElement)).toBe(true);
    });

    resolveCascadeDelete();
    await waitFor(() => {
      expect(screen.queryByTestId('remove-sample-dataset-dialog')).not.toBeInTheDocument();
    });
  });

  it('surfaces inline keysQuery error with Retry in SecretPicker and recovers to Select options', async () => {
    const user = userEvent.setup();
    let failKeys = true;

    server.use(
      http.get(`${API_BASE}/keys`, () => {
        if (failKeys) {
          return HttpResponse.json(
            { error: { code: 'bad_request', message: 'Key catalog temporarily unavailable' } },
            { status: 400 },
          );
        }
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8013-000000000077',
            name: 'prod-conn-cred',
            purpose: 'connection_credential',
            version: 2,
            created_at: '2026-01-01T00:00:00Z',
          },
        ]);
      }),
    );

    renderAppAs('casey.admin', 'connections');
    const connectionsSection = await screen.findByRole('region', { name: /source connections/i });
    await user.click(
      await within(connectionsSection).findByRole('button', {
        name: /edit clinical-backups-s3/i,
      }),
    );

    const form = await within(connectionsSection).findByRole('form', {
      name: /edit source connection/i,
    });
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent(/could not load secrets/i);
    expect(alert).toHaveTextContent(/key catalog temporarily unavailable/i);

    failKeys = false;
    await user.click(within(alert).getByRole('button', { name: /^retry$/i }));
    await waitFor(() => {
      expect(within(form).queryByRole('alert')).not.toBeInTheDocument();
    });
    const secretSelect = within(form).getByLabelText('Secret Key');
    expect(
      within(secretSelect).getByRole('option', { name: /prod-conn-cred/i }),
    ).toBeInTheDocument();
  });

  it('guards multiple dirty connector forms together, saves or discards all dirty drafts, and resets closed add panels', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'connections');

    const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
    const sinksSection = await screen.findByRole('region', { name: /target sinks/i });
    await within(sourcesSection).findByText('claims-postgres');
    await within(sinksSection).findByText('clickhouse-lower-env');

    // 1. Open Edit on claims-postgres and modify its name.
    await user.click(
      within(sourcesSection).getByRole('button', { name: /^edit claims-postgres$/i }),
    );
    const editConnForm = within(sourcesSection).getByRole('form', {
      name: /edit source connection claims-postgres/i,
    });
    const connNameInput = within(editConnForm).getByLabelText(/connection name/i);
    await user.click(connNameInput);
    await user.paste('-prod');

    // 2. Simultaneously open Add Sink and enter a partial invalid draft (missing endpoint/database).
    await user.click(within(sinksSection).getByRole('button', { name: /add sink/i }));
    const addSinkForm = within(sinksSection).getByRole('form', { name: /register target sink/i });
    const sinkNameInput = within(addSinkForm).getByLabelText(/sink name/i);
    await user.click(sinkNameInput);
    await user.paste('analytics-clickhouse');

    // 3. Navigating away opens composite Unsaved connector changes dialog listing both forms,
    //    with Save & continue disabled because the sink draft is incomplete.
    const primaryNav = screen.getByRole('navigation', { name: /primary navigation/i });
    await user.click(within(primaryNav).getByRole('link', { name: /catalog explorer/i }));

    const invalidCompositeDialog = await screen.findByRole('dialog', {
      name: /unsaved connector changes/i,
    });
    expect(invalidCompositeDialog).toHaveTextContent(/claims-postgres/i);
    expect(invalidCompositeDialog).toHaveTextContent(/analytics-clickhouse/i);
    expect(
      within(invalidCompositeDialog).getByRole('button', { name: /save & continue/i }),
    ).toHaveAttribute('aria-disabled', 'true');
    await user.click(within(invalidCompositeDialog).getByRole('button', { name: /^stay$/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // 4. Complete the sink draft so both dirty forms are valid, then navigate and Save & continue.
    const sinkEndpointInput = within(addSinkForm).getByLabelText(/endpoint url/i);
    await user.click(sinkEndpointInput);
    await user.paste('https://ch.synthetic.example:8443');
    const sinkDbInput = within(addSinkForm).getByLabelText(/^database$/i);
    await user.click(sinkDbInput);
    await user.paste('analytics');

    await user.click(within(primaryNav).getByRole('link', { name: /catalog explorer/i }));
    const validCompositeDialog = await screen.findByRole('dialog', {
      name: /unsaved connector changes/i,
    });
    expect(validCompositeDialog).toHaveTextContent(/claims-postgres/i);
    expect(validCompositeDialog).toHaveTextContent(/analytics-clickhouse/i);
    const saveAllButton = within(validCompositeDialog).getByRole('button', {
      name: /save & continue/i,
    });
    expect(saveAllButton).toBeEnabled();
    await user.click(saveAllButton);

    // Navigation completes to Catalog Explorer; navigating back shows both persisted changes.
    await screen.findByRole('heading', { name: /catalog explorer/i });
    await user.click(within(primaryNav).getByRole('link', { name: /connections & snapshots/i }));
    const reloadedSources = await screen.findByRole('region', { name: /source connections/i });
    const reloadedSinks = await screen.findByRole('region', { name: /target sinks/i });
    expect(await within(reloadedSources).findByText('claims-postgres-prod')).toBeInTheDocument();
    expect(await within(reloadedSinks).findByText('analytics-clickhouse')).toBeInTheDocument();

    // 5. Closing a dirty Add Source panel prompts to discard, and reopening shows clean defaults.
    await user.click(within(reloadedSources).getByRole('button', { name: /add source/i }));
    const addSourceForm = within(reloadedSources).getByRole('form', {
      name: /register source connection/i,
    });
    const addUriInput = within(addSourceForm).getByLabelText(/backup uri/i);
    await user.click(addUriInput);
    await user.paste('partial-draft.bak');

    await user.click(within(reloadedSources).getByRole('button', { name: /add source/i }));
    const closeAddDialog = await screen.findByRole('dialog', {
      name: /unsaved connection changes/i,
    });
    await user.click(within(closeAddDialog).getByRole('button', { name: /discard changes/i }));
    expect(
      within(reloadedSources).queryByRole('form', { name: /register source connection/i }),
    ).not.toBeInTheDocument();

    await user.click(within(reloadedSources).getByRole('button', { name: /add source/i }));
    const reopenedAddSource = within(reloadedSources).getByRole('form', {
      name: /register source connection/i,
    });
    expect(within(reopenedAddSource).getByLabelText(/backup uri/i)).toHaveValue('');
  });

  it('blocks submitting or testing a sink with a disallowed secretId on the client and focuses Secret Key', async () => {
    const user = userEvent.setup();
    const backupCertKeyId = '00000000-0000-4000-8013-000000000801';
    let networkTestCalls = 0;
    let networkUpdateCalls = 0;

    server.use(
      http.get(`${API_BASE}/keys`, () =>
        HttpResponse.json([
          {
            id: backupCertKeyId,
            name: 'mssql-tde-cert',
            purpose: 'backup_cert',
            kek_id: 'kek-primary-2026',
            algorithm: 'AES-256-GCM',
            version: 1,
            created_by: '00000000-0000-4000-8001-000000000005',
            created_at: '2026-11-02T09:46:00Z',
            rotated_at: null,
            used_by: [],
          },
        ]),
      ),
      http.get(`${API_BASE}/sinks`, () =>
        HttpResponse.json([
          {
            id: 'sink-bad-secret',
            name: 'ch-bad-secret-sink',
            kind: 'clickhouse',
            config: {
              endpoint: 'https://ch.synthetic.example:8443',
              database: 'analytics',
            },
            object_store_url: null,
            secret_id: backupCertKeyId,
            ssh_tunnel_secret_id: null,
            created_at: '2026-11-02T09:46:00Z',
          },
        ]),
      ),
      http.post(`${API_BASE}/sinks/test`, () => {
        networkTestCalls += 1;
        return HttpResponse.json({ ok: true, status: 'pass', steps: [] });
      }),
      http.patch(`${API_BASE}/sinks/:id`, () => {
        networkUpdateCalls += 1;
        return HttpResponse.json({});
      }),
    );

    renderAppAs('casey.admin', 'connections');
    const sinksSection = await screen.findByRole('region', { name: /target sinks/i });
    await within(sinksSection).findByText('ch-bad-secret-sink');

    await user.click(
      within(sinksSection).getByRole('button', { name: /^edit ch-bad-secret-sink$/i }),
    );
    const editSinkForm = within(sinksSection).getByRole('form', {
      name: /edit target sink ch-bad-secret-sink/i,
    });

    await user.click(within(editSinkForm).getByRole('button', { name: /test sink/i }));
    expect(networkTestCalls).toBe(0);
    const secretSelect = within(editSinkForm).getByLabelText(/^secret key$/i);
    expect(secretSelect).toHaveFocus();
    expect(editSinkForm).toHaveTextContent(/mssql-tde-cert has purpose backup_cert/i);

    await user.click(within(editSinkForm).getByRole('button', { name: /save changes/i }));
    expect(networkUpdateCalls).toBe(0);
    expect(secretSelect).toHaveFocus();
  });

  it('preserves focus on Scan for Snapshots while pending and restores focus to DiscoveryStatusStrip on pendingTimedOut', async () => {
    const user = userEvent.setup();
    const connId = '00000000-0000-4000-8002-000000000961';
    const createdAt = new Date().toISOString();
    let resolveDiscover!: () => void;
    const discoverGate = new Promise<void>((resolve) => {
      resolveDiscover = resolve;
    });
    let currentJob: Record<string, unknown> | null = null;

    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: {
              id: connId,
              name: 'focus-timeout-source',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/mssql/focus-timeout/' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: createdAt,
            },
            snapshots: [],
            discovery_jobs: [],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/${connId}/discovery-jobs`, () =>
        HttpResponse.json(currentJob ? [currentJob] : []),
      ),
      http.post(`${API_BASE}/connections/${connId}/discover`, async () => {
        await discoverGate;
        currentJob = {
          id: '00000000-0000-4000-8019-000000000961',
          connection_id: connId,
          status: 'pending',
          trigger_source: 'manual',
          requested_by: '00000000-0000-4000-8001-000000000002',
          lease_owner: null,
          lease_expires_at: null,
          snapshot_id: null,
          tables_discovered: 0,
          suggestions_registered: 0,
          error_detail: null,
          created_at: new Date(Date.now() - 30_000).toISOString(),
          started_at: null,
          finished_at: null,
        };
        return HttpResponse.json(currentJob, { status: 202 });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={issueMockSession('riley.operator')}>
          <RealtimeProvider>
            <ConnectionsSnapshotsScreen onInspectSnapshot={() => {}} />
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    const scanBtn = await screen.findByRole('button', {
      name: /scan for snapshots on focus-timeout-source/i,
    });
    await user.click(scanBtn);

    // While pending, focus stays on the Scan button via aria-disabled + aria-busy.
    await waitFor(() => {
      expect(scanBtn).toHaveTextContent('Scanning…');
    });
    expect(scanBtn).toHaveFocus();
    expect(scanBtn).not.toBeDisabled();
    expect(scanBtn).toHaveAttribute('aria-disabled', 'true');
    expect(scanBtn).toHaveAttribute('aria-busy', 'true');

    // Resolve with a timed-out pending job -> swaps to disabled Queued (no worker) and restores focus to DiscoveryStatusStrip.
    resolveDiscover();

    const queuedBtn = await screen.findByRole('button', {
      name: /scan queued \(no worker\) on focus-timeout-source/i,
    });
    expect(queuedBtn).toHaveAttribute('aria-disabled', 'true');

    const timeoutMessage = await screen.findByText(/no active/i);
    const statusStrip = timeoutMessage.closest('[tabindex="-1"]');
    expect(statusStrip).not.toBeNull();
    await waitFor(() => {
      expect(statusStrip).toHaveFocus();
    });
  });

  it('preserves focus on discovery error Retry while refetching and restores focus to Scan for Snapshots on recovery', async () => {
    const user = userEvent.setup();
    const connId = '00000000-0000-4000-8002-000000000962';
    const createdAt = new Date().toISOString();
    let shouldFail = true;
    let fetchCount = 0;
    let resolveRetry!: () => void;
    const retryGate = new Promise<void>((resolve) => {
      resolveRetry = resolve;
    });

    server.use(
      http.get(`${API_BASE}/connections/${connId}/snapshots`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${connId}/discovery-jobs`, async () => {
        fetchCount += 1;
        if (shouldFail) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Discovery API temporarily offline' } },
            { status: 503 },
          );
        }
        await retryGate;
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8019-000000000962',
            connection_id: connId,
            status: 'completed',
            trigger_source: 'manual',
            requested_by: '00000000-0000-4000-8001-000000000002',
            lease_owner: 'worker-01',
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 3,
            suggestions_registered: 1,
            error_detail: null,
            created_at: createdAt,
            started_at: createdAt,
            finished_at: createdAt,
          },
        ]);
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
    queryClient.setQueryData(['connections', 'overview'], []);
    queryClient.setQueryData(
      ['connections'],
      [
        {
          id: connId,
          name: 'retry-focus-source',
          kind: 'mssql-bak',
          config: { uri: 's3://synthetic-backups/mssql/retry-focus/' },
          secret_id: null,
          created_by: '00000000-0000-4000-8001-000000000001',
          created_at: createdAt,
        } satisfies Connection,
      ],
    );
    // Seed stale cached data so a failed background fetch keeps `data` defined alongside `error`,
    // matching the live polling-error path where QueryErrorBanner stays mounted showing "Retrying…".
    queryClient.setQueryData(['connections', connId, 'discovery-jobs'], [], {
      updatedAt: 0,
    });

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={issueMockSession('riley.operator')}>
          <RealtimeProvider>
            <ConnectionsSnapshotsScreen onInspectSnapshot={() => {}} />
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Unable to check discovery scan status:');
    expect(alert).toHaveTextContent('Discovery API temporarily offline');

    const scanBtn = screen.getByRole('button', {
      name: /scan for snapshots on retry-focus-source/i,
    });
    const retryBtn = within(alert).getByRole('button', { name: /^retry$/i });

    shouldFail = false;
    await user.click(retryBtn);

    await waitFor(() => {
      expect(fetchCount).toBe(2);
    });

    // Focus stays on Retry while refetching via aria-disabled + aria-busy.
    await waitFor(() => {
      expect(retryBtn).toHaveTextContent('Retrying…');
    });
    expect(retryBtn).toHaveFocus();
    expect(retryBtn).not.toBeDisabled();
    expect(retryBtn).toHaveAttribute('aria-disabled', 'true');
    expect(retryBtn).toHaveAttribute('aria-busy', 'true');

    // On recovery, QueryErrorBanner unmounts and restores focus to Scan for Snapshots.
    act(() => {
      resolveRetry();
    });

    await screen.findByText(/last scan completed by/i);
    expect(screen.queryByText(/unable to check discovery scan status/i)).not.toBeInTheDocument();
    await waitFor(() => {
      expect(scanBtn).toHaveFocus();
    });
  });

  it('shows pipeline usage counts on source and sink rows, navigates to Pipelines on click, and previews blocking dependencies in DeleteResourceDialog', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');

    const connectionsSection = await screen.findByRole('region', { name: /source connections/i });
    const sinksSection = screen.getByRole('region', { name: /target sinks/i });
    await within(connectionsSection).findByText('claims-postgres');
    await within(sinksSection).findByText('clickhouse-lower-env');

    // Usage badges appear once pipelines load and show counts or Unused.
    const sinkUsageBtn = await within(sinksSection).findByRole('button', {
      name: /view \d+ pipelines? using clickhouse-lower-env/i,
    });
    expect(sinkUsageBtn).toBeInTheDocument();

    // Opening delete dialog on a referenced source connection shows Blocking dependencies before submit.
    await user.click(
      within(connectionsSection).getByRole('button', { name: /^delete clinical-backups-s3$/i }),
    );
    const deleteDialog = screen.getByRole('dialog', { name: /delete source connection/i });
    const impactStatusRegion = within(deleteDialog).getByRole('status');
    expect(impactStatusRegion).toHaveAttribute('aria-live', 'polite');
    expect(impactStatusRegion).toHaveAttribute('aria-atomic', 'true');
    const impactSummary = within(impactStatusRegion).getByTestId('delete-impact-summary');
    expect(impactSummary).toHaveTextContent(/blocking dependencies \(\d+\)/i);
    expect(impactSummary).toHaveTextContent(/pipelines \(\d+\):/i);
    expect(impactSummary).toHaveTextContent(/policies \(\d+\):/i);
    expect(impactSummary).toHaveTextContent(/snapshots \(\d+\):/i);
    await user.click(within(deleteDialog).getByRole('button', { name: /^cancel$/i }));

    // Clicking a pipeline usage badge navigates to the Pipelines screen.
    await user.click(sinkUsageBtn);
    expect(
      await screen.findByRole('heading', { name: /^pipelines/i, level: 1 }),
    ).toBeInTheDocument();
  });

  it('omits usage badges and shows a fallback note in DeleteResourceDialog when pipelines or policies queries fail', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'Pipelines offline' } },
          { status: 500 },
        ),
      ),
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'Policies offline' } },
          { status: 500 },
        ),
      ),
    );

    renderAppAs('casey.admin', 'connections');
    const sinksSection = await screen.findByRole('region', { name: /target sinks/i });
    await within(sinksSection).findByText('clickhouse-lower-env');

    // Usage badges are omitted when pipelinesQuery fails.
    await waitFor(() => {
      expect(
        within(sinksSection).queryByRole('button', { name: /view \d+ pipelines? using/i }),
      ).not.toBeInTheDocument();
      expect(within(sinksSection).queryByText('Unused')).not.toBeInTheDocument();
    });

    // Delete dialog for a sink shows an explicit note instead of claiming zero dependencies.
    await user.click(
      within(sinksSection).getByRole('button', { name: /^delete clickhouse-lower-env$/i }),
    );
    const deleteDialog = screen.getByRole('dialog', { name: /delete target sink/i });
    await waitFor(() => {
      expect(within(deleteDialog).getByTestId('delete-impact-note')).toHaveTextContent(
        /unable to verify all dependent pipelines or policies/i,
      );
    });
  });

  it('caps long dependency lists in DeleteResourceDialog with a +N more suffix', async () => {
    const user = userEvent.setup();
    const sinkId = '00000000-0000-4000-8003-000000000001';
    const connId = '00000000-0000-4000-8002-000000000001';
    const basePipeline = {
      connection_id: connId,
      sink_id: sinkId,
      policy_id: '00000000-0000-4000-8008-000000000001',
      policy_version_id: '00000000-0000-4000-8009-000000000001',
      created_by: '00000000-0000-4000-8001-000000000005',
      created_at: '2026-11-02T09:46:00Z',
    };
    server.use(
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json([
          { ...basePipeline, id: '00000000-0000-4000-800b-000000000101', name: 'pipe-alpha' },
          { ...basePipeline, id: '00000000-0000-4000-800b-000000000102', name: 'pipe-beta' },
          { ...basePipeline, id: '00000000-0000-4000-800b-000000000103', name: 'pipe-gamma' },
          { ...basePipeline, id: '00000000-0000-4000-800b-000000000104', name: 'pipe-delta' },
          { ...basePipeline, id: '00000000-0000-4000-800b-000000000105', name: 'pipe-epsilon' },
        ]),
      ),
    );

    renderAppAs('casey.admin', 'connections');
    const sinksSection = await screen.findByRole('region', { name: /target sinks/i });
    await within(sinksSection).findByText('clickhouse-lower-env');
    await within(sinksSection).findByRole('button', {
      name: /view 5 pipelines using clickhouse-lower-env/i,
    });

    await user.click(
      within(sinksSection).getByRole('button', { name: /^delete clickhouse-lower-env$/i }),
    );
    const deleteDialog = screen.getByRole('dialog', { name: /delete target sink/i });
    const impactSummary = within(deleteDialog).getByTestId('delete-impact-summary');
    expect(impactSummary).toHaveTextContent('Pipelines (5):');
    expect(impactSummary).toHaveTextContent('pipe-alpha, pipe-beta, pipe-gamma, +2 more');
    expect(impactSummary).not.toHaveTextContent('pipe-delta');
  });

  it('shows archived-only blocking policies on source and sink deletion while keeping onboarding active-only', async () => {
    const user = userEvent.setup();
    const connId = '00000000-0000-4000-8002-000000000201';
    const sinkId = '00000000-0000-4000-8003-000000000201';
    const conn = {
      id: connId,
      name: 'claims-postgres',
      kind: 'postgres',
      config: { host: 'pg.synthetic.example', database: 'claims' },
      secret_id: null,
      created_at: '2026-12-01T00:00:00Z',
    };
    const sink = {
      id: sinkId,
      name: 'clickhouse-lower-env',
      kind: 'clickhouse',
      object_store_url: null,
      config: {
        endpoint: 'http://clickhouse.synthetic.example:8123',
        database: 'clinical_sandbox',
      },
      secret_id: null,
      created_at: '2026-12-01T00:00:00Z',
    };
    const archivedPolicy = {
      id: '00000000-0000-4000-8008-000000000201',
      name: 'trial-policy',
      description: 'Archived trial policy',
      connection_id: connId,
      sink_id: sinkId,
      environment: 'lower-env',
      target_mode: 'lake',
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-12-01T00:00:00Z',
      archived_at: '2026-12-10T10:00:00Z',
      archived_by: '00000000-0000-4000-8001-000000000002',
    };

    const includeArchivedParams: (string | null)[] = [];
    server.use(
      http.get(`${API_BASE}/governance/readiness`, () =>
        HttpResponse.json({
          has_connections: true,
          has_snapshots: false,
          has_approver: true,
        }),
      ),
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: conn,
            snapshots: [],
            total_snapshot_count: 0,
            discovery_jobs: [],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([conn])),
      http.get(`${API_BASE}/connections/${connId}/snapshots`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([sink])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, ({ request }) => {
        const includeArchived = new URL(request.url).searchParams.get('include_archived');
        includeArchivedParams.push(includeArchived);
        return HttpResponse.json(includeArchived === 'true' ? [archivedPolicy] : []);
      }),
    );

    renderAppAs('casey.admin', 'connections');
    const connectionsSection = await screen.findByRole('region', { name: /source connections/i });
    const sinksSection = screen.getByRole('region', { name: /target sinks/i });
    await within(connectionsSection).findByText('claims-postgres');
    await within(sinksSection).findByText('clickhouse-lower-env');

    // Onboarding stays visible and active-only (archived policy does not count as an active policy).
    expect(await screen.findByRole('region', { name: /next step/i })).toBeInTheDocument();
    expect(includeArchivedParams).not.toContain('true');

    // Source connection deletion fetches include_archived=true and lists the archived blocking policy.
    await user.click(
      within(connectionsSection).getByRole('button', { name: /^delete claims-postgres$/i }),
    );
    const connImpact = await screen.findByTestId('delete-impact-summary');
    const connDialog = screen.getByRole('dialog', { name: /delete source connection/i });
    expect(connImpact).toHaveTextContent('Blocking dependencies (1)');
    expect(connImpact).toHaveTextContent('Archived policies (1):');
    expect(connImpact).toHaveTextContent('trial-policy');
    expect(connImpact).not.toHaveTextContent(/\bPolicies \(\d+\):/);
    expect(includeArchivedParams).toContain('true');
    await user.click(within(connDialog).getByRole('button', { name: /^cancel$/i }));

    // Target sink deletion also lists the archived blocking policy.
    await user.click(
      within(sinksSection).getByRole('button', { name: /^delete clickhouse-lower-env$/i }),
    );
    const sinkImpact = await screen.findByTestId('delete-impact-summary');
    expect(sinkImpact).toHaveTextContent('Blocking dependencies (1)');
    expect(sinkImpact).toHaveTextContent('Archived policies (1):');
    expect(sinkImpact).toHaveTextContent('trial-policy');
  });

  it('shows loading and error fallback notes in DeleteResourceDialog when include_archived=true policies are loading or fail', async () => {
    const user = userEvent.setup();
    const sinkId = '00000000-0000-4000-8003-000000000202';
    const sink = {
      id: sinkId,
      name: 'iceberg-archive-check',
      kind: 'iceberg',
      object_store_url: 's3://synthetic-warehouse/iceberg/',
      config: { namespace: 'archive_check' },
      secret_id: null,
      created_at: '2026-12-01T00:00:00Z',
    };

    let resolveArchivedPolicies!: () => void;
    const archivedPoliciesGate = new Promise<void>((resolve) => {
      resolveArchivedPolicies = resolve;
    });
    let archivedPoliciesRequested = false;
    server.use(
      http.get(`${API_BASE}/connections/overview`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([sink])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, async ({ request }) => {
        const includeArchived = new URL(request.url).searchParams.get('include_archived');
        if (includeArchived !== 'true') {
          return HttpResponse.json([]);
        }
        archivedPoliciesRequested = true;
        await archivedPoliciesGate;
        return HttpResponse.json(
          { error: { code: 'internal', message: 'Archived policies offline' } },
          { status: 500 },
        );
      }),
    );

    renderAppAs('casey.admin', 'connections');
    const sinksSection = await screen.findByRole('region', { name: /target sinks/i });
    await within(sinksSection).findByText('iceberg-archive-check');

    await user.click(
      within(sinksSection).getByRole('button', { name: /^delete iceberg-archive-check$/i }),
    );

    // While include_archived=true is still loading, show checking note instead of zero dependencies.
    expect(await screen.findByTestId('delete-impact-note')).toHaveTextContent(
      /checking dependent pipelines, policies, and snapshots/i,
    );
    const deleteDialog = screen.getByRole('dialog', { name: /delete target sink/i });

    // Once include_archived=true fails, show the fallback warning note.
    await waitFor(() => {
      expect(archivedPoliciesRequested).toBe(true);
    });
    resolveArchivedPolicies();

    await waitFor(() => {
      expect(within(deleteDialog).getByTestId('delete-impact-note')).toHaveTextContent(
        /unable to verify all dependent pipelines or policies/i,
      );
    });
  });

  it('isolates useLiveClock ticks inside ConnectionScanActionButton and ConnectionDiscoveryStatusStrip with 0 snapshot-row re-renders', async () => {
    const startMs = Date.parse('2026-12-26T12:15:00.000Z');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(startMs);

    try {
      const connId = '00000000-0000-4000-8002-000000000977';
      const jobId = '00000000-0000-4000-8019-000000000977';
      const snapshots = [
        {
          id: '00000000-0000-4000-8004-000000000901',
          connection_id: connId,
          snapshot_key: 'clinical_2026_12_26_full.bak',
          database_name: 'ClinicalDB',
          backup_lsn: '42000000010000001',
          content_hash: 'abcdef1234567890abcdef1234567890',
          discovered_at: '2026-12-26T10:00:00.000Z',
        },
        {
          id: '00000000-0000-4000-8004-000000000902',
          connection_id: connId,
          snapshot_key: 'clinical_2026_12_25_full.bak',
          database_name: 'ClinicalDB',
          backup_lsn: '41000000010000001',
          content_hash: '1234567890abcdef1234567890abcdef',
          discovered_at: '2026-12-25T10:00:00.000Z',
        },
        {
          id: '00000000-0000-4000-8004-000000000903',
          connection_id: connId,
          snapshot_key: 'clinical_2026_12_24_full.bak',
          database_name: 'ClinicalDB',
          backup_lsn: '40000000010000001',
          content_hash: 'fedcba0987654321fedcba0987654321',
          discovered_at: '2026-12-24T10:00:00.000Z',
        },
      ];

      let currentJob: DiscoveryJob = {
        id: jobId,
        connection_id: connId,
        status: 'pending',
        trigger_source: 'manual',
        requested_by: '00000000-0000-4000-8001-000000000002',
        lease_owner: null,
        lease_expires_at: null,
        snapshot_id: null,
        tables_discovered: 0,
        suggestions_registered: 0,
        error_detail: null,
        created_at: new Date(startMs).toISOString(),
        started_at: null,
        finished_at: null,
      };

      server.use(
        http.get(`${API_BASE}/connections/overview`, () =>
          HttpResponse.json([
            {
              connection: {
                id: connId,
                name: 'clock-isolation-source',
                kind: 'mssql-bak',
                config: { uri: 's3://synthetic-backups/mssql/clock-isolation/' },
                secret_id: null,
                created_by: '00000000-0000-4000-8001-000000000001',
                created_at: '2026-12-20T00:00:00.000Z',
              },
              snapshots,
              total_snapshot_count: snapshots.length,
              has_more_snapshots: false,
              discovery_jobs: [currentJob],
            },
          ]),
        ),
        http.get(`${API_BASE}/connections/${connId}/snapshots`, () => HttpResponse.json(snapshots)),
        http.get(`${API_BASE}/connections/${connId}/discovery-jobs`, () =>
          HttpResponse.json([currentJob]),
        ),
      );

      const toLocaleStringSpy = vi.spyOn(Date.prototype, 'toLocaleString');
      const outlinedButtonSpy = vi.spyOn(FormControlsModule, 'OutlinedButton');
      const liveClockSpy = vi.spyOn(useLiveClockModule, 'useLiveClock');

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });

      render(
        <QueryClientProvider client={queryClient}>
          <SessionProvider initialSession={issueMockSession('riley.operator')}>
            <RealtimeProvider>
              <ConnectionsSnapshotsScreen onInspectSnapshot={() => {}} />
            </RealtimeProvider>
          </SessionProvider>
        </QueryClientProvider>,
      );

      await screen.findByText('clinical_2026_12_26_full.bak');
      expect(
        screen.getByText(/discovery scan queued — waiting for an active unbak-worker/i),
      ).toBeInTheDocument();
      expect(screen.getByText('just now')).toBeInTheDocument();
      expect(
        screen.getByRole('button', {
          name: /scanning… for snapshots on clock-isolation-source/i,
        }),
      ).toHaveTextContent('Scanning…');

      // Baseline: initial render formatted all 3 snapshot timestamps and rendered 3 Inspect Catalog buttons.
      expect(toLocaleStringSpy.mock.calls.length).toBeGreaterThanOrEqual(snapshots.length);
      expect(outlinedButtonSpy.mock.calls.length).toBeGreaterThanOrEqual(snapshots.length);

      // Clear spies after initial hydration so we measure only clock-tick work.
      toLocaleStringSpy.mockClear();
      outlinedButtonSpy.mockClear();

      // Advance 5 simulated 1,000 ms ticks while pending:
      // status strip updates elapsed time every second with 0 snapshot-row re-renders.
      for (let sec = 1; sec <= 5; sec += 1) {
        act(() => {
          vi.advanceTimersByTime(1_000);
        });
        expect(screen.getByText(`${sec}s ago`)).toBeInTheDocument();
      }
      expect(toLocaleStringSpy).toHaveBeenCalledTimes(0);
      expect(outlinedButtonSpy).toHaveBeenCalledTimes(0);

      // Advance to 14s (1s before WORKER_PENDING_TIMEOUT_MS): still not timed out.
      act(() => {
        vi.advanceTimersByTime(9_000);
      });
      expect(screen.getByText('14s ago')).toBeInTheDocument();
      expect(
        screen.queryByRole('button', {
          name: /scan queued \(no worker\) on clock-isolation-source/i,
        }),
      ).not.toBeInTheDocument();
      expect(toLocaleStringSpy).toHaveBeenCalledTimes(0);
      expect(outlinedButtonSpy).toHaveBeenCalledTimes(0);

      // Advance the 15th second: BOTH scan button and status strip switch to timed-out state in lockstep.
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      const queuedBtn = screen.getByRole('button', {
        name: /scan queued \(no worker\) on clock-isolation-source/i,
      });
      expect(queuedBtn).toHaveAttribute('aria-disabled', 'true');
      const timeoutMessage = screen.getByText(/has picked up this scan yet/i);
      expect(timeoutMessage).toHaveTextContent(
        /no active unbak-worker has picked up this scan yet/i,
      );
      expect(screen.getByText('Queued 15s ago')).toBeInTheDocument();
      expect(toLocaleStringSpy).toHaveBeenCalledTimes(0);
      expect(outlinedButtonSpy).toHaveBeenCalledTimes(0);

      // Subsequent ticks after pendingTimedOut: ConnectionScanActionButton is unsubscribed,
      // so only ConnectionDiscoveryStatusStrip ticks (1 useLiveClock call per tick) with 0 snapshot-row re-renders.
      liveClockSpy.mockClear();
      for (let sec = 16; sec <= 18; sec += 1) {
        act(() => {
          vi.advanceTimersByTime(1_000);
        });
        expect(screen.getByText(`Queued ${sec}s ago`)).toBeInTheDocument();
      }
      expect(toLocaleStringSpy).toHaveBeenCalledTimes(0);
      expect(outlinedButtonSpy).toHaveBeenCalledTimes(0);
      expect(liveClockSpy).toHaveBeenCalledTimes(3);
      expect(liveClockSpy).toHaveBeenNthCalledWith(1, true);
      expect(liveClockSpy).toHaveBeenNthCalledWith(2, true);
      expect(liveClockSpy).toHaveBeenNthCalledWith(3, true);

      // Transition job to leased: scan button unsubscribes from useLiveClock while status strip keeps ticking.
      const leasedAtMs = Date.now();
      currentJob = {
        ...currentJob,
        status: 'leased',
        lease_owner: 'worker-01',
        started_at: new Date(leasedAtMs).toISOString(),
      };
      await act(async () => {
        await queryClient.invalidateQueries({
          queryKey: ['connections', connId, 'discovery-jobs'],
        });
      });

      await screen.findByText(/scanning source via/i);
      expect(
        screen.getByRole('button', {
          name: /scanning… for snapshots on clock-isolation-source/i,
        }),
      ).toHaveTextContent('Scanning…');

      toLocaleStringSpy.mockClear();
      outlinedButtonSpy.mockClear();
      liveClockSpy.mockClear();

      for (let sec = 1; sec <= 3; sec += 1) {
        act(() => {
          vi.advanceTimersByTime(1_000);
        });
        expect(screen.getByText(`${sec}s ago`)).toBeInTheDocument();
      }
      // Zero snapshot-row re-renders and only ConnectionDiscoveryStatusStrip ticks (1 call per tick).
      expect(toLocaleStringSpy).toHaveBeenCalledTimes(0);
      expect(outlinedButtonSpy).toHaveBeenCalledTimes(0);
      expect(liveClockSpy).toHaveBeenCalledTimes(3);
      expect(liveClockSpy).toHaveBeenNthCalledWith(1, true);
      expect(liveClockSpy).toHaveBeenNthCalledWith(2, true);
      expect(liveClockSpy).toHaveBeenNthCalledWith(3, true);

      // Transition job to completed: both leaf components unsubscribe and no 1s interval remains.
      currentJob = {
        ...currentJob,
        status: 'completed',
        snapshot_id: snapshots[0]?.id ?? null,
        tables_discovered: 12,
        finished_at: new Date(Date.now()).toISOString(),
      };
      await act(async () => {
        await queryClient.invalidateQueries({
          queryKey: ['connections', connId, 'discovery-jobs'],
        });
      });

      await waitFor(() => {
        expect(screen.queryByText(/scanning source via/i)).not.toBeInTheDocument();
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('blocks test, create, and update requests with invalid custom worker zones, focuses the custom input, and submits normalized zones once fixed', async () => {
    const user = userEvent.setup();
    const submittedConnectionPayloads: Array<Record<string, unknown>> = [];
    const submittedSinkPayloads: Array<Record<string, unknown>> = [];
    let testConnectionCalls = 0;
    let testSinkCalls = 0;

    server.use(
      http.post(`${API_BASE}/connections/test`, () => {
        testConnectionCalls += 1;
        return HttpResponse.json({
          status: 'ok',
          latency_ms: 12,
          message: 'ok',
        });
      }),
      http.post(`${API_BASE}/connections`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        submittedConnectionPayloads.push(body);
        return HttpResponse.json(
          {
            id: 'conn-zone-created',
            name: body.name,
            kind: body.kind,
            config: body.config,
            secret_id: body.secret_id ?? null,
            ssh_tunnel_secret_id: body.ssh_tunnel_secret_id ?? null,
            worker_zone: body.worker_zone ?? null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          { status: 201 },
        );
      }),
      http.patch(`${API_BASE}/connections/:id`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        submittedConnectionPayloads.push({ id: params.id, ...body });
        return HttpResponse.json({
          id: params.id,
          name: body.name,
          kind: body.kind,
          config: body.config,
          secret_id: body.secret_id ?? null,
          ssh_tunnel_secret_id: body.ssh_tunnel_secret_id ?? null,
          worker_zone: body.worker_zone ?? null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
      }),
      http.post(`${API_BASE}/sinks/test`, () => {
        testSinkCalls += 1;
        return HttpResponse.json({
          status: 'ok',
          latency_ms: 10,
          message: 'ok',
        });
      }),
      http.post(`${API_BASE}/sinks`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        submittedSinkPayloads.push(body);
        return HttpResponse.json(
          {
            id: 'sink-zone-created',
            name: body.name,
            kind: body.kind,
            config: body.config,
            object_store_url: body.object_store_url ?? null,
            secret_id: body.secret_id ?? null,
            ssh_tunnel_secret_id: body.ssh_tunnel_secret_id ?? null,
            worker_zone: body.worker_zone ?? null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('riley.operator', 'connections');
    await screen.findByText('clickhouse-lower-env');

    // 1. Add Source Connection: invalid custom zone blocks Test Connection and Save Source Connection.
    await user.click(screen.getByRole('button', { name: /add source/i }));
    const connForm = screen.getByRole('form', { name: /register source connection/i });
    await user.type(await within(connForm).findByLabelText(/connection name/i), 'vpc-zone-source');
    const backupUriInput = within(connForm).getByLabelText(/backup uri/i);
    await user.click(backupUriInput);
    await user.paste('s3://synthetic-backups/vpc/');

    const connZoneSelect = within(connForm).getByTestId('add-conn-worker-zone-select');
    await user.selectOptions(connZoneSelect, '__custom__');
    const connCustomInput = within(connForm).getByTestId('add-conn-worker-zone-custom-input');
    await user.type(connCustomInput, '-bad_zone');

    expect(connCustomInput).toHaveAttribute('aria-invalid', 'true');
    expect(
      within(connForm).queryByTestId('add-conn-worker-zone-zero-online-warning'),
    ).not.toBeInTheDocument();

    await user.click(within(connForm).getByRole('button', { name: /test connection/i }));
    expect(testConnectionCalls).toBe(0);
    expect(connCustomInput).toHaveFocus();
    expect(connCustomInput).toHaveValue('-bad_zone');

    const saveConnBtn = within(connForm).getByRole('button', { name: /save source connection/i });
    expect(saveConnBtn).toHaveAttribute('aria-disabled', 'true');
    await user.click(saveConnBtn);
    expect(submittedConnectionPayloads).toHaveLength(0);

    // Fix to mixed-case valid zone -> clears error and submits normalized lowercase zone.
    await user.clear(connCustomInput);
    await user.type(connCustomInput, 'AP-South-1');
    expect(connCustomInput).not.toHaveAttribute('aria-invalid');

    await user.click(within(connForm).getByRole('button', { name: /save source connection/i }));
    await waitFor(() => {
      expect(submittedConnectionPayloads).toHaveLength(1);
    });
    expect(submittedConnectionPayloads[0]?.worker_zone).toBe('ap-south-1');

    // 2. Edit Source Connection: invalid trailing-hyphen zone blocks Save Changes.
    const sourcesSection = screen.getByRole('region', { name: /source connections/i });
    const editButtons = within(sourcesSection).getAllByRole('button', { name: /^edit\b/i });
    await user.click(editButtons[0]!);
    const editConnForm = within(sourcesSection).getByRole('form', {
      name: /edit source connection/i,
    });
    const editConnSelect = await within(editConnForm).findByLabelText(
      /^worker zone \(optional\)$/i,
    );
    await user.selectOptions(editConnSelect, '__custom__');
    const editConnCustomInput = within(editConnForm).getByLabelText(
      /worker zone \(optional\) custom name/i,
    );
    await user.clear(editConnCustomInput);
    await user.type(editConnCustomInput, 'us-east-');

    const saveEditConnBtn = within(editConnForm).getByRole('button', { name: /save changes/i });
    expect(saveEditConnBtn).toHaveAttribute('aria-disabled', 'true');
    await user.click(saveEditConnBtn);
    expect(submittedConnectionPayloads).toHaveLength(1);
    expect(editConnCustomInput).toHaveValue('us-east-');

    await user.click(within(editConnForm).getByRole('button', { name: /^cancel$/i }));
    const discardDialog = await screen.findByRole('dialog');
    await user.click(within(discardDialog).getByRole('button', { name: /discard/i }));

    // 3. Add Target Sink: invalid custom zone blocks Test Sink and Save Target Sink, then fixed value submits normalized.
    await user.click(screen.getByRole('button', { name: /add sink/i }));
    const sinkForm = screen.getByRole('form', { name: /register target sink/i });
    await user.type(await within(sinkForm).findByLabelText(/sink name/i), 'vpc-zone-sink');
    const endpointInput = within(sinkForm).getByLabelText(/endpoint url/i);
    await user.click(endpointInput);
    await user.paste('https://ch.synthetic.example:8443');
    await user.type(within(sinkForm).getByLabelText(/^database$/i), 'analytics');

    const sinkZoneSelect = within(sinkForm).getByTestId('add-sink-worker-zone-select');
    await user.selectOptions(sinkZoneSelect, '__custom__');
    const sinkCustomInput = within(sinkForm).getByTestId('add-sink-worker-zone-custom-input');
    await user.type(sinkCustomInput, 'us-east-');

    await user.click(within(sinkForm).getByRole('button', { name: /test sink/i }));
    expect(testSinkCalls).toBe(0);
    expect(sinkCustomInput).toHaveFocus();

    const saveSinkBtn = within(sinkForm).getByRole('button', { name: /^save sink$/i });
    expect(saveSinkBtn).toHaveAttribute('aria-disabled', 'true');
    await user.click(saveSinkBtn);
    expect(submittedSinkPayloads).toHaveLength(0);

    await user.clear(sinkCustomInput);
    await user.type(sinkCustomInput, 'AP-South-1');
    await user.click(within(sinkForm).getByRole('button', { name: /^save sink$/i }));
    await waitFor(() => {
      expect(submittedSinkPayloads).toHaveLength(1);
    });
    expect(submittedSinkPayloads[0]?.worker_zone).toBe('ap-south-1');
  });

  it('scopes Next step dismissal per workspace so dismissing in Workspace A keeps it active in Workspace B', async () => {
    const user = userEvent.setup();
    const FINANCE_WORKSPACE_ID = '00000000-0000-0000-0000-000000000002';
    window.localStorage.clear();

    server.use(
      http.get(`${API_BASE}/connections/overview`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
    );

    const baseSession = issueMockSession('casey.admin');
    const adminSession = {
      ...baseSession,
      user: { ...baseSession.user, active_workspace_id: DEFAULT_WORKSPACE_ID },
    };
    render(<App initialScreen="connections" initialSession={adminSession} />);

    // Dismiss Next step in Default Workspace (Workspace A)
    const onboardingDefault = await screen.findByRole('region', { name: /next step/i });
    await user.click(within(onboardingDefault).getByRole('button', { name: /dismiss next step/i }));
    expect(screen.queryByRole('region', { name: /next step/i })).not.toBeInTheDocument();
    expect(
      window.localStorage.getItem(
        `unbak.onboardingDismissed.v2:${adminSession.user.id}:${DEFAULT_WORKSPACE_ID}`,
      ),
    ).toBe('true');
    expect(
      window.localStorage.getItem(
        `unbak.onboardingDismissed.v2:${adminSession.user.id}:${FINANCE_WORKSPACE_ID}`,
      ),
    ).toBeNull();

    // Switch to Finance Analytics (Workspace B): Next step checklist must still be visible
    await user.click(screen.getByRole('button', { name: /switch workspace/i }));
    const wsMenu = await screen.findByRole('menu', { name: /workspaces/i });
    await user.click(within(wsMenu).getByRole('menuitemradio', { name: /finance analytics/i }));

    await waitFor(() => {
      expect(screen.getByTestId('active-workspace-pill')).toHaveTextContent(
        'Workspace: Finance Analytics',
      );
    });
    expect(await screen.findByRole('region', { name: /next step/i })).toBeInTheDocument();

    // Switch back to Default Workspace (Workspace A): Next step remains dismissed
    await user.click(screen.getByRole('button', { name: /switch workspace/i }));
    const wsMenuBack = await screen.findByRole('menu', { name: /workspaces/i });
    await user.click(within(wsMenuBack).getByRole('menuitemradio', { name: /default workspace/i }));

    await waitFor(() => {
      expect(screen.getByTestId('active-workspace-pill')).toHaveTextContent(
        'Workspace: Default Workspace',
      );
    });
    const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
    expect(
      await within(sourcesSection).findByText('No source connections yet'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /next step/i })).not.toBeInTheDocument();
  });
});
