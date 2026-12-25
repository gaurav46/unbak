import { screen, waitFor, within } from '@testing-library/react';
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
      if (c.screenId === 'catalog') {
        const sidebar = await screen.findByRole('complementary', {
          name: /schema and table tree/i,
        });
        const sidebarAlert = await within(sidebar).findByRole('alert');
        expect(sidebarAlert).toHaveTextContent(c.expectedTitle);
        expect(sidebarAlert).toHaveTextContent(`${c.screenId} failed`);
        expect(within(sidebarAlert).getByRole('button', { name: 'Retry' })).toBeEnabled();
        const grid = screen.getByTestId('virtualized-column-grid');
        const gridAlert = within(grid).getByRole('alert');
        expect(gridAlert).toHaveTextContent(
          /unable to display columns because the catalog failed to load\./i,
        );
        expect(within(gridAlert).getByRole('button', { name: 'Retry' })).toBeEnabled();
      } else {
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent(c.expectedTitle);
        expect(alert).toHaveTextContent(`${c.screenId} failed`);
        expect(within(alert).getByRole('button', { name: 'Retry' })).toBeEnabled();
      }
      unmount();
      server.resetHandlers();
      window.history.replaceState(null, '', '/');
    }
  });
});

describe('Secondary query error recovery and retry controls', () => {
  it('recovers SecurityAuditScreen post-quantum keys and enables client-side verification on Retry', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/crypto/pqc-keys`, () =>
        HttpResponse.json(
          { error: { code: 'unavailable', message: 'PQC key store temporarily unavailable' } },
          { status: 503 },
        ),
      ),
    );

    renderAppAs('casey.admin', 'security');

    const banner = await screen.findByTestId('pqc-keys-error-banner');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent('Unable to load post-quantum keys.');
    expect(banner).toHaveTextContent('PQC key store temporarily unavailable');
    expect(
      screen.queryByRole('region', { name: 'Post-quantum security posture' }),
    ).not.toBeInTheDocument();

    // Audit log remains readable while client-side verify is disabled with an accessible reason.
    const auditHeading = await screen.findByText(
      /Tamper-Evident Audit Log \(SHA-256 Chain \+ ML-DSA-65\)/i,
    );
    // The banner is screen-level (before the audit log), not tucked inside the key-card section,
    // so it stays visible on whichever view hosts the client-side verify button.
    expect(banner.compareDocumentPosition(auditHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(banner.closest('[aria-label="Active post-quantum keys"]')).toBeNull();
    const verifyBtn = screen.getByRole('button', {
      name: /Verify ML-DSA-65 Signatures \(Client-Side\)/i,
    });
    expect(verifyBtn).toBeDisabled();
    expect(
      screen.getByText('Client-side verification requires active post-quantum keys.'),
    ).toBeInTheDocument();
    expect(verifyBtn).toHaveAccessibleDescription(
      'Client-side verification requires active post-quantum keys.',
    );

    // Recover on Retry.
    server.resetHandlers();
    await user.click(within(banner).getByRole('button', { name: 'Retry' }));

    const posture = await screen.findByRole('region', { name: 'Post-quantum security posture' });
    expect(await within(posture).findByText(/KEM:/)).toBeInTheDocument();
    expect(screen.queryByTestId('pqc-keys-error-banner')).not.toBeInTheDocument();
    expect(
      screen.queryByText('Client-side verification requires active post-quantum keys.'),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      expect(verifyBtn).toBeEnabled();
    });
  });

  it('recovers UserManagementScreen permissions catalog on Retry while keeping tabs usable', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/permissions`, () =>
        HttpResponse.json(
          { error: { code: 'unavailable', message: 'Permissions catalog unavailable' } },
          { status: 503 },
        ),
      ),
    );

    renderAppAs('casey.admin', 'users');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Unable to load permissions.');
    expect(alert).toHaveTextContent('Permissions catalog unavailable');

    // Tabs and non-permission directory controls remain usable.
    expect(screen.getByRole('tab', { name: 'Users' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Roles & Permissions' })).toBeInTheDocument();
    expect(await screen.findByRole('article', { name: 'User casey.admin' })).toBeInTheDocument();

    // Recover on Retry and verify permission editors populate.
    server.resetHandlers();
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.queryByText('Unable to load permissions.')).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole('tab', { name: 'Roles & Permissions' }));
    await user.click(await screen.findByRole('button', { name: /New custom role/i }));
    const roleForm = await screen.findByRole('form', { name: 'Create custom role' });
    expect(await within(roleForm).findByText('audit:read')).toBeInTheDocument();
  });

  it('recovers UsersTab roles lookup on Retry while keeping user directory browsable', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/roles`, () =>
        HttpResponse.json(
          { error: { code: 'unavailable', message: 'Roles service offline' } },
          { status: 503 },
        ),
      ),
    );

    renderAppAs('casey.admin', 'users');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Unable to load roles.');
    expect(alert).toHaveTextContent('Roles service offline');

    // User directory remains browsable.
    expect(await screen.findByRole('article', { name: 'User casey.admin' })).toBeInTheDocument();

    // Recover on Retry.
    server.resetHandlers();
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.queryByText('Unable to load roles.')).not.toBeInTheDocument();
    });
    const roleFilter = screen.getByLabelText<HTMLSelectElement>('Filter by role');
    expect(roleFilter.options.length).toBeGreaterThan(1);
  });

  it('surfaces pqcKeys failure with Retry in CreateUserForm without false waiting text', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/crypto/pqc-keys`, () =>
        HttpResponse.json(
          { error: { code: 'unavailable', message: 'Encryption key endpoint unreachable' } },
          { status: 503 },
        ),
      ),
    );

    renderAppAs('casey.admin', 'users');
    await screen.findByRole('article', { name: 'User casey.admin' });

    await user.click(screen.getByRole('button', { name: /Create manually/i }));
    const createForm = screen.getByRole('form', { name: 'Create user' });
    const createAlert = await within(createForm).findByRole('alert');
    expect(createAlert).toHaveTextContent('Unable to load encryption key.');
    expect(createAlert).toHaveTextContent('Encryption key endpoint unreachable');

    // Submitting during key failure should NOT show the misleading waiting message.
    await user.type(within(createForm).getByLabelText('Username'), 'sam.tester');
    await user.type(within(createForm).getByLabelText('Display name'), 'Sam Tester');
    await user.type(within(createForm).getByLabelText(/Initial password/i), 'ValidPassword123!');
    await user.click(within(createForm).getByRole('button', { name: 'Create user' }));
    expect(
      within(createForm).queryByText(/Waiting for encryption key from server/i),
    ).not.toBeInTheDocument();
    expect(within(createForm).getByText(/Encryption key failed to load/i)).toBeInTheDocument();

    server.resetHandlers();
    await user.click(within(createAlert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(
        within(createForm).queryByText('Unable to load encryption key.'),
      ).not.toBeInTheDocument();
    });
  });

  it('surfaces pqcKeys failure with Retry in ResetPasswordPanel and re-enables password reset on recovery', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/crypto/pqc-keys`, () =>
        HttpResponse.json(
          { error: { code: 'unavailable', message: 'PQC reset key failed' } },
          { status: 503 },
        ),
      ),
    );

    renderAppAs('casey.admin', 'users');
    const stewardCard = await screen.findByRole('article', { name: 'User alex.steward' });
    await user.click(within(stewardCard).getByRole('button', { name: /More actions/i }));
    await user.click(await screen.findByRole('menuitem', { name: /Reset password/i }));

    const resetForm = await within(stewardCard).findByRole('form', {
      name: 'Reset password for alex.steward',
    });
    const resetAlert = await within(resetForm).findByRole('alert');
    expect(resetAlert).toHaveTextContent('Unable to load encryption key.');
    expect(resetAlert).toHaveTextContent('PQC reset key failed');
    expect(within(resetForm).getByRole('button', { name: 'Set password' })).toBeDisabled();

    server.resetHandlers();
    await user.click(within(resetAlert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(
        within(resetForm).queryByText('Unable to load encryption key.'),
      ).not.toBeInTheDocument();
      expect(within(resetForm).getByRole('button', { name: 'Set password' })).toBeEnabled();
    });
  });

  it('surfaces connection and sink errors with Retry in CreatePolicyForm and suppresses missing-registration text', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json(
          { error: { code: 'unavailable', message: 'Connections list failed' } },
          { status: 503 },
        ),
      ),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');
    await user.click(screen.getByRole('button', { name: /New Policy/i }));

    const form = await screen.findByRole('form', { name: 'Create policy' });
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('Unable to load source connections.');
    expect(alert).toHaveTextContent('Connections list failed');

    // Submitting during dependency error must not claim connections/sinks are unregistered.
    await user.type(within(form).getByLabelText('Name'), 'my-new-policy');
    await user.click(within(form).getByRole('button', { name: 'Create Policy' }));
    expect(
      within(form).queryByText('Register a source connection and a sink first.'),
    ).not.toBeInTheDocument();

    // Recover on Retry.
    server.resetHandlers();
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(
        within(form).queryByText('Unable to load source connections.'),
      ).not.toBeInTheDocument();
    });
    const connectionSelect = within(form).getByLabelText<HTMLSelectElement>('Source connection');
    expect(connectionSelect.options.length).toBeGreaterThan(0);
  });

  it('surfaces sink query errors with Retry in CreatePolicyForm', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/sinks`, () =>
        HttpResponse.json(
          { error: { code: 'unavailable', message: 'Sinks list failed' } },
          { status: 503 },
        ),
      ),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');
    await user.click(screen.getByRole('button', { name: /New Policy/i }));

    const form = await screen.findByRole('form', { name: 'Create policy' });
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('Unable to load sinks.');
    expect(alert).toHaveTextContent('Sinks list failed');

    server.resetHandlers();
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(within(form).queryByText('Unable to load sinks.')).not.toBeInTheDocument();
    });
    const sinkSelect = within(form).getByLabelText<HTMLSelectElement>('Sink');
    expect(sinkSelect.options.length).toBeGreaterThan(0);
  });

  it('recovers ColumnPreviewDrawer preview failures when clicking Retry', async () => {
    const user = userEvent.setup();
    let previewAttempts = 0;
    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () => {
        previewAttempts += 1;
        return HttpResponse.json(
          { error: { code: 'unavailable', message: 'Preview worker timed out' } },
          { status: 503 },
        );
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');
    await user.click(await screen.findByRole('button', { name: /^preview mrn$/i }));

    const drawer = await screen.findByRole('dialog', { name: /column preview/i });
    const errorBanner = await within(drawer).findByTestId('column-preview-error');
    expect(errorBanner).toHaveAttribute('role', 'alert');
    expect(errorBanner).toHaveTextContent('Unable to load column preview.');
    expect(errorBanner).toHaveTextContent('Preview worker timed out');
    expect(previewAttempts).toBe(1);

    // Recover on Retry without closing the drawer or editing rules.
    server.resetHandlers();
    await user.click(within(errorBanner).getByRole('button', { name: 'Retry' }));

    expect(await within(drawer).findByText('MRN-****-4821')).toBeInTheDocument();
    expect(within(drawer).queryByTestId('column-preview-error')).not.toBeInTheDocument();
  });

  it('renders QueryErrorBanner instead of EmptyState on empty Pipelines screen when GET /policies fails and recovers on Retry', async () => {
    const user = userEvent.setup();
    let failPolicies = true;
    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => {
        if (failPolicies) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Policies catalog temporarily offline' } },
            { status: 503 },
          );
        }
        return undefined;
      }),
    );

    renderAppAs('casey.admin', 'pipelines');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Unable to load policies.');
    expect(alert).toHaveTextContent('Policies catalog temporarily offline');
    expect(screen.queryByText('No pipelines yet')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open Policy Editor' })).not.toBeInTheDocument();

    failPolicies = false;
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('No pipelines yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create First Pipeline' })).toBeInTheDocument();
    expect(screen.queryByText('Policies catalog temporarily offline')).not.toBeInTheDocument();
  });

  it('surfaces policy fetch errors with Retry in CreatePipelineForm, preserves draft fields, and recovers', async () => {
    const user = userEvent.setup();
    let failPolicies = true;
    server.use(
      http.get(`${API_BASE}/policies`, () => {
        if (failPolicies) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Policy service returned 503' } },
            { status: 503 },
          );
        }
        return undefined;
      }),
    );

    renderAppAs('casey.admin', 'pipelines');
    await user.click(await screen.findByRole('button', { name: /New Pipeline/i }));

    const form = await screen.findByRole('form', { name: 'Create pipeline' });
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('Unable to load policies.');
    expect(alert).toHaveTextContent('Policy service returned 503');
    expect(
      within(form).queryByText(
        /An approved de-identification policy is required before creating a pipeline/i,
      ),
    ).not.toBeInTheDocument();
    expect(
      within(form).queryByRole('button', { name: 'Open Policy Editor' }),
    ).not.toBeInTheDocument();

    const policySelect = within(form).getByLabelText<HTMLSelectElement>('Policy');
    expect(policySelect).toBeDisabled();
    expect(policySelect.options[0]?.text).toBe('Unable to load policies');
    expect(within(form).getByRole('button', { name: 'Create Pipeline' })).toBeDisabled();

    // Enter draft values before retrying to verify unsaved fields are preserved.
    const nameInput = within(form).getByLabelText<HTMLInputElement>('Pipeline name');
    await user.click(nameInput);
    await user.paste('nightly-orders-deid');
    const driftSelect = within(form).getByLabelText<HTMLSelectElement>('Schema-drift gate');
    await user.selectOptions(driftSelect, 'block_all');

    failPolicies = false;
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(within(form).queryByText('Unable to load policies.')).not.toBeInTheDocument();
    });
    expect(nameInput.value).toBe('nightly-orders-deid');
    expect(driftSelect.value).toBe('block_all');
    expect(policySelect).toBeEnabled();
    expect(policySelect.options.length).toBeGreaterThan(0);
    await waitFor(() => {
      expect(within(form).getByRole('button', { name: 'Create Pipeline' })).toBeEnabled();
    });
  });

  it('surfaces approved version errors with Retry in CreatePipelineForm and recovers', async () => {
    const user = userEvent.setup();
    let failVersions = true;
    const deferred: { resolve: (() => void) | null } = { resolve: null };
    server.use(
      http.get(`${API_BASE}/policies/:id/versions`, async () => {
        if (failVersions) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Versions endpoint unavailable' } },
            { status: 503 },
          );
        }
        await new Promise<void>((resolve) => {
          deferred.resolve = resolve;
        });
        return undefined;
      }),
    );

    renderAppAs('casey.admin', 'pipelines');
    await user.click(await screen.findByRole('button', { name: /New Pipeline/i }));

    const form = await screen.findByRole('form', { name: 'Create pipeline' });
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('Unable to load approved versions.');
    expect(alert).toHaveTextContent('Versions endpoint unavailable');

    const versionSelect = within(form).getByLabelText<HTMLSelectElement>(
      'Policy version (approved)',
    );
    expect(versionSelect).toBeDisabled();
    expect(versionSelect.options[0]?.text).toBe('Unable to load approved versions');
    expect(within(form).getByRole('button', { name: 'Create Pipeline' })).toBeDisabled();

    failVersions = false;
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(deferred.resolve).not.toBeNull();
      expect(versionSelect.options[0]?.text).toBe('Loading approved versions…');
    });

    deferred.resolve?.();
    await waitFor(() => {
      expect(within(form).queryByText('Unable to load approved versions.')).not.toBeInTheDocument();
      expect(versionSelect).toBeEnabled();
    });
    await waitFor(() => {
      expect(within(form).getByRole('button', { name: 'Create Pipeline' })).toBeEnabled();
    });
  });

  it('surfaces policy and approved version errors with Retry in ClonePipelineModal and preserves draft inputs', async () => {
    const user = userEvent.setup();
    let failPolicies = true;
    let failVersions = true;
    server.use(
      http.get(`${API_BASE}/policies`, () => {
        if (failPolicies) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Clone policies fetch failed' } },
            { status: 503 },
          );
        }
        return undefined;
      }),
      http.get(`${API_BASE}/policies/:id/versions`, () => {
        if (failVersions) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Clone versions fetch failed' } },
            { status: 503 },
          );
        }
        return undefined;
      }),
    );

    renderAppAs('casey.admin', 'pipelines');
    const cloneButtons = await screen.findAllByRole('button', { name: /^Clone /i });
    await user.click(cloneButtons[0]!);

    const dialog = await screen.findByRole('dialog', { name: 'Clone Pipeline' });
    await waitFor(() => {
      expect(within(dialog).getAllByRole('alert')).toHaveLength(2);
    });
    expect(dialog).toHaveTextContent('Unable to load policies.');
    expect(dialog).toHaveTextContent('Clone policies fetch failed');
    expect(dialog).toHaveTextContent('Unable to load approved versions.');
    expect(dialog).toHaveTextContent('Clone versions fetch failed');

    const policySelect = within(dialog).getByLabelText<HTMLSelectElement>('Policy');
    expect(policySelect).toBeDisabled();
    expect(policySelect.options[0]?.text).toBe('Unable to load policies');

    const versionSelect = within(dialog).getByLabelText<HTMLSelectElement>(
      'Policy version (approved)',
    );
    expect(versionSelect).toBeDisabled();
    expect(versionSelect.options[0]?.text).toBe('Unable to load approved versions');

    const submitBtn = within(dialog).getByRole('button', { name: 'Clone Pipeline' });
    expect(submitBtn).toBeDisabled();

    // Edit name before retrying to verify unsaved edits survive retries.
    const nameInput = within(dialog).getByLabelText<HTMLInputElement>('New pipeline name');
    await user.clear(nameInput);
    await user.paste('cloned-staging-copy');

    failPolicies = false;
    const retryButtons = within(dialog).getAllByRole('button', { name: 'Retry' });
    await user.click(retryButtons[0]!);
    await waitFor(() => {
      expect(within(dialog).queryByText('Unable to load policies.')).not.toBeInTheDocument();
    });
    expect(policySelect).toBeEnabled();
    expect(submitBtn).toBeDisabled();

    failVersions = false;
    await user.click(within(dialog).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(
        within(dialog).queryByText('Unable to load approved versions.'),
      ).not.toBeInTheDocument();
    });
    expect(nameInput.value).toBe('cloned-staging-copy');
    expect(versionSelect).toBeEnabled();
    expect(submitBtn).toBeEnabled();
  });

  it('replaces plain error text with QueryErrorBanner in EditPipelineForm and preserves unsaved edits on Retry', async () => {
    const user = userEvent.setup();
    let failVersions = true;
    server.use(
      http.get(`${API_BASE}/policies/:id/versions`, () => {
        if (failVersions) {
          return HttpResponse.json(
            { error: { code: 'unavailable', message: 'Edit versions query failed' } },
            { status: 503 },
          );
        }
        return undefined;
      }),
    );

    renderAppAs('casey.admin', 'pipelines');
    const editButtons = await screen.findAllByRole('button', { name: /^Edit (?!schedule)/i });
    await user.click(editButtons[0]!);

    const form = await screen.findByRole('form', { name: /^Edit pipeline /i });
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('Unable to load approved versions.');
    expect(alert).toHaveTextContent('Edit versions query failed');

    const saveBtn = within(form).getByRole('button', { name: 'Save Changes' });
    expect(saveBtn).toBeDisabled();

    // Modify draft fields before retrying.
    const nameInput = within(form).getByLabelText<HTMLInputElement>('Pipeline name');
    await user.clear(nameInput);
    await user.paste('edited-pipeline-draft');

    failVersions = false;
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(within(form).queryByText('Unable to load approved versions.')).not.toBeInTheDocument();
    });
    expect(nameInput.value).toBe('edited-pipeline-draft');
    expect(saveBtn).toBeEnabled();
  });
});
