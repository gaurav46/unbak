import { useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { RoleRecord, UserInvitation, UserProfile } from '../api/types';
import { App } from '../App';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { createInitialMockState, PERMISSION_CATALOG, toProfile } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import { RolesTab } from './user-management/RolesTab';
import {
  ConcurrentUpdateBanner,
  PendingOverridePrompt,
  usePermissionOverrideDraft,
} from './user-management/shared';
import { UsersTab } from './user-management/UsersTab';

async function openMoreMenu(user: ReturnType<typeof userEvent.setup>, card: HTMLElement) {
  await user.click(within(card).getByRole('button', { name: /more actions/i }));
  return within(card).getByRole('menu');
}

describe('UserManagementScreen (Users, Custom Roles & Permissions)', () => {
  it('blocks non-admin Viewer with clear notice and no cryptography banner while displaying own effective permissions', async () => {
    renderAppAs('pat.viewer', 'users');

    expect(await screen.findByText(/administrator permissions required/i)).toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: /post-quantum security posture/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/end-to-end nist post-quantum cryptography active/i),
    ).not.toBeInTheDocument();

    const myPerms = screen.getByRole('list', { name: /your effective permissions/i });
    expect(within(myPerms).getByText('catalog:read')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /^users$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /roles & permissions/i })).not.toBeInTheDocument();
  });

  it('blocks Approver on Users & Access with no cryptography banner (audit lives in Security & Audit)', async () => {
    renderAppAs('morgan.approver', 'users');

    expect(await screen.findByText(/administrator permissions required/i)).toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: /post-quantum security posture/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('tab', { name: /post-quantum security & audit/i }),
    ).not.toBeInTheDocument();
  });

  it('lets Admin filter, create (ML-KEM-768), edit access, reset password, and confirm revoke/deactivate/delete via More actions menu', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();
    // No cryptography banner on Users & Access.
    expect(
      screen.queryByRole('region', { name: /post-quantum security posture/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/end-to-end nist post-quantum cryptography active/i),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('tab', { name: /post-quantum security & audit/i }),
    ).not.toBeInTheDocument();

    // Each user card renders Edit access + More trigger instead of 5 peer buttons.
    const selfCard = screen.getByRole('article', { name: /user casey\.admin/i });
    expect(within(selfCard).getByRole('button', { name: /edit access/i })).toBeInTheDocument();
    expect(within(selfCard).getByRole('button', { name: /more actions/i })).toBeInTheDocument();
    expect(
      within(selfCard).queryByRole('button', { name: /reset password/i }),
    ).not.toBeInTheDocument();
    expect(
      within(selfCard).queryByRole('button', { name: /revoke sessions/i }),
    ).not.toBeInTheDocument();
    expect(within(selfCard).queryByRole('button', { name: /deactivate/i })).not.toBeInTheDocument();
    expect(within(selfCard).queryByRole('button', { name: /^delete$/i })).not.toBeInTheDocument();

    // Self-lockout protection preserved inside More actions menu on Casey's own card.
    const selfMenu = await openMoreMenu(user, selfCard);
    const selfDeactivate = within(selfMenu).getByRole('menuitem', { name: /^deactivate$/i });
    const selfDelete = within(selfMenu).getByRole('menuitem', { name: /^delete$/i });
    expect(selfDeactivate).toHaveAttribute('aria-disabled', 'true');
    expect(selfDeactivate).not.toBeDisabled();
    expect(selfDeactivate).toHaveAccessibleDescription(
      /self-lockout protection prevents deactivating yourself/i,
    );
    expect(selfDelete).toHaveAttribute('aria-disabled', 'true');
    expect(selfDelete).not.toBeDisabled();
    expect(selfDelete).toHaveAccessibleDescription(
      /self-lockout protection prevents deleting yourself/i,
    );
    // ArrowDown reaches soft-disabled items, and Enter/Space/click do not activate or close the menu.
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(selfDeactivate).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(selfMenu).toBeInTheDocument();
    await user.keyboard(' ');
    expect(selfMenu).toBeInTheDocument();
    await user.click(selfDelete);
    expect(selfMenu).toBeInTheDocument();
    await user.keyboard('{Escape}');

    // Search & filter controls.
    await user.type(screen.getByLabelText(/search users/i), 'morgan');
    expect(screen.getByRole('article', { name: /user morgan\.approver/i })).toBeInTheDocument();
    expect(screen.queryByRole('article', { name: /user pat\.viewer/i })).not.toBeInTheDocument();
    await user.clear(screen.getByLabelText(/search users/i));

    // Create a new user with high-risk role guardrail + permission override.
    await user.click(screen.getByRole('button', { name: /create manually/i }));
    const createForm = screen.getByRole('form', { name: /create user/i });
    await user.type(within(createForm).getByLabelText(/^username$/i), 'taylor.auditor');
    await user.type(within(createForm).getByLabelText(/display name/i), 'Taylor Auditor');
    await user.type(within(createForm).getByLabelText(/initial password/i), 'synthetic-pqc-pass-9');

    await user.selectOptions(
      within(createForm).getByLabelText(/override permission/i),
      'audit:read',
    );
    await user.selectOptions(within(createForm).getByLabelText(/override effect/i), 'grant');
    await user.type(within(createForm).getByLabelText(/override reason/i), 'Q4 audit');
    await user.click(within(createForm).getByRole('button', { name: /add override/i }));

    await user.click(within(createForm).getByLabelText(/^approver$/i));
    await user.click(within(createForm).getByRole('button', { name: /^create user$/i }));
    expect(
      await within(createForm).findByText(/confirm granting high-risk permissions/i),
    ).toBeInTheDocument();

    await user.click(within(createForm).getByLabelText(/i confirm granting these high-risk/i));
    await user.click(within(createForm).getByRole('button', { name: /^create user$/i }));

    expect(await screen.findByText(/created user taylor\.auditor\./i)).toBeInTheDocument();

    // Edit taylor.auditor's access: add a deny override on samples:unmask.
    const taylorCard = screen.getByRole('article', { name: /user taylor\.auditor/i });
    await user.click(within(taylorCard).getByRole('button', { name: /edit access/i }));
    const editForm = within(taylorCard).getByRole('form', {
      name: /edit access for taylor\.auditor/i,
    });
    await user.selectOptions(
      within(editForm).getByLabelText(/edit override permission/i),
      'samples:unmask',
    );
    await user.selectOptions(within(editForm).getByLabelText(/edit override effect/i), 'deny');
    await user.type(within(editForm).getByLabelText(/edit override reason/i), 'No raw PHI access');
    await user.click(within(editForm).getByRole('button', { name: /apply override/i }));
    await user.click(within(editForm).getByRole('button', { name: /save user access/i }));
    expect(await screen.findByText(/updated access for taylor\.auditor/i)).toBeInTheDocument();

    // Reset password via More actions menu + ML-KEM-768.
    let taylorMenu = await openMoreMenu(user, taylorCard);
    await user.click(within(taylorMenu).getByRole('menuitem', { name: /reset password/i }));
    const resetForm = within(taylorCard).getByRole('form', {
      name: /reset password for taylor\.auditor/i,
    });
    await user.type(
      within(resetForm).getByLabelText(/new password for taylor\.auditor/i),
      'synthetic-rotated-99',
    );
    await user.click(within(resetForm).getByRole('button', { name: /^set password$/i }));
    expect(
      await screen.findByText(/reset password for taylor\.auditor and revoked 0 active session/i),
    ).toBeInTheDocument();

    // Revoke sessions requires explicit confirmation.
    taylorMenu = await openMoreMenu(user, taylorCard);
    await user.click(within(taylorMenu).getByRole('menuitem', { name: /revoke sessions/i }));
    expect(
      within(taylorCard).getByText(/revoke 0 active session\(s\) for taylor auditor\?/i),
    ).toBeInTheDocument();
    await user.click(within(taylorCard).getByRole('button', { name: /confirm revoke/i }));
    expect(
      await screen.findByText(/revoked 0 active session\(s\) for taylor\.auditor/i),
    ).toBeInTheDocument();

    // Deactivate requires explicit confirmation.
    taylorMenu = await openMoreMenu(user, taylorCard);
    await user.click(within(taylorMenu).getByRole('menuitem', { name: /^deactivate$/i }));
    expect(
      within(taylorCard).getByText(/deactivate taylor auditor and revoke active sessions\?/i),
    ).toBeInTheDocument();
    await user.click(within(taylorCard).getByRole('button', { name: /confirm deactivate/i }));
    expect(await screen.findByText(/deactivated taylor\.auditor/i)).toBeInTheDocument();

    // Activate runs directly from More actions menu for inactive accounts.
    taylorMenu = await openMoreMenu(user, taylorCard);
    await user.click(within(taylorMenu).getByRole('menuitem', { name: /^activate$/i }));
    expect(await screen.findByText(/reactivated taylor\.auditor/i)).toBeInTheDocument();

    // Delete requires explicit confirmation.
    taylorMenu = await openMoreMenu(user, taylorCard);
    await user.click(within(taylorMenu).getByRole('menuitem', { name: /^delete$/i }));
    expect(
      within(taylorCard).getByText(/delete taylor auditor permanently\?/i),
    ).toBeInTheDocument();
    await user.click(within(taylorCard).getByRole('button', { name: /confirm delete/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('article', { name: /user taylor\.auditor/i }),
      ).not.toBeInTheDocument();
    });
  });

  it('does not trigger revoke, deactivate, or delete API mutations until explicitly confirmed', async () => {
    const user = userEvent.setup();
    const revokeSpy = vi.fn();
    const updateSpy = vi.fn();
    const deleteSpy = vi.fn();

    server.use(
      http.post(`${API_BASE}/users/:userId/revoke-sessions`, () => {
        revokeSpy();
        return HttpResponse.json({ revoked_count: 1 });
      }),
      http.patch(`${API_BASE}/users/:userId`, () => {
        updateSpy();
        return HttpResponse.json({}, { status: 500 });
      }),
      http.delete(`${API_BASE}/users/:userId`, () => {
        deleteSpy();
        return new HttpResponse(null, { status: 204 });
      }),
    );

    renderAppAs('casey.admin', 'users');
    const alexCard = await screen.findByRole('article', { name: /user alex\.steward/i });

    // Revoke sessions -> Cancel -> zero API calls.
    let menu = await openMoreMenu(user, alexCard);
    await user.click(within(menu).getByRole('menuitem', { name: /revoke sessions/i }));
    expect(revokeSpy).not.toHaveBeenCalled();
    expect(within(alexCard).getByRole('button', { name: /^cancel$/i })).toHaveFocus();
    await user.click(within(alexCard).getByRole('button', { name: /^cancel$/i }));
    expect(revokeSpy).not.toHaveBeenCalled();
    expect(within(alexCard).getByRole('button', { name: /more actions/i })).toHaveFocus();

    // Deactivate -> Escape -> zero API calls.
    menu = await openMoreMenu(user, alexCard);
    await user.click(within(menu).getByRole('menuitem', { name: /^deactivate$/i }));
    expect(updateSpy).not.toHaveBeenCalled();
    expect(within(alexCard).getByRole('button', { name: /^cancel$/i })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(updateSpy).not.toHaveBeenCalled();
    expect(within(alexCard).getByRole('button', { name: /more actions/i })).toHaveFocus();

    // Delete -> Cancel -> zero API calls.
    menu = await openMoreMenu(user, alexCard);
    await user.click(within(menu).getByRole('menuitem', { name: /^delete$/i }));
    expect(deleteSpy).not.toHaveBeenCalled();
    await user.click(within(alexCard).getByRole('button', { name: /^cancel$/i }));
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('lets Admin create custom roles, customize granular permissions with guardrails, and delete unassigned custom roles', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    await user.click(await screen.findByRole('tab', { name: /roles & permissions/i }));
    expect(await screen.findByText(/role definitions & permission matrix/i)).toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: /post-quantum security posture/i }),
    ).not.toBeInTheDocument();

    // Built-in admin role locks users:manage and roles:manage checkboxes.
    const adminEditor = screen.getByRole('form', { name: /edit role admin/i });
    expect(within(adminEditor).getByLabelText(/manage users & sessions/i)).toBeDisabled();
    expect(within(adminEditor).getByLabelText(/manage roles & permissions/i)).toBeDisabled();

    // Create custom role `compliance_auditor`.
    await user.click(screen.getByRole('button', { name: /new custom role/i }));
    const newRoleForm = screen.getByRole('form', { name: /create custom role/i });
    await user.type(within(newRoleForm).getByLabelText(/role slug/i), 'compliance_auditor');
    await user.type(within(newRoleForm).getByLabelText(/display name/i), 'Compliance Auditor');
    await user.type(
      within(newRoleForm).getByLabelText(/description/i),
      'Read-only governance & PQC audit review',
    );
    await user.click(within(newRoleForm).getByLabelText(/read & verify audit log/i));
    await user.click(within(newRoleForm).getByLabelText(/inspect key metadata/i));
    await user.click(within(newRoleForm).getByRole('button', { name: /^create role$/i }));

    expect(
      await screen.findByText(/created custom role "compliance auditor"/i),
    ).toBeInTheDocument();

    // Edit newly created custom role: add high-risk permission `keys:manage` with confirmation.
    const customEditor = screen.getByRole('form', { name: /edit role compliance_auditor/i });
    await user.click(within(customEditor).getByLabelText(/manage & rotate keys/i));
    await user.click(within(customEditor).getByRole('button', { name: /save role permissions/i }));
    expect(
      await within(customEditor).findByText(/confirm adding new high-risk permissions/i),
    ).toBeInTheDocument();
    await user.click(within(customEditor).getByLabelText(/i confirm adding elevated high-risk/i));
    await user.click(within(customEditor).getByRole('button', { name: /save role permissions/i }));
    expect(
      await screen.findByText(/saved permission matrix for "compliance auditor"/i),
    ).toBeInTheDocument();

    // Delete unassigned custom role.
    await user.click(within(customEditor).getByRole('button', { name: /delete role/i }));
    await user.click(within(customEditor).getByRole('button', { name: /confirm delete/i }));
    expect(
      await screen.findByText(/deleted custom role "compliance auditor"/i),
    ).toBeInTheDocument();
  });

  it('maintains keyboard focus, menu navigation, disclosure ARIA state, role aria-pressed, and role fieldsets across Users & Roles tabs', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    await screen.findByText('Alex Chen');

    // Create manually disclosure: aria-expanded, aria-controls, fieldset/legend, Cancel & Escape focus return.
    const newUserBtn = screen.getByRole('button', { name: /create manually/i });
    expect(newUserBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newUserBtn).not.toHaveAttribute('aria-controls');

    await user.click(newUserBtn);
    expect(newUserBtn).toHaveAttribute('aria-expanded', 'true');
    const newUserPanelId = newUserBtn.getAttribute('aria-controls');
    expect(newUserPanelId).toBeTruthy();
    const createUserForm = screen.getByRole('form', { name: /create user/i });
    expect(document.getElementById(newUserPanelId!)).toContainElement(createUserForm);
    expect(within(createUserForm).getByLabelText(/^username$/i)).toHaveFocus();

    const assignRolesFieldset = within(createUserForm).getByRole('group', {
      name: /assign roles/i,
    });
    expect(assignRolesFieldset.tagName).toBe('FIELDSET');

    await user.click(within(createUserForm).getByRole('button', { name: /^cancel$/i }));
    expect(newUserBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newUserBtn).toHaveFocus();

    await user.click(newUserBtn);
    await user.keyboard('{Escape}');
    expect(newUserBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newUserBtn).toHaveFocus();

    // Edit access disclosure on Alex Chen's card.
    const alexCard = screen.getByRole('article', { name: /user alex\.steward/i });
    const editBtn = within(alexCard).getByRole('button', { name: /edit access/i });
    expect(editBtn).toHaveAttribute('aria-expanded', 'false');
    await user.click(editBtn);
    expect(editBtn).toHaveAttribute('aria-expanded', 'true');

    const editForm = within(alexCard).getByRole('form', { name: /edit access for alex\.steward/i });
    expect(within(editForm).getByLabelText(/display name/i)).toHaveFocus();
    const assignedRolesFieldset = within(editForm).getByRole('group', {
      name: /assigned roles/i,
    });
    expect(assignedRolesFieldset.tagName).toBe('FIELDSET');

    await user.click(within(editForm).getByRole('button', { name: /^cancel$/i }));
    expect(editBtn).toHaveAttribute('aria-expanded', 'false');
    expect(editBtn).toHaveFocus();

    // More actions menu keyboard navigation + Escape dismissal.
    const moreBtn = within(alexCard).getByRole('button', { name: /more actions/i });
    expect(moreBtn).toHaveAttribute('aria-haspopup', 'menu');
    expect(moreBtn).toHaveAttribute('aria-expanded', 'false');
    moreBtn.focus();
    await user.keyboard('{ArrowDown}');
    expect(moreBtn).toHaveAttribute('aria-expanded', 'true');
    const alexMenu = within(alexCard).getByRole('menu');
    expect(within(alexMenu).getByRole('menuitem', { name: /reset password/i })).toHaveFocus();

    await user.keyboard('{ArrowDown}');
    expect(within(alexMenu).getByRole('menuitem', { name: /revoke sessions/i })).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(moreBtn).toHaveAttribute('aria-expanded', 'false');
    expect(moreBtn).toHaveFocus();

    // Reset password via More actions menu: Escape closes and returns focus to More trigger.
    const menuForReset = await openMoreMenu(user, alexCard);
    await user.click(within(menuForReset).getByRole('menuitem', { name: /reset password/i }));
    expect(within(alexCard).getByLabelText(/new password for alex\.steward/i)).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(
      within(alexCard).queryByRole('form', { name: /reset password for alex\.steward/i }),
    ).not.toBeInTheDocument();
    expect(within(alexCard).getByRole('button', { name: /more actions/i })).toHaveFocus();

    // Inline delete confirmation via More actions menu: focus moves to Cancel, returns to More on Escape,
    // and moves to visible status banner on Confirm delete.
    const menuForDelete = await openMoreMenu(user, alexCard);
    await user.click(within(menuForDelete).getByRole('menuitem', { name: /^delete$/i }));
    expect(within(alexCard).getByRole('button', { name: /^cancel$/i })).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(within(alexCard).getByRole('button', { name: /more actions/i })).toHaveFocus();

    const menuForDeleteConfirm = await openMoreMenu(user, alexCard);
    await user.click(within(menuForDeleteConfirm).getByRole('menuitem', { name: /^delete$/i }));
    await user.click(within(alexCard).getByRole('button', { name: /confirm delete/i }));
    const userDeletedStatus = await within(screen.getByRole('main')).findByText(
      /deleted user alex\.steward/i,
    );
    expect(userDeletedStatus).toHaveAttribute('role', 'status');
    await waitFor(() => expect(userDeletedStatus).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);

    // Switch to Roles & Permissions tab: verify aria-pressed on role list buttons,
    // New custom role disclosure, and Delete role confirmation focus flow.
    await user.click(screen.getByRole('tab', { name: /roles & permissions/i }));
    await screen.findByText(/role definitions & permission matrix/i);

    const roleButtons = within(screen.getByLabelText(/role list/i)).getAllByRole('button');
    expect(roleButtons.length).toBeGreaterThanOrEqual(2);
    const [firstRoleBtn, secondRoleBtn, ...otherRoleBtns] = roleButtons;
    expect(firstRoleBtn).toBeDefined();
    expect(secondRoleBtn).toBeDefined();
    expect(firstRoleBtn!).toHaveAttribute('aria-pressed', 'true');
    for (const btn of [secondRoleBtn!, ...otherRoleBtns]) {
      expect(btn).toHaveAttribute('aria-pressed', 'false');
    }

    await user.click(secondRoleBtn!);
    expect(secondRoleBtn!).toHaveAttribute('aria-pressed', 'true');
    expect(firstRoleBtn!).toHaveAttribute('aria-pressed', 'false');

    const newRoleBtn = screen.getByRole('button', { name: /new custom role/i });
    expect(newRoleBtn).toHaveAttribute('aria-expanded', 'false');
    await user.click(newRoleBtn);
    expect(newRoleBtn).toHaveAttribute('aria-expanded', 'true');
    const newRoleForm = screen.getByRole('form', { name: /create custom role/i });
    expect(within(newRoleForm).getByLabelText(/role slug/i)).toHaveFocus();

    await user.click(within(newRoleForm).getByRole('button', { name: /^cancel$/i }));
    expect(newRoleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newRoleBtn).toHaveFocus();

    // Create an unassigned custom role so we can test Delete role confirmation focus.
    await user.click(newRoleBtn);
    const roleForm = screen.getByRole('form', { name: /create custom role/i });
    await user.type(within(roleForm).getByLabelText(/role slug/i), 'keyboard_auditor');
    await user.type(within(roleForm).getByLabelText(/display name/i), 'Keyboard Auditor');
    await user.click(within(roleForm).getByRole('button', { name: /^create role$/i }));

    const roleEditor = await screen.findByRole('form', { name: /edit role keyboard_auditor/i });
    await user.click(within(roleEditor).getByRole('button', { name: /delete role/i }));
    expect(within(roleEditor).getByRole('button', { name: /^cancel$/i })).toHaveFocus();

    await user.click(within(roleEditor).getByRole('button', { name: /^cancel$/i }));
    expect(within(roleEditor).getByRole('button', { name: /delete role/i })).toHaveFocus();

    await user.click(within(roleEditor).getByRole('button', { name: /delete role/i }));
    await user.click(within(roleEditor).getByRole('button', { name: /confirm delete/i }));
    const roleDeletedStatus = await within(screen.getByRole('main')).findByText(
      /deleted custom role "keyboard auditor"/i,
    );
    expect(roleDeletedStatus).toHaveAttribute('role', 'status');
    await waitFor(() => expect(roleDeletedStatus).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
  });

  it('supports keyboard tab switching, valid heading order, and semantic container roles for Admin across Users and Roles tabs', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const tabs = await screen.findAllByRole('tab');
    expect(tabs).toHaveLength(6);
    const usersTab = screen.getByRole('tab', { name: /^users$/i });
    const groupsTab = screen.getByRole('tab', { name: /^groups$/i });
    const rolesTab = screen.getByRole('tab', { name: /roles & permissions/i });
    const appsTab = screen.getByRole('tab', { name: /^applications$/i });
    const scimTab = screen.getByRole('tab', { name: /scim provisioning/i });
    const workspacesTab = screen.getByRole('tab', { name: /^workspaces$/i });

    expect(usersTab).toHaveAttribute('aria-selected', 'true');
    expect(usersTab).toHaveAttribute('tabindex', '0');
    expect(groupsTab).toHaveAttribute('tabindex', '-1');
    expect(rolesTab).toHaveAttribute('tabindex', '-1');
    expect(scimTab).toHaveAttribute('tabindex', '-1');
    expect(workspacesTab).toHaveAttribute('tabindex', '-1');

    // UsersTab: sr-only h2 precedes card h3 and CreateUserForm h3, and User accounts is a region.
    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();
    const usersPanel = screen.getByRole('tabpanel', { name: /^users$/i });
    expect(usersPanel).toHaveAttribute('tabindex', '0');
    const userAccountsRegion = within(usersPanel).getByRole('region', { name: /user accounts/i });
    expect(userAccountsRegion).toBeInTheDocument();

    await user.click(within(usersPanel).getByRole('button', { name: /create manually/i }));
    const usersHeadings = within(usersPanel).getAllByRole('heading');
    expect(usersHeadings[0]?.tagName).toBe('H2');
    expect(usersHeadings[0]).toHaveTextContent('User accounts');
    expect(usersHeadings.some((h) => h.tagName === 'H3')).toBe(true);
    const firstH3Index = usersHeadings.findIndex((h) => h.tagName === 'H3');
    expect(firstH3Index).toBeGreaterThan(0);

    // ArrowRight switches from Users to Groups, then to Roles & Permissions.
    usersTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(groupsTab).toHaveFocus();
    expect(groupsTab).toHaveAttribute('aria-selected', 'true');
    expect(groupsTab).toHaveAttribute('tabindex', '0');
    expect(usersTab).toHaveAttribute('tabindex', '-1');

    await user.keyboard('{ArrowRight}');
    expect(rolesTab).toHaveFocus();
    expect(rolesTab).toHaveAttribute('aria-selected', 'true');
    expect(rolesTab).toHaveAttribute('tabindex', '0');
    expect(groupsTab).toHaveAttribute('tabindex', '-1');

    const rolesPanel = await screen.findByRole('tabpanel', { name: /roles & permissions/i });
    expect(
      await within(rolesPanel).findByRole('group', { name: /role list/i }),
    ).toBeInTheDocument();
    expect(
      within(rolesPanel).getByRole('group', { name: /permission matrix/i }),
    ).toBeInTheDocument();

    // ArrowRight advances to Workspaces, Applications, SCIM Provisioning, then wraps back to Users; End jumps to SCIM Provisioning; Home jumps to Users.
    await user.keyboard('{ArrowRight}');
    expect(workspacesTab).toHaveFocus();
    expect(workspacesTab).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowRight}');
    expect(appsTab).toHaveFocus();
    expect(appsTab).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowRight}');
    expect(scimTab).toHaveFocus();
    expect(scimTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{ArrowRight}');
    expect(usersTab).toHaveFocus();
    expect(usersTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{End}');
    expect(scimTab).toHaveFocus();
    expect(scimTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{Home}');
    expect(usersTab).toHaveFocus();
    expect(usersTab).toHaveAttribute('aria-selected', 'true');
  });

  it('adds, overwrites, and removes permission overrides in create and edit user forms', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    expect(await screen.findByText('Alex Chen')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /create manually/i }));
    const createForm = screen.getByRole('form', { name: /create user/i });
    const createPermSelect = within(createForm).getByLabelText(/override permission/i);
    const createEffectSelect = within(createForm).getByLabelText(/override effect/i);
    const createReasonInput = within(createForm).getByLabelText(/override reason/i);
    const addOverrideBtn = within(createForm).getByRole('button', { name: /add override/i });

    expect(createEffectSelect).toHaveValue('grant');
    await user.selectOptions(createPermSelect, 'audit:read');
    await user.type(createReasonInput, 'Initial audit grant');
    await user.click(addOverrideBtn);

    expect(createReasonInput).toHaveValue('');
    const createRemoveBtn = within(createForm).getByRole('button', {
      name: /remove override audit:read/i,
    });
    expect(createRemoveBtn).toHaveClass('hover:opacity-75');
    expect(createRemoveBtn.parentElement).toHaveTextContent('+audit:read');

    await user.selectOptions(createEffectSelect, 'deny');
    await user.type(createReasonInput, 'Revoke audit grant');
    await user.click(addOverrideBtn);

    expect(createReasonInput).toHaveValue('');
    const overwrittenCreateRemoveBtns = within(createForm).getAllByRole('button', {
      name: /remove override audit:read/i,
    });
    expect(overwrittenCreateRemoveBtns).toHaveLength(1);
    expect(overwrittenCreateRemoveBtns[0]?.parentElement).toHaveTextContent('−audit:read');

    await user.click(overwrittenCreateRemoveBtns[0]!);
    expect(
      within(createForm).queryByRole('button', { name: /remove override audit:read/i }),
    ).not.toBeInTheDocument();

    await user.click(within(createForm).getByRole('button', { name: /^cancel$/i }));

    const alexCard = screen.getByRole('article', { name: /user alex\.steward/i });
    await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
    const editForm = within(alexCard).getByRole('form', { name: /edit access for alex\.steward/i });
    const editPermSelect = within(editForm).getByLabelText(/edit override permission/i);
    const editEffectSelect = within(editForm).getByLabelText(/edit override effect/i);
    const editReasonInput = within(editForm).getByLabelText(/edit override reason/i);
    const applyOverrideBtn = within(editForm).getByRole('button', { name: /apply override/i });

    expect(editEffectSelect).toHaveValue('deny');
    await user.selectOptions(editPermSelect, 'samples:unmask');
    await user.type(editReasonInput, 'Deny raw PHI');
    await user.click(applyOverrideBtn);

    expect(editReasonInput).toHaveValue('');
    const editRemoveBtn = within(editForm).getByRole('button', {
      name: /remove samples:unmask override/i,
    });
    expect(editRemoveBtn).toHaveClass('hover:opacity-75');
    expect(editRemoveBtn.parentElement).toHaveTextContent('−samples:unmask');

    await user.selectOptions(editEffectSelect, 'grant');
    await user.type(editReasonInput, 'Temporary unmask approval');
    await user.click(applyOverrideBtn);

    expect(editReasonInput).toHaveValue('');
    const overwrittenEditRemoveBtns = within(editForm).getAllByRole('button', {
      name: /remove samples:unmask override/i,
    });
    expect(overwrittenEditRemoveBtns).toHaveLength(1);
    expect(overwrittenEditRemoveBtns[0]?.parentElement).toHaveTextContent('+samples:unmask');

    await user.click(overwrittenEditRemoveBtns[0]!);
    expect(
      within(editForm).queryByRole('button', { name: /remove samples:unmask override/i }),
    ).not.toBeInTheDocument();

    await user.selectOptions(editPermSelect, 'audit:read');
    await user.click(applyOverrideBtn);
    expect(
      within(editForm).getByRole('button', { name: /remove audit:read override/i }),
    ).toBeInTheDocument();

    await user.click(within(editForm).getByRole('button', { name: /^cancel$/i }));
    const cancelDialog = await screen.findByRole('dialog', {
      name: /unsaved user access changes/i,
    });
    await user.click(within(cancelDialog).getByRole('button', { name: /discard changes/i }));
    await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
    const reopenedEditForm = within(alexCard).getByRole('form', {
      name: /edit access for alex\.steward/i,
    });
    expect(
      within(reopenedEditForm).queryByRole('button', { name: /remove audit:read override/i }),
    ).not.toBeInTheDocument();
  });

  it('renders Sign-in security status on LoginScreen as a semantic region', async () => {
    render(<App />);
    expect(
      await screen.findByRole('region', { name: /sign-in security status/i }),
    ).toBeInTheDocument();
  });

  it('shows Delegated tag & separation-of-duties notice for Approver, disables self-escalation controls, and mirrors server RBAC checks in MSW', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();

    // 1. CreateUserForm tags Approver as Delegated and shows the separation-of-duties notice.
    await user.click(screen.getByRole('button', { name: /create manually/i }));
    const createForm = screen.getByRole('form', { name: /create user/i });
    expect(within(createForm).getByText('Delegated')).toBeInTheDocument();
    await user.click(within(createForm).getByLabelText(/^approver$/i));
    expect(
      within(createForm).getByText(
        /separation of duties enforced: you cannot assign approver to yourself/i,
      ),
    ).toBeInTheDocument();

    // Stripping both delegated approver permissions with deny overrides hides the notice.
    await user.selectOptions(within(createForm).getByLabelText(/override effect/i), 'deny');
    await user.selectOptions(
      within(createForm).getByLabelText(/override permission/i),
      'policies:approve',
    );
    await user.click(within(createForm).getByRole('button', { name: /add override/i }));
    await user.selectOptions(
      within(createForm).getByLabelText(/override permission/i),
      'samples:unmask',
    );
    await user.click(within(createForm).getByRole('button', { name: /add override/i }));
    expect(
      within(createForm).queryByText(
        /separation of duties enforced: you cannot assign approver to yourself/i,
      ),
    ).not.toBeInTheDocument();
    await user.click(within(createForm).getByRole('button', { name: /cancel/i }));

    // 2. EditUserAccessPanel on caller's own row disables Approver and unheld grant overrides.
    const selfCard = screen.getByRole('article', { name: /user casey\.admin/i });
    await user.click(within(selfCard).getByRole('button', { name: /edit access/i }));
    const selfEditForm = within(selfCard).getByRole('form', {
      name: /edit access for casey\.admin/i,
    });
    expect(within(selfEditForm).getByLabelText(/^approver$/i)).toBeDisabled();
    expect(
      within(selfEditForm).getByText(
        /you cannot assign approver or grant unheld permissions to your own account/i,
      ),
    ).toBeInTheDocument();

    await user.selectOptions(within(selfEditForm).getByLabelText(/edit override effect/i), 'grant');
    const permSelect =
      within(selfEditForm).getByLabelText<HTMLSelectElement>(/edit override permission/i);
    const approveOption = [...permSelect.options].find((o) => o.value === 'policies:approve');
    const unmaskOption = [...permSelect.options].find((o) => o.value === 'samples:unmask');
    expect(approveOption?.disabled).toBe(true);
    expect(unmaskOption?.disabled).toBe(true);

    // 3. Direct MSW API call attempting self-escalation returns HTTP 403.
    const loginRes = await fetch(`${API_BASE}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'casey.admin', password: 'demo-password' }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { access_token: string; user: { id: string } };
    const authHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${loginBody.access_token}`,
    };

    const selfEscalateRoleRes = await fetch(`${API_BASE}/users/${loginBody.user.id}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ roles: ['admin', 'approver'] }),
    });
    expect(selfEscalateRoleRes.status).toBe(403);

    const selfEscalateOverrideRes = await fetch(`${API_BASE}/users/${loginBody.user.id}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        permission_overrides: [{ permission: 'policies:approve', effect: 'grant', reason: '' }],
      }),
    });
    expect(selfEscalateOverrideRes.status).toBe(403);

    // 4. Direct MSW API allows creating & managing another Approver, and records high_risk: true.
    const createRes = await fetch(`${API_BASE}/users`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        username: 'msw.approver',
        display_name: 'MSW Approver',
        password: 'demo-password-2',
        roles: ['approver'],
        permission_overrides: [],
      }),
    });
    expect(createRes.status).toBe(201);
    const createdApprover = (await createRes.json()) as { id: string };

    const deactivateRes = await fetch(`${API_BASE}/users/${createdApprover.id}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ active: false }),
    });
    expect(deactivateRes.status).toBe(200);

    const revokeRes = await fetch(`${API_BASE}/users/${createdApprover.id}/revoke-sessions`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(revokeRes.status).toBe(200);

    const deleteRes = await fetch(`${API_BASE}/users/${createdApprover.id}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    expect(deleteRes.status).toBe(200);

    const auditRes = await fetch(`${API_BASE}/audit?limit=50`, { headers: authHeaders });
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as {
      entries: Array<{ action: string; resource_id: string; metadata: { high_risk?: boolean } }>;
    };
    for (const action of ['user.create', 'user.update', 'user.sessions_revoke', 'user.delete']) {
      const entry = auditBody.entries.find(
        (e) => e.action === action && e.resource_id === createdApprover.id,
      );
      expect(entry?.metadata.high_risk).toBe(true);
    }

    // 5. A narrow `users:manage`-only actor (without `roles:manage`) receives HTTP 403 when
    //    attempting to delegate `policies:approve` or `samples:unmask` via overrides.
    const narrowRoleRes = await fetch(`${API_BASE}/roles`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'helpdesk_only',
        display_name: 'Helpdesk Only',
        description: 'Only users:manage',
        permissions: ['users:manage'],
      }),
    });
    expect(narrowRoleRes.status).toBe(201);

    const narrowUserRes = await fetch(`${API_BASE}/users`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        username: 'msw.helpdesk',
        display_name: 'MSW Helpdesk',
        password: 'demo-password-3',
        roles: ['helpdesk_only'],
        permission_overrides: [],
      }),
    });
    expect(narrowUserRes.status).toBe(201);

    const narrowLoginRes = await fetch(`${API_BASE}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'msw.helpdesk', password: 'demo-password-3' }),
    });
    expect(narrowLoginRes.status).toBe(200);
    const narrowLoginBody = (await narrowLoginRes.json()) as { access_token: string };
    const narrowHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${narrowLoginBody.access_token}`,
    };

    for (const perm of ['policies:approve', 'samples:unmask'] as const) {
      const attemptRes = await fetch(`${API_BASE}/users`, {
        method: 'POST',
        headers: narrowHeaders,
        body: JSON.stringify({
          username: `rogue.${perm.replace(':', '_')}`,
          display_name: 'Rogue Approver',
          password: 'demo-password-4',
          roles: ['helpdesk_only'],
          permission_overrides: [{ permission: perm, effect: 'grant', reason: 'attempt' }],
        }),
      });
      expect(attemptRes.status).toBe(403);
    }
  });

  it('exposes LoadingStatus with role="status" while user directory and role definitions load', async () => {
    const user = userEvent.setup();
    let resolveUsers!: () => void;
    let resolveRoles!: () => void;
    const usersGate = new Promise<void>((resolve) => {
      resolveUsers = resolve;
    });
    const rolesGate = new Promise<void>((resolve) => {
      resolveRoles = resolve;
    });

    server.use(
      http.get(`${API_BASE}/users`, async () => {
        await usersGate;
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/roles`, async () => {
        await rolesGate;
        return HttpResponse.json([]);
      }),
    );

    try {
      renderAppAs('casey.admin', 'users');
      const usersLoading = await screen.findByText(/loading user directory…/i);
      expect(usersLoading).toHaveAttribute('role', 'status');
      expect(usersLoading).toHaveAttribute('aria-live', 'polite');
      expect(usersLoading).toHaveAttribute('aria-atomic', 'true');

      await user.click(screen.getByRole('tab', { name: /roles & permissions/i }));
      const rolesLoading = await screen.findByText(/loading role definitions…/i);
      expect(rolesLoading).toHaveAttribute('role', 'status');
      expect(rolesLoading).toHaveAttribute('aria-live', 'polite');
      expect(rolesLoading).toHaveAttribute('aria-atomic', 'true');
    } finally {
      resolveUsers();
      resolveRoles();
    }
  });

  it('preserves inset focus-visible rings on all UserRowActionMenu menuitem buttons', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const alexCard = await screen.findByRole('article', { name: /user alex\.steward/i });
    const menu = await openMoreMenu(user, alexCard);
    const items = within(menu).getAllByRole('menuitem');
    expect(items.length).toBeGreaterThanOrEqual(4);
    for (const item of items) {
      expect(item).not.toHaveClass('focus:outline-none');
      expect(item).toHaveClass(
        'focus-visible:outline-2',
        'focus-visible:outline-offset-[-2px]',
        'focus-visible:outline-primary',
      );
    }
  });

  it('renders EmptyState with Reset filters when user search matches zero accounts and dismissible LiveStatusRegion banners', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();
    const usersStatus = screen.getByTestId('users-status-region');
    expect(usersStatus).toHaveAttribute('role', 'status');
    expect(usersStatus).toBeEmptyDOMElement();

    await user.type(screen.getByLabelText(/search users/i), 'nonexistent-user-xyz');
    expect(
      await screen.findByRole('heading', { name: /no user accounts match the current filters/i }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /reset filters/i }));
    expect(screen.getByLabelText(/search users/i)).toHaveValue('');
    expect(screen.getByText('Casey Morales')).toBeInTheDocument();
  });

  it('shows the secure-context blocker banner and disables submission in CreateUserForm and ResetPasswordPanel when crypto.subtle is unavailable', async () => {
    const user = userEvent.setup();
    let challengeCalls = 0;

    server.use(
      http.get(`${API_BASE}/crypto/pqc-keys`, () =>
        HttpResponse.json({
          credential_kem: {
            algorithm: 'ML-KEM-768',
            key_id: 'kem-2026-01',
            public_key_b64: 'AAAA',
            fingerprint_sha256: '0123456789abcdef0123456789abcdef',
          },
          audit_signature: {
            algorithm: 'ML-DSA-65',
            key_id: 'dsa-2026-01',
            public_key_b64: 'BBBB',
            fingerprint_sha256: 'fedcba9876543210fedcba9876543210',
          },
        }),
      ),
      http.post(`${API_BASE}/crypto/pqc-challenge`, () => {
        challengeCalls += 1;
        return HttpResponse.json({ challenge: 'unused', key_id: 'kem-2026-01' });
      }),
    );

    vi.stubGlobal('crypto', {
      getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
      subtle: undefined,
    });
    try {
      renderAppAs('casey.admin', 'users');
      expect(await screen.findByText('Casey Morales')).toBeInTheDocument();

      // 1. CreateUserForm: shows blocker banner, hides green Encrypted transport pill, disables Create user.
      await user.click(screen.getByRole('button', { name: /create manually/i }));
      const createForm = screen.getByRole('form', { name: /create user/i });
      expect(within(createForm).getByRole('alert')).toHaveTextContent(
        /secure connection required/i,
      );
      expect(createForm).not.toHaveTextContent(/encrypted transport/i);
      expect(within(createForm).getByRole('button', { name: /^create user$/i })).toBeDisabled();

      // 2. ResetPasswordPanel: shows blocker banner, disables Set password.
      const alexCard = screen.getByRole('article', { name: /user alex\.steward/i });
      const alexMenu = await openMoreMenu(user, alexCard);
      await user.click(within(alexMenu).getByRole('menuitem', { name: /reset password/i }));
      const resetForm = within(alexCard).getByRole('form', {
        name: /reset password for alex\.steward/i,
      });
      expect(within(resetForm).getByRole('alert')).toHaveTextContent(/secure connection required/i);
      expect(within(resetForm).getByRole('button', { name: /^set password$/i })).toBeDisabled();

      expect(challengeCalls).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('guards unsaved role edits across role switch, tab switch, route switch, and popstate while gating Save and Discard', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    await user.click(await screen.findByRole('tab', { name: /roles & permissions/i }));
    const editForm = await screen.findByRole('form', { name: /edit role admin/i });
    const saveBtn = within(editForm).getByRole('button', { name: /save role permissions/i });
    expect(saveBtn).toBeDisabled();
    expect(screen.queryByTestId('role-unsaved-changes-badge')).not.toBeInTheDocument();
    expect(
      within(editForm).queryByRole('button', { name: /discard edits/i }),
    ).not.toBeInTheDocument();

    // Edit description -> enables Save, shows Unsaved changes badge and Discard edits.
    const descInput = within(editForm).getByLabelText(/description/i);
    await user.type(descInput, ' updated');
    expect(saveBtn).toBeEnabled();
    expect(screen.getByTestId('role-unsaved-changes-badge')).toHaveTextContent('Unsaved changes');
    const discardEditsBtn = within(editForm).getByRole('button', { name: /discard edits/i });
    expect(discardEditsBtn).toBeEnabled();

    // Discard edits restores clean state.
    await user.click(discardEditsBtn);
    expect(saveBtn).toBeDisabled();
    expect(screen.queryByTestId('role-unsaved-changes-badge')).not.toBeInTheDocument();

    // Edit again and click another role -> opens UnsavedChangesDialog; Stay preserves edits.
    await user.type(descInput, ' (draft)');
    const roleList = screen.getByRole('group', { name: /role list/i });
    await user.click(within(roleList).getByRole('button', { name: /approver/i }));
    const roleDialog = await screen.findByRole('dialog', { name: /unsaved role changes/i });
    expect(roleDialog).toHaveTextContent(/administrator/i);
    await user.click(within(roleDialog).getByRole('button', { name: /^stay$/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(descInput).toHaveValue(`${descInput.getAttribute('value')}`);

    // Browser popstate while dirty also opens UnsavedChangesDialog.
    window.history.pushState(null, '', '/connections');
    window.dispatchEvent(new PopStateEvent('popstate'));
    const popstateDialog = await screen.findByRole('dialog', { name: /unsaved role changes/i });
    await user.click(within(popstateDialog).getByRole('button', { name: /^stay$/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Click another role and choose Discard changes -> switches to Approver.
    await user.click(within(roleList).getByRole('button', { name: /approver/i }));
    const discardDialog = await screen.findByRole('dialog', { name: /unsaved role changes/i });
    await user.click(within(discardDialog).getByRole('button', { name: /discard changes/i }));
    const approverForm = await screen.findByRole('form', { name: /edit role approver/i });

    // Adding an unconfirmed high-risk permission disables Save & continue in the dialog.
    await user.click(within(approverForm).getByLabelText(/manage users/i));
    await user.click(screen.getByRole('tab', { name: /^users$/i }));
    const highRiskDialog = await screen.findByRole('dialog', { name: /unsaved role changes/i });
    expect(
      within(highRiskDialog).getByRole('button', { name: /save & continue/i }),
    ).toHaveAttribute('aria-disabled', 'true');
    expect(within(highRiskDialog).getByRole('button', { name: /^stay$/i })).toBeEnabled();
    expect(within(highRiskDialog).getByRole('button', { name: /discard changes/i })).toBeEnabled();
    await user.click(within(highRiskDialog).getByRole('button', { name: /^stay$/i }));

    // Confirm high-risk permission -> Save & continue succeeds and switches to Users tab.
    await user.click(
      within(approverForm).getByLabelText(/i confirm adding elevated high-risk permissions/i),
    );
    await user.click(screen.getByRole('tab', { name: /^users$/i }));
    const saveAndContinueDialog = await screen.findByRole('dialog', {
      name: /unsaved role changes/i,
    });
    const saveAndContinueBtn = within(saveAndContinueDialog).getByRole('button', {
      name: /save & continue/i,
    });
    expect(saveAndContinueBtn).toBeEnabled();
    await user.click(saveAndContinueBtn);
    expect(await screen.findByRole('article', { name: /user casey\.admin/i })).toBeInTheDocument();
  });

  it('guards closing InlineDisclosure or switching users when EditUserAccessPanel is dirty', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();
    const alexCard = screen.getByRole('article', { name: /user alex\.steward/i });
    const patCard = screen.getByRole('article', { name: /user pat\.viewer/i });

    await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
    const alexForm = within(alexCard).getByRole('form', {
      name: /edit access for alex\.steward/i,
    });
    const displayNameInput = within(alexForm).getByLabelText(/display name/i);
    await user.type(displayNameInput, ' Jr.');

    // Closing InlineDisclosure via Close editor opens UnsavedChangesDialog.
    await user.click(within(alexCard).getByRole('button', { name: /close editor/i }));
    const closeDialog = await screen.findByRole('dialog', {
      name: /unsaved user access changes/i,
    });
    await user.click(within(closeDialog).getByRole('button', { name: /^stay$/i }));
    expect(
      within(alexCard).getByRole('form', { name: /edit access for alex\.steward/i }),
    ).toBeInTheDocument();

    // Clicking Edit access on another user opens UnsavedChangesDialog; Discard switches users.
    await user.click(within(patCard).getByRole('button', { name: /edit access/i }));
    const switchDialog = await screen.findByRole('dialog', {
      name: /unsaved user access changes/i,
    });
    await user.click(within(switchDialog).getByRole('button', { name: /discard changes/i }));
    expect(
      within(patCard).getByRole('form', { name: /edit access for pat\.viewer/i }),
    ).toBeInTheDocument();
    expect(
      within(alexCard).queryByRole('form', { name: /edit access for alex\.steward/i }),
    ).not.toBeInTheDocument();
  });

  it('blocks silent drop of uncommitted permission overrides in CreateUserForm and EditUserAccessPanel with Apply & save and Clear draft', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');
    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();

    // 1. CreateUserForm: fill override without clicking Add override, then submit.
    await user.click(screen.getByRole('button', { name: /create manually/i }));
    const createForm = screen.getByRole('form', { name: /create user/i });
    await user.type(within(createForm).getByLabelText(/^username$/i), 'jordan.analyst');
    await user.type(within(createForm).getByLabelText(/display name/i), 'Jordan Analyst');
    await user.type(within(createForm).getByLabelText(/initial password/i), 'synthetic-pqc-pass-9');
    await user.selectOptions(
      within(createForm).getByLabelText(/override permission/i),
      'audit:read',
    );
    await user.selectOptions(within(createForm).getByLabelText(/override effect/i), 'grant');
    await user.type(within(createForm).getByLabelText(/override reason/i), 'Quarterly review');

    await user.click(within(createForm).getByRole('button', { name: /^create user$/i }));
    expect(
      await within(createForm).findByText(/uncommitted permission override/i),
    ).toBeInTheDocument();

    // Clear draft dismisses the warning and clears the reason without creating the user yet.
    await user.click(within(createForm).getByRole('button', { name: /clear draft/i }));
    expect(
      within(createForm).queryByText(/uncommitted permission override/i),
    ).not.toBeInTheDocument();
    expect(within(createForm).getByLabelText(/override reason/i)).toHaveValue('');

    // Re-fill override and use one-click Apply & save -> creates user with the override applied.
    await user.selectOptions(
      within(createForm).getByLabelText(/override permission/i),
      'audit:read',
    );
    await user.selectOptions(within(createForm).getByLabelText(/override effect/i), 'grant');
    await user.type(within(createForm).getByLabelText(/override reason/i), 'Audit trail access');
    await user.click(within(createForm).getByRole('button', { name: /^create user$/i }));
    expect(
      await within(createForm).findByText(/uncommitted permission override/i),
    ).toBeInTheDocument();
    await user.click(within(createForm).getByRole('button', { name: /apply & save/i }));

    expect(await screen.findByText(/created user jordan\.analyst\./i)).toBeInTheDocument();
    const jordanCard = screen.getByRole('article', { name: /user jordan\.analyst/i });
    expect(within(jordanCard).getByText('+audit:read')).toBeInTheDocument();

    // 2. EditUserAccessPanel: fill a Deny override without clicking Apply override, then submit.
    await user.click(within(jordanCard).getByRole('button', { name: /edit access/i }));
    const editForm = within(jordanCard).getByRole('form', {
      name: /edit access for jordan\.analyst/i,
    });
    await user.selectOptions(
      within(editForm).getByLabelText(/edit override permission/i),
      'samples:unmask',
    );
    await user.selectOptions(within(editForm).getByLabelText(/edit override effect/i), 'deny');
    await user.type(within(editForm).getByLabelText(/edit override reason/i), 'No raw samples');

    await user.click(within(editForm).getByRole('button', { name: /save user access/i }));
    expect(
      await within(editForm).findByText(/uncommitted permission override/i),
    ).toBeInTheDocument();

    await user.click(within(editForm).getByRole('button', { name: /apply & save/i }));
    expect(await screen.findByText(/updated access for jordan\.analyst/i)).toBeInTheDocument();
    expect(within(jordanCard).getByText('−samples:unmask')).toBeInTheDocument();
  });

  it('wraps ArrowUp to the last enabled item when focus is on the UserRowActionMenu container and dismisses on outside focusin', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const alexCard = await screen.findByRole('article', { name: /user alex\.steward/i });
    const moreBtn = within(alexCard).getByRole('button', { name: /more actions/i });
    const alexMenu = await openMoreMenu(user, alexCard);

    // Focus the menu container itself (currentIndex === -1), then press ArrowUp.
    act(() => {
      alexMenu.focus();
    });
    expect(alexMenu).toHaveFocus();

    await user.keyboard('{ArrowUp}');
    expect(within(alexMenu).getByRole('menuitem', { name: /^delete$/i })).toHaveFocus();

    // Moving focus outside the action menu container dismisses it via focusin.
    const editBtn = within(alexCard).getByRole('button', { name: /edit access/i });
    act(() => {
      editBtn.focus();
    });
    expect(within(alexCard).queryByRole('menu')).not.toBeInTheDocument();
    expect(moreBtn).toHaveAttribute('aria-expanded', 'false');
  });

  it('pins a dirty edited user row above filtered results, preserves edits on Reset/Clear filters, clears clean editors when filtered out, and guards Cancel', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();
    const alexCard = screen.getByRole('article', { name: /user alex\.steward/i });

    // 1. Clean open editor is closed when filtered out, so clearing filters does not re-open it.
    await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
    expect(
      within(alexCard).getByRole('form', { name: /edit access for alex\.steward/i }),
    ).toBeInTheDocument();

    const searchInput = screen.getByLabelText(/search users/i);
    await user.type(searchInput, 'morgan');
    expect(screen.queryByRole('article', { name: /user alex\.steward/i })).not.toBeInTheDocument();
    await user.clear(searchInput);
    const alexCardAfterClear = screen.getByRole('article', { name: /user alex\.steward/i });
    expect(
      within(alexCardAfterClear).queryByRole('form', { name: /edit access for alex\.steward/i }),
    ).not.toBeInTheDocument();

    // 2. Dirty open editor stays pinned above filtered rows across search, status, role, and Reset filters.
    await user.click(within(alexCardAfterClear).getByRole('button', { name: /edit access/i }));
    const editForm = within(alexCardAfterClear).getByRole('form', {
      name: /edit access for alex\.steward/i,
    });
    const displayNameInput = within(editForm).getByLabelText(/display name/i);
    await user.clear(displayNameInput);
    await user.type(displayNameInput, 'Alex Chen (Draft)');
    expect(within(alexCardAfterClear).getByTestId('user-unsaved-changes-badge')).toHaveTextContent(
      'Unsaved changes',
    );

    // Search filter that excludes Alex pins the card above matching rows without losing edits.
    await user.type(searchInput, 'morgan');
    const pinnedCard = screen.getByRole('article', { name: /user alex\.steward/i });
    expect(pinnedCard).toHaveAttribute('data-pinned', 'true');
    expect(within(pinnedCard).getByTestId('pinned-editing-user-banner')).toHaveTextContent(
      /pinned while editing — hidden by current filter/i,
    );
    expect(
      within(pinnedCard).getByRole('form', { name: /edit access for alex\.steward/i }),
    ).toBeInTheDocument();
    expect(within(pinnedCard).getByLabelText(/display name/i)).toHaveValue('Alex Chen (Draft)');
    expect(screen.getByRole('article', { name: /user morgan\.approver/i })).toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/pinned while editing/i);

    // Changing status and role filters to match zero rows keeps the pinned card mounted above EmptyState.
    await user.selectOptions(screen.getByLabelText(/filter by status/i), 'inactive');
    await user.selectOptions(screen.getByLabelText(/filter by role/i), 'viewer');
    expect(
      screen.getByRole('heading', { name: /no user accounts match the current filters/i }),
    ).toBeInTheDocument();
    expect(within(pinnedCard).getByLabelText(/display name/i)).toHaveValue('Alex Chen (Draft)');

    // Clicking Reset filters clears filters while preserving unsaved edits.
    await user.click(screen.getByRole('button', { name: /reset filters/i }));
    expect(searchInput).toHaveValue('');
    expect(screen.getByLabelText(/filter by status/i)).toHaveValue('all');
    expect(screen.getByLabelText(/filter by role/i)).toHaveValue('all');
    expect(pinnedCard).not.toHaveAttribute('data-pinned');
    expect(within(pinnedCard).getByLabelText(/display name/i)).toHaveValue('Alex Chen (Draft)');

    // Filter again and click Clear filter on the pinned banner.
    await user.type(searchInput, 'morgan');
    expect(within(pinnedCard).getByTestId('pinned-editing-user-banner')).toBeInTheDocument();
    await user.click(within(pinnedCard).getByRole('button', { name: /clear filter/i }));
    expect(searchInput).toHaveValue('');
    expect(within(pinnedCard).getByLabelText(/display name/i)).toHaveValue('Alex Chen (Draft)');

    // 3. Clicking Cancel while dirty invokes guardAction and opens UnsavedChangesDialog.
    await user.click(within(pinnedCard).getByRole('button', { name: /^cancel$/i }));
    const stayDialog = await screen.findByRole('dialog', {
      name: /unsaved user access changes/i,
    });
    await user.click(within(stayDialog).getByRole('button', { name: /^stay$/i }));
    expect(within(pinnedCard).getByLabelText(/display name/i)).toHaveValue('Alex Chen (Draft)');

    await user.click(within(pinnedCard).getByRole('button', { name: /^cancel$/i }));
    const discardDialog = await screen.findByRole('dialog', {
      name: /unsaved user access changes/i,
    });
    await user.click(within(discardDialog).getByRole('button', { name: /discard changes/i }));
    expect(
      within(pinnedCard).queryByRole('form', { name: /edit access for alex\.steward/i }),
    ).not.toBeInTheDocument();
  });

  it(
    'reconciles live [' +
      "'roles'" +
      '] refetches in RolePermissionEditor for clean auto-sync, dirty conflicts, and deleted custom roles',
    async () => {
      const user = userEvent.setup();
      const customRole: RoleRecord = {
        id: 'role-custom-live',
        name: 'live_auditor',
        display_name: 'Live Auditor',
        description: 'Initial description',
        built_in: false,
        permissions: ['catalog:read', 'audit:read'],
        user_count: 0,
        created_at: '2026-11-01T09:00:00Z',
        updated_at: '2026-11-01T09:00:00Z',
      };
      const initialState = createInitialMockState();
      let currentRoles: RoleRecord[] = [
        ...initialState.roles.map((r) => ({ ...r, permissions: [...r.permissions] })),
        { ...customRole, permissions: [...customRole.permissions] },
      ];

      server.use(http.get(`${API_BASE}/roles`, () => HttpResponse.json(currentRoles)));

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      render(
        <LiveAnnouncerProvider>
          <QueryClientProvider client={queryClient}>
            <RolesTab permissions={PERMISSION_CATALOG} selectedRoleId={customRole.id} />
          </QueryClientProvider>
        </LiveAnnouncerProvider>,
      );

      const editForm = await screen.findByRole('form', { name: /edit role live_auditor/i });
      const descInput = within(editForm).getByLabelText(/description/i);
      const saveBtn = within(editForm).getByRole('button', { name: /save role permissions/i });
      expect(descInput).toHaveValue('Initial description');
      expect(saveBtn).toBeDisabled();

      // 1. Clean auto-sync: background refetch updates untouched editor silently with zero dirty badge.
      currentRoles = currentRoles.map((r) =>
        r.id === customRole.id
          ? {
              ...r,
              display_name: 'Live Auditor v2',
              description: 'Synced from another admin',
              updated_at: '2026-11-01T10:00:00Z',
            }
          : r,
      );
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['roles'] });
      });

      await waitFor(() => {
        expect(descInput).toHaveValue('Synced from another admin');
      });
      expect(within(editForm).getByLabelText(/display name/i)).toHaveValue('Live Auditor v2');
      expect(saveBtn).toBeDisabled();
      expect(screen.queryByTestId('role-unsaved-changes-badge')).not.toBeInTheDocument();
      expect(screen.queryByTestId('role-conflict-banner')).not.toBeInTheDocument();

      // 2. Dirty conflict: local draft is preserved and conflict banner offers Keep my edits & Reload latest.
      await user.clear(descInput);
      await user.type(descInput, 'My local draft');
      expect(saveBtn).toBeEnabled();

      currentRoles = currentRoles.map((r) =>
        r.id === customRole.id
          ? {
              ...r,
              description: 'Concurrent server edit 1',
              updated_at: '2026-11-01T10:05:00Z',
            }
          : r,
      );
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['roles'] });
      });

      const conflictBanner = await screen.findByTestId('role-conflict-banner');
      expect(conflictBanner).toHaveTextContent(/updated by another admin/i);
      expect(descInput).toHaveValue('My local draft');
      expect(screen.getByTestId('live-announcer')).toHaveTextContent(/updated by another admin/i);

      // Keep my edits rebases baseline and dismisses banner while keeping local draft.
      await user.click(within(conflictBanner).getByRole('button', { name: /keep my edits/i }));
      expect(screen.queryByTestId('role-conflict-banner')).not.toBeInTheDocument();
      expect(descInput).toHaveValue('My local draft');
      expect(saveBtn).toBeEnabled();

      // A subsequent server update re-triggers the conflict banner; Reload latest adopts server values.
      currentRoles = currentRoles.map((r) =>
        r.id === customRole.id
          ? {
              ...r,
              description: 'Concurrent server edit 2',
              updated_at: '2026-11-01T10:10:00Z',
            }
          : r,
      );
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['roles'] });
      });

      const secondConflict = await screen.findByTestId('role-conflict-banner');
      await user.click(within(secondConflict).getByRole('button', { name: /reload latest/i }));
      expect(screen.queryByTestId('role-conflict-banner')).not.toBeInTheDocument();
      expect(descInput).toHaveValue('Concurrent server edit 2');
      expect(saveBtn).toBeDisabled();

      // 3. Deleted custom role while dirty shows explicit notice instead of jumping to roles[0].
      await user.type(descInput, ' + unsaved');
      expect(saveBtn).toBeEnabled();

      currentRoles = currentRoles.filter((r) => r.id !== customRole.id);
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['roles'] });
      });

      const deletedBanner = await screen.findByTestId('role-deleted-banner');
      expect(deletedBanner).toHaveTextContent(/role deleted by another admin/i);
      expect(screen.getByRole('form', { name: /edit role live_auditor/i })).toBeInTheDocument();
      expect(descInput).toHaveValue('Concurrent server edit 2 + unsaved');
      expect(saveBtn).toBeDisabled();

      await user.click(within(deletedBanner).getByRole('button', { name: /return to roles/i }));
      expect(screen.queryByTestId('role-deleted-banner')).not.toBeInTheDocument();
      expect(await screen.findByRole('form', { name: /edit role admin/i })).toBeInTheDocument();
    },
  );

  it(
    'reconciles live [' +
      "'users'" +
      '] refetches in EditUserAccessPanel for clean auto-sync and dirty conflict resolution',
    async () => {
      const user = userEvent.setup();
      const initialState = createInitialMockState();
      let currentUsers: UserProfile[] = initialState.users.map((u) => toProfile(u, initialState));
      const alexId = currentUsers.find((u) => u.username === 'alex.steward')!.id;
      const adminUser = currentUsers.find((u) => u.username === 'casey.admin')!;

      server.use(
        http.get(`${API_BASE}/users`, () => HttpResponse.json(currentUsers)),
        http.get(`${API_BASE}/roles`, () => HttpResponse.json(initialState.roles)),
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      render(
        <LiveAnnouncerProvider>
          <QueryClientProvider client={queryClient}>
            <UsersTab
              currentUserId={adminUser.id}
              callerPermissions={adminUser.permissions}
              permissions={PERMISSION_CATALOG}
            />
          </QueryClientProvider>
        </LiveAnnouncerProvider>,
      );

      const alexCard = await screen.findByRole('article', { name: /user alex\.steward/i });
      await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
      const editForm = within(alexCard).getByRole('form', {
        name: /edit access for alex\.steward/i,
      });
      const displayNameInput = within(editForm).getByLabelText(/display name/i);
      expect(displayNameInput).toHaveValue('Alex Chen');

      // 1. Clean auto-sync updates untouched editor silently with no dirty badge or conflict banner.
      currentUsers = currentUsers.map((u) =>
        u.id === alexId ? { ...u, display_name: 'Alex Chen (Synced)' } : u,
      );
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['users'] });
      });

      await waitFor(() => {
        expect(displayNameInput).toHaveValue('Alex Chen (Synced)');
      });
      expect(screen.queryByTestId('user-unsaved-changes-badge')).not.toBeInTheDocument();
      expect(screen.queryByTestId('user-conflict-banner')).not.toBeInTheDocument();

      // 2. Dirty conflict preserves draft and offers Keep my edits & Reload latest.
      await user.clear(displayNameInput);
      await user.type(displayNameInput, 'Alex Local Draft');
      expect(within(alexCard).getByTestId('user-unsaved-changes-badge')).toHaveTextContent(
        'Unsaved changes',
      );

      currentUsers = currentUsers.map((u) =>
        u.id === alexId ? { ...u, display_name: 'Alex Concurrent Edit 1' } : u,
      );
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['users'] });
      });

      const conflictBanner = await screen.findByTestId('user-conflict-banner');
      expect(conflictBanner).toHaveTextContent(/updated by another admin/i);
      expect(displayNameInput).toHaveValue('Alex Local Draft');

      await user.click(within(conflictBanner).getByRole('button', { name: /keep my edits/i }));
      expect(screen.queryByTestId('user-conflict-banner')).not.toBeInTheDocument();
      expect(displayNameInput).toHaveValue('Alex Local Draft');
      expect(within(alexCard).getByTestId('user-unsaved-changes-badge')).toBeInTheDocument();

      currentUsers = currentUsers.map((u) =>
        u.id === alexId ? { ...u, display_name: 'Alex Concurrent Edit 2' } : u,
      );
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['users'] });
      });

      const secondConflict = await screen.findByTestId('user-conflict-banner');
      await user.click(within(secondConflict).getByRole('button', { name: /reload latest/i }));
      expect(screen.queryByTestId('user-conflict-banner')).not.toBeInTheDocument();
      expect(displayNameInput).toHaveValue('Alex Concurrent Edit 2');
      expect(screen.queryByTestId('user-unsaved-changes-badge')).not.toBeInTheDocument();
    },
  );

  it('restores keyboard focus when removing permission override chips via Enter', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');
    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /create manually/i }));
    const createForm = screen.getByRole('form', { name: /create user/i });
    const permissionSelect = within(createForm).getByLabelText(/override permission/i);
    const addOverrideBtn = within(createForm).getByRole('button', { name: /add override/i });

    await user.selectOptions(permissionSelect, 'audit:read');
    await user.click(addOverrideBtn);
    await user.selectOptions(permissionSelect, 'catalog:read');
    await user.click(addOverrideBtn);

    const removeAudit = within(createForm).getByRole('button', {
      name: /remove override audit:read/i,
    });
    removeAudit.focus();
    await user.keyboard('{Enter}');
    const removeCatalog = within(createForm).getByRole('button', {
      name: /remove override catalog:read/i,
    });
    expect(removeCatalog).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(document.activeElement).not.toBe(document.body);
    expect(permissionSelect).toHaveFocus();
  });

  it('restores focus via restoreFocusTo or #main-content when ConcurrentUpdateBanner unmounts', async () => {
    const user = userEvent.setup();

    function BannerHarness({ withTarget }: { withTarget: boolean }) {
      const [show, setShow] = useState(true);
      const targetRef = useRef<HTMLInputElement | null>(null);
      return (
        <LiveAnnouncerProvider>
          <main id="main-content" tabIndex={-1}>
            <input ref={targetRef} aria-label="Target field" />
            {show && (
              <ConcurrentUpdateBanner
                testId="standalone-conflict-banner"
                message="Another admin updated this record."
                onReloadLatest={() => setShow(false)}
                onKeepEdits={() => setShow(false)}
                restoreFocusTo={withTarget ? targetRef : undefined}
              />
            )}
          </main>
        </LiveAnnouncerProvider>
      );
    }

    // With restoreFocusTo: Reload latest restores focus to targetRef.
    const withRef = render(<BannerHarness withTarget={true} />);
    const reloadBtn = screen.getByRole('button', { name: /reload latest/i });
    reloadBtn.focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByTestId('standalone-conflict-banner')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Target field')).toHaveFocus();
    withRef.unmount();

    // Without restoreFocusTo: Keep my edits falls back to #main-content.
    render(<BannerHarness withTarget={false} />);
    const keepBtn = screen.getByRole('button', { name: /keep my edits/i });
    keepBtn.focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByTestId('standalone-conflict-banner')).not.toBeInTheDocument();
    expect(document.getElementById('main-content')).toHaveFocus();
  });

  it('restores focus on role-conflict-banner, role-deleted-banner, user-conflict-banner, pinned-editing-user-banner, and UsersTab EmptyState reset', async () => {
    const user = userEvent.setup();

    // 1. RolesTab: role-conflict-banner (Keep my edits & Reload latest) and role-deleted-banner (Return to roles).
    const roleState = createInitialMockState();
    const customRole: RoleRecord = {
      id: '00000000-0000-4000-8020-000000000077',
      name: 'focus_auditor',
      display_name: 'Focus Auditor',
      description: 'Initial description',
      built_in: false,
      permissions: ['catalog:read', 'audit:read'],
      user_count: 0,
      created_at: '2026-11-01T10:00:00Z',
      updated_at: '2026-11-01T10:00:00Z',
    };
    let currentRoles: RoleRecord[] = [...roleState.roles, customRole];
    server.use(http.get(`${API_BASE}/roles`, () => HttpResponse.json(currentRoles)));
    const rolesQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const rolesView = render(
      <LiveAnnouncerProvider>
        <QueryClientProvider client={rolesQueryClient}>
          <main id="main-content" tabIndex={-1}>
            <RolesTab permissions={PERMISSION_CATALOG} />
          </main>
        </QueryClientProvider>
      </LiveAnnouncerProvider>,
    );

    await user.click(await screen.findByRole('button', { name: /focus auditor/i }));
    const roleForm = screen.getByRole('form', { name: /edit role focus_auditor/i });
    const roleDisplayInput = within(roleForm).getByLabelText(/display name/i);
    await user.type(roleDisplayInput, ' Draft');

    currentRoles = currentRoles.map((r) =>
      r.id === customRole.id ? { ...r, description: 'Server update 1' } : r,
    );
    await act(async () => {
      await rolesQueryClient.invalidateQueries({ queryKey: ['roles'] });
    });

    const roleConflict1 = await screen.findByTestId('role-conflict-banner');
    const keepRoleBtn = within(roleConflict1).getByRole('button', { name: /keep my edits/i });
    keepRoleBtn.focus();
    await user.keyboard('{Enter}');
    expect(roleDisplayInput).toHaveFocus();

    currentRoles = currentRoles.map((r) =>
      r.id === customRole.id ? { ...r, description: 'Server update 2' } : r,
    );
    await act(async () => {
      await rolesQueryClient.invalidateQueries({ queryKey: ['roles'] });
    });

    const roleConflict2 = await screen.findByTestId('role-conflict-banner');
    const reloadRoleBtn = within(roleConflict2).getByRole('button', { name: /reload latest/i });
    reloadRoleBtn.focus();
    await user.keyboard('{Enter}');
    expect(roleDisplayInput).toHaveFocus();

    // Deleted role banner Return to roles restores focus to the Roles heading.
    await user.type(roleDisplayInput, ' unsaved');
    currentRoles = currentRoles.filter((r) => r.id !== customRole.id);
    await act(async () => {
      await rolesQueryClient.invalidateQueries({ queryKey: ['roles'] });
    });
    const deletedBanner = await screen.findByTestId('role-deleted-banner');
    const returnBtn = within(deletedBanner).getByRole('button', { name: /return to roles/i });
    returnBtn.focus();
    await user.keyboard('{Enter}');
    expect(
      screen.getByRole('heading', { name: /role definitions & permission matrix/i }),
    ).toHaveFocus();
    rolesView.unmount();

    // 2. UsersTab: user-conflict-banner, pinned-editing-user-banner Clear filter, and EmptyState Reset filters.
    const userState = createInitialMockState();
    let currentUsers: UserProfile[] = userState.users.map((u) => toProfile(u, userState));
    const alexId = currentUsers.find((u) => u.username === 'alex.steward')!.id;
    const adminUser = currentUsers.find((u) => u.username === 'casey.admin')!;
    server.use(
      http.get(`${API_BASE}/users`, () => HttpResponse.json(currentUsers)),
      http.get(`${API_BASE}/roles`, () => HttpResponse.json(userState.roles)),
    );
    const usersQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <LiveAnnouncerProvider>
        <QueryClientProvider client={usersQueryClient}>
          <main id="main-content" tabIndex={-1}>
            <UsersTab
              currentUserId={adminUser.id}
              callerPermissions={adminUser.permissions}
              permissions={PERMISSION_CATALOG}
            />
          </main>
        </QueryClientProvider>
      </LiveAnnouncerProvider>,
    );

    const alexCard = await screen.findByRole('article', { name: /user alex\.steward/i });
    await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
    const userEditForm = within(alexCard).getByRole('form', {
      name: /edit access for alex\.steward/i,
    });
    const userDisplayInput = within(userEditForm).getByLabelText(/display name/i);
    await user.type(userDisplayInput, ' Local');

    // Trigger user-conflict-banner and resolve with Keep my edits.
    currentUsers = currentUsers.map((u) =>
      u.id === alexId ? { ...u, display_name: 'Alex Concurrent' } : u,
    );
    await act(async () => {
      await usersQueryClient.invalidateQueries({ queryKey: ['users'] });
    });
    const userConflict = await screen.findByTestId('user-conflict-banner');
    const keepUserBtn = within(userConflict).getByRole('button', { name: /keep my edits/i });
    keepUserBtn.focus();
    await user.keyboard('{Enter}');
    expect(userDisplayInput).toHaveFocus();

    // Filter out the dirty edited user to show pinned-editing-user-banner, then activate Clear filter.
    const searchInput = screen.getByRole('searchbox', { name: /search users/i });
    await user.type(searchInput, 'casey');
    const pinnedBanner = await screen.findByTestId('pinned-editing-user-banner');
    const clearFilterBtn = within(pinnedBanner).getByRole('button', { name: /clear filter/i });
    clearFilterBtn.focus();
    await user.keyboard('{Enter}');
    expect(searchInput).toHaveFocus();

    // Close the editor and filter to zero matches to show EmptyState Reset filters.
    await user.click(within(alexCard).getByRole('button', { name: /close editor/i }));
    const discardDialog = screen.queryByRole('dialog');
    if (discardDialog) {
      await user.click(within(discardDialog).getByRole('button', { name: /discard/i }));
    }
    await user.type(searchInput, 'no-such-user-xyz');
    const resetFiltersBtn = screen.getByRole('button', { name: /reset filters/i });
    resetFiltersBtn.focus();
    await user.keyboard('{Enter}');
    expect(searchInput).toHaveFocus();
  });

  it('preserves dirty edits on concurrent user deletion, closes clean editors with a status notice, and skips the banner on self-deletion', async () => {
    const user = userEvent.setup();
    const initialState = createInitialMockState();
    let currentUsers: UserProfile[] = initialState.users.map((u) => toProfile(u, initialState));
    const alexUser = currentUsers.find((u) => u.username === 'alex.steward')!;
    const patUser = currentUsers.find((u) => u.username === 'pat.viewer')!;
    const morganUser = currentUsers.find((u) => u.username === 'morgan.approver')!;
    const adminUser = currentUsers.find((u) => u.username === 'casey.admin')!;

    server.use(
      http.get(`${API_BASE}/users`, () => HttpResponse.json(currentUsers)),
      http.get(`${API_BASE}/roles`, () => HttpResponse.json(initialState.roles)),
      http.delete(`${API_BASE}/users/:userId`, ({ params }) => {
        currentUsers = currentUsers.filter((u) => u.id !== params.userId);
        return HttpResponse.json({ deleted: true });
      }),
    );

    const dirtyGuardCalls: Array<{ canSave?: boolean; saveDisabledReason?: string } | null> = [];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <main id="main-content" tabIndex={-1}>
            <UsersTab
              currentUserId={adminUser.id}
              callerPermissions={adminUser.permissions}
              permissions={PERMISSION_CATALOG}
              onRegisterDirtyGuard={(guard) => {
                dirtyGuardCalls.push(
                  guard
                    ? { canSave: guard.canSave, saveDisabledReason: guard.saveDisabledReason }
                    : null,
                );
              }}
            />
          </main>
        </QueryClientProvider>
      </LiveAnnouncerProvider>,
    );

    // 1. Dirty concurrent deletion preserves unsaved draft with amber banner, live announcement,
    //    disabled save button, cleared dirty guard, locked inputs, and focus restore on Return to users.
    const alexCard = await screen.findByRole('article', { name: /user alex\.steward/i });
    await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
    const editForm = within(alexCard).getByRole('form', {
      name: /edit access for alex\.steward/i,
    });
    const displayNameInput = within(editForm).getByLabelText(/display name/i);
    await user.clear(displayNameInput);
    await user.type(displayNameInput, 'Alex Local Draft');
    // Trigger an override and high-risk confirmation banner so we can verify both lock on deletion.
    await user.selectOptions(within(editForm).getByLabelText(/edit override effect/i), 'grant');
    await user.click(within(editForm).getByRole('button', { name: /apply override/i }));
    await user.click(within(editForm).getByLabelText(/^approver$/i));
    expect(within(alexCard).getByTestId('user-unsaved-changes-badge')).toBeInTheDocument();

    currentUsers = currentUsers.filter((u) => u.id !== alexUser.id);
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['users'] });
    });

    const deletedBanner = await screen.findByTestId('user-deleted-banner');
    expect(deletedBanner).toHaveTextContent(/user deleted by another admin/i);
    expect(deletedBanner).toHaveTextContent(/alex chen/i);
    expect(screen.queryByTestId('pinned-editing-user-banner')).not.toBeInTheDocument();
    expect(displayNameInput).toHaveValue('Alex Local Draft');
    expect(displayNameInput).toHaveAttribute('readonly');
    expect(displayNameInput).toBeEnabled();
    await user.type(displayNameInput, 'X');
    expect(displayNameInput).toHaveValue('Alex Local Draft');
    expect(within(editForm).getByLabelText(/^data steward$/i)).toBeDisabled();
    expect(within(editForm).getByLabelText(/^viewer$/i)).toBeDisabled();
    expect(within(editForm).getByLabelText(/^approver$/i)).toBeDisabled();
    expect(within(editForm).getByLabelText(/edit override permission/i)).toBeDisabled();
    expect(within(editForm).getByLabelText(/edit override effect/i)).toBeDisabled();
    expect(within(editForm).getByLabelText(/edit override reason/i)).toBeDisabled();
    expect(within(editForm).getByRole('button', { name: /apply override/i })).toBeDisabled();
    expect(
      within(editForm).getByRole('button', { name: /remove audit:read override/i }),
    ).toBeDisabled();
    expect(
      within(editForm).getByLabelText(/i confirm granting elevated high-risk permissions/i),
    ).toBeDisabled();
    expect(within(editForm).getByRole('button', { name: /save user access/i })).toBeDisabled();
    expect(
      within(alexCard).queryByRole('button', { name: /more actions/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /user deleted by another admin/i,
    );

    expect(dirtyGuardCalls.at(-1)).toBeNull();

    const returnBtn = within(deletedBanner).getByRole('button', { name: /return to users/i });
    returnBtn.focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByTestId('user-deleted-banner')).not.toBeInTheDocument();
    expect(screen.queryByRole('article', { name: /user alex\.steward/i })).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: /search users/i })).toHaveFocus();
    expect(dirtyGuardCalls.at(-1)).toBeNull();

    // 2. Clean concurrent deletion closes the editor, displays a status notice, and announces it.
    const patCard = screen.getByRole('article', { name: /user pat\.viewer/i });
    await user.click(within(patCard).getByRole('button', { name: /edit access/i }));
    expect(
      within(patCard).getByRole('form', { name: /edit access for pat\.viewer/i }),
    ).toBeInTheDocument();

    currentUsers = currentUsers.filter((u) => u.id !== patUser.id);
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['users'] });
    });

    await waitFor(() => {
      expect(screen.queryByRole('article', { name: /user pat\.viewer/i })).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('user-deleted-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('users-status-region')).toHaveTextContent(
      /pat\.viewer.*deleted by another administrator/i,
    );
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /pat\.viewer.*deleted by another administrator/i,
    );

    // 3. Self-deletion closes cleanly with standard deleted feedback and no concurrent-deletion banner.
    const morganCard = screen.getByRole('article', { name: /user morgan\.approver/i });
    const morganMenu = await openMoreMenu(user, morganCard);
    await user.click(within(morganMenu).getByRole('menuitem', { name: /^delete$/i }));
    await user.click(within(morganCard).getByRole('button', { name: /confirm delete/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('article', { name: /user morgan\.approver/i }),
      ).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('user-deleted-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('users-status-region')).toHaveTextContent(
      /deleted user morgan\.approver\./i,
    );
    expect(morganUser.username).toBe('morgan.approver');
  });

  it.each([
    {
      path: 'Return to users',
      dismiss: async (
        user: ReturnType<typeof userEvent.setup>,
        card: HTMLElement,
        banner: HTMLElement,
      ) => {
        const returnBtn = within(banner).getByRole('button', { name: /return to users/i });
        returnBtn.focus();
        await user.keyboard('{Enter}');
        expect(card).not.toBeInTheDocument();
      },
    },
    {
      path: 'Close editor',
      dismiss: async (user: ReturnType<typeof userEvent.setup>, card: HTMLElement) => {
        const closeBtn = within(card).getByRole('button', { name: /close editor/i });
        closeBtn.focus();
        await user.keyboard('{Enter}');
      },
    },
    {
      path: 'Escape',
      dismiss: async (user: ReturnType<typeof userEvent.setup>, card: HTMLElement) => {
        const displayNameInput = within(card).getByLabelText(/display name/i);
        displayNameInput.focus();
        await user.keyboard('{Escape}');
      },
    },
    {
      path: 'Cancel',
      dismiss: async (user: ReturnType<typeof userEvent.setup>, card: HTMLElement) => {
        const cancelBtn = within(card).getByRole('button', { name: /^cancel$/i });
        cancelBtn.focus();
        await user.keyboard('{Enter}');
      },
    },
  ])(
    'restores focus to Search users when dismissing a deleted user card via $path',
    async ({ dismiss }) => {
      const user = userEvent.setup();
      const initialState = createInitialMockState();
      let currentUsers: UserProfile[] = initialState.users.map((u) => toProfile(u, initialState));
      const alexUser = currentUsers.find((u) => u.username === 'alex.steward')!;
      const adminUser = currentUsers.find((u) => u.username === 'casey.admin')!;

      server.use(
        http.get(`${API_BASE}/users`, () => HttpResponse.json(currentUsers)),
        http.get(`${API_BASE}/roles`, () => HttpResponse.json(initialState.roles)),
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      render(
        <LiveAnnouncerProvider>
          <QueryClientProvider client={queryClient}>
            <main id="main-content" tabIndex={-1}>
              <UsersTab
                currentUserId={adminUser.id}
                callerPermissions={adminUser.permissions}
                permissions={PERMISSION_CATALOG}
              />
            </main>
          </QueryClientProvider>
        </LiveAnnouncerProvider>,
      );

      const alexCard = await screen.findByRole('article', { name: /user alex\.steward/i });
      await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
      const displayNameInput = within(alexCard).getByLabelText(/display name/i);
      await user.clear(displayNameInput);
      await user.type(displayNameInput, 'Alex Local Draft');

      currentUsers = currentUsers.filter((u) => u.id !== alexUser.id);
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['users'] });
      });

      const deletedBanner = await screen.findByTestId('user-deleted-banner');
      await dismiss(user, alexCard, deletedBanner);

      expect(screen.queryByTestId('user-deleted-banner')).not.toBeInTheDocument();
      expect(
        screen.queryByRole('article', { name: /user alex\.steward/i }),
      ).not.toBeInTheDocument();
      expect(screen.getByRole('searchbox', { name: /search users/i })).toHaveFocus();
    },
  );

  it('disables role filter, guards CreateUserForm and EditUserAccessPanel previews on rolesQuery failure, and recovers on retry', async () => {
    const user = userEvent.setup();
    const initialState = createInitialMockState();
    const currentUsers: UserProfile[] = initialState.users.map((u) => toProfile(u, initialState));
    const adminUser = currentUsers.find((u) => u.username === 'casey.admin')!;
    let failRoles = true;

    server.use(
      http.get(`${API_BASE}/users`, () => HttpResponse.json(currentUsers)),
      http.get(`${API_BASE}/roles`, () => {
        if (failRoles) {
          return HttpResponse.json({ error: 'Roles service unavailable' }, { status: 500 });
        }
        return HttpResponse.json(initialState.roles);
      }),
    );

    const dirtyGuardCalls: Array<{ canSave?: boolean; saveDisabledReason?: string } | null> = [];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <UsersTab
            currentUserId={adminUser.id}
            callerPermissions={adminUser.permissions}
            permissions={PERMISSION_CATALOG}
            onRegisterDirtyGuard={(guard) => {
              dirtyGuardCalls.push(
                guard
                  ? { canSave: guard.canSave, saveDisabledReason: guard.saveDisabledReason }
                  : null,
              );
            }}
          />
        </QueryClientProvider>
      </LiveAnnouncerProvider>,
    );

    const alexCard = await screen.findByRole('article', { name: /user alex\.steward/i });

    // Role filter is disabled while roles fail to load.
    const roleFilter = screen.getByLabelText(/filter by role/i);
    await waitFor(() => {
      expect(roleFilter).toBeDisabled();
    });
    expect(roleFilter).toHaveTextContent(/roles unavailable/i);

    // CreateUserForm shows inline role error with Retry and disables Create user.
    await user.click(screen.getByRole('button', { name: /create manually/i }));
    const createForm = screen.getByRole('form', { name: /create user/i });
    const createRolesError = within(createForm).getByTestId('create-user-roles-error-banner');
    expect(createRolesError).toHaveTextContent(/roles could not be loaded/i);
    expect(within(createForm).getByRole('button', { name: /^create user$/i })).toBeDisabled();

    // EditUserAccessPanel shows inline role error, replaces preview with unavailable notice,
    // disables Save user access, and reports saveDisabledReason in the dirty guard.
    await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
    const editForm = within(alexCard).getByRole('form', {
      name: /edit access for alex\.steward/i,
    });
    const editRolesError = within(editForm).getByTestId('edit-user-roles-error-banner');
    expect(editRolesError).toHaveTextContent(/roles could not be loaded/i);
    expect(within(editForm).getByTestId('effective-permissions-unavailable')).toHaveTextContent(
      /effective permissions preview is unavailable until roles load/i,
    );
    expect(within(editForm).queryByText(/0 granted/i)).not.toBeInTheDocument();
    expect(within(editForm).getByRole('button', { name: /save user access/i })).toBeDisabled();

    const displayNameInput = within(editForm).getByLabelText(/display name/i);
    await user.type(displayNameInput, ' (Edited)');
    expect(dirtyGuardCalls.at(-1)?.canSave).toBe(false);
    expect(dirtyGuardCalls.at(-1)?.saveDisabledReason).toMatch(/roles failed to load/i);

    // Recovering via Retry clears errors, re-enables filter/buttons, and recomputes preview + high-risk checks.
    failRoles = false;
    await user.click(within(editRolesError).getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(roleFilter).toBeEnabled();
    });
    expect(roleFilter).toHaveTextContent(/all roles/i);
    expect(
      within(createForm).queryByTestId('create-user-roles-error-banner'),
    ).not.toBeInTheDocument();
    expect(within(createForm).getByRole('button', { name: /^create user$/i })).toBeEnabled();

    expect(within(editForm).queryByTestId('edit-user-roles-error-banner')).not.toBeInTheDocument();
    expect(
      within(editForm).queryByTestId('effective-permissions-unavailable'),
    ).not.toBeInTheDocument();
    expect(within(editForm).getByTestId('effective-permissions-preview')).toHaveTextContent(
      /effective permissions preview \(\d+ granted\)/i,
    );
    expect(within(editForm).getByRole('button', { name: /save user access/i })).toBeEnabled();
    expect(dirtyGuardCalls.at(-1)?.canSave).toBe(true);

    // Selecting Approver after recovery accurately computes newlyGrantedHighRisk.
    await user.click(within(editForm).getByLabelText(/^approver$/i));
    expect(within(editForm).getByText(/new high-risk permissions/i)).toBeInTheDocument();
  });

  it('dismisses deleted-user editors directly via Close editor and Cancel without triggering guardAction and restores focus', async () => {
    const user = userEvent.setup();
    const initialState = createInitialMockState();
    let currentUsers: UserProfile[] = initialState.users.map((u) => toProfile(u, initialState));
    const adminUser = currentUsers.find((u) => u.username === 'casey.admin')!;
    const alexUser = currentUsers.find((u) => u.username === 'alex.steward')!;
    const patUser = currentUsers.find((u) => u.username === 'pat.viewer')!;

    server.use(
      http.get(`${API_BASE}/users`, () => HttpResponse.json(currentUsers)),
      http.get(`${API_BASE}/roles`, () => HttpResponse.json(initialState.roles)),
    );

    const requestNavigation = vi.fn((action: () => void) => {
      action();
      return true;
    });
    const dirtyGuardCalls: Array<unknown> = [];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <main id="main-content" tabIndex={-1}>
            <UsersTab
              currentUserId={adminUser.id}
              callerPermissions={adminUser.permissions}
              permissions={PERMISSION_CATALOG}
              onRegisterDirtyGuard={(guard) => dirtyGuardCalls.push(guard)}
              onRequestNavigation={requestNavigation}
            />
          </main>
        </QueryClientProvider>
      </LiveAnnouncerProvider>,
    );

    // 1. Dismiss deleted user via Close editor without calling onRequestNavigation.
    const alexCard = await screen.findByRole('article', { name: /user alex\.steward/i });
    await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
    const alexForm = within(alexCard).getByRole('form', {
      name: /edit access for alex\.steward/i,
    });
    const alexDisplayName = within(alexForm).getByLabelText(/display name/i);
    await user.type(alexDisplayName, ' Draft');

    currentUsers = currentUsers.filter((u) => u.id !== alexUser.id);
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['users'] });
    });

    await screen.findByTestId('user-deleted-banner');
    expect(dirtyGuardCalls.at(-1)).toBeNull();
    requestNavigation.mockClear();

    const closeEditorBtn = within(alexCard).getByRole('button', { name: /close editor/i });
    await user.click(closeEditorBtn);
    expect(requestNavigation).not.toHaveBeenCalled();
    expect(screen.queryByRole('article', { name: /user alex\.steward/i })).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: /search users/i })).toHaveFocus();

    // 2. Dismiss deleted user via Cancel without calling onRequestNavigation.
    const patCard = screen.getByRole('article', { name: /user pat\.viewer/i });
    await user.click(within(patCard).getByRole('button', { name: /edit access/i }));
    const patForm = within(patCard).getByRole('form', {
      name: /edit access for pat\.viewer/i,
    });
    const patDisplayName = within(patForm).getByLabelText(/display name/i);
    await user.type(patDisplayName, ' Draft');

    currentUsers = currentUsers.filter((u) => u.id !== patUser.id);
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['users'] });
    });

    await screen.findByTestId('user-deleted-banner');
    expect(dirtyGuardCalls.at(-1)).toBeNull();
    requestNavigation.mockClear();

    const cancelBtn = within(patForm).getByRole('button', { name: /^cancel$/i });
    await user.click(cancelBtn);
    expect(requestNavigation).not.toHaveBeenCalled();
    expect(screen.queryByRole('article', { name: /user pat\.viewer/i })).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: /search users/i })).toHaveFocus();
  });

  it('syncs user filtering on mid-session role load failure with inline Retry and Clear filter recovery controls', async () => {
    const user = userEvent.setup();
    const initialState = createInitialMockState();
    const currentUsers: UserProfile[] = initialState.users.map((u) => toProfile(u, initialState));
    let currentRoles = [...initialState.roles];
    const adminUser = currentUsers.find((u) => u.username === 'casey.admin')!;
    let failRoles = false;

    server.use(
      http.get(`${API_BASE}/users`, () => HttpResponse.json(currentUsers)),
      http.get(`${API_BASE}/roles`, () => {
        if (failRoles) {
          return HttpResponse.json({ error: 'Roles service unavailable' }, { status: 500 });
        }
        return HttpResponse.json(currentRoles);
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <main id="main-content" tabIndex={-1}>
            <UsersTab
              currentUserId={adminUser.id}
              callerPermissions={adminUser.permissions}
              permissions={PERMISSION_CATALOG}
            />
          </main>
        </QueryClientProvider>
      </LiveAnnouncerProvider>,
    );

    await screen.findByRole('article', { name: /user alex\.steward/i });
    const roleFilter = screen.getByLabelText(/filter by role/i);
    await waitFor(() => {
      expect(roleFilter).toBeEnabled();
    });

    // Select Data Steward role filter — only alex.steward should be visible.
    await user.selectOptions(roleFilter, 'data_steward');
    expect(screen.getByRole('article', { name: /user alex\.steward/i })).toBeInTheDocument();
    expect(screen.queryByRole('article', { name: /user pat\.viewer/i })).not.toBeInTheDocument();

    // Mid-session roles failure: directory becomes unfiltered and inline recovery controls appear.
    failRoles = true;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['roles'] });
    });

    const inlineControls = await screen.findByTestId('role-filter-error-controls');
    expect(roleFilter).toBeDisabled();
    expect(roleFilter).toHaveValue('all');
    expect(inlineControls).toHaveTextContent(/role filter paused/i);
    expect(within(inlineControls).getByRole('button', { name: /retry/i })).toBeInTheDocument();
    expect(
      within(inlineControls).getByRole('button', { name: /clear filter/i }),
    ).toBeInTheDocument();
    // Non-matching accounts are visible again while role filtering is paused.
    expect(screen.getByRole('article', { name: /user pat\.viewer/i })).toBeInTheDocument();
    expect(screen.getByRole('article', { name: /user casey\.admin/i })).toBeInTheDocument();

    // Clicking Retry restores the preserved Data Steward filter when that role still exists.
    failRoles = false;
    await user.click(within(inlineControls).getByRole('button', { name: /retry/i }));
    await waitFor(() => {
      expect(roleFilter).toBeEnabled();
    });
    expect(roleFilter).toHaveValue('data_steward');
    expect(screen.queryByTestId('role-filter-error-controls')).not.toBeInTheDocument();
    expect(screen.getByRole('article', { name: /user alex\.steward/i })).toBeInTheDocument();
    expect(screen.queryByRole('article', { name: /user pat\.viewer/i })).not.toBeInTheDocument();

    // Trigger another mid-session failure and verify Clear filter resets filter & restores focus.
    failRoles = true;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['roles'] });
    });
    const inlineControls2 = await screen.findByTestId('role-filter-error-controls');
    const clearFilterBtn = within(inlineControls2).getByRole('button', { name: /clear filter/i });
    clearFilterBtn.focus();
    await user.click(clearFilterBtn);
    expect(
      within(inlineControls2).queryByRole('button', { name: /clear filter/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: /search users/i })).toHaveFocus();

    // Recovering after Clear filter stays on All roles.
    failRoles = false;
    await user.click(within(inlineControls2).getByRole('button', { name: /retry/i }));
    await waitFor(() => {
      expect(roleFilter).toBeEnabled();
    });
    expect(roleFilter).toHaveValue('all');
    expect(screen.getByRole('article', { name: /user pat\.viewer/i })).toBeInTheDocument();

    // If a preserved role no longer exists in the reloaded catalog, reset to All roles on Retry.
    await user.selectOptions(roleFilter, 'data_steward');
    failRoles = true;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['roles'] });
    });
    const inlineControls3 = await screen.findByTestId('role-filter-error-controls');
    currentRoles = initialState.roles.filter((r) => r.name !== 'data_steward');
    failRoles = false;
    await user.click(within(inlineControls3).getByRole('button', { name: /retry/i }));
    await waitFor(() => {
      expect(roleFilter).toBeEnabled();
    });
    expect(roleFilter).toHaveValue('all');
    expect(screen.getByRole('article', { name: /user pat\.viewer/i })).toBeInTheDocument();
  });

  it('shows expired invitations sorted after pending rows, hides redeemed/revoked, keeps card visible when only expired exist, and allows resending expired invitations', async () => {
    const user = userEvent.setup();
    const now = Date.now();
    const makeInvitation = (overrides: Partial<UserInvitation>): UserInvitation => ({
      id: 'inv-default',
      email: 'user@acme.io',
      display_name: 'Default User',
      username: 'default.user',
      roles: ['viewer'],
      permission_overrides: [],
      status: 'pending',
      delivery_status: 'email_sent',
      delivery_error: null,
      invited_by_user_id: 'u-admin',
      invited_by_username: 'casey.admin',
      created_at: new Date(now - 75 * 3600 * 1000).toISOString(),
      expires_at: new Date(now + 24 * 3600 * 1000).toISOString(),
      redeemed_at: null,
      revoked_at: null,
      last_sent_at: null,
      ...overrides,
    });

    let currentInvitations: UserInvitation[] = [
      makeInvitation({
        id: 'inv-expired-1',
        email: 'priya@acme.io',
        display_name: 'Priya Nair',
        username: 'priya.nair',
        status: 'expired',
        expires_at: new Date(now - 2 * 3600 * 1000).toISOString(),
      }),
      makeInvitation({
        id: 'inv-redeemed-1',
        email: 'redeemed@acme.io',
        display_name: 'Redeemed User',
        username: 'redeemed.user',
        status: 'redeemed',
      }),
      makeInvitation({
        id: 'inv-revoked-1',
        email: 'revoked@acme.io',
        display_name: 'Revoked User',
        username: 'revoked.user',
        status: 'revoked',
      }),
      makeInvitation({
        id: 'inv-pending-1',
        email: 'elena@acme.io',
        display_name: 'Elena Rostova',
        username: 'elena.rostova',
        status: 'pending',
        expires_at: new Date(now + 71 * 3600 * 1000).toISOString(),
      }),
    ];

    server.use(
      http.get(`${API_BASE}/users/invitations`, () =>
        HttpResponse.json({
          invitations: currentInvitations,
          smtp_configured: true,
        }),
      ),
      http.post(`${API_BASE}/users/invitations/:id/resend`, ({ params }) => {
        const target = currentInvitations.find((inv) => inv.id === params.id);
        if (!target) return HttpResponse.json({ error: 'Not found' }, { status: 404 });
        const refreshed: UserInvitation = {
          ...target,
          status: 'pending',
          expires_at: new Date(Date.now() + 72 * 3600 * 1000).toISOString(),
          delivery_status: 'email_sent',
        };
        currentInvitations = currentInvitations.map((inv) =>
          inv.id === refreshed.id ? refreshed : inv,
        );
        return HttpResponse.json({
          invitation: refreshed,
          invite_path: `/invite/unbak_inv_refreshed_${refreshed.id}`,
          smtp_configured: true,
        });
      }),
    );

    const firstRender = renderAppAs('casey.admin', 'users');

    const section = await screen.findByRole('region', { name: /^invitations$/i });
    expect(within(section).getByText('1 pending · 1 expired')).toBeInTheDocument();

    // Redeemed and revoked stay hidden; pending sorts before expired.
    expect(within(section).queryByText('Redeemed User')).not.toBeInTheDocument();
    expect(within(section).queryByText('Revoked User')).not.toBeInTheDocument();
    const rows = within(section).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAccessibleName(/pending invitation for elena@acme\.io/i);
    expect(rows[1]).toHaveAccessibleName(/expired invitation for priya@acme\.io/i);

    // Expired row shows Expired badge, hides Copy link, and keeps Resend active.
    expect(within(rows[1]!).getAllByText('Expired').length).toBeGreaterThanOrEqual(1);
    expect(within(rows[1]!).queryByRole('button', { name: /copy link/i })).not.toBeInTheDocument();
    const resendBtn = within(rows[1]!).getByRole('button', { name: /resend/i });
    expect(resendBtn).toBeEnabled();

    // Resending the expired invitation rotates it back to pending.
    await user.click(resendBtn);
    expect(
      await screen.findByText(/resent invitation email to priya@acme\.io/i),
    ).toBeInTheDocument();
    expect(
      screen.getByDisplayValue(/\/invite\/unbak_inv_refreshed_inv-expired-1/i),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(within(section).getByText('2 pending')).toBeInTheDocument();
    });

    // When only expired invitations exist, the card remains visible.
    firstRender.unmount();
    currentInvitations = [
      makeInvitation({
        id: 'inv-expired-only',
        email: 'only.expired@acme.io',
        display_name: 'Only Expired',
        username: 'only.expired',
        status: 'expired',
        expires_at: new Date(now - 3600 * 1000).toISOString(),
      }),
    ];
    renderAppAs('casey.admin', 'users');
    const expiredOnlySection = await screen.findByRole('region', { name: /^invitations$/i });
    expect(within(expiredOnlySection).getByText('1 expired')).toBeInTheDocument();
    expect(within(expiredOnlySection).getByText('Only Expired')).toBeInTheDocument();
  });

  it('shows role load error with retry and validates usernames against server rules in InviteUserForm', async () => {
    const user = userEvent.setup();
    const initialState = createInitialMockState();
    let failRoles = true;

    server.use(
      http.get(`${API_BASE}/roles`, () => {
        if (failRoles) {
          return HttpResponse.json({ error: 'Roles service unavailable' }, { status: 500 });
        }
        return HttpResponse.json(initialState.roles);
      }),
    );

    renderAppAs('casey.admin', 'users');
    await screen.findByText('Casey Morales');

    await user.click(screen.getByRole('button', { name: /^invite user$/i }));
    const inviteForm = screen.getByRole('form', { name: /invite user/i });

    // Role load error renders QueryErrorBanner and blocks submission.
    const rolesErrorBanner = await within(inviteForm).findByTestId(
      'invite-user-roles-error-banner',
    );
    expect(rolesErrorBanner).toHaveTextContent(/roles could not be loaded/i);
    const submitBtn = within(inviteForm).getByRole('button', { name: /send invitation/i });
    expect(submitBtn).toBeDisabled();

    // Retry recovers the role checkboxes and enables submission.
    failRoles = false;
    await user.click(within(rolesErrorBanner).getByRole('button', { name: /retry/i }));
    await waitFor(() => {
      expect(submitBtn).toBeEnabled();
    });
    expect(
      within(inviteForm).queryByTestId('invite-user-roles-error-banner'),
    ).not.toBeInTheDocument();

    // Fill valid email & display name, then test username validation rules.
    await user.type(within(inviteForm).getByLabelText(/email/i), 'alex@acme.io');
    await user.type(within(inviteForm).getByLabelText(/display name/i), 'Alex Tester');
    const usernameInput = within(inviteForm).getByLabelText(/username/i);

    // Too short (1 character).
    await user.clear(usernameInput);
    await user.type(usernameInput, 'a');
    await user.click(submitBtn);
    expect(
      await within(inviteForm).findByText(/username must be between 2 and 64 characters/i),
    ).toBeInTheDocument();

    // Invalid characters (space / !).
    await user.clear(usernameInput);
    await user.type(usernameInput, 'bad user!');
    await user.click(submitBtn);
    expect(
      await within(inviteForm).findByText(/username may only contain ascii letters/i),
    ).toBeInTheDocument();

    // Too long (> 64 characters).
    await user.clear(usernameInput);
    await user.type(usernameInput, 'a'.repeat(65));
    await user.click(submitBtn);
    expect(
      await within(inviteForm).findByText(/username must be between 2 and 64 characters/i),
    ).toBeInTheDocument();
  });

  it('exposes full selectable activation URL and shows inline clipboard fallback notice when clipboard rejects or is undefined', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const section = await screen.findByRole('region', { name: /^invitations$/i });
    const elenaRow = within(section).getByText('Elena Rostova').closest('li')!;

    // Trigger resend to surface the one-time activation link banner.
    await user.click(within(elenaRow).getByRole('button', { name: /resend/i }));
    const banner = await screen.findByTestId('fresh-invite-link-banner');
    const linkInput = within(banner).getByRole<HTMLInputElement>('textbox', {
      name: /one-time activation link/i,
    });
    expect(linkInput).toHaveAttribute('readonly');
    expect(linkInput.value).toMatch(/^http.*\/invite\/unbak_inv_/);

    // Case 1: navigator.clipboard.writeText rejects.
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn().mockRejectedValue(new Error('Clipboard permission denied')),
      },
    });
    try {
      await user.click(within(banner).getByRole('button', { name: /copy link/i }));
      const alert = await within(banner).findByRole('alert');
      expect(alert).toHaveTextContent(/clipboard blocked\. select and copy the link above\./i);

      // Case 2: navigator.clipboard is undefined (non-HTTPS context).
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: undefined,
      });
      await user.click(within(banner).getByRole('button', { name: /copy link/i }));
      expect(within(banner).getByRole('alert')).toHaveTextContent(
        /clipboard blocked\. select and copy the link above\./i,
      );
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: undefined,
        });
      }
    }
  });

  it('requires inline revoke confirmation and isolates per-row busy locks during concurrent invitation actions', async () => {
    const user = userEvent.setup();

    let resendElenaCalls = 0;
    let resolveResendElena!: () => void;
    let resolveRevokeMarcus!: () => void;

    const initialState = createInitialMockState();
    const initialInvitations = initialState.invitations.map((inv) => ({
      id: inv.id,
      email: inv.email,
      display_name: inv.display_name,
      username: inv.username,
      roles: [...inv.roles],
      permission_overrides: [],
      status: inv.status,
      delivery_status: inv.delivery_status,
      delivery_error: inv.delivery_error,
      invited_by_user_id: inv.invited_by,
      invited_by_username: inv.invited_by_username,
      created_at: inv.created_at,
      expires_at: inv.expires_at,
      redeemed_at: inv.redeemed_at,
      revoked_at: inv.revoked_at,
      last_sent_at: inv.last_sent_at,
    }));
    const elenaId = initialInvitations[0]!.id;
    const marcusId = initialInvitations[1]!.id;
    let currentInvitations = [...initialInvitations];

    server.use(
      http.get(`${API_BASE}/users/invitations`, () =>
        HttpResponse.json({
          invitations: currentInvitations,
          smtp_configured: true,
        }),
      ),
      http.post(`${API_BASE}/users/invitations/${elenaId}/resend`, async () => {
        resendElenaCalls += 1;
        await new Promise<void>((resolve) => {
          resolveResendElena = resolve;
        });
        return HttpResponse.json({
          invitation: currentInvitations[0],
          invite_path: '/invite/unbak_inv_elena_rotated',
          smtp_configured: true,
        });
      }),
      http.post(`${API_BASE}/users/invitations/${marcusId}/revoke`, async () => {
        await new Promise<void>((resolve) => {
          resolveRevokeMarcus = resolve;
        });
        const revoked = { ...currentInvitations[1]!, status: 'revoked' as const };
        currentInvitations = currentInvitations.map((inv) => (inv.id === marcusId ? revoked : inv));
        return HttpResponse.json({ invitation: revoked });
      }),
    );

    renderAppAs('casey.admin', 'users');

    const section = await screen.findByRole('region', { name: /^invitations$/i });
    const elenaRow = within(section).getByText('Elena Rostova').closest('li')!;
    const marcusRow = within(section).getByText('Marcus Chen').closest('li')!;

    // Inline revoke confirmation: Cancel keeps the invitation without calling revoke.
    await user.click(
      within(marcusRow).getByRole('button', { name: 'Revoke for marcus.chen@acme.io' }),
    );
    expect(within(marcusRow).getByText(/revoke invitation\?/i)).toBeInTheDocument();
    await user.click(within(marcusRow).getByRole('button', { name: /^cancel$/i }));
    expect(within(marcusRow).queryByText(/revoke invitation\?/i)).not.toBeInTheDocument();
    expect(within(section).getByText('Marcus Chen')).toBeInTheDocument();

    // Start resending Elena (stays in flight) while confirming revoke on Marcus concurrently.
    const elenaResendBtn = within(elenaRow).getByRole('button', {
      name: 'Resend for elena.rostova@acme.io',
    });
    elenaResendBtn.focus();
    await user.keyboard('{Enter}');
    expect(elenaResendBtn).toHaveTextContent('Resending…');
    expect(elenaResendBtn).toHaveAccessibleName('Resending… for elena.rostova@acme.io');
    expect(elenaResendBtn).not.toBeDisabled();
    expect(elenaResendBtn).toHaveAttribute('aria-disabled', 'true');
    expect(elenaResendBtn).toHaveAttribute('aria-busy', 'true');
    expect(elenaResendBtn).toHaveFocus();
    expect(
      within(elenaRow).getByRole('button', { name: 'Revoke for elena.rostova@acme.io' }),
    ).toBeDisabled();

    // Duplicate activations while resending must be suppressed without losing focus.
    await user.click(elenaResendBtn);
    await user.keyboard('{Enter}');
    expect(resendElenaCalls).toBe(1);
    expect(elenaResendBtn).toHaveFocus();

    // Marcus row remains independently interactive while Elena is resending.
    await user.click(
      within(marcusRow).getByRole('button', { name: 'Revoke for marcus.chen@acme.io' }),
    );
    await user.click(
      within(marcusRow).getByRole('button', { name: 'Confirm revoke for marcus.chen@acme.io' }),
    );
    const marcusRevokingBtn = within(marcusRow).getByRole('button', {
      name: 'Revoking… for marcus.chen@acme.io',
    });
    expect(marcusRevokingBtn).not.toBeDisabled();
    expect(marcusRevokingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(marcusRevokingBtn).toHaveAttribute('aria-busy', 'true');
    expect(marcusRevokingBtn).toHaveFocus();

    // Complete Marcus's revoke first; Elena's resend lock must remain active.
    resolveRevokeMarcus();
    await waitFor(() => {
      expect(within(section).queryByText('Marcus Chen')).not.toBeInTheDocument();
    });
    expect(elenaResendBtn).toHaveTextContent('Resending…');
    expect(elenaResendBtn).toHaveAccessibleName('Resending… for elena.rostova@acme.io');
    expect(elenaResendBtn).not.toBeDisabled();
    expect(elenaResendBtn).toHaveAttribute('aria-disabled', 'true');
    expect(elenaResendBtn).toHaveAttribute('aria-busy', 'true');

    // Complete Elena's resend; Elena's controls re-enable.
    resolveResendElena();
    await waitFor(() => {
      expect(
        within(elenaRow).getByRole('button', { name: 'Resend for elena.rostova@acme.io' }),
      ).toBeEnabled();
    });
    expect(elenaResendBtn).not.toHaveAttribute('aria-disabled');
    expect(elenaResendBtn).not.toHaveAttribute('aria-busy');
  });

  it('restores focus on PendingOverridePrompt Clear draft and Apply & save, preserves focus when pending, and wires submit buttons across user forms', async () => {
    const user = userEvent.setup();

    function PromptHarness({
      withTarget,
      keepMountedPending = false,
    }: {
      withTarget: boolean;
      keepMountedPending?: boolean;
    }) {
      const [show, setShow] = useState(true);
      const [pending, setPending] = useState(false);
      const submitRef = useRef<HTMLButtonElement | null>(null);
      const draft = usePermissionOverrideDraft('grant');
      return (
        <LiveAnnouncerProvider>
          <main id="main-content" tabIndex={-1}>
            {show && (
              <PendingOverridePrompt
                draft={{ ...draft, reason: 'Quarterly audit', hasPendingDraft: true }}
                canApply={true}
                pending={pending}
                onApplyAndSave={() => {
                  if (keepMountedPending) {
                    setPending(true);
                  } else {
                    setShow(false);
                  }
                }}
                onClearDraft={() => setShow(false)}
                restoreFocusTo={withTarget ? submitRef : undefined}
              />
            )}
            <button ref={submitRef} type="submit">
              Submit form
            </button>
          </main>
        </LiveAnnouncerProvider>
      );
    }

    // 1. Standalone: Clear draft restores focus to restoreFocusTo.
    const clearView = render(<PromptHarness withTarget={true} />);
    const clearBtn = screen.getByRole('button', { name: /clear draft/i });
    clearBtn.focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByText(/uncommitted permission override/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /submit form/i })).toHaveFocus();
    clearView.unmount();

    // 2. Standalone: Apply & save restores focus to restoreFocusTo.
    const applyView = render(<PromptHarness withTarget={true} />);
    const applyBtn = screen.getByRole('button', { name: /apply & save/i });
    applyBtn.focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByText(/uncommitted permission override/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /submit form/i })).toHaveFocus();
    applyView.unmount();

    // 3. Standalone: Apply & save preserves focus while pending via aria-disabled.
    const pendingView = render(<PromptHarness withTarget={true} keepMountedPending={true} />);
    const pendingApplyBtn = screen.getByRole('button', { name: /apply & save/i });
    pendingApplyBtn.focus();
    await user.keyboard('{Enter}');
    expect(pendingApplyBtn).toHaveAttribute('aria-disabled', 'true');
    expect(pendingApplyBtn).toHaveAttribute('aria-busy', 'true');
    expect(pendingApplyBtn).toBeEnabled();
    expect(pendingApplyBtn).toHaveFocus();
    pendingView.unmount();

    // 4. Standalone: falls back to #main-content when restoreFocusTo is omitted.
    const fallbackView = render(<PromptHarness withTarget={false} />);
    const fallbackClearBtn = screen.getByRole('button', { name: /clear draft/i });
    fallbackClearBtn.focus();
    await user.keyboard('{Enter}');
    expect(document.getElementById('main-content')).toHaveFocus();
    fallbackView.unmount();

    // 5. Wired in InviteUserForm, CreateUserForm, and EditUserAccessPanel.
    renderAppAs('casey.admin', 'users');
    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();

    // InviteUserForm
    await user.click(screen.getByRole('button', { name: /invite user/i }));
    const inviteForm = screen.getByRole('form', { name: /invite user/i });
    const inviteReason = within(inviteForm).getByLabelText(/invite override reason/i);
    await user.click(inviteReason);
    await user.paste('Invite audit override');
    const inviteSubmitBtn = within(inviteForm).getByRole('button', {
      name: /send invitation|create invite link/i,
    });
    await user.click(inviteSubmitBtn);
    const inviteClearDraft = await within(inviteForm).findByRole('button', {
      name: /clear draft/i,
    });
    inviteClearDraft.focus();
    await user.keyboard('{Enter}');
    expect(
      within(inviteForm).queryByText(/uncommitted permission override/i),
    ).not.toBeInTheDocument();
    expect(inviteSubmitBtn).toHaveFocus();
    await user.click(within(inviteForm).getByRole('button', { name: /^cancel$/i }));

    // CreateUserForm
    await user.click(screen.getByRole('button', { name: /create manually/i }));
    const createForm = screen.getByRole('form', { name: /create user/i });
    const createReason = within(createForm).getByLabelText(/override reason/i);
    await user.click(createReason);
    await user.paste('Create audit override');
    const createSubmitBtn = within(createForm).getByRole('button', { name: /^create user$/i });
    await user.click(createSubmitBtn);
    const createClearDraft = await within(createForm).findByRole('button', {
      name: /clear draft/i,
    });
    createClearDraft.focus();
    await user.keyboard('{Enter}');
    expect(
      within(createForm).queryByText(/uncommitted permission override/i),
    ).not.toBeInTheDocument();
    expect(createSubmitBtn).toHaveFocus();
    await user.click(within(createForm).getByRole('button', { name: /^cancel$/i }));

    // EditUserAccessPanel
    const alexCard = screen.getByRole('article', { name: /user alex\.steward/i });
    await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
    const editForm = within(alexCard).getByRole('form', {
      name: /edit access for alex\.steward/i,
    });
    const editReason = within(editForm).getByLabelText(/edit override reason/i);
    await user.click(editReason);
    await user.paste('Edit audit override');
    const editSubmitBtn = within(editForm).getByRole('button', { name: /save user access/i });
    await user.click(editSubmitBtn);
    const editClearDraft = await within(editForm).findByRole('button', { name: /clear draft/i });
    editClearDraft.focus();
    await user.keyboard('{Enter}');
    expect(
      within(editForm).queryByText(/uncommitted permission override/i),
    ).not.toBeInTheDocument();
    expect(editSubmitBtn).toHaveFocus();
  });

  it('restores focus to display name input when activating Discard edits in RolePermissionEditor', async () => {
    const user = userEvent.setup();
    const roleState = createInitialMockState();
    server.use(http.get(`${API_BASE}/roles`, () => HttpResponse.json(roleState.roles)));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <main id="main-content" tabIndex={-1}>
            <RolesTab permissions={PERMISSION_CATALOG} />
          </main>
        </QueryClientProvider>
      </LiveAnnouncerProvider>,
    );

    await user.click(await screen.findByRole('button', { name: /data steward/i }));
    const roleForm = screen.getByRole('form', { name: /edit role data_steward/i });
    const displayNameInput = within(roleForm).getByLabelText(/display name/i);
    await user.click(displayNameInput);
    await user.paste(' Draft');

    const discardBtn = within(roleForm).getByRole('button', { name: /discard edits/i });
    discardBtn.focus();
    await user.keyboard('{Enter}');

    expect(
      within(roleForm).queryByRole('button', { name: /discard edits/i }),
    ).not.toBeInTheDocument();
    expect(displayNameInput).toHaveFocus();
  });

  it('preserves focus on role filter Retry while fetching and moves focus to the role filter select on recovery', async () => {
    const user = userEvent.setup();
    const initialState = createInitialMockState();
    const currentUsers: UserProfile[] = initialState.users.map((u) => toProfile(u, initialState));
    const adminUser = currentUsers.find((u) => u.username === 'casey.admin')!;

    let rolesMode: 'fail' | 'defer-fail' | 'defer-succeed' = 'fail';
    const deferred: { resolve: (() => void) | null } = { resolve: null };

    server.use(
      http.get(`${API_BASE}/users`, () => HttpResponse.json(currentUsers)),
      http.get(`${API_BASE}/users/invitations`, () =>
        HttpResponse.json({ invitations: [], smtp_configured: false }),
      ),
      http.get(`${API_BASE}/roles`, async () => {
        if (rolesMode === 'fail') {
          return HttpResponse.json({ error: 'roles unavailable' }, { status: 500 });
        }
        await new Promise<void>((resolve) => {
          deferred.resolve = resolve;
        });
        if (rolesMode === 'defer-fail') {
          return HttpResponse.json({ error: 'roles still unavailable' }, { status: 500 });
        }
        return HttpResponse.json(initialState.roles);
      }),
    );

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <main id="main-content" tabIndex={-1}>
            <UsersTab
              currentUserId={adminUser.id}
              callerPermissions={adminUser.permissions}
              permissions={PERMISSION_CATALOG}
            />
          </main>
        </QueryClientProvider>
      </LiveAnnouncerProvider>,
    );

    const errorControls = await screen.findByTestId('role-filter-error-controls');
    const roleFilter = screen.getByRole('combobox', { name: /filter by role/i });
    expect(roleFilter).toBeDisabled();

    // 1. Retry that fails again keeps focus on Retry while fetching and after failure.
    rolesMode = 'defer-fail';
    const retryBtn = within(errorControls).getByRole('button', { name: /^retry$/i });
    retryBtn.focus();
    await user.keyboard('{Enter}');

    const retryingBtn = await within(errorControls).findByRole('button', { name: /retrying/i });
    expect(retryingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(retryingBtn).toHaveAttribute('aria-busy', 'true');
    expect(retryingBtn).toBeEnabled();
    expect(retryingBtn).toHaveFocus();

    deferred.resolve?.();
    await waitFor(() => {
      expect(within(errorControls).getByRole('button', { name: /^retry$/i })).not.toHaveAttribute(
        'aria-disabled',
      );
    });
    expect(within(errorControls).getByRole('button', { name: /^retry$/i })).toHaveFocus();

    // 2. Retry that succeeds keeps focus while fetching, then restores focus to the role filter select.
    rolesMode = 'defer-succeed';
    await user.keyboard('{Enter}');

    const retryingBtn2 = await within(errorControls).findByRole('button', { name: /retrying/i });
    expect(retryingBtn2).toHaveAttribute('aria-disabled', 'true');
    expect(retryingBtn2).toHaveAttribute('aria-busy', 'true');
    expect(retryingBtn2).toHaveFocus();

    deferred.resolve?.();
    await waitFor(() => {
      expect(screen.queryByTestId('role-filter-error-controls')).not.toBeInTheDocument();
    });
    expect(roleFilter).toBeEnabled();
    expect(roleFilter).toHaveFocus();
  });

  it('CreateUserForm and EditUserAccessPanel omit fieldset aria-invalid, focus the first enabled role checkbox, and bind aria-invalid/aria-describedby only on enabled checkboxes', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    await screen.findByText('Casey Morales');

    // 1. CreateUserForm with zero roles selected.
    await user.click(screen.getByRole('button', { name: /create manually/i }));
    const createForm = screen.getByRole('form', { name: /create user/i });
    await user.type(within(createForm).getByLabelText(/^username$/i), 'roleless.user');
    await user.type(within(createForm).getByLabelText(/display name/i), 'Roleless User');
    await user.type(within(createForm).getByLabelText(/initial password/i), 'StrongPass123!');

    const createRolesGroup = within(createForm).getByRole('group', { name: /assign roles/i });
    const createViewer = within(createRolesGroup).getByRole('checkbox', { name: /viewer/i });
    expect(createViewer).toBeChecked();
    await user.click(createViewer);
    await user.click(within(createForm).getByRole('button', { name: /^create user$/i }));

    const createAlert = within(createRolesGroup).getByRole('alert');
    expect(createAlert).toHaveAttribute('id', 'create-user-roles-error');
    expect(createAlert).toHaveTextContent(/select at least one role/i);
    expect(createRolesGroup).not.toHaveAttribute('aria-invalid');
    expect(createRolesGroup).toHaveAttribute('aria-describedby', 'create-user-roles-error');

    const createBoxes = within(createRolesGroup).getAllByRole('checkbox');
    const createEnabled = createBoxes.filter((cb) => !cb.hasAttribute('disabled'));
    const createDisabled = createBoxes.filter((cb) => cb.hasAttribute('disabled'));
    expect(createEnabled.length).toBeGreaterThan(0);
    expect(createEnabled[0]).toHaveFocus();
    for (const cb of createEnabled) {
      expect(cb).toHaveAttribute('aria-invalid', 'true');
      expect(cb).toHaveAttribute('aria-describedby', 'create-user-roles-error');
    }
    for (const cb of createDisabled) {
      expect(cb).not.toHaveAttribute('aria-invalid');
      expect(cb).toHaveAttribute('aria-describedby', 'create-user-non-delegable-roles-note');
    }

    // Close Create form before editing an existing user.
    await user.click(within(createForm).getByRole('button', { name: /^cancel$/i }));

    // 2. EditUserAccessPanel on casey.admin (self-edit has disabled Approver checkbox due to SoD).
    const caseyCard = screen.getByRole('article', { name: /user casey\.admin/i });
    await user.click(within(caseyCard).getByRole('button', { name: /edit access/i }));
    const editForm = screen.getByRole('form', { name: /edit access for casey\.admin/i });
    const editRolesGroup = within(editForm).getByRole('group', { name: /assigned roles/i });

    const editBoxes = within(editRolesGroup).getAllByRole('checkbox');
    for (const cb of editBoxes) {
      if ((cb as HTMLInputElement).checked) {
        await user.click(cb);
      }
    }
    await user.click(within(editForm).getByRole('button', { name: /save user access/i }));

    const editAlert = within(editRolesGroup).getByRole('alert');
    expect(editAlert).toHaveTextContent(/user must retain at least one role/i);
    expect(editAlert.id).toMatch(/^edit-roles-error-/);
    expect(editRolesGroup).not.toHaveAttribute('aria-invalid');
    expect(editRolesGroup).toHaveAttribute('aria-describedby', editAlert.id);

    const editEnabled = editBoxes.filter((cb) => !cb.hasAttribute('disabled'));
    const editDisabled = editBoxes.filter((cb) => cb.hasAttribute('disabled'));
    expect(editEnabled.length).toBeGreaterThan(0);
    expect(editDisabled.length).toBeGreaterThan(0);
    expect(editEnabled[0]).toHaveFocus();
    for (const cb of editEnabled) {
      expect(cb).toHaveAttribute('aria-invalid', 'true');
      expect(cb).toHaveAttribute('aria-describedby', editAlert.id);
    }
    for (const cb of editDisabled) {
      expect(cb).not.toHaveAttribute('aria-invalid');
      expect(cb).not.toHaveAttribute('aria-describedby', editAlert.id);
      expect(cb).toHaveAttribute(
        'aria-describedby',
        expect.stringMatching(/^edit-user-non-delegable-roles-note-/),
      );
    }
  });

  it('shows immediate pending state, blocks duplicate submits during PQC sealing, and recovers on sealing failure in CreateUserForm', async () => {
    const user = userEvent.setup();
    let challengeCalls = 0;
    let createUserCalls = 0;
    let mode: 'fail' | 'succeed' = 'fail';
    const deferred: { resolve: (() => void) | null } = { resolve: null };
    const releaseChallenge = () => {
      const resolve = deferred.resolve;
      deferred.resolve = null;
      resolve?.();
    };

    server.use(
      http.post(`${API_BASE}/crypto/pqc-challenge`, async () => {
        challengeCalls += 1;
        await new Promise<void>((resolve) => {
          deferred.resolve = resolve;
        });
        if (mode === 'fail') {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Challenge service unavailable' } },
            { status: 500 },
          );
        }
        return undefined;
      }),
      http.post(`${API_BASE}/users`, () => {
        createUserCalls += 1;
        return undefined;
      }),
    );

    renderAppAs('casey.admin', 'users');
    await screen.findByText('Casey Morales');

    await user.click(screen.getByRole('button', { name: /create manually/i }));
    const createForm = screen.getByRole('form', { name: /create user/i });
    const usernameInput = within(createForm).getByLabelText(/^username$/i);
    const displayNameInput = within(createForm).getByLabelText(/display name/i);
    const passwordInput = within(createForm).getByLabelText(/initial password/i);

    await user.click(usernameInput);
    await user.paste('jordan.sealed');
    await user.click(displayNameInput);
    await user.paste('Jordan Sealed');
    await user.click(passwordInput);
    await user.paste('synthetic-pqc-pass-1');

    // 1. First submit: deferred challenge fails -> pending feedback immediately, duplicate submits blocked, then recovers.
    await user.click(within(createForm).getByRole('button', { name: /^create user$/i }));

    const pendingBtn = await within(createForm).findByRole('button', { name: /creating user…/i });
    expect(pendingBtn).toHaveAttribute('aria-busy', 'true');
    expect(pendingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(challengeCalls).toBe(1);

    // Rapid clicks and Enter inside an input must not trigger duplicate challenge requests.
    await user.click(pendingBtn);
    await user.click(passwordInput);
    await user.keyboard('{Enter}');
    expect(challengeCalls).toBe(1);
    expect(createUserCalls).toBe(0);

    releaseChallenge();

    expect(await within(createForm).findByRole('alert')).toHaveTextContent(
      /challenge service unavailable/i,
    );
    const recoveredBtn = within(createForm).getByRole('button', { name: /^create user$/i });
    expect(recoveredBtn).not.toHaveAttribute('aria-busy');
    expect(recoveredBtn).not.toHaveAttribute('aria-disabled');

    // 2. Retry succeeds: pending feedback immediately, duplicate submits blocked, single POST /users.
    mode = 'succeed';
    await user.click(recoveredBtn);

    const retryPendingBtn = await within(createForm).findByRole('button', {
      name: /creating user…/i,
    });
    expect(retryPendingBtn).toHaveAttribute('aria-busy', 'true');
    expect(retryPendingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(challengeCalls).toBe(2);

    await user.click(retryPendingBtn);
    await user.click(usernameInput);
    await user.keyboard('{Enter}');
    expect(challengeCalls).toBe(2);

    releaseChallenge();

    expect(await screen.findByText(/created user jordan\.sealed\./i)).toBeInTheDocument();
    expect(challengeCalls).toBe(2);
    expect(createUserCalls).toBe(1);
  });

  it('shows immediate pending state, blocks duplicate submits during PQC sealing, and recovers on sealing failure in ResetPasswordPanel', async () => {
    const user = userEvent.setup();
    let challengeCalls = 0;
    let resetCalls = 0;
    let mode: 'fail' | 'succeed' = 'fail';
    const deferred: { resolve: (() => void) | null } = { resolve: null };
    const releaseChallenge = () => {
      const resolve = deferred.resolve;
      deferred.resolve = null;
      resolve?.();
    };

    server.use(
      http.post(`${API_BASE}/crypto/pqc-challenge`, async () => {
        challengeCalls += 1;
        await new Promise<void>((resolve) => {
          deferred.resolve = resolve;
        });
        if (mode === 'fail') {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Challenge service unavailable' } },
            { status: 500 },
          );
        }
        return undefined;
      }),
      http.post(`${API_BASE}/users/:userId/reset-password`, () => {
        resetCalls += 1;
        return undefined;
      }),
    );

    renderAppAs('casey.admin', 'users');
    const alexCard = await screen.findByRole('article', { name: /user alex\.steward/i });
    const alexMenu = await openMoreMenu(user, alexCard);
    await user.click(within(alexMenu).getByRole('menuitem', { name: /reset password/i }));

    const resetForm = within(alexCard).getByRole('form', {
      name: /reset password for alex\.steward/i,
    });
    const passwordInput = within(resetForm).getByLabelText(/new password for alex\.steward/i);
    await user.click(passwordInput);
    await user.paste('synthetic-rotated-42');

    // 1. First submit: deferred challenge fails -> pending feedback immediately, duplicate submits blocked, then recovers.
    await user.click(within(resetForm).getByRole('button', { name: /^set password$/i }));

    const pendingBtn = await within(resetForm).findByRole('button', { name: /setting password…/i });
    expect(pendingBtn).toHaveAttribute('aria-busy', 'true');
    expect(pendingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(challengeCalls).toBe(1);

    await user.click(pendingBtn);
    await user.click(passwordInput);
    await user.keyboard('{Enter}');
    expect(challengeCalls).toBe(1);
    expect(resetCalls).toBe(0);

    releaseChallenge();

    expect(await within(resetForm).findByRole('alert')).toHaveTextContent(
      /challenge service unavailable/i,
    );
    const recoveredBtn = within(resetForm).getByRole('button', { name: /^set password$/i });
    expect(recoveredBtn).not.toHaveAttribute('aria-busy');
    expect(recoveredBtn).not.toHaveAttribute('aria-disabled');

    // 2. Retry succeeds: pending feedback immediately, duplicate submits blocked, single reset-password call.
    mode = 'succeed';
    await user.click(recoveredBtn);

    const retryPendingBtn = await within(resetForm).findByRole('button', {
      name: /setting password…/i,
    });
    expect(retryPendingBtn).toHaveAttribute('aria-busy', 'true');
    expect(retryPendingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(challengeCalls).toBe(2);

    await user.click(retryPendingBtn);
    await user.click(passwordInput);
    await user.keyboard('{Enter}');
    expect(challengeCalls).toBe(2);

    releaseChallenge();

    expect(
      await screen.findByText(/reset password for alex\.steward and revoked/i),
    ).toBeInTheDocument();
    expect(challengeCalls).toBe(2);
    expect(resetCalls).toBe(1);
  });

  it('validates role slug format client-side in CreateRoleForm with inline error, focus handoff, and zero API calls', async () => {
    const user = userEvent.setup();
    let createRoleCalls = 0;

    server.use(
      http.post(`${API_BASE}/roles`, () => {
        createRoleCalls += 1;
        return undefined;
      }),
    );

    renderAppAs('casey.admin', 'users');
    await user.click(await screen.findByRole('tab', { name: /roles & permissions/i }));
    expect(await screen.findByText(/role definitions & permission matrix/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /new custom role/i }));
    const newRoleForm = screen.getByRole('form', { name: /create custom role/i });
    const slugInput = within(newRoleForm).getByLabelText(/role slug/i);
    const displayNameInput = within(newRoleForm).getByLabelText(/display name/i);
    const createBtn = within(newRoleForm).getByRole('button', { name: /^create role$/i });

    await user.type(displayNameInput, 'Audit Lead');

    // 1-character slug
    await user.type(slugInput, 'a');
    await user.click(createBtn);
    expect(
      within(newRoleForm).getByText(/role slug must be between 2 and 48 characters/i),
    ).toBeInTheDocument();
    expect(slugInput).toHaveAttribute('aria-invalid', 'true');
    expect(slugInput).toHaveFocus();
    expect(createRoleCalls).toBe(0);

    // Editing clears inline error
    await user.type(slugInput, 'b');
    expect(
      within(newRoleForm).queryByText(/role slug must be between 2 and 48 characters/i),
    ).not.toBeInTheDocument();
    expect(slugInput).not.toHaveAttribute('aria-invalid', 'true');

    // Leading digit
    await user.clear(slugInput);
    await user.type(slugInput, '1role');
    await user.click(createBtn);
    expect(
      within(newRoleForm).getByText(/role slug must start with a lowercase ascii letter/i),
    ).toBeInTheDocument();
    expect(slugInput).toHaveFocus();
    expect(createRoleCalls).toBe(0);

    // Uppercase and hyphen
    await user.clear(slugInput);
    await user.type(slugInput, 'Audit-Lead');
    await user.click(createBtn);
    expect(
      within(newRoleForm).getByText(/role slug must start with a lowercase ascii letter/i),
    ).toBeInTheDocument();
    expect(slugInput).toHaveFocus();
    expect(createRoleCalls).toBe(0);

    // Lowercase with hyphen
    await user.clear(slugInput);
    await user.type(slugInput, 'audit-lead');
    await user.click(createBtn);
    expect(
      within(newRoleForm).getByText(
        /role slug may only contain lowercase ascii letters, digits, and `_`/i,
      ),
    ).toBeInTheDocument();
    expect(slugInput).toHaveFocus();
    expect(createRoleCalls).toBe(0);
  });

  it('validates username and optional email in CreateUserForm before PQC sealing, focuses first invalid field, and allows blank email', async () => {
    const user = userEvent.setup();
    let challengeCalls = 0;
    let createUserCalls = 0;

    server.use(
      http.post(`${API_BASE}/crypto/pqc-challenge`, () => {
        challengeCalls += 1;
        return undefined;
      }),
      http.post(`${API_BASE}/users`, () => {
        createUserCalls += 1;
        return undefined;
      }),
    );

    renderAppAs('casey.admin', 'users');
    await screen.findByText('Casey Morales');

    await user.click(screen.getByRole('button', { name: /create manually/i }));
    const createForm = screen.getByRole('form', { name: /create user/i });
    const usernameInput = within(createForm).getByLabelText(/^username$/i);
    const displayNameInput = within(createForm).getByLabelText(/display name/i);
    const emailInput = within(createForm).getByLabelText(/email \(optional\)/i);
    const passwordInput = within(createForm).getByLabelText(/initial password/i);
    const submitBtn = within(createForm).getByRole('button', { name: /^create user$/i });

    await user.type(usernameInput, 'a');
    await user.type(displayNameInput, 'Taylor Auditor');
    await user.type(emailInput, 'taylor@invalid');
    await user.type(passwordInput, 'synthetic-pqc-pass-9');

    // Both username and email invalid -> focuses username first in DOM order, skips sealing and API.
    await user.click(submitBtn);
    expect(
      within(createForm).getByText(/username must be between 2 and 64 characters/i),
    ).toBeInTheDocument();
    expect(within(createForm).getByText(/enter a valid email address/i)).toBeInTheDocument();
    expect(usernameInput).toHaveFocus();
    expect(challengeCalls).toBe(0);
    expect(createUserCalls).toBe(0);

    // Fix username -> clears username error; resubmit focuses malformed email, still skips sealing and API.
    await user.clear(usernameInput);
    await user.type(usernameInput, 'taylor.auditor');
    expect(
      within(createForm).queryByText(/username must be between 2 and 64 characters/i),
    ).not.toBeInTheDocument();

    await user.click(submitBtn);
    expect(within(createForm).getByText(/enter a valid email address/i)).toBeInTheDocument();
    expect(emailInput).toHaveAttribute('aria-invalid', 'true');
    expect(emailInput).toHaveFocus();
    expect(challengeCalls).toBe(0);
    expect(createUserCalls).toBe(0);

    // Clearing optional email clears error and passes client validation.
    await user.clear(emailInput);
    expect(within(createForm).queryByText(/enter a valid email address/i)).not.toBeInTheDocument();

    await user.click(submitBtn);
    expect(await screen.findByText(/created user taylor\.auditor/i)).toBeInTheDocument();
    expect(challengeCalls).toBe(1);
    expect(createUserCalls).toBe(1);
  });

  it('validates optional email in EditUserAccessPanel, blocks dirty-guard save on invalid email, and allows clearing email', async () => {
    const user = userEvent.setup();
    let patchCalls = 0;

    server.use(
      http.patch(`${API_BASE}/users/:id`, () => {
        patchCalls += 1;
        return undefined;
      }),
    );

    renderAppAs('casey.admin', 'users');
    await screen.findByText('Casey Morales');

    const alexCard = screen.getByRole('article', { name: /user alex\.steward/i });
    await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
    const alexForm = within(alexCard).getByRole('form', {
      name: /edit access for alex\.steward/i,
    });
    const emailInput = within(alexForm).getByLabelText(/email \(optional\)/i);

    await user.clear(emailInput);
    await user.type(emailInput, 'taylor@invalid');

    // Submit blocks API call, shows inline error on email, and focuses email input.
    await user.click(within(alexForm).getByRole('button', { name: /^save user access$/i }));
    expect(within(alexForm).getByText(/enter a valid email address/i)).toBeInTheDocument();
    expect(emailInput).toHaveAttribute('aria-invalid', 'true');
    expect(emailInput).toHaveFocus();
    expect(patchCalls).toBe(0);

    // Dirty-guard dialog disables Save & continue and explains why.
    await user.click(within(alexCard).getByRole('button', { name: /close editor/i }));
    const dirtyDialog = await screen.findByRole('dialog', {
      name: /unsaved user access changes/i,
    });
    const saveAndContinueBtn = within(dirtyDialog).getByRole('button', {
      name: /save & continue/i,
    });
    expect(saveAndContinueBtn).toHaveAttribute('aria-disabled', 'true');
    expect(saveAndContinueBtn).toHaveAccessibleDescription(/enter a valid email address/i);
    await user.click(within(dirtyDialog).getByRole('button', { name: /^stay$/i }));

    // Clearing email clears error and saves cleanly.
    await user.clear(emailInput);
    expect(within(alexForm).queryByText(/enter a valid email address/i)).not.toBeInTheDocument();
    await user.click(within(alexForm).getByRole('button', { name: /^save user access$/i }));

    expect(await screen.findByText(/updated access for alex\.steward/i)).toBeInTheDocument();
    expect(patchCalls).toBe(1);
  });

  it('announces filtered user counts, zero-match empty state, reset filters, and merges discrete pinned-row feedback without announcing on mount', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const alexCard = await screen.findByRole('article', { name: /user alex\.steward/i });
    const announcer = screen.getByTestId('live-announcer');
    expect(announcer.textContent).not.toMatch(/showing \d+ of \d+ user|no user accounts match/i);

    // Make Alex's editor dirty, then change a discrete role filter that hides Alex:
    // filter count and pinned-row notice are combined into one announcement.
    await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
    const displayNameInput = within(alexCard).getByLabelText(/display name/i);
    await user.type(displayNameInput, '!');

    await user.selectOptions(screen.getByLabelText(/filter by role/i), 'admin');
    expect(announcer).toHaveTextContent(/showing 1 of \d+ users\..*pinned while editing/i);

    // Typing a zero-match search announces the empty state after debounce.
    const searchInput = screen.getByRole('searchbox', { name: /search users/i });
    await user.type(searchInput, 'nobody-matches-xyz');
    await waitFor(() => {
      expect(announcer).toHaveTextContent('No user accounts match the current filters.');
    });

    // Clicking Reset filters immediately announces restored count and restores focus to search.
    await user.click(screen.getByRole('button', { name: /reset filters/i }));
    expect(announcer).toHaveTextContent(/showing \d+ of \d+ users\./i);
    expect(searchInput).toHaveFocus();
  });

  it('exposes permission override reasons via keyboard-accessible DetailPopover triggers', async () => {
    server.use(
      http.get(`${API_BASE}/users`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8001-000000000099',
            username: 'override.user',
            display_name: 'Override User',
            email: null,
            roles: ['viewer'],
            permission_overrides: [
              {
                permission: 'samples:unmask',
                effect: 'grant',
                reason: 'Temporary clinical QA audit window',
              },
            ],
            permissions: ['catalog:read', 'samples:unmask'],
            active: true,
            active_sessions: 1,
            created_at: '2026-04-01T00:00:00Z',
          },
        ]),
      ),
    );

    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const userCard = await screen.findByRole('article', { name: /user override\.user/i });
    const overrideBtn = within(userCard).getByRole('button', { name: /\+samples:unmask/i });
    expect(overrideBtn).not.toHaveAttribute('title');
    expect(overrideBtn).toHaveAttribute('aria-expanded', 'false');

    overrideBtn.focus();
    await user.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog', {
      name: /permission override details for samples:unmask on override\.user/i,
    });
    expect(dialog).toHaveTextContent('Temporary clinical QA audit window');

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', {
        name: /permission override details for samples:unmask on override\.user/i,
      }),
    ).not.toBeInTheDocument();
    expect(overrideBtn).toHaveFocus();
  });

  it('soft-disables Delete role with a focusable aria-describedby reason when a custom role has assigned users', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    await screen.findByText('Casey Morales');
    await user.click(screen.getByRole('tab', { name: /roles & permissions/i }));
    await screen.findByText(/role definitions & permission matrix/i);

    // Create a custom role, then assign it to an existing user so user_count > 0.
    await user.click(screen.getByRole('button', { name: /new custom role/i }));
    const createRoleForm = screen.getByRole('form', { name: /create custom role/i });
    await user.type(within(createRoleForm).getByLabelText(/role slug/i), 'assigned_auditor');
    await user.type(within(createRoleForm).getByLabelText(/display name/i), 'Assigned Auditor');
    await user.click(within(createRoleForm).getByRole('button', { name: /^create role$/i }));

    const unassignedEditor = await screen.findByRole('form', {
      name: /edit role assigned_auditor/i,
    });
    const enabledDeleteBtn = within(unassignedEditor).getByRole('button', { name: /delete role/i });
    expect(enabledDeleteBtn).not.toHaveAttribute('aria-disabled');
    expect(enabledDeleteBtn).toHaveAttribute('title', 'Delete custom role');

    // Assign assigned_auditor to alex.steward on the Users tab.
    await user.click(screen.getByRole('tab', { name: /^users$/i }));
    const alexCard = await screen.findByRole('article', { name: /user alex\.steward/i });
    await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
    const alexForm = within(alexCard).getByRole('form', {
      name: /edit access for alex\.steward/i,
    });
    await user.click(within(alexForm).getByRole('checkbox', { name: /assigned auditor/i }));
    await user.click(within(alexForm).getByRole('button', { name: /^save user access$/i }));
    await screen.findByText(/updated access for alex\.steward/i);

    // Return to Roles & Permissions and select the assigned custom role.
    await user.click(screen.getByRole('tab', { name: /roles & permissions/i }));
    const roleList = await screen.findByLabelText(/role list/i);
    await user.click(within(roleList).getByRole('button', { name: /assigned auditor/i }));

    const assignedEditor = await screen.findByRole('form', {
      name: /edit role assigned_auditor/i,
    });
    const guardedDeleteBtn = within(assignedEditor).getByRole('button', { name: /delete role/i });
    expect(guardedDeleteBtn).not.toBeDisabled();
    expect(guardedDeleteBtn).toHaveAttribute('aria-disabled', 'true');
    expect(guardedDeleteBtn).toHaveAttribute('aria-describedby');
    expect(guardedDeleteBtn).toHaveAccessibleDescription(
      'Reassign users from this role before deleting',
    );
    act(() => {
      guardedDeleteBtn.focus();
    });
    expect(guardedDeleteBtn).toHaveFocus();
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'Reassign users from this role before deleting',
    );

    await user.click(guardedDeleteBtn);
    expect(
      within(assignedEditor).queryByRole('group', {
        name: /confirm delete role assigned_auditor/i,
      }),
    ).not.toBeInTheDocument();
  });

  it('exposes username-scoped Edit access and Close editor accessible names on each user row toggle', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const alexCard = await screen.findByRole('article', { name: /user alex\.steward/i });
    const editBtn = within(alexCard).getByRole('button', {
      name: 'Edit access for alex.steward',
    });
    expect(editBtn).toHaveTextContent('Edit access');

    await user.click(editBtn);
    const closeBtn = within(alexCard).getByRole('button', {
      name: 'Close editor for alex.steward',
    });
    expect(closeBtn).toHaveTextContent('Close editor');

    await user.click(closeBtn);
    expect(
      within(alexCard).getByRole('button', { name: 'Edit access for alex.steward' }),
    ).toBeInTheDocument();
  });

  it('shows persistent SSO-only override warning before and after saving signup settings', async () => {
    const user = userEvent.setup();
    let storedSettings = {
      enabled: false,
      allowed_domains: [] as string[],
      default_role: 'viewer',
      updated_at: null as string | null,
      overridden_by_sso: true,
    };

    server.use(
      http.get(`${API_BASE}/settings/signup`, () => HttpResponse.json(storedSettings)),
      http.put(`${API_BASE}/settings/signup`, async ({ request }) => {
        const body = (await request.json()) as {
          enabled: boolean;
          allowed_domains: string[];
          default_role: string;
        };
        storedSettings = {
          enabled: body.enabled,
          allowed_domains: body.allowed_domains,
          default_role: body.default_role,
          updated_at: '2026-12-30T12:00:00Z',
          overridden_by_sso: true,
        };
        return HttpResponse.json(storedSettings);
      }),
    );

    renderAppAs('casey.admin', 'users');

    const policyForm = await screen.findByRole('form', {
      name: /self-service registration policy/i,
    });

    // Warning banner is shown immediately before submitting.
    const ssoBanner = screen.getByTestId('signup-sso-override-banner');
    expect(ssoBanner).toHaveTextContent(/sso-only mode is active/i);
    expect(ssoBanner).toHaveTextContent(/public self-service signup is currently blocked/i);

    // Admins can still pre-stage domains and save the policy.
    await user.click(
      within(policyForm).getByRole('switch', { name: /allow self-service signup/i }),
    );
    await user.type(within(policyForm).getByLabelText(/allowed email domains/i), 'acme.com');
    await user.click(within(policyForm).getByRole('button', { name: /add domain/i }));
    await user.click(within(policyForm).getByRole('button', { name: /save policy/i }));

    await waitFor(() => {
      expect(within(policyForm).getByTestId('signup-policy-status')).toHaveTextContent(
        /policy saved — inactive while sso-only mode is enforced/i,
      );
    });
    expect(screen.getByTestId('signup-sso-override-banner')).toBeInTheDocument();
  });

  it('preserves unsaved signup draft and domainDraft on background refetch failure with inline retry and unblocked save', async () => {
    const user = userEvent.setup();
    const initialState = createInitialMockState();
    const currentUsers: UserProfile[] = initialState.users.map((u) => toProfile(u, initialState));
    const adminUser = currentUsers.find((u) => u.username === 'casey.admin')!;
    let failGetSignup = false;
    let savedPayload: { enabled: boolean; allowed_domains: string[]; default_role: string } | null =
      null;

    server.use(
      http.get(`${API_BASE}/users`, () => HttpResponse.json(currentUsers)),
      http.get(`${API_BASE}/roles`, () => HttpResponse.json(initialState.roles)),
      http.get(`${API_BASE}/users/invitations`, () =>
        HttpResponse.json({ invitations: [], smtp_configured: false }),
      ),
      http.get(`${API_BASE}/settings/signup`, () => {
        if (failGetSignup) {
          return HttpResponse.json(
            { error: { code: 'internal_error', message: 'temporary refresh failure' } },
            { status: 500 },
          );
        }
        return HttpResponse.json({
          enabled: false,
          allowed_domains: [],
          default_role: 'viewer',
          updated_at: null,
          overridden_by_sso: false,
        });
      }),
      http.put(`${API_BASE}/settings/signup`, async ({ request }) => {
        const body = (await request.json()) as {
          enabled: boolean;
          allowed_domains: string[];
          default_role: string;
        };
        savedPayload = body;
        return HttpResponse.json({
          ...body,
          updated_at: '2026-12-30T12:00:00Z',
          overridden_by_sso: false,
        });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <main id="main-content" tabIndex={-1}>
            <UsersTab
              currentUserId={adminUser.id}
              callerPermissions={adminUser.permissions}
              permissions={PERMISSION_CATALOG}
            />
          </main>
        </QueryClientProvider>
      </LiveAnnouncerProvider>,
    );

    const policyForm = await screen.findByRole('form', {
      name: /self-service registration policy/i,
    });
    const toggle = within(policyForm).getByRole('switch', { name: /allow self-service signup/i });
    const domainInput = within(policyForm).getByLabelText(/allowed email domains/i);

    // Create unsaved draft + domainDraft edits.
    await user.click(toggle);
    await user.type(domainInput, 'acme.com');
    await user.click(within(policyForm).getByRole('button', { name: /add domain/i }));
    await user.type(domainInput, 'pending.corp.io');

    // Trigger a failing background refetch.
    failGetSignup = true;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['settings', 'signup'] });
    });

    // Inline error banner with Retry appears, while form and unsaved edits remain mounted.
    expect(
      await screen.findByText(/unable to refresh self-service registration policy/i),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(within(policyForm).getByText('acme.com')).toBeInTheDocument();
    expect(domainInput).toHaveValue('pending.corp.io');

    // Form submission remains unblocked and saves both added and pending domains.
    failGetSignup = false;
    await user.click(within(policyForm).getByRole('button', { name: /save policy/i }));
    await waitFor(() => {
      expect(savedPayload).toEqual({
        enabled: true,
        allowed_domains: ['acme.com', 'pending.corp.io'],
        default_role: 'viewer',
      });
    });
    expect(within(policyForm).getByTestId('signup-policy-status')).toHaveTextContent(
      'Policy saved',
    );
  });

  it('guards tab navigation on unsaved signup edits and composes dirty guards with EditUserAccessPanel without clobbering', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const policyForm = await screen.findByRole('form', {
      name: /self-service registration policy/i,
    });
    const domainInput = within(policyForm).getByLabelText(/allowed email domains/i);

    // 1. Typing a pending domain registers a dirty guard and prompts on tab switch.
    await user.type(domainInput, 'acme.com');
    await user.click(screen.getByRole('tab', { name: /roles & permissions/i }));

    const signupDialog = await screen.findByRole('dialog', {
      name: /unsaved self-service registration changes/i,
    });
    await user.click(within(signupDialog).getByRole('button', { name: /stay/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(domainInput).toHaveValue('acme.com');

    // 2. Opening EditUserAccessPanel (clean) must not be blocked or clobber SignupSettingsCard's dirty guard.
    const alexCard = await screen.findByRole('article', { name: /user alex\.steward/i });
    await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    const alexForm = within(alexCard).getByRole('form', {
      name: /edit access for alex\.steward/i,
    });

    // Tab switch while only SignupSettingsCard is dirty still prompts for signup changes.
    await user.click(screen.getByRole('tab', { name: /roles & permissions/i }));
    const stillSignupDialog = await screen.findByRole('dialog', {
      name: /unsaved self-service registration changes/i,
    });
    await user.click(within(stillSignupDialog).getByRole('button', { name: /stay/i }));

    // 3. Making EditUserAccessPanel dirty as well composes both dirty guards on tab switch.
    const displayNameInput = within(alexForm).getByLabelText(/display name/i);
    await user.type(displayNameInput, ' Edited');

    await user.click(screen.getByRole('tab', { name: /roles & permissions/i }));
    const composedDialog = await screen.findByRole('dialog', {
      name: /unsaved users & access changes/i,
    });
    expect(composedDialog).toHaveTextContent(/self-service registration policy/i);
    expect(composedDialog).toHaveTextContent(/user access edits/i);

    // Discarding all changes allows switching to Roles & Permissions cleanly.
    await user.click(within(composedDialog).getByRole('button', { name: /discard all changes/i }));
    expect(await screen.findByLabelText(/role list/i)).toBeInTheDocument();

    // Returning to Users shows both forms reset cleanly.
    await user.click(screen.getByRole('tab', { name: /^users$/i }));
    const reloadedForm = await screen.findByRole('form', {
      name: /self-service registration policy/i,
    });
    expect(within(reloadedForm).getByLabelText(/allowed email domains/i)).toHaveValue('');
  });

  it('displays SSO badges, filters by auth source, soft-disables Reset password for SSO users, and notes SSO role sync in the editor', async () => {
    server.use(
      http.get(`${API_BASE}/users`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8001-000000000006',
            username: 'casey.admin',
            display_name: 'Casey Morales',
            email: 'casey.admin@unbak.example.com',
            roles: ['admin'],
            permission_overrides: [],
            permissions: [
              'catalog:read',
              'users:manage',
              'roles:manage',
              'audit:read',
              'keys:read',
            ],
            active: true,
            active_sessions: 1,
            auth_source: 'local',
            created_at: '2026-11-01T09:00:00Z',
          },
          {
            id: '00000000-0000-4000-8001-000000000101',
            username: 'priya.nair',
            display_name: 'Priya Nair',
            email: 'priya@acme.io',
            roles: ['operator'],
            permission_overrides: [],
            permissions: ['catalog:read', 'runs:execute'],
            active: true,
            active_sessions: 1,
            auth_source: 'oidc',
            sso_issuer: 'https://acme.okta.com/oauth2/default',
            created_at: '2026-11-02T09:00:00Z',
          },
          {
            id: '00000000-0000-4000-8001-000000000102',
            username: 'samir.patel',
            display_name: 'Samir Patel',
            email: 'samir@acme.io',
            roles: ['operator'],
            permission_overrides: [],
            permissions: ['catalog:read'],
            active: true,
            active_sessions: 0,
            auth_source: 'oidc',
            sso_issuer: null,
            created_at: '2026-11-03T09:00:00Z',
          },
        ]),
      ),
    );

    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const ssoCard = await screen.findByRole('article', { name: /user priya\.nair/i });
    const ssoNoIssuerCard = screen.getByRole('article', { name: /user samir\.patel/i });
    const localCard = screen.getByRole('article', { name: /user casey\.admin/i });

    // SSO card displays the SSO badge without hover-only title and renders sso_issuer inline.
    const ssoBadge = within(ssoCard).getByText(/^SSO$/);
    expect(ssoBadge).not.toHaveAttribute('title');
    expect(ssoBadge).not.toHaveAttribute('tabindex');
    const issuerLine = within(ssoCard).getByText(/sso issuer:/i);
    expect(issuerLine).toHaveTextContent('https://acme.okta.com/oauth2/default');
    expect(issuerLine).toHaveClass('wrap-anywhere');

    // OIDC user with no sso_issuer renders the SSO pill without title or empty issuer label.
    const ssoNoIssuerBadge = within(ssoNoIssuerCard).getByText(/^SSO$/);
    expect(ssoNoIssuerBadge).not.toHaveAttribute('title');
    expect(within(ssoNoIssuerCard).queryByText(/sso issuer:/i)).not.toBeInTheDocument();

    // Local user card displays neither the SSO badge nor an issuer label.
    expect(within(localCard).queryByText(/^SSO$/)).not.toBeInTheDocument();
    expect(within(localCard).queryByText(/sso issuer:/i)).not.toBeInTheDocument();

    // Auth source filter narrows list accurately to SSO, Local, and back to All auth sources.
    const authSourceSelect = screen.getByLabelText(/filter by auth source/i);
    await user.selectOptions(authSourceSelect, 'oidc');
    expect(screen.getByRole('article', { name: /user priya\.nair/i })).toBeInTheDocument();
    expect(screen.queryByRole('article', { name: /user casey\.admin/i })).not.toBeInTheDocument();

    await user.selectOptions(authSourceSelect, 'local');
    expect(screen.getByRole('article', { name: /user casey\.admin/i })).toBeInTheDocument();
    expect(screen.queryByRole('article', { name: /user priya\.nair/i })).not.toBeInTheDocument();

    await user.selectOptions(authSourceSelect, 'all');
    const ssoCardAfter = screen.getByRole('article', { name: /user priya\.nair/i });
    const localCardAfter = screen.getByRole('article', { name: /user casey\.admin/i });

    // More menu for SSO user soft-disables Reset password with accessible explanation.
    await user.click(
      within(ssoCardAfter).getByRole('button', { name: /more actions for priya\.nair/i }),
    );
    const ssoMenu = screen.getByRole('menu', { name: /more actions for priya\.nair/i });
    const ssoResetItem = within(ssoMenu).getByRole('menuitem', { name: /reset password/i });
    expect(ssoResetItem).not.toBeDisabled();
    expect(ssoResetItem).toHaveAttribute('aria-disabled', 'true');
    expect(ssoResetItem).toHaveAttribute('aria-describedby');
    expect(ssoResetItem).toHaveAccessibleDescription(
      'Password is managed by your SSO identity provider',
    );
    expect(ssoResetItem).toHaveTextContent(/managed by sso identity provider/i);

    await user.click(ssoResetItem);
    expect(
      within(ssoCardAfter).queryByRole('form', { name: /reset password/i }),
    ).not.toBeInTheDocument();
    await user.keyboard('{Escape}');

    // More menu for local user keeps Reset password enabled.
    await user.click(
      within(localCardAfter).getByRole('button', { name: /more actions for casey\.admin/i }),
    );
    const localMenu = screen.getByRole('menu', { name: /more actions for casey\.admin/i });
    const localResetItem = within(localMenu).getByRole('menuitem', { name: /reset password/i });
    expect(localResetItem).not.toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Escape}');

    // Edit panel for SSO user notes that IdP groups sync roles on sign-in.
    await user.click(
      within(ssoCardAfter).getByRole('button', { name: /edit access for priya\.nair/i }),
    );
    const editForm = within(ssoCardAfter).getByRole('form', {
      name: /edit access for priya\.nair/i,
    });
    expect(
      within(editForm).getByText(
        /sso-managed account: identity provider groups synchronize assigned roles on sign-in\./i,
      ),
    ).toBeInTheDocument();
  });

  it('exposes user group inheritance context via sr-only text without hover-only title attributes', async () => {
    renderAppAs('casey.admin', 'users');

    const userCards = await screen.findAllByRole('article', { name: /^user /i });
    const cardsWithGroups = userCards.filter((card) =>
      card.textContent?.includes('Inherited via '),
    );
    expect(cardsWithGroups.length).toBeGreaterThan(0);

    for (const card of cardsWithGroups) {
      const srNotes = within(card).getAllByText(/inherited via (?:oidc-synced|user) group/i);
      expect(srNotes.length).toBeGreaterThan(0);
      for (const srNote of srNotes) {
        expect(srNote).toHaveClass('sr-only');
        expect(srNote.parentElement).not.toHaveAttribute('title');
      }
    }
  });

  it('excludes platform-only worker:execute from RolesTab matrices and UsersTab permission override selector', async () => {
    const user = userEvent.setup();
    const initialState = createInitialMockState();
    const currentUsers: UserProfile[] = initialState.users.map((u) => toProfile(u, initialState));
    const adminUser = currentUsers.find((u) => u.username === 'casey.admin')!;

    server.use(
      http.get(`${API_BASE}/roles`, () => HttpResponse.json(initialState.roles)),
      http.get(`${API_BASE}/users`, () => HttpResponse.json(currentUsers)),
      http.get(`${API_BASE}/users/invitations`, () =>
        HttpResponse.json({ invitations: [], smtp_configured: false }),
      ),
    );

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <main id="main-content" tabIndex={-1}>
            <RolesTab permissions={PERMISSION_CATALOG} />
          </main>
        </QueryClientProvider>
      </LiveAnnouncerProvider>,
    );

    await user.click(await screen.findByRole('button', { name: /operator/i }));
    const editForm = screen.getByRole('form', { name: /edit role operator/i });
    expect(within(editForm).queryByText('worker:execute')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /new custom role/i }));
    const createRoleForm = screen.getByRole('form', { name: /create custom role/i });
    expect(within(createRoleForm).queryByText('worker:execute')).not.toBeInTheDocument();
    unmount();

    render(
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <main id="main-content" tabIndex={-1}>
            <UsersTab
              currentUserId={adminUser.id}
              callerPermissions={adminUser.permissions}
              permissions={PERMISSION_CATALOG}
            />
          </main>
        </QueryClientProvider>
      </LiveAnnouncerProvider>,
    );

    await user.click(await screen.findByRole('button', { name: /create manually/i }));
    const overrideSelect = screen.getByRole('combobox', { name: /override permission/i });
    const optionValues = Array.from(overrideSelect.querySelectorAll('option')).map((o) => o.value);
    expect(optionValues).not.toContain('worker:execute');
    expect(optionValues).toContain('runs:execute');
  });

  it('omits Workspaces tab and redirects direct ?tab=workspaces links for workspace-scoped admins while preserving it for platform admins', async () => {
    const user = userEvent.setup();
    const patSession = issueMockSession('pat.viewer');
    const adminSession = issueMockSession('casey.admin');
    const workspaceScopedAdminSession = {
      ...patSession,
      user: {
        ...patSession.user,
        roles: ['admin'],
        permissions: adminSession.user.permissions,
        is_platform_admin: false,
        active_workspace_id: '00000000-0000-0000-0000-000000000002',
      },
    };

    try {
      // 1. Direct URL to /users?tab=workspaces&openCreate=true for a workspace-scoped admin
      //    omits the Workspaces tab, falls back to Users, and never renders WorkspacesTab or the create modal.
      window.history.replaceState(null, '', '/users?tab=workspaces&openCreate=true');
      const wsAdminRender = render(<App initialSession={workspaceScopedAdminSession} />);

      const tabs = await screen.findAllByRole('tab');
      expect(tabs.map((t) => t.textContent)).toEqual([
        'Users',
        'Groups',
        'Roles & Permissions',
        'Applications',
        'SCIM Provisioning',
      ]);
      expect(screen.queryByRole('tab', { name: /^workspaces$/i })).not.toBeInTheDocument();
      expect(screen.getByRole('tab', { name: /^users$/i })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      expect(screen.queryByRole('heading', { name: /^workspaces$/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('dialog', { name: /new workspace/i })).not.toBeInTheDocument();
      await waitFor(() => {
        expect(window.location.search).toBe('?tab=users');
      });
      wsAdminRender.unmount();

      // 2. Direct URL to /users?tab=workspaces for a user without admin permissions shows PermissionGateNotice.
      window.history.replaceState(null, '', '/users?tab=workspaces');
      const viewerRender = render(<App initialSession={patSession} />);
      expect(await screen.findByText(/administrator permissions required/i)).toBeInTheDocument();
      expect(screen.queryByRole('tab', { name: /^workspaces$/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: /^workspaces$/i })).not.toBeInTheDocument();
      viewerRender.unmount();

      // 3. Platform admin (is_platform_admin: true) retains full access to the Workspaces tab.
      window.history.replaceState(null, '', '/users?tab=workspaces');
      renderAppAs('casey.admin');
      const workspacesTab = await screen.findByRole('tab', { name: /^workspaces$/i });
      expect(workspacesTab).toHaveAttribute('aria-selected', 'true');
      expect(await screen.findByRole('heading', { name: /^workspaces$/i })).toBeInTheDocument();

      // Verify MSW /auth/me scopes workspace-admin roles without setting is_platform_admin,
      // and rejects workspace creation with 403 Forbidden.
      const meRes = await fetch(`${API_BASE}/auth/me`, {
        headers: {
          authorization: `Bearer ${patSession.accessToken}`,
          'x-unbak-workspace': '00000000-0000-0000-0000-000000000002',
        },
      });
      expect(meRes.status).toBe(200);
      const scopedProfile = (await meRes.json()) as UserProfile;
      expect(scopedProfile.is_platform_admin).toBe(false);
      expect(scopedProfile.roles).toContain('admin');
      expect(scopedProfile.permissions).toContain('users:manage');

      const createWsRes = await fetch(`${API_BASE}/workspaces`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${patSession.accessToken}`,
          'x-unbak-workspace': '00000000-0000-0000-0000-000000000002',
        },
        body: JSON.stringify({ slug: 'blocked-ws', display_name: 'Blocked Workspace' }),
      });
      expect(createWsRes.status).toBe(403);

      // Platform admin can still switch away and back to Workspaces tab.
      await user.click(screen.getByRole('tab', { name: /^users$/i }));
      await user.click(workspacesTab);
      expect(workspacesTab).toHaveAttribute('aria-selected', 'true');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });
});
