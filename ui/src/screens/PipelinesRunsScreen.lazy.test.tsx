import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { Run, RunPrivacyReport } from '../api/types';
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
import { server } from '../mocks/server';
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
  'run-rejected-records-panel',
  'run-privacy-report-panel',
]);

function mockCommittedRun(): { run: Run; privacyReport: RunPrivacyReport } {
  const runId = 'run-lazy-committed-001';
  const run: Run = {
    id: runId,
    pipeline_id: 'pipe-1',
    policy_version_id: 'pv-1',
    status: 'committed',
    started_at: '2026-06-01T10:00:00Z',
    finished_at: '2026-06-01T10:04:00Z',
    triggered_by: 'riley.operator',
    bytes_written: 1024000,
    data_committed: true,
    destination_targets: [],
    key_versions: {},
    partitions_completed: 1,
    partitions_total: 1,
    post_job_results: [],
    read_mode: 'streaming',
    rows_in: 12000,
    rows_out: 11988,
    rows_rejected: 12,
    rejection_reasons: { 'Decimal overflow': 12 },
    dead_letter_policy: {
      mode: 'quarantine_continue',
      max_rejected_rows_per_partition: 500,
      uri_prefix: 's3://clinical-dlq-prod/unbak',
      encryption_key_id: 'dlq-kek',
      encryption_key_version: 3,
    },
    partitions: [
      {
        id: 'rp-lazy-1',
        run_id: runId,
        table_schema: 'dbo',
        table_name: 'Encounters',
        partition_id: 'part-01',
        status: 'completed',
        attempts: 1,
        max_attempts: 3,
        spec: {},
        rows_rejected: 12,
        rejection_reasons: { 'Decimal overflow': 12 },
        dead_letter_artifacts: [
          {
            uri: `s3://clinical-dlq-prod/unbak/${runId}/dbo.Encounters/part-01.parquet`,
            row_count: 12,
            byte_size: 2048,
            key_id: 'dlq-kek',
            key_version: 3,
          },
        ],
      },
    ],
  };

  const privacyReport: RunPrivacyReport = {
    id: '11111111-1111-4111-8111-111111111111',
    run_id: runId,
    policy_id: '22222222-2222-4222-8222-222222222222',
    policy_version_id: 'pv-1',
    policy_version: 14,
    environment: 'prod-analytics',
    snapshot_hash: 'sha256:snap-lazy-001',
    total_columns: 1,
    at_risk_columns: 0,
    protected_columns: 1,
    not_sensitive_columns: 0,
    rank_counts: {
      rank_1: 1,
      rank_2: 0,
      rank_3: 0,
      rank_4: 0,
      rank_5: 0,
      rank_6: 0,
    },
    columns: [
      {
        table: 'dbo.Encounters',
        column: 'ssn',
        classification: 'phi.direct',
        privacy_status: 'protected',
        action: 'drop',
        privacy_rank: 1,
        rationale: 'Column removed from output',
      },
    ],
    report_hash: '9c41e8b20000000000000000000000000000000000000000000000000000abcd',
    created_at: '2026-06-01T10:04:01Z',
  };

  server.use(
    http.get(`${API_BASE}/runs`, () =>
      HttpResponse.json({
        runs: [run],
        total: 1,
        limit: 50,
        offset: 0,
        has_more: false,
      }),
    ),
    http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(run)),
    http.get(`${API_BASE}/runs/${runId}/privacy-report`, () => HttpResponse.json(privacyReport)),
  );

  return { run, privacyReport };
}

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
    const runDetailSource = readFileSync(
      resolve(process.cwd(), 'src/screens/pipelines-runs/RunDetail.tsx'),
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
    const runDetailSpecifiers = Array.from(
      runDetailSource.matchAll(staticValueImportRe),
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

    expect(runDetailSpecifiers).not.toContain('../../components/RunTimelinePanel');
    expect(runDetailSpecifiers).not.toContain('./JobLogPanel');
    expect(runDetailSpecifiers).not.toContain('../../components/RunRejectedRecordsPanel');
    expect(runDetailSpecifiers).not.toContain('./RunPrivacyReportPanel');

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

  it('lazy-loads RunRejectedRecordsPanel and RunPrivacyReportPanel on tab selection with loading status and zero eager loading', async () => {
    const user = userEvent.setup();
    const { run } = mockCommittedRun();

    const invokedIds: string[] = [];
    let resolveRejected: (() => void) | null = null;
    let resolvePrivacy: (() => void) | null = null;

    setLazyImportInterceptor((id, importer) => {
      if (id && DEFERRED_CHUNK_IDS.has(id)) {
        invokedIds.push(id);
      }
      if (id === 'run-rejected-records-panel') {
        return new Promise((resolveImport, rejectImport) => {
          resolveRejected = () => {
            void importer().then(resolveImport, rejectImport);
          };
        });
      }
      if (id === 'run-privacy-report-panel') {
        return new Promise((resolveImport, rejectImport) => {
          resolvePrivacy = () => {
            void importer().then(resolveImport, rejectImport);
          };
        });
      }
      return importer();
    });

    renderAppAs('riley.operator', 'pipelines');

    const runArticle = await screen.findByRole('article', { name: `Run ${run.id}` });
    expect(within(runArticle).getByRole('tab', { name: /partitions \(1\)/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(invokedIds).toContain('run-detail');
    expect(invokedIds).not.toContain('run-rejected-records-panel');
    expect(invokedIds).not.toContain('run-privacy-report-panel');

    await user.click(within(runArticle).getByRole('tab', { name: /rejected records/i }));
    expect(await within(runArticle).findByText('Loading rejected records…')).toBeInTheDocument();
    expect(invokedIds).toContain('run-rejected-records-panel');
    expect(invokedIds).not.toContain('run-privacy-report-panel');

    resolveRejected!();
    expect(await within(runArticle).findByTestId('run-rejected-records-panel')).toBeInTheDocument();

    await user.click(within(runArticle).getByRole('tab', { name: /^privacy report$/i }));
    expect(await within(runArticle).findByText('Loading privacy report…')).toBeInTheDocument();
    expect(invokedIds).toContain('run-privacy-report-panel');

    resolvePrivacy!();
    expect(await within(runArticle).findByText('Immutable Privacy Report')).toBeInTheDocument();
  });

  it('recovers from simulated RunRejectedRecordsPanel and RunPrivacyReportPanel chunk load failures via inline ErrorBoundary', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();
    const { run } = mockCommittedRun();

    let failRejected = true;
    let failPrivacy = true;
    let rejectedAttempts = 0;
    let privacyAttempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'run-rejected-records-panel') {
        rejectedAttempts += 1;
        if (failRejected) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: RunRejectedRecordsPanel.js',
            ),
          );
        }
      }
      if (id === 'run-privacy-report-panel') {
        privacyAttempts += 1;
        if (failPrivacy) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: RunPrivacyReportPanel.js'),
          );
        }
      }
      return importer();
    });

    renderAppAs('riley.operator', 'pipelines');
    const runArticle = await screen.findByRole('article', { name: `Run ${run.id}` });

    // Trigger Rejected Records chunk failure.
    await user.click(within(runArticle).getByRole('tab', { name: /rejected records/i }));
    const rejectedAlert = await within(runArticle).findByRole('alert');
    expect(rejectedAttempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(rejectedAlert).toHaveTextContent('Unable to load Rejected Records.');

    // Switching away keeps other tabs usable and resets the failed loader on unmount.
    await user.click(within(runArticle).getByRole('tab', { name: /partitions \(1\)/i }));
    expect(within(runArticle).queryByRole('alert')).not.toBeInTheDocument();

    // Returning to Rejected Records retries and recovers on Try again once connectivity returns.
    await user.click(within(runArticle).getByRole('tab', { name: /rejected records/i }));
    const rejectedRetryAlert = await within(runArticle).findByRole('alert');
    expect(rejectedAttempts).toBe((MAX_LAZY_RETRIES + 1) * 2);
    failRejected = false;
    await user.click(within(rejectedRetryAlert).getByRole('button', { name: 'Try again' }));
    expect(await within(runArticle).findByTestId('run-rejected-records-panel')).toBeInTheDocument();

    // Trigger Privacy Report chunk failure and recover on Try again.
    await user.click(within(runArticle).getByRole('tab', { name: /^privacy report$/i }));
    const privacyAlert = await within(runArticle).findByRole('alert');
    expect(privacyAttempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(privacyAlert).toHaveTextContent('Unable to load Privacy Report.');

    failPrivacy = false;
    await user.click(within(privacyAlert).getByRole('button', { name: 'Try again' }));
    expect(await within(runArticle).findByText('Immutable Privacy Report')).toBeInTheDocument();
  });
});
