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

const DEFERRED_CHUNK_IDS = new Set(['schema-changes-panel', 'apply-drift-to-draft-drawer']);

describe('CatalogExplorerScreen two-stage lazy split', () => {
  beforeEach(() => {
    resetAllLazyLoaders();
    setLazyImportInterceptor(null);
  });

  afterEach(() => {
    setLazyImportInterceptor(null);
    resetAllLazyLoaders();
    vi.restoreAllMocks();
  });

  it('keeps SchemaChangesPanel out of static value imports in CatalogExplorerScreen and ApplyDriftToDraftDrawer out of SchemaChangesPanel', () => {
    const catalogScreenSource = readFileSync(
      resolve(process.cwd(), 'src/screens/CatalogExplorerScreen.tsx'),
      'utf8',
    );
    const changesPanelSource = readFileSync(
      resolve(process.cwd(), 'src/components/SchemaChangesPanel.tsx'),
      'utf8',
    );

    const staticValueImportRe = /^\s*import\s+(?!type\b)[\s\S]*?\s+from\s+['"]([^'"]+)['"];?/gm;
    const catalogValueSpecifiers = Array.from(
      catalogScreenSource.matchAll(staticValueImportRe),
      (m) => m[1],
    );
    const changesPanelValueSpecifiers = Array.from(
      changesPanelSource.matchAll(staticValueImportRe),
      (m) => m[1],
    );

    expect(catalogValueSpecifiers).not.toContain('../components/SchemaChangesPanel');
    expect(catalogValueSpecifiers).not.toContain('../components/ApplyDriftToDraftDrawer');
    expect(catalogValueSpecifiers).not.toContain('../components/SlideOverDrawer');

    expect(changesPanelValueSpecifiers).not.toContain('./ApplyDriftToDraftDrawer');
    expect(changesPanelValueSpecifiers).not.toContain('./SlideOverDrawer');
  });

  it('does not invoke SchemaChangesPanel or ApplyDriftToDraftDrawer on initial tree view while preserving tab badge count', async () => {
    const invokedIds: string[] = [];
    setLazyImportInterceptor((id, importer) => {
      if (id && DEFERRED_CHUNK_IDS.has(id)) {
        invokedIds.push(id);
      }
      return importer();
    });

    renderAppAs('alex.steward', 'catalog');

    expect(await screen.findByRole('heading', { name: /dbo\.patients/i })).toBeInTheDocument();
    expect(await screen.findByTestId('schema-changes-tab-count')).toBeInTheDocument();
    expect(invokedIds).toEqual([]);
  });

  it('shows LoadingStatus while SchemaChangesPanel loads and avoids loading ApplyDriftToDraftDrawer on tab switch', async () => {
    const user = userEvent.setup();
    const invokedIds: string[] = [];
    let resolvePanelImport: (() => void) | null = null;

    setLazyImportInterceptor((id, importer) => {
      if (id && DEFERRED_CHUNK_IDS.has(id)) {
        invokedIds.push(id);
      }
      if (id === 'schema-changes-panel') {
        return new Promise((resolve, reject) => {
          resolvePanelImport = () => {
            void importer().then(resolve, reject);
          };
        });
      }
      return importer();
    });

    renderAppAs('alex.steward', 'catalog');
    await screen.findByRole('heading', { name: /dbo\.patients/i });

    await user.click(screen.getByRole('tab', { name: /schema changes/i }));

    expect(await screen.findByText('Loading schema changes…')).toBeInTheDocument();
    expect(invokedIds).toEqual(['schema-changes-panel']);

    resolvePanelImport!();
    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();
    expect(invokedIds).toEqual(['schema-changes-panel']);
  });

  it('recovers SchemaChangesPanel chunk failures via ErrorBoundary retry and resets failed loader when leaving the changes tab', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'schema-changes-panel') {
        attempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: SchemaChangesPanel.js'),
          );
        }
      }
      return importer();
    });

    renderAppAs('alex.steward', 'catalog');
    await screen.findByRole('heading', { name: /dbo\.patients/i });

    await user.click(screen.getByRole('tab', { name: /schema changes/i }));

    const alert = await screen.findByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to load Schema Changes.');
    expect(alert).toHaveTextContent(
      'The Schema Changes panel could not be loaded after a brief network interruption.',
    );

    // Leaving the changes tab calls resetIfFailed() so returning re-attempts loading.
    await user.click(screen.getByRole('tab', { name: /catalog tree/i }));
    expect(await screen.findByRole('heading', { name: /dbo\.patients/i })).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /schema changes/i }));
    const secondAlert = await screen.findByRole('alert');
    expect(attempts).toBe((MAX_LAZY_RETRIES + 1) * 2);

    // Clicking Try again resets the loader and renders SchemaChangesPanel once connectivity returns.
    shouldFail = false;
    await user.click(within(secondAlert).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();
    expect(screen.queryByText('Unable to load Schema Changes.')).not.toBeInTheDocument();
  });

  it('isolates ApplyDriftToDraftDrawer chunk failures in DialogErrorBoundary, restores focus on Close, and recovers on Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'apply-drift-to-draft-drawer') {
        attempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: ApplyDriftToDraftDrawer.js',
            ),
          );
        }
      }
      return importer();
    });

    renderAppAs('alex.steward', 'catalog');
    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));

    const legacyRow = (await screen.findByText('legacy_mrn')).closest('tr');
    expect(legacyRow).not.toBeNull();
    const applyBtn = within(legacyRow!).getByRole('button', { name: /^apply to draft$/i });
    await user.click(applyBtn);

    const dialog = await screen.findByRole('dialog', {
      name: 'Unable to open Apply to Draft',
    });
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    const alert = within(dialog).getByRole('alert');
    expect(alert).toHaveTextContent('Unable to open Apply to Draft');
    expect(alert).toHaveTextContent(
      'The drift staging drawer could not be loaded after a brief network interruption.',
    );
    // SchemaChangesPanel remains intact behind the recovery dialog.
    expect(screen.getByText('legacy_mrn')).toBeInTheDocument();

    // Closing the recovery modal resets the failed loader and restores focus to the trigger button.
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(applyBtn).toHaveFocus();

    // Re-opening while still offline fails again, then recovers on Try again.
    await user.click(applyBtn);
    const retryDialog = await screen.findByRole('dialog', {
      name: 'Unable to open Apply to Draft',
    });
    expect(attempts).toBe((MAX_LAZY_RETRIES + 1) * 2);

    shouldFail = false;
    await user.click(within(retryDialog).getByRole('button', { name: 'Try again' }));

    const drawer = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    expect(await within(drawer).findByTestId('apply-drift-row-legacy_mrn')).toBeInTheDocument();
  });

  it('shows an Escape-dismissible LazyModalLoadingFallback while ApplyDriftToDraftDrawer is loading and restores focus', async () => {
    const user = userEvent.setup();

    let resolveDrawerImport: (() => void) | null = null;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'apply-drift-to-draft-drawer') {
        return new Promise((resolve, reject) => {
          resolveDrawerImport = () => {
            void importer().then(resolve, reject);
          };
        });
      }
      return importer();
    });

    renderAppAs('alex.steward', 'catalog');
    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));

    const legacyRow = (await screen.findByText('legacy_mrn')).closest('tr');
    expect(legacyRow).not.toBeNull();
    const applyBtn = within(legacyRow!).getByRole('button', { name: /^apply to draft$/i });
    await user.click(applyBtn);

    const loadingDialog = await screen.findByRole('dialog', {
      name: 'Apply schema changes to draft',
    });
    expect(within(loadingDialog).getByRole('status')).toHaveTextContent(
      'Loading apply to draft drawer…',
    );
    expect(within(loadingDialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(applyBtn).toHaveFocus();

    resolveDrawerImport!();
    await user.click(applyBtn);
    expect(
      await screen.findByRole('dialog', { name: /apply drift to draft policy/i }),
    ).toBeInTheDocument();
  });

  it('restores focus to the triggering button when closing a first-time lazily loaded ApplyDriftToDraftDrawer', async () => {
    const user = userEvent.setup();

    let resolveDrawerImport: (() => void) | null = null;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'apply-drift-to-draft-drawer') {
        return new Promise((resolve, reject) => {
          resolveDrawerImport = () => {
            void importer().then(resolve, reject);
          };
        });
      }
      return importer();
    });

    renderAppAs('alex.steward', 'catalog');
    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));

    const legacyRow = (await screen.findByText('legacy_mrn')).closest('tr');
    expect(legacyRow).not.toBeNull();
    const applyBtn = within(legacyRow!).getByRole('button', { name: /^apply to draft$/i });
    await user.click(applyBtn);

    const loadingDialog = await screen.findByRole('dialog', {
      name: 'Apply schema changes to draft',
    });
    expect(within(loadingDialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();

    // Resolving the lazy chunk unmounts the focused loading Cancel button and mounts the drawer.
    resolveDrawerImport!();
    const drawer = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    expect(within(drawer).getByRole('button', { name: 'Close drawer' })).toHaveFocus();

    // Closing the drawer must fall back to applyDrawerTriggerRef instead of losing focus.
    await user.click(within(drawer).getByRole('button', { name: 'Close drawer' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(applyBtn).toHaveFocus();
  });
});
