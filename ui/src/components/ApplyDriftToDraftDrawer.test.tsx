import { useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE, apiCall, setBearerToken } from '../api/client';
import type {
  ApplySchemaChangesToDraftRequest,
  ApplySchemaChangesToDraftResponse,
  DriftPreviewRow,
  Policy,
  PreviewSchemaChangesForDraftRequest,
  PreviewSchemaChangesForDraftResponse,
  SchemaChange,
} from '../api/types';
import * as presentation from '../lib/presentation';
import { CONN_CLINICAL, POLICY_CLINICAL, SINK_CLICKHOUSE, SNAP_CLINICAL_FULL } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { ApplyDriftToDraftDrawer } from './ApplyDriftToDraftDrawer';

const POLICY_LOWER_ID = '00000000-0000-4000-8000-000000000901';
const POLICY_PROD_ID = '00000000-0000-4000-8000-000000000902';

const LOWER_POLICY: Policy = {
  id: POLICY_LOWER_ID,
  name: 'clinical-lower-env',
  description: 'Lower-env clinical de-id policy',
  connection_id: CONN_CLINICAL,
  sink_id: SINK_CLICKHOUSE,
  environment: 'lower-env',
  target_mode: 'raw',
  created_by: '00000000-0000-4000-8000-000000000002',
  created_at: '2026-04-01T00:00:00Z',
  latest_version: 3,
  latest_version_state: 'approved',
  latest_approved_version: 3,
  archived_at: null,
  archived_by: null,
};

const PROD_POLICY: Policy = {
  id: POLICY_PROD_ID,
  name: 'clinical-prod-analytics',
  description: 'Prod analytics policy',
  connection_id: CONN_CLINICAL,
  sink_id: SINK_CLICKHOUSE,
  environment: 'prod-analytics',
  target_mode: 'lake',
  created_by: '00000000-0000-4000-8000-000000000002',
  created_at: '2026-04-01T00:00:00Z',
  latest_version: 2,
  latest_version_state: 'approved',
  latest_approved_version: 2,
  archived_at: null,
  archived_by: null,
};

function makeChange(
  id: string,
  tableName: string,
  columnName: string,
  kind: SchemaChange['change_kind'],
  nativeType = 'varchar(64)',
): SchemaChange {
  return {
    id,
    connection_id: CONN_CLINICAL,
    snapshot_id: SNAP_CLINICAL_FULL,
    previous_snapshot_id: 'snap-clinical-prev',
    schema_name: 'public',
    table_name: tableName,
    column_name: columnName,
    change_kind: kind,
    severity: kind === 'column_removed' ? 'breaking' : 'non_breaking',
    previous_native_type: kind === 'column_removed' ? nativeType : null,
    new_native_type: kind === 'column_added' ? nativeType : null,
    previous_logical_type: kind === 'column_removed' ? 'utf8' : null,
    new_logical_type: kind === 'column_added' ? 'utf8' : null,
    status: 'unresolved',
    details: `${kind} on public.${tableName}.${columnName}`,
    affected_policy_ids: [POLICY_CLINICAL],
    affected_policies: [
      {
        policy_id: POLICY_CLINICAL,
        policy_name: 'Clinical Lower-Env Policy',
        policy_version: 3,
      },
    ],
    detected_at: '2026-04-10T10:00:00Z',
    resolved_by: null,
    resolved_at: null,
    resolution_note: null,
  };
}

const SAMPLE_CHANGES: readonly SchemaChange[] = [
  makeChange('ch-ssn', 'patients', 'ssn', 'column_added', 'varchar(11)'),
  makeChange('ch-notes', 'patients', 'clinical_notes', 'column_added', 'text'),
  makeChange('ch-secret', 'api_keys', 'signing_secret', 'column_added', 'text'),
  makeChange('ch-username', 'users', 'username', 'column_added', 'varchar(64)'),
  makeChange('ch-hostname', 'hosts', 'hostname', 'column_added', 'varchar(128)'),
  makeChange('ch-first-name', 'users', 'first_name', 'column_added', 'varchar(64)'),
  makeChange('ch-removed', 'patients', 'legacy_notes', 'column_removed', 'text'),
];

function buildServerPreview(
  policy: Policy,
  ids: readonly string[],
): PreviewSchemaChangesForDraftResponse {
  const isLower = policy.environment === 'lower-env';
  const allRows: Record<string, DriftPreviewRow> = {
    'ch-ssn': {
      schema_change_id: 'ch-ssn',
      schema_name: 'public',
      table_name: 'patients',
      column_name: 'ssn',
      type_hint: 'varchar(11)',
      change_kind: 'column_added',
      classification: 'phi.direct',
      default_action: 'tokenize',
      forbidden_actions: isLower ? ['keep', 'generalize', 'cast'] : [],
      existing_rule: null,
      editable: true,
    },
    'ch-notes': {
      schema_change_id: 'ch-notes',
      schema_name: 'public',
      table_name: 'patients',
      column_name: 'clinical_notes',
      type_hint: 'text',
      change_kind: 'column_added',
      classification: 'free_text_possible_phi',
      default_action: 'drop',
      forbidden_actions: isLower ? ['keep', 'generalize', 'cast'] : [],
      existing_rule: null,
      editable: true,
    },
    'ch-secret': {
      schema_change_id: 'ch-secret',
      schema_name: 'public',
      table_name: 'api_keys',
      column_name: 'signing_secret',
      type_hint: 'text',
      change_kind: 'column_added',
      classification: 'secret',
      default_action: 'drop',
      forbidden_actions: isLower ? ['keep', 'redact', 'generalize', 'cast'] : [],
      existing_rule: null,
      editable: true,
    },
    'ch-username': {
      schema_change_id: 'ch-username',
      schema_name: 'public',
      table_name: 'users',
      column_name: 'username',
      type_hint: 'varchar(64)',
      change_kind: 'column_added',
      classification: 'pii',
      default_action: 'tokenize',
      forbidden_actions: [],
      existing_rule: null,
      editable: true,
    },
    'ch-hostname': {
      schema_change_id: 'ch-hostname',
      schema_name: 'public',
      table_name: 'hosts',
      column_name: 'hostname',
      type_hint: 'varchar(128)',
      change_kind: 'column_added',
      classification: 'pii',
      default_action: 'tokenize',
      forbidden_actions: [],
      existing_rule: null,
      editable: true,
    },
    'ch-first-name': {
      schema_change_id: 'ch-first-name',
      schema_name: 'public',
      table_name: 'users',
      column_name: 'first_name',
      type_hint: 'varchar(64)',
      change_kind: 'column_added',
      classification: 'pii',
      default_action: isLower ? 'fake' : 'tokenize',
      forbidden_actions: [],
      existing_rule: null,
      editable: true,
    },
    'ch-removed': {
      schema_change_id: 'ch-removed',
      schema_name: 'public',
      table_name: 'patients',
      column_name: 'legacy_notes',
      type_hint: 'text',
      change_kind: 'column_removed',
      classification: 'phi.direct',
      default_action: null,
      forbidden_actions: [],
      existing_rule: {
        column: 'legacy_notes',
        classification: 'phi.direct',
        action: 'tokenize',
        entity_type: null,
        key_name: null,
      },
      editable: false,
    },
  };
  return {
    policy_id: policy.id,
    policy_name: policy.name,
    environment: policy.environment,
    base_version: policy.latest_approved_version ?? policy.latest_version,
    rows: ids.map((id) => allRows[id]).filter((r): r is DriftPreviewRow => Boolean(r)),
  };
}

function buildLargePreview(count: number): {
  changes: SchemaChange[];
  response: PreviewSchemaChangesForDraftResponse;
} {
  const changes: SchemaChange[] = [];
  const rows: DriftPreviewRow[] = [];
  for (let i = 0; i < count; i += 1) {
    const tableIdx = Math.floor(i / 4);
    const colIdx = i % 4;
    const tableName = `tbl_${String(tableIdx).padStart(4, '0')}`;
    const colName = `col_${tableIdx}_${colIdx}`;
    const id = `chg-${i}`;
    if (colIdx === 0) {
      changes.push(makeChange(id, tableName, colName, 'table_added'));
    }
    const isPii = colIdx === 1;
    rows.push({
      schema_change_id: id,
      schema_name: 'dbo',
      table_name: tableName,
      column_name: colName,
      type_hint: 'nvarchar(100)',
      change_kind: 'table_added',
      classification: isPii ? 'pii' : 'public',
      default_action: isPii ? 'tokenize' : 'keep',
      forbidden_actions: isPii ? ['keep'] : [],
      existing_rule: null,
      editable: true,
    });
  }
  return {
    changes,
    response: {
      policy_id: LOWER_POLICY.id,
      policy_name: LOWER_POLICY.name,
      environment: 'lower-env',
      base_version: 3,
      rows,
    },
  };
}

function makeDraftResponse(
  body: ApplySchemaChangesToDraftRequest,
): ApplySchemaChangesToDraftResponse {
  return {
    policy_id: body.policy_id,
    policy_name: LOWER_POLICY.name,
    base_version: 3,
    draft_version: {
      id: '00000000-0000-4000-8000-000000000999',
      policy_id: body.policy_id,
      version: 4,
      definition: { tables: [] },
      definition_hash: 'hash-v4',
      state: 'draft',
      author_id: '00000000-0000-4000-8000-000000000002',
      created_at: '2026-04-10T10:05:00Z',
      submitted_at: null,
      finalized_at: null,
    },
    applied_schema_change_ids: body.schema_change_ids,
  };
}

function renderDrawer(options?: {
  changes?: readonly SchemaChange[];
  policies?: readonly Policy[];
  defaultPolicyId?: string | null;
  policiesQueryState?: 'loading' | 'error' | 'ready';
  onStaged?: (result: ApplySchemaChangesToDraftResponse, firstTableKey: string | undefined) => void;
}) {
  const { accessToken } = issueMockSession('alex.steward');
  setBearerToken(accessToken);
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  const onClose = vi.fn();
  const onStaged = options?.onStaged ?? vi.fn();
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <ApplyDriftToDraftDrawer
        open
        openKey={1}
        changes={options?.changes ?? SAMPLE_CHANGES}
        candidatePolicies={options?.policies ?? [LOWER_POLICY, PROD_POLICY]}
        defaultPolicyId={options?.defaultPolicyId ?? LOWER_POLICY.id}
        policiesQueryState={options?.policiesQueryState}
        onClose={onClose}
        onStaged={onStaged}
      />
    </QueryClientProvider>,
  );
  return { ...utils, onClose, onStaged };
}

function disabledOptionValues(select: HTMLSelectElement): string[] {
  return Array.from(select.options)
    .filter((opt) => opt.disabled)
    .map((opt) => opt.value);
}

afterEach(() => {
  setBearerToken(null);
});

describe('ApplyDriftToDraftDrawer (server-authoritative preview rules)', () => {
  it('renders server-reported forbidden actions, defaults, inline notes, and plain-language removal copy in lower-env', async () => {
    const user = userEvent.setup();
    let capturedApplyBody: ApplySchemaChangesToDraftRequest | null = null;

    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, async ({ request }) => {
        const body = (await request.json()) as PreviewSchemaChangesForDraftRequest;
        const policy = body.policy_id === PROD_POLICY.id ? PROD_POLICY : LOWER_POLICY;
        return HttpResponse.json(buildServerPreview(policy, body.schema_change_ids));
      }),
      http.post(`${API_BASE}/schema-changes/apply-to-draft`, async ({ request }) => {
        capturedApplyBody = (await request.json()) as ApplySchemaChangesToDraftRequest;
        return HttpResponse.json(makeDraftResponse(capturedApplyBody), { status: 201 });
      }),
    );

    const onStaged = vi.fn();
    renderDrawer({ onStaged });

    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });

    // Wait for server preview rows to render (WCAG 2.5.3 prefixed visible label).
    const ssnSelect = await within(dialog).findByLabelText<HTMLSelectElement>(
      /^default transform for public\.patients\.ssn$/i,
    );
    expect(within(dialog).getByTestId('apply-drift-rules-sync-bar')).toHaveTextContent(
      /lower-env rules synced from server/i,
    );
    const notesSelect = within(dialog).getByLabelText<HTMLSelectElement>(
      /^default transform for public\.patients\.clinical_notes$/i,
    );
    const secretSelect = within(dialog).getByLabelText<HTMLSelectElement>(
      /^default transform for public\.api_keys\.signing_secret$/i,
    );
    const usernameSelect = within(dialog).getByLabelText<HTMLSelectElement>(
      /^default transform for public\.users\.username$/i,
    );
    const hostnameSelect = within(dialog).getByLabelText<HTMLSelectElement>(
      /^default transform for public\.hosts\.hostname$/i,
    );
    const firstNameSelect = within(dialog).getByLabelText<HTMLSelectElement>(
      /^default transform for public\.users\.first_name$/i,
    );

    // Direct PHI & Possible PHI (Free Text): disable Keep, Generalize, Cast.
    expect(ssnSelect).toHaveValue('tokenize');
    expect(disabledOptionValues(ssnSelect)).toEqual(['generalize', 'cast', 'keep']);
    const ssnNote = within(dialog).getByTestId('apply-drift-blocked-note-ssn');
    expect(ssnNote).toHaveTextContent('Blocked in lower-env: Keep, Generalize, Cast');
    expect(ssnNote.id).toBeTruthy();
    expect(ssnSelect).toHaveAttribute('aria-describedby', ssnNote.id);
    expect(ssnSelect).toHaveAccessibleDescription('Blocked in lower-env: Keep, Generalize, Cast');

    expect(notesSelect).toHaveValue('drop');
    expect(disabledOptionValues(notesSelect)).toEqual(['generalize', 'cast', 'keep']);
    const notesNote = within(dialog).getByTestId('apply-drift-blocked-note-clinical_notes');
    expect(notesNote).toHaveTextContent('Blocked in lower-env: Keep, Generalize, Cast');
    expect(notesSelect).toHaveAttribute('aria-describedby', notesNote.id);

    // Secret: disable Keep, Redact, Generalize, Cast.
    expect(secretSelect).toHaveValue('drop');
    expect(disabledOptionValues(secretSelect)).toEqual(['redact', 'generalize', 'cast', 'keep']);
    const secretNote = within(dialog).getByTestId('apply-drift-blocked-note-signing_secret');
    expect(secretNote).toHaveTextContent('Blocked in lower-env: Keep, Redact, Generalize, Cast');
    expect(secretSelect).toHaveAttribute('aria-describedby', secretNote.id);

    // PII: Keep (pass-through) stays enabled; username & hostname default to Tokenize; first_name defaults to Fake.
    expect(usernameSelect).toHaveValue('tokenize');
    expect(disabledOptionValues(usernameSelect)).toEqual([]);
    const usernameNote = within(dialog).getByTestId('apply-drift-blocked-note-username');
    expect(usernameNote).toHaveTextContent('All transforms allowed in lower-env');
    expect(usernameSelect).toHaveAttribute('aria-describedby', usernameNote.id);
    expect(usernameSelect).toHaveAccessibleDescription('All transforms allowed in lower-env');
    expect(hostnameSelect).toHaveValue('tokenize');
    expect(disabledOptionValues(hostnameSelect)).toEqual([]);
    expect(firstNameSelect).toHaveValue('fake');
    expect(disabledOptionValues(firstNameSelect)).toEqual([]);

    // Plain-language removal copy with zero internal PolicyColumnRule identifier.
    const removedRow = within(dialog).getByTestId('apply-drift-row-legacy_notes');
    expect(removedRow).toHaveTextContent('Removes stale column rule (currently Tokenize).');
    expect(removedRow.textContent).not.toContain('PolicyColumnRule');

    // Selecting Keep on PII username is allowed and sent as an explicit override; unchanged defaults are omitted.
    await user.selectOptions(usernameSelect, 'keep');
    expect(usernameSelect).toHaveValue('keep');

    await user.click(within(dialog).getByRole('button', { name: /^stage draft v4$/i }));
    await waitFor(() => {
      expect(onStaged).toHaveBeenCalledTimes(1);
    });
    expect(capturedApplyBody).not.toBeNull();
    expect(capturedApplyBody!.column_overrides).toEqual([
      {
        schema_name: 'public',
        table_name: 'users',
        column_name: 'username',
        action: 'keep',
        classification: 'pii',
      },
    ]);
  });

  it('refetches preview and resets overrides when switching between lower-env and prod-analytics policies', async () => {
    const user = userEvent.setup();
    const requestedPolicyIds: string[] = [];

    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, async ({ request }) => {
        const body = (await request.json()) as PreviewSchemaChangesForDraftRequest;
        requestedPolicyIds.push(body.policy_id);
        const policy = body.policy_id === PROD_POLICY.id ? PROD_POLICY : LOWER_POLICY;
        return HttpResponse.json(buildServerPreview(policy, body.schema_change_ids));
      }),
    );

    renderDrawer();
    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });

    const firstNameSelect = await within(dialog).findByLabelText<HTMLSelectElement>(
      /^default transform for public\.users\.first_name$/i,
    );
    expect(firstNameSelect).toHaveValue('fake');

    // Override username in lower-env before switching policy.
    const usernameSelect = within(dialog).getByLabelText<HTMLSelectElement>(
      /^default transform for public\.users\.username$/i,
    );
    await user.selectOptions(usernameSelect, 'redact');
    expect(usernameSelect).toHaveValue('redact');

    // Switch to prod-analytics.
    await user.selectOptions(within(dialog).getByLabelText(/target policy/i), PROD_POLICY.id);

    await waitFor(() => {
      expect(within(dialog).getByTestId('apply-drift-rules-sync-bar')).toHaveTextContent(
        /prod-analytics rules synced from server/i,
      );
    });

    // Stale override cleared, first_name defaults to tokenize in prod-analytics, and ssn has no disabled options.
    await waitFor(() => {
      expect(
        within(dialog).getByLabelText(/^default transform for public\.users\.first_name$/i),
      ).toHaveValue('tokenize');
    });
    expect(
      within(dialog).getByLabelText(/^default transform for public\.users\.username$/i),
    ).toHaveValue('tokenize');
    const ssnSelect = within(dialog).getByLabelText<HTMLSelectElement>(
      /^default transform for public\.patients\.ssn$/i,
    );
    expect(disabledOptionValues(ssnSelect)).toEqual([]);
    expect(requestedPolicyIds).toEqual([LOWER_POLICY.id, PROD_POLICY.id]);
  });

  it('shows a loading status while previewing and retryable error feedback when preview fails', async () => {
    const user = userEvent.setup();
    let attempt = 0;
    let releaseFirstRequest: (() => void) | null = null;

    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, async ({ request }) => {
        attempt += 1;
        const body = (await request.json()) as PreviewSchemaChangesForDraftRequest;
        if (attempt === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstRequest = resolve;
          });
          return HttpResponse.json(
            {
              error: { code: 'internal_error', message: 'preview backend temporarily unavailable' },
            },
            { status: 500 },
          );
        }
        return HttpResponse.json(buildServerPreview(LOWER_POLICY, body.schema_change_ids));
      }),
    );

    renderDrawer({ changes: [SAMPLE_CHANGES[0]!] });
    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });

    // Loading status shown and submit disabled while request is pending.
    expect(within(dialog).getByTestId('apply-drift-preview-loading')).toHaveAttribute(
      'role',
      'status',
    );
    const syncBar = within(dialog).getByTestId('apply-drift-rules-sync-bar');
    expect(syncBar).toHaveTextContent(/syncing lower-env rules from server/i);
    expect(syncBar).not.toHaveTextContent(/synced from server/i);
    expect(syncBar.querySelector('.lucide-shield-check')).toBeNull();
    expect(within(dialog).getByRole('button', { name: /^stage draft v4$/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );

    // Release first request to fail with 500.
    releaseFirstRequest!();

    const errorBanner = await within(dialog).findByTestId('apply-drift-preview-error');
    expect(errorBanner).toHaveTextContent(/preview backend temporarily unavailable/i);
    expect(syncBar).toHaveTextContent(/rules sync unavailable/i);
    expect(syncBar.querySelector('.lucide-shield-check')).toBeNull();
    expect(within(dialog).getByTestId('apply-drift-preview-lock')).toBeInTheDocument();
    expect(within(dialog).getByText(/resolve failed checks to stage draft/i)).toBeInTheDocument();
    const stageBtn = within(dialog).getByRole('button', { name: /^stage draft v4$/i });
    expect(stageBtn).toHaveAttribute('aria-disabled', 'true');
    expect(stageBtn).not.toHaveAttribute('title');
    expect(stageBtn).toHaveAccessibleDescription(
      'Resolve the preview error before staging drift changes.',
    );

    // Click Retry preview and verify recovery.
    await user.click(within(errorBanner).getByRole('button', { name: /retry preview/i }));
    expect(
      await within(dialog).findByLabelText(/^default transform for public\.patients\.ssn$/i),
    ).toHaveValue('tokenize');
    expect(syncBar).toHaveTextContent(/lower-env rules synced from server/i);
    expect(within(dialog).queryByTestId('apply-drift-preview-lock')).not.toBeInTheDocument();
    expect(
      within(dialog).queryByText(/resolve failed checks to stage draft/i),
    ).not.toBeInTheDocument();
    expect(stageBtn).toBeEnabled();
  });

  it('maintains read-only preview parity with apply-to-draft in default MSW handlers', async () => {
    setBearerToken(issueMockSession('alex.steward').accessToken);
    const changes = await apiCall('get', '/schema-changes', {
      query: { connection_id: CONN_CLINICAL },
    });
    const openChanges = changes.filter((c) => c.status !== 'resolved');
    expect(openChanges.length).toBeGreaterThan(0);

    const preview = await apiCall('post', '/schema-changes/preview-draft', {
      body: {
        policy_id: POLICY_CLINICAL,
        schema_change_ids: openChanges.map((c) => c.id),
      },
    });
    expect(preview.policy_id).toBe(POLICY_CLINICAL);
    expect(preview.environment).toBe('lower-env');
    expect(preview.rows.length).toBe(openChanges.length);

    const staged = await apiCall('post', '/schema-changes/apply-to-draft', {
      body: {
        policy_id: POLICY_CLINICAL,
        schema_change_ids: openChanges.map((c) => c.id),
        column_overrides: [],
      },
    });

    for (const row of preview.rows) {
      if (!row.editable || !row.column_name) continue;
      const tbl = staged.draft_version.definition.tables.find(
        (t) => t.schema_name === row.schema_name && t.table_name === row.table_name,
      );
      const col = tbl?.columns.find((c) => c.column === row.column_name);
      expect(col?.action).toBe(row.default_action);
    }
  });

  it('virtualizes 1,000+ preview rows, preserves off-screen overrides, and memoizes sibling rows', async () => {
    const { changes, response } = buildLargePreview(1040);
    let capturedApplyBody: ApplySchemaChangesToDraftRequest | null = null;

    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, () => HttpResponse.json(response)),
      http.post(`${API_BASE}/schema-changes/apply-to-draft`, async ({ request }) => {
        capturedApplyBody = (await request.json()) as ApplySchemaChangesToDraftRequest;
        return HttpResponse.json(makeDraftResponse(capturedApplyBody), { status: 201 });
      }),
    );

    const labelSpy = vi.spyOn(presentation, 'formatClassificationLabel');
    const onStaged = vi.fn();
    try {
      renderDrawer({ changes, policies: [LOWER_POLICY], onStaged });

      const previewRegion = await screen.findByRole('region', {
        name: 'Selected Changes (1040)',
      });
      expect(previewRegion).toHaveAttribute('data-testid', 'apply-drift-preview-list');

      const mountedRows = previewRegion.querySelectorAll('[data-testid^="apply-drift-row-"]');
      expect(mountedRows.length).toBeGreaterThan(1);
      expect(mountedRows.length).toBeLessThan(50);

      const list = within(previewRegion).getByRole('list');
      const listItems = within(list).getAllByRole('listitem');
      expect(listItems).toHaveLength(mountedRows.length);
      for (const item of listItems) {
        const idx = Number(item.getAttribute('data-index'));
        expect(item).toHaveAttribute('aria-setsize', '1040');
        expect(item).toHaveAttribute('aria-posinset', String(idx + 1));
      }

      // Edit first row and verify sibling memoization.
      labelSpy.mockClear();
      const firstSelect = within(previewRegion).getByLabelText<HTMLSelectElement>(
        'Default transform for dbo.tbl_0000.col_0_0',
      );
      expect(firstSelect.value).toBe('keep');
      expect(firstSelect).not.toHaveAttribute('aria-describedby');
      expect(within(previewRegion).queryByTestId('apply-drift-blocked-note-col_0_0')).toBeNull();
      fireEvent.change(firstSelect, { target: { value: 'redact' } });
      expect(firstSelect.value).toBe('redact');
      expect(labelSpy).toHaveBeenCalledTimes(1);

      // Scroll far down so row 0 unmounts and submit off-screen override.
      Object.defineProperties(previewRegion, {
        clientHeight: { configurable: true, value: 360 },
        scrollHeight: { configurable: true, value: 80000 },
      });
      Object.defineProperty(previewRegion, 'scrollTop', {
        configurable: true,
        writable: true,
        value: 4000,
      });
      fireEvent.scroll(previewRegion);
      expect(
        within(previewRegion).queryByTestId('apply-drift-row-col_0_0'),
      ).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /^stage draft v4$/i }));
      await waitFor(() => {
        expect(onStaged).toHaveBeenCalledTimes(1);
      });
      expect(capturedApplyBody!.column_overrides).toEqual([
        expect.objectContaining({
          schema_name: 'dbo',
          table_name: 'tbl_0000',
          column_name: 'col_0_0',
          action: 'redact',
        }),
      ]);
    } finally {
      labelSpy.mockRestore();
    }
  });

  it('keeps retry preview button focusable while retrying, ignores duplicate clicks, and restores focus to close button on recovery', async () => {
    const user = userEvent.setup();
    let attempt = 0;
    let releaseRetry: (() => void) | null = null;

    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, async ({ request }) => {
        attempt += 1;
        const body = (await request.json()) as PreviewSchemaChangesForDraftRequest;
        if (attempt === 1) {
          return HttpResponse.json(
            {
              error: { code: 'internal_error', message: 'preview backend temporarily unavailable' },
            },
            { status: 500 },
          );
        }
        await new Promise<void>((resolve) => {
          releaseRetry = resolve;
        });
        return HttpResponse.json(buildServerPreview(LOWER_POLICY, body.schema_change_ids));
      }),
    );

    renderDrawer({ changes: [SAMPLE_CHANGES[0]!] });
    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    const errorBanner = await within(dialog).findByTestId('apply-drift-preview-error');
    const retryBtn = within(errorBanner).getByRole('button', { name: /retry preview/i });

    await user.click(retryBtn);

    // Retry button stays in focus with aria-disabled/aria-busy instead of dropping focus.
    expect(retryBtn).toHaveFocus();
    expect(retryBtn).toHaveAttribute('aria-disabled', 'true');
    expect(retryBtn).toHaveAttribute('aria-busy', 'true');
    expect(retryBtn).not.toBeDisabled();
    expect(attempt).toBe(2);

    // During pending retry after an error with no cached data, all error guards stay consistent.
    const syncBar = within(dialog).getByTestId('apply-drift-rules-sync-bar');
    expect(syncBar).toHaveTextContent(/rules sync unavailable/i);
    expect(syncBar.querySelector('.lucide-shield-check')).toBeNull();
    expect(within(dialog).getByTestId('apply-drift-preview-lock')).toBeInTheDocument();
    expect(within(dialog).getByText(/resolve failed checks to stage draft/i)).toBeInTheDocument();
    const stageBtn = within(dialog).getByRole('button', { name: /^stage draft v4$/i });
    expect(stageBtn).toHaveAttribute('aria-disabled', 'true');
    expect(stageBtn).not.toHaveAttribute('title');
    expect(stageBtn).toHaveAccessibleDescription(
      'Resolve the preview error before staging drift changes.',
    );

    // Duplicate click while in flight is ignored.
    await user.click(retryBtn);
    expect(attempt).toBe(2);

    // Resolve retry and verify focus restores to the drawer close button.
    releaseRetry!();
    expect(
      await within(dialog).findByLabelText(/^default transform for public\.patients\.ssn$/i),
    ).toHaveValue('tokenize');
    expect(within(dialog).getByRole('button', { name: /close drawer/i })).toHaveFocus();
  });

  it('consolidates duplicate column rows, merges change-kind badges and forbidden actions, and emits one override per column', async () => {
    const user = userEvent.setup();
    const onStaged = vi.fn();
    let capturedApplyBody: { column_overrides?: { column_name: string; action: string }[] } | null =
      null;

    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, () =>
        HttpResponse.json({
          policy_id: LOWER_POLICY.id,
          environment: 'lower-env',
          base_version: 3,
          rows: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              column_name: 'ssn',
              type_hint: 'nvarchar(11)',
              change_kind: 'column_added',
              classification: 'phi.direct',
              default_action: 'tokenize',
              forbidden_actions: ['keep'],
              existing_rule: null,
              editable: true,
            },
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              column_name: 'ssn',
              type_hint: 'nvarchar(20)',
              change_kind: 'type_changed',
              classification: 'phi.direct',
              default_action: 'redact',
              forbidden_actions: ['null'],
              existing_rule: null,
              editable: true,
            },
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              column_name: 'legacy_mrn',
              type_hint: 'varchar(32)',
              change_kind: 'type_changed',
              classification: 'phi.direct',
              default_action: 'redact',
              forbidden_actions: ['keep'],
              existing_rule: {
                column: 'legacy_mrn',
                action: 'tokenize',
                classification: 'phi.direct',
              },
              editable: true,
            },
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              column_name: 'legacy_mrn',
              type_hint: 'varchar(32)',
              change_kind: 'column_removed',
              classification: 'phi.direct',
              default_action: null,
              forbidden_actions: [],
              existing_rule: {
                column: 'legacy_mrn',
                action: 'tokenize',
                classification: 'phi.direct',
              },
              editable: false,
            },
          ],
        }),
      ),
      http.post(`${API_BASE}/schema-changes/apply-to-draft`, async ({ request }) => {
        capturedApplyBody = (await request.json()) as {
          column_overrides?: { column_name: string; action: string }[];
        };
        return HttpResponse.json({
          policy_id: LOWER_POLICY.id,
          version: 4,
          status: 'draft',
          added_columns: 1,
          removed_columns: 1,
          resolved_change_ids: SAMPLE_CHANGES.slice(0, 2).map((c) => c.id),
        });
      }),
    );

    renderDrawer({ changes: SAMPLE_CHANGES.slice(0, 2), onStaged });
    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    expect(await within(dialog).findByText('Selected Changes (2)')).toBeInTheDocument();

    const ssnKinds = within(dialog).getByTestId('apply-drift-row-kinds-ssn');
    expect(within(ssnKinds).getByText('Column Added')).toBeInTheDocument();
    expect(within(ssnKinds).getByText('Type Changed')).toBeInTheDocument();

    const ssnSelect = within(dialog).getByLabelText<HTMLSelectElement>(
      /^default transform for dbo\.Patients\.ssn$/i,
    );
    expect(
      within(ssnSelect).getByRole<HTMLOptionElement>('option', { name: 'Keep (pass-through)' })
        .disabled,
    ).toBe(true);
    expect(
      within(ssnSelect).getByRole<HTMLOptionElement>('option', { name: 'Null' }).disabled,
    ).toBe(true);

    // Removal wins over type_changed on legacy_mrn.
    const removedRow = within(dialog).getByTestId('apply-drift-row-legacy_mrn');
    expect(within(removedRow).getByText('Remove rule')).toBeInTheDocument();
    expect(within(removedRow).queryByRole('combobox')).not.toBeInTheDocument();

    await user.selectOptions(ssnSelect, 'redact');
    await user.click(within(dialog).getByRole('button', { name: /^stage draft v4$/i }));

    await waitFor(() => {
      expect(onStaged).toHaveBeenCalledTimes(1);
    });
    expect(capturedApplyBody!.column_overrides).toEqual([
      expect.objectContaining({ column_name: 'ssn', action: 'redact' }),
    ]);
  });

  it('shows a non-blocking snapshot warning when policiesQueryState is error while keeping the drawer interactive', async () => {
    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, async ({ request }) => {
        const body = (await request.json()) as PreviewSchemaChangesForDraftRequest;
        return HttpResponse.json(buildServerPreview(LOWER_POLICY, body.schema_change_ids));
      }),
    );

    renderDrawer({ changes: [SAMPLE_CHANGES[0]!], policiesQueryState: 'error' });
    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });

    const warning = within(dialog).getByTestId('apply-drift-policies-snapshot-warning');
    expect(warning).toHaveAttribute('role', 'status');
    expect(warning).toHaveTextContent(/policy list refresh failed/i);
    expect(
      await within(dialog).findByLabelText(/^default transform for public\.patients\.ssn$/i),
    ).toHaveValue('tokenize');
    expect(within(dialog).getByRole('button', { name: /^stage draft v4$/i })).toBeEnabled();
  });

  it('renders an accessible fallback drawer when candidatePolicies is empty and restores focus to returnFocusRef on close', async () => {
    const user = userEvent.setup();
    const { accessToken } = issueMockSession('alex.steward');
    setBearerToken(accessToken);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const onCloseSpy = vi.fn();

    function EmptyPolicyHarness() {
      const [open, setOpen] = useState(false);
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      return (
        <QueryClientProvider client={queryClient}>
          <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>
            Open empty drawer
          </button>
          <ApplyDriftToDraftDrawer
            open={open}
            openKey={1}
            changes={[SAMPLE_CHANGES[0]!]}
            candidatePolicies={[]}
            defaultPolicyId={null}
            returnFocusRef={triggerRef}
            onClose={() => {
              onCloseSpy();
              setOpen(false);
            }}
            onStaged={vi.fn()}
          />
        </QueryClientProvider>
      );
    }

    render(<EmptyPolicyHarness />);
    const trigger = screen.getByRole('button', { name: /open empty drawer/i });
    await user.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    const fallback = within(dialog).getByTestId('apply-drift-no-policy-fallback');
    expect(fallback).toHaveAttribute('role', 'alert');
    expect(fallback).toHaveTextContent(/no eligible target policy available/i);

    await user.click(within(dialog).getByRole('button', { name: /^close$/i }));
    expect(onCloseSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /apply drift to draft policy/i })).toBeNull();
    });
    expect(trigger).toHaveFocus();
  });

  it('excludes geo from drift action dropdown and displays Policy Editor pairing note', async () => {
    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, async ({ request }) => {
        const body = (await request.json()) as PreviewSchemaChangesForDraftRequest;
        return HttpResponse.json(buildServerPreview(PROD_POLICY, body.schema_change_ids));
      }),
    );

    renderDrawer({
      changes: [SAMPLE_CHANGES[0]!],
      policies: [PROD_POLICY],
      defaultPolicyId: PROD_POLICY.id,
    });

    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    const actionSelect = await within(dialog).findByLabelText<HTMLSelectElement>(
      /^default transform for public\.patients\.ssn$/i,
    );
    expect(within(actionSelect).queryByRole('option', { name: /^Geo$/i })).toBeNull();
    expect(within(dialog).getByTestId('apply-drift-geo-note')).toHaveTextContent(
      /configure latitude\/longitude pairs in the policy editor/i,
    );
  });

  it('skips parent-locked columns in linked child policies and disables their controls', async () => {
    const user = userEvent.setup();
    const CHILD_POLICY_ID = '00000000-0000-4000-8000-000000000991';
    const childPolicy: Policy = {
      ...LOWER_POLICY,
      id: CHILD_POLICY_ID,
      name: 'clinical-child-qa',
      parent_policy_id: POLICY_CLINICAL,
      parent_policy_name: 'Lower-Env Clinical De-ID',
      inherited_parent_version: 2,
      parent_latest_approved_version: 2,
      parent_update_available: false,
    };

    let submittedPayload: ApplySchemaChangesToDraftRequest | null = null;
    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, async ({ request }) => {
        const body = (await request.json()) as PreviewSchemaChangesForDraftRequest;
        return HttpResponse.json(buildServerPreview(childPolicy, body.schema_change_ids));
      }),
      http.get(`${API_BASE}/policies/${CHILD_POLICY_ID}/inheritance`, () =>
        HttpResponse.json({
          policy_id: CHILD_POLICY_ID,
          parent_policy_id: POLICY_CLINICAL,
          parent_policy_name: 'Lower-Env Clinical De-ID',
          inherited_parent_version: 2,
          parent_latest_approved_version: 2,
          parent_update_available: false,
          pending_new_parent_rules: 0,
          pending_updated_parent_rules: 0,
          local_override_count: 0,
          parent_definition: { tables: [] },
          column_origins: [
            {
              schema_name: 'public',
              table_name: 'patients',
              column: 'ssn',
              origin: 'locked_by_parent',
              parent_rule: {
                column: 'ssn',
                action: 'redact',
                classification: 'phi.direct',
                locked_for_children: true,
              },
              introduced_in_parent_version: null,
            },
          ],
        }),
      ),
      http.post(`${API_BASE}/schema-changes/apply-to-draft`, async ({ request }) => {
        submittedPayload = (await request.json()) as ApplySchemaChangesToDraftRequest;
        return HttpResponse.json(makeDraftResponse(submittedPayload), { status: 201 });
      }),
    );

    const onStaged = vi.fn();
    renderDrawer({
      changes: [SAMPLE_CHANGES[0]!, SAMPLE_CHANGES[1]!],
      policies: [childPolicy],
      defaultPolicyId: childPolicy.id,
      onStaged,
    });

    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    expect(await within(dialog).findByTestId('apply-drift-locked-badge-ssn')).toHaveTextContent(
      /locked by parent/i,
    );
    expect(within(dialog).getByTestId('apply-drift-locked-summary')).toHaveTextContent(
      /skipping 1 parent-locked column/i,
    );

    const ssnSelect = within(dialog).getByLabelText<HTMLSelectElement>(
      /^default transform for public\.patients\.ssn$/i,
    );
    expect(ssnSelect).toBeDisabled();

    const notesSelect = within(dialog).getByLabelText<HTMLSelectElement>(
      /^default transform for public\.patients\.clinical_notes$/i,
    );
    expect(notesSelect).not.toBeDisabled();
    await user.selectOptions(notesSelect, 'redact');

    await user.click(within(dialog).getByRole('button', { name: /stage draft v4/i }));
    await waitFor(() => {
      expect(onStaged).toHaveBeenCalledTimes(1);
    });
    expect(submittedPayload).toEqual({
      policy_id: CHILD_POLICY_ID,
      schema_change_ids: ['ch-notes'],
      column_overrides: [
        {
          schema_name: 'public',
          table_name: 'patients',
          column_name: 'clinical_notes',
          action: 'redact',
          classification: 'free_text_possible_phi',
        },
      ],
    });
  });

  it('fails closed in ApplyDriftToDraftDrawer when inheritance query fails and recovers on Retry', async () => {
    const user = userEvent.setup();
    const CHILD_POLICY_ID = '00000000-0000-4000-8000-000000000992';
    const childPolicy: Policy = {
      ...LOWER_POLICY,
      id: CHILD_POLICY_ID,
      name: 'clinical-child-retry',
      parent_policy_id: POLICY_CLINICAL,
      parent_policy_name: 'Lower-Env Clinical De-ID',
      inherited_parent_version: 2,
      parent_latest_approved_version: 2,
      parent_update_available: false,
    };

    let shouldFail = true;
    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, async ({ request }) => {
        const body = (await request.json()) as PreviewSchemaChangesForDraftRequest;
        return HttpResponse.json(buildServerPreview(childPolicy, body.schema_change_ids));
      }),
      http.get(`${API_BASE}/policies/${CHILD_POLICY_ID}/inheritance`, () => {
        if (shouldFail) {
          return HttpResponse.json(
            { error: { code: 'internal_error', message: 'Inheritance service unavailable' } },
            { status: 500 },
          );
        }
        return HttpResponse.json({
          policy_id: CHILD_POLICY_ID,
          parent_policy_id: POLICY_CLINICAL,
          parent_policy_name: 'Lower-Env Clinical De-ID',
          inherited_parent_version: 2,
          parent_latest_approved_version: 2,
          parent_update_available: false,
          pending_new_parent_rules: 0,
          pending_updated_parent_rules: 0,
          local_override_count: 0,
          parent_definition: { tables: [] },
          column_origins: [],
        });
      }),
    );

    renderDrawer({
      changes: [SAMPLE_CHANGES[1]!],
      policies: [childPolicy],
      defaultPolicyId: childPolicy.id,
    });

    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    const errBox = await within(dialog).findByTestId('apply-drift-inheritance-error');
    expect(errBox).toHaveTextContent(/failed to load parent inheritance rules/i);
    expect(within(dialog).getByRole('button', { name: /stage draft v4/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );

    shouldFail = false;
    await user.click(within(errBox).getByRole('button', { name: /^retry$/i }));
    await waitFor(() => {
      expect(within(dialog).queryByTestId('apply-drift-inheritance-error')).toBeNull();
    });
    expect(within(dialog).getByRole('button', { name: /stage draft v4/i })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('offers character_substitution on editable rows, gates integer_key to integer type_hints, requires a key, and submits key_name', async () => {
    const user = userEvent.setup();
    const intChange = makeChange(
      'ch-account-id',
      'patients',
      'account_id',
      'column_added',
      'Int64',
    );
    const strChange = makeChange(
      'ch-mrn-code',
      'patients',
      'mrn_code',
      'column_added',
      'varchar(32)',
    );
    let capturedApplyBody: ApplySchemaChangesToDraftRequest | null = null;

    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, () =>
        HttpResponse.json<PreviewSchemaChangesForDraftResponse>({
          policy_id: PROD_POLICY.id,
          policy_name: PROD_POLICY.name,
          environment: 'prod-analytics',
          base_version: 2,
          rows: [
            {
              schema_change_id: intChange.id,
              schema_name: 'public',
              table_name: 'patients',
              column_name: 'account_id',
              type_hint: 'Int64',
              change_kind: 'column_added',
              classification: 'public',
              default_action: 'keep',
              forbidden_actions: [],
              existing_rule: null,
              editable: true,
            },
            {
              schema_change_id: strChange.id,
              schema_name: 'public',
              table_name: 'patients',
              column_name: 'mrn_code',
              type_hint: 'varchar(32)',
              change_kind: 'column_added',
              classification: 'phi.direct',
              default_action: 'redact',
              forbidden_actions: [],
              existing_rule: null,
              editable: true,
            },
          ],
        }),
      ),
      http.post(`${API_BASE}/schema-changes/apply-to-draft`, async ({ request }) => {
        capturedApplyBody = (await request.json()) as ApplySchemaChangesToDraftRequest;
        return HttpResponse.json(makeDraftResponse(capturedApplyBody));
      }),
    );

    const onStaged = vi.fn();
    renderDrawer({
      changes: [intChange, strChange],
      policies: [PROD_POLICY],
      defaultPolicyId: PROD_POLICY.id,
      onStaged,
    });

    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    const intRow = await within(dialog).findByTestId('apply-drift-row-account_id');
    const strRow = await within(dialog).findByTestId('apply-drift-row-mrn_code');

    const intSelect = within(intRow).getByRole<HTMLSelectElement>('combobox', {
      name: /default transform for public\.patients\.account_id/i,
    });
    const strSelect = within(strRow).getByRole<HTMLSelectElement>('combobox', {
      name: /default transform for public\.patients\.mrn_code/i,
    });

    const intOptions = Array.from(intSelect.options).map((o) => o.value);
    const strOptions = Array.from(strSelect.options).map((o) => o.value);

    // Both rows offer character_substitution; only Int64 row offers integer_key.
    expect(intOptions).toContain('character_substitution');
    expect(intOptions).toContain('integer_key');
    expect(strOptions).toContain('character_substitution');
    expect(strOptions).not.toContain('integer_key');

    // Selecting integer_key on account_id and character_substitution on mrn_code reveals required inline key inputs and blocks submit.
    await user.selectOptions(intSelect, 'integer_key');
    await user.selectOptions(strSelect, 'character_substitution');

    const intKeyInput = within(intRow).getByTestId('apply-drift-key-input-account_id');
    const strKeyInput = within(strRow).getByTestId('apply-drift-key-input-mrn_code');
    expect(intKeyInput).toHaveAttribute('aria-invalid', 'true');
    expect(strKeyInput).toHaveAttribute('aria-invalid', 'true');

    const stageBtn = within(dialog).getByRole('button', { name: /stage draft v3/i });
    expect(stageBtn).toHaveAttribute('aria-disabled', 'true');

    // Manual key-name entry works when session lacks keys:read.
    await user.type(intKeyInput, 'acct-int-key');
    expect(stageBtn).toHaveAttribute('aria-disabled', 'true');

    await user.type(strKeyInput, 'mrn-sub-key');
    expect(stageBtn).not.toHaveAttribute('aria-disabled', 'true');

    await user.click(stageBtn);
    await waitFor(() => {
      expect(onStaged).toHaveBeenCalledTimes(1);
    });
    expect(capturedApplyBody).not.toBeNull();
    expect(capturedApplyBody!.column_overrides).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          schema_name: 'public',
          table_name: 'patients',
          column_name: 'account_id',
          action: 'integer_key',
          key_name: 'acct-int-key',
        }),
        expect.objectContaining({
          schema_name: 'public',
          table_name: 'patients',
          column_name: 'mrn_code',
          action: 'character_substitution',
          key_name: 'mrn-sub-key',
        }),
      ]),
    );
  });

  it('offers integer_key for native SQL integer type_hint aliases such as bigint', async () => {
    const user = userEvent.setup();
    const bigintChange = makeChange(
      'ch-encounter-id',
      'patients',
      'encounter_id',
      'column_added',
      'bigint',
    );
    let capturedApplyBody: ApplySchemaChangesToDraftRequest | null = null;

    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, () =>
        HttpResponse.json<PreviewSchemaChangesForDraftResponse>({
          policy_id: PROD_POLICY.id,
          policy_name: PROD_POLICY.name,
          environment: 'prod-analytics',
          base_version: 2,
          rows: [
            {
              schema_change_id: bigintChange.id,
              schema_name: 'public',
              table_name: 'patients',
              column_name: 'encounter_id',
              type_hint: 'bigint',
              change_kind: 'column_added',
              classification: 'public',
              default_action: 'keep',
              forbidden_actions: [],
              existing_rule: null,
              editable: true,
            },
          ],
        }),
      ),
      http.post(`${API_BASE}/schema-changes/apply-to-draft`, async ({ request }) => {
        capturedApplyBody = (await request.json()) as ApplySchemaChangesToDraftRequest;
        return HttpResponse.json(makeDraftResponse(capturedApplyBody));
      }),
    );

    const onStaged = vi.fn();
    renderDrawer({
      changes: [bigintChange],
      policies: [PROD_POLICY],
      defaultPolicyId: PROD_POLICY.id,
      onStaged,
    });

    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    const row = await within(dialog).findByTestId('apply-drift-row-encounter_id');
    const select = within(row).getByRole<HTMLSelectElement>('combobox', {
      name: /default transform for public\.patients\.encounter_id/i,
    });

    const options = Array.from(select.options).map((o) => o.value);
    expect(options).toContain('integer_key');

    await user.selectOptions(select, 'integer_key');
    const keyInput = within(row).getByTestId('apply-drift-key-input-encounter_id');
    await user.type(keyInput, 'encounter-int-key');

    const stageBtn = within(dialog).getByRole('button', { name: /stage draft v3/i });
    await user.click(stageBtn);
    await waitFor(() => {
      expect(onStaged).toHaveBeenCalledTimes(1);
    });
    expect(capturedApplyBody!.column_overrides).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          schema_name: 'public',
          table_name: 'patients',
          column_name: 'encounter_id',
          action: 'integer_key',
          key_name: 'encounter-int-key',
        }),
      ]),
    );
  });
});
