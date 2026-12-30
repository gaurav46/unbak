import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { JsonColumnSchema, PolicyColumnRule, PolicyTableRule } from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { SessionProvider } from '../context/SessionContext';
import {
  MAX_LAZY_RETRIES,
  resetAllLazyLoaders,
  setLazyImportInterceptor,
  setLazyRetryBaseDelayMs,
} from '../lib/lazyWithRetry';
import { defaultArrayMapParams } from '../lib/transformParams';
import { POLICY_CLINICAL, SNAP_CLINICAL_FULL } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { TransformPresetDrawer } from './TransformPresetDrawer';

const LAZY_EDITOR_IDS = new Set([
  'template-editor-section',
  'numeric-rule-editor-section',
  'array-map-editor-section',
  'array-map-preview-list',
  'json-document-view-modal',
]);

function createDeferred<T>() {
  let resolvePromise!: (value: T | PromiseLike<T>) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
      mutations: { retry: false },
    },
  });
}

function StatefulDrawerHarness({
  initialColumnRule,
  tableRule,
  canPreview = false,
  jsonColumnSchema = null,
}: {
  initialColumnRule: PolicyColumnRule;
  tableRule?: PolicyTableRule;
  canPreview?: boolean;
  jsonColumnSchema?: JsonColumnSchema | null;
}) {
  const [columnRule, setColumnRule] = useState<PolicyColumnRule>(initialColumnRule);
  const resolvedTableRule: PolicyTableRule = tableRule
    ? {
        ...tableRule,
        columns: tableRule.columns.map((c) => (c.column === columnRule.column ? columnRule : c)),
      }
    : {
        schema_name: 'dbo',
        table_name: 'Patients',
        mode: 'de_identify',
        columns: [
          columnRule,
          { column: 'subtotal', action: 'keep', classification: 'public' },
          { column: 'tax', action: 'keep', classification: 'public' },
        ],
        rows: [],
      };

  return (
    <TransformPresetDrawer
      policyId={POLICY_CLINICAL}
      snapshotId={SNAP_CLINICAL_FULL}
      environment="lower-env"
      tableRule={resolvedTableRule}
      columnRule={columnRule}
      presets={[]}
      jsonColumnSchema={jsonColumnSchema}
      editable
      canAuthor
      canPreview={canPreview}
      onUpdateColumn={(patch) => setColumnRule((prev) => ({ ...prev, ...patch }))}
      onClose={vi.fn()}
    />
  );
}

function renderDrawer(props: {
  initialColumnRule: PolicyColumnRule;
  tableRule?: PolicyTableRule;
  canPreview?: boolean;
  jsonColumnSchema?: JsonColumnSchema | null;
}) {
  const queryClient = createQueryClient();
  const session = issueMockSession('casey.admin');
  return render(
    <QueryClientProvider client={queryClient}>
      <LiveAnnouncerProvider>
        <SessionProvider initialSession={session}>
          <StatefulDrawerHarness {...props} />
        </SessionProvider>
      </LiveAnnouncerProvider>
    </QueryClientProvider>,
  );
}

const SAMPLE_JSON_SCHEMA: JsonColumnSchema = {
  table_ref: 'dbo.Patients',
  column_name: 'intake_notes',
  sampled_rows: 10,
  parse_error_rows: 0,
  truncated: false,
  nodes: [
    {
      path: '$',
      parent_path: null,
      key: '$',
      depth: 0,
      value_types: ['object'],
      present_count: 10,
      frequency: 1,
      is_leaf: false,
      masked_samples: [],
      sensitivity_hint: null,
    },
    {
      path: '$.member.email',
      parent_path: '$',
      key: 'email',
      depth: 2,
      value_types: ['string'],
      present_count: 10,
      frequency: 1,
      is_leaf: true,
      masked_samples: ['a***@e***.org'],
      sensitivity_hint: 'phi.direct',
    },
  ],
  sample_documents: [{ member: { email: 'a***@e***.org' } }],
};

describe('TransformPresetDrawer lazy-loaded specialized editors', () => {
  beforeEach(() => {
    setLazyRetryBaseDelayMs(0);
    resetAllLazyLoaders();
    setLazyImportInterceptor(null);
  });

  afterEach(() => {
    setLazyImportInterceptor(null);
    resetAllLazyLoaders();
    vi.restoreAllMocks();
  });

  it('keeps specialized editors and Document View out of static value imports in TransformPresetDrawer', () => {
    const drawerSource = readFileSync(
      resolve(process.cwd(), 'src/components/TransformPresetDrawer.tsx'),
      'utf8',
    );

    const staticValueImportRe = /^\s*import\s+(?!type\b)[\s\S]*?\s+from\s+['"]([^'"]+)['"];?/gm;
    const staticValueSpecifiers = Array.from(
      drawerSource.matchAll(staticValueImportRe),
      (m) => m[1],
    );

    expect(staticValueSpecifiers).not.toContain('./TemplateEditorSection');
    expect(staticValueSpecifiers).not.toContain('./NumericRuleEditorSection');
    expect(staticValueSpecifiers).not.toContain('./ArrayMapEditorSection');
    expect(staticValueSpecifiers).not.toContain('./JsonDocumentViewModal');
  });

  it('does not fetch any specialized editor or Document View chunks for common scalar actions', async () => {
    const user = userEvent.setup();
    const requestedIds: string[] = [];

    setLazyImportInterceptor((id, importer) => {
      if (id && LAZY_EDITOR_IDS.has(id)) {
        requestedIds.push(id);
      }
      return importer();
    });

    renderDrawer({
      initialColumnRule: {
        column: 'mrn',
        action: 'tokenize',
        classification: 'phi.direct',
        key_name: 'patient-token-key',
      },
    });

    const drawer = screen.getByTestId('transform-preset-drawer');
    const actionSelect = within(drawer).getByLabelText<HTMLSelectElement>(/^action$/i);
    expect(actionSelect).toHaveValue('tokenize');
    expect(requestedIds).toEqual([]);

    await user.selectOptions(actionSelect, 'null');
    expect(actionSelect).toHaveValue('null');
    expect(requestedIds).toEqual([]);

    await user.selectOptions(actionSelect, 'redact');
    expect(actionSelect).toHaveValue('redact');
    expect(requestedIds).toEqual([]);
  });

  it('shows inline loading status and recovers from chunk failure for TemplateEditorSection without losing drawer state', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let attempts = 0;
    let shouldFail = true;
    const firstAttemptGate = createDeferred<void>();

    setLazyImportInterceptor((id, importer) => {
      if (id === 'template-editor-section') {
        attempts += 1;
        if (attempts === 1) {
          return firstAttemptGate.promise.then(() =>
            Promise.reject(
              new TypeError(
                'Failed to fetch dynamically imported module: TemplateEditorSection.js',
              ),
            ),
          );
        }
        if (shouldFail) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: TemplateEditorSection.js'),
          );
        }
      }
      return importer();
    });

    renderDrawer({
      initialColumnRule: {
        column: 'display_name',
        action: 'keep',
        classification: 'public',
      },
    });

    const drawer = screen.getByTestId('transform-preset-drawer');
    const actionSelect = within(drawer).getByLabelText<HTMLSelectElement>(/^action$/i);

    await user.selectOptions(actionSelect, 'template');
    expect(within(drawer).getByText('Loading template editor…')).toBeInTheDocument();

    firstAttemptGate.resolve();

    const alert = await within(drawer).findByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to load template editor');
    expect(alert).toHaveTextContent(
      'This section could not be loaded after a brief network interruption.',
    );
    // Drawer and selected action remain intact during failure.
    expect(actionSelect).toHaveValue('template');

    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await within(drawer).findByTestId('template-editor-section')).toBeInTheDocument();
    expect(attempts).toBe(MAX_LAZY_RETRIES + 2);
  });

  it('shows inline loading status and recovers from chunk failure for NumericRuleEditorSection', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let attempts = 0;
    let shouldFail = true;
    const firstAttemptGate = createDeferred<void>();

    setLazyImportInterceptor((id, importer) => {
      if (id === 'numeric-rule-editor-section') {
        attempts += 1;
        if (attempts === 1) {
          return firstAttemptGate.promise.then(() =>
            Promise.reject(
              new TypeError(
                'Failed to fetch dynamically imported module: NumericRuleEditorSection.js',
              ),
            ),
          );
        }
        if (shouldFail) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: NumericRuleEditorSection.js',
            ),
          );
        }
      }
      return importer();
    });

    renderDrawer({
      initialColumnRule: {
        column: 'total',
        action: 'keep',
        classification: 'public',
      },
    });

    const drawer = screen.getByTestId('transform-preset-drawer');
    const actionSelect = within(drawer).getByLabelText<HTMLSelectElement>(/^action$/i);

    await user.selectOptions(actionSelect, 'algebraic');
    expect(within(drawer).getByText('Loading numeric rule editor…')).toBeInTheDocument();

    firstAttemptGate.resolve();

    const alert = await within(drawer).findByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to load numeric rule editor');
    expect(actionSelect).toHaveValue('algebraic');

    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await within(drawer).findByTestId('numeric-rule-editor-section')).toBeInTheDocument();
    expect(attempts).toBe(MAX_LAZY_RETRIES + 2);
  });

  it('shows inline loading status and recovers from chunk failure for ArrayMapEditorSection and ArrayMapPreviewList', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () =>
        HttpResponse.json({
          policy_id: POLICY_CLINICAL,
          snapshot_id: SNAP_CLINICAL_FULL,
          table: 'dbo.Patients',
          sample_source: 'synthetic',
          columns: [
            {
              column: 'tags',
              action: 'array_map',
              dropped: false,
              samples: [{ input: '["alpha","beta"]', output: '["***","***"]' }],
              warnings: [],
            },
          ],
        }),
      ),
    );

    let editorAttempts = 0;
    let previewAttempts = 0;
    let failEditor = true;
    let failPreview = true;
    const editorGate = createDeferred<void>();
    const previewGate = createDeferred<void>();

    setLazyImportInterceptor((id, importer) => {
      if (id === 'array-map-editor-section') {
        editorAttempts += 1;
        if (editorAttempts === 1) {
          return editorGate.promise.then(() =>
            Promise.reject(
              new TypeError(
                'Failed to fetch dynamically imported module: ArrayMapEditorSection.js',
              ),
            ),
          );
        }
        if (failEditor) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: ArrayMapEditorSection.js'),
          );
        }
      }
      if (id === 'array-map-preview-list') {
        previewAttempts += 1;
        if (previewAttempts === 1) {
          return previewGate.promise.then(() =>
            Promise.reject(
              new TypeError(
                'Failed to fetch dynamically imported module: ArrayMapEditorSection.js',
              ),
            ),
          );
        }
        if (failPreview) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: ArrayMapEditorSection.js'),
          );
        }
      }
      return importer();
    });

    renderDrawer({
      canPreview: true,
      initialColumnRule: {
        column: 'tags',
        action: 'array_map',
        classification: 'public',
        transform_params: defaultArrayMapParams(),
      },
    });

    const drawer = screen.getByTestId('transform-preset-drawer');
    expect(within(drawer).getByText('Loading array map editor…')).toBeInTheDocument();
    expect(await within(drawer).findByText('Loading array map preview…')).toBeInTheDocument();

    editorGate.resolve();
    previewGate.resolve();

    await waitFor(() => {
      expect(within(drawer).getAllByRole('alert')).toHaveLength(2);
    });
    expect(editorAttempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(previewAttempts).toBe(MAX_LAZY_RETRIES + 1);

    const alerts = within(drawer).getAllByRole('alert');
    const previewAlert = alerts.find((el) =>
      el.textContent?.includes('Unable to load array map preview'),
    );
    const editorAlert = alerts.find((el) =>
      el.textContent?.includes('Unable to load array map editor'),
    );
    expect(previewAlert).toBeDefined();
    expect(editorAlert).toBeDefined();

    failPreview = false;
    failEditor = false;
    await user.click(within(previewAlert!).getByRole('button', { name: 'Try again' }));
    await user.click(within(editorAlert!).getByRole('button', { name: 'Try again' }));

    expect(await within(drawer).findByTestId('array-map-editor-section')).toBeInTheDocument();
    expect(await within(drawer).findByTestId('array-map-live-preview')).toBeInTheDocument();
    expect(editorAttempts).toBe(MAX_LAZY_RETRIES + 2);
    expect(previewAttempts).toBe(MAX_LAZY_RETRIES + 2);
  });

  it('shows modal loading fallback, isolates chunk failure, resets loader, restores focus, and recovers on retry for JsonDocumentViewModal', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let modalAttempts = 0;
    let mode: 'hold' | 'fail' | 'succeed' = 'hold';
    const holdGate = createDeferred<void>();

    setLazyImportInterceptor((id, importer) => {
      if (id === 'json-document-view-modal') {
        modalAttempts += 1;
        if (mode === 'hold') {
          return holdGate.promise.then(() => importer());
        }
        if (mode === 'fail') {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: JsonDocumentViewModal.js'),
          );
        }
      }
      return importer();
    });

    renderDrawer({
      jsonColumnSchema: SAMPLE_JSON_SCHEMA,
      initialColumnRule: {
        column: 'intake_notes',
        action: 'json_mask',
        classification: 'phi.direct',
        transform_params: {
          path_rules: [
            {
              path: '$.member.email',
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 4 },
            },
          ],
          on_parse_error: 'null',
        },
      },
    });

    const drawer = screen.getByTestId('transform-preset-drawer');
    const openDocBtn = within(drawer).getByTestId('open-document-view-button');

    // 1. Loading fallback shows and Cancel restores focus to the trigger button.
    await user.click(openDocBtn);
    expect(screen.getByText('Loading Document View…')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Loading Document View…')).not.toBeInTheDocument();
    expect(openDocBtn).toHaveFocus();

    // Reset loaders cleanly before testing failure -> dismiss -> focus restore -> retry.
    resetAllLazyLoaders();
    modalAttempts = 0;
    mode = 'fail';

    // 2. Chunk failure shows DialogErrorBoundary alert; Close resets failed loader and restores focus.
    await user.click(openDocBtn);
    const alert = await screen.findByRole('alert');
    expect(modalAttempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to open Document View');
    expect(alert).toHaveTextContent(
      'Document View could not be loaded after a brief network interruption.',
    );
    // Underlying drawer remains open with its draft action intact.
    expect(within(drawer).getByLabelText(/^action$/i)).toHaveValue('json_mask');

    await user.click(within(alert).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(openDocBtn).toHaveFocus();

    // 3. Re-opening after dismiss triggers a fresh load (loader was reset on dismiss); failing then clicking Try again recovers.
    await user.click(openDocBtn);
    const retryAlert = await screen.findByRole('alert');
    expect(modalAttempts).toBe((MAX_LAZY_RETRIES + 1) * 2);

    mode = 'succeed';
    await user.click(within(retryAlert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('doc-view-tree')).toBeInTheDocument();
    expect(modalAttempts).toBe((MAX_LAZY_RETRIES + 1) * 2 + 1);

    // Release earlier deferred promise to avoid dangling promise handles.
    holdGate.resolve();
  });

  it('resets a failed JsonDocumentViewModal loader when switching away from json_mask or unmounting', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let modalAttempts = 0;
    let shouldFail = true;

    setLazyImportInterceptor((id, importer) => {
      if (id === 'json-document-view-modal') {
        modalAttempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: JsonDocumentViewModal.js'),
          );
        }
      }
      return importer();
    });

    const firstRender = renderDrawer({
      jsonColumnSchema: SAMPLE_JSON_SCHEMA,
      initialColumnRule: {
        column: 'intake_notes',
        action: 'json_mask',
        classification: 'phi.direct',
        transform_params: {
          path_rules: [
            {
              path: '$.member.email',
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 4 },
            },
          ],
          on_parse_error: 'null',
        },
      },
    });

    const drawer = screen.getByTestId('transform-preset-drawer');
    const actionSelect = within(drawer).getByLabelText(/^action$/i);
    await user.click(within(drawer).getByTestId('open-document-view-button'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to open Document View');
    expect(modalAttempts).toBe(MAX_LAZY_RETRIES + 1);

    // Switching action away from json_mask without clicking Close resets the failed loader.
    shouldFail = false;
    await user.selectOptions(actionSelect, 'redact');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Switching back to json_mask re-attempts loading and succeeds instead of replaying the cached error.
    await user.selectOptions(actionSelect, 'json_mask');
    expect(await screen.findByTestId('doc-view-tree')).toBeInTheDocument();
    expect(modalAttempts).toBe(MAX_LAZY_RETRIES + 2);
    firstRender.unmount();

    // Also verify unmount cleans up a failed loader so a fresh drawer mount retries cleanly.
    resetAllLazyLoaders();
    modalAttempts = 0;
    shouldFail = true;

    const secondRender = renderDrawer({
      jsonColumnSchema: SAMPLE_JSON_SCHEMA,
      initialColumnRule: {
        column: 'intake_notes',
        action: 'json_mask',
        classification: 'phi.direct',
        transform_params: {
          path_rules: [
            {
              path: '$.member.email',
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 4 },
            },
          ],
          on_parse_error: 'null',
        },
      },
    });

    const secondDrawer = screen.getByTestId('transform-preset-drawer');
    await user.click(within(secondDrawer).getByTestId('open-document-view-button'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to open Document View');
    expect(modalAttempts).toBe(MAX_LAZY_RETRIES + 1);

    secondRender.unmount();

    shouldFail = false;
    renderDrawer({
      jsonColumnSchema: SAMPLE_JSON_SCHEMA,
      initialColumnRule: {
        column: 'intake_notes',
        action: 'json_mask',
        classification: 'phi.direct',
        transform_params: {
          path_rules: [
            {
              path: '$.member.email',
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 4 },
            },
          ],
          on_parse_error: 'null',
        },
      },
    });

    const thirdDrawer = screen.getByTestId('transform-preset-drawer');
    await user.click(within(thirdDrawer).getByTestId('open-document-view-button'));
    expect(await screen.findByTestId('doc-view-tree')).toBeInTheDocument();
    expect(modalAttempts).toBe(MAX_LAZY_RETRIES + 2);
  });
});
