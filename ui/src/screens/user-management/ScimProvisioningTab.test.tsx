import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { API_BASE, setBearerToken } from '../../api/client';
import { issueMockSession } from '../../mocks/handlers';
import { server } from '../../mocks/server';
import { renderAppAs } from '../../test/renderApp';
import { ScimProvisioningTab } from './ScimProvisioningTab';

function createDeferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function openScimTab(user: ReturnType<typeof userEvent.setup>) {
  renderAppAs('casey.admin', 'users');
  const scimTab = await screen.findByRole('tab', { name: /scim provisioning/i });
  await user.click(scimTab);
  await screen.findByLabelText(/scim base url/i);
  await screen.findByText('IdP Production');
}

describe('SCIM 2.0 Provisioning UI', () => {
  it('hides the SCIM Provisioning tab from users without users:manage', async () => {
    renderAppAs('pat.viewer', 'users');

    expect(await screen.findByText(/administrator permissions required/i)).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /scim provisioning/i })).not.toBeInTheDocument();
  });

  it('shows SCIM badge and overwrite warning for SCIM-provisioned users on the Users tab', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const jordanCard = await screen.findByRole('article', { name: /user jordan\.approver/i });
    expect(within(jordanCard).getByTestId('user-scim-badge')).toHaveTextContent('SCIM');

    const caseyCard = screen.getByRole('article', { name: /user casey\.admin/i });
    expect(within(caseyCard).queryByTestId('user-scim-badge')).not.toBeInTheDocument();

    await user.click(within(jordanCard).getByRole('button', { name: /edit access/i }));
    const warning = await within(jordanCard).findByTestId('scim-overwrite-warning');
    expect(warning).toHaveTextContent(/managed via scim 2\.0/i);
    expect(warning).toHaveTextContent(/overwritten on the next scim sync/i);
  });

  it('lets admins view SCIM Base URL, generate & revoke tokens, map IdP groups, and inspect activity', async () => {
    const user = userEvent.setup();
    await openScimTab(user);

    // 1. SCIM Base URL
    const baseUrlInput = screen.getByLabelText(/scim base url/i);
    expect(baseUrlInput).toHaveValue(`${window.location.origin}/scim/v2`);

    // 2. Seeded tokens, groups, and activity render
    expect(screen.getByText('IdP Production')).toBeInTheDocument();
    expect(screen.getByText('Rotation Token')).toBeInTheDocument();
    expect(screen.getByText('unbak-approvers')).toBeInTheDocument();
    expect(screen.getByText('sam.contractor@unbak.example.com')).toBeInTheDocument();

    // 3. Generate a new SCIM bearer token -> one-time reveal banner + added to table
    await user.click(screen.getByRole('button', { name: /generate token/i }));
    await user.type(screen.getByLabelText(/token name/i), 'Okta Staging');
    await user.click(screen.getByRole('button', { name: /create scim token/i }));

    const revealBanner = await screen.findByTestId('scim-revealed-token-banner');
    expect(revealBanner).toHaveTextContent(/scim_live_/);
    expect(revealBanner).toHaveTextContent(/will not be shown again/i);

    // 4. Revoke the newly created token using token-specific accessible names
    const tokensSection = screen.getByRole('region', { name: /^scim bearer tokens$/i });
    const stagingCell = await within(tokensSection).findByText('Okta Staging');
    const stagingRow = stagingCell.closest('tr') as HTMLTableRowElement;
    await user.click(
      within(stagingRow).getByRole('button', { name: /^revoke for okta staging$/i }),
    );
    await user.click(
      within(stagingRow).getByRole('button', { name: /^confirm revoke for okta staging$/i }),
    );

    await waitFor(() => {
      expect(within(stagingRow).getByText('Revoked')).toBeInTheDocument();
    });

    // 5. Update a synced IdP group's mapped unbak role
    const viewersSelect = screen.getByLabelText(/mapped unbak role for unbak-viewers/i);
    await user.selectOptions(viewersSelect, 'viewer');

    await waitFor(() => {
      expect(viewersSelect).toHaveValue('viewer');
    });

    // Recent SCIM activity reflects the mapping update
    const activitySection = screen.getByRole('region', { name: /^recent scim activity$/i });
    expect(await within(activitySection).findByText(/mapped to viewer/i)).toBeInTheDocument();
  });

  it('manages disclosure focus, Escape dismissal, and revealed token banner focus restoration', async () => {
    const user = userEvent.setup();
    await openScimTab(user);

    const trigger = screen.getByRole('button', { name: /generate token/i });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');

    // Opening moves focus into #scim-token-name and exposes disclosure attributes
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const panelId = trigger.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    const tokenNameInput = screen.getByLabelText(/token name/i);
    expect(tokenNameInput).toHaveFocus();

    // Pressing Escape closes the form and restores focus to the trigger
    await user.keyboard('{Escape}');
    expect(screen.queryByLabelText(/token name/i)).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();

    // Clicking Cancel closes the form and restores focus to the trigger
    await user.click(trigger);
    expect(screen.getByLabelText(/token name/i)).toHaveFocus();
    await user.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByLabelText(/token name/i)).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Submitting creates the token, restores focus to trigger, and Dismiss restores focus to trigger
    await user.click(trigger);
    await user.type(screen.getByLabelText(/token name/i), 'Entra Focus Check');
    await user.click(screen.getByRole('button', { name: /create scim token/i }));

    const revealBanner = await screen.findByTestId('scim-revealed-token-banner');
    expect(revealBanner).toHaveTextContent(/entra focus check/i);
    expect(trigger).toHaveFocus();

    await user.click(within(revealBanner).getByRole('button', { name: /^dismiss$/i }));
    await waitFor(() => {
      expect(screen.queryByTestId('scim-revealed-token-banner')).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();
  });

  it('manages inline revoke confirmation focus, status announcements, and error alerts', async () => {
    const user = userEvent.setup();
    await openScimTab(user);

    const tokensSection = screen.getByRole('region', { name: /^scim bearer tokens$/i });
    const prodCell = within(tokensSection).getByText('IdP Production');
    const prodRow = prodCell.closest('tr') as HTMLTableRowElement;

    // Opening confirmation focuses Cancel as the safe default; Escape returns focus to trigger
    const revokeTrigger = within(prodRow).getByRole('button', {
      name: /^revoke for idp production$/i,
    });
    await user.click(revokeTrigger);
    const confirmGroup = within(prodRow).getByRole('group', {
      name: /confirm revoke token idp production/i,
    });
    const cancelBtn = within(confirmGroup).getByRole('button', { name: /^cancel$/i });
    expect(cancelBtn).toHaveFocus();

    await user.keyboard('{Escape}');
    const restoredTrigger = within(prodRow).getByRole('button', {
      name: /^revoke for idp production$/i,
    });
    expect(restoredTrigger).toHaveFocus();

    // Failed revocation announces role="alert" and keeps confirmation open for retry
    server.use(
      http.delete(`${API_BASE}/scim/tokens/:id`, () =>
        HttpResponse.json(
          {
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: 'Token revocation temporarily unavailable.',
            },
          },
          { status: 503 },
        ),
      ),
    );

    await user.click(restoredTrigger);
    const confirmBtn = within(prodRow).getByRole('button', {
      name: /^confirm revoke for idp production$/i,
    });
    await user.click(confirmBtn);

    const tokenAlert = await within(tokensSection).findByRole('alert');
    expect(tokenAlert).toHaveTextContent(/token revocation temporarily unavailable/i);
    expect(
      within(prodRow).getByRole('button', { name: /^confirm revoke for idp production$/i }),
    ).toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);

    // Succeeding revocation announces role="status" and moves focus to the persistent status region
    server.resetHandlers();
    await user.click(
      within(prodRow).getByRole('button', { name: /^confirm revoke for idp production$/i }),
    );

    await waitFor(() => {
      expect(within(prodRow).getByText('Revoked')).toBeInTheDocument();
    });
    const tokenStatus = within(tokensSection).getByTestId('scim-tokens-status');
    expect(tokenStatus).toHaveAttribute('role', 'status');
    expect(tokenStatus).toHaveTextContent(/revoked scim token "idp production"/i);
    expect(tokenStatus).toHaveFocus();
  });

  it('keeps focus on group role Select and activity Refresh button with aria-disabled and aria-busy while pending', async () => {
    const user = userEvent.setup();
    await openScimTab(user);

    // 1. Group role Select stays focusable with aria-disabled + aria-busy while mutation is pending
    const mappingGate = createDeferred();
    let mappingRequestCount = 0;

    server.use(
      http.put(`${API_BASE}/scim/groups/:id/mapping`, async ({ params, request }) => {
        mappingRequestCount += 1;
        const body = (await request.json()) as { mapped_role: string | null };
        await mappingGate.promise;
        return HttpResponse.json({
          id: params.id,
          display_name: 'unbak-viewers',
          external_id: 'okta-grp-viewers',
          member_count: 3,
          mapped_role: body.mapped_role,
          updated_at: new Date().toISOString(),
        });
      }),
    );

    const groupsSection = screen.getByRole('region', { name: /^synced idp groups$/i });
    const viewersSelect = within(groupsSection).getByLabelText(
      /mapped unbak role for unbak-viewers/i,
    );
    viewersSelect.focus();
    await user.selectOptions(viewersSelect, 'viewer');

    await waitFor(() => {
      expect(viewersSelect).toHaveAttribute('aria-disabled', 'true');
      expect(viewersSelect).toHaveAttribute('aria-busy', 'true');
    });
    expect(viewersSelect).not.toBeDisabled();
    expect(viewersSelect).toHaveFocus();

    // Additional changes while pending are ignored
    fireEvent.change(viewersSelect, { target: { value: 'admin' } });
    expect(mappingRequestCount).toBe(1);

    mappingGate.resolve();

    const groupsStatus = within(groupsSection).getByTestId('scim-groups-status');
    await waitFor(() => {
      expect(groupsStatus).toHaveTextContent(/mapped "unbak-viewers" to/i);
    });
    expect(viewersSelect).not.toHaveAttribute('aria-disabled');
    expect(viewersSelect).not.toHaveAttribute('aria-busy');

    // Group mapping error announces role="alert"
    server.use(
      http.put(`${API_BASE}/scim/groups/:id/mapping`, () =>
        HttpResponse.json(
          { error: { code: 'UNPROCESSABLE_ENTITY', message: 'Role mapping rejected by policy.' } },
          { status: 422 },
        ),
      ),
    );
    await user.selectOptions(viewersSelect, 'approver');
    const groupsAlert = await within(groupsSection).findByRole('alert');
    expect(groupsAlert).toHaveTextContent(/role mapping rejected by policy/i);

    // 2. Activity Refresh button stays focusable with aria-disabled + aria-busy while refetching
    const activityGate = createDeferred();

    server.use(
      http.get(`${API_BASE}/scim/activity`, async () => {
        await activityGate.promise;
        return HttpResponse.json([]);
      }),
    );

    const activitySection = screen.getByRole('region', { name: /^recent scim activity$/i });
    const refreshBtn = within(activitySection).getByRole('button', { name: /^refresh$/i });
    refreshBtn.focus();
    await user.click(refreshBtn);

    await waitFor(() => {
      expect(refreshBtn).toHaveAttribute('aria-disabled', 'true');
      expect(refreshBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(refreshBtn).not.toBeDisabled();
    expect(refreshBtn).toHaveFocus();

    activityGate.resolve();
    await waitFor(() => {
      expect(refreshBtn).not.toHaveAttribute('aria-busy');
    });
  });

  it('announces clipboard copy success and fallback error via LiveStatusRegion', async () => {
    const user = userEvent.setup();
    await openScimTab(user);

    const endpointSection = screen.getByRole('region', { name: /^scim 2\.0 endpoint$/i });
    const copyUrlBtn = within(endpointSection).getByRole('button', { name: /copy url/i });

    // Clipboard success announces polite status
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextSpy },
      configurable: true,
    });

    await user.click(copyUrlBtn);
    const endpointStatus = within(endpointSection).getByTestId('scim-endpoint-status');
    await waitFor(() => {
      expect(endpointStatus).toHaveTextContent(/scim base url copied to clipboard/i);
    });
    expect(writeTextSpy).toHaveBeenCalledWith(`${window.location.origin}/scim/v2`);

    // Clipboard rejection + execCommand failure announces role="alert" manual-copy message
    const rejectingWriteText = vi.fn().mockRejectedValue(new Error('Clipboard blocked'));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: rejectingWriteText },
      configurable: true,
    });
    const execCommandDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand');
    Object.defineProperty(document, 'execCommand', {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
    });

    try {
      await user.click(copyUrlBtn);
      const endpointAlert = await within(endpointSection).findByRole('alert');
      expect(endpointAlert).toHaveTextContent(/unable to copy scim base url automatically/i);

      // Revealed token copy failure also surfaces role="alert"
      await user.click(screen.getByRole('button', { name: /generate token/i }));
      await user.type(screen.getByLabelText(/token name/i), 'Copy Error Token');
      await user.click(screen.getByRole('button', { name: /create scim token/i }));
      const revealBanner = await screen.findByTestId('scim-revealed-token-banner');
      await user.click(within(revealBanner).getByRole('button', { name: /copy token/i }));

      const tokensSection = screen.getByRole('region', { name: /^scim bearer tokens$/i });
      const tokenAlert = await within(tokensSection).findByRole('alert');
      expect(tokenAlert).toHaveTextContent(/unable to copy scim bearer token automatically/i);
    } finally {
      if (execCommandDescriptor) {
        Object.defineProperty(document, 'execCommand', execCommandDescriptor);
      } else {
        Reflect.deleteProperty(document, 'execCommand');
      }
    }
  });

  it('soft-disables SCIM token controls with roles:manage reasons and shows a notice for users:manage-only admins while keeping group mapping active', async () => {
    const user = userEvent.setup();
    const baseSession = issueMockSession('casey.admin');
    const usersOnlySession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        permissions: baseSession.user.permissions.filter((perm) => perm !== 'roles:manage'),
      },
    };

    render(<App initialScreen="users" initialSession={usersOnlySession} />);

    const scimTab = await screen.findByRole('tab', { name: /scim provisioning/i });
    await user.click(scimTab);
    await screen.findByLabelText(/scim base url/i);
    await screen.findByText('IdP Production');

    const tokensSection = screen.getByRole('region', { name: /^scim bearer tokens$/i });

    // Permission notice explains roles:manage requirement
    const notice = within(tokensSection).getByRole('note');
    expect(notice).toHaveTextContent(/roles:manage/i);

    // Generate Token button is soft-disabled with roles:manage reason and does not open form
    const generateBtn = within(tokensSection).getByRole('button', { name: /generate token/i });
    expect(generateBtn).toHaveAttribute('aria-disabled', 'true');
    expect(generateBtn).not.toBeDisabled();
    const generateDescribedBy = generateBtn.getAttribute('aria-describedby');
    expect(generateDescribedBy).toBeTruthy();
    expect(document.getElementById(generateDescribedBy!)).toHaveTextContent(/roles:manage/i);

    await user.click(generateBtn);
    expect(screen.queryByLabelText(/token name/i)).not.toBeInTheDocument();

    // Active token Revoke button is soft-disabled with roles:manage reason and does not open confirm
    const prodRow = within(tokensSection)
      .getByText('IdP Production')
      .closest('tr') as HTMLTableRowElement;
    const revokeBtn = within(prodRow).getByRole('button', { name: /^revoke for idp production$/i });
    expect(revokeBtn).toHaveAttribute('aria-disabled', 'true');
    expect(revokeBtn).not.toBeDisabled();
    const revokeDescribedBy = revokeBtn.getAttribute('aria-describedby');
    expect(revokeDescribedBy).toBeTruthy();
    expect(document.getElementById(revokeDescribedBy!)).toHaveTextContent(/roles:manage/i);

    await user.click(revokeBtn);
    expect(
      within(prodRow).queryByRole('group', { name: /confirm revoke token idp production/i }),
    ).not.toBeInTheDocument();

    // IdP group role mapping still works for users:manage-only admins
    const viewersSelect = screen.getByLabelText(/mapped unbak role for unbak-viewers/i);
    await user.selectOptions(viewersSelect, 'viewer');
    await waitFor(() => {
      expect(viewersSelect).toHaveValue('viewer');
    });
  });

  it('routes HTTP 403 token creation errors to FormErrorSummary without marking Token name invalid and preserves empty-name validation', async () => {
    const user = userEvent.setup();
    await openScimTab(user);

    await user.click(screen.getByRole('button', { name: /generate token/i }));

    // 1. Empty-name validation stays attached to the Token name field
    let postCount = 0;
    server.use(
      http.post(`${API_BASE}/scim/tokens`, () => {
        postCount += 1;
        return HttpResponse.json(
          {
            error: {
              code: 'FORBIDDEN',
              message: 'Missing required permission: roles:manage',
            },
          },
          { status: 403 },
        );
      }),
    );

    const tokenNameInput = screen.getByLabelText(/token name/i);
    await user.click(screen.getByRole('button', { name: /create scim token/i }));

    expect(postCount).toBe(0);
    expect(tokenNameInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText(/enter a descriptive name for this scim token\./i)).toBeInTheDocument();
    expect(document.getElementById('scim-create-token-error')).toBeNull();

    // 2. Non-validation HTTP 403 API error renders in FormErrorSummary without invalidating Token name
    await user.type(tokenNameInput, 'Okta Staging');
    await user.click(screen.getByRole('button', { name: /create scim token/i }));

    await waitFor(() => {
      expect(postCount).toBe(1);
    });
    const formError = await waitFor(() => {
      const el = document.getElementById('scim-create-token-error');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(formError).toHaveAttribute('role', 'alert');
    expect(formError).toHaveTextContent(/missing required permission: roles:manage/i);
    expect(tokenNameInput).not.toHaveAttribute('aria-invalid', 'true');
  });

  it('closes and clears open token form and revoke confirmation if roles:manage is revoked while open', async () => {
    const user = userEvent.setup();
    const session = issueMockSession('casey.admin');
    setBearerToken(session.accessToken);
    try {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });

      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <ScimProvisioningTab canManageRoles={true} />
        </QueryClientProvider>,
      );

      await screen.findByText('IdP Production');

      // Open the create form, type a draft name, and open inline revoke confirmation
      await user.click(screen.getByRole('button', { name: /generate token/i }));
      const tokenNameInput = screen.getByLabelText(/token name/i);
      await user.type(tokenNameInput, 'Stale Draft Token');
      expect(tokenNameInput).toHaveValue('Stale Draft Token');

      const tokensSection = screen.getByRole('region', { name: /^scim bearer tokens$/i });
      const prodRow = within(tokensSection)
        .getByText('IdP Production')
        .closest('tr') as HTMLTableRowElement;
      await user.click(
        within(prodRow).getByRole('button', { name: /^revoke for idp production$/i }),
      );
      expect(
        within(prodRow).getByRole('group', { name: /confirm revoke token idp production/i }),
      ).toBeInTheDocument();

      // Drop roles:manage -> form and revoke confirmation close and PermissionNotice appears
      rerender(
        <QueryClientProvider client={queryClient}>
          <ScimProvisioningTab canManageRoles={false} />
        </QueryClientProvider>,
      );

      expect(screen.queryByLabelText(/token name/i)).not.toBeInTheDocument();
      expect(
        within(prodRow).queryByRole('group', { name: /confirm revoke token idp production/i }),
      ).not.toBeInTheDocument();
      expect(within(tokensSection).getByRole('note')).toHaveTextContent(/roles:manage/i);

      // Re-grant roles:manage -> neither the form nor revoke confirmation pops back open,
      // and reopening the form starts with a clean input
      rerender(
        <QueryClientProvider client={queryClient}>
          <ScimProvisioningTab canManageRoles={true} />
        </QueryClientProvider>,
      );

      expect(screen.queryByLabelText(/token name/i)).not.toBeInTheDocument();
      expect(
        within(prodRow).queryByRole('group', { name: /confirm revoke token idp production/i }),
      ).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /generate token/i }));
      expect(screen.getByLabelText(/token name/i)).toHaveValue('');
    } finally {
      setBearerToken(null);
    }
  });
});
