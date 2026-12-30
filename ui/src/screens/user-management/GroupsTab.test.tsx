import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { server } from '../../mocks/server';
import { renderAppAs } from '../../test/renderApp';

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

  it('scopes pending aria-busy and Removing label only to the member row being removed', async () => {
    const user = userEvent.setup();
    await openGroupsTab(user);

    const groupList = screen.getByRole('group', { name: 'User group list' });
    await user.click(within(groupList).getByRole('button', { name: /Compliance Auditors/i }));

    let resolveRemoval: (() => void) | undefined;
    const removalGate = new Promise<void>((resolve) => {
      resolveRemoval = resolve;
    });

    server.use(
      http.delete('/api/groups/:groupId/members/:userId', async () => {
        await removalGate;
        return new HttpResponse(null, { status: 204 });
      }),
    );

    const membersSection = screen.getByRole('region', { name: 'Group members' });
    const removeButtons = within(membersSection).getAllByRole('button', { name: /^Remove /i });
    expect(removeButtons).toHaveLength(2);
    const [firstRemoveBtn, secondRemoveBtn] = removeButtons;
    if (!firstRemoveBtn || !secondRemoveBtn) {
      throw new Error('Expected two member remove buttons');
    }
    const firstMemberName = firstRemoveBtn.getAttribute('aria-label')!.replace(/^Remove /, '');
    const secondLabel = secondRemoveBtn.getAttribute('aria-label')!;

    await user.click(firstRemoveBtn);

    await waitFor(() => {
      expect(firstRemoveBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(firstRemoveBtn).toHaveAttribute('aria-disabled', 'true');
    expect(firstRemoveBtn).toHaveAccessibleName(`Removing ${firstMemberName}…`);
    expect(firstRemoveBtn).not.toBeDisabled();

    // Sibling row must NOT appear busy or announce "Removing <sibling>…"
    expect(secondRemoveBtn).not.toHaveAttribute('aria-busy');
    expect(secondRemoveBtn).not.toHaveAttribute('aria-disabled');
    expect(secondRemoveBtn).toHaveAccessibleName(secondLabel);

    resolveRemoval?.();

    await waitFor(() => {
      expect(firstRemoveBtn).not.toHaveAttribute('aria-busy');
    });
    expect(firstRemoveBtn).toHaveAccessibleName(`Remove ${firstMemberName}`);
  });

  it('cancels armed member removal focus when removal fails', async () => {
    const user = userEvent.setup();
    await openGroupsTab(user);

    server.use(
      http.delete('/api/groups/:groupId/members/:userId', () =>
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
});
