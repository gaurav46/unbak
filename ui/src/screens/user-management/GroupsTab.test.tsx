import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../../api/client';
import type { UpdateGroupRequest, UserGroupRecord } from '../../api/types';
import { LiveAnnouncerProvider } from '../../context/LiveAnnouncerContext';
import type { WorkspaceDirtyGuard } from '../../lib/dirtyGuard';
import { server } from '../../mocks/server';
import { renderAppAs } from '../../test/renderApp';
import { GroupsTab } from './GroupsTab';

async function openGroupsTab(user: ReturnType<typeof userEvent.setup>) {
  renderAppAs('casey.admin', 'users');
  const groupsTab = await screen.findByRole('tab', { name: 'Groups' });
  await user.click(groupsTab);
  await screen.findByRole('heading', { name: /User Groups & Role Inheritance/i });
}

describe('UserManagementScreen — Groups tab & Users group filter', () => {
  it('renders seeded groups, OIDC claim sync banner, roles, and members, and supports creating a new group', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    // Switch to the Groups tab
    const groupsTab = await screen.findByRole('tab', { name: 'Groups' });
    await user.click(groupsTab);

    expect(
      await screen.findByRole('heading', { name: /User Groups & Role Inheritance/i }),
    ).toBeInTheDocument();

    // Seeded groups appear in the list
    const groupList = screen.getByRole('group', { name: 'User group list' });
    expect(within(groupList).getByRole('button', { name: /Data Stewards EMEA/i })).toBeVisible();
    expect(within(groupList).getByRole('button', { name: /Platform Operators/i })).toBeVisible();

    // Select Data Stewards EMEA to verify OIDC claim callout and slug
    await user.click(within(groupList).getByRole('button', { name: /Data Stewards EMEA/i }));
    expect(await screen.findByText(/okta-data-stewards-emea/i)).toBeVisible();
    expect(screen.getByText(/data_stewards_emea/i)).toBeVisible();

    // Create a new group
    await user.click(screen.getByRole('button', { name: /New group/i }));
    await user.type(screen.getByLabelText(/Display name/i), 'Clinical Engineering');
    await user.type(screen.getByLabelText(/Group slug/i), 'clinical-eng');
    await user.type(screen.getByLabelText(/External OIDC claim/i), 'idp-clinical-eng');
    await user.click(screen.getByRole('button', { name: /^Create group$/i }));

    await waitFor(() => {
      expect(screen.getByTestId('groups-status-region')).toHaveTextContent(
        /Created group "Clinical Engineering"/i,
      );
    });
    expect(within(groupList).getByRole('button', { name: /Clinical Engineering/i })).toBeVisible();
  });

  it('shows inherited group badges in Users tab and filters users by group', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    // Wait for users and groups to load
    const groupSelect = await screen.findByLabelText('Filter by group');
    await waitFor(() => {
      expect(groupSelect).not.toBeDisabled();
    });

    // Alex Chen belongs to Data Stewards EMEA
    const alexCard = screen.getByRole('article', { name: /User alex\.steward/i });
    expect(within(alexCard).getByText('Data Stewards EMEA')).toBeVisible();

    // Filter by Platform Operators -> Riley Brooks remains, Alex Chen is filtered out
    const platformOpt = within(groupSelect).getByRole('option', { name: 'Platform Operators' });
    await user.selectOptions(groupSelect, (platformOpt as HTMLOptionElement).value);

    expect(screen.getByRole('article', { name: /User riley\.operator/i })).toBeVisible();
    expect(screen.queryByRole('article', { name: /User alex\.steward/i })).not.toBeInTheDocument();
  });

  it('exposes aria-expanded/aria-controls and restores focus on Escape for Edit details and Add member disclosures', async () => {
    const user = userEvent.setup();
    await openGroupsTab(user);

    // Edit details disclosure
    const editTrigger = screen.getByRole('button', { name: /Edit details/i });
    expect(editTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(editTrigger).not.toHaveAttribute('aria-controls');

    await user.click(editTrigger);
    expect(editTrigger).toHaveAttribute('aria-expanded', 'true');
    const editPanelId = editTrigger.getAttribute('aria-controls');
    expect(editPanelId).toBeTruthy();
    const editPanel = document.getElementById(editPanelId!);
    expect(editPanel).not.toBeNull();
    expect(screen.getByLabelText('Display name')).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(editTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(editTrigger).not.toHaveAttribute('aria-controls');
    expect(editTrigger).toHaveFocus();

    // Add member disclosure
    const addMemberTrigger = screen.getByRole('button', { name: /Add member/i });
    expect(addMemberTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(addMemberTrigger).not.toHaveAttribute('aria-controls');

    await user.click(addMemberTrigger);
    expect(addMemberTrigger).toHaveAttribute('aria-expanded', 'true');
    const addMemberPanelId = addMemberTrigger.getAttribute('aria-controls');
    expect(addMemberPanelId).toBeTruthy();
    const addMemberPanel = document.getElementById(addMemberPanelId!);
    expect(addMemberPanel).not.toBeNull();
    expect(screen.getByLabelText('Select active user')).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(addMemberTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(addMemberTrigger).not.toHaveAttribute('aria-controls');
    expect(addMemberTrigger).toHaveFocus();
  });

  it('uses item-specific Remove labels and restores focus on member removal and fallback', async () => {
    const user = userEvent.setup();
    await openGroupsTab(user);

    // Select Compliance Auditors which has two seeded members (Morgan & Jordan)
    const groupList = screen.getByRole('group', { name: 'User group list' });
    await user.click(within(groupList).getByRole('button', { name: /Compliance Auditors/i }));

    const membersSection = screen.getByRole('region', { name: 'Group members' });
    const removeButtons = within(membersSection).getAllByRole('button', { name: /^Remove /i });
    expect(removeButtons).toHaveLength(2);
    const [firstRemoveBtn, secondRemoveBtn] = removeButtons;
    if (!firstRemoveBtn || !secondRemoveBtn) {
      throw new Error('Expected two member remove buttons');
    }
    expect(firstRemoveBtn).toHaveAccessibleName(/^Remove .+/i);
    expect(firstRemoveBtn.getAttribute('aria-label')).not.toBe('Remove');
    expect(secondRemoveBtn.getAttribute('aria-label')).not.toBe('Remove');

    const secondLabel = secondRemoveBtn.getAttribute('aria-label')!;

    // Removing the first member moves focus to the surviving second member's Remove button
    await user.click(firstRemoveBtn);
    await waitFor(() => {
      expect(within(membersSection).getAllByRole('listitem')).toHaveLength(1);
    });
    const remainingRemoveBtn = within(membersSection).getByRole('button', { name: secondLabel });
    expect(remainingRemoveBtn).toHaveFocus();

    // Removing the last member moves focus to the Add member disclosure trigger
    await user.click(remainingRemoveBtn);
    await waitFor(() => {
      expect(within(membersSection).queryAllByRole('listitem')).toHaveLength(0);
    });
    expect(within(membersSection).getByRole('button', { name: /Add member/i })).toHaveFocus();
  });

  it('cancels armed member removal focus when removal fails', async () => {
    const user = userEvent.setup();
    await openGroupsTab(user);

    server.use(
      http.delete(`${API_BASE}/groups/:groupId/members/:userId`, () =>
        HttpResponse.json({ message: 'Cannot remove member' }, { status: 500 }),
      ),
    );

    const membersSection = screen.getByRole('region', { name: 'Group members' });
    const removeBtn = within(membersSection).getByRole('button', { name: /^Remove /i });
    await user.click(removeBtn);

    await waitFor(() => {
      expect(screen.getByTestId('groups-alert-region')).toHaveTextContent(
        /Request failed with status 500/i,
      );
    });
    expect(within(membersSection).getByRole('button', { name: /^Remove /i })).toBeInTheDocument();
  });

  it('moves focus to the section heading after deleting a group', async () => {
    const user = userEvent.setup();
    await openGroupsTab(user);

    const sectionHeading = screen.getByRole('heading', { name: /User Groups & Role Inheritance/i });

    await user.click(screen.getByRole('button', { name: /Delete group/i }));
    await user.click(screen.getByRole('button', { name: /Confirm delete/i }));

    await waitFor(() => {
      expect(screen.getByTestId('groups-status-region')).toHaveTextContent(/Deleted group/i);
    });
    expect(sectionHeading).toHaveFocus();
  });

  it('links CreateGroupForm validation errors via aria-invalid and aria-describedby and groups role checkboxes with fieldset/legend', async () => {
    const user = userEvent.setup();
    await openGroupsTab(user);

    // GroupDetailEditor wraps Assigned RBAC Roles checkboxes in a native fieldset/legend
    const detailRolesGroup = screen.getByRole('group', { name: 'Assigned RBAC Roles' });
    expect(detailRolesGroup.tagName).toBe('FIELDSET');
    expect(within(detailRolesGroup).getAllByRole('checkbox').length).toBeGreaterThan(0);

    // Open CreateGroupForm
    await user.click(screen.getByRole('button', { name: /New group/i }));

    // CreateGroupForm wraps initial RBAC roles in a native fieldset/legend
    const createRolesGroup = screen.getByRole('group', { name: 'Initial RBAC roles (optional)' });
    expect(createRolesGroup.tagName).toBe('FIELDSET');
    expect(within(createRolesGroup).getAllByRole('checkbox').length).toBeGreaterThan(0);

    // Submit empty form -> links field errors and focuses Display name
    await user.click(screen.getByRole('button', { name: /^Create group$/i }));

    const displayNameInput = screen.getByLabelText('Display name');
    const slugInput = screen.getByLabelText('Group slug');

    expect(displayNameInput).toHaveAttribute('aria-invalid', 'true');
    expect(displayNameInput).toHaveAccessibleDescription(/Display name is required\./i);
    expect(displayNameInput).toHaveFocus();

    expect(slugInput).toHaveAttribute('aria-invalid', 'true');
    expect(slugInput).toHaveAccessibleDescription(/Group slug must start with a lowercase letter/i);

    // Typing clears the Display name error; submitting with invalid slug focuses Group slug
    await user.type(displayNameInput, 'Security Team');
    expect(displayNameInput).not.toHaveAttribute('aria-invalid', 'true');

    await user.type(slugInput, '123-invalid');
    expect(slugInput).not.toHaveAttribute('aria-invalid', 'true');

    await user.click(screen.getByRole('button', { name: /^Create group$/i }));
    expect(slugInput).toHaveAttribute('aria-invalid', 'true');
    expect(slugInput).toHaveFocus();
  });

  it('announces group search counts and empty-filter outcomes via a polite status region', async () => {
    const user = userEvent.setup();
    await openGroupsTab(user);

    const searchInput = screen.getByRole('searchbox', { name: 'Search groups' });
    const statusRegion = searchInput.parentElement?.nextElementSibling;
    expect(statusRegion).not.toBeNull();
    expect(statusRegion).toHaveAttribute('role', 'status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toHaveTextContent('');

    await user.type(searchInput, 'platform');
    expect(statusRegion).toHaveTextContent('Showing 1 group matching "platform".');

    await user.clear(searchInput);
    expect(statusRegion).toHaveTextContent('');

    await user.type(searchInput, 'nonexistent-group');
    expect(statusRegion).toHaveTextContent('No groups match "nonexistent-group".');
  });

  it('pins the active group during search so unsaved edits survive filtering and switching triggers the dirty guard', async () => {
    const user = userEvent.setup();
    await openGroupsTab(user);

    // Initially selectedGroupId is null; first seeded group (Analytics Viewers) is active.
    await user.click(screen.getByRole('button', { name: /Edit details/i }));
    const displayNameInput = screen.getByLabelText('Display name');
    expect(displayNameInput).toHaveValue('Analytics Viewers');

    await user.clear(displayNameInput);
    await user.type(displayNameInput, 'Analytics Viewers Draft');

    const rolesGroup = screen.getByRole('group', { name: 'Assigned RBAC Roles' });
    const operatorCheckbox = within(rolesGroup).getByRole('checkbox', { name: /Operator/i });
    expect(operatorCheckbox).not.toBeChecked();
    await user.click(operatorCheckbox);
    expect(operatorCheckbox).toBeChecked();

    // Filter the sidebar so filteredGroups[0] becomes Platform Operators.
    const searchInput = screen.getByRole('searchbox', { name: 'Search groups' });
    await user.type(searchInput, 'platform');

    // Active GroupDetailEditor stays mounted with all unsaved edits intact.
    expect(screen.getByLabelText('Display name')).toHaveValue('Analytics Viewers Draft');
    expect(within(rolesGroup).getByRole('checkbox', { name: /Operator/i })).toBeChecked();
    expect(screen.getByRole('button', { name: /^Save changes$/i })).toBeEnabled();

    // Clicking Platform Operators triggers the unsaved-changes guard dialog.
    const groupList = screen.getByRole('group', { name: 'User group list' });
    await user.click(within(groupList).getByRole('button', { name: /Platform Operators/i }));

    const dialog = await screen.findByRole('dialog', { name: /Unsaved group changes/i });
    expect(dialog).toBeVisible();
  });

  it('shows QueryErrorBanner with Retry in Assigned RBAC Roles, CreateGroupForm, and Add member on lookup failures, and conservatively blocks self-addition', async () => {
    const user = userEvent.setup();
    let failRoles = true;
    let failUsers = true;

    server.use(
      http.get(`${API_BASE}/roles`, () => {
        if (failRoles) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Roles catalog unavailable' } },
            { status: 500 },
          );
        }
        return undefined as unknown as Response;
      }),
      http.get(`${API_BASE}/users`, () => {
        if (failUsers) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Users directory unavailable' } },
            { status: 500 },
          );
        }
        return undefined as unknown as Response;
      }),
    );

    await openGroupsTab(user);

    // Assigned RBAC Roles renders QueryErrorBanner and suppresses false "No permissions inherited yet".
    const rolesErrorBanner = await screen.findByTestId('group-roles-error-banner');
    expect(rolesErrorBanner).toHaveAttribute('role', 'alert');
    expect(rolesErrorBanner).toHaveTextContent(/Unable to load RBAC roles\./i);
    expect(screen.queryByText(/No permissions inherited yet/i)).not.toBeInTheDocument();

    // CreateGroupForm renders QueryErrorBanner instead of hiding initial roles silently.
    await user.click(screen.getByRole('button', { name: /New group/i }));
    const createRolesBanner = await screen.findByTestId('create-group-roles-error-banner');
    expect(createRolesBanner).toHaveAttribute('role', 'alert');
    expect(createRolesBanner).toHaveTextContent(/Unable to load RBAC roles\./i);
    await user.click(screen.getByRole('button', { name: /Close group form/i }));

    // Add member shows users error banner with Retry instead of a bare "Choose a user..." select.
    await user.click(screen.getByRole('button', { name: /Add member/i }));
    const usersErrorBanner = await screen.findByTestId('group-users-error-banner');
    expect(usersErrorBanner).toHaveAttribute('role', 'alert');
    expect(usersErrorBanner).toHaveTextContent(/Unable to load users\./i);
    expect(screen.queryByLabelText('Select active user')).not.toBeInTheDocument();

    // Recover users while roles are still failing -> self-addition is conservatively disabled with explanation.
    failUsers = false;
    await user.click(within(usersErrorBanner).getByRole('button', { name: /Retry/i }));

    const userSelect = await screen.findByLabelText('Select active user');
    const selfOption = within(userSelect).getByRole('option', { name: /casey\.admin/i });
    expect(selfOption).toBeDisabled();
    expect(selfOption).toHaveTextContent(/Unavailable until RBAC roles load/i);
    expect(
      screen.getByText(/Self-addition is disabled while RBAC roles are unavailable/i),
    ).toBeVisible();

    // Recover roles via Retry -> role checkboxes and inherited permissions appear.
    failRoles = false;
    await user.click(within(rolesErrorBanner).getByRole('button', { name: /Retry/i }));

    const rolesGroup = await screen.findByRole('group', { name: 'Assigned RBAC Roles' });
    expect(within(rolesGroup).getAllByRole('checkbox').length).toBeGreaterThan(0);
    expect(screen.getByText(/Inherited permissions/i)).toBeVisible();
  });

  it('saves metadata and roles in a single atomic PATCH request and leaves no partial changes when rejected', async () => {
    const user = userEvent.setup();
    const patchBodies: UpdateGroupRequest[] = [];
    let putRolesCalls = 0;
    let rejectNextPatch = false;

    server.use(
      http.put(`${API_BASE}/groups/:groupId/roles`, () => {
        putRolesCalls += 1;
        return HttpResponse.json(
          { error: { code: 'unexpected', message: 'Unexpected PUT' } },
          { status: 500 },
        );
      }),
      http.patch(`${API_BASE}/groups/:groupId`, async ({ request }) => {
        const cloned = (await request.clone().json()) as UpdateGroupRequest;
        patchBodies.push(cloned);
        if (rejectNextPatch) {
          rejectNextPatch = false;
          return HttpResponse.json(
            {
              error: {
                code: 'forbidden',
                message: 'separation-of-duties policy rejected atomic group update',
              },
            },
            { status: 403 },
          );
        }
        return undefined as unknown as Response;
      }),
    );

    await openGroupsTab(user);

    // 1. Atomic rejection: neither metadata nor roles persist when PATCH fails.
    rejectNextPatch = true;
    await user.click(screen.getByRole('button', { name: /Edit details/i }));
    const displayNameInput = screen.getByLabelText('Display name');
    await user.clear(displayNameInput);
    await user.type(displayNameInput, 'Rejected Atomic Name');

    const rolesGroup = screen.getByRole('group', { name: 'Assigned RBAC Roles' });
    const operatorCheckbox = within(rolesGroup).getByRole('checkbox', { name: /Operator/i });
    await user.click(operatorCheckbox);

    await user.click(screen.getByRole('button', { name: /^Save changes$/i }));

    await waitFor(() => {
      expect(screen.getByTestId('groups-alert-region')).toHaveTextContent(
        /separation-of-duties policy rejected atomic group update/i,
      );
    });
    expect(patchBodies).toHaveLength(1);
    expect(patchBodies[0]?.display_name).toBe('Rejected Atomic Name');
    expect(patchBodies[0]?.roles).toContain('operator');
    expect(putRolesCalls).toBe(0);

    // Sidebar still reflects original unmutated group name on the server.
    const groupList = screen.getByRole('group', { name: 'User group list' });
    expect(within(groupList).getByRole('button', { name: /Data Stewards EMEA/i })).toBeVisible();
    expect(
      within(groupList).queryByRole('button', { name: /Rejected Atomic Name/i }),
    ).not.toBeInTheDocument();

    // 2. Atomic success: single PATCH updates both metadata and roles.
    await user.clear(displayNameInput);
    await user.type(displayNameInput, 'Data Stewards EMEA Updated');
    await user.click(screen.getByRole('button', { name: /^Save changes$/i }));

    await waitFor(() => {
      expect(screen.getByTestId('groups-status-region')).toHaveTextContent(
        /Saved changes for "Data Stewards EMEA Updated"/i,
      );
    });
    expect(patchBodies).toHaveLength(2);
    expect(patchBodies[1]?.display_name).toBe('Data Stewards EMEA Updated');
    expect(patchBodies[1]?.roles).toContain('operator');
    expect(putRolesCalls).toBe(0);
    expect(
      within(groupList).getByRole('button', { name: /Data Stewards EMEA Updated/i }),
    ).toBeVisible();
  });

  it('validates blank display name inline, blocks PATCH, focuses the input, and sets canSave=false on dirty guard', async () => {
    const user = userEvent.setup();
    let patchCount = 0;
    const guardStates: Array<{ canSave?: boolean; saveDisabledReason?: string } | null> = [];

    const seededGroup: UserGroupRecord = {
      id: 'group-validate-1',
      slug: 'validation_group',
      display_name: 'Validation Group',
      description: 'Initial description',
      external_claim: null,
      roles: ['data_steward'],
      effective_permissions: [],
      members: [],
      member_count: 0,
      created_at: '2026-11-01T09:00:00Z',
      updated_at: '2026-11-01T09:00:00Z',
    };

    server.use(
      http.get(`${API_BASE}/groups`, () => HttpResponse.json([seededGroup])),
      http.get(`${API_BASE}/roles`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/users`, () => HttpResponse.json([])),
      http.patch(`${API_BASE}/groups/:groupId`, () => {
        patchCount += 1;
        return undefined as unknown as Response;
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <GroupsTab
            currentUserId="user-admin-1"
            canManageUsers
            canManageRoles
            onRegisterDirtyGuard={(guard: WorkspaceDirtyGuard | null) => {
              guardStates.push(
                guard
                  ? { canSave: guard.canSave, saveDisabledReason: guard.saveDisabledReason }
                  : null,
              );
            }}
          />
        </QueryClientProvider>
      </LiveAnnouncerProvider>,
    );

    await screen.findByRole('heading', { name: /User Groups & Role Inheritance/i });
    await user.click(screen.getByRole('button', { name: /Edit details/i }));

    const displayNameInput = screen.getByLabelText('Display name');
    await user.clear(displayNameInput);
    await user.type(displayNameInput, '   ');

    expect(guardStates.at(-1)?.canSave).toBe(false);
    expect(guardStates.at(-1)?.saveDisabledReason).toMatch(/Display name is required/i);

    await user.click(screen.getByRole('button', { name: /^Save changes$/i }));

    expect(patchCount).toBe(0);
    expect(displayNameInput).toHaveAttribute('aria-invalid', 'true');
    expect(displayNameInput).toHaveAccessibleDescription(/Display name is required\./i);
    expect(displayNameInput).toHaveFocus();

    // Typing a valid name clears the inline error and restores canSave=true.
    await user.clear(displayNameInput);
    await user.type(displayNameInput, 'Valid Group Name');
    expect(displayNameInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(guardStates.at(-1)?.canSave).toBe(true);
  });

  it('auto-syncs clean group editors on background refetch and shows a stale-data warning with Reload latest when dirty', async () => {
    const user = userEvent.setup();
    let currentGroups: UserGroupRecord[] = [
      {
        id: 'group-live-1',
        slug: 'data_stewards_live',
        display_name: 'Live Stewards',
        description: 'Initial description',
        external_claim: 'idp-live-stewards',
        roles: ['data_steward'],
        effective_permissions: [],
        members: [],
        member_count: 0,
        created_at: '2026-11-01T09:00:00Z',
        updated_at: '2026-11-01T09:00:00Z',
      },
    ];

    server.use(http.get(`${API_BASE}/groups`, () => HttpResponse.json(currentGroups)));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <GroupsTab currentUserId="user-admin-1" canManageUsers canManageRoles />
        </QueryClientProvider>
      </LiveAnnouncerProvider>,
    );

    await screen.findByRole('heading', { name: /User Groups & Role Inheritance/i });
    await user.click(screen.getByRole('button', { name: /Edit details/i }));

    const displayNameInput = screen.getByLabelText('Display name');
    const descriptionInput = screen.getByLabelText('Description');
    const saveBtn = screen.getByRole('button', { name: /^Save changes$/i });
    expect(displayNameInput).toHaveValue('Live Stewards');
    expect(descriptionInput).toHaveValue('Initial description');
    expect(saveBtn).toBeDisabled();

    // 1. Clean background refetch updates displayed inputs and keeps isDirty false.
    currentGroups = [
      {
        ...currentGroups[0]!,
        display_name: 'Live Stewards v2',
        description: 'Updated by another admin',
        updated_at: '2026-11-01T10:00:00Z',
      },
    ];
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['groups'] });
    });

    await waitFor(() => {
      expect(displayNameInput).toHaveValue('Live Stewards v2');
    });
    expect(descriptionInput).toHaveValue('Updated by another admin');
    expect(saveBtn).toBeDisabled();
    expect(screen.queryByTestId('group-conflict-banner')).not.toBeInTheDocument();

    // 2. Dirty background refetch preserves local edits and shows stale-data warning banner.
    await user.clear(descriptionInput);
    await user.type(descriptionInput, 'My unsaved local description');
    expect(saveBtn).toBeEnabled();

    currentGroups = [
      {
        ...currentGroups[0]!,
        description: 'Concurrent server description',
        updated_at: '2026-11-01T10:05:00Z',
      },
    ];
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['groups'] });
    });

    const conflictBanner = await screen.findByTestId('group-conflict-banner');
    expect(conflictBanner).toHaveTextContent(/Updated by another admin/i);
    expect(descriptionInput).toHaveValue('My unsaved local description');

    // Clicking Keep my edits dismisses the banner while preserving unsaved local edits.
    await user.click(within(conflictBanner).getByRole('button', { name: /Keep my edits/i }));
    expect(screen.queryByTestId('group-conflict-banner')).not.toBeInTheDocument();
    expect(descriptionInput).toHaveValue('My unsaved local description');
    expect(saveBtn).toBeEnabled();

    // A subsequent server update re-triggers the conflict banner; Reload latest adopts it.
    currentGroups = [
      {
        ...currentGroups[0]!,
        description: 'Second concurrent server description',
        updated_at: '2026-11-01T10:10:00Z',
      },
    ];
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['groups'] });
    });

    const secondConflictBanner = await screen.findByTestId('group-conflict-banner');
    await user.click(within(secondConflictBanner).getByRole('button', { name: /Reload latest/i }));
    expect(screen.queryByTestId('group-conflict-banner')).not.toBeInTheDocument();
    expect(descriptionInput).toHaveValue('Second concurrent server description');
    expect(saveBtn).toBeDisabled();
  });
});
