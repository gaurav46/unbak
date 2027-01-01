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

    expect(
      await screen.findByRole('heading', { name: /platform administrator access required/i }),
    ).toBeInTheDocument();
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
    expect(
      within(tokensSection).getByRole('table', { name: 'SCIM bearer tokens' }),
    ).toBeInTheDocument();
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
    expect(screen.getByRole('table', { name: 'Synced IdP groups' })).toBeInTheDocument();
    const viewersSelect = screen.getByLabelText(/mapped unbak role for unbak-viewers/i);
    await user.selectOptions(viewersSelect, 'viewer');

    await waitFor(() => {
      expect(viewersSelect).toHaveValue('viewer');
    });

    // Recent SCIM activity reflects the mapping update
    const activitySection = screen.getByRole('region', { name: /^recent scim activity$/i });
    expect(await within(activitySection).findByText(/mapped to viewer/i)).toBeInTheDocument();
    expect(
      within(activitySection).getByRole('table', { name: 'Recent SCIM activity' }),
    ).toBeInTheDocument();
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
    const confirmDismissGroup = within(revealBanner).getByRole('group', {
      name: /confirm dismissing uncopied scim token/i,
    });
    const keepOpenBtn = within(confirmDismissGroup).getByRole('button', { name: /^keep open$/i });
    expect(keepOpenBtn).toHaveFocus();

    // Pressing Escape cancels dismissal and keeps the banner open
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('scim-revealed-token-banner')).toBeInTheDocument();

    // Confirming dismissal clears the banner and restores focus to trigger
    await user.click(within(revealBanner).getByRole('button', { name: /^dismiss$/i }));
    await user.click(within(revealBanner).getByRole('button', { name: /^dismiss anyway$/i }));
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

    // Permission notice explains both users:manage and roles:manage requirements
    const notice = within(tokensSection).getByTestId('scim-tokens-permission-notice');
    expect(notice).toHaveTextContent(/users:manage/i);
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

    // Groups mapped to a non-delegable role (admin requires roles:manage) are locked
    const adminsSelect = screen.getByLabelText(/mapped unbak role for unbak-admins/i);
    expect(adminsSelect).toBeDisabled();
    expect(adminsSelect).toHaveValue('admin');
    expect(adminsSelect).toHaveAccessibleDescription(/roles:manage/i);

    // Non-delegable target role options are disabled and labeled on editable groups
    const viewersSelect = screen.getByLabelText(/mapped unbak role for unbak-viewers/i);
    expect(viewersSelect).not.toBeDisabled();
    const adminOption = within(viewersSelect).getByRole<HTMLOptionElement>('option', {
      name: /admin \(non-delegable\)/i,
    });
    expect(adminOption.disabled).toBe(true);

    // Delegable IdP group role mapping still works for users:manage-only admins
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

  it('closes the open token creation form if roles:manage is revoked while open', async () => {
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
      await user.click(screen.getByRole('button', { name: /generate token/i }));
      expect(screen.getByLabelText(/token name/i)).toBeInTheDocument();

      rerender(
        <QueryClientProvider client={queryClient}>
          <ScimProvisioningTab canManageRoles={false} />
        </QueryClientProvider>,
      );

      expect(screen.queryByLabelText(/token name/i)).not.toBeInTheDocument();
      expect(screen.getByTestId('scim-tokens-permission-notice')).toHaveTextContent(
        /roles:manage/i,
      );
    } finally {
      setBearerToken(null);
    }
  });

  it('shows a retryable QueryErrorBanner, disables group dropdowns, and preserves mapped role labels when rolesQuery errors', async () => {
    const user = userEvent.setup();
    let failRoles = true;

    server.use(
      http.get(`${API_BASE}/roles`, () => {
        if (failRoles) {
          return HttpResponse.json(
            { error: { code: 'SERVICE_UNAVAILABLE', message: 'RBAC role catalog unavailable.' } },
            { status: 503 },
          );
        }
        return undefined;
      }),
    );

    await openScimTab(user);

    const groupsSection = screen.getByRole('region', { name: /^synced idp groups$/i });
    const rolesErrorBanner = await within(groupsSection).findByTestId('scim-roles-error-banner');
    expect(rolesErrorBanner).toHaveAttribute('role', 'alert');
    expect(rolesErrorBanner).toHaveTextContent(/unable to load rbac roles/i);

    const adminsSelect = within(groupsSection).getByLabelText<HTMLSelectElement>(
      /mapped unbak role for unbak-admins/i,
    );
    const approversSelect = within(groupsSection).getByLabelText<HTMLSelectElement>(
      /mapped unbak role for unbak-approvers/i,
    );
    const viewersSelect = within(groupsSection).getByLabelText<HTMLSelectElement>(
      /mapped unbak role for unbak-viewers/i,
    );

    expect(adminsSelect).toBeDisabled();
    expect(adminsSelect).toHaveValue('admin');
    expect(adminsSelect.selectedOptions[0]?.textContent).toBe('Admin');

    expect(approversSelect).toBeDisabled();
    expect(approversSelect).toHaveValue('approver');
    expect(approversSelect.selectedOptions[0]?.textContent).toBe('Approver');

    expect(viewersSelect).toBeDisabled();
    expect(viewersSelect).toHaveValue('');
    expect(viewersSelect.selectedOptions[0]?.textContent).toBe('Unmapped (viewer default)');

    // Clicking Retry recovers roles and re-enables dropdowns
    failRoles = false;
    server.resetHandlers();
    await user.click(within(rolesErrorBanner).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(
        within(groupsSection).queryByTestId('scim-roles-error-banner'),
      ).not.toBeInTheDocument();
    });
    expect(adminsSelect).not.toBeDisabled();
    expect(adminsSelect).toHaveValue('admin');
  });

  it('preserves mapped role labels and disables edits while rolesQuery is still loading after groupsQuery resolves', async () => {
    const user = userEvent.setup();
    const rolesGate = createDeferred();

    server.use(
      http.get(`${API_BASE}/roles`, async () => {
        await rolesGate.promise;
        return undefined;
      }),
    );

    await openScimTab(user);

    const groupsSection = screen.getByRole('region', { name: /^synced idp groups$/i });
    expect(within(groupsSection).getByTestId('scim-roles-loading')).toHaveTextContent(
      /loading rbac roles/i,
    );

    const approversSelect = within(groupsSection).getByLabelText<HTMLSelectElement>(
      /mapped unbak role for unbak-approvers/i,
    );
    expect(approversSelect).toBeDisabled();
    expect(approversSelect).toHaveValue('approver');
    expect(approversSelect.selectedOptions[0]?.textContent).toBe('Approver');

    rolesGate.resolve();
    await waitFor(() => {
      expect(approversSelect).not.toBeDisabled();
    });
    expect(approversSelect).toHaveValue('approver');
  });

  it('guards uncopied one-time tokens with WorkspaceDirtyGuard on tab switches and unlocks after copy', async () => {
    const user = userEvent.setup();
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextSpy },
      configurable: true,
    });

    try {
      await openScimTab(user);

      await user.click(screen.getByRole('button', { name: /generate token/i }));
      await user.type(screen.getByLabelText(/token name/i), 'Guarded Token');
      await user.click(screen.getByRole('button', { name: /create scim token/i }));

      const revealBanner = await screen.findByTestId('scim-revealed-token-banner');
      expect(within(revealBanner).getByTestId('scim-uncopied-token-warning')).toHaveTextContent(
        /unsaved token guard active/i,
      );

      // Attempting to switch tabs triggers the WorkspaceDirtyGuard dialog
      await user.click(screen.getByRole('tab', { name: /^users$/i }));
      const dirtyDialog = await screen.findByRole('dialog', {
        name: /uncopied scim bearer token/i,
      });
      expect(dirtyDialog).toHaveTextContent(/guarded token/i);

      // Choosing Stay keeps the user on SCIM tab with the reveal banner still visible
      await user.click(within(dirtyDialog).getByRole('button', { name: /^stay$/i }));
      await waitFor(() => {
        expect(
          screen.queryByRole('dialog', { name: /uncopied scim bearer token/i }),
        ).not.toBeInTheDocument();
      });
      expect(screen.getByTestId('scim-revealed-token-banner')).toBeInTheDocument();

      // Copying the token clears the warning and allows immediate single-click Dismiss + tab switch
      await user.click(within(revealBanner).getByRole('button', { name: /copy token/i }));
      await waitFor(() => {
        expect(screen.queryByTestId('scim-uncopied-token-warning')).not.toBeInTheDocument();
      });
      expect(writeTextSpy).toHaveBeenCalledTimes(1);

      await user.click(within(revealBanner).getByRole('button', { name: /^dismiss$/i }));
      await waitFor(() => {
        expect(screen.queryByTestId('scim-revealed-token-banner')).not.toBeInTheDocument();
      });

      // Switching tabs now succeeds without any dirty guard dialog
      await user.click(screen.getByRole('tab', { name: /^users$/i }));
      expect(await screen.findByText('Casey Morales')).toBeInTheDocument();
      expect(
        screen.queryByRole('dialog', { name: /uncopied scim bearer token/i }),
      ).not.toBeInTheDocument();
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
  });

  it('clears the revealed token banner immediately when the displayed token is revoked while preserving it when another token is revoked', async () => {
    const user = userEvent.setup();
    await openScimTab(user);

    // Generate a new token so the reveal banner is visible
    await user.click(screen.getByRole('button', { name: /generate token/i }));
    await user.type(screen.getByLabelText(/token name/i), 'Revoke Me Token');
    await user.click(screen.getByRole('button', { name: /create scim token/i }));

    const revealBanner = await screen.findByTestId('scim-revealed-token-banner');
    expect(revealBanner).toHaveTextContent(/revoke me token/i);

    const tokensSection = screen.getByRole('region', { name: /^scim bearer tokens$/i });

    // Revoking a DIFFERENT token keeps the reveal banner visible
    const rotationRow = within(tokensSection)
      .getByText('Rotation Token')
      .closest('tr') as HTMLTableRowElement;
    await user.click(
      within(rotationRow).getByRole('button', { name: /^revoke for rotation token$/i }),
    );
    await user.click(
      within(rotationRow).getByRole('button', { name: /^confirm revoke for rotation token$/i }),
    );
    await waitFor(() => {
      expect(within(rotationRow).getByText('Revoked')).toBeInTheDocument();
    });
    expect(screen.getByTestId('scim-revealed-token-banner')).toBeInTheDocument();

    // Revoking the DISPLAYED token clears the reveal banner immediately and announces revocation
    const revokeMeRow = within(tokensSection)
      .getByText('Revoke Me Token')
      .closest('tr') as HTMLTableRowElement;
    await user.click(
      within(revokeMeRow).getByRole('button', { name: /^revoke for revoke me token$/i }),
    );
    await user.click(
      within(revokeMeRow).getByRole('button', { name: /^confirm revoke for revoke me token$/i }),
    );

    await waitFor(() => {
      expect(screen.queryByTestId('scim-revealed-token-banner')).not.toBeInTheDocument();
    });
    expect(within(tokensSection).getByTestId('scim-tokens-status')).toHaveTextContent(
      /revoked scim token "revoke me token"/i,
    );
  });

  it('tracks independent per-group busy states during concurrent group-mapping updates', async () => {
    const user = userEvent.setup();
    const firstGate = createDeferred();
    const secondGate = createDeferred();
    const gatesByGroupId: Record<string, ReturnType<typeof createDeferred>> = {
      '00000000-0000-4000-8920-000000000002': firstGate,
      '00000000-0000-4000-8920-000000000004': secondGate,
    };

    server.use(
      http.put(`${API_BASE}/scim/groups/:id/mapping`, async ({ params, request }) => {
        const groupId = String(params.id);
        const body = (await request.json()) as { mapped_role: string | null };
        await gatesByGroupId[groupId]?.promise;
        return HttpResponse.json({
          id: groupId,
          display_name:
            groupId === '00000000-0000-4000-8920-000000000002'
              ? 'unbak-approvers'
              : 'unbak-viewers',
          external_id: null,
          member_count: 1,
          mapped_role: body.mapped_role,
          updated_at: new Date().toISOString(),
        });
      }),
    );

    await openScimTab(user);

    const groupsSection = screen.getByRole('region', { name: /^synced idp groups$/i });
    const approversSelect = within(groupsSection).getByLabelText(
      /mapped unbak role for unbak-approvers/i,
    );
    const viewersSelect = within(groupsSection).getByLabelText(
      /mapped unbak role for unbak-viewers/i,
    );

    await waitFor(() => {
      expect(approversSelect).not.toBeDisabled();
      expect(viewersSelect).not.toBeDisabled();
    });

    // Start two concurrent mapping mutations
    await user.selectOptions(approversSelect, 'viewer');
    await user.selectOptions(viewersSelect, 'approver');

    await waitFor(() => {
      expect(approversSelect).toHaveAttribute('aria-busy', 'true');
      expect(approversSelect).toHaveAttribute('aria-disabled', 'true');
      expect(viewersSelect).toHaveAttribute('aria-busy', 'true');
      expect(viewersSelect).toHaveAttribute('aria-disabled', 'true');
    });

    // Settling the first mutation clears only the first group's busy state
    firstGate.resolve();
    await waitFor(() => {
      expect(approversSelect).not.toHaveAttribute('aria-busy');
      expect(approversSelect).not.toHaveAttribute('aria-disabled');
    });
    expect(viewersSelect).toHaveAttribute('aria-busy', 'true');
    expect(viewersSelect).toHaveAttribute('aria-disabled', 'true');

    // Settling the second mutation clears the second group's busy state
    secondGate.resolve();
    await waitFor(() => {
      expect(viewersSelect).not.toHaveAttribute('aria-busy');
      expect(viewersSelect).not.toHaveAttribute('aria-disabled');
    });
  });

  it('blocks duplicate token submissions on rapid Enter presses, locks form controls while pending, and clears the submit lock after API errors', async () => {
    const user = userEvent.setup();
    const createGate = createDeferred();
    let postCount = 0;

    server.use(
      http.post(`${API_BASE}/scim/tokens`, async ({ request }) => {
        postCount += 1;
        const body = (await request.json()) as { name: string };
        await createGate.promise;
        return HttpResponse.json(
          {
            token: {
              id: '00000000-0000-4000-8920-000000000099',
              name: body.name,
              token_prefix: 'scim_live_9999...',
              created_at: new Date().toISOString(),
              last_used_at: null,
              revoked_at: null,
              active: true,
            },
            bearer_token: 'scim_live_9999_secret_value',
          },
          { status: 201 },
        );
      }),
    );

    await openScimTab(user);

    const tokensSection = screen.getByRole('region', { name: /^scim bearer tokens$/i });
    const headerToggle = within(tokensSection).getByRole('button', { name: /generate token/i });
    await user.click(headerToggle);

    const tokenNameInput = screen.getByLabelText(/token name/i);
    await user.type(tokenNameInput, 'Okta Rotation');

    // Simulate rapid double-Enter before React re-renders with isPending=true
    const form = tokenNameInput.closest('form') as HTMLFormElement;
    fireEvent.submit(form);
    fireEvent.submit(form);

    await waitFor(() => {
      expect(tokenNameInput).toHaveAttribute('aria-busy', 'true');
      expect(tokenNameInput).toHaveAttribute('aria-disabled', 'true');
    });
    expect(tokenNameInput).toHaveAttribute('readonly');
    expect(postCount).toBe(1);

    // Input ignores edits, Cancel and Close token form are disabled, and Escape cannot close the form
    fireEvent.change(tokenNameInput, { target: { value: 'Mutated While Pending' } });
    expect(tokenNameInput).toHaveValue('Okta Rotation');

    const cancelBtn = within(form).getByRole('button', { name: /^cancel$/i });
    expect(cancelBtn).toBeDisabled();
    const closeFormBtn = within(tokensSection).getByRole('button', { name: /close token form/i });
    expect(closeFormBtn).toBeDisabled();

    await user.keyboard('{Escape}');
    expect(screen.getByLabelText(/token name/i)).toBeInTheDocument();

    // Additional submit while pending is ignored
    fireEvent.submit(form);
    expect(postCount).toBe(1);

    // Resolving the request reveals the token, closes the form, and restores focus to the trigger
    createGate.resolve();
    const revealBanner = await screen.findByTestId('scim-revealed-token-banner');
    expect(revealBanner).toHaveTextContent(/okta rotation/i);
    expect(screen.queryByLabelText(/token name/i)).not.toBeInTheDocument();
    expect(headerToggle).toHaveFocus();

    // Dismiss revealed token, then verify an API error clears the synchronous submit lock for immediate retry
    await user.click(within(revealBanner).getByRole('button', { name: /^dismiss$/i }));
    await user.click(within(revealBanner).getByRole('button', { name: /^dismiss anyway$/i }));
    await waitFor(() => {
      expect(screen.queryByTestId('scim-revealed-token-banner')).not.toBeInTheDocument();
    });

    let retryAttempt = 0;
    server.use(
      http.post(`${API_BASE}/scim/tokens`, async ({ request }) => {
        retryAttempt += 1;
        const body = (await request.json()) as { name: string };
        if (retryAttempt === 1) {
          return HttpResponse.json(
            {
              error: {
                code: 'SERVICE_UNAVAILABLE',
                message: 'Token generator temporarily unavailable.',
              },
            },
            { status: 503 },
          );
        }
        return HttpResponse.json(
          {
            token: {
              id: '00000000-0000-4000-8920-000000000100',
              name: body.name,
              token_prefix: 'scim_live_1000...',
              created_at: new Date().toISOString(),
              last_used_at: null,
              revoked_at: null,
              active: true,
            },
            bearer_token: 'scim_live_1000_retry_secret',
          },
          { status: 201 },
        );
      }),
    );

    await user.click(headerToggle);
    await user.type(screen.getByLabelText(/token name/i), 'Retry Rotation');
    await user.click(screen.getByRole('button', { name: /create scim token/i }));

    await waitFor(() => {
      expect(document.getElementById('scim-create-token-error')).toHaveTextContent(
        /token generator temporarily unavailable/i,
      );
    });
    expect(retryAttempt).toBe(1);

    await user.click(screen.getByRole('button', { name: /create scim token/i }));
    const retriedBanner = await screen.findByTestId('scim-revealed-token-banner');
    expect(retriedBanner).toHaveTextContent(/retry rotation/i);
    expect(retryAttempt).toBe(2);
  });

  it('requires inline confirmation before overwriting an uncopied revealed token and clears it on cancel, replace, copy, or revoke', async () => {
    const user = userEvent.setup();
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextSpy },
      configurable: true,
    });

    try {
      await openScimTab(user);

      const tokensSection = screen.getByRole('region', { name: /^scim bearer tokens$/i });

      // 1. Generate initial token (left uncopied)
      await user.click(within(tokensSection).getByRole('button', { name: /generate token/i }));
      await user.type(screen.getByLabelText(/token name/i), 'IdP Staging');
      await user.click(screen.getByRole('button', { name: /create scim token/i }));

      const firstBanner = await screen.findByTestId('scim-revealed-token-banner');
      expect(firstBanner).toHaveTextContent(/idp staging/i);

      // 2. Attempting to create another token shows inline amber overwrite confirmation instead of posting
      await user.click(within(tokensSection).getByRole('button', { name: /generate token/i }));
      await user.type(screen.getByLabelText(/token name/i), 'Okta Rotation Q2');
      await user.click(screen.getByRole('button', { name: /create scim token/i }));

      const overwriteConfirm = screen.getByTestId('scim-overwrite-token-confirm');
      expect(overwriteConfirm).toHaveAttribute('role', 'group');
      expect(overwriteConfirm).toHaveTextContent(/uncopied token will be replaced/i);
      expect(overwriteConfirm).toHaveTextContent(/idp staging/i);

      const cancelOverwriteBtn = within(overwriteConfirm).getByRole('button', {
        name: /^cancel$/i,
      });
      expect(cancelOverwriteBtn).toHaveFocus();
      expect(
        within(overwriteConfirm).getByRole('button', { name: /copy current token/i }),
      ).toBeInTheDocument();
      expect(
        within(overwriteConfirm).getByRole('button', { name: /replace and create token/i }),
      ).toBeInTheDocument();

      // Still displaying the first token because no POST was sent
      expect(screen.getByTestId('scim-revealed-token-banner')).toHaveTextContent(/idp staging/i);

      // 3. Pressing Escape while focused on Token name dismisses only the overwrite warning (keeping form open)
      const tokenNameInput = screen.getByLabelText(/token name/i);
      tokenNameInput.focus();
      expect(tokenNameInput).toHaveFocus();
      await user.keyboard('{Escape}');
      expect(screen.queryByTestId('scim-overwrite-token-confirm')).not.toBeInTheDocument();
      expect(tokenNameInput).toHaveValue('Okta Rotation Q2');
      expect(tokenNameInput).toHaveFocus();

      // 3b. Clicking Cancel also dismisses the warning without closing the form or losing the input value
      await user.click(screen.getByRole('button', { name: /create scim token/i }));
      const cancelOverwriteBtnAgain = within(
        screen.getByTestId('scim-overwrite-token-confirm'),
      ).getByRole('button', { name: /^cancel$/i });
      await user.click(cancelOverwriteBtnAgain);
      expect(screen.queryByTestId('scim-overwrite-token-confirm')).not.toBeInTheDocument();
      expect(screen.getByLabelText(/token name/i)).toHaveValue('Okta Rotation Q2');
      expect(screen.getByRole('button', { name: /create scim token/i })).toHaveFocus();

      // 4. Clearing Token name before clicking "Replace and create token" sets field error and moves focus to #scim-token-name
      await user.click(screen.getByRole('button', { name: /create scim token/i }));
      const secondConfirm = screen.getByTestId('scim-overwrite-token-confirm');
      await user.clear(screen.getByLabelText(/token name/i));
      await user.click(
        within(secondConfirm).getByRole('button', { name: /replace and create token/i }),
      );
      expect(screen.getByLabelText(/token name/i)).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByLabelText(/token name/i)).toHaveFocus();
      expect(screen.getByTestId('scim-revealed-token-banner')).toHaveTextContent(/idp staging/i);

      // Re-entering a valid name and clicking "Replace and create token" overwrites the uncopied token
      await user.type(screen.getByLabelText(/token name/i), 'Okta Rotation Q2');
      await user.click(
        within(screen.getByTestId('scim-overwrite-token-confirm')).getByRole('button', {
          name: /replace and create token/i,
        }),
      );

      await waitFor(() => {
        expect(screen.getByTestId('scim-revealed-token-banner')).toHaveTextContent(
          /okta rotation q2/i,
        );
      });
      expect(screen.queryByLabelText(/token name/i)).not.toBeInTheDocument();

      // 5. Copying the current token from the overwrite notice dismisses the warning and allows normal creation
      await user.click(within(tokensSection).getByRole('button', { name: /generate token/i }));
      await user.type(screen.getByLabelText(/token name/i), 'Entra Rotation');
      await user.click(screen.getByRole('button', { name: /create scim token/i }));

      const copyConfirm = screen.getByTestId('scim-overwrite-token-confirm');
      expect(copyConfirm).toHaveTextContent(/okta rotation q2/i);

      await user.click(within(copyConfirm).getByRole('button', { name: /copy current token/i }));
      await waitFor(() => {
        expect(screen.queryByTestId('scim-overwrite-token-confirm')).not.toBeInTheDocument();
      });
      expect(writeTextSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('scim-uncopied-token-warning')).not.toBeInTheDocument();

      // Normal submission now proceeds immediately without overwrite warning
      await user.click(screen.getByRole('button', { name: /create scim token/i }));
      await waitFor(() => {
        expect(screen.getByTestId('scim-revealed-token-banner')).toHaveTextContent(
          /entra rotation/i,
        );
      });

      // 6. Revoking the uncopied revealed token while the overwrite warning is open dismisses the warning
      await user.click(within(tokensSection).getByRole('button', { name: /generate token/i }));
      await user.type(screen.getByLabelText(/token name/i), 'Final Rotation');
      await user.click(screen.getByRole('button', { name: /create scim token/i }));

      expect(screen.getByTestId('scim-overwrite-token-confirm')).toHaveTextContent(
        /entra rotation/i,
      );

      const entraRow = (await within(tokensSection).findByText('Entra Rotation')).closest(
        'tr',
      ) as HTMLTableRowElement;
      await user.click(
        within(entraRow).getByRole('button', { name: /^revoke for entra rotation$/i }),
      );
      await user.click(
        within(entraRow).getByRole('button', { name: /^confirm revoke for entra rotation$/i }),
      );

      await waitFor(() => {
        expect(screen.queryByTestId('scim-revealed-token-banner')).not.toBeInTheDocument();
        expect(screen.queryByTestId('scim-overwrite-token-confirm')).not.toBeInTheDocument();
      });

      // Normal submission now proceeds immediately
      await user.click(screen.getByRole('button', { name: /create scim token/i }));
      await waitFor(() => {
        expect(screen.getByTestId('scim-revealed-token-banner')).toHaveTextContent(
          /final rotation/i,
        );
      });
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
  });
});
