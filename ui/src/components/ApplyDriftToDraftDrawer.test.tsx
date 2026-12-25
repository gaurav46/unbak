import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ApplySchemaChangesToDraftRequest,
  CatalogResponse,
  CatalogTable,
  ClassificationSuggestion,
  Policy,
  PolicyExport,
  SchemaChange,
  SourceSnapshot,
} from '../api/types';
import * as presentation from '../lib/presentation';
import { ApplyDriftToDraftDrawer } from './ApplyDriftToDraftDrawer';

const mockMutate =
  vi.fn<
    (
      req: ApplySchemaChangesToDraftRequest,
      opts?: { onSuccess?: (res: unknown) => void; onError?: (err: unknown) => void },
    ) => void
  >();

const BASE_SNAPSHOT: SourceSnapshot = {
  id: 'snap-1',
  connection_id: 'conn-1',
  snapshot_key: 'snap-key-1',
  discovered_at: '2026-01-01T00:00:00Z',
};

const EMPTY_CLASSIFICATIONS: readonly ClassificationSuggestion[] = [];

let currentCatalog: CatalogResponse = { snapshot: BASE_SNAPSHOT, tables: [] };
let currentPolicyVersion: PolicyExport | undefined;

vi.mock('../api/hooks', () => ({
  useCatalog: () => ({
    data: currentCatalog,
    isLoading: false,
    isError: false,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useClassifications: () => ({
    data: EMPTY_CLASSIFICATIONS,
    isLoading: false,
    isError: false,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
  }),
  usePolicyVersion: () => ({
    data: currentPolicyVersion,
    isLoading: false,
    isError: false,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useApplySchemaChangesToDraft: () => ({ isPending: false, mutate: mockMutate }),
}));

const BASE_POLICY: Policy = {
  id: 'pol-lower',
  name: 'Lower-Env Clinical De-ID',
  description: 'Lower-env clinical de-identification policy',
  connection_id: 'conn-1',
  sink_id: 'sink-1',
  target_mode: 'lake',
  environment: 'lower-env',
  latest_version: 3,
  latest_approved_version: 3,
  latest_version_state: 'approved',
  created_by: 'steward-1',
  created_at: '2026-01-01T00:00:00Z',
};

function makeTable(
  index: number,
  columnsPerTable: number,
  overrides?: Partial<CatalogTable>,
): CatalogTable {
  return {
    id: `tbl-id-${index}`,
    schema_name: 'dbo',
    table_name: `tbl_${String(index).padStart(4, '0')}`,
    estimated_rows: 100,
    estimated_bytes: 4096,
    primary_key: [`col_${index}_0`],
    foreign_keys: [],
    columns: Array.from({ length: columnsPerTable }, (_, colIdx) => ({
      id: `col-id-${index}-${colIdx}`,
      name: `col_${index}_${colIdx}`,
      ordinal: colIdx + 1,
      native_type: 'nvarchar(100)',
      logical_type: 'utf8',
      nullable: true,
      is_primary_key: colIdx === 0,
      classification_label: colIdx === 1 ? 'pii' : 'public',
    })),
    ...overrides,
  };
}

function makeTableAddedChange(index: number, tableName?: string): SchemaChange {
  return {
    id: `chg-${index}`,
    connection_id: 'conn-1',
    snapshot_id: 'snap-1',
    previous_snapshot_id: 'snap-0',
    change_kind: 'table_added',
    severity: 'non_breaking',
    schema_name: 'dbo',
    table_name: tableName ?? `tbl_${String(index).padStart(4, '0')}`,
    column_name: null,
    details: 'Table added in snapshot',
    affected_policies: [],
    affected_policy_ids: [],
    previous_logical_type: null,
    new_logical_type: null,
    previous_native_type: null,
    new_native_type: null,
    status: 'unresolved',
    resolution_note: null,
    resolved_by: null,
    resolved_at: null,
    detected_at: '2026-01-01T00:00:00Z',
  };
}

function renderDrawer(changes: readonly SchemaChange[], policy: Policy = BASE_POLICY) {
  const queryClient = new QueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <ApplyDriftToDraftDrawer
        open
        openKey={1}
        changes={changes}
        candidatePolicies={[policy]}
        defaultPolicyId={policy.id}
        snapshotId="snap-1"
        onClose={() => {}}
        onStaged={() => {}}
      />
    </QueryClientProvider>,
  );
}

describe('ApplyDriftToDraftDrawer', () => {
  beforeEach(() => {
    mockMutate.mockReset();
    currentPolicyVersion = {
      export_version: '1',
      policy: BASE_POLICY,
      approvals: [],
      version: {
        id: 'pol-ver-3',
        policy_id: BASE_POLICY.id,
        version: 3,
        state: 'approved',
        author_id: 'steward-1',
        definition_hash: 'hash-v3',
        created_at: '2026-01-01T00:00:00Z',
        definition: {
          tables: [],
        },
      },
    };
  });

  it('virtualizes 1,000+ preview rows across 500+ catalog tables with accessible list semantics', () => {
    const catalogTables = Array.from({ length: 520 }, (_, i) => makeTable(i, 4));
    currentCatalog = { snapshot: BASE_SNAPSHOT, tables: catalogTables };

    // 260 table_added changes * 4 columns = 1,040 preview rows
    const changes = Array.from({ length: 260 }, (_, idx) => makeTableAddedChange(260 + idx));
    renderDrawer(changes);

    const previewRegion = screen.getByRole('region', { name: 'Selected Changes (1040)' });
    expect(previewRegion).toHaveAttribute('data-testid', 'apply-drift-preview-list');

    const mountedRows = previewRegion.querySelectorAll('[data-testid^="apply-drift-row-"]');
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThan(1040);
    expect(mountedRows.length).toBeLessThan(50);

    const list = within(previewRegion).getByRole('list');
    const listItems = within(list).getAllByRole('listitem');
    expect(listItems).toHaveLength(mountedRows.length);

    for (const item of listItems) {
      const idx = Number(item.getAttribute('data-index'));
      expect(item).toHaveAttribute('aria-setsize', '1040');
      expect(item).toHaveAttribute('aria-posinset', String(idx + 1));
      if (idx === 0) {
        expect(item).not.toHaveClass('border-t');
      } else {
        expect(item).toHaveClass('border-t', 'border-slate-200');
      }
    }

    // Lower-env forbidden keep rule remains enforced on PII columns.
    const piiSelect = within(previewRegion).getByLabelText<HTMLSelectElement>(
      'Default transform for dbo.tbl_0260.col_260_1',
    );
    const keepOption = Array.from(piiSelect.options).find((o) => o.value === 'keep');
    expect(keepOption).toBeDefined();
    expect(keepOption?.disabled).toBe(true);
  });

  it('preserves first-match semantics when duplicate catalog table keys exist', () => {
    currentCatalog = {
      snapshot: BASE_SNAPSHOT,
      tables: [
        makeTable(0, 1, {
          table_name: 'dup_table',
          columns: [
            {
              id: 'dup-col-1',
              name: 'first_match_col',
              ordinal: 1,
              native_type: 'nvarchar(50)',
              logical_type: 'utf8',
              nullable: true,
              is_primary_key: false,
              classification_label: 'public',
            },
          ],
        }),
        makeTable(1, 1, {
          table_name: 'dup_table',
          columns: [
            {
              id: 'dup-col-2',
              name: 'second_duplicate_col',
              ordinal: 1,
              native_type: 'nvarchar(50)',
              logical_type: 'utf8',
              nullable: true,
              is_primary_key: false,
              classification_label: 'public',
            },
          ],
        }),
      ],
    };

    renderDrawer([makeTableAddedChange(0, 'dup_table')]);

    expect(screen.getByTestId('apply-drift-row-first_match_col')).toBeInTheDocument();
    expect(screen.queryByTestId('apply-drift-row-second_duplicate_col')).not.toBeInTheDocument();
  });

  it('submits off-screen action overrides in column_overrides after scrolling edited rows out of view', () => {
    const catalogTables = Array.from({ length: 500 }, (_, i) => makeTable(i, 4));
    currentCatalog = { snapshot: BASE_SNAPSHOT, tables: catalogTables };

    // 250 table_added changes * 4 columns = 1,000 preview rows
    const changes = Array.from({ length: 250 }, (_, idx) => makeTableAddedChange(idx));
    renderDrawer(changes);

    const previewRegion = screen.getByTestId('apply-drift-preview-list');

    // Override the first row while it is mounted.
    const firstSelect = within(previewRegion).getByLabelText<HTMLSelectElement>(
      'Default transform for dbo.tbl_0000.col_0_0',
    );
    expect(firstSelect.value).toBe('keep');
    fireEvent.change(firstSelect, { target: { value: 'redact' } });
    expect(firstSelect.value).toBe('redact');

    // Scroll far down so row 0 unmounts from the virtualized viewport.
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

    expect(within(previewRegion).queryByTestId('apply-drift-row-col_0_0')).not.toBeInTheDocument();

    // Edit a currently mounted scrolled row as well.
    const visibleSelects = previewRegion.querySelectorAll('select');
    expect(visibleSelects.length).toBeGreaterThan(0);
    const scrolledSelect = visibleSelects[0] as HTMLSelectElement;
    const scrolledAriaLabel = scrolledSelect.getAttribute('aria-label') ?? '';
    const scrolledMatch = /^Default transform for ([^.]+)\.([^.]+)\.(.+)$/.exec(scrolledAriaLabel);
    expect(scrolledMatch).not.toBeNull();
    fireEvent.change(scrolledSelect, { target: { value: 'null' } });

    // Submit and verify both the off-screen and visible overrides are sent.
    fireEvent.click(screen.getByRole('button', { name: /^stage draft v4$/i }));

    expect(mockMutate).toHaveBeenCalledTimes(1);
    const submitted = mockMutate.mock.calls[0]![0];
    expect(submitted.column_overrides).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          schema_name: 'dbo',
          table_name: 'tbl_0000',
          column_name: 'col_0_0',
          action: 'redact',
        }),
        expect.objectContaining({
          schema_name: scrolledMatch![1],
          table_name: scrolledMatch![2],
          column_name: scrolledMatch![3],
          action: 'null',
        }),
      ]),
    );
  });

  it('only re-renders the edited row when a single dropdown value changes', () => {
    const catalogTables = Array.from({ length: 500 }, (_, i) => makeTable(i, 4));
    currentCatalog = { snapshot: BASE_SNAPSHOT, tables: catalogTables };
    const changes = Array.from({ length: 250 }, (_, idx) => makeTableAddedChange(idx));

    const labelSpy = vi.spyOn(presentation, 'formatClassificationLabel');
    try {
      renderDrawer(changes);

      const previewRegion = screen.getByTestId('apply-drift-preview-list');
      const mountedRows = previewRegion.querySelectorAll('[data-testid^="apply-drift-row-"]');
      expect(mountedRows.length).toBeGreaterThan(1);

      // Clear initial render calls, then update a single row's transform dropdown.
      labelSpy.mockClear();

      const firstSelect = within(previewRegion).getByLabelText(
        'Default transform for dbo.tbl_0000.col_0_0',
      );
      fireEvent.change(firstSelect, { target: { value: 'redact' } });

      // Memoized sibling rows must not re-render; only the edited row invokes formatClassificationLabel.
      expect(labelSpy).toHaveBeenCalledTimes(1);
    } finally {
      labelSpy.mockRestore();
    }
  });

  it('consolidates multi-change columns into one row with combined badges, unique DOM IDs, and deduplicated overrides', () => {
    currentCatalog = { snapshot: BASE_SNAPSHOT, tables: [] };
    currentPolicyVersion = {
      export_version: '1',
      policy: BASE_POLICY,
      approvals: [],
      version: {
        id: 'pol-ver-3',
        policy_id: BASE_POLICY.id,
        version: 3,
        state: 'approved',
        author_id: 'steward-1',
        definition_hash: 'hash-v3',
        created_at: '2026-01-01T00:00:00Z',
        definition: {
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'patients',
              mode: 'de_identify',
              columns: [
                {
                  column: 'mrn',
                  action: 'tokenize',
                  classification: 'phi.direct',
                },
                {
                  column: 'email',
                  action: 'fake',
                  classification: 'pii',
                },
              ],
            },
          ],
        },
      },
    };

    const makeColumnChange = (
      id: string,
      columnName: string,
      changeKind: SchemaChange['change_kind'],
      overrides?: Partial<SchemaChange>,
    ): SchemaChange => ({
      id,
      connection_id: 'conn-1',
      snapshot_id: 'snap-1',
      previous_snapshot_id: 'snap-0',
      change_kind: changeKind,
      severity: changeKind === 'type_changed' ? 'breaking' : 'non_breaking',
      schema_name: 'dbo',
      table_name: 'patients',
      column_name: columnName,
      details: `${changeKind} on ${columnName}`,
      affected_policies: [
        { policy_id: BASE_POLICY.id, policy_name: BASE_POLICY.name, policy_version: 3 },
      ],
      affected_policy_ids: [BASE_POLICY.id],
      previous_logical_type: null,
      new_logical_type: null,
      previous_native_type: null,
      new_native_type: null,
      status: 'unresolved',
      resolution_note: null,
      resolved_by: null,
      resolved_at: null,
      detected_at: '2026-01-01T00:00:00Z',
      ...overrides,
    });

    const changes: SchemaChange[] = [
      // Deliberately put nullability_changed before type_changed to verify typeHint fallback.
      makeColumnChange('chg-mrn-null', 'mrn', 'nullability_changed'),
      makeColumnChange('chg-mrn-type', 'mrn', 'type_changed', {
        previous_native_type: 'varchar(32)',
        new_native_type: 'varchar(64)',
      }),
      makeColumnChange('chg-mrn-pk', 'mrn', 'primary_key_changed'),
      makeColumnChange('chg-email-null', 'email', 'nullability_changed', {
        new_native_type: 'nvarchar(255)',
      }),
      makeColumnChange('chg-email-pk', 'email', 'primary_key_changed'),
    ];

    renderDrawer(changes);

    const previewRegion = screen.getByRole('region', { name: 'Selected Changes (2)' });
    const mrnRows = within(previewRegion).getAllByTestId('apply-drift-row-mrn');
    const emailRows = within(previewRegion).getAllByTestId('apply-drift-row-email');
    expect(mrnRows).toHaveLength(1);
    expect(emailRows).toHaveLength(1);

    // Resolved typeHint from type_changed is preserved even when nullability_changed came first.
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
      'Transform action for dbo.patients.mrn',
    );
    expect(mrnSelect.value).toBe('tokenize');
    fireEvent.change(mrnSelect, { target: { value: 'redact' } });

    fireEvent.click(screen.getByRole('button', { name: /^stage draft v4$/i }));

    expect(mockMutate).toHaveBeenCalledTimes(1);
    const submitted = mockMutate.mock.calls[0]![0];
    expect(submitted.schema_change_ids).toEqual([
      'chg-mrn-null',
      'chg-mrn-type',
      'chg-mrn-pk',
      'chg-email-null',
      'chg-email-pk',
    ]);
    expect(submitted.column_overrides).toEqual([
      {
        schema_name: 'dbo',
        table_name: 'patients',
        column_name: 'mrn',
        action: 'redact',
        classification: 'phi.direct',
      },
    ]);
  });

  it('treats column_removed combined with another change on the same column as a non-editable removal', () => {
    currentCatalog = { snapshot: BASE_SNAPSHOT, tables: [] };
    currentPolicyVersion = {
      export_version: '1',
      policy: BASE_POLICY,
      approvals: [],
      version: {
        id: 'pol-ver-3',
        policy_id: BASE_POLICY.id,
        version: 3,
        state: 'approved',
        author_id: 'steward-1',
        definition_hash: 'hash-v3',
        created_at: '2026-01-01T00:00:00Z',
        definition: {
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'encounters',
              mode: 'de_identify',
              columns: [
                {
                  column: 'legacy_code',
                  action: 'redact',
                  classification: 'pii',
                },
              ],
            },
          ],
        },
      },
    };

    const typeChange: SchemaChange = {
      id: 'chg-legacy-type',
      connection_id: 'conn-1',
      snapshot_id: 'snap-1',
      previous_snapshot_id: 'snap-0',
      change_kind: 'type_changed',
      severity: 'breaking',
      schema_name: 'dbo',
      table_name: 'encounters',
      column_name: 'legacy_code',
      details: 'Type changed',
      affected_policies: [
        { policy_id: BASE_POLICY.id, policy_name: BASE_POLICY.name, policy_version: 3 },
      ],
      affected_policy_ids: [BASE_POLICY.id],
      previous_logical_type: 'utf8',
      new_logical_type: 'utf8',
      previous_native_type: 'varchar(16)',
      new_native_type: 'varchar(32)',
      status: 'unresolved',
      resolution_note: null,
      resolved_by: null,
      resolved_at: null,
      detected_at: '2026-01-01T00:00:00Z',
    };
    const removeChange: SchemaChange = {
      ...typeChange,
      id: 'chg-legacy-removed',
      change_kind: 'column_removed',
      details: 'Column removed',
      new_logical_type: null,
      new_native_type: null,
    };

    const { unmount } = renderDrawer([typeChange, removeChange]);
    const previewRegion = screen.getByRole('region', { name: 'Selected Changes (1)' });
    const row = within(previewRegion).getByTestId('apply-drift-row-legacy_code');
    expect(within(row).getByText('Remove rule')).toBeInTheDocument();
    expect(within(row).queryByRole('combobox')).not.toBeInTheDocument();
    expect(
      within(row).getByText('Removes stale PolicyColumnRule (currently Redact).'),
    ).toBeInTheDocument();
    const kinds = within(row).getByTestId('apply-drift-row-kinds-legacy_code');
    expect(within(kinds).getByText('Type Changed')).toBeInTheDocument();
    expect(within(kinds).getByText('Column Removed')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^stage draft v4$/i }));
    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0]![0]).toEqual({
      policy_id: BASE_POLICY.id,
      schema_change_ids: ['chg-legacy-type', 'chg-legacy-removed'],
      column_overrides: [],
    });

    // Also verify reverse order (column_removed before type_changed).
    unmount();
    mockMutate.mockReset();
    renderDrawer([removeChange, typeChange]);
    const reversedRegion = screen.getByRole('region', { name: 'Selected Changes (1)' });
    const reversedRow = within(reversedRegion).getByTestId('apply-drift-row-legacy_code');
    expect(within(reversedRow).getByText('Remove rule')).toBeInTheDocument();
    expect(within(reversedRow).queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('consolidates table_added and column_added for the same column into one editable row with the safe default action', () => {
    currentCatalog = {
      snapshot: BASE_SNAPSHOT,
      tables: [
        makeTable(0, 1, {
          table_name: 'new_patients',
          columns: [
            {
              id: 'col-new-email',
              name: 'email',
              ordinal: 1,
              native_type: 'nvarchar(255)',
              logical_type: 'utf8',
              nullable: true,
              is_primary_key: false,
              classification_label: 'pii',
            },
          ],
        }),
      ],
    };

    const tableAdded = makeTableAddedChange(0, 'new_patients');
    const columnAdded: SchemaChange = {
      ...tableAdded,
      id: 'chg-col-added',
      change_kind: 'column_added',
      column_name: 'email',
      details: 'Column added',
      new_logical_type: 'utf8',
      new_native_type: 'nvarchar(255)',
    };

    renderDrawer([tableAdded, columnAdded]);

    const previewRegion = screen.getByRole('region', { name: 'Selected Changes (1)' });
    const rows = within(previewRegion).getAllByTestId('apply-drift-row-email');
    expect(rows).toHaveLength(1);

    const select = within(rows[0]!).getByLabelText<HTMLSelectElement>(
      'Default transform for dbo.new_patients.email',
    );
    // Lower-env PII email safe default is 'fake'.
    expect(select.value).toBe('fake');
    fireEvent.change(select, { target: { value: 'tokenize' } });

    fireEvent.click(screen.getByRole('button', { name: /^stage draft v4$/i }));
    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0]![0]).toEqual({
      policy_id: BASE_POLICY.id,
      schema_change_ids: ['chg-0', 'chg-col-added'],
      column_overrides: [
        {
          schema_name: 'dbo',
          table_name: 'new_patients',
          column_name: 'email',
          action: 'tokenize',
          classification: 'pii',
        },
      ],
    });
  });
});
