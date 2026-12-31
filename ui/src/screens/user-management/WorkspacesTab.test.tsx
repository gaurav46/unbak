import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE, getActiveWorkspaceId } from '../../api/client';
import { SessionProvider } from '../../context/SessionContext';
import { issueMockSession } from '../../mocks/handlers';
import { server } from '../../mocks/server';
import { renderAppAs } from '../../test/renderApp';
import { WorkspacesTab } from './WorkspacesTab';

async function openWorkspacesTab(user: ReturnType<typeof userEvent.setup>) {
  renderAppAs('casey.admin', 'users');
  const workspacesTab = await screen.findByRole('tab', { name: 'Workspaces' });
  await user.click(workspacesTab);
  await screen.findByRole('heading', { name: /^Workspaces$/i });
  const tabpanel = screen.getByRole('tabpanel');
  await within(tabpanel).findByRole('button', { name: /Default Workspace/i });
  return tabpanel;
}

describe('WorkspacesTab accessibility', () => {
  it('renders modal validation errors inside the dialog with ARIA links, moves focus to the first invalid field, and clears errors on close', async () => {
    const user = userEvent.setup();
    await openWorkspacesTab(user);

    await user.click(screen.getByRole('button', { name: /New workspace/i }));
    const dialog = await screen.findByRole('dialog', { name: /New workspace/i });

    const nameInput = within(dialog).getByLabelText('Display name');
    const slugInput = within(dialog).getByLabelText('Slug');
    const submitBtn = within(dialog).getByRole('button', { name: /Create workspace/i });

    // Submit with whitespace-only display name and empty slug
    await user.type(nameInput, '   ');
    await user.click(submitBtn);

    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    expect(slugInput).toHaveAttribute('aria-invalid', 'true');
    expect(nameInput).toHaveFocus();

    const nameErrorId = nameInput.getAttribute('aria-describedby');
    const slugErrorId = slugInput.getAttribute('aria-describedby');
    expect(nameErrorId).toBeTruthy();
    expect(slugErrorId).toBeTruthy();
    const nameErrorEl = document.getElementById(nameErrorId!);
    const slugErrorEl = document.getElementById(slugErrorId!);
    expect(nameErrorEl).toHaveAttribute('role', 'alert');
    expect(nameErrorEl).toHaveTextContent('Display name is required.');
    expect(dialog).toContainElement(nameErrorEl);
    expect(slugErrorEl).toHaveAttribute('role', 'alert');
    expect(slugErrorEl).toHaveTextContent('Slug is required.');
    expect(dialog).toContainElement(slugErrorEl);

    // Fill display name, clear slug to whitespace, submit -> focus moves to slug
    await user.clear(nameInput);
    await user.type(nameInput, 'Clinical Ops');
    await user.clear(slugInput);
    await user.type(slugInput, '   ');
    await user.click(submitBtn);

    expect(nameInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(slugInput).toHaveAttribute('aria-invalid', 'true');
    expect(slugInput).toHaveFocus();

    // Close and reopen -> stale errors are cleared
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /New workspace/i }));
    const reopenedDialog = await screen.findByRole('dialog', { name: /New workspace/i });
    expect(within(reopenedDialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(reopenedDialog).getByLabelText('Slug')).not.toHaveAttribute(
      'aria-invalid',
      'true',
    );
  });

  it('renders modal API errors inside the dialog via FormErrorSummary rather than behind the backdrop', async () => {
    const user = userEvent.setup();
    await openWorkspacesTab(user);

    server.use(
      http.post(`${API_BASE}/workspaces`, () =>
        HttpResponse.json(
          { error: { code: 'conflict', message: 'Workspace slug "default" already exists.' } },
          { status: 409 },
        ),
      ),
    );

    await user.click(screen.getByRole('button', { name: /New workspace/i }));
    const dialog = await screen.findByRole('dialog', { name: /New workspace/i });

    await user.type(within(dialog).getByLabelText('Display name'), 'Default Copy');
    await user.clear(within(dialog).getByLabelText('Slug'));
    await user.type(within(dialog).getByLabelText('Slug'), 'default');
    await user.click(within(dialog).getByRole('button', { name: /Create workspace/i }));

    const modalAlert = await within(dialog).findByRole('alert');
    expect(modalAlert).toHaveTextContent(/Workspace slug "default" already exists\./i);

    // Ensure no duplicate alert rendered outside the dialog behind the backdrop
    const allAlerts = screen.getAllByRole('alert');
    expect(allAlerts).toHaveLength(1);
    expect(dialog).toContainElement(allAlerts[0]!);

    // Closing and reopening clears the API error
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: /New workspace/i }));
    const reopenedDialog = await screen.findByRole('dialog', { name: /New workspace/i });
    expect(within(reopenedDialog).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('exposes aria-pressed on workspace selector buttons and uses border-outline on unselected cards, picker selects, and role chips', async () => {
    const user = userEvent.setup();
    const tabpanel = await openWorkspacesTab(user);

    const defaultBtn = within(tabpanel).getByRole('button', { name: /Default Workspace/i });
    const financeBtn = within(tabpanel).getByRole('button', { name: /Finance Analytics/i });
    const sandboxBtn = within(tabpanel).getByRole('button', { name: /Sandbox/i });

    expect(defaultBtn).toHaveAttribute('aria-pressed', 'true');
    expect(financeBtn).toHaveAttribute('aria-pressed', 'false');
    expect(sandboxBtn).toHaveAttribute('aria-pressed', 'false');
    expect(financeBtn.className).toContain('border-outline');
    expect(sandboxBtn.className).toContain('border-outline');

    await user.click(financeBtn);
    expect(financeBtn).toHaveAttribute('aria-pressed', 'true');
    expect(defaultBtn).toHaveAttribute('aria-pressed', 'false');
    expect(defaultBtn.className).toContain('border-outline');

    const memberUserSelect = document.getElementById('ws-member-user');
    const groupSelect = document.getElementById('ws-group-select');

    for (const select of [memberUserSelect, groupSelect]) {
      expect(select).not.toBeNull();
      expect(select!.className).toContain('border-outline');
      expect(select!.className).not.toContain('border-outline-variant');
    }

    const memberRolesGroup = await screen.findByRole('group', { name: 'Member workspace roles' });
    const groupRolesGroup = await screen.findByRole('group', { name: 'Group workspace roles' });
    const uncheckedMemberCheckbox = within(memberRolesGroup).getByRole('checkbox', {
      name: 'Viewer',
    });
    const uncheckedGroupCheckbox = within(groupRolesGroup).getByRole('checkbox', {
      name: 'Operator',
    });
    expect(uncheckedMemberCheckbox.closest('label')?.className).toContain('border-outline');
    expect(uncheckedGroupCheckbox.closest('label')?.className).toContain('border-outline');
  });

  it('moves focus to #edit-ws-name on Edit, restores focus to Edit on Cancel/Save, and does not hijack focus when switching workspaces', async () => {
    const user = userEvent.setup();
    await openWorkspacesTab(user);

    const editBtn = await screen.findByRole('button', { name: /^Edit$/i });
    await user.click(editBtn);

    const nameInput = screen.getByLabelText('Display name');
    expect(nameInput).toHaveAttribute('id', 'edit-ws-name');
    expect(nameInput).toHaveFocus();

    // Cancel returns focus to Edit button
    await user.click(screen.getByRole('button', { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^Edit$/i })).toHaveFocus();
    });

    // Save returns focus to Edit button
    await user.click(screen.getByRole('button', { name: /^Edit$/i }));
    const editInput = screen.getByLabelText('Display name');
    expect(editInput).toHaveFocus();
    await user.clear(editInput);
    await user.type(editInput, 'Default Workspace Updated');
    await user.click(screen.getByRole('button', { name: /^Save$/i }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^Edit$/i })).toHaveFocus();
    });

    // Switching workspaces while editing keeps focus on the clicked workspace button
    await user.click(screen.getByRole('button', { name: /^Edit$/i }));
    expect(screen.getByLabelText('Display name')).toHaveFocus();

    const financeBtn = screen.getByRole('button', { name: /Finance Analytics/i });
    await user.click(financeBtn);
    expect(financeBtn).toHaveFocus();
    expect(financeBtn).toHaveAttribute('aria-pressed', 'true');
  });

  it('restores focus on direct member removal, falls back to #ws-member-user, and cancels focus restoration on failure', async () => {
    const user = userEvent.setup();
    await openWorkspacesTab(user);

    // Finance Analytics has 2 seeded direct members
    await user.click(screen.getByRole('button', { name: /Finance Analytics/i }));
    const membersSection = screen.getByRole('region', { name: 'Direct workspace members' });

    const removeButtons = await within(membersSection).findAllByRole('button', {
      name: /^Remove .+ from workspace$/i,
    });
    expect(removeButtons).toHaveLength(2);
    const secondLabel = removeButtons[1]!.getAttribute('aria-label')!;

    // Removing first member focuses the surviving second member's remove button
    await user.click(removeButtons[0]!);
    await waitFor(() => {
      expect(
        within(membersSection).getAllByRole('button', { name: /^Remove .+ from workspace$/i }),
      ).toHaveLength(1);
    });
    const remainingBtn = within(membersSection).getByRole('button', { name: secondLabel });
    expect(remainingBtn).toHaveFocus();

    // If deletion fails, cancel armed focus restoration and show page-level error
    server.use(
      http.delete(
        `${API_BASE}/workspaces/:workspaceId/members/:userId`,
        () =>
          HttpResponse.json(
            { error: { code: 'internal', message: 'Could not remove member.' } },
            { status: 500 },
          ),
        { once: true },
      ),
    );
    await user.click(remainingBtn);
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/Could not remove member\./i);
    });
    expect(within(membersSection).getByRole('button', { name: secondLabel })).toBeInTheDocument();

    // Removing the last member falls back to #ws-member-user
    await user.click(within(membersSection).getByRole('button', { name: secondLabel }));
    await waitFor(() => {
      expect(
        within(membersSection).queryAllByRole('button', { name: /^Remove .+ from workspace$/i }),
      ).toHaveLength(0);
    });
    expect(document.getElementById('ws-member-user')).toHaveFocus();
  });

  it('restores focus on group binding removal, falls back to #ws-group-select, and cancels focus restoration on failure', async () => {
    const user = userEvent.setup();
    await openWorkspacesTab(user);

    await user.click(screen.getByRole('button', { name: /Sandbox/i }));
    const groupsSection = screen.getByRole('region', { name: 'Workspace group bindings' });
    const groupSelect = within(groupsSection).getByLabelText('Group');

    // Wait for groups list to populate
    await waitFor(() => {
      expect(within(groupSelect).getAllByRole('option').length).toBeGreaterThan(2);
    });
    const options = within(groupSelect).getAllByRole<HTMLOptionElement>('option');
    const firstGroupId = options[1]!.value;
    const secondGroupId = options[2]!.value;

    // Bind two groups
    await user.selectOptions(groupSelect, firstGroupId);
    await user.click(within(groupsSection).getByRole('button', { name: /Bind group/i }));
    await waitFor(() => {
      expect(
        within(groupsSection).getAllByRole('button', {
          name: /^Remove group .+ from workspace$/i,
        }),
      ).toHaveLength(1);
    });

    await user.selectOptions(groupSelect, secondGroupId);
    await user.click(within(groupsSection).getByRole('button', { name: /Bind group/i }));
    await waitFor(() => {
      expect(
        within(groupsSection).getAllByRole('button', {
          name: /^Remove group .+ from workspace$/i,
        }),
      ).toHaveLength(2);
    });

    const removeButtons = within(groupsSection).getAllByRole('button', {
      name: /^Remove group .+ from workspace$/i,
    });
    const secondLabel = removeButtons[1]!.getAttribute('aria-label')!;

    // Removing first group binding focuses surviving second group remove button
    await user.click(removeButtons[0]!);
    await waitFor(() => {
      expect(
        within(groupsSection).getAllByRole('button', {
          name: /^Remove group .+ from workspace$/i,
        }),
      ).toHaveLength(1);
    });
    const remainingBtn = within(groupsSection).getByRole('button', { name: secondLabel });
    expect(remainingBtn).toHaveFocus();

    // Failing removal cancels focus restoration and shows alert
    server.use(
      http.delete(
        `${API_BASE}/workspaces/:workspaceId/groups/:groupId`,
        () =>
          HttpResponse.json(
            { error: { code: 'internal', message: 'Could not remove group binding.' } },
            { status: 500 },
          ),
        { once: true },
      ),
    );
    await user.click(remainingBtn);
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/Could not remove group binding\./i);
    });
    expect(within(groupsSection).getByRole('button', { name: secondLabel })).toBeInTheDocument();

    // Removing the last group binding falls back to #ws-group-select
    await user.click(within(groupsSection).getByRole('button', { name: secondLabel }));
    await waitFor(() => {
      expect(
        within(groupsSection).queryAllByRole('button', {
          name: /^Remove group .+ from workspace$/i,
        }),
      ).toHaveLength(0);
    });
    expect(document.getElementById('ws-group-select')).toHaveFocus();
  });

  it('keeps keyboard focus with aria-disabled and aria-busy on pending mutation buttons while preserving empty-selection guards', async () => {
    const user = userEvent.setup();
    await openWorkspacesTab(user);

    // Empty-selection guards stay natively disabled
    expect(screen.getByRole('button', { name: /^Assign$/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Bind group$/i })).toBeDisabled();

    // 1. Create workspace pending state
    let resolveCreate: (() => void) | undefined;
    server.use(
      http.post(
        `${API_BASE}/workspaces`,
        async () => {
          await new Promise<void>((resolve) => {
            resolveCreate = resolve;
          });
          return HttpResponse.json(
            {
              id: '00000000-0000-0000-0000-000000000099',
              slug: 'pending-ws',
              display_name: 'Pending WS',
              description: '',
              status: 'active',
              created_at: '2026-12-31T00:00:00Z',
              updated_at: '2026-12-31T00:00:00Z',
              archived_at: null,
              pipeline_count: 0,
              connection_count: 0,
              member_count: 1,
            },
            { status: 201 },
          );
        },
        { once: true },
      ),
    );

    await user.click(screen.getByRole('button', { name: /New workspace/i }));
    const dialog = await screen.findByRole('dialog', { name: /New workspace/i });
    await user.type(within(dialog).getByLabelText('Display name'), 'Pending WS');
    const createBtn = within(dialog).getByRole('button', { name: /Create workspace/i });
    await user.click(createBtn);

    await waitFor(() => {
      expect(createBtn).toHaveAttribute('aria-disabled', 'true');
      expect(createBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(createBtn).not.toBeDisabled();
    expect(createBtn).toHaveFocus();

    resolveCreate?.();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    // 2. Archive button pending state on Finance Analytics
    await user.click(screen.getByRole('button', { name: /Finance Analytics/i }));
    let resolveArchive: (() => void) | undefined;
    server.use(
      http.patch(
        `${API_BASE}/workspaces/:id`,
        async () => {
          await new Promise<void>((resolve) => {
            resolveArchive = resolve;
          });
          return HttpResponse.json({
            id: '00000000-0000-0000-0000-000000000002',
            slug: 'finance-analytics',
            display_name: 'Finance Analytics',
            description: 'Isolated financial reporting and billing pipelines',
            status: 'archived',
            created_at: '2026-06-15T10:00:00Z',
            updated_at: '2026-12-31T00:00:00Z',
            archived_at: '2026-12-31T00:00:00Z',
            pipeline_count: 0,
            connection_count: 0,
            member_count: 2,
          });
        },
        { once: true },
      ),
    );

    const archiveBtn = await screen.findByRole('button', { name: /^Archive$/i });
    await user.click(archiveBtn);
    const archiveDialog = await screen.findByRole('dialog', {
      name: /Archive Finance Analytics\?/i,
    });
    const confirmArchiveBtn = within(archiveDialog).getByRole('button', {
      name: /Archive workspace/i,
    });
    await user.click(confirmArchiveBtn);
    await waitFor(() => {
      expect(confirmArchiveBtn).toHaveAttribute('aria-disabled', 'true');
      expect(confirmArchiveBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(confirmArchiveBtn).not.toBeDisabled();
    expect(confirmArchiveBtn).toHaveFocus();

    resolveArchive?.();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    if (screen.queryByRole('button', { name: /Finance Analytics/i }) === null) {
      await user.click(screen.getByLabelText(/Show archived/i));
    }
    await user.click(await screen.findByRole('button', { name: /Finance Analytics/i }));

    // 3. Inline metadata Save pending state
    let resolveSave: (() => void) | undefined;
    server.use(
      http.patch(
        `${API_BASE}/workspaces/:id`,
        async () => {
          await new Promise<void>((resolve) => {
            resolveSave = resolve;
          });
          return HttpResponse.json({
            id: '00000000-0000-0000-0000-000000000002',
            slug: 'finance-analytics',
            display_name: 'Finance Analytics',
            description: 'Updated description',
            status: 'active',
            created_at: '2026-06-15T10:00:00Z',
            updated_at: '2026-12-31T00:00:00Z',
            archived_at: null,
            pipeline_count: 0,
            connection_count: 0,
            member_count: 2,
          });
        },
        { once: true },
      ),
    );

    await user.click(screen.getByRole('button', { name: /^Edit$/i }));
    const saveBtn = screen.getByRole('button', { name: /^Save$/i });
    await user.click(saveBtn);
    await waitFor(() => {
      expect(saveBtn).toHaveAttribute('aria-disabled', 'true');
      expect(saveBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(saveBtn).not.toBeDisabled();
    expect(saveBtn).toHaveFocus();

    resolveSave?.();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^Edit$/i })).toHaveFocus();
    });

    // 4. Member Assign pending state
    const membersSection = screen.getByRole('region', { name: 'Direct workspace members' });
    const memberUserSelect = within(membersSection).getByLabelText('User');
    await waitFor(() => {
      expect(within(memberUserSelect).getAllByRole('option').length).toBeGreaterThan(1);
    });
    const memberOptions = within(memberUserSelect).getAllByRole<HTMLOptionElement>('option');
    await user.selectOptions(memberUserSelect, memberOptions[1]!.value);

    let resolveAssign: (() => void) | undefined;
    server.use(
      http.put(
        `${API_BASE}/workspaces/:workspaceId/members/:userId`,
        async () => {
          await new Promise<void>((resolve) => {
            resolveAssign = resolve;
          });
          return HttpResponse.json({ ok: true });
        },
        { once: true },
      ),
    );

    const assignBtn = within(membersSection).getByRole('button', { name: /^Update roles$/i });
    await user.click(assignBtn);
    await waitFor(() => {
      expect(assignBtn).toHaveAttribute('aria-disabled', 'true');
      expect(assignBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(assignBtn).not.toBeDisabled();
    expect(assignBtn).toHaveFocus();

    resolveAssign?.();
    await waitFor(() => {
      expect(within(membersSection).getByRole('button', { name: /^Assign$/i })).not.toHaveAttribute(
        'aria-busy',
        'true',
      );
    });

    // 5. Group Bind pending state
    const groupsSection = screen.getByRole('region', { name: 'Workspace group bindings' });
    const groupSelect = within(groupsSection).getByLabelText('Group');
    await waitFor(() => {
      expect(within(groupSelect).getAllByRole('option').length).toBeGreaterThan(1);
    });
    const groupOptions = within(groupSelect).getAllByRole<HTMLOptionElement>('option');
    await user.selectOptions(groupSelect, groupOptions[1]!.value);

    let resolveBind: (() => void) | undefined;
    server.use(
      http.put(
        `${API_BASE}/workspaces/:workspaceId/groups/:groupId`,
        async () => {
          await new Promise<void>((resolve) => {
            resolveBind = resolve;
          });
          return HttpResponse.json({ ok: true });
        },
        { once: true },
      ),
    );

    const bindBtn = within(groupsSection).getByRole('button', { name: /^Bind group$/i });
    await user.click(bindBtn);
    await waitFor(() => {
      expect(bindBtn).toHaveAttribute('aria-disabled', 'true');
      expect(bindBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(bindBtn).not.toBeDisabled();
    expect(bindBtn).toHaveFocus();

    resolveBind?.();
    await waitFor(() => {
      expect(bindBtn).not.toHaveAttribute('aria-busy', 'true');
    });
  });

  it('disables Switch to workspace while switching and renders an error alert when switching fails', async () => {
    const user = userEvent.setup();
    await openWorkspacesTab(user);

    await user.click(screen.getByRole('button', { name: /Finance Analytics/i }));
    const switchBtn = await screen.findByRole('button', { name: /Switch to workspace/i });

    let resolveAuthMe: (() => void) | undefined;
    server.use(
      http.get(
        `${API_BASE}/auth/me`,
        async () => {
          await new Promise<void>((resolve) => {
            resolveAuthMe = resolve;
          });
          return HttpResponse.json(
            { error: { code: 'forbidden', message: 'Workspace switch denied.' } },
            { status: 403 },
          );
        },
        { once: true },
      ),
    );

    await user.click(switchBtn);
    const pendingBtn = await screen.findByRole('button', { name: /Switching workspace/i });
    expect(pendingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(pendingBtn).toHaveAttribute('aria-busy', 'true');
    expect(pendingBtn).not.toBeDisabled();
    expect(pendingBtn).toHaveTextContent('Switching…');

    resolveAuthMe?.();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Workspace switch denied\./i);
    const restoredBtn = await screen.findByRole('button', { name: /Switch to workspace/i });
    expect(restoredBtn).not.toHaveAttribute('aria-busy', 'true');
    expect(restoredBtn).toHaveTextContent('Switch to workspace');
  });

  it('routes Switch to workspace through onRequestWorkspaceSwitch and aborts when cancelled', async () => {
    const user = userEvent.setup();
    const onRequestWorkspaceSwitch = vi.fn().mockResolvedValue(false);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const session = issueMockSession('casey.admin');

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <WorkspacesTab onRequestWorkspaceSwitch={onRequestWorkspaceSwitch} />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const financeBtn = await screen.findByRole('button', { name: /Finance Analytics/i });
    await user.click(financeBtn);
    const switchBtn = await screen.findByRole('button', { name: /Switch to workspace/i });
    await user.click(switchBtn);

    expect(onRequestWorkspaceSwitch).toHaveBeenCalledTimes(1);
    expect(onRequestWorkspaceSwitch).toHaveBeenCalledWith('00000000-0000-0000-0000-000000000002');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('requires modal confirmation before archiving a non-active workspace and cancels cleanly', async () => {
    const user = userEvent.setup();
    const tabpanel = await openWorkspacesTab(user);

    await user.click(within(tabpanel).getByRole('button', { name: /Finance Analytics/i }));
    await user.click(await screen.findByRole('button', { name: /^Archive$/i }));

    const dialog = await screen.findByRole('dialog', { name: /Archive Finance Analytics\?/i });
    expect(dialog).toHaveTextContent(/removes it from active workspace selectors/i);
    expect(dialog).toHaveTextContent(/Show archived/i);

    await user.click(within(dialog).getByRole('button', { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    // Finance Analytics is still listed as active.
    expect(
      within(tabpanel).getByRole('button', { name: /Finance Analytics/i }),
    ).toBeInTheDocument();
  });

  it('confirms active workspace archival, switches X-Unbak-Workspace, WorkspaceSwitcher, and header pill to Default Workspace, and displays an auto-switch banner', async () => {
    const user = userEvent.setup();
    await openWorkspacesTab(user);

    // Switch active session to Finance Analytics first.
    const switcherTrigger = screen.getByRole('button', { name: /switch workspace/i });
    await user.click(switcherTrigger);
    const menu = await screen.findByRole('menu', { name: /workspaces/i });
    await user.click(within(menu).getByRole('menuitemradio', { name: /finance analytics/i }));

    await waitFor(() => {
      expect(screen.getByTestId('active-workspace-pill')).toHaveTextContent(
        'Workspace: Finance Analytics',
      );
    });
    expect(getActiveWorkspaceId()).toBe('00000000-0000-0000-0000-000000000002');

    // Stayed on Workspaces tab; click Archive on the active Finance Analytics workspace.
    const tabpanel = await screen.findByRole('tabpanel');
    await within(tabpanel).findByRole('button', { name: /Finance Analytics/i });
    const archiveBtn = await screen.findByRole('button', { name: /^Archive$/i });
    await user.click(archiveBtn);

    const dialog = await screen.findByRole('dialog', { name: /Archive Finance Analytics\?/i });
    expect(dialog).toHaveTextContent(/This is your active workspace/i);
    expect(dialog).toHaveTextContent(/Default Workspace/i);

    const confirmBtn = within(dialog).getByRole('button', { name: /Archive and switch/i });
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(screen.getByTestId('active-workspace-pill')).toHaveTextContent(
        'Workspace: Default Workspace',
      );
    });
    expect(getActiveWorkspaceId()).toBe('00000000-0000-0000-0000-000000000001');
    expect(screen.getByRole('button', { name: /switch workspace/i })).toHaveTextContent(
      'Default Workspace',
    );
    expect(
      await screen.findByText(
        /Archived Finance Analytics\. Switched active workspace to Default Workspace\./i,
      ),
    ).toBeInTheDocument();
  });

  it('clears modal createError when modifying display name or slug and renders the alert above footer actions', async () => {
    const user = userEvent.setup();
    await openWorkspacesTab(user);

    server.use(
      http.post(`${API_BASE}/workspaces`, () =>
        HttpResponse.json(
          {
            error: {
              code: 'conflict',
              message: 'Workspace slug "finance-analytics" already exists.',
            },
          },
          { status: 409 },
        ),
      ),
    );

    await user.click(screen.getByRole('button', { name: /New workspace/i }));
    const dialog = await screen.findByRole('dialog', { name: /New workspace/i });

    const nameInput = within(dialog).getByLabelText('Display name');
    const slugInput = within(dialog).getByLabelText('Slug');
    const submitBtn = within(dialog).getByRole('button', { name: /Create workspace/i });

    await user.type(nameInput, 'Finance Analytics');
    await user.click(submitBtn);

    const modalAlert = await within(dialog).findByRole('alert');
    expect(modalAlert).toHaveTextContent(/Workspace slug "finance-analytics" already exists\./i);
    // Alert sits inside the dialog before the footer Cancel / Create workspace buttons
    expect(
      modalAlert.compareDocumentPosition(submitBtn) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Editing slug clears the inline error banner
    await user.type(slugInput, '-v2');
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();

    // Trigger conflict again and verify editing display name also clears createError
    await user.click(submitBtn);
    await within(dialog).findByRole('alert');
    await user.type(nameInput, ' Copy');
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renders LoadingStatus and retryable QueryErrorBanner for detailQuery without showing empty-state binding copy', async () => {
    const user = userEvent.setup();
    let resolveDetail: (() => void) | undefined;
    let heldFirstRequest = false;
    let shouldFail = true;

    server.use(
      http.get(`${API_BASE}/workspaces/:id`, async () => {
        if (shouldFail) {
          if (!heldFirstRequest) {
            heldFirstRequest = true;
            await new Promise<void>((resolve) => {
              resolveDetail = resolve;
            });
          }
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Workspace detail temporarily unavailable.' } },
            { status: 503 },
          );
        }
        return HttpResponse.json({
          workspace: {
            id: '00000000-0000-0000-0000-000000000001',
            slug: 'default',
            display_name: 'Default Workspace',
            description: 'Primary clinical & production data pipelines',
            status: 'active',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
            archived_at: null,
            roles: ['admin'],
            primary_role: 'admin',
            member_count: 1,
            connection_count: 0,
            pipeline_count: 0,
          },
          members: [
            {
              user_id: '00000000-0000-0000-0000-000000000001',
              username: 'casey.admin',
              display_name: 'Casey Admin',
              roles: ['admin'],
              added_at: '2026-01-01T00:00:00Z',
            },
          ],
          group_bindings: [],
        });
      }),
    );

    await openWorkspacesTab(user);

    const membersSection = screen.getByRole('region', { name: 'Direct workspace members' });
    const groupsSection = screen.getByRole('region', { name: 'Workspace group bindings' });

    // Pending state: LoadingStatus shown, empty-state copy never shown
    expect(within(membersSection).getByText(/Loading direct member bindings/i)).toBeInTheDocument();
    expect(within(groupsSection).getByText(/Loading group role bindings/i)).toBeInTheDocument();
    expect(
      within(membersSection).queryByText(/No direct user bindings in this workspace\./i),
    ).not.toBeInTheDocument();
    expect(
      within(groupsSection).queryByText(/No group role bindings configured for this workspace\./i),
    ).not.toBeInTheDocument();

    // Reject detail query -> QueryErrorBanner shown in both sections, still no empty-state copy
    resolveDetail?.();
    const memberAlert = await within(membersSection).findByRole('alert');
    expect(memberAlert).toHaveTextContent(/Unable to load direct member bindings\./i);
    const groupAlert = await within(groupsSection).findByRole('alert');
    expect(groupAlert).toHaveTextContent(/Unable to load group role bindings\./i);
    expect(
      within(membersSection).queryByText(/No direct user bindings in this workspace\./i),
    ).not.toBeInTheDocument();
    expect(
      within(groupsSection).queryByText(/No group role bindings configured for this workspace\./i),
    ).not.toBeInTheDocument();

    // Click Retry -> recovers and renders real bindings / genuine empty state
    shouldFail = false;
    await user.click(within(membersSection).getByRole('button', { name: /^Retry$/i }));
    await waitFor(() => {
      expect(within(membersSection).queryByRole('alert')).not.toBeInTheDocument();
    });
    expect(within(membersSection).getByText('Casey Admin')).toBeInTheDocument();
    expect(
      within(groupsSection).getByText(/No group role bindings configured for this workspace\./i),
    ).toBeInTheDocument();
  });

  it('disables pickers and shows inline retry controls when usersQuery, groupsQuery, or rolesQuery fail', async () => {
    const user = userEvent.setup();
    let failUsers = true;
    let failGroups = true;
    let failRoles = true;

    server.use(
      http.get(`${API_BASE}/users`, ({ request }) => {
        if (!failUsers) return undefined;
        void request;
        return HttpResponse.json(
          { error: { code: 'internal', message: 'User directory offline.' } },
          { status: 503 },
        );
      }),
      http.get(`${API_BASE}/groups`, ({ request }) => {
        if (!failGroups) return undefined;
        void request;
        return HttpResponse.json(
          { error: { code: 'internal', message: 'Group directory offline.' } },
          { status: 503 },
        );
      }),
      http.get(`${API_BASE}/roles`, ({ request }) => {
        if (!failRoles) return undefined;
        void request;
        return HttpResponse.json(
          { error: { code: 'internal', message: 'Role catalog offline.' } },
          { status: 503 },
        );
      }),
    );

    await openWorkspacesTab(user);

    const membersSection = screen.getByRole('region', { name: 'Direct workspace members' });
    const groupsSection = screen.getByRole('region', { name: 'Workspace group bindings' });

    // Users picker disabled + inline Retry banner
    const userSelect = within(membersSection).getByLabelText('User');
    await waitFor(() => {
      expect(userSelect).toBeDisabled();
    });
    expect(await within(membersSection).findByText(/Unable to load users\./i)).toBeInTheDocument();
    expect(
      await within(membersSection).findByText(/Unable to load workspace roles\./i),
    ).toBeInTheDocument();

    // Groups picker disabled + inline Retry banner
    const groupSelect = within(groupsSection).getByLabelText('Group');
    await waitFor(() => {
      expect(groupSelect).toBeDisabled();
    });
    expect(await within(groupsSection).findByText(/Unable to load groups\./i)).toBeInTheDocument();
    expect(
      await within(groupsSection).findByText(/Unable to load workspace roles\./i),
    ).toBeInTheDocument();

    // Recover usersQuery via its Retry button
    failUsers = false;
    const usersAlert = within(membersSection)
      .getByText(/Unable to load users\./i)
      .closest('[role="alert"]') as HTMLElement;
    await user.click(within(usersAlert).getByRole('button', { name: /^Retry$/i }));
    await waitFor(() => {
      expect(userSelect).not.toBeDisabled();
    });

    // Recover groupsQuery via its Retry button
    failGroups = false;
    const groupsAlert = within(groupsSection)
      .getByText(/Unable to load groups\./i)
      .closest('[role="alert"]') as HTMLElement;
    await user.click(within(groupsAlert).getByRole('button', { name: /^Retry$/i }));
    await waitFor(() => {
      expect(groupSelect).not.toBeDisabled();
    });

    // Recover rolesQuery via its Retry button
    failRoles = false;
    const rolesAlert = within(membersSection)
      .getByText(/Unable to load workspace roles\./i)
      .closest('[role="alert"]') as HTMLElement;
    await user.click(within(rolesAlert).getByRole('button', { name: /^Retry$/i }));
    await within(membersSection).findByRole('group', { name: 'Member workspace roles' });
    await within(groupsSection).findByRole('group', { name: 'Group workspace roles' });
  });

  it('pre-populates existing member roles on select or inline Edit, preserves roles on multi-role submit, and disables submit when zero roles are checked', async () => {
    const user = userEvent.setup();
    const submittedPayloads: Array<{ userId: string; roles: string[] }> = [];

    server.use(
      http.put(
        `${API_BASE}/workspaces/:workspaceId/members/:userId`,
        async ({ params, request }) => {
          const body = (await request.clone().json()) as { roles: string[] };
          submittedPayloads.push({
            userId: String(params.userId ?? ''),
            roles: body.roles,
          });
          return undefined;
        },
      ),
    );

    await openWorkspacesTab(user);

    // Finance Analytics seeds MOCK_USERS[1] (riley.operator or alex.steward) with ["operator"]
    await user.click(screen.getByRole('button', { name: /Finance Analytics/i }));
    const membersSection = screen.getByRole('region', { name: 'Direct workspace members' });

    // Wait for member rows and role chips to load
    const editButtons = await within(membersSection).findAllByRole('button', {
      name: /^Edit roles for /i,
    });
    expect(editButtons.length).toBeGreaterThanOrEqual(2);

    // Find the seeded member who holds ["operator"]
    const operatorEditBtn = editButtons[1]!;
    await user.click(operatorEditBtn);

    const rolesGroup = await within(membersSection).findByRole('group', {
      name: 'Member workspace roles',
    });
    const operatorCheckbox = within(rolesGroup).getByRole('checkbox', { name: 'Operator' });
    const approverCheckbox = within(rolesGroup).getByRole('checkbox', { name: 'Approver' });
    const viewerCheckbox = within(rolesGroup).getByRole('checkbox', { name: 'Viewer' });

    expect(operatorCheckbox).toBeChecked();
    expect(approverCheckbox).not.toBeChecked();
    expect(viewerCheckbox).not.toBeChecked();

    // Unchecking the only checked role disables Update roles
    await user.click(operatorCheckbox);
    expect(operatorCheckbox).not.toBeChecked();
    const updateBtn = within(membersSection).getByRole('button', { name: /^Update roles$/i });
    expect(updateBtn).toBeDisabled();

    // Re-check operator and also check approver -> submits both roles together
    await user.click(operatorCheckbox);
    await user.click(approverCheckbox);
    expect(updateBtn).not.toBeDisabled();

    await user.click(updateBtn);
    await waitFor(() => {
      expect(submittedPayloads).toHaveLength(1);
    });
    expect(submittedPayloads[0]!.roles).toEqual(['operator', 'approver']);

    // Selecting the same member again from the dropdown pre-checks both persisted roles
    const memberSelect = within(membersSection).getByLabelText('User');
    await user.selectOptions(memberSelect, submittedPayloads[0]!.userId);
    expect(within(rolesGroup).getByRole('checkbox', { name: 'Operator' })).toBeChecked();
    expect(within(rolesGroup).getByRole('checkbox', { name: 'Approver' })).toBeChecked();
    expect(within(rolesGroup).getByRole('checkbox', { name: 'Viewer' })).not.toBeChecked();
  });

  it('supports multi-role group binding creation and inline Edit without overwriting existing roles', async () => {
    const user = userEvent.setup();
    const submittedGroupPayloads: Array<{ groupId: string; roles: string[] }> = [];

    server.use(
      http.put(
        `${API_BASE}/workspaces/:workspaceId/groups/:groupId`,
        async ({ params, request }) => {
          const body = (await request.clone().json()) as { roles: string[] };
          submittedGroupPayloads.push({
            groupId: String(params.groupId ?? ''),
            roles: body.roles,
          });
          return undefined;
        },
      ),
    );

    await openWorkspacesTab(user);
    await user.click(screen.getByRole('button', { name: /Sandbox/i }));

    const groupsSection = screen.getByRole('region', { name: 'Workspace group bindings' });
    const groupSelect = within(groupsSection).getByLabelText('Group');
    await waitFor(() => {
      expect(within(groupSelect).getAllByRole('option').length).toBeGreaterThan(1);
    });
    const firstGroupId = within(groupSelect).getAllByRole<HTMLOptionElement>('option')[1]!.value;

    // Bind group with default Viewer role
    await user.selectOptions(groupSelect, firstGroupId);
    const groupRolesGroup = await within(groupsSection).findByRole('group', {
      name: 'Group workspace roles',
    });
    expect(within(groupRolesGroup).getByRole('checkbox', { name: 'Viewer' })).toBeChecked();

    await user.click(within(groupsSection).getByRole('button', { name: /^Bind group$/i }));
    await waitFor(() => {
      expect(submittedGroupPayloads).toHaveLength(1);
    });
    expect(submittedGroupPayloads[0]!.roles).toEqual(['viewer']);

    // Click inline Edit on the newly bound group row, add Approver, and submit both roles
    const editGroupBtn = await within(groupsSection).findByRole('button', {
      name: /^Edit roles for group /i,
    });
    await user.click(editGroupBtn);
    expect(within(groupRolesGroup).getByRole('checkbox', { name: 'Viewer' })).toBeChecked();
    await user.click(within(groupRolesGroup).getByRole('checkbox', { name: 'Approver' }));

    const updateGroupBtn = within(groupsSection).getByRole('button', { name: /^Update roles$/i });
    await user.click(updateGroupBtn);
    await waitFor(() => {
      expect(submittedGroupPayloads).toHaveLength(2);
    });
    expect(submittedGroupPayloads[1]!.roles).toEqual(['viewer', 'approver']);
  });
});
