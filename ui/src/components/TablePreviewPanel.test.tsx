import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import {
  createElement,
  memo,
  Profiler,
  useState,
  type ComponentType,
  type ProfilerOnRenderCallback,
} from 'react';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type {
  CatalogTable,
  ClassificationLabel,
  PolicyColumnRule,
  PolicyPreviewResponse,
  PolicyTableRule,
  PolicyVirtualForeignKey,
} from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { SessionProvider } from '../context/SessionContext';
import { POLICY_CLINICAL } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import type { GeoColumnPairUpdate } from './GeoRuleDrawer';
import { TablePreviewPanel } from './TablePreviewPanel';
import type * as TablePreviewGridModule from './TablePreviewGrid';
import type * as TransformPresetDrawerModule from './TransformPresetDrawer';

const profilerCounts = vi.hoisted(() => ({
  grid: 0,
  drawer: 0,
}));

const instrumentForProfiler = vi.hoisted(
  () =>
    function instrumentComponent<P extends object>(
      component: ComponentType<P>,
      profilerId: string,
      onRender: ProfilerOnRenderCallback,
    ): ComponentType<P> {
      const maybeMemo = component as unknown as {
        $$typeof?: symbol;
        type?: ComponentType<P>;
        compare?: ((prev: P, next: P) => boolean) | null;
      };
      if (maybeMemo.$$typeof === Symbol.for('react.memo') && maybeMemo.type) {
        const Inner = maybeMemo.type;
        const ProfiledInner = (props: P) =>
          createElement(Profiler, { id: profilerId, onRender }, createElement(Inner, props));
        return memo(ProfiledInner, maybeMemo.compare ?? undefined) as ComponentType<P>;
      }
      return (props: P) =>
        createElement(Profiler, { id: profilerId, onRender }, createElement(component, props));
    },
);

vi.mock('./TablePreviewGrid', async (importOriginal) => {
  const actual = await importOriginal<typeof TablePreviewGridModule>();
  return {
    ...actual,
    TablePreviewGrid: instrumentForProfiler(actual.TablePreviewGrid, 'table-preview-grid', () => {
      profilerCounts.grid += 1;
    }),
  };
});

vi.mock('./TransformPresetDrawer', async (importOriginal) => {
  const actual = await importOriginal<typeof TransformPresetDrawerModule>();
  return {
    ...actual,
    TransformPresetDrawer: instrumentForProfiler(
      actual.TransformPresetDrawer,
      'transform-preset-drawer',
      () => {
        profilerCounts.drawer += 1;
      },
    ),
  };
});

const SAMPLE_TABLE_RULE: PolicyTableRule = {
  schema_name: 'dbo',
  table_name: 'Patients',
  entity_type: 'patient',
  entity_key_column: 'patient_id',
  columns: [
    {
      column: 'patient_id',
      action: 'keep',
      classification: 'public',
      key_name: null,
      transform_params: null,
    },
    {
      column: 'first_name',
      action: 'fake',
      classification: 'phi.direct',
      key_name: 'patient-key',
      transform_params: { kind: 'first_name', link_group: 'person' },
    },
    {
      column: 'last_name',
      action: 'fake',
      classification: 'phi.direct',
      key_name: 'patient-key',
      transform_params: { kind: 'last_name', link_group: 'person' },
    },
    {
      column: 'zip_code',
      action: 'keep',
      classification: 'phi.quasi',
      key_name: null,
      transform_params: null,
    },
  ],
  rows: [],
};

function renderTablePreview({
  initialRule = SAMPLE_TABLE_RULE,
  policyId = POLICY_CLINICAL,
  username = 'alex.steward',
  catalogColumns,
  catalogClassifications,
  allTables,
  catalogTables,
  virtualForeignKeys,
  onUpdateColumnsSpy,
}: {
  initialRule?: PolicyTableRule;
  policyId?: string;
  username?: string;
  catalogColumns?: readonly { name: string; dataType?: string }[];
  catalogClassifications?: ReadonlyMap<string, ClassificationLabel>;
  allTables?: readonly PolicyTableRule[];
  catalogTables?: ReadonlyMap<string, CatalogTable>;
  virtualForeignKeys?: readonly PolicyVirtualForeignKey[];
  onUpdateColumnsSpy?: (updates: readonly GeoColumnPairUpdate[]) => void;
} = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  function Harness() {
    const [rule, setRule] = useState<PolicyTableRule>(initialRule);
    return (
      <TablePreviewPanel
        policyId={policyId}
        snapshotId={null}
        environment="lower-env"
        tableRule={rule}
        presets={[]}
        editable
        canAuthor
        canPreview
        catalogColumns={catalogColumns}
        catalogClassifications={catalogClassifications}
        allTables={allTables}
        catalogTables={catalogTables}
        virtualForeignKeys={virtualForeignKeys}
        onUpdateColumn={(colName, patch: Partial<PolicyColumnRule>) => {
          setRule((prev) => ({
            ...prev,
            columns: prev.columns.map((c) => (c.column === colName ? { ...c, ...patch } : c)),
          }));
        }}
        onUpdateColumns={(updates) => {
          onUpdateColumnsSpy?.(updates);
          const patchByColumn = new Map(updates.map((u) => [u.column, u.patch]));
          setRule((prev) => ({
            ...prev,
            columns: prev.columns.map((c) => {
              const patch = patchByColumn.get(c.column);
              return patch ? { ...c, ...patch } : c;
            }),
          }));
        }}
      />
    );
  }

  const session = issueMockSession(username);
  return render(
    <QueryClientProvider client={queryClient}>
      <LiveAnnouncerProvider>
        <SessionProvider initialSession={session}>
          <Harness />
        </SessionProvider>
      </LiveAnnouncerProvider>
    </QueryClientProvider>,
  );
}

describe('TablePreviewPanel', () => {
  it('renders cached row-aligned preview, toggles Source/Preview/Show diff, and filters rows while preserving last valid preview on invalid predicate', async () => {
    const user = userEvent.setup();
    renderTablePreview();

    const grid = await screen.findByTestId('table-preview-grid');
    expect(screen.getByTestId('table-preview-row-count')).toHaveTextContent('25 of 25 cached rows');
    expect(screen.getByTestId('table-preview-linked-groups')).toHaveTextContent('person');

    // Toggle to Source mode and verify masked source values appear.
    await user.click(screen.getByTestId('table-preview-mode-source'));
    expect(within(grid).getAllByText('E***').length).toBeGreaterThan(0);

    // Toggle back to Preview mode and enable Show diff.
    await user.click(screen.getByTestId('table-preview-mode-preview'));
    const diffBtn = screen.getByTestId('table-preview-diff-toggle');
    await user.click(diffBtn);
    expect(diffBtn).toHaveAttribute('aria-pressed', 'true');

    // Apply a valid RowPredicate filter.
    const filterInput = screen.getByTestId('table-preview-row-filter');
    await user.type(filterInput, "zip_code = '94107'");
    await waitFor(() => {
      expect(screen.getByTestId('table-preview-row-count')).toHaveTextContent(
        '10 of 25 cached rows',
      );
    });

    // Type an invalid predicate — inline error appears while last valid 10 rows remain visible.
    await user.clear(filterInput);
    await user.type(filterInput, "zip_code = '94107");
    expect(await screen.findByTestId('table-preview-filter-error')).toHaveTextContent(
      /Invalid filter:/i,
    );
    expect(screen.getByTestId('table-preview-row-count')).toHaveTextContent('10 of 25 cached rows');
    expect(screen.getByTestId('table-preview-grid')).toBeInTheDocument();
  });

  it('opens a non-blocking docked column rule panel when clicking a column header and refreshes preview live', async () => {
    const user = userEvent.setup();
    renderTablePreview();

    await screen.findByTestId('table-preview-grid');
    await user.click(screen.getByTestId('table-preview-col-header-zip_code'));

    const drawer = await screen.findByTestId('transform-preset-drawer');
    expect(drawer.tagName).toBe('ASIDE');
    expect(within(drawer).getByText('Preview updates live')).toBeInTheDocument();

    // Change action on zip_code from keep -> null and verify grid refreshes live.
    const actionSelect = within(drawer).getByLabelText(/^Action$/i);
    await user.selectOptions(actionSelect, 'null');

    await waitFor(() => {
      const firstRow = screen.getByTestId('table-preview-row-0');
      expect(within(firstRow).getByText('NULL')).toBeInTheDocument();
    });
  });

  it('displays Synthetic rows notice when sample_source is synthetic', async () => {
    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () => {
        const resp: PolicyPreviewResponse = {
          policy_id: '00000000-0000-4000-8000-000000000101',
          snapshot_id: null,
          schema_name: 'dbo',
          table_name: 'Patients',
          sample_source: 'synthetic',
          total_cached_rows: 5,
          matched_rows: 5,
          audit_entry_id: null,
          columns: [],
          rows: [
            {
              row_index: 0,
              excluded: false,
              cells: {
                patient_id: { input: '1', output: '1', dropped: false, overridden: false },
                first_name: {
                  input: 'Jane',
                  output: 'Avery',
                  dropped: false,
                  overridden: false,
                },
                last_name: {
                  input: 'Doe',
                  output: 'Chen',
                  dropped: false,
                  overridden: false,
                },
                zip_code: { input: '94107', output: '94107', dropped: false, overridden: false },
              },
            },
          ],
        };
        return HttpResponse.json(resp);
      }),
    );

    renderTablePreview();
    expect(await screen.findByTestId('table-preview-synthetic-notice')).toHaveTextContent(
      /Synthetic rows:/i,
    );
    expect(screen.getByTestId('table-preview-row-count')).toHaveTextContent(
      '5 of 5 synthetic rows',
    );
  });

  it('requires a non-empty business reason for audited unmasking and allows returning to masked mode', async () => {
    const user = userEvent.setup();
    renderTablePreview({ username: 'morgan.approver' });

    await screen.findByTestId('table-preview-grid');
    await user.click(screen.getByTestId('table-preview-unmask-btn'));
    expect(screen.getByTestId('table-preview-unmask-form')).toBeInTheDocument();

    // Empty submit shows validation error.
    await user.click(screen.getByTestId('table-preview-unmask-submit'));
    expect(
      screen.getByText(/Enter a business reason to audit unmasked preview access/i),
    ).toBeInTheDocument();

    // Provide reason and submit.
    const reasonInput = screen.getByLabelText(/Business reason for audited unmasked preview/i);
    await user.type(reasonInput, 'Verify clinical QA alignment');
    await user.click(screen.getByTestId('table-preview-unmask-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('table-preview-unmasked-banner')).toHaveTextContent(
        /Unmasked · Audit/i,
      );
    });

    // Return to masked mode.
    await user.click(screen.getByTestId('table-preview-return-masked-btn'));
    expect(await screen.findByTestId('table-preview-unmask-btn')).toBeInTheDocument();
  });

  it('skips grid renders, docked drawer renders, and JSON.stringify per keystroke on a 64x50 table while preserving immediate toggles and loading state', async () => {
    const colCount = 64;
    const rowCount = 50;
    const columns: PolicyColumnRule[] = Array.from({ length: colCount }, (_, i) => ({
      column: `col_${i}`,
      action: i % 3 === 0 ? 'keep' : i % 3 === 1 ? 'fake' : 'tokenize',
      classification: i % 3 === 0 ? 'public' : 'phi.direct',
      key_name: i % 3 === 0 ? null : 'patient-key',
      transform_params: i % 3 === 1 ? { kind: 'first_name', link_group: 'person' } : null,
    }));
    const rows: PolicyPreviewResponse['rows'] = Array.from({ length: rowCount }, (_, r) => {
      const cells: PolicyPreviewResponse['rows'][number]['cells'] = {};
      for (let c = 0; c < colCount; c += 1) {
        cells[`col_${c}`] = {
          input: `in_${r}_${c}`,
          output: c % 3 === 0 ? `in_${r}_${c}` : `out_${r}_${c}`,
          dropped: false,
          overridden: false,
        };
      }
      return { row_index: r, excluded: false, cells };
    });
    const wideRule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'SyntheticWide',
      entity_type: 'patient',
      entity_key_column: 'col_0',
      columns,
      rows: [],
    };
    const wideResponse: PolicyPreviewResponse = {
      policy_id: POLICY_CLINICAL,
      snapshot_id: null,
      schema_name: 'dbo',
      table_name: 'SyntheticWide',
      sample_source: 'catalog_masked',
      total_cached_rows: rowCount,
      matched_rows: rowCount,
      audit_entry_id: null,
      columns: columns.map((col) => ({
        column: col.column,
        action: col.action,
        classification: col.classification ?? null,
        dropped: false,
        key_name: col.key_name ?? null,
        logical_type: 'string',
        sample_source: 'catalog_masked',
        samples: [],
        warnings: [],
      })),
      rows,
    };

    let previewRequests = 0;
    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () => {
        previewRequests += 1;
        return HttpResponse.json(wideResponse);
      }),
    );

    const user = userEvent.setup({ delay: null });
    renderTablePreview({ initialRule: wideRule, username: 'morgan.approver' });

    await screen.findByTestId('table-preview-grid');
    // Open docked column drawer and unmask reason form.
    await user.click(screen.getByTestId('table-preview-col-header-col_0'));
    await screen.findByTestId('transform-preset-drawer');
    await user.click(screen.getByTestId('table-preview-unmask-btn'));

    const filterInput = screen.getByTestId('table-preview-row-filter');
    const reasonInput = screen.getByLabelText(/Business reason for audited unmasked preview/i);

    const stringifySpy = vi.spyOn(JSON, 'stringify');

    // 1. Typing 20 characters into reasonInput: 0 grid renders, 0 drawer renders, 0 JSON.stringify calls.
    profilerCounts.grid = 0;
    profilerCounts.drawer = 0;
    stringifySpy.mockClear();

    await user.type(reasonInput, 'QA verification 1234');

    expect(profilerCounts.grid).toBe(0);
    expect(profilerCounts.drawer).toBe(0);
    expect(stringifySpy).not.toHaveBeenCalled();

    // 2. Typing 20 characters into rowFilter: 0 grid renders, 0 drawer renders, and 0 hook JSON.stringify calls per keystroke.
    profilerCounts.grid = 0;
    profilerCounts.drawer = 0;
    previewRequests = 0;
    stringifySpy.mockClear();

    await user.type(filterInput, 'col_0 = 123456789012');

    expect(previewRequests).toBeLessThanOrEqual(1);
    expect(profilerCounts.grid).toBeLessThanOrEqual(previewRequests);
    // Docked drawer reflects live -> updating (and back to live if request completes), not per-keystroke renders.
    expect(profilerCounts.drawer).toBeLessThanOrEqual(1 + previewRequests);
    expect(stringifySpy.mock.calls.length).toBeLessThanOrEqual(
      previewRequests + profilerCounts.drawer,
    );
    if (previewRequests === 0) {
      expect(screen.getByText('Updating…')).toBeInTheDocument();
    }

    // Wait for the debounced filter request to settle before toggling display controls.
    await waitFor(() => {
      expect(screen.queryByText('Updating…')).not.toBeInTheDocument();
    });

    // 3. Toggling displayMode, showDiff, and linked-group highlight updates grid immediately without re-rendering docked drawer.
    profilerCounts.grid = 0;
    profilerCounts.drawer = 0;

    await user.click(screen.getByTestId('table-preview-mode-source'));
    expect(profilerCounts.grid).toBe(1);
    expect(profilerCounts.drawer).toBe(0);

    await user.click(screen.getByTestId('table-preview-mode-preview'));
    await user.click(screen.getByTestId('table-preview-diff-toggle'));
    await user.click(screen.getByTestId('table-preview-link-group-person'));
    expect(profilerCounts.grid).toBe(4);
    expect(profilerCounts.drawer).toBe(0);

    // 4. Clearing rowFilter flips isLoading immediately.
    await user.click(screen.getByLabelText('Clear row filter'));
    expect(screen.getByText('Updating…')).toBeInTheDocument();

    stringifySpy.mockRestore();
  });

  it('exposes polite live regions for row count, persistent policy warnings, and empty filter results', async () => {
    let returnWarnings = false;
    let returnEmpty = false;

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () => {
        const resp: PolicyPreviewResponse = {
          policy_id: POLICY_CLINICAL,
          snapshot_id: null,
          schema_name: 'dbo',
          table_name: 'Patients',
          sample_source: 'catalog_masked',
          total_cached_rows: 25,
          matched_rows: returnEmpty ? 0 : 25,
          audit_entry_id: null,
          columns: [
            {
              column: 'first_name',
              action: 'fake',
              classification: 'phi.direct',
              dropped: false,
              key_name: 'patient-key',
              logical_type: 'string',
              sample_source: 'catalog_masked',
              samples: [],
              warnings: returnWarnings
                ? ['link_group "person" should include all direct identifiers']
                : [],
            },
          ],
          rows: returnEmpty
            ? []
            : [
                {
                  row_index: 0,
                  excluded: false,
                  cells: {
                    patient_id: { input: '1', output: '1', dropped: false, overridden: false },
                    first_name: {
                      input: 'E***',
                      output: 'Avery',
                      dropped: false,
                      overridden: false,
                    },
                    last_name: {
                      input: 'S***',
                      output: 'Chen',
                      dropped: false,
                      overridden: false,
                    },
                    zip_code: {
                      input: '94107',
                      output: '94107',
                      dropped: false,
                      overridden: false,
                    },
                  },
                },
              ],
        };
        return HttpResponse.json(resp);
      }),
    );

    const user = userEvent.setup();
    renderTablePreview();

    await screen.findByTestId('table-preview-grid');

    // 1. Row count badge exposes polite live region attributes and stays mounted across updates.
    const rowCount = screen.getByTestId('table-preview-row-count');
    expect(rowCount.tagName).toBe('SPAN');
    expect(rowCount).toHaveAttribute('role', 'status');
    expect(rowCount).toHaveAttribute('aria-live', 'polite');
    expect(rowCount).toHaveAttribute('aria-atomic', 'true');
    expect(rowCount).toHaveTextContent('25 of 25 cached rows');

    // 2. Policy warnings container stays mounted and empty before the first warning arrives.
    const warningsLiveRegion = screen.getByTestId('table-preview-warnings-live-region');
    expect(warningsLiveRegion).toHaveAttribute('role', 'status');
    expect(warningsLiveRegion).toHaveAttribute('aria-live', 'polite');
    expect(warningsLiveRegion).toHaveAttribute('aria-atomic', 'true');
    expect(warningsLiveRegion).toBeEmptyDOMElement();
    expect(screen.queryByTestId('table-preview-warnings')).not.toBeInTheDocument();

    // Trigger a preview refresh that returns both a policy warning and zero matching rows.
    returnWarnings = true;
    returnEmpty = true;
    const filterInput = screen.getByTestId('table-preview-row-filter');
    await user.type(filterInput, "zip_code = '00000'");

    await waitFor(() => {
      expect(screen.getByTestId('table-preview-row-count')).toHaveTextContent(
        '0 of 25 cached rows',
      );
    });
    expect(screen.getByTestId('table-preview-row-count')).toBe(rowCount);

    // Same persistent warnings live region now contains the warnings summary.
    expect(screen.getByTestId('table-preview-warnings-live-region')).toBe(warningsLiveRegion);
    const warningsBanner = within(warningsLiveRegion).getByTestId('table-preview-warnings');
    expect(warningsBanner).toHaveTextContent('1 policy validation warning');
    expect(warningsBanner).toHaveTextContent(
      'link_group "person" should include all direct identifiers',
    );

    // 3. Empty filter cell keeps native <td> semantics; polite status lives in a persistent sr-only region outside <table>.
    const emptyCell = screen.getByTestId('table-preview-no-matching-rows');
    expect(emptyCell.tagName).toBe('TD');
    expect(emptyCell).not.toHaveAttribute('role');
    expect(emptyCell).not.toHaveAttribute('aria-live');
    expect(emptyCell).toHaveTextContent('No cached rows match the current filter predicate.');
    const previewTable = emptyCell.closest('table');
    expect(previewTable).not.toBeNull();
    expect(within(previewTable!).queryByRole('status')).not.toBeInTheDocument();

    const emptyStatus = screen
      .getAllByRole('status')
      .find((el) =>
        /no cached rows match the current filter predicate\./i.test(el.textContent ?? ''),
      );
    expect(emptyStatus).toBeDefined();
    expect(emptyStatus).toHaveAttribute('aria-live', 'polite');
    expect(emptyStatus).toHaveAttribute('aria-atomic', 'true');
  });

  it('wires aria-invalid and aria-describedby on the row filter input only when a filter error is active', async () => {
    const user = userEvent.setup();
    renderTablePreview();

    await screen.findByTestId('table-preview-grid');
    const filterInput = screen.getByTestId('table-preview-row-filter');

    // Valid initial state: no aria-describedby and aria-invalid is cleared.
    expect(filterInput).toHaveAttribute('aria-invalid', 'false');
    expect(filterInput).not.toHaveAttribute('aria-describedby');

    // Enter an invalid RowPredicate expression — input links to the error paragraph by ID.
    await user.click(filterInput);
    await user.paste("zip_code = '94107");

    const errorEl = await screen.findByTestId('table-preview-filter-error');
    expect(errorEl.id).toBeTruthy();
    expect(filterInput).toHaveAttribute('aria-invalid', 'true');
    expect(filterInput).toHaveAttribute('aria-describedby', errorEl.id);

    // Fixing the predicate removes the error alert, omits aria-describedby, and clears aria-invalid.
    await user.clear(filterInput);
    await user.paste("zip_code = '94107'");

    await waitFor(() => {
      expect(screen.queryByTestId('table-preview-filter-error')).not.toBeInTheDocument();
    });
    expect(filterInput).toHaveAttribute('aria-invalid', 'false');
    expect(filterInput).not.toHaveAttribute('aria-describedby');
  });

  it('closes the docked drawer on Escape inside the aside, restores focus to the triggering column header, and preserves focus when switching columns', async () => {
    const user = userEvent.setup();
    renderTablePreview();

    await screen.findByTestId('table-preview-grid');
    const zipHeader = screen.getByTestId('table-preview-col-header-zip_code');
    const firstNameHeader = screen.getByTestId('table-preview-col-header-first_name');
    const filterInput = screen.getByTestId('table-preview-row-filter');

    await user.click(zipHeader);
    const drawer = await screen.findByTestId('transform-preset-drawer');

    // Escape outside the docked drawer (in the row filter) must not close the drawer.
    await user.click(filterInput);
    expect(filterInput).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('transform-preset-drawer')).toBeInTheDocument();

    // Moving focus inside the docked drawer and pressing Escape closes it and restores zip_code header focus.
    const actionSelect = within(drawer).getByLabelText(/^Action$/i);
    await user.click(actionSelect);
    expect(actionSelect).toHaveFocus();
    await user.keyboard('{Escape}');

    expect(screen.queryByTestId('transform-preset-drawer')).not.toBeInTheDocument();
    expect(zipHeader).toHaveFocus();

    // Switching directly from zip_code to first_name remounts the drawer without stealing focus from first_name.
    await user.click(zipHeader);
    await screen.findByTestId('transform-preset-drawer');
    await user.click(firstNameHeader);
    expect(firstNameHeader).toHaveFocus();

    // Closing via the docked drawer close button returns focus to first_name header.
    const nextDrawer = await screen.findByTestId('transform-preset-drawer');
    await user.click(
      within(nextDrawer).getByRole('button', { name: /close column rule panel for first_name/i }),
    );
    expect(screen.queryByTestId('transform-preset-drawer')).not.toBeInTheDocument();
    expect(firstNameHeader).toHaveFocus();
  });

  it('restores focus across unmask cancel, submit, and return-to-masked transitions', async () => {
    const user = userEvent.setup();
    renderTablePreview({ username: 'morgan.approver' });

    await screen.findByTestId('table-preview-grid');

    // Opening the unmask form and clicking Cancel returns focus to Unmask samples.
    await user.click(screen.getByTestId('table-preview-unmask-btn'));
    const unmaskForm = screen.getByTestId('table-preview-unmask-form');
    await user.click(within(unmaskForm).getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByTestId('table-preview-unmask-form')).not.toBeInTheDocument();
    expect(screen.getByTestId('table-preview-unmask-btn')).toHaveFocus();

    // Submitting a business reason moves focus to Return to masked.
    await user.click(screen.getByTestId('table-preview-unmask-btn'));
    const reasonInput = screen.getByLabelText(/Business reason for audited unmasked preview/i);
    await user.type(reasonInput, 'Verify clinical QA alignment');
    await user.click(screen.getByTestId('table-preview-unmask-submit'));

    const returnMaskedBtn = await screen.findByTestId('table-preview-return-masked-btn');
    expect(returnMaskedBtn).toHaveFocus();

    // Clicking Return to masked returns focus to Unmask samples.
    await user.click(returnMaskedBtn);
    const unmaskBtn = await screen.findByTestId('table-preview-unmask-btn');
    expect(unmaskBtn).toHaveFocus();
  });

  it('displays QueryErrorBanner with Retry and keeps rowFilter neutral on 500, 403, and column-rule 422 errors', async () => {
    const user = userEvent.setup();
    let injectedError: { status: number; code: string; message: string } | null = null;

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () => {
        if (injectedError) {
          return HttpResponse.json(
            { error: { code: injectedError.code, message: injectedError.message } },
            { status: injectedError.status },
          );
        }
        return undefined;
      }),
    );

    renderTablePreview();
    await screen.findByTestId('table-preview-grid');

    // Apply a valid rowFilter first.
    const filterInput = screen.getByTestId('table-preview-row-filter');
    await user.type(filterInput, "zip_code = '94107'");
    await waitFor(() => {
      expect(screen.getByTestId('table-preview-row-count')).toHaveTextContent(
        '10 of 25 cached rows',
      );
    });

    for (const scenario of [
      {
        status: 422,
        code: 'validation_error',
        message: 'validation error: column `zip_code`: json_mask requires at least one rule',
      },
      {
        status: 403,
        code: 'forbidden',
        message: 'access denied: missing samples:unmask permission',
      },
      {
        status: 500,
        code: 'internal_error',
        message: 'internal server error: preview worker unavailable',
      },
    ]) {
      injectedError = scenario;
      // Trigger retry or a filter edit; on first iteration, edit filter slightly to trigger request, on subsequent click Retry.
      if (screen.queryByTestId('table-preview-error-banner')) {
        await user.click(
          within(screen.getByTestId('table-preview-error-banner')).getByRole('button', {
            name: /retry/i,
          }),
        );
      } else {
        await user.type(filterInput, ' ');
        await user.clear(filterInput);
        await user.type(filterInput, "zip_code = '94107'");
      }

      const banner = await screen.findByTestId('table-preview-error-banner');
      await waitFor(() => {
        expect(banner).toHaveTextContent(scenario.message);
      });
      expect(within(banner).getByRole('button', { name: /retry/i })).toBeInTheDocument();
      // Filter input must stay neutral and must NOT show Invalid filter.
      expect(filterInput).toHaveAttribute('aria-invalid', 'false');
      expect(screen.queryByTestId('table-preview-filter-error')).not.toBeInTheDocument();
      // Last valid grid stays mounted with stale preview badge.
      expect(screen.getByTestId('table-preview-grid')).toBeInTheDocument();
      expect(screen.getByTestId('table-preview-stale-notice')).toHaveTextContent('Stale preview');
    }

    // Retry recovers when backend succeeds again.
    injectedError = null;
    await user.click(
      within(screen.getByTestId('table-preview-error-banner')).getByRole('button', {
        name: /retry/i,
      }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId('table-preview-error-banner')).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('table-preview-stale-notice')).not.toBeInTheDocument();
  });

  it('keeps grid mounted with stale notice and pauses docked drawer footer on transient column-rule error', async () => {
    const user = userEvent.setup();
    renderTablePreview();

    await screen.findByTestId('table-preview-grid');
    await user.click(screen.getByTestId('table-preview-col-header-zip_code'));

    const drawer = await screen.findByTestId('transform-preset-drawer');
    expect(within(drawer).getByTestId('drawer-preview-status')).toHaveTextContent(
      'Preview updates live',
    );

    // Switch action to regex_mask and enter an invalid regex pattern to trigger a 422 validation_error.
    const actionSelect = within(drawer).getByLabelText(/^Action$/i);
    await user.selectOptions(actionSelect, 'regex_mask');

    const patternInput = await within(drawer).findByTestId('regex-pattern-input-0');
    await user.clear(patternInput);
    await user.click(patternInput);
    await user.paste('[unclosed');

    // Error banner appears, grid stays mounted, stale badge appears, and docked drawer footer switches to paused state.
    expect(await screen.findByTestId('table-preview-error-banner')).toBeInTheDocument();
    expect(screen.getByTestId('table-preview-grid')).toBeInTheDocument();
    expect(screen.getByTestId('table-preview-stale-notice')).toHaveTextContent('Stale preview');
    expect(within(drawer).getByTestId('drawer-preview-status')).toHaveTextContent(
      'Preview paused on error',
    );
  });

  it('windows a 75-column table into 1-64 and 65-75 with real preview cells, zero false NULLs, and split link_group notice', async () => {
    const colCount = 75;
    const columns: PolicyColumnRule[] = Array.from({ length: colCount }, (_, i) => ({
      column: `col_${i}`,
      action: i === 1 || i === 70 ? 'fake' : 'keep',
      classification: i === 1 || i === 70 ? 'phi.direct' : 'public',
      key_name: i === 1 || i === 70 ? 'patient-key' : null,
      transform_params:
        i === 1
          ? { kind: 'first_name', link_group: 'person' }
          : i === 70
            ? { kind: 'last_name', link_group: 'person' }
            : null,
    }));
    const wideRule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'WidePatients',
      entity_type: 'patient',
      entity_key_column: 'col_0',
      columns,
      rows: [],
    };

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, async ({ request }) => {
        const body = (await request.json()) as { table_rule: PolicyTableRule };
        expect(body.table_rule.columns.length).toBeLessThanOrEqual(64);
        const cells: PolicyPreviewResponse['rows'][number]['cells'] = {};
        for (const col of body.table_rule.columns) {
          cells[col.column] = {
            input: `src_${col.column}`,
            output: `val_${col.column}`,
            dropped: false,
            overridden: false,
          };
        }
        const resp: PolicyPreviewResponse = {
          policy_id: POLICY_CLINICAL,
          snapshot_id: null,
          schema_name: 'dbo',
          table_name: 'WidePatients',
          sample_source: 'catalog_masked',
          total_cached_rows: 1,
          matched_rows: 1,
          audit_entry_id: null,
          columns: body.table_rule.columns.map((col) => ({
            column: col.column,
            action: col.action,
            classification: col.classification ?? null,
            dropped: false,
            key_name: col.key_name ?? null,
            logical_type: 'string',
            sample_source: 'catalog_masked',
            samples: [],
            warnings: [],
          })),
          rows: [{ row_index: 0, excluded: false, cells }],
        };
        return HttpResponse.json(resp);
      }),
    );

    const user = userEvent.setup();
    renderTablePreview({ initialRule: wideRule });

    const grid = await screen.findByTestId('table-preview-grid');
    expect(screen.getByTestId('table-preview-column-window-label')).toHaveTextContent(
      'Columns 1-64 of 75',
    );
    expect(screen.getByTestId('table-preview-window-prev')).toBeDisabled();
    expect(screen.getByTestId('table-preview-window-next')).toBeEnabled();

    // Split link_group notice warns that col_70 sits in columns 65-75.
    expect(screen.getByTestId('table-preview-split-link-group-notice')).toHaveTextContent(
      /col_70 in columns 65-75/i,
    );

    // Only columns 0..63 are rendered initially, with zero false NULL cells.
    expect(screen.getByTestId('table-preview-col-header-col_0')).toBeInTheDocument();
    expect(screen.getByTestId('table-preview-col-header-col_63')).toBeInTheDocument();
    expect(screen.queryByTestId('table-preview-col-header-col_64')).not.toBeInTheDocument();
    expect(within(grid).queryByText('NULL')).not.toBeInTheDocument();

    // Advance to the next window -> Columns 65-75 of 75.
    await user.click(screen.getByTestId('table-preview-window-next'));
    expect(screen.getByTestId('table-preview-column-window-label')).toHaveTextContent(
      'Columns 65-75 of 75',
    );
    expect(screen.getByTestId('table-preview-window-prev')).toBeEnabled();
    expect(screen.getByTestId('table-preview-window-next')).toBeDisabled();

    await waitFor(() => {
      expect(within(grid).getByText('val_col_64')).toBeInTheDocument();
      expect(within(grid).getByText('val_col_74')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('table-preview-col-header-col_0')).not.toBeInTheDocument();
    expect(within(grid).queryByText('NULL')).not.toBeInTheDocument();
  });

  it('renders embedded numeric editor in docked mode for algebraic and cross_table_sum, refreshes table preview live, and avoids duplicate preview calls', async () => {
    const customersRule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'Customers',
      entity_type: 'customer',
      entity_key_column: 'customer_id',
      columns: [
        { column: 'customer_id', action: 'keep', classification: 'public' },
        { column: 'subtotal', action: 'noise', classification: 'pii' },
        { column: 'tax', action: 'noise', classification: 'pii' },
        {
          column: 'grand_total',
          action: 'algebraic',
          classification: 'pii',
          transform_params: {
            expression: 'subtotal',
            algebraic_on_null: 'propagate_null',
            on_divide_by_zero: 'null',
            preserve_nulls: false,
          },
        },
        {
          column: 'lifetime_spend',
          action: 'cross_table_sum',
          classification: 'pii',
          transform_params: {
            child_table: 'dbo.Transactions',
            child_column: 'amount',
            child_key_columns: ['customer_id'],
            parent_key_columns: ['customer_id'],
            foreign_key_name: 'fk_tx_customers',
            on_empty_group: 'zero',
            preserve_nulls: false,
          },
        },
      ],
      rows: [],
    };
    const transactionsRule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'Transactions',
      columns: [
        { column: 'tx_id', action: 'keep', classification: 'public' },
        { column: 'customer_id', action: 'keep', classification: 'public' },
        { column: 'amount', action: 'noise', classification: 'pii' },
      ],
      rows: [],
    };
    const catalogTables = new Map<string, CatalogTable>([
      [
        'dbo.Customers',
        {
          id: 'tbl-cust',
          schema_name: 'dbo',
          table_name: 'Customers',
          primary_key: ['customer_id'],
          foreign_keys: [],
          columns: [
            {
              id: 'c1',
              ordinal: 0,
              name: 'customer_id',
              logical_type: 'Int64',
              native_type: 'BIGINT',
              nullable: false,
              is_primary_key: true,
            },
            {
              id: 'c2',
              ordinal: 1,
              name: 'subtotal',
              logical_type: 'Decimal(12,2)',
              native_type: 'DECIMAL(12,2)',
              nullable: false,
              is_primary_key: false,
            },
            {
              id: 'c3',
              ordinal: 2,
              name: 'tax',
              logical_type: 'Decimal(12,2)',
              native_type: 'DECIMAL(12,2)',
              nullable: false,
              is_primary_key: false,
            },
            {
              id: 'c4',
              ordinal: 3,
              name: 'grand_total',
              logical_type: 'Decimal(12,2)',
              native_type: 'DECIMAL(12,2)',
              nullable: false,
              is_primary_key: false,
            },
            {
              id: 'c5',
              ordinal: 4,
              name: 'lifetime_spend',
              logical_type: 'Decimal(12,2)',
              native_type: 'DECIMAL(12,2)',
              nullable: false,
              is_primary_key: false,
            },
          ],
        },
      ],
      [
        'dbo.Transactions',
        {
          id: 'tbl-tx',
          schema_name: 'dbo',
          table_name: 'Transactions',
          primary_key: ['tx_id'],
          foreign_keys: [
            {
              constraint_name: 'fk_tx_customers',
              columns: ['customer_id'],
              referenced_schema: 'dbo',
              referenced_table: 'Customers',
              referenced_columns: ['customer_id'],
            },
          ],
          columns: [
            {
              id: 't1',
              ordinal: 0,
              name: 'tx_id',
              logical_type: 'Int64',
              native_type: 'BIGINT',
              nullable: false,
              is_primary_key: true,
            },
            {
              id: 't2',
              ordinal: 1,
              name: 'customer_id',
              logical_type: 'Int64',
              native_type: 'BIGINT',
              nullable: false,
              is_primary_key: false,
            },
            {
              id: 't3',
              ordinal: 2,
              name: 'amount',
              logical_type: 'Decimal(12,2)',
              native_type: 'DECIMAL(12,2)',
              nullable: false,
              is_primary_key: false,
            },
          ],
        },
      ],
    ]);

    const previewRequests: Array<{ column?: string | null; table_rule: PolicyTableRule }> = [];
    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, async ({ request }) => {
        const body = (await request.json()) as {
          column?: string | null;
          table_rule: PolicyTableRule;
        };
        previewRequests.push(body);
        const grandCol = body.table_rule.columns.find((c) => c.column === 'grand_total');
        const sumCol = body.table_rule.columns.find((c) => c.column === 'lifetime_spend');
        const expr = grandCol?.transform_params?.expression ?? '';
        const emptyFallback = sumCol?.transform_params?.on_empty_group ?? 'zero';
        const resp: PolicyPreviewResponse = {
          policy_id: POLICY_CLINICAL,
          snapshot_id: null,
          schema_name: 'dbo',
          table_name: 'Customers',
          sample_source: 'catalog_masked',
          total_cached_rows: 1,
          matched_rows: 1,
          audit_entry_id: null,
          columns: body.table_rule.columns.map((col) => ({
            column: col.column,
            action: col.action,
            classification: col.classification ?? null,
            dropped: false,
            key_name: null,
            logical_type: 'Decimal(12,2)',
            sample_source: 'catalog_masked',
            samples: [],
            warnings: [],
          })),
          rows: [
            {
              row_index: 0,
              excluded: false,
              cells: {
                customer_id: { input: '1', output: '1', dropped: false, overridden: false },
                subtotal: { input: '100', output: '100', dropped: false, overridden: false },
                tax: { input: '10', output: '10', dropped: false, overridden: false },
                grand_total: {
                  input: '110',
                  output: expr.includes('tax') ? '110.00' : '100.00',
                  dropped: false,
                  overridden: false,
                },
                lifetime_spend: {
                  input: '500',
                  output: emptyFallback === 'null' ? null : '500.00',
                  dropped: false,
                  overridden: false,
                },
              },
            },
          ],
        };
        return HttpResponse.json(resp);
      }),
    );

    const user = userEvent.setup();
    renderTablePreview({
      initialRule: customersRule,
      allTables: [customersRule, transactionsRule],
      catalogTables,
    });

    const grid = await screen.findByTestId('table-preview-grid');
    expect(within(grid).getByText('100.00')).toBeInTheDocument();

    // Click algebraic column header -> docked drawer embeds NumericRuleEditorSection without duplicate inline preview
    await user.click(screen.getByTestId('table-preview-col-header-grand_total'));
    const dockedDrawer = await screen.findByTestId('transform-preset-drawer');
    expect(dockedDrawer.tagName).toBe('ASIDE');
    expect(
      await within(dockedDrawer).findByTestId('numeric-rule-editor-section'),
    ).toBeInTheDocument();
    expect(within(dockedDrawer).queryByTestId('numeric-rule-live-preview')).not.toBeInTheDocument();

    const exprInput = within(dockedDrawer).getByLabelText('Arithmetic formula');
    expect(exprInput).toHaveValue('subtotal');
    await user.type(exprInput, ' + tax');

    await waitFor(() => {
      expect(within(grid).getByText('110.00')).toBeInTheDocument();
    });
    // No single-column preview request from NumericRuleEditorSection (all requests are table-level with no `column`)
    expect(previewRequests.every((r) => !r.column)).toBe(true);

    // Click cross_table_sum column header -> docked drawer shows two-wave strip & FK join controls
    await user.click(screen.getByTestId('table-preview-col-header-lifetime_spend'));
    const sumDrawer = await screen.findByTestId('transform-preset-drawer');
    expect(within(sumDrawer).getByText(/Wave 1: Transactions \(masked\)/i)).toBeInTheDocument();
    expect(within(sumDrawer).getByLabelText('Child table')).toHaveValue('dbo.Transactions');
    expect(within(sumDrawer).getByLabelText('Child numeric column')).toHaveValue('amount');
    expect(within(sumDrawer).queryByTestId('numeric-rule-live-preview')).not.toBeInTheDocument();

    await user.click(within(sumDrawer).getByLabelText('NULL'));
    await waitFor(() => {
      expect(within(grid).getByText('NULL')).toBeInTheDocument();
    });
    expect(previewRequests.every((r) => !r.column)).toBe(true);
  });

  it('enforces lower-env template guardrails in docked Table Preview using forwarded catalogClassifications', async () => {
    const templateTableRule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'Patients',
      entity_type: 'patient',
      entity_key_column: 'patient_id',
      columns: [
        { column: 'patient_id', action: 'keep', classification: 'public' },
        // Deliberately omit `classification` on the column rule so only `catalogClassifications` identifies it as phi.direct
        { column: 'ssn', action: 'keep' },
        {
          column: 'display_label',
          action: 'template',
          classification: 'public',
          transform_params: {
            template: '{{ ssn }}',
            preserve_nulls: true,
            on_null_reference: 'empty',
          },
        },
      ],
      rows: [],
    };
    const catalogClassifications = new Map<string, ClassificationLabel>([['ssn', 'phi.direct']]);

    const user = userEvent.setup();
    renderTablePreview({
      initialRule: templateTableRule,
      catalogClassifications,
    });

    await screen.findByTestId('table-preview-grid');
    await user.click(screen.getByTestId('table-preview-col-header-display_label'));
    const dockedDrawer = await screen.findByTestId('transform-preset-drawer');
    await within(dockedDrawer).findByTestId('template-editor-section');

    const validationRegion = dockedDrawer.querySelector<HTMLElement>(
      '[id$="-validation-error"][aria-live="polite"][aria-atomic="true"]',
    );
    expect(validationRegion).toBeInTheDocument();
    expect(validationRegion).toHaveTextContent(/lower-env guardrail.*ssn.*phi\.direct/i);
    expect(within(dockedDrawer).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('exposes Masked samples permission requirement via keyboard-accessible DetailPopover when user lacks samples:unmask', async () => {
    const user = userEvent.setup();
    renderTablePreview({ username: 'pat.viewer' });

    const maskedBadge = await screen.findByRole('button', { name: /masked samples/i });
    expect(maskedBadge).not.toHaveAttribute('title');
    expect(maskedBadge).toHaveAttribute('aria-expanded', 'false');

    maskedBadge.focus();
    await user.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog', { name: /masked samples permission details/i });
    expect(dialog).toHaveTextContent('Requires samples:unmask permission');

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /masked samples permission details/i }),
    ).not.toBeInTheDocument();
    expect(maskedBadge).toHaveFocus();
  });

  it('opens GeoRuleDrawer when clicking a geo column header, applies paired updates atomically, refreshes preview, and restores focus', async () => {
    const user = userEvent.setup();
    const previewRequests: { columns: { column: string; grid_size_km?: number | null }[] }[] = [];
    const onUpdateColumnsSpy = vi.fn<(updates: readonly GeoColumnPairUpdate[]) => void>();

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, async ({ request }) => {
        const body = (await request.json()) as {
          table_rule: {
            columns: {
              column: string;
              action: string;
              transform_params?: { grid_size_km?: number | null } | null;
            }[];
          };
        };
        const reqCols = body.table_rule.columns;
        previewRequests.push({
          columns: reqCols.map((c) => ({
            column: c.column,
            grid_size_km: c.transform_params?.grid_size_km ?? null,
          })),
        });
        const resp: PolicyPreviewResponse = {
          policy_id: POLICY_CLINICAL,
          snapshot_id: null,
          schema_name: 'dbo',
          table_name: 'Patients',
          sample_source: 'catalog_masked',
          total_cached_rows: 1,
          matched_rows: 1,
          audit_entry_id: null,
          rows: [
            {
              row_index: 0,
              excluded: false,
              cells: {
                home_lat: {
                  input: '37.7749',
                  output: '37.7800',
                  dropped: false,
                  overridden: false,
                },
                home_lon: {
                  input: '-122.4194',
                  output: '-122.4100',
                  dropped: false,
                  overridden: false,
                },
              },
            },
          ],
          columns: [],
        };
        return HttpResponse.json(resp);
      }),
    );

    const geoTableRule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'Patients',
      entity_type: 'patient',
      entity_key_column: 'home_lat',
      columns: [
        {
          column: 'home_lat',
          action: 'geo',
          classification: 'phi.quasi',
          key_name: null,
          transform_params: {
            role: 'latitude',
            geo_group: 'patient_home',
            grid_size_km: 10,
            min_cell_count: 5,
            preserve_nulls: true,
          },
        },
        {
          column: 'home_lon',
          action: 'geo',
          classification: 'phi.quasi',
          key_name: null,
          transform_params: {
            role: 'longitude',
            geo_group: 'patient_home',
            grid_size_km: 10,
            min_cell_count: 5,
            preserve_nulls: true,
          },
        },
      ],
      rows: [],
    };

    renderTablePreview({
      initialRule: geoTableRule,
      onUpdateColumnsSpy,
    });

    await screen.findByTestId('table-preview-grid');
    const latHeaderBtn = screen.getByTestId('table-preview-col-header-home_lat');
    await user.click(latHeaderBtn);

    const geoDialog = await screen.findByRole('dialog', { name: /configure geo rule/i });
    expect(screen.queryByTestId('transform-preset-drawer')).not.toBeInTheDocument();

    const gridSizeInput = within(geoDialog).getByLabelText(/grid cell size/i);
    await user.clear(gridSizeInput);
    await user.type(gridSizeInput, '25');

    await user.click(within(geoDialog).getByRole('button', { name: /apply to both columns/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /configure geo rule/i })).not.toBeInTheDocument();
    });
    expect(onUpdateColumnsSpy).toHaveBeenCalledTimes(1);
    const appliedUpdates = onUpdateColumnsSpy.mock.calls[0]![0];
    expect(appliedUpdates).toHaveLength(2);
    const latUpdate = appliedUpdates.find((u) => u.column === 'home_lat');
    const lonUpdate = appliedUpdates.find((u) => u.column === 'home_lon');
    expect(latUpdate?.patch).toMatchObject({
      action: 'geo',
      transform_params: {
        role: 'latitude',
        geo_group: 'patient_home',
        grid_size_km: 25,
      },
    });
    expect(lonUpdate?.patch).toMatchObject({
      action: 'geo',
      transform_params: {
        role: 'longitude',
        geo_group: 'patient_home',
        grid_size_km: 25,
      },
    });

    await waitFor(() => {
      const latest = previewRequests.at(-1);
      expect(latest?.columns).toEqual([
        { column: 'home_lat', grid_size_km: 25 },
        { column: 'home_lon', grid_size_km: 25 },
      ]);
    });
    expect(latHeaderBtn).toHaveFocus();
  });

  it('hands off from docked TransformPresetDrawer to GeoRuleDrawer when switching a column to geo and restores focus on close', async () => {
    const user = userEvent.setup();
    const coordTableRule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'Patients',
      entity_type: 'patient',
      entity_key_column: 'patient_id',
      columns: [
        {
          column: 'home_lat',
          action: 'keep',
          classification: 'public',
          key_name: null,
          transform_params: null,
        },
        {
          column: 'home_lon',
          action: 'keep',
          classification: 'public',
          key_name: null,
          transform_params: null,
        },
      ],
      rows: [],
    };

    renderTablePreview({ initialRule: coordTableRule });

    await screen.findByTestId('table-preview-grid');
    const latHeaderBtn = screen.getByTestId('table-preview-col-header-home_lat');
    await user.click(latHeaderBtn);

    const dockedDrawer = await screen.findByTestId('transform-preset-drawer');
    const actionSelect = within(dockedDrawer).getByLabelText(/^Action$/i);
    await user.selectOptions(actionSelect, 'geo');

    const geoDialog = await screen.findByRole('dialog', { name: /configure geo rule/i });
    expect(screen.queryByTestId('transform-preset-drawer')).not.toBeInTheDocument();

    await user.click(within(geoDialog).getByRole('button', { name: /^cancel$/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /configure geo rule/i })).not.toBeInTheDocument();
    });
    expect(latHeaderBtn).toHaveFocus();
  });

  it('omits aria-controls on Unmask samples trigger when collapsed and links to the mounted UnmaskReasonForm when expanded', async () => {
    const user = userEvent.setup();
    renderTablePreview({ username: 'morgan.approver' });

    await screen.findByTestId('table-preview-grid');
    const unmaskBtn = screen.getByTestId('table-preview-unmask-btn');
    expect(unmaskBtn).toHaveAttribute('aria-expanded', 'false');
    expect(unmaskBtn).not.toHaveAttribute('aria-controls');

    await user.click(unmaskBtn);
    expect(unmaskBtn).toHaveAttribute('aria-expanded', 'true');
    const formId = unmaskBtn.getAttribute('aria-controls');
    expect(formId).toBeTruthy();

    const form = document.getElementById(formId!);
    expect(form).toBeInTheDocument();
    expect(form).toHaveAttribute('data-testid', 'table-preview-unmask-form');

    await user.click(within(form!).getByRole('button', { name: 'Cancel' }));
    expect(unmaskBtn).toHaveAttribute('aria-expanded', 'false');
    expect(unmaskBtn).not.toHaveAttribute('aria-controls');
    expect(document.getElementById(formId!)).toBeNull();
  });

  it('displays the active Table WHERE filter strip with excluded row count and marks excluded rows in the grid', async () => {
    const filteredTableRule: PolicyTableRule = {
      ...SAMPLE_TABLE_RULE,
      where_filter: "  zip_code = '94107'  ",
    };

    const capturedWhereFilters: Array<string | null | undefined> = [];
    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, async ({ request }) => {
        const body = (await request.json()) as { table_rule: PolicyTableRule };
        capturedWhereFilters.push(body.table_rule.where_filter);
        const resp: PolicyPreviewResponse = {
          policy_id: POLICY_CLINICAL,
          snapshot_id: null,
          schema_name: 'dbo',
          table_name: 'Patients',
          sample_source: 'catalog_masked',
          total_cached_rows: 3,
          matched_rows: 3,
          audit_entry_id: null,
          columns: [],
          rows: [
            {
              row_index: 0,
              excluded: false,
              cells: {
                patient_id: { input: '1', output: '1', dropped: false, overridden: false },
                first_name: { input: 'A***', output: 'Clara', dropped: false, overridden: false },
                last_name: { input: 'V***', output: 'Vance', dropped: false, overridden: false },
                zip_code: { input: '94107', output: '94107', dropped: false, overridden: false },
              },
            },
            {
              row_index: 1,
              excluded: true,
              cells: {
                patient_id: { input: '2', output: '2', dropped: false, overridden: false },
                first_name: { input: 'B***', output: 'Arthur', dropped: false, overridden: false },
                last_name: {
                  input: 'P***',
                  output: 'Pendelton',
                  dropped: false,
                  overridden: false,
                },
                zip_code: { input: '10001', output: '10001', dropped: false, overridden: false },
              },
            },
            {
              row_index: 2,
              excluded: true,
              cells: {
                patient_id: { input: '3', output: '3', dropped: false, overridden: false },
                first_name: { input: 'C***', output: 'Hannah', dropped: false, overridden: false },
                last_name: { input: 'W***', output: 'Whitmore', dropped: false, overridden: false },
                zip_code: { input: '60601', output: '60601', dropped: false, overridden: false },
              },
            },
          ],
        };
        return HttpResponse.json(resp);
      }),
    );

    renderTablePreview({ initialRule: filteredTableRule });

    await screen.findByTestId('table-preview-grid');
    expect(capturedWhereFilters).toEqual(["zip_code = '94107'"]);

    const filterStrip = screen.getByTestId('table-preview-where-filter-strip');
    expect(filterStrip).toHaveTextContent('Table WHERE filter:');
    expect(filterStrip).toHaveTextContent("zip_code = '94107'");
    expect(screen.getByTestId('table-preview-excluded-count')).toHaveTextContent('2 rows excluded');

    const includedRow = screen.getByTestId('table-preview-row-0');
    expect(includedRow).not.toHaveClass('line-through');
    expect(within(includedRow).queryByText('excl')).not.toBeInTheDocument();

    const excludedRow = screen.getByTestId('table-preview-row-1');
    expect(excludedRow).toHaveClass('line-through');
    expect(within(excludedRow).getByText('excl')).toBeInTheDocument();
  });

  it('lists continuous link groups alongside fake groups, highlights sibling continuous columns on click, and reports split-window continuous peers', async () => {
    const colCount = 70;
    const columns: PolicyColumnRule[] = Array.from({ length: colCount }, (_, i) => {
      if (i === 1) {
        return {
          column: 'first_name',
          action: 'fake',
          classification: 'phi.direct',
          key_name: 'patient-key',
          transform_params: { kind: 'first_name', link_group: 'person' },
        };
      }
      if (i === 2) {
        return {
          column: 'last_name',
          action: 'fake',
          classification: 'phi.direct',
          key_name: 'patient-key',
          transform_params: { kind: 'last_name', link_group: 'person' },
        };
      }
      if (i === 3) {
        return {
          column: 'salary',
          action: 'continuous',
          classification: 'pii',
          key_name: null,
          transform_params: { link_group: 'comp_pair' },
        };
      }
      if (i === 66) {
        return {
          column: 'bonus',
          action: 'continuous',
          classification: 'pii',
          key_name: null,
          transform_params: { link_group: 'comp_pair' },
        };
      }
      return {
        column: `col_${i}`,
        action: 'keep',
        classification: 'public',
        key_name: null,
        transform_params: null,
      };
    });

    const linkedRule: PolicyTableRule = {
      schema_name: 'hr',
      table_name: 'employees',
      entity_type: null,
      entity_key_column: null,
      columns,
      rows: [],
    };

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, async ({ request }) => {
        const body = (await request.json()) as { table_rule: PolicyTableRule };
        const cells: PolicyPreviewResponse['rows'][number]['cells'] = {};
        for (const col of body.table_rule.columns) {
          cells[col.column] = {
            input: `in_${col.column}`,
            output: `out_${col.column}`,
            dropped: false,
            overridden: false,
          };
        }
        return HttpResponse.json({
          policy_id: POLICY_CLINICAL,
          snapshot_id: null,
          schema_name: 'hr',
          table_name: 'employees',
          sample_source: 'catalog_masked',
          total_cached_rows: 1,
          matched_rows: 1,
          audit_entry_id: null,
          columns: [],
          rows: [{ row_index: 0, excluded: false, cells }],
        } satisfies PolicyPreviewResponse);
      }),
    );

    const user = userEvent.setup();
    renderTablePreview({ initialRule: linkedRule });

    await screen.findByTestId('table-preview-grid');

    // Both fake and continuous link groups appear with distinct action labels and tones.
    const fakePill = screen.getByTestId('table-preview-link-group-person');
    expect(fakePill).toHaveAttribute('data-link-action', 'fake');
    expect(fakePill).toHaveTextContent('person(first_name, last_name)·fake');

    const continuousPill = screen.getByTestId('table-preview-link-group-comp_pair');
    expect(continuousPill).toHaveAttribute('data-link-action', 'continuous');
    expect(continuousPill).toHaveTextContent('comp_pair(salary, bonus)·continuous');

    // Split-window notice reports the continuous peer sitting in columns 65-70.
    expect(screen.getByTestId('table-preview-split-link-group-notice')).toHaveTextContent(
      /comp_pair \[continuous\] \(bonus in columns 65-70\)/i,
    );

    // Clicking the continuous group pill highlights visible sibling column header.
    const salaryTh = screen.getByTestId('table-preview-col-header-salary').closest('th');
    expect(salaryTh).not.toHaveClass('bg-emerald-50/70');
    await user.click(continuousPill);
    expect(continuousPill).toHaveAttribute('aria-pressed', 'true');
    expect(salaryTh).toHaveClass('bg-emerald-50/70');
  });
});
