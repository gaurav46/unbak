import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';
import {
  SnapshotPicker,
  type SnapshotChangeOptions,
  type SnapshotSelection,
} from './SnapshotPicker';

function renderPicker(
  initial: SnapshotSelection = { connectionId: null, snapshotId: null },
  onChangeSpy?: (next: SnapshotSelection, options?: SnapshotChangeOptions) => void,
) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });

  function Harness() {
    const [selection, setSelection] = useState<SnapshotSelection>(initial);
    return (
      <SnapshotPicker
        idPrefix="test"
        value={selection}
        onChange={(next, options) => {
          onChangeSpy?.(next, options);
          setSelection(next);
        }}
      />
    );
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

  it('keeps focus on Retry with aria-disabled and aria-busy during a delayed refetch and restores focus to Connection select on recovery', async () => {
    const user = userEvent.setup();
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
    let mode: 'initial' | 'fail' | 'recover' = 'initial';
    let releaseRetry: (() => void) | undefined;
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });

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
            latest_snapshot_id: 'snap-1',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/conn-1/snapshots`, async () => {
        if (mode === 'fail') {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Snapshot index offline' } },
            { status: 500 },
          );
        }
        if (mode === 'recover') {
          await retryGate;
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

    function Harness() {
      const [selection, setSelection] = useState<SnapshotSelection>({
        connectionId: null,
        snapshotId: null,
      });
      return <SnapshotPicker idPrefix="test" value={selection} onChange={setSelection} />;
    }

    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText('Snapshot')).toHaveValue('snap-1');
    });

    // Trigger a failed refetch while stale snapshot data is cached so query.error remains set during retry.
    mode = 'fail';
    await client.refetchQueries({ queryKey: ['connections', 'conn-1', 'snapshots'] });

    await screen.findByRole('alert');
    const retryButton = screen.getByRole('button', { name: 'Retry' });

    mode = 'recover';
    await user.click(retryButton);

    await waitFor(() => {
      expect(retryButton).toHaveAttribute('aria-disabled', 'true');
      expect(retryButton).toHaveAttribute('aria-busy', 'true');
    });
    expect(retryButton).not.toBeDisabled();
    expect(retryButton).toHaveTextContent('Retrying…');
    expect(retryButton).toHaveFocus();

    releaseRetry?.();

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
    expect(screen.getByLabelText('Connection')).toHaveFocus();
  });

  it('keeps focus on Retry when a refetch fails again', async () => {
    const user = userEvent.setup();
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
    let mode: 'initial' | 'fail' | 'fail-delayed' = 'initial';
    let releaseRetry: (() => void) | undefined;
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });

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
            latest_snapshot_id: 'snap-1',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/conn-1/snapshots`, async () => {
        if (mode === 'fail') {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Still unreachable' } },
            { status: 500 },
          );
        }
        if (mode === 'fail-delayed') {
          await retryGate;
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Still unreachable' } },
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

    function Harness() {
      const [selection, setSelection] = useState<SnapshotSelection>({
        connectionId: null,
        snapshotId: null,
      });
      return <SnapshotPicker idPrefix="test" value={selection} onChange={setSelection} />;
    }

    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText('Snapshot')).toHaveValue('snap-1');
    });

    mode = 'fail';
    await client.refetchQueries({ queryKey: ['connections', 'conn-1', 'snapshots'] });

    await screen.findByRole('alert');
    const retryButton = screen.getByRole('button', { name: 'Retry' });

    mode = 'fail-delayed';
    await user.click(retryButton);
    await waitFor(() => {
      expect(retryButton).toHaveAttribute('aria-busy', 'true');
      expect(retryButton).toHaveAttribute('aria-disabled', 'true');
    });
    expect(retryButton).toHaveFocus();

    releaseRetry?.();

    await waitFor(() => {
      expect(retryButton).not.toHaveAttribute('aria-busy');
    });
    expect(retryButton).not.toHaveAttribute('aria-disabled');
    expect(retryButton).toHaveTextContent('Retry');
    expect(retryButton).toHaveFocus();
  });

  it('moves focus to Connection select after activating Switch Connection', async () => {
    const user = userEvent.setup();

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
            latest_snapshot_id: 'snap-1',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/snap-missing/catalog`, () =>
        HttpResponse.json(
          { error: { code: 'not_found', message: 'Snapshot not found' } },
          { status: 404 },
        ),
      ),
      http.get(`${API_BASE}/connections/conn-1/snapshots`, () =>
        HttpResponse.json([
          {
            id: 'snap-1',
            connection_id: 'conn-1',
            snapshot_key: 'clinical-2026-12-01.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
    );

    renderPicker({ connectionId: null, snapshotId: 'snap-missing' });

    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Switch Connection' }));

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
    expect(screen.getByLabelText('Connection')).toHaveValue('conn-1');
    expect(screen.getByLabelText('Connection')).toHaveFocus();
  });

  it('moves focus to Connection select after Switch Connection when the target connection has a cached snapshots error', async () => {
    const user = userEvent.setup();
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });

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
            latest_snapshot_id: 'snap-1',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/snap-missing/catalog`, () =>
        HttpResponse.json(
          { error: { code: 'not_found', message: 'Snapshot not found' } },
          { status: 404 },
        ),
      ),
      http.get(`${API_BASE}/connections/conn-1/snapshots`, () =>
        HttpResponse.json(
          { error: { code: 'unavailable', message: 'Snapshot index offline' } },
          { status: 500 },
        ),
      ),
    );

    // Pre-populate a cached snapshots error for conn-1 so switching keeps pickerError mounted.
    await client
      .fetchQuery({
        queryKey: ['connections', 'conn-1', 'snapshots'],
        queryFn: () => Promise.reject(new Error('Snapshot index offline')),
      })
      .catch(() => undefined);

    function Harness() {
      const [selection, setSelection] = useState<SnapshotSelection>({
        connectionId: null,
        snapshotId: 'snap-missing',
      });
      return <SnapshotPicker idPrefix="test" value={selection} onChange={setSelection} />;
    }

    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );

    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Switch Connection' }));

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Switch Connection' })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('alert')).toHaveTextContent(/unable to load snapshots/i);
    expect(screen.getByLabelText('Connection')).toHaveFocus();
  });

  it('resolves owning connection via catalog endpoint for snapshot-only deep links without clearing snapshotId', async () => {
    const onChangeSpy = vi.fn();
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
          {
            id: 'conn-2',
            name: 'claims-pg',
            kind: 'postgres',
            config: { host: 'claims.example' },
            secret_id: null,
            created_at: '2026-12-02T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/snap-claims/catalog`, () =>
        HttpResponse.json({
          snapshot: {
            id: 'snap-claims',
            connection_id: 'conn-2',
            snapshot_key: 'claims@2026-12-05.bak',
            database_name: 'ClaimsDB',
            discovered_at: '2026-12-05T00:00:00Z',
          },
          tables: [],
        }),
      ),
      http.get(`${API_BASE}/connections/conn-2/snapshots`, () =>
        HttpResponse.json([
          {
            id: 'snap-claims',
            connection_id: 'conn-2',
            snapshot_key: 'claims@2026-12-05.bak',
            database_name: 'ClaimsDB',
            discovered_at: '2026-12-05T00:00:00Z',
          },
        ]),
      ),
    );

    renderPicker({ connectionId: null, snapshotId: 'snap-claims' }, onChangeSpy);

    await waitFor(() => {
      expect(screen.getByLabelText('Connection')).toHaveValue('conn-2');
      expect(screen.getByLabelText('Snapshot')).toHaveValue('snap-claims');
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(onChangeSpy).toHaveBeenCalledWith(
      { connectionId: 'conn-2', snapshotId: 'snap-claims' },
      { replace: true },
    );
    // Snapshot was never clobbered to null during resolution.
    expect(onChangeSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ snapshotId: null }),
      expect.anything(),
    );
  });

  it('shows honest placeholders while resolving a deep-linked snapshot owner', async () => {
    let releaseCatalog: (() => void) | undefined;
    const catalogGate = new Promise<void>((resolve) => {
      releaseCatalog = resolve;
    });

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
            latest_snapshot_id: 'snap-1',
          },
          {
            id: 'conn-2',
            name: 'claims-pg',
            kind: 'postgres',
            config: { host: 'claims.example' },
            secret_id: null,
            created_at: '2026-12-02T00:00:00Z',
            latest_snapshot_id: 'snap-claims',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/snap-claims/catalog`, async () => {
        await catalogGate;
        return HttpResponse.json({
          snapshot: {
            id: 'snap-claims',
            connection_id: 'conn-2',
            snapshot_key: 'claims@2026-12-05.bak',
            database_name: 'ClaimsDB',
            discovered_at: '2026-12-05T00:00:00Z',
          },
          tables: [],
        });
      }),
      http.get(`${API_BASE}/connections/conn-2/snapshots`, () =>
        HttpResponse.json([
          {
            id: 'snap-claims',
            connection_id: 'conn-2',
            snapshot_key: 'claims@2026-12-05.bak',
            database_name: 'ClaimsDB',
            discovered_at: '2026-12-05T00:00:00Z',
          },
        ]),
      ),
    );

    renderPicker({ connectionId: null, snapshotId: 'snap-claims' });

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Select a connection…' })).toBeDisabled();
    });
    expect(screen.getByLabelText('Connection')).toHaveValue('');
    const snapSelect = screen.getByLabelText('Snapshot');
    expect(snapSelect).toBeDisabled();
    expect(snapSelect).toHaveTextContent('Resolving snapshot…');
    expect(snapSelect).not.toHaveTextContent('No snapshots discovered');

    releaseCatalog?.();
    await waitFor(() => {
      expect(screen.getByLabelText('Connection')).toHaveValue('conn-2');
      expect(screen.getByLabelText('Snapshot')).toHaveValue('snap-claims');
    });
  });

  it('preserves deep-linked snapshotId on 500 catalog error and recovers on Retry without replace overwrite', async () => {
    const user = userEvent.setup();
    const onChangeSpy = vi.fn();
    let failCatalog = true;
    let releaseRetry: (() => void) | undefined;
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });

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
            latest_snapshot_id: 'snap-1',
          },
          {
            id: 'conn-2',
            name: 'claims-pg',
            kind: 'postgres',
            config: { host: 'claims.example' },
            secret_id: null,
            created_at: '2026-12-02T00:00:00Z',
            latest_snapshot_id: 'snap-claims',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/snap-claims/catalog`, async () => {
        if (failCatalog) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Catalog service temporarily unavailable' } },
            { status: 500 },
          );
        }
        await retryGate;
        return HttpResponse.json({
          snapshot: {
            id: 'snap-claims',
            connection_id: 'conn-2',
            snapshot_key: 'claims@2026-12-05.bak',
            database_name: 'ClaimsDB',
            discovered_at: '2026-12-05T00:00:00Z',
          },
          tables: [],
        });
      }),
      http.get(`${API_BASE}/connections/conn-2/snapshots`, () =>
        HttpResponse.json([
          {
            id: 'snap-claims',
            connection_id: 'conn-2',
            snapshot_key: 'claims@2026-12-05.bak',
            database_name: 'ClaimsDB',
            discovered_at: '2026-12-05T00:00:00Z',
          },
        ]),
      ),
    );

    renderPicker({ connectionId: null, snapshotId: 'snap-claims' }, onChangeSpy);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/unable to load deep-linked snapshot/i);
    expect(alert).toHaveTextContent('Catalog service temporarily unavailable');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Switch Connection' })).toBeEnabled();

    const connSelect = screen.getByLabelText('Connection');
    expect(connSelect).toBeEnabled();
    expect(connSelect).toHaveValue('');
    expect(screen.getByRole('option', { name: 'Select a connection…' })).toBeDisabled();

    const snapSelect = screen.getByLabelText('Snapshot');
    expect(snapSelect).toBeDisabled();
    expect(snapSelect).toHaveTextContent('Unable to resolve snapshot');
    expect(snapSelect).not.toHaveTextContent('No snapshots discovered');

    // Deep link and browser history must not be overwritten on error.
    expect(onChangeSpy).not.toHaveBeenCalled();

    failCatalog = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Snapshot')).toHaveTextContent('Resolving snapshot…');
    });
    expect(screen.getByLabelText('Snapshot')).toBeDisabled();
    expect(onChangeSpy).not.toHaveBeenCalled();

    releaseRetry?.();
    await waitFor(() => {
      expect(screen.getByLabelText('Connection')).toHaveValue('conn-2');
      expect(screen.getByLabelText('Snapshot')).toHaveValue('snap-claims');
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(onChangeSpy).toHaveBeenCalledTimes(1);
    expect(onChangeSpy).toHaveBeenCalledWith(
      { connectionId: 'conn-2', snapshotId: 'snap-claims' },
      { replace: true },
    );
  });

  it('preserves deep-linked snapshotId on 404 catalog error and switches to first connection when requested', async () => {
    const user = userEvent.setup();
    const onChangeSpy = vi.fn();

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
            latest_snapshot_id: 'snap-1',
          },
          {
            id: 'conn-2',
            name: 'claims-pg',
            kind: 'postgres',
            config: { host: 'claims.example' },
            secret_id: null,
            created_at: '2026-12-02T00:00:00Z',
            latest_snapshot_id: 'snap-2',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/snap-missing/catalog`, () =>
        HttpResponse.json(
          { error: { code: 'not_found', message: 'Snapshot not found' } },
          { status: 404 },
        ),
      ),
      http.get(`${API_BASE}/connections/conn-1/snapshots`, () =>
        HttpResponse.json([
          {
            id: 'snap-1',
            connection_id: 'conn-1',
            snapshot_key: 'clinical-2026-12-01.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
    );

    renderPicker({ connectionId: null, snapshotId: 'snap-missing' }, onChangeSpy);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/unable to load deep-linked snapshot/i);
    expect(alert).toHaveTextContent('Snapshot not found');
    expect(screen.getByLabelText('Snapshot')).toHaveTextContent('Unable to resolve snapshot');
    expect(onChangeSpy).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Switch Connection' }));

    expect(onChangeSpy).toHaveBeenCalledWith(
      { connectionId: 'conn-1', snapshotId: 'snap-1' },
      undefined,
    );
    await waitFor(() => {
      expect(screen.getByLabelText('Connection')).toHaveValue('conn-1');
      expect(screen.getByLabelText('Snapshot')).toHaveValue('snap-1');
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('recovers stale/deleted connectionId to the first valid connection without an error banner', async () => {
    const onChangeSpy = vi.fn();
    let staleSnapshotsRequested = false;

    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: 'conn-valid',
            name: 'clinical-s3',
            kind: 'mssql-bak',
            config: { bucket: 's3://clinical' },
            secret_id: null,
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/conn-deleted/snapshots`, () => {
        staleSnapshotsRequested = true;
        return HttpResponse.json(
          { error: { code: 'not_found', message: 'Connection not found' } },
          { status: 404 },
        );
      }),
      http.get(`${API_BASE}/connections/conn-valid/snapshots`, () =>
        HttpResponse.json([
          {
            id: 'snap-valid',
            connection_id: 'conn-valid',
            snapshot_key: 'nightly-valid.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-05T00:00:00Z',
          },
        ]),
      ),
    );

    renderPicker({ connectionId: 'conn-deleted', snapshotId: null }, onChangeSpy);

    await waitFor(() => {
      expect(screen.getByLabelText('Connection')).toHaveValue('conn-valid');
      expect(screen.getByLabelText('Snapshot')).toHaveValue('snap-valid');
    });
    expect(staleSnapshotsRequested).toBe(false);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(onChangeSpy).toHaveBeenCalledWith(
      { connectionId: 'conn-valid', snapshotId: null },
      { replace: true },
    );
  });

  it('selects default connection and latest_snapshot_id in a single onChange commit on cold load', async () => {
    const onChangeSpy = vi.fn();
    let releaseSnapshots: (() => void) | undefined;
    const snapshotsGate = new Promise<void>((resolve) => {
      releaseSnapshots = resolve;
    });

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
            latest_snapshot_id: 'snap-latest',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/conn-1/snapshots`, async () => {
        await snapshotsGate;
        return HttpResponse.json([
          {
            id: 'snap-older',
            connection_id: 'conn-1',
            snapshot_key: 'nightly-2026-12-01.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-01T00:00:00Z',
          },
          {
            id: 'snap-latest',
            connection_id: 'conn-1',
            snapshot_key: 'nightly-2026-12-05.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-05T00:00:00Z',
          },
        ]);
      }),
    );

    renderPicker({ connectionId: null, snapshotId: null }, onChangeSpy);

    // Default selection emits both connectionId and snapshotId before snapshots resolve.
    await waitFor(() => {
      expect(onChangeSpy).toHaveBeenCalledTimes(1);
    });
    expect(onChangeSpy).toHaveBeenCalledWith(
      { connectionId: 'conn-1', snapshotId: 'snap-latest' },
      { replace: true },
    );

    // Releasing snapshots populates the dropdown without issuing a second onChange call.
    releaseSnapshots?.();
    await waitFor(() => {
      expect(screen.getByLabelText('Snapshot')).toHaveValue('snap-latest');
    });
    expect(onChangeSpy).toHaveBeenCalledTimes(1);
  });

  it('selects the chosen connection latest_snapshot_id immediately on connection switch', async () => {
    const user = userEvent.setup();
    const onChangeSpy = vi.fn();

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
            latest_snapshot_id: 'snap-1',
          },
          {
            id: 'conn-2',
            name: 'claims-pg',
            kind: 'postgres',
            config: { host: 'claims.example' },
            secret_id: null,
            created_at: '2026-12-02T00:00:00Z',
            latest_snapshot_id: 'snap-2',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/conn-1/snapshots`, () =>
        HttpResponse.json([
          {
            id: 'snap-1',
            connection_id: 'conn-1',
            snapshot_key: 'clinical-2026-12-01.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/conn-2/snapshots`, () =>
        HttpResponse.json([
          {
            id: 'snap-2',
            connection_id: 'conn-2',
            snapshot_key: 'claims-2026-12-02.bak',
            database_name: 'ClaimsDB',
            discovered_at: '2026-12-02T00:00:00Z',
          },
        ]),
      ),
    );

    renderPicker({ connectionId: null, snapshotId: null }, onChangeSpy);
    await waitFor(() => {
      expect(screen.getByLabelText('Snapshot')).toHaveValue('snap-1');
    });

    onChangeSpy.mockClear();
    await user.selectOptions(screen.getByLabelText('Connection'), 'conn-2');

    expect(onChangeSpy).toHaveBeenCalledWith(
      { connectionId: 'conn-2', snapshotId: 'snap-2' },
      undefined,
    );
    expect(onChangeSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ snapshotId: null }),
      expect.anything(),
    );
    await waitFor(() => {
      expect(screen.getByLabelText('Snapshot')).toHaveValue('snap-2');
    });
  });

  it('reconciles stale latest_snapshot_id when useSnapshots returns a newer snapshot', async () => {
    const onChangeSpy = vi.fn();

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
            latest_snapshot_id: 'snap-old',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/conn-1/snapshots`, async () => {
        await delay(20);
        return HttpResponse.json([
          {
            id: 'snap-old',
            connection_id: 'conn-1',
            snapshot_key: 'nightly-2026-12-01.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-01T00:00:00Z',
          },
          {
            id: 'snap-newer',
            connection_id: 'conn-1',
            snapshot_key: 'nightly-2026-12-10.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-10T00:00:00Z',
          },
        ]);
      }),
    );

    renderPicker({ connectionId: null, snapshotId: null }, onChangeSpy);

    await waitFor(() => {
      expect(screen.getByLabelText('Snapshot')).toHaveValue('snap-newer');
    });
    expect(onChangeSpy).toHaveBeenNthCalledWith(
      1,
      { connectionId: 'conn-1', snapshotId: 'snap-old' },
      { replace: true },
    );
    expect(onChangeSpy).toHaveBeenNthCalledWith(
      2,
      { connectionId: 'conn-1', snapshotId: 'snap-newer' },
      { replace: true },
    );
  });

  it('recovers stale connectionId with latest_snapshot_id in one commit without querying deleted connection', async () => {
    const onChangeSpy = vi.fn();
    let staleSnapshotsRequested = false;

    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: 'conn-valid',
            name: 'clinical-s3',
            kind: 'mssql-bak',
            config: { bucket: 's3://clinical' },
            secret_id: null,
            created_at: '2026-12-01T00:00:00Z',
            latest_snapshot_id: 'snap-valid',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/conn-deleted/snapshots`, () => {
        staleSnapshotsRequested = true;
        return HttpResponse.json(
          { error: { code: 'not_found', message: 'Connection not found' } },
          { status: 404 },
        );
      }),
      http.get(`${API_BASE}/connections/conn-valid/snapshots`, () =>
        HttpResponse.json([
          {
            id: 'snap-valid',
            connection_id: 'conn-valid',
            snapshot_key: 'nightly-valid.bak',
            database_name: 'ClinicalDB',
            discovered_at: '2026-12-05T00:00:00Z',
          },
        ]),
      ),
    );

    renderPicker({ connectionId: 'conn-deleted', snapshotId: null }, onChangeSpy);

    await waitFor(() => {
      expect(screen.getByLabelText('Connection')).toHaveValue('conn-valid');
      expect(screen.getByLabelText('Snapshot')).toHaveValue('snap-valid');
    });
    expect(staleSnapshotsRequested).toBe(false);
    expect(onChangeSpy).toHaveBeenCalledTimes(1);
    expect(onChangeSpy).toHaveBeenCalledWith(
      { connectionId: 'conn-valid', snapshotId: 'snap-valid' },
      { replace: true },
    );
  });

  it('renders a Sample badge when a sample connection or snapshot is selected', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: 'conn-sample',
            name: 'sample-clinical-bak',
            kind: 'mssql-bak',
            config: { path: '/synthetic/ClinicalDW_full_20261201.bak' },
            secret_id: null,
            created_at: '2026-12-01T00:00:00Z',
            latest_snapshot_id: 'snap-sample',
            is_sample: true,
          },
          {
            id: 'conn-real',
            name: 'prod-clinical',
            kind: 'mssql-bak',
            config: { path: '/mnt/prod.bak' },
            secret_id: null,
            created_at: '2026-12-01T00:00:00Z',
            latest_snapshot_id: 'snap-real',
            is_sample: false,
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/conn-sample/snapshots`, () =>
        HttpResponse.json([
          {
            id: 'snap-sample',
            connection_id: 'conn-sample',
            snapshot_key: 'ClinicalDW_full_20261201.bak',
            database_name: 'ClinicalDW',
            discovered_at: '2026-12-01T00:00:00Z',
            is_sample: true,
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/conn-real/snapshots`, () =>
        HttpResponse.json([
          {
            id: 'snap-real',
            connection_id: 'conn-real',
            snapshot_key: 'prod.bak',
            database_name: 'ProdDB',
            discovered_at: '2026-12-02T00:00:00Z',
            is_sample: false,
          },
        ]),
      ),
    );

    renderPicker({ connectionId: null, snapshotId: null });
    expect(await screen.findByTestId('sample-badge')).toHaveTextContent('Sample');

    await user.selectOptions(screen.getByLabelText('Connection'), 'conn-real');
    await waitFor(() => {
      expect(screen.queryByTestId('sample-badge')).not.toBeInTheDocument();
    });
  });
});
