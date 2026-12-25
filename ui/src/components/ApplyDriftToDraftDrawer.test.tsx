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
    expect(within(dialog).getByTestId('apply-drift-rules-sync-bar')).toHaveTextContent(
      /lower-env rules synced from server/i,
    );

    // Wait for server preview rows to render (WCAG 2.5.3 prefixed visible label).
    const ssnSelect = await within(dialog).findByLabelText<HTMLSelectElement>(
      /^default transform for public\.patients\.ssn$/i,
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
    expect(within(dialog).getByTestId('apply-drift-blocked-note-ssn')).toHaveTextContent(
      'Blocked in lower-env: Keep, Generalize, Cast',
    );

    expect(notesSelect).toHaveValue('drop');
    expect(disabledOptionValues(notesSelect)).toEqual(['generalize', 'cast', 'keep']);
    expect(within(dialog).getByTestId('apply-drift-blocked-note-clinical_notes')).toHaveTextContent(
      'Blocked in lower-env: Keep, Generalize, Cast',
    );

    // Secret: disable Keep, Redact, Generalize, Cast.
    expect(secretSelect).toHaveValue('drop');
    expect(disabledOptionValues(secretSelect)).toEqual(['redact', 'generalize', 'cast', 'keep']);
    expect(within(dialog).getByTestId('apply-drift-blocked-note-signing_secret')).toHaveTextContent(
      'Blocked in lower-env: Keep, Redact, Generalize, Cast',
    );

    // PII: Keep (pass-through) stays enabled; username & hostname default to Tokenize; first_name defaults to Fake.
    expect(usernameSelect).toHaveValue('tokenize');
    expect(disabledOptionValues(usernameSelect)).toEqual([]);
    expect(within(dialog).getByTestId('apply-drift-blocked-note-username')).toHaveTextContent(
      'All transforms allowed in lower-env',
    );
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
    expect(within(dialog).getByRole('button', { name: /^stage draft v4$/i })).toBeDisabled();

    // Release first request to fail with 500.
    releaseFirstRequest!();

    const errorBanner = await within(dialog).findByTestId('apply-drift-preview-error');
    expect(errorBanner).toHaveTextContent(/preview backend temporarily unavailable/i);
    expect(within(dialog).getByRole('button', { name: /^stage draft v4$/i })).toBeDisabled();

    // Click Retry preview and verify recovery.
    await user.click(within(errorBanner).getByRole('button', { name: /retry preview/i }));
    expect(
      await within(dialog).findByLabelText(/^default transform for public\.patients\.ssn$/i),
    ).toHaveValue('tokenize');
    expect(within(dialog).getByRole('button', { name: /^stage draft v4$/i })).toBeEnabled();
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

  it('consolidates multi-change columns into one row with combined badges, unique DOM IDs, and deduplicated overrides', async () => {
    const changes: SchemaChange[] = [
      // Deliberately put nullability_changed before type_changed to verify type_hint fallback.
      makeChange('chg-mrn-null', 'patients', 'mrn', 'nullability_changed'),
      makeChange('chg-mrn-type', 'patients', 'mrn', 'type_changed', 'varchar(64)'),
      makeChange('chg-mrn-pk', 'patients', 'mrn', 'primary_key_changed'),
      makeChange('chg-email-null', 'patients', 'email', 'nullability_changed', 'nvarchar(255)'),
      makeChange('chg-email-pk', 'patients', 'email', 'primary_key_changed'),
    ];

    const previewResponse: PreviewSchemaChangesForDraftResponse = {
      policy_id: LOWER_POLICY.id,
      policy_name: LOWER_POLICY.name,
      environment: 'lower-env',
      base_version: 3,
      rows: [
        {
          schema_change_id: 'chg-mrn-null',
          schema_name: 'public',
          table_name: 'patients',
          column_name: 'mrn',
          type_hint: null,
          change_kind: 'nullability_changed',
          classification: 'phi.direct',
          default_action: 'tokenize',
          forbidden_actions: ['keep', 'generalize', 'cast'],
          existing_rule: {
            column: 'mrn',
            classification: 'phi.direct',
            action: 'tokenize',
            entity_type: null,
            key_name: null,
          },
          editable: true,
        },
        {
          schema_change_id: 'chg-mrn-type',
          schema_name: 'public',
          table_name: 'patients',
          column_name: 'mrn',
          type_hint: 'varchar(64)',
          change_kind: 'type_changed',
          classification: 'phi.direct',
          default_action: 'tokenize',
          forbidden_actions: ['keep', 'generalize', 'cast'],
          existing_rule: {
            column: 'mrn',
            classification: 'phi.direct',
            action: 'tokenize',
            entity_type: null,
            key_name: null,
          },
          editable: true,
        },
        {
          schema_change_id: 'chg-mrn-pk',
          schema_name: 'public',
          table_name: 'patients',
          column_name: 'mrn',
          type_hint: null,
          change_kind: 'primary_key_changed',
          classification: 'phi.direct',
          default_action: 'tokenize',
          forbidden_actions: ['keep', 'generalize', 'cast'],
          existing_rule: {
            column: 'mrn',
            classification: 'phi.direct',
            action: 'tokenize',
            entity_type: null,
            key_name: null,
          },
          editable: true,
        },
        {
          schema_change_id: 'chg-email-null',
          schema_name: 'public',
          table_name: 'patients',
          column_name: 'email',
          type_hint: 'nvarchar(255)',
          change_kind: 'nullability_changed',
          classification: 'pii',
          default_action: 'fake',
          forbidden_actions: [],
          existing_rule: {
            column: 'email',
            classification: 'pii',
            action: 'fake',
            entity_type: null,
            key_name: null,
          },
          editable: true,
        },
        {
          schema_change_id: 'chg-email-pk',
          schema_name: 'public',
          table_name: 'patients',
          column_name: 'email',
          type_hint: null,
          change_kind: 'primary_key_changed',
          classification: 'pii',
          default_action: 'fake',
          forbidden_actions: [],
          existing_rule: {
            column: 'email',
            classification: 'pii',
            action: 'fake',
            entity_type: null,
            key_name: null,
          },
          editable: true,
        },
      ],
    };

    let capturedApplyBody: ApplySchemaChangesToDraftRequest | null = null;
    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, () =>
        HttpResponse.json(previewResponse),
      ),
      http.post(`${API_BASE}/schema-changes/apply-to-draft`, async ({ request }) => {
        capturedApplyBody = (await request.json()) as ApplySchemaChangesToDraftRequest;
        return HttpResponse.json(makeDraftResponse(capturedApplyBody), { status: 201 });
      }),
    );

    const onStaged = vi.fn();
    renderDrawer({ changes, policies: [LOWER_POLICY], onStaged });

    const previewRegion = await screen.findByRole('region', { name: 'Selected Changes (2)' });
    const mrnRows = within(previewRegion).getAllByTestId('apply-drift-row-mrn');
    const emailRows = within(previewRegion).getAllByTestId('apply-drift-row-email');
    expect(mrnRows).toHaveLength(1);
    expect(emailRows).toHaveLength(1);

    // Resolved type_hint from type_changed is preserved even when nullability_changed came first.
    expect(within(mrnRows[0]!).getByText('(varchar(64))')).toBeInTheDocument();

    // Combined change badges match canonical formatChangeKindLabel display text.
    const mrnKinds = within(mrnRows[0]!).getByTestId('apply-drift-row-kinds-mrn');
    expect(within(mrnKinds).getByText('Nullability Changed')).toBeInTheDocument();
    expect(within(mrnKinds).getByText('Type Changed')).toBeInTheDocument();
    expect(within(mrnKinds).getByText('PK Changed')).toBeInTheDocument();

    const emailKinds = within(emailRows[0]!).getByTestId('apply-drift-row-kinds-email');
    expect(within(emailKinds).getByText('Nullability Changed')).toBeInTheDocument();
    expect(within(emailKinds).getByText('PK Changed')).toBeInTheDocument();

    // Every mounted select control has a unique non-empty DOM id paired with its label's htmlFor.
    const selects = Array.from(previewRegion.querySelectorAll('select'));
    expect(selects).toHaveLength(2);
    const selectIds = selects.map((el) => el.id);
    expect(selectIds.every((id) => id.length > 0)).toBe(true);
    expect(new Set(selectIds).size).toBe(selects.length);
    for (const selectEl of selects) {
      const associatedLabel = previewRegion.querySelector(
        `label[for="${CSS.escape(selectEl.id)}"]`,
      );
      expect(associatedLabel).not.toBeNull();
    }

    // Override mrn action and submit; expect one column_overrides entry and all 5 schema_change_ids.
    const mrnSelect = within(mrnRows[0]!).getByLabelText<HTMLSelectElement>(
      'Transform action for public.patients.mrn',
    );
    expect(mrnSelect.value).toBe('tokenize');
    fireEvent.change(mrnSelect, { target: { value: 'redact' } });

    fireEvent.click(screen.getByRole('button', { name: /^stage draft v4$/i }));

    await waitFor(() => {
      expect(onStaged).toHaveBeenCalledTimes(1);
    });
    expect(capturedApplyBody).not.toBeNull();
    expect(capturedApplyBody!.schema_change_ids).toEqual([
      'chg-mrn-null',
      'chg-mrn-type',
      'chg-mrn-pk',
      'chg-email-null',
      'chg-email-pk',
    ]);
    expect(capturedApplyBody!.column_overrides).toEqual([
      {
        schema_name: 'public',
        table_name: 'patients',
        column_name: 'mrn',
        action: 'redact',
        classification: 'phi.direct',
      },
    ]);
  });

  it('treats column_removed combined with another change on the same column as a non-editable removal', async () => {
    const typeChange = makeChange('chg-legacy-type', 'encounters', 'legacy_code', 'type_changed');
    const removeChange = makeChange(
      'chg-legacy-removed',
      'encounters',
      'legacy_code',
      'column_removed',
    );

    const existingRule = {
      column: 'legacy_code',
      action: 'redact' as const,
      classification: 'pii' as const,
      entity_type: null,
      key_name: null,
    };

    const typeRow: DriftPreviewRow = {
      schema_change_id: 'chg-legacy-type',
      schema_name: 'public',
      table_name: 'encounters',
      column_name: 'legacy_code',
      type_hint: 'varchar(32)',
      change_kind: 'type_changed',
      classification: 'pii',
      default_action: 'redact',
      forbidden_actions: [],
      existing_rule: existingRule,
      editable: true,
    };
    const removeRow: DriftPreviewRow = {
      schema_change_id: 'chg-legacy-removed',
      schema_name: 'public',
      table_name: 'encounters',
      column_name: 'legacy_code',
      type_hint: 'varchar(16)',
      change_kind: 'column_removed',
      classification: 'pii',
      default_action: null,
      forbidden_actions: [],
      existing_rule: existingRule,
      editable: false,
    };

    let capturedApplyBody: ApplySchemaChangesToDraftRequest | null = null;
    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, async ({ request }) => {
        const body = (await request.json()) as PreviewSchemaChangesForDraftRequest;
        const rows = body.schema_change_ids.map((id) =>
          id === 'chg-legacy-removed' ? removeRow : typeRow,
        );
        return HttpResponse.json<PreviewSchemaChangesForDraftResponse>({
          policy_id: LOWER_POLICY.id,
          policy_name: LOWER_POLICY.name,
          environment: 'lower-env',
          base_version: 3,
          rows,
        });
      }),
      http.post(`${API_BASE}/schema-changes/apply-to-draft`, async ({ request }) => {
        capturedApplyBody = (await request.json()) as ApplySchemaChangesToDraftRequest;
        return HttpResponse.json(makeDraftResponse(capturedApplyBody), { status: 201 });
      }),
    );

    const onStaged = vi.fn();
    const { unmount } = renderDrawer({
      changes: [typeChange, removeChange],
      policies: [LOWER_POLICY],
      onStaged,
    });
    const previewRegion = await screen.findByRole('region', { name: 'Selected Changes (1)' });
    const row = within(previewRegion).getByTestId('apply-drift-row-legacy_code');
    expect(within(row).getByText('Remove rule')).toBeInTheDocument();
    expect(within(row).queryByRole('combobox')).not.toBeInTheDocument();
    expect(
      within(row).getByText('Removes stale column rule (currently Redact).'),
    ).toBeInTheDocument();
    const kinds = within(row).getByTestId('apply-drift-row-kinds-legacy_code');
    expect(within(kinds).getByText('Type Changed')).toBeInTheDocument();
    expect(within(kinds).getByText('Column Removed')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^stage draft v4$/i }));
    await waitFor(() => {
      expect(onStaged).toHaveBeenCalledTimes(1);
    });
    expect(capturedApplyBody).toEqual({
      policy_id: LOWER_POLICY.id,
      schema_change_ids: ['chg-legacy-type', 'chg-legacy-removed'],
      column_overrides: [],
    });

    // Also verify reverse order (column_removed before type_changed).
    unmount();
    renderDrawer({ changes: [removeChange, typeChange], policies: [LOWER_POLICY] });
    const reversedRegion = await screen.findByRole('region', { name: 'Selected Changes (1)' });
    const reversedRow = within(reversedRegion).getByTestId('apply-drift-row-legacy_code');
    expect(within(reversedRow).getByText('Remove rule')).toBeInTheDocument();
    expect(within(reversedRow).queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('consolidates table_added and column_added for the same column into one editable row with the safe default action', async () => {
    const tableAdded = makeChange('chg-tbl-added', 'new_patients', 'email', 'table_added');
    const columnAdded = makeChange(
      'chg-col-added',
      'new_patients',
      'email',
      'column_added',
      'nvarchar(255)',
    );

    const previewResponse: PreviewSchemaChangesForDraftResponse = {
      policy_id: LOWER_POLICY.id,
      policy_name: LOWER_POLICY.name,
      environment: 'lower-env',
      base_version: 3,
      rows: [
        {
          schema_change_id: 'chg-tbl-added',
          schema_name: 'public',
          table_name: 'new_patients',
          column_name: 'email',
          type_hint: 'nvarchar(255)',
          change_kind: 'table_added',
          classification: 'pii',
          default_action: 'fake',
          forbidden_actions: [],
          existing_rule: null,
          editable: true,
        },
        {
          schema_change_id: 'chg-col-added',
          schema_name: 'public',
          table_name: 'new_patients',
          column_name: 'email',
          type_hint: 'nvarchar(255)',
          change_kind: 'column_added',
          classification: 'pii',
          default_action: 'fake',
          forbidden_actions: [],
          existing_rule: null,
          editable: true,
        },
      ],
    };

    let capturedApplyBody: ApplySchemaChangesToDraftRequest | null = null;
    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, () =>
        HttpResponse.json(previewResponse),
      ),
      http.post(`${API_BASE}/schema-changes/apply-to-draft`, async ({ request }) => {
        capturedApplyBody = (await request.json()) as ApplySchemaChangesToDraftRequest;
        return HttpResponse.json(makeDraftResponse(capturedApplyBody), { status: 201 });
      }),
    );

    const onStaged = vi.fn();
    renderDrawer({ changes: [tableAdded, columnAdded], policies: [LOWER_POLICY], onStaged });

    const previewRegion = await screen.findByRole('region', { name: 'Selected Changes (1)' });
    const rows = within(previewRegion).getAllByTestId('apply-drift-row-email');
    expect(rows).toHaveLength(1);

    const select = within(rows[0]!).getByLabelText<HTMLSelectElement>(
      'Default transform for public.new_patients.email',
    );
    expect(select.value).toBe('fake');
    fireEvent.change(select, { target: { value: 'tokenize' } });

    fireEvent.click(screen.getByRole('button', { name: /^stage draft v4$/i }));
    await waitFor(() => {
      expect(onStaged).toHaveBeenCalledTimes(1);
    });
    expect(capturedApplyBody).toEqual({
      policy_id: LOWER_POLICY.id,
      schema_change_ids: ['chg-tbl-added', 'chg-col-added'],
      column_overrides: [
        {
          schema_name: 'public',
          table_name: 'new_patients',
          column_name: 'email',
          action: 'tokenize',
          classification: 'pii',
        },
      ],
    });
  });
});
