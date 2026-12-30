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
import {
  draftsToPostJobScriptInputs,
  getPostJobScriptFieldId,
  validatePostJobScripts,
} from '../lib/postJobScriptsForm';
import { renderAppAs } from '../test/renderApp';

const DEFERRED_CHUNK_IDS = new Set([
  'pipeline-sync-status-panel',
  'run-timeline-panel',
  'import-pipeline-modal',
  'destination-naming-section',
  'post-job-scripts-editor',
  'guided-pipeline-setup-wizard',
  'create-pipeline-form',
  'edit-pipeline-form',
  'inline-schedule-editor',
  'clone-pipeline-modal',
  'run-options-modal',
  'clear-destination-modal',
  'run-detail',
  'job-log-panel',
]);

describe('PipelinesRunsScreen lazy-loaded panels, modals, and editors', () => {
  beforeEach(() => {
    resetAllLazyLoaders();
    setLazyImportInterceptor(null);
  });

  afterEach(() => {
    setLazyImportInterceptor(null);
    resetAllLazyLoaders();
    vi.restoreAllMocks();
  });

  it('keeps all deferred components, PipelineExecutionLimitsSection, and form helpers out of PipelinesRunsScreen runtime static imports', () => {
    const screenSource = readFileSync(
      resolve(process.cwd(), 'src/screens/PipelinesRunsScreen.tsx'),
      'utf8',
    );
    const createFormSource = readFileSync(
      resolve(process.cwd(), 'src/screens/pipelines-runs/CreatePipelineForm.tsx'),
      'utf8',
    );
    const formHelpersSource = readFileSync(
      resolve(process.cwd(), 'src/lib/postJobScriptsForm.ts'),
      'utf8',
    );

    const staticValueImportRe = /^\s*import\s+(?!type\b)[\s\S]*?\s+from\s+['"]([^'"]+)['"];?/gm;
    const staticValueSpecifiers = Array.from(
      screenSource.matchAll(staticValueImportRe),
      (m) => m[1],
    );
    const createFormSpecifiers = Array.from(
      createFormSource.matchAll(staticValueImportRe),
      (m) => m[1],
    );

    expect(staticValueSpecifiers).not.toContain('../components/PipelineSyncStatusPanel');
    expect(staticValueSpecifiers).not.toContain('../components/ImportPipelineModal');
    expect(staticValueSpecifiers).not.toContain('../components/RunTimelinePanel');
    expect(staticValueSpecifiers).not.toContain('../components/DestinationNamingSection');
    expect(staticValueSpecifiers).not.toContain('../components/PostJobScriptsEditor');
    expect(staticValueSpecifiers).not.toContain('../components/GuidedPipelineSetupWizard');
    expect(staticValueSpecifiers).not.toContain('../components/PipelineExecutionLimitsSection');
    expect(staticValueSpecifiers).not.toContain('../lib/pipelineSetupWizard');
    expect(staticValueSpecifiers).not.toContain('../lib/postJobScriptsForm');
    expect(staticValueSpecifiers).not.toContain('../lib/destinationNaming');
    expect(staticValueSpecifiers).not.toContain('./pipelines-runs/pipelineFormShared');
    expect(staticValueSpecifiers).not.toContain('./pipelines-runs/CreatePipelineForm');
    expect(staticValueSpecifiers).not.toContain('./pipelines-runs/EditPipelineForm');
    expect(staticValueSpecifiers).not.toContain('./pipelines-runs/InlineScheduleEditor');
    expect(staticValueSpecifiers).not.toContain('./pipelines-runs/ClonePipelineModal');
    expect(staticValueSpecifiers).not.toContain('./pipelines-runs/RunOptionsModal');
    expect(staticValueSpecifiers).not.toContain('./pipelines-runs/ClearDestinationModal');
    expect(staticValueSpecifiers).not.toContain('./pipelines-runs/RunDetail');
    expect(staticValueSpecifiers).not.toContain('./pipelines-runs/JobLogPanel');

    expect(createFormSpecifiers).toContain('../../lib/postJobScriptsForm');

    expect(formHelpersSource).not.toMatch(/postJobSql/);
    expect(formHelpersSource).not.toMatch(/PostJobScriptsEditor/);
  });

  it('does not invoke any deferred lazy loaders during initial Pipelines & Runs render', async () => {
    const invokedDeferredIds: string[] = [];
    setLazyImportInterceptor((id, importer) => {
      if (id && DEFERRED_CHUNK_IDS.has(id)) {
        invokedDeferredIds.push(id);
      }
      return importer();
    });

    renderAppAs('riley.operator', 'pipelines');

    expect(
      await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();
    expect(invokedDeferredIds).toEqual([]);
  });

  it('isolates ImportPipelineModal chunk failures in DialogErrorBoundary, restores focus on Close, and recovers on Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'import-pipeline-modal') {
        attempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: ImportPipelineModal.js'),
          );
        }
      }
      return importer();
    });

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    const importBtn = screen.getByRole('button', { name: /import json/i });
    await user.click(importBtn);

    const dialog = await screen.findByRole('dialog', {
      name: 'Unable to open Import Pipeline JSON',
    });
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    const alert = within(dialog).getByRole('alert');
    expect(alert).toHaveTextContent('Unable to open Import Pipeline JSON');
    expect(alert).toHaveTextContent(
      'This dialog could not be loaded after a brief network interruption.',
    );
    // Parent screen remains intact behind the recovery dialog.
    expect(
      screen.getByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();

    // Closing the recovery modal restores focus to the trigger and resets the failed loader.
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(importBtn).toHaveFocus();

    // Re-opening still fails while offline, then recovers on Try again once connectivity returns.
    await user.click(importBtn);
    const retryDialog = await screen.findByRole('dialog', {
      name: 'Unable to open Import Pipeline JSON',
    });
    shouldFail = false;
    await user.click(within(retryDialog).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByTestId('import-pipeline-modal')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Import Pipeline JSON' })).toBeInTheDocument();
  });

  it('shows an accessible, Escape-dismissible loading dialog while ImportPipelineModal is loading and restores focus', async () => {
    const user = userEvent.setup();

    let resolveImport: (() => void) | null = null;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'import-pipeline-modal') {
        return new Promise((resolve, reject) => {
          resolveImport = () => {
            void importer().then(resolve, reject);
          };
        });
      }
      return importer();
    });

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    const importBtn = screen.getByRole('button', { name: /import json/i });
    await user.click(importBtn);

    const loadingDialog = await screen.findByRole('dialog', { name: 'Import Pipeline JSON' });
    expect(within(loadingDialog).getByRole('status')).toHaveTextContent(
      'Loading Import Pipeline JSON…',
    );
    expect(within(loadingDialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();

    // Pressing Escape dismisses the loading dialog and restores focus to the trigger button.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(importBtn).toHaveFocus();

    // Once the chunk resolves, reopening shows the real modal immediately.
    resolveImport!();
    await user.click(importBtn);
    expect(await screen.findByTestId('import-pipeline-modal')).toBeInTheDocument();
  });

  it('recovers from a simulated PipelineSyncStatusPanel chunk load failure via inline ErrorBoundary', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'pipeline-sync-status-panel') {
        attempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: PipelineSyncStatusPanel.js',
            ),
          );
        }
      }
      return importer();
    });

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    const statusButtons = screen.getAllByRole('button', { name: /status & history/i });
    await user.click(statusButtons[0]!);

    const alert = await screen.findByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to load Pipeline Sync Status.');
    expect(
      screen.getByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();

    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText(/table freshness/i)).toBeInTheDocument();
  });

  it('keeps retrying a shared PipelineSyncStatusPanel loader when one expanded row collapses mid-load', async () => {
    const user = userEvent.setup();

    let attempts = 0;
    let rejectFirstAttempt: ((err: Error) => void) | null = null;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'pipeline-sync-status-panel') {
        attempts += 1;
        if (attempts === 1) {
          return new Promise((_resolve, reject) => {
            rejectFirstAttempt = reject;
          });
        }
      }
      return importer();
    });

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    const statusButtons = screen.getAllByRole('button', { name: /status & history/i });
    expect(statusButtons.length).toBeGreaterThanOrEqual(2);

    // Mount two LazyInlineSection instances sharing PipelineSyncStatusPanel while load is in flight.
    await user.click(statusButtons[0]!);
    await user.click(statusButtons[1]!);
    expect(attempts).toBe(1);

    // Collapsing the first row runs LazyInlineSection's unmount cleanup mid-flight.
    await user.click(statusButtons[0]!);

    // Rejecting attempt 1 should still automatically retry for the remaining expanded row.
    rejectFirstAttempt!(
      new TypeError('Failed to fetch dynamically imported module: PipelineSyncStatusPanel.js'),
    );

    expect(await screen.findByText(/table freshness/i)).toBeInTheDocument();
    expect(attempts).toBe(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('recovers from a simulated RunTimelinePanel chunk load failure via inline ErrorBoundary', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'run-timeline-panel') {
        attempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: RunTimelinePanel.js'),
          );
        }
      }
      return importer();
    });

    renderAppAs('riley.operator', 'pipelines');
    const startRunBtn = await screen.findByRole('button', {
      name: /start run clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(startRunBtn);

    const timelineTab = await screen.findByRole('tab', { name: /^timeline$/i });
    await user.click(timelineTab);

    const alert = await screen.findByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to load Run Timeline.');

    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByTestId('run-timeline-panel')).toBeInTheDocument();
  });

  it('recovers from DestinationNamingSection and PostJobScriptsEditor chunk failures in CreatePipelineForm without losing form input', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let failNaming = true;
    let failScripts = true;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'destination-naming-section' && failNaming) {
        return Promise.reject(
          new TypeError('Failed to fetch dynamically imported module: DestinationNamingSection.js'),
        );
      }
      if (id === 'post-job-scripts-editor' && failScripts) {
        return Promise.reject(
          new TypeError('Failed to fetch dynamically imported module: PostJobScriptsEditor.js'),
        );
      }
      return importer();
    });

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const form = await screen.findByRole('form', { name: /create pipeline/i });

    const nameInput = within(form).getByLabelText(/pipeline name/i);
    await user.click(nameInput);
    await user.paste('unsaved-pipeline-draft');

    const namingAlert = await within(form).findByText('Unable to load Destination Naming.');
    const scriptsAlert = await within(form).findByText('Unable to load Post-Job Scripts editor.');
    expect(namingAlert).toBeInTheDocument();
    expect(scriptsAlert).toBeInTheDocument();

    // Unsaved form input stays intact while lazy editors recover.
    expect(nameInput).toHaveValue('unsaved-pipeline-draft');

    const namingSection = namingAlert.closest('[role="alert"]');
    const scriptsSection = scriptsAlert.closest('[role="alert"]');
    expect(namingSection).not.toBeNull();
    expect(scriptsSection).not.toBeNull();

    failNaming = false;
    await user.click(
      within(namingSection as HTMLElement).getByRole('button', { name: 'Try again' }),
    );
    expect(await within(form).findByText(/destination naming/i)).toBeInTheDocument();

    failScripts = false;
    await user.click(
      within(scriptsSection as HTMLElement).getByRole('button', { name: 'Try again' }),
    );
    expect(await within(form).findByRole('button', { name: /add script/i })).toBeInTheDocument();
    expect(nameInput).toHaveValue('unsaved-pipeline-draft');
  });

  it('validates and converts post-job scripts synchronously via postJobScriptsForm without loading PostJobScriptsEditor', () => {
    const result = validatePostJobScripts([
      {
        clientKey: 'draft-1',
        id: null,
        name: '   ',
        sql: '',
        enabled: true,
        timeout_secs: '0',
        on_failure: 'fail_run',
      },
    ]);

    expect(result.isValid).toBe(false);
    expect(result.firstInvalidClientKey).toBe('draft-1');
    expect(result.firstInvalidField).toBe('name');
    expect(getPostJobScriptFieldId('create-pipeline', 0, result.firstInvalidField!)).toBe(
      'create-pipeline-post-job-name-0',
    );

    const payload = draftsToPostJobScriptInputs([
      {
        clientKey: 'draft-2',
        id: null,
        name: ' Refresh views ',
        sql: 'SELECT 1;',
        enabled: true,
        timeout_secs: '90',
        on_failure: 'warn_continue',
      },
    ]);
    expect(payload).toEqual([
      {
        name: 'Refresh views',
        sql: 'SELECT 1;',
        enabled: true,
        timeout_secs: 90,
        on_failure: 'warn_continue',
      },
    ]);
  });

  it('shows LazyInlineSection loading status while GuidedPipelineSetupWizard chunk loads and renders once resolved', async () => {
    const user = userEvent.setup();

    let resolveImport: (() => void) | null = null;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'guided-pipeline-setup-wizard') {
        return new Promise((resolve, reject) => {
          resolveImport = () => {
            void importer().then(resolve, reject);
          };
        });
      }
      return importer();
    });

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(screen.getByRole('button', { name: /guided setup/i }));

    const loadingText = await screen.findByText('Loading guided pipeline setup…');
    expect(loadingText.closest('[role="status"]')).not.toBeNull();
    expect(screen.queryByTestId('guided-pipeline-setup-wizard')).not.toBeInTheDocument();

    resolveImport!();
    expect(await screen.findByTestId('guided-pipeline-setup-wizard')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Guided Pipeline Setup' })).toBeInTheDocument();
  });

  it('recovers from a simulated GuidedPipelineSetupWizard chunk load failure via inline ErrorBoundary', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'guided-pipeline-setup-wizard') {
        attempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: GuidedPipelineSetupWizard.js',
            ),
          );
        }
      }
      return importer();
    });

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(screen.getByRole('button', { name: /guided setup/i }));

    const alert = await screen.findByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to load Guided Pipeline Setup.');
    expect(alert).toHaveTextContent(
      'This section could not be loaded after a brief network interruption.',
    );

    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByTestId('guided-pipeline-setup-wizard')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Guided Pipeline Setup' })).toBeInTheDocument();
  });

  it('shows Escape-dismissible LazyModalLoadingFallback for RunOptionsModal, restores focus, and recovers from chunk failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let mode: 'pending' | 'fail' | 'pass' = 'pending';
    let resolveImport: (() => void) | null = null;
    const invokedIds: string[] = [];
    setLazyImportInterceptor((id, importer) => {
      if (id && DEFERRED_CHUNK_IDS.has(id)) {
        invokedIds.push(id);
      }
      if (id === 'run-options-modal') {
        if (mode === 'pending') {
          return new Promise((resolve, reject) => {
            resolveImport = () => {
              void importer().then(resolve, reject);
            };
          });
        }
        if (mode === 'fail') {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: RunOptionsModal.js'),
          );
        }
      }
      return importer();
    });

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    expect(invokedIds).toEqual([]);

    const runOptionsBtn = screen.getByRole('button', {
      name: /run with options clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(runOptionsBtn);

    const loadingDialog = await screen.findByRole('dialog', { name: 'Run with Options' });
    expect(within(loadingDialog).getByRole('status')).toHaveTextContent(
      'Loading Run with Options…',
    );
    expect(within(loadingDialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();

    // Only run-options-modal was requested; unrelated deferred workflows remain untouched.
    expect(invokedIds).toEqual(['run-options-modal']);

    // Pressing Escape dismisses the loading fallback and restores focus to the trigger button.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(runOptionsBtn).toHaveFocus();

    // Clean up pending promise and test failure + Try again recovery.
    resolveImport!();
    resetAllLazyLoaders();
    mode = 'fail';

    await user.click(runOptionsBtn);
    const errorDialog = await screen.findByRole('dialog', {
      name: 'Unable to open Run with Options',
    });
    expect(within(errorDialog).getByRole('alert')).toHaveTextContent(
      'This dialog could not be loaded after a brief network interruption.',
    );

    mode = 'pass';
    await user.click(within(errorDialog).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText(/source snapshot/i)).toBeInTheDocument();
  });

  it('shows LazyInlineSection loading status and recovers from chunk failure for CreatePipelineForm', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'create-pipeline-form') {
        attempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: CreatePipelineForm.js'),
          );
        }
      }
      return importer();
    });

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(screen.getByRole('button', { name: /new pipeline/i }));

    const alert = await screen.findByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to load Create Pipeline form.');

    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('form', { name: /create pipeline/i })).toBeInTheDocument();
  });

  it('lazy-loads RunDetail on run selection and JobLogPanel on Logs tab with chunk-failure recovery', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let failRunDetail = true;
    let failJobLogs = true;
    const invokedIds: string[] = [];
    setLazyImportInterceptor((id, importer) => {
      if (id && DEFERRED_CHUNK_IDS.has(id)) {
        invokedIds.push(id);
      }
      if (id === 'run-detail' && failRunDetail) {
        return Promise.reject(
          new TypeError('Failed to fetch dynamically imported module: RunDetail.js'),
        );
      }
      if (id === 'job-log-panel' && failJobLogs) {
        return Promise.reject(
          new TypeError('Failed to fetch dynamically imported module: JobLogPanel.js'),
        );
      }
      return importer();
    });

    renderAppAs('riley.operator', 'pipelines');
    const startRunBtn = await screen.findByRole('button', {
      name: /start run clinical-lowerenv-to-clickhouse/i,
    });
    expect(invokedIds).toEqual([]);

    await user.click(startRunBtn);

    const runDetailAlert = await screen.findByRole('alert');
    expect(runDetailAlert).toHaveTextContent('Unable to load Run Details.');
    expect(invokedIds).not.toContain('job-log-panel');

    failRunDetail = false;
    await user.click(within(runDetailAlert).getByRole('button', { name: 'Try again' }));

    const logsTab = await screen.findByRole('tab', { name: /^job log$/i });
    expect(invokedIds).not.toContain('job-log-panel');

    await user.click(logsTab);
    const logsAlert = await screen.findByRole('alert');
    expect(logsAlert).toHaveTextContent('Unable to load Job Logs.');

    failJobLogs = false;
    await user.click(within(logsAlert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText(/search job logs/i)).toBeInTheDocument();
  });
});
