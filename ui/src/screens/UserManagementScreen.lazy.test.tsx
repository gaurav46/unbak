import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import {
  MAX_LAZY_RETRIES,
  resetAllLazyLoaders,
  setLazyImportInterceptor,
} from '../lib/lazyWithRetry';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

const DEFERRED_TAB_CHUNK_IDS = new Set([
  'user-management-groups-tab',
  'user-management-roles-tab',
  'user-management-applications-tab',
  'user-management-scim-tab',
  'user-management-workspaces-tab',
]);

const USERS_TAB_CHILD_CHUNK_IDS = new Set([
  'user-management-create-user-form',
  'user-management-edit-user-access-panel',
  'user-management-reset-password-panel',
  'user-management-invite-user-form',
  'user-management-pending-invitations-card',
]);

const STATIC_VALUE_IMPORT_RE = /^\s*import\s+(?!type\b)[\s\S]*?\s+from\s+['"]([^'"]+)['"];?/gm;

describe('UserManagementScreen lazy-loaded tabs and UsersTab forms', () => {
  beforeEach(() => {
    resetAllLazyLoaders();
    setLazyImportInterceptor(null);
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    setLazyImportInterceptor(null);
    resetAllLazyLoaders();
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
  });

  it('keeps all access tabs and OidcStatusCard out of UserManagementScreen static imports, and keeps forms, invitations, and pqcChallenge out of UsersTab static imports', () => {
    const screenSource = readFileSync(
      resolve(process.cwd(), 'src/screens/UserManagementScreen.tsx'),
      'utf8',
    );
    const screenStaticSpecifiers = Array.from(
      screenSource.matchAll(STATIC_VALUE_IMPORT_RE),
      (m) => m[1],
    );

    expect(screenStaticSpecifiers).not.toContain('./user-management/UsersTab');
    expect(screenStaticSpecifiers).not.toContain('./user-management/OidcStatusCard');
    expect(screenStaticSpecifiers).not.toContain('./user-management/GroupsTab');
    expect(screenStaticSpecifiers).not.toContain('./user-management/RolesTab');
    expect(screenStaticSpecifiers).not.toContain('./user-management/ApplicationsTab');
    expect(screenStaticSpecifiers).not.toContain('./user-management/ScimProvisioningTab');
    expect(screenStaticSpecifiers).not.toContain('./user-management/WorkspacesTab');

    const usersTabSource = readFileSync(
      resolve(process.cwd(), 'src/screens/user-management/UsersTab.tsx'),
      'utf8',
    );
    const usersTabStaticSpecifiers = Array.from(
      usersTabSource.matchAll(STATIC_VALUE_IMPORT_RE),
      (m) => m[1],
    );

    expect(usersTabStaticSpecifiers).not.toContain('./InvitationsSection');
    expect(usersTabStaticSpecifiers).not.toContain('./InviteUserForm');
    expect(usersTabStaticSpecifiers).not.toContain('./PendingInvitationsCard');
    expect(usersTabStaticSpecifiers).not.toContain('./CreateUserForm');
    expect(usersTabStaticSpecifiers).not.toContain('./EditUserAccessPanel');
    expect(usersTabStaticSpecifiers).not.toContain('./ResetPasswordPanel');
    expect(usersTabStaticSpecifiers).not.toContain('../../lib/pqcChallenge');
    expect(usersTabStaticSpecifiers).not.toContain('./useUserAccessRbacState');
    expect(usersTabStaticSpecifiers).not.toContain('./rbacValidation');
  });

  it.each([
    { tab: 'groups', heading: /User Groups & Role Inheritance/i },
    { tab: 'roles', heading: /Role Definitions & Permission Matrix/i },
    { tab: 'workspaces', heading: /Workspaces/i },
    { tab: 'applications', heading: /Workspace OAuth2 Applications/i },
    { tab: 'scim', heading: /SCIM 2\.0 Endpoint/i },
  ])(
    'direct navigation to ?tab=$tab never invokes UsersTab or OidcStatusCard loaders',
    async ({ tab, heading }) => {
      const invokedIds: string[] = [];
      setLazyImportInterceptor((id, importer) => {
        if (id) invokedIds.push(id);
        return importer();
      });

      window.history.replaceState(null, '', `/users?tab=${tab}`);
      renderAppAs('casey.admin');

      expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
      expect(invokedIds).not.toContain('user-management-users-tab');
      expect(invokedIds).not.toContain('user-management-oidc-status-card');
    },
  );

  it('does not invoke deferred tab loaders or inactive form/invitation loaders on initial render of Users tab with no pending or expired invitations', async () => {
    server.use(
      http.get(`${API_BASE}/users/invitations`, () =>
        HttpResponse.json({ smtp_configured: false, invitations: [] }),
      ),
    );

    const invokedIds: string[] = [];
    setLazyImportInterceptor((id, importer) => {
      if (id) {
        invokedIds.push(id);
      }
      return importer();
    });

    renderAppAs('casey.admin', 'users');

    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Users$/i })).toHaveAttribute('aria-selected', 'true');

    const invokedDeferredTabs = invokedIds.filter((id) => DEFERRED_TAB_CHUNK_IDS.has(id));
    const invokedFormChunks = invokedIds.filter((id) => USERS_TAB_CHILD_CHUNK_IDS.has(id));
    expect(invokedDeferredTabs).toEqual([]);
    expect(invokedFormChunks).toEqual([]);
  });

  it('shows LazyInlineSection loading status while a deferred tab chunk loads and mounts it once resolved', async () => {
    const user = userEvent.setup();

    let resolveGroupsImport: (() => void) | null = null;
    const invokedDeferredIds: string[] = [];
    setLazyImportInterceptor((id, importer) => {
      if (id && DEFERRED_TAB_CHUNK_IDS.has(id)) {
        invokedDeferredIds.push(id);
      }
      if (id === 'user-management-groups-tab') {
        return new Promise((resolve, reject) => {
          resolveGroupsImport = () => {
            void importer().then(resolve, reject);
          };
        });
      }
      return importer();
    });

    renderAppAs('casey.admin', 'users');
    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /^Groups$/i }));

    const panel = screen.getByRole('tabpanel', { name: /^Groups$/i });
    expect(await within(panel).findByRole('status')).toHaveTextContent('Loading groups…');
    expect(invokedDeferredIds).toEqual(['user-management-groups-tab']);

    // Tab bar remains interactive while the lazy chunk is in flight.
    expect(screen.getByRole('tab', { name: /^Users$/i })).toBeEnabled();

    resolveGroupsImport!();
    expect(
      await within(panel).findByRole('heading', { name: /User Groups & Role Inheritance/i }),
    ).toBeInTheDocument();
  });

  it('isolates UsersTab chunk failure inside the Users tab panel and recovers on Try again without disrupting OidcStatusCard or the tab bar', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'user-management-users-tab') {
        attempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: UsersTab.js'),
          );
        }
      }
      return importer();
    });

    renderAppAs('casey.admin', 'users');

    const panel = await screen.findByRole('tabpanel', { name: /^Users$/i });
    const alert = await within(panel).findByRole('alert');
    await waitFor(() => {
      expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    });
    expect(alert).toHaveTextContent('Unable to load Users tab.');
    expect(screen.getByRole('tab', { name: /^Groups$/i })).toBeEnabled();

    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await within(panel).findByText('Casey Morales')).toBeInTheDocument();
  });

  it.each([
    {
      chunkId: 'user-management-groups-tab',
      tabName: /^Groups$/i,
      errorTitle: 'Unable to load Groups tab.',
      moduleFile: 'GroupsTab.js',
      loadedHeading: /User Groups & Role Inheritance/i,
    },
    {
      chunkId: 'user-management-roles-tab',
      tabName: /^Roles & Permissions$/i,
      errorTitle: 'Unable to load Roles & Permissions tab.',
      moduleFile: 'RolesTab.js',
      loadedHeading: /Role Definitions & Permission Matrix/i,
    },
    {
      chunkId: 'user-management-applications-tab',
      tabName: /^Applications$/i,
      errorTitle: 'Unable to load Applications tab.',
      moduleFile: 'ApplicationsTab.js',
      loadedHeading: /Workspace OAuth2 Applications/i,
    },
    {
      chunkId: 'user-management-scim-tab',
      tabName: /^SCIM Provisioning$/i,
      errorTitle: 'Unable to load SCIM Provisioning tab.',
      moduleFile: 'ScimProvisioningTab.js',
      loadedHeading: /SCIM 2\.0 Endpoint/i,
    },
  ])(
    'isolates $chunkId chunk failures inside the tab panel and recovers on Try again',
    async ({ chunkId, tabName, errorTitle, moduleFile, loadedHeading }) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const user = userEvent.setup();

      let shouldFail = true;
      let attempts = 0;
      setLazyImportInterceptor((id, importer) => {
        if (id === chunkId) {
          attempts += 1;
          if (shouldFail) {
            return Promise.reject(
              new TypeError(`Failed to fetch dynamically imported module: ${moduleFile}`),
            );
          }
        }
        return importer();
      });

      renderAppAs('casey.admin', 'users');
      expect(await screen.findByText('Casey Morales')).toBeInTheDocument();

      await user.click(screen.getByRole('tab', { name: tabName }));

      const panel = screen.getByRole('tabpanel', { name: tabName });
      const alert = await within(panel).findByRole('alert');
      await waitFor(() => {
        expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
      });
      expect(alert).toHaveTextContent(errorTitle);
      expect(alert).toHaveTextContent(
        'This section could not be loaded after a brief network interruption.',
      );

      // Tab bar remains interactive while the error boundary stays scoped to the tab panel.
      expect(screen.getByRole('tablist', { name: /Users and access sections/i })).toBeVisible();
      expect(screen.getByRole('tab', { name: /^Users$/i })).toBeEnabled();

      shouldFail = false;
      await user.click(within(alert).getByRole('button', { name: 'Try again' }));

      expect(
        await within(panel).findByRole('heading', { name: loadedHeading }),
      ).toBeInTheDocument();
    },
  );

  it('shows LazyInlineSection loading status, focuses the first control once resolved, and recovers on chunk failure for CreateUserForm, InviteUserForm, EditUserAccessPanel, and ResetPasswordPanel', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let pendingResolve: (() => void) | null = null;
    let deferredId: string | null = null;
    let failingId: string | null = null;

    setLazyImportInterceptor((id, importer) => {
      if (id && id === failingId) {
        return Promise.reject(
          new TypeError(`Failed to fetch dynamically imported module: ${id}.js`),
        );
      }
      if (id && id === deferredId) {
        return new Promise((resolve, reject) => {
          pendingResolve = () => {
            void importer().then(resolve, reject);
          };
        });
      }
      return importer();
    });

    renderAppAs('casey.admin', 'users');
    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();

    // 1. CreateUserForm: loading status -> resolves -> focuses first control -> Escape restores focus
    deferredId = 'user-management-create-user-form';
    const createTrigger = screen.getByRole('button', { name: /Create manually/i });
    await user.click(createTrigger);
    expect(await screen.findByText('Loading create user form…')).toBeInTheDocument();

    pendingResolve!();
    const createForm = await screen.findByRole('form', { name: /Create user/i });
    await waitFor(() => {
      expect(within(createForm).getByLabelText(/^Username$/i)).toHaveFocus();
    });
    await user.keyboard('{Escape}');
    expect(createTrigger).toHaveFocus();

    // 2. InviteUserForm: chunk failure -> isolated error boundary -> Try again recovers
    deferredId = null;
    failingId = 'user-management-invite-user-form';
    const inviteTrigger = screen.getByRole('button', { name: /Invite user/i });
    await user.click(inviteTrigger);
    const inviteAlert = await screen.findByRole('alert');
    expect(inviteAlert).toHaveTextContent('Unable to load Invite user form.');
    failingId = null;
    await user.click(within(inviteAlert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('form', { name: /Invite user/i })).toBeInTheDocument();
    await user.click(inviteTrigger);

    // 3. EditUserAccessPanel: loading status -> resolves -> focuses Display name -> Escape closes
    deferredId = 'user-management-edit-user-access-panel';
    const alexCard = screen.getByRole('article', { name: 'User alex.steward' });
    const editTrigger = within(alexCard).getByRole('button', { name: /Edit access/i });
    await user.click(editTrigger);
    expect(await within(alexCard).findByText('Loading access editor…')).toBeInTheDocument();

    pendingResolve!();
    const editForm = await within(alexCard).findByRole('form', {
      name: /Edit access for alex\.steward/i,
    });
    await waitFor(() => {
      expect(within(editForm).getByLabelText(/^Display name$/i)).toHaveFocus();
    });
    await user.keyboard('{Escape}');
    expect(editTrigger).toHaveFocus();

    // 4. ResetPasswordPanel: loading status -> resolves -> focuses New password input
    deferredId = 'user-management-reset-password-panel';
    await user.click(within(alexCard).getByRole('button', { name: /More actions/i }));
    await user.click(await screen.findByRole('menuitem', { name: /Reset password/i }));
    expect(await within(alexCard).findByText('Loading password reset form…')).toBeInTheDocument();

    pendingResolve!();
    const resetForm = await within(alexCard).findByRole('form', {
      name: /Reset password for alex\.steward/i,
    });
    await waitFor(() => {
      expect(within(resetForm).getByLabelText(/New password for alex\.steward/i)).toHaveFocus();
    });
  });

  it('resets a failed tab loader when switching away and back after connectivity returns', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'user-management-roles-tab' && shouldFail) {
        return Promise.reject(
          new TypeError('Failed to fetch dynamically imported module: RolesTab.js'),
        );
      }
      return importer();
    });

    renderAppAs('casey.admin', 'users');
    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /^Roles & Permissions$/i }));
    const rolesPanel = screen.getByRole('tabpanel', { name: /^Roles & Permissions$/i });
    expect(await within(rolesPanel).findByRole('alert')).toHaveTextContent(
      'Unable to load Roles & Permissions tab.',
    );

    // Switch back to the default Users tab; unmount cleanup calls resetIfFailed().
    await user.click(screen.getByRole('tab', { name: /^Users$/i }));
    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();

    // Restore connectivity and switch back to Roles & Permissions.
    shouldFail = false;
    await user.click(screen.getByRole('tab', { name: /^Roles & Permissions$/i }));
    const recoveredPanel = screen.getByRole('tabpanel', { name: /^Roles & Permissions$/i });
    expect(
      await within(recoveredPanel).findByRole('heading', {
        name: /Role Definitions & Permission Matrix/i,
      }),
    ).toBeInTheDocument();
  });
});
