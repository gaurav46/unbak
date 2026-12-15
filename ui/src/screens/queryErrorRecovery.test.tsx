import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

describe('Inline query error recovery and automatic retries', () => {
  it('automatically retries transient 503 responses up to 2 times and recovers without user action', async () => {
    let attempts = 0;
    server.use(
      http.get(`${API_BASE}/connections/overview`, () => {
        attempts += 1;
        if (attempts <= 2) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Temporary 503' } },
            { status: 503 },
          );
        }
        return HttpResponse.json([
          {
            connection: {
              id: '00000000-0000-4000-8002-000000000099',
              name: 'recovered-source',
              kind: 'postgres',
              config: { host: 'db.synthetic.example' },
              secret_id: null,
              created_at: '2026-12-01T00:00:00Z',
            },
            snapshots: [],
            discovery_jobs: [],
          },
        ]);
      }),
    );

    renderAppAs('casey.admin', 'connections');
    expect((await screen.findAllByText('recovered-source')).length).toBeGreaterThanOrEqual(1);
    expect(attempts).toBe(3);
  });

  it('does not retry HTTP 403 client errors', async () => {
    let attempts = 0;
    server.use(
      http.get(`${API_BASE}/connections/overview`, () => {
        attempts += 1;
        return HttpResponse.json(
          { error: { code: 'forbidden', message: 'Access denied' } },
          { status: 403 },
        );
      }),
    );

    renderAppAs('casey.admin', 'connections');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Access denied');
    expect(attempts).toBe(1);
  });

  it('recovers Connections & Snapshots when clicking Retry while keeping the session active', async () => {
    const user = userEvent.setup();
    let fail = true;
    server.use(
      http.get(`${API_BASE}/connections/overview`, () => {
        if (fail) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Connections endpoint unavailable' } },
            { status: 503 },
          );
        }
        return HttpResponse.json([
          {
            connection: {
              id: '00000000-0000-4000-8002-000000000098',
              name: 'retried-source',
              kind: 'mssql-bak',
              config: { bucket: 's3://synthetic-backups' },
              secret_id: null,
              created_at: '2026-12-01T00:00:00Z',
            },
            snapshots: [],
            discovery_jobs: [],
          },
        ]);
      }),
    );

    renderAppAs('casey.admin', 'connections');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Unable to load source connections.');
    expect(alert).toHaveTextContent('Connections endpoint unavailable');

    // Target Sinks card and active user session remain intact.
    expect(screen.getByText('casey.admin')).toBeInTheDocument();
    expect(await screen.findByText('clickhouse-lower-env')).toBeInTheDocument();

    fail = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect((await screen.findAllByText('retried-source')).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('Connections endpoint unavailable')).not.toBeInTheDocument();
  });

  it('recovers ApprovalsScreen via useApprovalQueue refetch when clicking Retry', async () => {
    const user = userEvent.setup();
    let fail = true;
    server.use(
      http.get(`${API_BASE}/approvals/queue`, () => {
        if (fail) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Approvals backend unavailable' } },
            { status: 503 },
          );
        }
        return undefined;
      }),
    );

    renderAppAs('morgan.approver', 'approvals');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Unable to load approval queue.');
    expect(alert).toHaveTextContent('Approvals backend unavailable');
    expect(
      screen.queryByText('No policy versions are waiting for review.'),
    ).not.toBeInTheDocument();

    fail = false;
    server.resetHandlers();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.queryByText('Approvals backend unavailable')).not.toBeInTheDocument();
    });
  });

  it('renders Retry controls on Catalog, Classification, Policy, Pipelines, and Users query errors', async () => {
    const cases: {
      screenId: 'catalog' | 'classifications' | 'policies' | 'pipelines' | 'users';
      endpoint: string;
      expectedTitle: string;
    }[] = [
      {
        screenId: 'catalog',
        endpoint: `${API_BASE}/snapshots/:id/catalog`,
        expectedTitle: 'Unable to load catalog.',
      },
      {
        screenId: 'classifications',
        endpoint: `${API_BASE}/snapshots/:id/classifications`,
        expectedTitle: 'Unable to load classification suggestions.',
      },
      {
        screenId: 'policies',
        endpoint: `${API_BASE}/policies`,
        expectedTitle: 'Unable to load policies.',
      },
      {
        screenId: 'pipelines',
        endpoint: `${API_BASE}/pipelines`,
        expectedTitle: 'Unable to load pipelines.',
      },
      {
        screenId: 'users',
        endpoint: `${API_BASE}/users`,
        expectedTitle: 'Unable to load users.',
      },
    ];

    for (const c of cases) {
      server.use(
        http.get(c.endpoint, () =>
          HttpResponse.json(
            { error: { code: 'unavailable', message: `${c.screenId} failed` } },
            { status: 503 },
          ),
        ),
      );
      const { unmount } = renderAppAs('casey.admin', c.screenId);
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(c.expectedTitle);
      expect(alert).toHaveTextContent(`${c.screenId} failed`);
      expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
      unmount();
      server.resetHandlers();
      window.history.replaceState(null, '', '/');
    }
  });
});
