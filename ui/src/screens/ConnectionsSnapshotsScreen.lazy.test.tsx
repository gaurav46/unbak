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

const DEFERRED_CHUNK_IDS = new Set([
  'connection-structured-fields',
  'sink-structured-fields',
  'connector-setup-guide-panel',
  'remove-sample-dataset-dialog',
  'delete-resource-dialog',
  'create-secret-dialog',
]);

describe('ConnectionsSnapshotsScreen lazy-loaded editors, guides, and dialogs', () => {
  beforeEach(() => {
    resetAllLazyLoaders();
    setLazyImportInterceptor(null);
  });

  afterEach(() => {
    setLazyImportInterceptor(null);
    resetAllLazyLoaders();
    vi.restoreAllMocks();
  });

  it('keeps deferred editors, guides, and dialogs out of static imports in ConnectionsSnapshotsScreen and ConnectorResourceSection', () => {
    const screenSource = readFileSync(
      resolve(process.cwd(), 'src/screens/ConnectionsSnapshotsScreen.tsx'),
      'utf8',
    );
    const sectionSource = readFileSync(
      resolve(process.cwd(), 'src/components/ConnectorResourceSection.tsx'),
      'utf8',
    );
    const formStateSource = readFileSync(
      resolve(process.cwd(), 'src/lib/connectorFormState.ts'),
      'utf8',
    );
    const guideStateSource = readFileSync(
      resolve(process.cwd(), 'src/lib/connectorSetupGuideState.ts'),
      'utf8',
    );
    const credFormatSource = readFileSync(
      resolve(process.cwd(), 'src/lib/connectionCredentialFormat.ts'),
      'utf8',
    );

    const staticImportRe = /^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"];?/gm;
    const screenStaticSpecifiers = Array.from(screenSource.matchAll(staticImportRe), (m) => m[1]);
    const sectionStaticSpecifiers = Array.from(sectionSource.matchAll(staticImportRe), (m) => m[1]);

    expect(screenStaticSpecifiers).not.toContain('../components/ConnectorFormFields');
    expect(screenStaticSpecifiers).not.toContain('../components/ConnectorSetupGuidePanel');
    expect(screenStaticSpecifiers).not.toContain('../lib/connectorSetupGuides');
    expect(screenStaticSpecifiers).not.toContain('../components/ConnectionCredentialFields');
    expect(screenStaticSpecifiers).not.toContain('../components/RemoveSampleDatasetDialog');
    expect(screenStaticSpecifiers).not.toContain('../components/DeleteResourceDialog');
    expect(screenStaticSpecifiers).not.toContain('../components/CreateSecretDialog');

    expect(screenStaticSpecifiers).toContain('../lib/connectorFormState');
    expect(screenStaticSpecifiers).toContain('../lib/connectorSetupGuideState');
    expect(screenStaticSpecifiers).toContain('../lib/connectionCredentialFormat');

    expect(sectionStaticSpecifiers).not.toContain('./ConnectorFormFields');
    expect(sectionStaticSpecifiers).not.toContain('./ConnectorSetupGuidePanel');
    expect(sectionStaticSpecifiers).not.toContain('../lib/connectorSetupGuides');
    expect(sectionStaticSpecifiers).toContain('./TestResultBox');
    expect(sectionStaticSpecifiers).toContain('../lib/connectorSetupGuideState');

    expect(formStateSource).not.toMatch(/ConnectorFormFields/);
    expect(guideStateSource).not.toMatch(/connectorSetupGuides|ConnectorSetupGuidePanel/);
    expect(credFormatSource).not.toMatch(/ConnectionCredentialFields/);
  });

  it('does not invoke any deferred lazy loaders or mount closed dialogs on initial read-only render', async () => {
    const invokedDeferredIds: string[] = [];
    setLazyImportInterceptor((id, importer) => {
      if (id && DEFERRED_CHUNK_IDS.has(id)) {
        invokedDeferredIds.push(id);
      }
      return importer();
    });

    renderAppAs('pat.viewer', 'connections');

    const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
    expect(await within(sourcesSection).findByText('claims-postgres')).toBeInTheDocument();
    expect(screen.getByText('clickhouse-lower-env')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(invokedDeferredIds).toEqual([]);
  });

  it('recovers ConnectionStructuredFields and ConnectorSetupGuidePanel from chunk load failures via inline ErrorBoundary', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let failFields = true;
    let failGuide = true;
    let fieldAttempts = 0;
    let guideAttempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'connection-structured-fields') {
        fieldAttempts += 1;
        if (failFields) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: ConnectorFormFields.js'),
          );
        }
      }
      if (id === 'connector-setup-guide-panel') {
        guideAttempts += 1;
        if (failGuide) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: ConnectorSetupGuidePanel.js',
            ),
          );
        }
      }
      return importer();
    });

    renderAppAs('riley.operator', 'connections');
    const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
    await within(sourcesSection).findByText('claims-postgres');

    await user.click(within(sourcesSection).getByRole('button', { name: /add source/i }));

    await waitFor(() => {
      expect(fieldAttempts).toBe(MAX_LAZY_RETRIES + 1);
      expect(guideAttempts).toBe(MAX_LAZY_RETRIES + 1);
    });

    const alerts = await within(sourcesSection).findAllByRole('alert');
    expect(alerts.some((a) => a.textContent?.includes('Unable to load connection editor.'))).toBe(
      true,
    );
    expect(alerts.some((a) => a.textContent?.includes('Unable to load setup guide.'))).toBe(true);

    // Parent screen and list remain intact while editor and guide recover independently.
    expect(within(sourcesSection).getByText('claims-postgres')).toBeInTheDocument();

    failFields = false;
    failGuide = false;

    const retryButtons = within(sourcesSection).getAllByRole('button', { name: 'Try again' });
    expect(retryButtons).toHaveLength(2);
    await user.click(retryButtons[0]!);
    await user.click(retryButtons[1]!);

    const connForm = within(sourcesSection).getByRole('form', {
      name: /register source connection/i,
    });
    expect(await within(connForm).findByLabelText(/connection name/i)).toBeInTheDocument();
    expect(
      await within(sourcesSection).findByRole('complementary', {
        name: /setup guide: sql server \(\.bak\)/i,
      }),
    ).toBeInTheDocument();
  });

  it('recovers SinkStructuredFields from a chunk load failure via inline ErrorBoundary', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'sink-structured-fields') {
        attempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: ConnectorFormFields.js'),
          );
        }
      }
      return importer();
    });

    renderAppAs('riley.operator', 'connections');
    await screen.findByText('clickhouse-lower-env');

    const sinksSection = screen.getByRole('region', { name: /target sinks/i });
    await user.click(within(sinksSection).getByRole('button', { name: /add sink/i }));

    const alert = await within(sinksSection).findByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to load sink editor.');

    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));

    const sinkForm = within(sinksSection).getByRole('form', { name: /register target sink/i });
    expect(await within(sinkForm).findByLabelText(/sink name/i)).toBeInTheDocument();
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

    renderAppAs('casey.admin', 'connections');
    const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
    await within(sourcesSection).findByText('claims-postgres');

    const deleteBtn = within(sourcesSection).getByRole('button', {
      name: /^delete claims-postgres$/i,
    });
    await user.click(deleteBtn);

    const dialog = await screen.findByRole('dialog', {
      name: 'Unable to open Delete Source Connection',
    });
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      'This dialog could not be loaded after a brief network interruption.',
    );

    // Dismissing the recovery modal restores focus to the Delete trigger button.
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(deleteBtn).toHaveFocus();

    // Reopening fails while offline, then recovers on Try again once connectivity returns.
    await user.click(deleteBtn);
    const retryDialog = await screen.findByRole('dialog', {
      name: 'Unable to open Delete Source Connection',
    });
    shouldFail = false;
    await user.click(within(retryDialog).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByLabelText(/type claims-postgres to confirm/i)).toBeInTheDocument();
  });

  it('shows an accessible, Escape-dismissible loading dialog while DeleteResourceDialog is loading and restores focus', async () => {
    const user = userEvent.setup();

    let resolveImport: (() => void) | null = null;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'delete-resource-dialog') {
        return new Promise((resolve, reject) => {
          resolveImport = () => {
            void importer().then(resolve, reject);
          };
        });
      }
      return importer();
    });

    renderAppAs('casey.admin', 'connections');
    const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
    await within(sourcesSection).findByText('claims-postgres');

    const deleteBtn = within(sourcesSection).getByRole('button', {
      name: /^delete claims-postgres$/i,
    });
    await user.click(deleteBtn);

    const loadingDialog = await screen.findByRole('dialog', { name: 'Delete Source Connection' });
    expect(within(loadingDialog).getByRole('status')).toHaveTextContent(
      'Loading delete confirmation…',
    );
    expect(within(loadingDialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(deleteBtn).toHaveFocus();

    resolveImport!();
    await user.click(deleteBtn);
    expect(await screen.findByLabelText(/type claims-postgres to confirm/i)).toBeInTheDocument();
  });

  it('isolates CreateSecretDialog chunk failures while preserving unsaved form edits, restores focus, and recovers on Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'create-secret-dialog') {
        attempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: CreateSecretDialog.js'),
          );
        }
      }
      return importer();
    });

    renderAppAs('casey.admin', 'connections');
    const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
    await within(sourcesSection).findByText('claims-postgres');

    await user.click(within(sourcesSection).getByRole('button', { name: /add source/i }));
    const connForm = within(sourcesSection).getByRole('form', {
      name: /register source connection/i,
    });
    const nameInput = await within(connForm).findByLabelText(/connection name/i);
    await user.type(nameInput, 'unsaved-prod-bak');

    const newSecretBtn = within(connForm).getByRole('button', { name: /\+ new secret/i });
    await user.click(newSecretBtn);

    const dialog = await screen.findByRole('dialog', {
      name: 'Unable to open New Credential Secret',
    });
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      'Your current screen and unsaved changes are still intact.',
    );

    // Unsaved form state is preserved and focus returns to + New Secret on Close.
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(newSecretBtn).toHaveFocus();
    expect(nameInput).toHaveValue('unsaved-prod-bak');

    // Recover on Try again.
    await user.click(newSecretBtn);
    const retryDialog = await screen.findByRole('dialog', {
      name: 'Unable to open New Credential Secret',
    });
    shouldFail = false;
    await user.click(within(retryDialog).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByLabelText(/secret name/i)).toBeInTheDocument();
  });

  it('isolates RemoveSampleDatasetDialog chunk failures in DialogErrorBoundary, restores focus on Close, and recovers on Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    const sampleConn = {
      id: '00000000-0000-4000-8099-000000000001',
      name: 'sample-clinical-bak',
      kind: 'mssql-bak',
      config: { uri: 's3://sample/clinical/' },
      secret_id: null,
      ssh_tunnel_secret_id: null,
      is_sample: true,
      created_at: '2026-12-01T00:00:00Z',
    };
    server.use(
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([sampleConn])),
      http.get(`${API_BASE}/sinks`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8099-000000000002',
            name: 'sample-clickhouse',
            kind: 'clickhouse',
            config: { endpoint: 'http://sample:8123', database: 'sample' },
            secret_id: null,
            ssh_tunnel_secret_id: null,
            is_sample: true,
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: sampleConn,
            total_snapshot_count: 1,
            has_more_snapshots: false,
            snapshots: [],
            discovery_jobs: [],
          },
        ]),
      ),
    );

    let shouldFail = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'remove-sample-dataset-dialog') {
        attempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: RemoveSampleDatasetDialog.js',
            ),
          );
        }
      }
      return importer();
    });

    renderAppAs('casey.admin', 'connections');
    const sourcesSection = await screen.findByRole('region', { name: /source connections/i });
    await within(sourcesSection).findByText('sample-clinical-bak');

    const removeBtn = screen.getByRole('button', { name: /remove sample data/i });
    await user.click(removeBtn);

    const dialog = await screen.findByRole('dialog', {
      name: 'Unable to open Remove Sample Dataset',
    });
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);

    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(removeBtn).toHaveFocus();

    await user.click(removeBtn);
    const retryDialog = await screen.findByRole('dialog', {
      name: 'Unable to open Remove Sample Dataset',
    });
    shouldFail = false;
    await user.click(within(retryDialog).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByTestId('remove-sample-dataset-dialog')).toBeInTheDocument();
  });
});
