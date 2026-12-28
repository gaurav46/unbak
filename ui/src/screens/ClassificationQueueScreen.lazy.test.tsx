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

const DEFERRED_CHUNK_IDS = new Set([
  'custom-rule-packs-panel',
  'rule-pack-editor-drawer',
  'delete-resource-dialog',
]);

describe('ClassificationQueueScreen lazy-loaded CustomRulePacksPanel and overlays', () => {
  beforeEach(() => {
    resetAllLazyLoaders();
    setLazyImportInterceptor(null);
  });

  afterEach(() => {
    setLazyImportInterceptor(null);
    resetAllLazyLoaders();
    vi.restoreAllMocks();
  });

  it('keeps CustomRulePacksPanel, RulePackEditorDrawer, DeleteResourceDialog, and transform editor modules out of eager static imports', () => {
    const screenSource = readFileSync(
      resolve(process.cwd(), 'src/screens/ClassificationQueueScreen.tsx'),
      'utf8',
    );
    const panelSource = readFileSync(
      resolve(process.cwd(), 'src/screens/CustomRulePacksPanel.tsx'),
      'utf8',
    );

    const staticRuntimeImportRe = /^\s*import\s+(?!type\b)[\s\S]*?\s+from\s+['"]([^'"]+)['"];?/gm;
    const screenRuntimeSpecifiers = Array.from(
      screenSource.matchAll(staticRuntimeImportRe),
      (m) => m[1],
    );
    const panelRuntimeSpecifiers = Array.from(
      panelSource.matchAll(staticRuntimeImportRe),
      (m) => m[1],
    );

    expect(screenRuntimeSpecifiers).not.toContain('./CustomRulePacksPanel');
    expect(screenRuntimeSpecifiers).not.toContain('../components/RulePackEditorDrawer');
    expect(screenRuntimeSpecifiers).not.toContain('../components/DeleteResourceDialog');
    expect(screenRuntimeSpecifiers).not.toContain('../components/LeafTransformParamsEditor');
    expect(screenRuntimeSpecifiers).not.toContain('../lib/transformParams');
    expect(screenRuntimeSpecifiers).not.toContain('../components/SlideOverDrawer');
    expect(screenRuntimeSpecifiers).not.toContain('../components/TransformPresetOptions');
    expect(screenRuntimeSpecifiers).not.toContain('../lib/useTokenizationKeyPicker');

    expect(panelRuntimeSpecifiers).not.toContain('../components/RulePackEditorDrawer');
    expect(panelRuntimeSpecifiers).not.toContain('../components/DeleteResourceDialog');
    expect(panelSource).toMatch(
      /import\s+type\s*\{\s*RulePackFormSubmission\s*\}\s*from\s*['"]\.\.\/components\/RulePackEditorDrawer['"]/,
    );
  });

  it('does not invoke CustomRulePacksPanel, RulePackEditorDrawer, or DeleteResourceDialog loaders on initial Review Queue render', async () => {
    const invokedDeferredIds: string[] = [];
    setLazyImportInterceptor((id, importer) => {
      if (id && DEFERRED_CHUNK_IDS.has(id)) {
        invokedDeferredIds.push(id);
      }
      return importer();
    });

    renderAppAs('alex.steward', 'classifications');

    expect(
      await screen.findByRole('tab', { name: /review queue/i, selected: true }),
    ).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /custom rules/i, selected: false })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(invokedDeferredIds).toEqual([]);
  });

  it('recovers CustomRulePacksPanel from chunk load failures via ErrorBoundary without losing the screen', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    let attempts = 0;
    const invokedDeferredIds: string[] = [];
    setLazyImportInterceptor((id, importer) => {
      if (id && DEFERRED_CHUNK_IDS.has(id)) {
        invokedDeferredIds.push(id);
      }
      if (id === 'custom-rule-packs-panel') {
        attempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: CustomRulePacksPanel.js'),
          );
        }
      }
      return importer();
    });

    renderAppAs('alex.steward', 'classifications');

    const rulesTab = await screen.findByRole('tab', { name: /custom rules/i });
    await user.click(rulesTab);

    await waitFor(() => {
      expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/unable to load custom rule packs/i);
    expect(alert).toHaveTextContent(/brief network interruption/i);
    // Parent tabs remain intact while the lazy panel is in recovery state.
    expect(screen.getByRole('tab', { name: /review queue/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /custom rules/i, selected: true })).toBeInTheDocument();

    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: /try again/i }));

    expect(
      await screen.findByRole('heading', { name: /custom sensitivity rule packs/i }),
    ).toBeInTheDocument();
    expect(await screen.findByText('clinical-custom-ids')).toBeInTheDocument();
    // Switching to Custom Rules must not eagerly load drawer or dialog chunks.
    expect(invokedDeferredIds.filter((id) => id !== 'custom-rule-packs-panel')).toEqual([]);
  });

  it('isolates RulePackEditorDrawer chunk failures in DialogErrorBoundary, restores focus on Close, and recovers on Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'rule-pack-editor-drawer') {
        attempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: RulePackEditorDrawer.js'),
          );
        }
      }
      return importer();
    });

    renderAppAs('alex.steward', 'classifications');

    await user.click(await screen.findByRole('tab', { name: /custom rules/i }));
    await screen.findByText('clinical-custom-ids');

    // Open Add Rule Pack while its chunk fails -> DialogErrorBoundary catches it.
    const addButton = screen.getByRole('button', { name: /add rule pack/i });
    addButton.focus();
    await user.click(addButton);

    await waitFor(() => {
      expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    });

    const recoveryDialog = await screen.findByRole('dialog', {
      name: /unable to open add rule pack/i,
    });
    expect(within(recoveryDialog).getByRole('alert')).toHaveTextContent(
      /brief network interruption/i,
    );
    // Underlying panel remains intact.
    expect(screen.getByText('clinical-custom-ids')).toBeInTheDocument();

    // Dismissing restores focus to the Add Rule Pack trigger button.
    await user.click(within(recoveryDialog).getByRole('button', { name: /^close$/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(addButton).toHaveFocus();

    // Re-open Edit on an existing pack while still failing, then recover with Try again.
    const editButton = screen.getByRole('button', { name: /edit clinical-custom-ids/i });
    editButton.focus();
    await user.click(editButton);

    const editRecoveryDialog = await screen.findByRole('dialog', {
      name: /unable to open edit rule pack/i,
    });

    shouldFail = false;
    await user.click(within(editRecoveryDialog).getByRole('button', { name: /try again/i }));

    const drawer = await screen.findByRole('dialog', { name: /edit rule pack/i });
    expect(within(drawer).getByLabelText(/pack name/i)).toHaveValue('clinical-custom-ids');

    // Closing the recovered drawer restores focus to the Edit button.
    await user.click(within(drawer).getByRole('button', { name: /^cancel$/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(editButton).toHaveFocus();
  });

  it('isolates DeleteResourceDialog chunk failures in DialogErrorBoundary, restores focus on Close, and recovers on Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'delete-resource-dialog') {
        attempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: DeleteResourceDialog.js'),
          );
        }
      }
      return importer();
    });

    renderAppAs('alex.steward', 'classifications');

    await user.click(await screen.findByRole('tab', { name: /custom rules/i }));
    await screen.findByText('clinical-custom-ids');

    const deleteButton = screen.getByRole('button', { name: /delete clinical-custom-ids/i });
    deleteButton.focus();
    await user.click(deleteButton);

    await waitFor(() => {
      expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    });

    const recoveryDialog = await screen.findByRole('dialog', {
      name: /unable to open delete custom rule pack/i,
    });
    expect(within(recoveryDialog).getByRole('alert')).toHaveTextContent(
      /brief network interruption/i,
    );
    expect(screen.getByText('clinical-custom-ids')).toBeInTheDocument();

    // Dismissing restores focus to the Delete trigger button.
    await user.click(within(recoveryDialog).getByRole('button', { name: /^close$/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(deleteButton).toHaveFocus();

    // Re-open while still failing, then recover with Try again.
    await user.click(deleteButton);
    const secondRecoveryDialog = await screen.findByRole('dialog', {
      name: /unable to open delete custom rule pack/i,
    });

    shouldFail = false;
    await user.click(within(secondRecoveryDialog).getByRole('button', { name: /try again/i }));

    const deleteDialog = await screen.findByRole('dialog', {
      name: /delete custom rule pack/i,
    });
    expect(within(deleteDialog).getByPlaceholderText('clinical-custom-ids')).toBeInTheDocument();

    await user.click(within(deleteDialog).getByRole('button', { name: /^cancel$/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(deleteButton).toHaveFocus();
  });
});
