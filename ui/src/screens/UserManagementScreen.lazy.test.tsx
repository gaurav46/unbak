import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_LAZY_RETRIES,
  resetAllLazyLoaders,
  setLazyImportInterceptor,
} from '../lib/lazyWithRetry';
import { renderAppAs } from '../test/renderApp';

const DEFERRED_TAB_CHUNK_IDS = new Set([
  'user-management-groups-tab',
  'user-management-roles-tab',
  'user-management-applications-tab',
  'user-management-scim-tab',
]);

describe('UserManagementScreen lazy-loaded tabs', () => {
  beforeEach(() => {
    resetAllLazyLoaders();
    setLazyImportInterceptor(null);
  });

  afterEach(() => {
    setLazyImportInterceptor(null);
    resetAllLazyLoaders();
    vi.restoreAllMocks();
  });

  it('keeps GroupsTab, RolesTab, ApplicationsTab, and ScimProvisioningTab out of static imports while keeping UsersTab and OidcStatusCard eager', () => {
    const screenSource = readFileSync(
      resolve(process.cwd(), 'src/screens/UserManagementScreen.tsx'),
      'utf8',
    );

    const staticValueImportRe = /^\s*import\s+(?!type\b)[\s\S]*?\s+from\s+['"]([^'"]+)['"];?/gm;
    const staticSpecifiers = Array.from(screenSource.matchAll(staticValueImportRe), (m) => m[1]);

    expect(staticSpecifiers).not.toContain('./user-management/GroupsTab');
    expect(staticSpecifiers).not.toContain('./user-management/RolesTab');
    expect(staticSpecifiers).not.toContain('./user-management/ApplicationsTab');
    expect(staticSpecifiers).not.toContain('./user-management/ScimProvisioningTab');

    expect(staticSpecifiers).toContain('./user-management/UsersTab');
    expect(staticSpecifiers).toContain('./user-management/OidcStatusCard');
  });

  it('does not invoke any deferred tab loaders on initial render of the default Users tab', async () => {
    const invokedDeferredIds: string[] = [];
    setLazyImportInterceptor((id, importer) => {
      if (id && DEFERRED_TAB_CHUNK_IDS.has(id)) {
        invokedDeferredIds.push(id);
      }
      return importer();
    });

    renderAppAs('casey.admin', 'users');

    expect(await screen.findByText('Casey Morales')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Users$/i })).toHaveAttribute('aria-selected', 'true');
    expect(invokedDeferredIds).toEqual([]);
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
