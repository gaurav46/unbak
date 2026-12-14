import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { App } from '../App';
import { formatTimestamp } from '../lib/format';
import * as pqcVerifyClient from '../lib/pqcVerifyClient';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

describe('UserManagementScreen (Users, Custom Roles, Permissions & Post-Quantum Security)', () => {
  it('blocks non-admin Viewer with clear notice while displaying own effective permissions', async () => {
    renderAppAs('pat.viewer', 'users');

    expect(await screen.findByText(/administrator permissions required/i)).toBeInTheDocument();
    const myPerms = screen.getByRole('list', { name: /your effective permissions/i });
    expect(within(myPerms).getByText('catalog:read')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /^users$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /roles & permissions/i })).not.toBeInTheDocument();
  });

  it('gives Approver read-only access to the Post-Quantum Security & Audit tab without key rotation', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'users');

    expect(
      await screen.findByRole('tab', { name: /post-quantum security & audit/i }),
    ).toHaveAttribute('aria-selected', 'true');
    expect(
      screen.queryByRole('form', { name: /rotate post-quantum keys/i }),
    ).not.toBeInTheDocument();

    // Wait for seeded ML-DSA-65 audit entries to load, then verify locally in browser!
    expect(await screen.findByText('system.pqc.bootstrap')).toBeInTheDocument();

    const clientStatus = screen.getByTestId('client-verify-status');
    expect(clientStatus).toHaveAttribute('role', 'status');
    expect(clientStatus).toHaveAttribute('aria-live', 'polite');
    expect(clientStatus).toHaveAttribute('aria-atomic', 'true');
    expect(clientStatus).toBeEmptyDOMElement();

    const serverStatus = screen.getByTestId('server-verify-status');
    expect(serverStatus).toHaveAttribute('role', 'status');
    expect(serverStatus).toHaveAttribute('aria-live', 'polite');
    expect(serverStatus).toHaveAttribute('aria-atomic', 'true');
    expect(serverStatus).toBeEmptyDOMElement();

    await user.click(
      screen.getByRole('button', { name: /verify ml-dsa-65 signatures \(client-side\)/i }),
    );
    await waitFor(() => {
      expect(clientStatus).toHaveTextContent(/audit signatures verified locally in browser/i);
    });
    expect(screen.getByTestId('client-verify-status')).toBe(clientStatus);

    await user.click(screen.getByRole('button', { name: /server verify/i }));
    await waitFor(() => {
      expect(serverStatus).toHaveTextContent(/server cryptographic audit verification/i);
    });
    expect(screen.getByTestId('server-verify-status')).toBe(serverStatus);
  });

  it('lets Admin filter, create (ML-KEM-768), edit access with overrides, reset password, revoke sessions, deactivate, and delete users', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();
    expect(
      screen.getByText(/end-to-end nist post-quantum cryptography active/i),
    ).toBeInTheDocument();

    // Self-lockout UI protection on Casey's own card.
    const selfCard = screen.getByRole('article', { name: /user casey\.admin/i });
    expect(within(selfCard).getByRole('button', { name: /deactivate/i })).toBeDisabled();
    expect(within(selfCard).getByRole('button', { name: /delete/i })).toBeDisabled();

    // Search & filter controls.
    await user.type(screen.getByLabelText(/search users/i), 'morgan');
    expect(screen.getByRole('article', { name: /user morgan\.approver/i })).toBeInTheDocument();
    expect(screen.queryByRole('article', { name: /user pat\.viewer/i })).not.toBeInTheDocument();
    await user.clear(screen.getByLabelText(/search users/i));

    // Create a new user with high-risk role guardrail + permission override.
    await user.click(screen.getByRole('button', { name: /new user/i }));
    const createForm = screen.getByRole('form', { name: /create user/i });
    await user.type(within(createForm).getByLabelText(/^username$/i), 'taylor.auditor');
    await user.type(within(createForm).getByLabelText(/display name/i), 'Taylor Auditor');
    await user.type(within(createForm).getByLabelText(/initial password/i), 'synthetic-pqc-pass-9');

    // Add explicit grant override for audit:read.
    await user.selectOptions(
      within(createForm).getByLabelText(/override permission/i),
      'audit:read',
    );
    await user.selectOptions(within(createForm).getByLabelText(/override effect/i), 'grant');
    await user.type(within(createForm).getByLabelText(/override reason/i), 'Q4 audit');
    await user.click(within(createForm).getByRole('button', { name: /add override/i }));

    // Selecting Approver triggers high-risk warning & requires explicit checkbox.
    await user.click(within(createForm).getByLabelText(/^approver$/i));
    await user.click(
      within(createForm).getByRole('button', { name: /create user \(ml-kem-768\)/i }),
    );
    expect(
      await within(createForm).findByText(/confirm granting high-risk permissions/i),
    ).toBeInTheDocument();

    await user.click(within(createForm).getByLabelText(/i confirm granting these high-risk/i));
    await user.click(
      within(createForm).getByRole('button', { name: /create user \(ml-kem-768\)/i }),
    );

    expect(
      await screen.findByText(
        /created user taylor\.auditor with ml-kem-768 protected credentials/i,
      ),
    ).toBeInTheDocument();

    // Edit taylor.auditor's access: add a deny override on samples:unmask & inspect preview.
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

    // Reset password via ML-KEM-768.
    await user.click(within(taylorCard).getByRole('button', { name: /reset password/i }));
    const resetForm = within(taylorCard).getByRole('form', {
      name: /reset password for taylor\.auditor/i,
    });
    await user.type(
      within(resetForm).getByLabelText(/new password for taylor\.auditor/i),
      'synthetic-rotated-99',
    );
    await user.click(
      within(resetForm).getByRole('button', { name: /set password \(ml-kem-768\)/i }),
    );
    expect(
      await screen.findByText(/reset password for taylor\.auditor via ml-kem-768/i),
    ).toBeInTheDocument();

    // Revoke sessions, deactivate, reactivate, and delete.
    await user.click(within(taylorCard).getByRole('button', { name: /revoke sessions/i }));
    expect(
      await screen.findByText(/revoked 0 active session\(s\) for taylor\.auditor/i),
    ).toBeInTheDocument();

    await user.click(within(taylorCard).getByRole('button', { name: /deactivate/i }));
    expect(await screen.findByText(/deactivated taylor\.auditor/i)).toBeInTheDocument();

    await user.click(within(taylorCard).getByRole('button', { name: /activate/i }));
    expect(await screen.findByText(/reactivated taylor\.auditor/i)).toBeInTheDocument();

    await user.click(within(taylorCard).getByRole('button', { name: /^delete$/i }));
    await user.click(within(taylorCard).getByRole('button', { name: /confirm delete/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('article', { name: /user taylor\.auditor/i }),
      ).not.toBeInTheDocument();
    });
  });

  it('lets Admin create custom roles, customize granular permissions with guardrails, and delete unassigned custom roles', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    await user.click(await screen.findByRole('tab', { name: /roles & permissions/i }));
    expect(await screen.findByText(/role definitions & permission matrix/i)).toBeInTheDocument();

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

    // Edit newly created custom role: add high-risk permission `keys:manage` with confirmation!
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

  it('lets Admin rotate ML-KEM-768 & ML-DSA-65 keys and verify all pre- and post-rotation audit signatures locally', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    await user.click(await screen.findByRole('tab', { name: /post-quantum security & audit/i }));
    const activeKeysRegion = await screen.findByRole('region', {
      name: /active post-quantum keys/i,
    });
    expect(within(activeKeysRegion).getByText('pqc-kem-v1')).toBeInTheDocument();
    expect(within(activeKeysRegion).getByText('pqc-audit-v1')).toBeInTheDocument();

    const rotateForm = screen.getByRole('form', { name: /rotate post-quantum keys/i });
    await user.type(
      within(rotateForm).getByLabelText(/rotation justification/i),
      'Scheduled Q4 NIST PQC rotation',
    );
    await user.click(within(rotateForm).getByRole('button', { name: /rotate pqc keys/i }));

    expect(await screen.findByText(/rotated pqc keys cleanly/i)).toBeInTheDocument();
    expect(within(activeKeysRegion).getByText('pqc-kem-v2')).toBeInTheDocument();
    expect(within(activeKeysRegion).getByText('pqc-audit-v2')).toBeInTheDocument();
    expect(screen.getByText(/retired ml-dsa-65 verifying keys/i)).toBeInTheDocument();

    // Verify all entries (both v1-signed and v2-signed) client-side via @noble/post-quantum!
    await user.click(
      screen.getByRole('button', { name: /verify ml-dsa-65 signatures \(client-side\)/i }),
    );
    expect(
      await screen.findByText(/audit signatures verified locally in browser/i),
    ).toBeInTheDocument();
    expect(screen.getAllByText('ML-DSA-65 valid').length).toBeGreaterThanOrEqual(3);

    // Format timestamp fallback edge case coverage.
    expect(formatTimestamp('not-a-date')).toBe('not-a-date');
    expect(formatTimestamp('2026-12-07T09:00:00Z')).toBe('2026-12-07 09:00:00 UTC');
  });

  it('maintains keyboard focus, disclosure ARIA state, role aria-pressed, and role fieldsets across Users & Roles tabs', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    await screen.findByText('Alex Chen');

    // New user disclosure: aria-expanded, aria-controls, fieldset/legend, Cancel & Escape focus return.
    const newUserBtn = screen.getByRole('button', { name: /new user/i });
    expect(newUserBtn).toHaveAttribute('aria-expanded', 'false');
    const newUserPanelId = newUserBtn.getAttribute('aria-controls');
    expect(newUserPanelId).toBeTruthy();

    await user.click(newUserBtn);
    expect(newUserBtn).toHaveAttribute('aria-expanded', 'true');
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

    // Reset password disclosure on Alex Chen's card.
    const resetBtn = within(alexCard).getByRole('button', { name: /reset password/i });
    expect(resetBtn).toHaveAttribute('aria-expanded', 'false');
    await user.click(resetBtn);
    expect(resetBtn).toHaveAttribute('aria-expanded', 'true');
    expect(within(alexCard).getByLabelText(/new password for alex\.steward/i)).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(resetBtn).toHaveAttribute('aria-expanded', 'false');
    expect(resetBtn).toHaveFocus();

    // Inline delete confirmation on Alex Chen's card: focus moves to Cancel, returns to Delete on Cancel/Escape,
    // and moves to visible status banner on Confirm delete.
    const deleteBtn = within(alexCard).getByRole('button', { name: /^delete$/i });
    await user.click(deleteBtn);
    expect(within(alexCard).getByRole('button', { name: /^cancel$/i })).toHaveFocus();

    await user.click(within(alexCard).getByRole('button', { name: /^cancel$/i }));
    expect(within(alexCard).getByRole('button', { name: /^delete$/i })).toHaveFocus();

    await user.click(within(alexCard).getByRole('button', { name: /^delete$/i }));
    await user.keyboard('{Escape}');
    expect(within(alexCard).getByRole('button', { name: /^delete$/i })).toHaveFocus();

    await user.click(within(alexCard).getByRole('button', { name: /^delete$/i }));
    await user.click(within(alexCard).getByRole('button', { name: /confirm delete/i }));
    const userDeletedStatus = await within(screen.getByRole('main')).findByRole('status');
    expect(userDeletedStatus).toHaveTextContent(/deleted user alex\.steward/i);
    expect(userDeletedStatus).toHaveFocus();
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
    const roleDeletedStatus = await within(screen.getByRole('main')).findByRole('status');
    expect(roleDeletedStatus).toHaveTextContent(/deleted custom role "keyboard auditor"/i);
    expect(roleDeletedStatus).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('paginates the audit log and warns when client-side verification checks only a partial page', async () => {
    const user = userEvent.setup();
    const seenQueries: { limit: string | null; offset: string | null }[] = [];

    server.use(
      http.get(`${API_BASE}/audit`, ({ request }) => {
        const url = new URL(request.url);
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10);
        const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
        seenQueries.push({
          limit: url.searchParams.get('limit'),
          offset: url.searchParams.get('offset'),
        });
        const total = 150;
        const pageEntries =
          offset === 0
            ? [
                {
                  id: 'audit-page-1-entry',
                  seq: 1,
                  actor_id: null,
                  actor_role: 'admin',
                  action: 'audit.page1.event',
                  resource_kind: 'doc',
                  resource_id: 'dbo.page1_doc',
                  metadata: {},
                  prev_hash: '0'.repeat(64),
                  entry_hash: 'a'.repeat(64),
                  pqc_key_id: null,
                  pqc_algorithm: null,
                  pqc_signature_b64: null,
                  occurred_at: '2026-12-07T09:00:00Z',
                },
              ]
            : [
                {
                  id: 'audit-page-2-entry',
                  seq: 101,
                  actor_id: null,
                  actor_role: 'admin',
                  action: 'audit.page2.event',
                  resource_kind: 'doc',
                  resource_id: 'dbo.page2_doc',
                  metadata: {},
                  prev_hash: 'a'.repeat(64),
                  entry_hash: 'b'.repeat(64),
                  pqc_key_id: null,
                  pqc_algorithm: null,
                  pqc_signature_b64: null,
                  occurred_at: '2026-12-07T10:00:00Z',
                },
              ];

        return HttpResponse.json({
          chain_valid: true,
          pqc_verified: true,
          entries: pageEntries,
          total,
          limit,
          offset,
          has_more: offset + limit < total,
        });
      }),
    );

    renderAppAs('morgan.approver', 'users');

    expect(await screen.findByText('audit.page1.event')).toBeInTheDocument();
    expect(
      screen.getByText(/client-side verification checks only the currently loaded page/i),
    ).toBeInTheDocument();

    const paginationNav = screen.getByRole('navigation', { name: /audit log pagination/i });
    expect(within(paginationNav).getByRole('button', { name: /^previous$/i })).toBeDisabled();
    expect(within(paginationNav).getByRole('button', { name: /^next$/i })).toBeEnabled();

    await user.click(
      screen.getByRole('button', { name: /verify ml-dsa-65 signatures \(client-side\)/i }),
    );
    expect(
      await screen.findByText(
        /audit signatures on this page verified locally in browser \(150 total entries/i,
      ),
    ).toBeInTheDocument();

    await user.click(within(paginationNav).getByRole('button', { name: /^next$/i }));
    expect(await screen.findByText('audit.page2.event')).toBeInTheDocument();
    expect(
      screen.queryByText(/audit signatures on this page verified locally in browser/i),
    ).not.toBeInTheDocument();
    const page2Nav = screen.getByRole('navigation', { name: /audit log pagination/i });
    expect(within(page2Nav).getByRole('button', { name: /^previous$/i })).toBeEnabled();
    expect(within(page2Nav).getByRole('button', { name: /^next$/i })).toBeDisabled();
    expect(seenQueries).toContainEqual({ limit: '100', offset: '0' });
    expect(seenQueries).toContainEqual({ limit: '100', offset: '100' });
  });

  it('hides partial-page range and banner while page 2 is loading or fails with 429', async () => {
    const user = userEvent.setup();
    let resolvePage2: (() => void) | null = null;
    const page2Pending = new Promise<void>((resolve) => {
      resolvePage2 = resolve;
    });

    server.use(
      http.get(`${API_BASE}/audit`, async ({ request }) => {
        const url = new URL(request.url);
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10);
        const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
        if (offset === 0) {
          return HttpResponse.json({
            chain_valid: true,
            pqc_verified: true,
            entries: [
              {
                id: 'audit-page-1-entry',
                seq: 1,
                actor_id: null,
                actor_role: 'admin',
                action: 'audit.page1.event',
                resource_kind: 'doc',
                resource_id: 'dbo.page1_doc',
                metadata: {},
                prev_hash: '0'.repeat(64),
                entry_hash: 'a'.repeat(64),
                pqc_key_id: null,
                pqc_algorithm: null,
                pqc_signature_b64: null,
                occurred_at: '2026-12-07T09:00:00Z',
              },
            ],
            total: 150,
            limit,
            offset: 0,
            has_more: true,
          });
        }

        await page2Pending;
        return HttpResponse.json(
          {
            error: {
              code: 'too_many_requests',
              message: 'Audit verification busy; please retry shortly.',
            },
          },
          { status: 429 },
        );
      }),
    );

    renderAppAs('morgan.approver', 'users');

    expect(await screen.findByText('audit.page1.event')).toBeInTheDocument();
    const paginationNav = screen.getByRole('navigation', { name: /audit log pagination/i });

    await user.click(within(paginationNav).getByRole('button', { name: /^next$/i }));

    // While page 2 is loading, partial-page header range and note must not render bogus 0–100 of 0 values.
    expect(await screen.findByText(/loading audit log/i)).toBeInTheDocument();
    expect(screen.queryByText(/showing 0–100 of 0 entries/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/viewing page 2 of 1/i)).not.toBeInTheDocument();

    // When page 2 fails with 429, show error alert and still suppress the partial-page banner/range.
    resolvePage2!();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/audit verification busy/i);
    expect(screen.queryByText(/showing 0–100 of 0 entries/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/viewing page 2 of 1/i)).not.toBeInTheDocument();
  });

  it('disables client verify while in flight and aborts pending verification on key rotation or unmount', async () => {
    const user = userEvent.setup();
    const signals: Array<AbortSignal | undefined> = [];
    let resolvePending: ((value: pqcVerifyClient.ClientAuditVerifyResult) => void) | null = null;

    const spy = vi
      .spyOn(pqcVerifyClient, 'verifyAuditEntriesInWorker')
      .mockImplementation((_entries, _keysById, signal) => {
        signals.push(signal);
        return new Promise((resolve, reject) => {
          resolvePending = resolve;
          signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      });

    try {
      const rendered = renderAppAs('casey.admin', 'users');
      await user.click(await screen.findByRole('tab', { name: /post-quantum security & audit/i }));
      expect(await screen.findByText('system.pqc.bootstrap')).toBeInTheDocument();

      const verifyBtn = screen.getByRole('button', {
        name: /verify ml-dsa-65 signatures \(client-side\)/i,
      });
      await user.click(verifyBtn);

      expect(verifyBtn).toBeDisabled();
      expect(verifyBtn).toHaveAttribute('aria-busy', 'true');
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(false);

      // Rotate PQC keys while verification is in flight -> aborts first run and keeps banner absent.
      const rotateForm = screen.getByRole('form', { name: /rotate post-quantum keys/i });
      await user.type(
        within(rotateForm).getByLabelText(/rotation justification/i),
        'Rotate mid-verify',
      );
      await user.click(within(rotateForm).getByRole('button', { name: /rotate pqc keys/i }));

      expect(await screen.findByText(/rotated pqc keys cleanly/i)).toBeInTheDocument();
      expect(signals[0]?.aborted).toBe(true);
      expect(verifyBtn).toBeEnabled();
      expect(
        screen.queryByText(/audit signatures verified locally in browser/i),
      ).not.toBeInTheDocument();

      // Start a second verification and resolve it cleanly.
      await user.click(verifyBtn);
      expect(verifyBtn).toBeDisabled();
      expect(signals).toHaveLength(2);
      resolvePending!({
        checked: 2,
        validCount: 2,
        allValid: true,
        bySeq: new Map([
          [1, true],
          [2, true],
        ]),
      });

      expect(
        await screen.findByText(/audit signatures verified locally in browser/i),
      ).toBeInTheDocument();
      expect(verifyBtn).toBeEnabled();

      // Start a third verification and unmount -> aborts cleanly.
      await user.click(verifyBtn);
      expect(signals).toHaveLength(3);
      expect(signals[2]?.aborted).toBe(false);
      rendered.unmount();
      expect(signals[2]?.aborted).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('clears stale verified banner and surfaces an accessible alert on non-abort verification failure', async () => {
    const user = userEvent.setup();
    let shouldFail = false;

    const spy = vi.spyOn(pqcVerifyClient, 'verifyAuditEntriesInWorker').mockImplementation(() => {
      if (shouldFail) {
        return Promise.reject(new Error('Worker verification crashed'));
      }
      return Promise.resolve({
        checked: 2,
        validCount: 2,
        allValid: true,
        bySeq: new Map([
          [1, true],
          [2, true],
        ]),
      });
    });

    try {
      renderAppAs('morgan.approver', 'users');
      expect(await screen.findByText('system.pqc.bootstrap')).toBeInTheDocument();

      const verifyBtn = screen.getByRole('button', {
        name: /verify ml-dsa-65 signatures \(client-side\)/i,
      });

      // First run succeeds -> green status banner appears.
      await user.click(verifyBtn);
      expect(
        await screen.findByText(/audit signatures verified locally in browser/i),
      ).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      // Second run rejects with a non-abort error -> stale verified banner is cleared and alert is shown.
      shouldFail = true;
      await user.click(verifyBtn);
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(/worker verification crashed/i);
      expect(
        screen.queryByText(/audit signatures verified locally in browser/i),
      ).not.toBeInTheDocument();
      expect(verifyBtn).toBeEnabled();
    } finally {
      spy.mockRestore();
    }
  });

  it('supports keyboard tab switching, valid heading order, and semantic container roles for Admin', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const usersTab = await screen.findByRole('tab', { name: /^users$/i });
    const rolesTab = screen.getByRole('tab', { name: /roles & permissions/i });
    const pqcTab = screen.getByRole('tab', { name: /post-quantum security & audit/i });

    expect(usersTab).toHaveAttribute('aria-selected', 'true');
    expect(usersTab).toHaveAttribute('tabindex', '0');
    expect(rolesTab).toHaveAttribute('tabindex', '-1');
    expect(pqcTab).toHaveAttribute('tabindex', '-1');

    // UsersTab: sr-only h2 precedes card h3 and CreateUserForm h3, and User accounts is a region.
    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();
    const usersPanel = screen.getByRole('tabpanel', { name: /^users$/i });
    expect(usersPanel).toHaveAttribute('tabindex', '0');
    const userAccountsRegion = within(usersPanel).getByRole('region', { name: /user accounts/i });
    expect(userAccountsRegion).toBeInTheDocument();

    await user.click(within(usersPanel).getByRole('button', { name: /new user/i }));
    const usersHeadings = within(usersPanel).getAllByRole('heading');
    expect(usersHeadings[0]?.tagName).toBe('H2');
    expect(usersHeadings[0]).toHaveTextContent('User accounts');
    expect(usersHeadings.some((h) => h.tagName === 'H3')).toBe(true);
    const firstH3Index = usersHeadings.findIndex((h) => h.tagName === 'H3');
    expect(firstH3Index).toBeGreaterThan(0);

    // ArrowRight switches to Roles & Permissions and moves focus.
    usersTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(rolesTab).toHaveFocus();
    expect(rolesTab).toHaveAttribute('aria-selected', 'true');
    expect(rolesTab).toHaveAttribute('tabindex', '0');
    expect(usersTab).toHaveAttribute('tabindex', '-1');

    const rolesPanel = await screen.findByRole('tabpanel', { name: /roles & permissions/i });
    expect(
      await within(rolesPanel).findByRole('group', { name: /role list/i }),
    ).toBeInTheDocument();
    expect(
      within(rolesPanel).getByRole('group', { name: /permission matrix/i }),
    ).toBeInTheDocument();

    // ArrowRight switches to Post-Quantum Security & Audit, where section headings are h2.
    await user.keyboard('{ArrowRight}');
    expect(pqcTab).toHaveFocus();
    expect(pqcTab).toHaveAttribute('aria-selected', 'true');

    const pqcPanel = await screen.findByRole('tabpanel', {
      name: /post-quantum security & audit/i,
    });
    expect(
      await within(pqcPanel).findByRole('heading', { level: 2, name: /rotate post-quantum keys/i }),
    ).toBeInTheDocument();
    expect(
      within(pqcPanel).getByRole('heading', { level: 2, name: /tamper-evident audit log/i }),
    ).toBeInTheDocument();

    // ArrowRight wraps around to Users; End jumps to last tab; Home jumps back to first tab.
    await user.keyboard('{ArrowRight}');
    expect(usersTab).toHaveFocus();
    expect(usersTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{End}');
    expect(pqcTab).toHaveFocus();
    expect(pqcTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{Home}');
    expect(usersTab).toHaveFocus();
    expect(usersTab).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps focus on the single tab for Approver on arrow, Home, and End keys', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'users');

    const pqcTab = await screen.findByRole('tab', { name: /post-quantum security & audit/i });
    expect(pqcTab).toHaveAttribute('aria-selected', 'true');
    expect(pqcTab).toHaveAttribute('tabindex', '0');

    pqcTab.focus();
    for (const key of ['{ArrowRight}', '{ArrowLeft}', '{Home}', '{End}']) {
      await user.keyboard(key);
      expect(pqcTab).toHaveFocus();
      expect(pqcTab).toHaveAttribute('aria-selected', 'true');
    }

    const pqcPanel = screen.getByRole('tabpanel', { name: /post-quantum security & audit/i });
    expect(
      await within(pqcPanel).findByRole('heading', { level: 2, name: /tamper-evident audit log/i }),
    ).toBeInTheDocument();
  });

  it('adds, overwrites, and removes permission overrides in create and edit user forms', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    expect(await screen.findByText('Alex Chen')).toBeInTheDocument();

    // CreateUserForm: defaults to grant, supports add, overwrite (replacing previous entry & clearing reason), and remove.
    await user.click(screen.getByRole('button', { name: /new user/i }));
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

    // Overwrite same permission with deny effect -> single chip updated, reason cleared.
    await user.selectOptions(createEffectSelect, 'deny');
    await user.type(createReasonInput, 'Revoke audit grant');
    await user.click(addOverrideBtn);

    expect(createReasonInput).toHaveValue('');
    const overwrittenCreateRemoveBtns = within(createForm).getAllByRole('button', {
      name: /remove override audit:read/i,
    });
    expect(overwrittenCreateRemoveBtns).toHaveLength(1);
    expect(overwrittenCreateRemoveBtns[0]?.parentElement).toHaveTextContent('−audit:read');

    // Remove the override chip.
    await user.click(overwrittenCreateRemoveBtns[0]!);
    expect(
      within(createForm).queryByRole('button', { name: /remove override audit:read/i }),
    ).not.toBeInTheDocument();

    await user.click(within(createForm).getByRole('button', { name: /^cancel$/i }));

    // EditUserAccessPanel: defaults to deny, supports add, overwrite, remove, and cancel discards unsaved edits.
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

    // Overwrite same permission with grant effect -> single chip updated, reason cleared.
    await user.selectOptions(editEffectSelect, 'grant');
    await user.type(editReasonInput, 'Temporary unmask approval');
    await user.click(applyOverrideBtn);

    expect(editReasonInput).toHaveValue('');
    const overwrittenEditRemoveBtns = within(editForm).getAllByRole('button', {
      name: /remove samples:unmask override/i,
    });
    expect(overwrittenEditRemoveBtns).toHaveLength(1);
    expect(overwrittenEditRemoveBtns[0]?.parentElement).toHaveTextContent('+samples:unmask');

    // Remove the override chip, then add another and cancel to ensure unsaved edits are discarded.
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
    await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
    const reopenedEditForm = within(alexCard).getByRole('form', {
      name: /edit access for alex\.steward/i,
    });
    expect(
      within(reopenedEditForm).queryByRole('button', { name: /remove audit:read override/i }),
    ).not.toBeInTheDocument();
  });

  it('renders Post-quantum transport status on LoginScreen as a semantic region', async () => {
    render(<App />);
    expect(
      await screen.findByRole('region', { name: /post-quantum transport status/i }),
    ).toBeInTheDocument();
  });

  it('exposes LoadingStatus with role="status" while user directory, role definitions, and audit log load', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/users`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/roles`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/audit`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return HttpResponse.json({
          entries: [],
          total: 0,
          limit: 50,
          offset: 0,
          chain_valid: true,
          pqc_verified: true,
        });
      }),
    );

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

    await user.click(screen.getByRole('tab', { name: /post-quantum security & audit/i }));
    const auditLoading = await screen.findByText(/loading audit log…/i);
    expect(auditLoading).toHaveAttribute('role', 'status');
    expect(auditLoading).toHaveAttribute('aria-live', 'polite');
    expect(auditLoading).toHaveAttribute('aria-atomic', 'true');
  });

  it('filters audit entries, shows filtered verification scope banner, resets filters, and exports CSV/JSON', async () => {
    const user = userEvent.setup();
    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:mock-audit-export');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    try {
      server.use(
        http.get(`${API_BASE}/roles`, () =>
          HttpResponse.json([
            {
              id: '00000000-0000-4000-8002-000000000099',
              name: 'compliance_auditor',
              display_name: 'Compliance Auditor',
              description: 'Custom read-only compliance auditor role',
              is_builtin: false,
              permissions: ['audit:read'],
              user_count: 1,
              created_at: '2026-12-06T00:00:00Z',
              updated_at: '2026-12-06T00:00:00Z',
            },
          ]),
        ),
      );
      renderAppAs('casey.admin', 'users');

      await user.click(await screen.findByRole('tab', { name: /post-quantum security & audit/i }));
      const auditSection = await screen.findByRole('region', {
        name: /post-quantum signed audit log/i,
      });

      await within(auditSection).findByText(/intact & pqc-signed/i);

      // Custom roles from useRoles() are populated dynamically in the Actor role filter.
      const actorRoleSelect = within(auditSection).getByLabelText(/^actor role$/i);
      expect(
        await within(actorRoleSelect).findByRole('option', { name: /compliance auditor/i }),
      ).toBeInTheDocument();

      // Filter by action = policy.version.approve and actor role = approver.
      await user.selectOptions(
        within(auditSection).getByLabelText(/^action$/i),
        'policy.version.approve',
      );
      await user.selectOptions(actorRoleSelect, 'approver');

      // Filtered verification scope banner must warn that client-side verification covers only visible filtered entries.
      expect(
        await within(auditSection).findByText(
          /client-side ml-dsa-65 verification covers only the visible filtered entries/i,
        ),
      ).toBeInTheDocument();
      // Must match >= 1 real audit entry (not 0 matching entries).
      expect(await within(auditSection).findByText(/1 matching entry/i)).toBeInTheDocument();
      expect(
        within(auditSection).getAllByText('policy.version.approve', { selector: 'span' }).length,
      ).toBeGreaterThanOrEqual(1);

      // Export CSV and JSON trigger blob downloads.
      await user.click(within(auditSection).getByRole('button', { name: /export csv/i }));
      await waitFor(() => {
        expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      });
      await user.click(within(auditSection).getByRole('button', { name: /export json/i }));
      await waitFor(() => {
        expect(createObjectUrlSpy).toHaveBeenCalledTimes(2);
      });

      // Surface X-Audit-Export-Truncated warning notice when an export is capped.
      server.use(
        http.get(`${API_BASE}/audit/export`, () => {
          return new HttpResponse('seq,action\r\n1,policy.version.approve\r\n', {
            status: 200,
            headers: {
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': 'attachment; filename="unbak-audit-log.csv"',
              'X-Audit-Export-Truncated': 'true',
            },
          });
        }),
      );
      await user.click(within(auditSection).getByRole('button', { name: /export csv/i }));
      expect(
        await within(auditSection).findByText(
          /audit export was capped at the server export limit/i,
        ),
      ).toBeInTheDocument();

      // Invalid date range shows clear alert.
      await user.type(within(auditSection).getByLabelText(/start date/i), '2026-12-20');
      await user.type(within(auditSection).getByLabelText(/end date/i), '2026-12-01');
      expect(await within(auditSection).findByRole('alert')).toHaveTextContent(
        /start date must be on or before end date/i,
      );

      // Reset filters clears all filter controls and restores the unfiltered audit log including audit.export entries.
      await user.click(within(auditSection).getByRole('button', { name: /reset filters/i }));
      expect(within(auditSection).getByLabelText(/^action$/i)).toHaveValue('');
      expect(within(auditSection).getByLabelText(/^resource$/i)).toHaveValue('');
      expect(within(auditSection).getByLabelText(/^actor role$/i)).toHaveValue('');
      expect(within(auditSection).getByLabelText(/start date/i)).toHaveValue('');
      expect(within(auditSection).getByLabelText(/end date/i)).toHaveValue('');
      expect(
        await within(auditSection).findAllByText('audit.export', { selector: 'span' }),
      ).toHaveLength(2);
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      anchorClickSpy.mockRestore();
    }
  });

  it('shows Delegated tag & separation-of-duties notice for Approver, disables self-escalation controls, and mirrors server RBAC checks in MSW', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();

    // 1. CreateUserForm tags Approver as Delegated and shows the separation-of-duties notice.
    await user.click(screen.getByRole('button', { name: /new user/i }));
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
});
