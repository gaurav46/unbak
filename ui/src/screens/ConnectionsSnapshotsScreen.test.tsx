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
