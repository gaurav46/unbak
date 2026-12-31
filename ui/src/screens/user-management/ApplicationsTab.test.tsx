import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { API_BASE } from '../../api/client';
import type { Permission, UpdateOAuthApplicationRequest } from '../../api/types';
import { issueMockSession } from '../../mocks/handlers';
import { server } from '../../mocks/server';
import { renderAppAs } from '../../test/renderApp';

async function openApplicationsTab(user: ReturnType<typeof userEvent.setup>) {
  renderAppAs('casey.admin', 'users');
  const tab = await screen.findByRole('tab', { name: /^applications$/i });
  await user.click(tab);
  await screen.findByRole('heading', { name: /workspace oauth2 applications/i });
}

async function openApplicationsTabWithPermissions(
  user: ReturnType<typeof userEvent.setup>,
  permissions: readonly Permission[],
) {
  const session = issueMockSession('casey.admin');
  const customProfile = { ...session.user, permissions: [...permissions] };
  server.use(http.get(`*${API_BASE}/auth/me`, () => HttpResponse.json(customProfile)));
  render(
    <App
      initialScreen="users"
      initialSession={{
        ...session,
        user: customProfile,
      }}
    />,
  );
  const tab = await screen.findByRole('tab', { name: /^applications$/i });
  await user.click(tab);
  await screen.findByRole('heading', { name: /workspace oauth2 applications/i });
}

describe('ApplicationsTab in Users & Access', () => {
  it('renders seeded OAuth2 applications and filters by search query and status', async () => {
    const user = userEvent.setup();
    await openApplicationsTab(user);

    expect(screen.getByText('github-actions-deploy')).toBeInTheDocument();
    expect(screen.getByText('airflow-nightly-sync')).toBeInTheDocument();
    expect(screen.getByText('legacy-ci-runner')).toBeInTheDocument();

    const statusSelect = screen.getByLabelText(/filter by status/i);
    await user.selectOptions(statusSelect, 'revoked');
    expect(screen.getByText('legacy-ci-runner')).toBeInTheDocument();
    expect(screen.queryByText('github-actions-deploy')).not.toBeInTheDocument();

    await user.selectOptions(statusSelect, 'all');
    const searchInput = screen.getByLabelText(/search application name or client id/i);
    await user.type(searchInput, 'unbak_app_3d7e1c4a9b2f');
    expect(screen.getByText('airflow-nightly-sync')).toBeInTheDocument();
    expect(screen.queryByText('github-actions-deploy')).not.toBeInTheDocument();
  });

  it('creates an application, excludes privileged scopes, and reveals one-time credentials with curl command', async () => {
    const user = userEvent.setup();
    await openApplicationsTab(user);

    const createButton = screen.getByRole('button', { name: /create application/i });
    await user.click(createButton);
    const dialog = await screen.findByRole('dialog', { name: /create oauth2 application/i });

    // Privileged identity scopes must never be offered.
    expect(within(dialog).queryByLabelText(/users:manage/i)).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/roles:manage/i)).not.toBeInTheDocument();

    await user.type(within(dialog).getByLabelText(/application name/i), 'terraform-cloud-sync');
    await user.type(
      within(dialog).getByLabelText(/description/i),
      'Infrastructure automation client',
    );
    await user.click(within(dialog).getByLabelText(/catalog:read/i));
    await user.click(within(dialog).getByRole('button', { name: /^create application$/i }));

    const banner = await screen.findByRole('region', { name: /one-time client secret reveal/i });
    expect(within(banner).getByText(/application created:/i)).toBeInTheDocument();
    expect(within(banner).getByText('terraform-cloud-sync')).toBeInTheDocument();
    expect(within(banner).getAllByText(/unbak_sec_/i).length).toBeGreaterThanOrEqual(1);
    expect(within(banner).getByText(/grant_type=client_credentials/i)).toBeInTheDocument();

    // Dismissing before copying prompts inline confirmation; confirming clears the banner and restores focus.
    const dismissButton = within(banner).getByRole('button', {
      name: /dismiss credential banner/i,
    });
    await user.click(dismissButton);
    const confirmGroup = within(banner).getByRole('group', {
      name: /confirm dismissing uncopied secret/i,
    });
    expect(
      within(confirmGroup).getByText(
        /you have not copied this secret yet\. once dismissed, it cannot be recovered\./i,
      ),
    ).toBeInTheDocument();
    await user.click(within(confirmGroup).getByRole('button', { name: /dismiss anyway/i }));
    expect(
      screen.queryByRole('region', { name: /one-time client secret reveal/i }),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      expect(createButton).toHaveFocus();
    });
  });

  it('rotates secret with overlap window, edits application, and revokes application', async () => {
    const user = userEvent.setup();
    await openApplicationsTab(user);

    // Rotate secret for airflow-nightly-sync
    await user.click(screen.getByRole('button', { name: /rotate secret.*airflow-nightly-sync/i }));
    const rotateDialog = await screen.findByRole('dialog', { name: /rotate client secret/i });
    await user.selectOptions(within(rotateDialog).getByLabelText(/overlap window/i), '30');
    await user.click(within(rotateDialog).getByRole('button', { name: /^rotate secret$/i }));

    const banner = await screen.findByRole('region', { name: /one-time client secret reveal/i });
    expect(within(banner).getByText(/secret rotated:/i)).toBeInTheDocument();
    expect(within(banner).getByText(/rotation overlap window/i)).toBeInTheDocument();

    // Edit application TTL
    await user.click(screen.getByRole('button', { name: /edit.*airflow-nightly-sync/i }));
    const editDialog = await screen.findByRole('dialog', {
      name: /edit airflow-nightly-sync/i,
    });
    const ttlInput = within(editDialog).getByLabelText(/access token ttl/i);
    await user.clear(ttlInput);
    await user.type(ttlInput, '30');
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));
    await waitFor(() => {
      expect(screen.getByText('30 min')).toBeInTheDocument();
    });

    // Revoke application (while its credential reveal banner is visible)
    const createButton = screen.getByRole('button', { name: /create application/i });
    await user.click(screen.getByRole('button', { name: /revoke.*airflow-nightly-sync/i }));
    const revokeDialog = await screen.findByRole('dialog', {
      name: /revoke oauth2 application/i,
    });
    await user.click(within(revokeDialog).getByRole('button', { name: /revoke application/i }));

    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /rotate secret.*airflow-nightly-sync/i }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.queryByRole('region', { name: /one-time client secret reveal/i }),
    ).not.toBeInTheDocument();
    expect(createButton).toHaveFocus();
  });

  it('sets initial focus, traps Tab cycling, and restores focus on Escape across all three modals', async () => {
    const user = userEvent.setup();
    await openApplicationsTab(user);

    // 1. Create / Edit modal
    const createButton = screen.getByRole('button', { name: /create application/i });
    createButton.focus();
    await user.click(createButton);
    const createDialog = await screen.findByRole('dialog', { name: /create oauth2 application/i });
    expect(within(createDialog).getByLabelText(/application name/i)).toHaveFocus();

    // ScrollableRegion exists for both modal body and permission scopes list.
    const modalBodyRegion = within(createDialog).getByRole('region', {
      name: /create oauth2 application/i,
    });
    expect(modalBodyRegion).toHaveAttribute('tabindex', '0');
    const scopesRegion = within(createDialog).getByRole('region', {
      name: /permission scopes/i,
    });
    expect(scopesRegion).toHaveAttribute('tabindex', '0');

    // Escape closes Create modal and restores focus to Create Application button.
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /create oauth2 application/i }),
    ).not.toBeInTheDocument();
    expect(createButton).toHaveFocus();

    // 2. Rotate Secret modal
    const rotateTrigger = screen.getByRole('button', {
      name: /rotate secret.*github-actions-deploy/i,
    });
    rotateTrigger.focus();
    await user.click(rotateTrigger);
    const rotateDialog = await screen.findByRole('dialog', { name: /rotate client secret/i });
    expect(within(rotateDialog).getByLabelText(/overlap window/i)).toHaveFocus();

    // Tab trap cycles within Rotate Secret modal without escaping to the background page.
    const closeBtn = within(rotateDialog).getByRole('button', {
      name: /close rotate secret dialog/i,
    });
    const submitBtn = within(rotateDialog).getByRole('button', { name: /^rotate secret$/i });
    submitBtn.focus();
    await user.tab();
    expect(closeBtn).toHaveFocus();
    await user.tab({ shift: true });
    expect(submitBtn).toHaveFocus();

    // Escape closes Rotate modal and restores focus to the row's Rotate secret trigger.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /rotate client secret/i })).not.toBeInTheDocument();
    expect(rotateTrigger).toHaveFocus();

    // 3. Revoke Confirmation modal
    const revokeTrigger = screen.getByRole('button', {
      name: /revoke.*github-actions-deploy/i,
    });
    revokeTrigger.focus();
    await user.click(revokeTrigger);
    const revokeDialog = await screen.findByRole('dialog', {
      name: /revoke oauth2 application/i,
    });
    expect(within(revokeDialog).getByRole('button', { name: /^cancel$/i })).toHaveFocus();

    // Escape closes Revoke modal and restores focus to the row's Revoke trigger.
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /revoke oauth2 application/i }),
    ).not.toBeInTheDocument();
    expect(revokeTrigger).toHaveFocus();
  });

  it('prevents Escape, backdrop click, close button, and Cancel while a mutation is pending', async () => {
    let resolveRotate!: () => void;
    const pendingRotate = new Promise<void>((resolve) => {
      resolveRotate = resolve;
    });

    server.use(
      http.post('*/api/auth/applications/:id/rotate-secret', async () => {
        await pendingRotate;
        return HttpResponse.json({
          application: {
            id: 'app-1',
            name: 'github-actions-deploy',
            description: 'CI/CD runner',
            client_id: 'unbak_app_9f4a2b7c1e8d',
            scopes: ['pipelines:read', 'runs:execute'],
            token_ttl_minutes: 15,
            status: 'active',
            created_at: '2026-03-01T10:00:00Z',
            updated_at: '2026-03-01T10:00:00Z',
            last_used_at: null,
            previous_secret_expires_at: '2026-04-01T10:15:00Z',
          },
          client_secret: 'unbak_sec_test_pending_lock',
          previous_secret_expires_at: '2026-04-01T10:15:00Z',
        });
      }),
    );

    const user = userEvent.setup();
    await openApplicationsTab(user);

    await user.click(screen.getByRole('button', { name: /rotate secret.*github-actions-deploy/i }));
    const rotateDialog = await screen.findByRole('dialog', { name: /rotate client secret/i });
    await user.click(within(rotateDialog).getByRole('button', { name: /^rotate secret$/i }));

    // While pending, close X and Cancel are disabled, and Escape / backdrop click do not close.
    await waitFor(() => {
      expect(
        within(rotateDialog).getByRole('button', { name: /close rotate secret dialog/i }),
      ).toBeDisabled();
      expect(within(rotateDialog).getByRole('button', { name: /^cancel$/i })).toBeDisabled();
    });

    await user.keyboard('{Escape}');
    const backdrop = rotateDialog.parentElement;
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop!);
    expect(screen.getByRole('dialog', { name: /rotate client secret/i })).toBeInTheDocument();

    resolveRotate();
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /rotate client secret/i }),
      ).not.toBeInTheDocument();
    });
  });

  it('links per-field validation errors via aria-invalid and aria-describedby and focuses the first invalid control', async () => {
    const user = userEvent.setup();
    await openApplicationsTab(user);

    await user.click(screen.getByRole('button', { name: /create application/i }));
    const dialog = await screen.findByRole('dialog', { name: /create oauth2 application/i });

    const nameInput = within(dialog).getByLabelText(/application name/i);
    const ttlInput = within(dialog).getByLabelText(/access token ttl/i);
    const scopesFieldset = within(dialog).getByRole('group', { name: /permission scopes/i });
    const [firstScopeCheckbox] = within(scopesFieldset).getAllByRole('checkbox');
    if (!firstScopeCheckbox) {
      throw new Error('Expected at least one scope checkbox');
    }
    const submitBtn = within(dialog).getByRole('button', { name: /^create application$/i });

    // Set invalid TTL and leave name & scopes empty, then submit.
    await user.clear(ttlInput);
    await user.type(ttlInput, '2');
    await user.click(submitBtn);

    // Name error is linked and name input receives focus first.
    expect(nameInput).toHaveFocus();
    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    const nameError = within(dialog).getByText(/application name is required\./i);
    expect(nameError.closest('[role="alert"]')).toHaveAttribute('id', 'oauth-app-name-error');
    expect(nameInput).toHaveAttribute('aria-describedby', 'oauth-app-name-error');

    // TTL error is linked alongside its hint in aria-describedby.
    expect(ttlInput).toHaveAttribute('aria-invalid', 'true');
    const ttlError = within(dialog).getByText(/token ttl must be between 5 and 60 minutes\./i);
    expect(ttlError.closest('[role="alert"]')).toHaveAttribute('id', 'oauth-app-ttl-error');
    expect(ttlInput.getAttribute('aria-describedby')).toContain('oauth-app-ttl-error');
    expect(ttlInput.getAttribute('aria-describedby')).toContain('oauth-app-ttl-hint');

    // Scopes error is linked on the fieldset and propagated to enabled checkboxes.
    const scopesError = within(dialog).getByText(/select at least one permission scope\./i);
    const scopesAlert = scopesError.closest('[role="alert"]');
    expect(scopesAlert).not.toBeNull();
    const scopesErrorId = scopesAlert!.getAttribute('id');
    expect(scopesErrorId).toBeTruthy();
    expect(scopesFieldset).toHaveAttribute('aria-describedby', scopesErrorId);
    expect(firstScopeCheckbox).toHaveAttribute('aria-invalid', 'true');
    expect(firstScopeCheckbox.getAttribute('aria-describedby')).toContain(scopesErrorId!);

    // Editing name clears the name error; resubmitting focuses TTL next.
    await user.type(nameInput, 'valid-app');
    expect(nameInput).not.toHaveAttribute('aria-invalid');
    expect(within(dialog).queryByText(/application name is required\./i)).not.toBeInTheDocument();

    await user.click(submitBtn);
    expect(ttlInput).toHaveFocus();

    // Fixing TTL clears the TTL error; resubmitting focuses the first scope checkbox.
    await user.clear(ttlInput);
    await user.type(ttlInput, '15');
    expect(ttlInput).not.toHaveAttribute('aria-invalid');
    expect(
      within(dialog).queryByText(/token ttl must be between 5 and 60 minutes\./i),
    ).not.toBeInTheDocument();

    await user.click(submitBtn);
    expect(firstScopeCheckbox).toHaveFocus();

    // Selecting a scope clears the scopes error.
    await user.click(firstScopeCheckbox);
    expect(firstScopeCheckbox).not.toHaveAttribute('aria-invalid');
    expect(
      within(dialog).queryByText(/select at least one permission scope\./i),
    ).not.toBeInTheDocument();
  });

  it('exposes distinct copy button labels, announces copy status and errors, opens DetailPopovers, and announces filtered counts', async () => {
    const user = userEvent.setup();
    await openApplicationsTab(user);

    // 1. No hover-only title attributes on non-focusable table cells (descriptions or timestamps).
    const table = screen.getByRole('table');
    expect(table.querySelectorAll('div[title], span[title], code[title], p[title]')).toHaveLength(
      0,
    );

    // 2. Description and Last Used DetailPopovers open on activation and close on Escape returning focus.
    const descTrigger = within(table).getByRole('button', {
      name: /nightly orchestrator triggering approved de-identification runs/i,
    });
    descTrigger.focus();
    await user.keyboard('{Enter}');
    const descDialog = await screen.findByRole('dialog', {
      name: /full description for airflow-nightly-sync/i,
    });
    expect(descDialog).toHaveTextContent(
      /nightly orchestrator triggering approved de-identification runs/i,
    );
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /full description for airflow-nightly-sync/i }),
    ).not.toBeInTheDocument();
    expect(descTrigger).toHaveFocus();

    const airflowRow = screen.getByText('airflow-nightly-sync').closest('tr');
    expect(airflowRow).not.toBeNull();
    const lastUsedButtons = within(airflowRow!).getAllByRole('button');
    const lastUsedTrigger = lastUsedButtons.find(
      (btn) => btn.hasAttribute('aria-expanded') && btn !== descTrigger,
    );
    expect(lastUsedTrigger).toBeDefined();
    lastUsedTrigger!.focus();
    await user.keyboard('{Enter}');
    const lastUsedDialog = await screen.findByRole('dialog', {
      name: /exact last used timestamp for airflow-nightly-sync/i,
    });
    expect(lastUsedDialog).toHaveTextContent(/last used/i);
    await user.keyboard('{Escape}');
    expect(lastUsedTrigger).toHaveFocus();

    // 3. Filtering announces updated application counts via LiveAnnouncerProvider.
    const statusSelect = screen.getByLabelText(/filter by status/i);
    await user.selectOptions(statusSelect, 'revoked');
    await waitFor(() => {
      expect(screen.getByTestId('live-announcer')).toHaveTextContent(
        /showing 1 of 3 applications\./i,
      );
    });

    await user.selectOptions(statusSelect, 'all');
    const searchInput = screen.getByLabelText(/search application name or client id/i);
    await user.type(searchInput, 'nonexistent-app-xyz');
    await waitFor(
      () => {
        expect(screen.getByTestId('live-announcer')).toHaveTextContent(
          /no oauth2 applications match the current filters\./i,
        );
      },
      { timeout: 2000 },
    );
    await user.clear(searchInput);

    // 4. One-time credential reveal banner exposes three distinct CopyButton aria-labels with live feedback.
    await user.click(screen.getByRole('button', { name: /rotate secret.*github-actions-deploy/i }));
    const rotateDialog = await screen.findByRole('dialog', { name: /rotate client secret/i });
    await user.click(within(rotateDialog).getByRole('button', { name: /^rotate secret$/i }));

    const banner = await screen.findByRole('region', { name: /one-time client secret reveal/i });
    const copyClientIdBtn = within(banner).getByRole('button', { name: 'Copy Client ID' });
    const copyClientSecretBtn = within(banner).getByRole('button', { name: 'Copy Client Secret' });
    const copyCurlBtn = within(banner).getByRole('button', { name: 'Copy curl command' });

    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    try {
      await user.click(copyClientIdBtn);
      await waitFor(() => {
        expect(copyClientIdBtn).toHaveAccessibleName('Copied Client ID');
      });
      expect(screen.getByTestId('live-announcer')).toHaveTextContent('Copied Client ID');

      await user.click(copyClientSecretBtn);
      await waitFor(() => {
        expect(copyClientSecretBtn).toHaveAccessibleName('Copied Client Secret');
      });

      await user.click(copyCurlBtn);
      await waitFor(() => {
        expect(copyCurlBtn).toHaveAccessibleName('Copied curl command');
      });

      // Clipboard rejection surfaces a visible role="alert" error inside the credential banner.
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: vi.fn().mockRejectedValue(new Error('Clipboard blocked')) },
        configurable: true,
      });
      Object.defineProperty(document, 'execCommand', {
        value: vi.fn().mockReturnValue(false),
        configurable: true,
      });

      await user.click(copyClientIdBtn);
      const alert = await within(banner).findByRole('alert');
      expect(alert).toHaveTextContent(/unable to copy client id/i);
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
      if (originalExecCommand) {
        Object.defineProperty(document, 'execCommand', originalExecCommand);
      } else {
        Reflect.deleteProperty(document, 'execCommand');
      }
    }
  });

  it('displays /api/auth/oauth/token in the Access token TTL hint', async () => {
    const user = userEvent.setup();
    await openApplicationsTab(user);

    await user.click(screen.getByRole('button', { name: /create application/i }));
    const dialog = await screen.findByRole('dialog', { name: /create oauth2 application/i });

    const ttlInput = within(dialog).getByLabelText(/access token ttl/i);
    expect(ttlInput).toHaveAccessibleDescription(
      /short-lived ml-dsa-65 bearer tokens minted by \/api\/auth\/oauth\/token \(5–60 minutes\)\./i,
    );
    expect(within(dialog).queryByText(/minted by \/oauth\/token/i)).not.toBeInTheDocument();
  });

  it('omits scopes on metadata-only PATCH and locks scope checkboxes with read-only badges for unheld scopes', async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    server.use(
      http.patch(`*${API_BASE}/auth/applications/:id`, async ({ params, request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedBodies.push(body);
        return HttpResponse.json({
          id: String(params.id),
          name: typeof body.name === 'string' ? body.name : 'github-actions-deploy',
          description: typeof body.description === 'string' ? body.description : '',
          client_id: 'unbak_app_9f4a2b7c1e8d',
          scopes: ['runs:execute', 'pipelines:dry_run'],
          token_ttl_minutes:
            typeof body.token_ttl_minutes === 'number' ? body.token_ttl_minutes : 15,
          status: 'active',
          created_by: 'u-admin',
          created_by_username: 'casey.admin',
          created_at: '2026-03-01T10:00:00Z',
          updated_at: '2026-03-02T10:00:00Z',
          last_used_at: null,
          revoked_at: null,
          previous_secret_expires_at: null,
        });
      }),
    );

    const user = userEvent.setup();
    // Delegated admin holds users:manage and pipelines:dry_run, but lacks runs:execute.
    await openApplicationsTabWithPermissions(user, ['users:manage', 'pipelines:dry_run']);

    await user.click(screen.getByRole('button', { name: /edit.*github-actions-deploy/i }));
    const editDialog = await screen.findByRole('dialog', {
      name: /edit github-actions-deploy/i,
    });

    const scopesFieldset = within(editDialog).getByRole('group', {
      name: /permission scopes \(2 selected\)/i,
    });
    expect(
      within(scopesFieldset).getByText(/scopes outside your permissions \(read-only\)/i),
    ).toBeInTheDocument();
    expect(within(scopesFieldset).getByText('runs:execute')).toBeInTheDocument();
    expect(
      within(scopesFieldset).getByText(
        /scope edits are locked because this application includes permissions you do not hold/i,
      ),
    ).toBeInTheDocument();

    const pipelinesDryRunCheckbox = within(scopesFieldset).getByRole('checkbox', {
      name: /pipelines:dry_run/i,
    });
    expect(pipelinesDryRunCheckbox).toBeChecked();
    expect(pipelinesDryRunCheckbox).toBeDisabled();

    const nameInput = within(editDialog).getByLabelText(/application name/i);
    const descriptionInput = within(editDialog).getByLabelText(/description/i);
    const ttlInput = within(editDialog).getByLabelText(/access token ttl/i);

    await user.clear(nameInput);
    await user.type(nameInput, 'github-actions-deploy-renamed');
    await user.clear(descriptionInput);
    await user.type(descriptionInput, 'Updated deployment description');
    await user.clear(ttlInput);
    await user.type(ttlInput, '25');

    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /edit github-actions-deploy/i }),
      ).not.toBeInTheDocument();
    });

    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]).toEqual({
      name: 'github-actions-deploy-renamed',
      description: 'Updated deployment description',
      token_ttl_minutes: 25,
    });
    expect('scopes' in capturedBodies[0]!).toBe(false);
  });

  it('omits scopes when unchanged and sends updated scopes when modified by an admin holding all scopes', async () => {
    const capturedBodies: UpdateOAuthApplicationRequest[] = [];
    let currentScopes: Permission[] = ['runs:execute', 'pipelines:dry_run'];

    server.use(
      http.patch(`*${API_BASE}/auth/applications/:id`, async ({ params, request }) => {
        const body = (await request.json()) as UpdateOAuthApplicationRequest;
        capturedBodies.push(body);
        if (body.scopes) {
          currentScopes = [...body.scopes];
        }
        return HttpResponse.json({
          id: String(params.id),
          name: body.name ?? 'github-actions-deploy',
          description: body.description ?? 'CI/CD runner',
          client_id: 'unbak_app_9f4a2b7c1e8d',
          scopes: currentScopes,
          token_ttl_minutes: body.token_ttl_minutes ?? 15,
          status: 'active',
          created_by: 'u-admin',
          created_by_username: 'casey.admin',
          created_at: '2026-03-01T10:00:00Z',
          updated_at: '2026-03-02T10:00:00Z',
          last_used_at: null,
          revoked_at: null,
          previous_secret_expires_at: null,
        });
      }),
    );

    const user = userEvent.setup();
    await openApplicationsTab(user);

    // 1. Metadata-only edit omits scopes even when caller holds all scopes.
    await user.click(screen.getByRole('button', { name: /edit.*github-actions-deploy/i }));
    let editDialog = await screen.findByRole('dialog', {
      name: /edit github-actions-deploy/i,
    });
    const ttlInput = within(editDialog).getByLabelText(/access token ttl/i);
    await user.clear(ttlInput);
    await user.type(ttlInput, '20');
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /edit github-actions-deploy/i }),
      ).not.toBeInTheDocument();
    });

    expect(capturedBodies).toHaveLength(1);
    expect('scopes' in capturedBodies[0]!).toBe(false);

    // 2. Scope edit includes the updated scopes array.
    await user.click(screen.getByRole('button', { name: /edit.*github-actions-deploy/i }));
    editDialog = await screen.findByRole('dialog', {
      name: /edit github-actions-deploy/i,
    });
    await user.click(within(editDialog).getByLabelText(/catalog:read/i));
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /edit github-actions-deploy/i }),
      ).not.toBeInTheDocument();
    });

    expect(capturedBodies).toHaveLength(2);
    expect(capturedBodies[1]!.scopes).toEqual(
      expect.arrayContaining(['runs:execute', 'pipelines:dry_run', 'catalog:read']),
    );
  });

  it('shows an empty-state notice and disables Create Application when the caller has no delegable permissions', async () => {
    const postSpy = vi.fn();
    server.use(
      http.post(`*${API_BASE}/auth/applications`, () => {
        postSpy();
        return HttpResponse.json({}, { status: 201 });
      }),
    );

    const user = userEvent.setup();
    // Admin holds only forbidden OAuth2 scopes.
    await openApplicationsTabWithPermissions(user, [
      'users:manage',
      'roles:manage',
      'samples:unmask',
    ]);

    await user.click(screen.getByRole('button', { name: /create application/i }));
    const createDialog = await screen.findByRole('dialog', {
      name: /create oauth2 application/i,
    });

    const scopesFieldset = within(createDialog).getByRole('group', {
      name: /permission scopes \(0 selected\)/i,
    });
    expect(
      within(scopesFieldset).getByText(/no delegable permissions available/i),
    ).toBeInTheDocument();
    expect(within(scopesFieldset).getByText('users:manage')).toBeInTheDocument();
    expect(within(scopesFieldset).getByText('roles:manage')).toBeInTheDocument();
    expect(within(scopesFieldset).getByText('samples:unmask')).toBeInTheDocument();
    expect(
      within(createDialog).queryByRole('region', { name: /permission scopes/i }),
    ).not.toBeInTheDocument();

    const submitButton = within(createDialog).getByRole('button', {
      name: /^create application$/i,
    });
    expect(submitButton).toHaveAttribute('aria-disabled', 'true');

    await user.type(within(createDialog).getByLabelText(/application name/i), 'blocked-app');
    await user.click(submitButton);
    expect(postSpy).not.toHaveBeenCalled();
    expect(
      within(createDialog).queryByText(/select at least one permission scope\./i),
    ).not.toBeInTheDocument();

    await user.click(within(createDialog).getByRole('button', { name: /^cancel$/i }));

    // In edit mode, the same admin can still view all unheld scopes as read-only badges and save metadata.
    await user.click(screen.getByRole('button', { name: /edit.*github-actions-deploy/i }));
    const editDialog = await screen.findByRole('dialog', {
      name: /edit github-actions-deploy/i,
    });
    expect(within(editDialog).getByText('pipelines:dry_run')).toBeInTheDocument();
    expect(within(editDialog).getByText('runs:execute')).toBeInTheDocument();
    expect(
      within(editDialog).queryByRole('region', { name: /permission scopes/i }),
    ).not.toBeInTheDocument();
    const saveButton = within(editDialog).getByRole('button', { name: /save changes/i });
    expect(saveButton).not.toHaveAttribute('aria-disabled', 'true');
    expect(saveButton).not.toBeDisabled();
  });

  it('renders future overlap countdown with exact UTC DetailPopover instead of Overlap until just now', async () => {
    const user = userEvent.setup();
    await openApplicationsTab(user);

    await user.click(screen.getByRole('button', { name: /rotate secret.*airflow-nightly-sync/i }));
    const rotateDialog = await screen.findByRole('dialog', { name: /rotate client secret/i });
    await user.selectOptions(within(rotateDialog).getByLabelText(/overlap window/i), '30');
    await user.click(within(rotateDialog).getByRole('button', { name: /^rotate secret$/i }));

    const table = screen.getByRole('table');
    const airflowRow = within(table).getByText('airflow-nightly-sync').closest('tr');
    expect(airflowRow).not.toBeNull();
    expect(within(airflowRow!).queryByText(/overlap until just now/i)).not.toBeInTheDocument();

    const expiryTrigger = await within(airflowRow!).findByRole('button', {
      name: /expires in (29m|30m)/i,
    });
    expect(expiryTrigger).toBeInTheDocument();

    await user.click(expiryTrigger);
    const expiryDialog = await screen.findByRole('dialog', {
      name: /exact previous secret expiry timestamp for airflow-nightly-sync/i,
    });
    expect(expiryDialog).toHaveTextContent(/previous secret expires/i);
    expect(expiryDialog).toHaveTextContent(/UTC/);

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', {
        name: /exact previous secret expiry timestamp for airflow-nightly-sync/i,
      }),
    ).not.toBeInTheDocument();
    expect(expiryTrigger).toHaveFocus();
  });

  it('renders wrapped selectable credentials, enforces copy-before-dismiss, and clears guard after copying secret or curl', async () => {
    const user = userEvent.setup();
    await openApplicationsTab(user);

    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    try {
      await user.click(
        screen.getByRole('button', { name: /rotate secret.*github-actions-deploy/i }),
      );
      const rotateDialog = await screen.findByRole('dialog', { name: /rotate client secret/i });
      await user.click(within(rotateDialog).getByRole('button', { name: /^rotate secret$/i }));

      const banner = await screen.findByRole('region', { name: /one-time client secret reveal/i });
      const clientIdCode = within(banner)
        .getAllByText(/^unbak_app_/i)
        .find((node) => node.tagName === 'CODE');
      expect(clientIdCode).toBeDefined();
      expect(clientIdCode).toHaveClass('break-all', 'select-all');
      expect(clientIdCode).not.toHaveClass('truncate');

      const secretNodes = within(banner).getAllByText(/unbak_sec_/i);
      const clientSecretCode = secretNodes.find((node) => node.tagName === 'CODE');
      expect(clientSecretCode).toBeDefined();
      expect(clientSecretCode).toHaveClass('break-all', 'select-all');
      expect(clientSecretCode).not.toHaveClass('truncate');

      // Copying Client ID alone does not satisfy secret copy guard.
      await user.click(within(banner).getByRole('button', { name: 'Copy Client ID' }));
      await user.click(within(banner).getByRole('button', { name: /dismiss credential banner/i }));

      const confirmGroup = within(banner).getByRole('group', {
        name: /confirm dismissing uncopied secret/i,
      });
      const cancelBtn = within(confirmGroup).getByRole('button', { name: /^cancel$/i });
      expect(cancelBtn).toHaveFocus();

      // Escape cancels confirmation and returns focus to dismiss button.
      await user.keyboard('{Escape}');
      expect(
        within(banner).queryByRole('group', { name: /confirm dismissing uncopied secret/i }),
      ).not.toBeInTheDocument();
      await waitFor(() => {
        expect(
          within(banner).getByRole('button', { name: /dismiss credential banner/i }),
        ).toHaveFocus();
      });

      // Re-open confirmation, then copy curl command -> confirmation clears and dismiss succeeds immediately.
      await user.click(within(banner).getByRole('button', { name: /dismiss credential banner/i }));
      expect(
        within(banner).getByRole('group', { name: /confirm dismissing uncopied secret/i }),
      ).toBeInTheDocument();
      await user.click(within(banner).getByRole('button', { name: 'Copy curl command' }));
      await waitFor(() => {
        expect(
          within(banner).queryByRole('group', { name: /confirm dismissing uncopied secret/i }),
        ).not.toBeInTheDocument();
      });

      await user.click(within(banner).getByRole('button', { name: /dismiss credential banner/i }));
      expect(
        screen.queryByRole('region', { name: /one-time client secret reveal/i }),
      ).not.toBeInTheDocument();
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
  });

  it('guards tab navigation while a revealed secret is uncopied with Copy secret & continue and Leave without copying', async () => {
    const user = userEvent.setup();
    await openApplicationsTab(user);

    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    try {
      // Rotate to reveal an uncopied secret.
      await user.click(
        screen.getByRole('button', { name: /rotate secret.*github-actions-deploy/i }),
      );
      const rotateDialog = await screen.findByRole('dialog', { name: /rotate client secret/i });
      await user.click(within(rotateDialog).getByRole('button', { name: /^rotate secret$/i }));
      await screen.findByRole('region', { name: /one-time client secret reveal/i });

      // Attempting to switch to Users tab opens the shared dirty-navigation guard dialog.
      await user.click(screen.getByRole('tab', { name: /^users$/i }));
      const guardDialog = await screen.findByRole('dialog', {
        name: /uncopied oauth2 client secret/i,
      });
      expect(
        within(guardDialog).getByRole('button', { name: /copy secret & continue/i }),
      ).toBeInTheDocument();
      expect(
        within(guardDialog).getByRole('button', { name: /leave without copying/i }),
      ).toBeInTheDocument();

      // Choosing Copy secret & continue copies the secret and completes navigation.
      await user.click(
        within(guardDialog).getByRole('button', { name: /copy secret & continue/i }),
      );
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^unbak_sec_/));
      });
      await screen.findByText('Casey Morales');

      // Return to Applications tab, rotate again, and choose Leave without copying.
      await user.click(screen.getByRole('tab', { name: /^applications$/i }));
      await screen.findByRole('heading', { name: /workspace oauth2 applications/i });
      await user.click(
        screen.getByRole('button', { name: /rotate secret.*github-actions-deploy/i }),
      );
      const rotateDialog2 = await screen.findByRole('dialog', { name: /rotate client secret/i });
      await user.click(within(rotateDialog2).getByRole('button', { name: /^rotate secret$/i }));
      await screen.findByRole('region', { name: /one-time client secret reveal/i });

      await user.click(screen.getByRole('tab', { name: /^users$/i }));
      const guardDialog2 = await screen.findByRole('dialog', {
        name: /uncopied oauth2 client secret/i,
      });
      await user.click(
        within(guardDialog2).getByRole('button', { name: /leave without copying/i }),
      );
      await screen.findByText('Casey Morales');
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
  });

  it('shows a visible dismissible LiveStatusRegion for mutations and restores focus to Create Application on dismiss', async () => {
    const user = userEvent.setup();
    await openApplicationsTab(user);

    const createButton = screen.getByRole('button', { name: /create application/i });
    await user.click(screen.getByRole('button', { name: /edit.*airflow-nightly-sync/i }));
    const editDialog = await screen.findByRole('dialog', {
      name: /edit airflow-nightly-sync/i,
    });
    const ttlInput = within(editDialog).getByLabelText(/access token ttl/i);
    await user.clear(ttlInput);
    await user.type(ttlInput, '25');
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));

    const statusMsg = await screen.findByText(/updated oauth2 application airflow-nightly-sync\./i);
    expect(statusMsg.closest('.sr-only')).toBeNull();

    const dismissBtn = screen.getByRole('button', { name: /^dismiss$/i });
    await user.click(dismissBtn);
    expect(
      screen.queryByText(/updated oauth2 application airflow-nightly-sync\./i),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      expect(createButton).toHaveFocus();
    });
  });

  it('preserves already-loaded application rows beneath QueryErrorBanner when a background refetch fails', async () => {
    let failNextList = false;
    server.use(
      http.get(`*${API_BASE}/auth/applications`, () => {
        if (failNextList) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Temporary network outage' } },
            { status: 500 },
          );
        }
        return undefined;
      }),
    );

    const user = userEvent.setup();
    await openApplicationsTab(user);

    expect(screen.getByText('github-actions-deploy')).toBeInTheDocument();

    // Fail the next refetch triggered by an edit mutation's query invalidation.
    failNextList = true;
    await user.click(screen.getByRole('button', { name: /edit.*airflow-nightly-sync/i }));
    const editDialog = await screen.findByRole('dialog', { name: /edit airflow-nightly-sync/i });
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));

    await screen.findByText(/unable to load oauth2 applications\./i);
    expect(screen.getByText('github-actions-deploy')).toBeInTheDocument();
    expect(screen.getByText('airflow-nightly-sync')).toBeInTheDocument();
  });

  it('shows an explicit empty-catalog notice and read-only formScopes when the permission catalog is empty', async () => {
    server.use(http.get(`*${API_BASE}/permissions`, () => HttpResponse.json([])));

    const user = userEvent.setup();
    await openApplicationsTab(user);

    // Create modal shows permission catalog unavailable notice and disables submit.
    await user.click(screen.getByRole('button', { name: /create application/i }));
    const createDialog = await screen.findByRole('dialog', {
      name: /create oauth2 application/i,
    });
    expect(within(createDialog).getByText(/permission catalog unavailable/i)).toBeInTheDocument();
    expect(
      within(createDialog).getByRole('button', { name: /^create application$/i }),
    ).toHaveAttribute('aria-disabled', 'true');
    await user.click(within(createDialog).getByRole('button', { name: /^cancel$/i }));

    // Edit modal shows all assigned scopes in read-only list matching selected count.
    await user.click(screen.getByRole('button', { name: /edit.*github-actions-deploy/i }));
    const editDialog = await screen.findByRole('dialog', {
      name: /edit github-actions-deploy/i,
    });
    const scopesFieldset = within(editDialog).getByRole('group', {
      name: /permission scopes \(2 selected\)/i,
    });
    expect(within(scopesFieldset).getByText(/assigned scopes \(read-only\)/i)).toBeInTheDocument();
    expect(within(scopesFieldset).getByText('pipelines:dry_run')).toBeInTheDocument();
    expect(within(scopesFieldset).getByText('runs:execute')).toBeInTheDocument();
    expect(
      within(scopesFieldset).getByText(/permission catalog is currently empty/i),
    ).toBeInTheDocument();
  });
});
