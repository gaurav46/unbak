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

interface MockQueryState<T> {
  data: T;
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  isFetching: boolean;
  refetch: ReturnType<typeof vi.fn>;
}

let currentCatalog: CatalogResponse = { snapshot: BASE_SNAPSHOT, tables: [] };
let currentPolicyVersion: PolicyExport | undefined;
let catalogQueryOverrides: Partial<MockQueryState<CatalogResponse | undefined>> = {};
let classificationsQueryOverrides: Partial<
  MockQueryState<readonly ClassificationSuggestion[] | undefined>
> = {};
let policyVersionQueryOverrides: Partial<MockQueryState<PolicyExport | undefined>> = {};

vi.mock('../api/hooks', () => ({
  useCatalog: () => ({
    data: currentCatalog,
    isLoading: false,
    isError: false,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
    ...catalogQueryOverrides,
  }),
  useClassifications: () => ({
    data: EMPTY_CLASSIFICATIONS,
    isLoading: false,
    isError: false,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
    ...classificationsQueryOverrides,
  }),
  usePolicyVersion: () => ({
    data: currentPolicyVersion,
    isLoading: false,
    isError: false,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
    ...policyVersionQueryOverrides,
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
    catalogQueryOverrides = {};
    classificationsQueryOverrides = {};
    policyVersionQueryOverrides = {};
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

  it('keeps focus on the retry button with aria-disabled/aria-busy and ignores duplicate clicks while retrying', () => {
    const refetchCatalog = vi.fn().mockResolvedValue(undefined);
    catalogQueryOverrides = {
      data: undefined,
      isError: true,
      error: new Error('Catalog timeout'),
      isFetching: false,
      refetch: refetchCatalog,
    };

    const changes = [makeTableAddedChange(0)];
    const queryClient = new QueryClient();
    const buildUi = () => (
      <QueryClientProvider client={queryClient}>
        <ApplyDriftToDraftDrawer
          open
          openKey={1}
          changes={changes}
          candidatePolicies={[BASE_POLICY]}
          defaultPolicyId={BASE_POLICY.id}
          snapshotId="snap-1"
          onClose={() => {}}
          onStaged={() => {}}
        />
      </QueryClientProvider>
    );
    const { rerender } = render(buildUi());

    const retryButton = screen.getByRole('button', { name: /retry failed checks/i });
    retryButton.focus();
    expect(retryButton).toHaveFocus();
    expect(retryButton).not.toBeDisabled();
    expect(retryButton).toHaveAttribute('aria-disabled', 'false');
    expect(retryButton).toHaveAttribute('aria-busy', 'false');

    fireEvent.click(retryButton);
    expect(refetchCatalog).toHaveBeenCalledTimes(1);

    // Transition into active refetch state: button stays focusable and retains focus.
    catalogQueryOverrides = {
      ...catalogQueryOverrides,
      isFetching: true,
    };
    rerender(buildUi());

    const retryingButton = screen.getByRole('button', { name: /retrying…/i });
    expect(retryingButton).toBe(retryButton);
    expect(retryingButton).toHaveFocus();
    expect(retryingButton).not.toBeDisabled();
    expect(retryingButton).toHaveAttribute('aria-disabled', 'true');
    expect(retryingButton).toHaveAttribute('aria-busy', 'true');

    // Duplicate clicks while retrying are ignored.
    fireEvent.click(retryingButton);
    expect(refetchCatalog).toHaveBeenCalledTimes(1);

    // If retry fails again, the button remains focused and becomes actionable again.
    catalogQueryOverrides = {
      ...catalogQueryOverrides,
      isFetching: false,
    };
    rerender(buildUi());

    const retryAgainButton = screen.getByRole('button', { name: /retry failed checks/i });
    expect(retryAgainButton).toBe(retryButton);
    expect(retryAgainButton).toHaveFocus();
    expect(retryAgainButton).toHaveAttribute('aria-disabled', 'false');
    expect(retryAgainButton).toHaveAttribute('aria-busy', 'false');

    fireEvent.click(retryAgainButton);
    expect(refetchCatalog).toHaveBeenCalledTimes(2);
  });

  it('restores focus to the drawer close button when prerequisite recovery unmounts the retry alert', () => {
    const refetchCatalog = vi.fn().mockResolvedValue(undefined);
    catalogQueryOverrides = {
      data: undefined,
      isError: true,
      error: new Error('Catalog timeout'),
      isFetching: false,
      refetch: refetchCatalog,
    };

    const changes = [makeTableAddedChange(0)];
    const queryClient = new QueryClient();
    const buildUi = () => (
      <QueryClientProvider client={queryClient}>
        <ApplyDriftToDraftDrawer
          open
          openKey={1}
          changes={changes}
          candidatePolicies={[BASE_POLICY]}
          defaultPolicyId={BASE_POLICY.id}
          snapshotId="snap-1"
          onClose={() => {}}
          onStaged={() => {}}
        />
      </QueryClientProvider>
    );
    const { rerender } = render(buildUi());

    const retryButton = screen.getByRole('button', { name: /retry failed checks/i });
    retryButton.focus();
    expect(retryButton).toHaveFocus();

    fireEvent.click(retryButton);

    // Query starts refetching, keeping focus on the retry button.
    catalogQueryOverrides = {
      ...catalogQueryOverrides,
      isFetching: true,
    };
    rerender(buildUi());
    expect(retryButton).toHaveFocus();

    // Query recovers and unmounts the prerequisite error alert.
    currentCatalog = { snapshot: BASE_SNAPSHOT, tables: [makeTable(0, 2)] };
    catalogQueryOverrides = {};
    rerender(buildUi());

    expect(screen.queryByTestId('apply-drift-prerequisites-error')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close drawer' })).toHaveFocus();
  });

  it('does not steal focus on prerequisite recovery if the user moved focus elsewhere', () => {
    const refetchCatalog = vi.fn().mockResolvedValue(undefined);
    catalogQueryOverrides = {
      data: undefined,
      isError: true,
      error: new Error('Catalog timeout'),
      isFetching: false,
      refetch: refetchCatalog,
    };

    const changes = [makeTableAddedChange(0)];
    const queryClient = new QueryClient();
    const buildUi = () => (
      <QueryClientProvider client={queryClient}>
        <ApplyDriftToDraftDrawer
          open
          openKey={1}
          changes={changes}
          candidatePolicies={[BASE_POLICY]}
          defaultPolicyId={BASE_POLICY.id}
          snapshotId="snap-1"
          onClose={() => {}}
          onStaged={() => {}}
        />
      </QueryClientProvider>
    );
    const { rerender } = render(buildUi());

    const retryButton = screen.getByRole('button', { name: /retry failed checks/i });
    retryButton.focus();
    fireEvent.click(retryButton);

    catalogQueryOverrides = {
      ...catalogQueryOverrides,
      isFetching: true,
    };
    rerender(buildUi());

    // User moves focus to the Cancel button before recovery completes.
    const cancelButton = screen.getByRole('button', { name: 'Cancel' });
    cancelButton.focus();
    expect(cancelButton).toHaveFocus();

    // Query recovers and unmounts the alert; focus stays on Cancel.
    currentCatalog = { snapshot: BASE_SNAPSHOT, tables: [makeTable(0, 2)] };
    catalogQueryOverrides = {};
    rerender(buildUi());

    expect(screen.queryByTestId('apply-drift-prerequisites-error')).not.toBeInTheDocument();
    expect(cancelButton).toHaveFocus();
  });
});
