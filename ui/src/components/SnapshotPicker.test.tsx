import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';
import { SnapshotPicker, type SnapshotSelection } from './SnapshotPicker';

function renderPicker() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });

  function Harness() {
    const [selection, setSelection] = useState<SnapshotSelection>({
      connectionId: null,
      snapshotId: null,
    });
    return <SnapshotPicker idPrefix="test" value={selection} onChange={setSelection} />;
  }

  return render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
}

describe('SnapshotPicker', () => {
  it('shows a disabled Loading… option instead of No connections while connections are loading', async () => {
    server.use(
      http.get(`${API_BASE}/connections`, async () => {
        await delay(120);
        return HttpResponse.json([
          {
            id: 'conn-1',
            name: 'clinical-s3',
            kind: 'mssql-bak',
            config: { bucket: 's3://clinical' },
            secret_id: null,
            created_at: '2026-12-01T00:00:00Z',
          },
        ]);
      }),
      http.get(`${API_BASE}/connections/conn-1/snapshots`, () =>
        HttpResponse.json([
          {
            id: 'snap-1',
            connection_id: 'conn-1',
            snapshot_key: 'nightly-2026-12-01.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
    );

    renderPicker();

    const connSelect = screen.getByLabelText('Connection');
    expect(connSelect).toBeDisabled();
    expect(connSelect).toHaveTextContent('Loading…');
    expect(connSelect).not.toHaveTextContent('No connections');

    await waitFor(() => expect(connSelect).toBeEnabled());
    expect(screen.getByRole('option', { name: 'clinical-s3' })).toBeInTheDocument();
  });

  it('surfaces inline error with Retry when connections fail to load and recovers on retry', async () => {
    const user = userEvent.setup();
    let fail = true;

    server.use(
      http.get(`${API_BASE}/connections`, () => {
        if (fail) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Connections store unreachable' } },
            { status: 500 },
          );
        }
        return HttpResponse.json([
          {
            id: 'conn-1',
            name: 'recovered-source',
            kind: 'postgres',
            config: { host: 'db.example' },
            secret_id: null,
            created_at: '2026-12-01T00:00:00Z',
          },
        ]);
      }),
      http.get(`${API_BASE}/connections/conn-1/snapshots`, () => HttpResponse.json([])),
    );

    renderPicker();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/unable to load connections/i);
    expect(alert).toHaveTextContent('Connections store unreachable');
    expect(screen.getByLabelText('Connection')).toHaveTextContent('Unable to load connections');

    fail = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: 'recovered-source' })).toBeInTheDocument(),
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('surfaces inline error with Retry when snapshots fail to load and recovers on retry', async () => {
    const user = userEvent.setup();
    let failSnapshots = true;

    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: 'conn-1',
            name: 'clinical-s3',
            kind: 'mssql-bak',
            config: { bucket: 's3://clinical' },
            secret_id: null,
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/conn-1/snapshots`, () => {
        if (failSnapshots) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Snapshot index offline' } },
            { status: 500 },
          );
        }
        return HttpResponse.json([
          {
            id: 'snap-1',
            connection_id: 'conn-1',
            snapshot_key: 'nightly-2026-12-01.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-01T00:00:00Z',
          },
        ]);
      }),
    );

    renderPicker();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/unable to load snapshots/i);
    expect(alert).toHaveTextContent('Snapshot index offline');
    expect(screen.getByLabelText('Snapshot')).toHaveTextContent('Unable to load snapshots');

    failSnapshots = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(
        screen.getByRole('option', { name: 'ClinicalDB · nightly-2026-12-01.bak' }),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
