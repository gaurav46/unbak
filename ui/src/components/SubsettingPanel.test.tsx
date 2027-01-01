import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { API_BASE, setBearerToken } from '../api/client';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import {
  MAX_LAZY_RETRIES,
  resetAllLazyLoaders,
  setLazyImportInterceptor,
} from '../lib/lazyWithRetry';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import type {
  CatalogTable,
  PolicySubsetEstimateResponse,
  PolicySubsettingConfig,
  PolicyTableRule,
} from '../api/types';
import * as subsetGraph from '../lib/subsetGraph';
import { SubsettingPanel } from './SubsettingPanel';

const CATALOG: CatalogTable[] = [
  {
    id: 't1',
    schema_name: 'dbo',
    table_name: 'Patients',
    description: null,
    estimated_rows: 1000,
    estimated_bytes: 10000,
    primary_key: ['patient_id'],
    foreign_keys: [],
    columns: [],
  },
  {
    id: 't2',
    schema_name: 'dbo',
    table_name: 'Encounters',
    description: null,
    estimated_rows: 3000,
    estimated_bytes: 30000,
    primary_key: ['encounter_id'],
    foreign_keys: [
      {
        constraint_name: 'FK_Encounters_Patients',
        columns: ['patient_id'],
        referenced_schema: 'dbo',
        referenced_table: 'Patients',
        referenced_columns: ['patient_id'],
      },
    ],
    columns: [],
  },
  {
    id: 't3',
    schema_name: 'dbo',
    table_name: 'AuditLogs',
    description: null,
    estimated_rows: 50000,
    estimated_bytes: 500000,
    primary_key: ['log_id'],
    foreign_keys: [],
    columns: [],
  },
];

const TABLES: PolicyTableRule[] = [
  {
    schema_name: 'dbo',
    table_name: 'Patients',
    mode: 'de_identify',
    columns: [{ column: 'patient_id', action: 'keep', classification: 'public' }],
    rows: [],
  },
  {
    schema_name: 'dbo',
    table_name: 'Encounters',
    mode: 'de_identify',
    columns: [{ column: 'encounter_id', action: 'keep', classification: 'public' }],
    rows: [],
  },
  {
    schema_name: 'dbo',
    table_name: 'AuditLogs',
    mode: 'truncate',
    columns: [{ column: 'log_id', action: 'keep', classification: 'public' }],
    rows: [],
  },
];

describe('SubsettingPanel', () => {
  beforeAll(async () => {
    render(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Patients',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'warmup-seed',
          lookup_mode: 'full',
          out_of_subset_mode: 'full',
          cycle_break_edges: [],
          virtual_foreign_keys: [],
        }}
        editable={true}
        onChange={vi.fn()}
      />,
    );
    await screen.findByRole('combobox', { name: 'Target table' });
    fireEvent.click(screen.getByRole('button', { name: 'Graph' }));
    await screen.findByTestId('subset-dag-graph');
    cleanup();
  });

  it('enables subsetting and renders the FK cascade preview with waves and truncate roles', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    const { rerender } = render(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={null}
        editable={true}
        onChange={onChange}
      />,
    );

    const toggle = screen.getByLabelText('Enable percentage subsetting');
    expect(toggle).toHaveAccessibleName('Enable percentage subsetting');
    expect(toggle).not.toHaveAttribute('aria-label');

    await user.click(toggle);
    expect(onChange).toHaveBeenCalledTimes(1);
    const created = onChange.mock.calls[0]?.[0] as PolicySubsettingConfig;
    expect(created.targets).toHaveLength(1);
    expect(created.targets[0]?.target_table).toBe('Patients');
    expect(created.targets[0]?.sample_percent).toBe(10);

    rerender(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={created}
        editable={true}
        onChange={onChange}
      />,
    );

    const targetSelect = screen.getByRole('combobox', { name: 'Target table' });
    expect(targetSelect).not.toHaveAttribute('aria-label');

    const sampleInput = screen.getByRole('spinbutton', { name: 'Sample %' });
    expect(sampleInput).not.toHaveAttribute('aria-label');

    const seedInput = screen.getByRole('textbox', { name: 'Deterministic seed ref' });
    expect(seedInput).not.toHaveAttribute('aria-label');

    const lookupSelect = screen.getByRole('combobox', { name: 'Upstream lookup tables' });
    expect(lookupSelect).not.toHaveAttribute('aria-label');

    const predicateInput = screen.getByRole('textbox', {
      name: 'Optional WHERE predicate',
    });
    expect(predicateInput).not.toHaveAttribute('aria-label');

    const preview = screen.getByTestId('fk-cascade-preview');
    expect(preview).toHaveTextContent('Wave 1');
    expect(preview).toHaveTextContent('Wave 2');
    expect(preview).toHaveTextContent('dbo.Patients');
    expect(preview).toHaveTextContent('Root (10%)');
    expect(preview).toHaveTextContent('dbo.Encounters');
    expect(preview).toHaveTextContent('Downstream FK');
    expect(preview).toHaveTextContent('dbo.AuditLogs');
    expect(preview).toHaveTextContent('Truncate (0 rows)');
  });

  it('exposes fk-cascade-preview as a named region, keeps Break edge buttons outside role="alert", and restores focus when breaking a cycle', async () => {
    const user = userEvent.setup();
    const cyclicCatalog: CatalogTable[] = [
      {
        id: 'c1',
        schema_name: 'dbo',
        table_name: 'Orders',
        description: null,
        estimated_rows: 1000,
        estimated_bytes: 10000,
        primary_key: ['order_id'],
        foreign_keys: [
          {
            constraint_name: 'FK_Orders_Invoices',
            columns: ['invoice_id'],
            referenced_schema: 'dbo',
            referenced_table: 'Invoices',
            referenced_columns: ['invoice_id'],
          },
        ],
        columns: [],
      },
      {
        id: 'c2',
        schema_name: 'dbo',
        table_name: 'Invoices',
        description: null,
        estimated_rows: 1000,
        estimated_bytes: 10000,
        primary_key: ['invoice_id'],
        foreign_keys: [
          {
            constraint_name: 'FK_Invoices_Orders',
            columns: ['order_id'],
            referenced_schema: 'dbo',
            referenced_table: 'Orders',
            referenced_columns: ['order_id'],
          },
        ],
        columns: [],
      },
    ];
    const cyclicTables: PolicyTableRule[] = [
      {
        schema_name: 'dbo',
        table_name: 'Orders',
        mode: 'de_identify',
        columns: [{ column: 'order_id', action: 'keep', classification: 'public' }],
        rows: [],
      },
      {
        schema_name: 'dbo',
        table_name: 'Invoices',
        mode: 'de_identify',
        columns: [{ column: 'invoice_id', action: 'keep', classification: 'public' }],
        rows: [],
      },
    ];

    function StatefulSubsettingHarness() {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'Orders',
            sample_percent: 10,
            root_predicate: null,
          },
        ],
        seed_ref: 'lower-env-seed-v1',
        lookup_mode: 'full',
        cycle_break_edges: [],
      });
      return (
        <main id="main-content" tabIndex={-1}>
          <SubsettingPanel
            tables={cyclicTables}
            catalogTables={cyclicCatalog}
            subsetting={subsetting}
            editable={true}
            onChange={setSubsetting}
          />
        </main>
      );
    }

    render(<StatefulSubsettingHarness />);

    const previewRegion = screen.getByRole('region', { name: 'Foreign-key cascade preview' });
    expect(previewRegion).toHaveAttribute('data-testid', 'fk-cascade-preview');

    const alert = within(previewRegion).getByRole('alert');
    expect(alert).toHaveTextContent(/cycle/i);
    expect(within(alert).queryByRole('button')).not.toBeInTheDocument();

    const inspector = within(previewRegion).getByTestId('subset-table-inspector');
    const breakBtn = within(inspector).getByRole('button', {
      name: /break physical edge \(FK_Orders_Invoices\)/i,
    });
    await user.click(breakBtn);

    expect(within(previewRegion).queryByRole('alert')).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByLabelText('Target table')).toHaveFocus();
  });

  it('restores keyboard focus when removing cycle-breaking edge chips via Enter', async () => {
    const user = userEvent.setup();
    const cyclicCatalog: CatalogTable[] = [
      {
        id: 'c1',
        schema_name: 'dbo',
        table_name: 'Orders',
        description: null,
        estimated_rows: 1000,
        estimated_bytes: 10000,
        primary_key: ['order_id'],
        foreign_keys: [
          {
            constraint_name: 'FK_Orders_Invoices',
            columns: ['invoice_id'],
            referenced_schema: 'dbo',
            referenced_table: 'Invoices',
            referenced_columns: ['invoice_id'],
          },
        ],
        columns: [],
      },
      {
        id: 'c2',
        schema_name: 'dbo',
        table_name: 'Invoices',
        description: null,
        estimated_rows: 1000,
        estimated_bytes: 10000,
        primary_key: ['invoice_id'],
        foreign_keys: [
          {
            constraint_name: 'FK_Invoices_Orders',
            columns: ['order_id'],
            referenced_schema: 'dbo',
            referenced_table: 'Orders',
            referenced_columns: ['order_id'],
          },
        ],
        columns: [],
      },
    ];
    const cyclicTables: PolicyTableRule[] = [
      {
        schema_name: 'dbo',
        table_name: 'Orders',
        mode: 'de_identify',
        columns: [{ column: 'order_id', action: 'keep', classification: 'public' }],
        rows: [],
      },
      {
        schema_name: 'dbo',
        table_name: 'Invoices',
        mode: 'de_identify',
        columns: [{ column: 'invoice_id', action: 'keep', classification: 'public' }],
        rows: [],
      },
    ];

    function StatefulChipHarness() {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'Orders',
            sample_percent: 10,
            root_predicate: null,
          },
        ],
        seed_ref: 'lower-env-seed-v1',
        lookup_mode: 'full',
        cycle_break_edges: [
          {
            from_schema: 'dbo',
            from_table: 'Orders',
            constraint_name: 'FK_Orders_Invoices',
          },
          {
            from_schema: 'dbo',
            from_table: 'Invoices',
            constraint_name: 'FK_Invoices_Orders',
          },
        ],
      });
      return (
        <main id="main-content" tabIndex={-1}>
          <SubsettingPanel
            tables={cyclicTables}
            catalogTables={cyclicCatalog}
            subsetting={subsetting}
            editable={true}
            onChange={setSubsetting}
          />
        </main>
      );
    }

    render(<StatefulChipHarness />);

    // Remove first chip -> focus moves to the surviving chip's remove button.
    const removeFirst = screen.getByRole('button', {
      name: 'Remove cycle-breaking edge FK_Orders_Invoices',
    });
    removeFirst.focus();
    await user.keyboard('{Enter}');
    const removeSecond = screen.getByRole('button', {
      name: 'Remove cycle-breaking edge FK_Invoices_Orders',
    });
    expect(removeSecond).toHaveFocus();

    // Remove last chip -> cycle reappears in Graph view, so focus falls back to the first Cycle Inspector action button.
    await user.keyboard('{Enter}');
    expect(document.activeElement).not.toBe(document.body);
    expect(
      screen.getByRole('button', { name: /break physical edge \(FK_Invoices_Orders\)/i }),
    ).toHaveFocus();
  });

  it('skips re-rendering and buildSubsetGraphPreview when unrelated parent state changes, and recomputes when table mode or membership changes', async () => {
    const user = userEvent.setup();
    const previewSpy = vi.spyOn(subsetGraph, 'buildSubsetGraphPreview');
    let renderReads = 0;

    const initialTables: subsetGraph.SubsetTableSummary[] = [
      { schema_name: 'dbo', table_name: 'Patients', mode: 'de_identify' },
      { schema_name: 'dbo', table_name: 'Encounters', mode: 'de_identify' },
      { schema_name: 'dbo', table_name: 'AuditLogs', mode: 'truncate' },
    ];
    const initialSubsetting: PolicySubsettingConfig = {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'Patients',
          get sample_percent() {
            renderReads += 1;
            return 10;
          },
          root_predicate: null,
        },
      ],
      seed_ref: 'lower-env-seed-v1',
      lookup_mode: 'full',
      cycle_break_edges: [],
    };
    const stableOnChange = vi.fn();

    function ParentHarness() {
      const [unrelatedCount, setUnrelatedCount] = useState(0);
      const [tables, setTables] =
        useState<readonly subsetGraph.SubsetTableSummary[]>(initialTables);
      return (
        <div>
          <button type="button" onClick={() => setUnrelatedCount((c) => c + 1)}>
            Bump unrelated ({unrelatedCount})
          </button>
          <button
            type="button"
            onClick={() =>
              setTables([
                { schema_name: 'dbo', table_name: 'Patients', mode: 'de_identify' },
                { schema_name: 'dbo', table_name: 'Encounters', mode: 'truncate' },
                { schema_name: 'dbo', table_name: 'AuditLogs', mode: 'truncate' },
              ])
            }
          >
            Truncate Encounters
          </button>
          <SubsettingPanel
            tables={tables}
            catalogTables={CATALOG}
            subsetting={initialSubsetting}
            editable={true}
            onChange={stableOnChange}
          />
        </div>
      );
    }

    render(<ParentHarness />);
    expect(renderReads).toBeGreaterThan(0);
    expect(previewSpy).toHaveBeenCalledTimes(1);

    renderReads = 0;
    previewSpy.mockClear();

    await user.click(screen.getByRole('button', { name: /bump unrelated/i }));
    await user.click(screen.getByRole('button', { name: /bump unrelated/i }));

    expect(renderReads).toBe(0);
    expect(previewSpy).toHaveBeenCalledTimes(0);

    await user.click(screen.getByRole('button', { name: /truncate encounters/i }));
    expect(renderReads).toBeGreaterThan(0);
    expect(previewSpy).toHaveBeenCalledTimes(1);

    const targetSelect = screen.getByRole('combobox', { name: 'Target table' });
    const optionTexts = within(targetSelect)
      .getAllByRole('option')
      .map((opt) => opt.textContent);
    expect(optionTexts).toEqual(['dbo.Patients']);
    expect(screen.getByTestId('fk-cascade-preview')).toHaveTextContent('1 execution wave');

    previewSpy.mockRestore();
  });

  it('preserves spaces while typing root_predicate and trims or clears whitespace-only values on blur', async () => {
    const user = userEvent.setup();
    const latestRef: { current: PolicySubsettingConfig | null } = { current: null };

    function PredicateHarness() {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'Patients',
            sample_percent: 10,
            root_predicate: null,
          },
        ],
        seed_ref: 'lower-env-seed-v1',
        lookup_mode: 'full',
        cycle_break_edges: [],
      });
      latestRef.current = subsetting;
      return (
        <SubsettingPanel
          tables={TABLES}
          catalogTables={CATALOG}
          subsetting={subsetting}
          editable={true}
          onChange={setSubsetting}
        />
      );
    }

    render(<PredicateHarness />);

    const predicateInput = screen.getByRole('textbox', {
      name: 'Optional WHERE predicate',
    });

    await user.type(predicateInput, "  region_code = 'US' AND active = 1  ");
    expect(predicateInput).toHaveValue("  region_code = 'US' AND active = 1  ");
    expect(latestRef.current?.targets[0]?.root_predicate).toBe(
      "  region_code = 'US' AND active = 1  ",
    );

    await user.tab();
    expect(predicateInput).toHaveValue("region_code = 'US' AND active = 1");
    expect(latestRef.current?.targets[0]?.root_predicate).toBe("region_code = 'US' AND active = 1");

    await user.clear(predicateInput);
    await user.type(predicateInput, '   ');
    expect(predicateInput).toHaveValue('   ');
    await user.tab();
    expect(predicateInput).toHaveValue('');
    expect(latestRef.current?.targets[0]?.root_predicate).toBeNull();
  });

  it('allows clearing and retyping sample_percent, clamps out-of-range values on blur, restores on empty blur, and syncs external updates', async () => {
    const user = userEvent.setup();
    const latestRef: { current: PolicySubsettingConfig | null } = { current: null };

    function SamplePercentHarness({ externalPercent }: { externalPercent?: number }) {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'Patients',
            sample_percent: 10,
            root_predicate: null,
          },
        ],
        seed_ref: 'lower-env-seed-v1',
        lookup_mode: 'full',
        cycle_break_edges: [],
      });
      const displayed =
        externalPercent !== undefined && subsetting
          ? {
              ...subsetting,
              targets: subsetting.targets.map((t, i) =>
                i === 0 ? { ...t, sample_percent: externalPercent } : t,
              ),
            }
          : subsetting;
      latestRef.current = displayed;
      return (
        <SubsettingPanel
          tables={TABLES}
          catalogTables={CATALOG}
          subsetting={displayed}
          editable={true}
          onChange={setSubsetting}
        />
      );
    }

    const { rerender } = render(<SamplePercentHarness />);

    const sampleInput = screen.getByRole('spinbutton', { name: 'Sample %' });
    expect(sampleInput).toHaveValue(10);

    // Clear completely with Backspace and type 25.
    await user.click(sampleInput);
    await user.keyboard('{Backspace}{Backspace}');
    expect(sampleInput).toHaveValue(null);
    expect(latestRef.current?.targets[0]?.sample_percent).toBe(1);

    await user.keyboard('25');
    expect(sampleInput).toHaveValue(25);
    expect(latestRef.current?.targets[0]?.sample_percent).toBe(25);

    // Clear and blur restores last valid value (25).
    await user.clear(sampleInput);
    expect(sampleInput).toHaveValue(null);
    await user.tab();
    expect(sampleInput).toHaveValue(25);
    expect(latestRef.current?.targets[0]?.sample_percent).toBe(25);

    // Out-of-range values clamp on blur: 150 -> 100, 0 -> 1.
    await user.clear(sampleInput);
    await user.type(sampleInput, '150');
    expect(sampleInput).toHaveValue(150);
    expect(latestRef.current?.targets[0]?.sample_percent).toBe(15);
    await user.tab();
    expect(sampleInput).toHaveValue(100);
    expect(latestRef.current?.targets[0]?.sample_percent).toBe(100);

    await user.clear(sampleInput);
    await user.type(sampleInput, '0');
    expect(latestRef.current?.targets[0]?.sample_percent).toBe(100);
    await user.tab();
    expect(sampleInput).toHaveValue(0.01);
    expect(latestRef.current?.targets[0]?.sample_percent).toBe(0.01);

    // External prop update syncs the displayed draft string.
    rerender(<SamplePercentHarness externalPercent={42} />);
    expect(sampleInput).toHaveValue(42);
  });

  it('supports typing decimal and sub-1% sample_percent values (.5, 0.25, 33.33) and clamps below 0.01 on blur', async () => {
    const user = userEvent.setup();
    const latestRef: { current: PolicySubsettingConfig | null } = { current: null };

    function DecimalSamplePercentHarness() {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'Patients',
            sample_percent: 10,
            root_predicate: null,
          },
        ],
        seed_ref: 'lower-env-seed-v1',
        lookup_mode: 'full',
        cycle_break_edges: [],
      });
      latestRef.current = subsetting;
      return (
        <SubsettingPanel
          tables={TABLES}
          catalogTables={CATALOG}
          subsetting={subsetting}
          editable={true}
          onChange={setSubsetting}
        />
      );
    }

    render(<DecimalSamplePercentHarness />);

    const sampleInput = screen.getByRole('spinbutton', { name: 'Sample %' });
    expect(sampleInput).toHaveAttribute('min', '0.01');
    expect(sampleInput).toHaveAttribute('step', 'any');
    expect(sampleInput).toHaveAttribute('inputmode', 'decimal');

    // Typing leading decimal ".5" updates sample_percent to 0.5.
    await user.clear(sampleInput);
    await user.type(sampleInput, '.5');
    expect(latestRef.current?.targets[0]?.sample_percent).toBe(0.5);
    await user.tab();
    expect(sampleInput).toHaveValue(0.5);

    // Typing sub-1% decimal "0.25" updates sample_percent and cascade preview badge.
    await user.clear(sampleInput);
    await user.type(sampleInput, '0.25');
    expect(latestRef.current?.targets[0]?.sample_percent).toBe(0.25);
    expect(screen.getByText(/Root \(0\.25%\)/)).toBeInTheDocument();

    // Typing fractional value "33.33" updates sample_percent to 33.33.
    await user.clear(sampleInput);
    await user.type(sampleInput, '33.33');
    expect(latestRef.current?.targets[0]?.sample_percent).toBe(33.33);
    expect(sampleInput).toHaveValue(33.33);

    // Sub-minimum value "0.005" clamps to 0.01 on blur.
    await user.clear(sampleInput);
    await user.type(sampleInput, '0.005');
    expect(latestRef.current?.targets[0]?.sample_percent).toBe(33.33);
    await user.tab();
    expect(sampleInput).toHaveValue(0.01);
    expect(latestRef.current?.targets[0]?.sample_percent).toBe(0.01);
  });

  it('shows an explicit invalid-target option and inline error when the root table is removed or truncated', async () => {
    const user = userEvent.setup();
    const initialSubsetting: PolicySubsettingConfig = {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'Patients',
          sample_percent: 25,
          root_predicate: "region_code = 'US' AND active = 1",
        },
      ],
      seed_ref: 'lower-env-seed-v1',
      lookup_mode: 'full',
      cycle_break_edges: [],
    };

    function InvalidTargetHarness({ tables }: { tables: readonly PolicyTableRule[] }) {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>(
        initialSubsetting,
      );
      return (
        <SubsettingPanel
          tables={tables}
          catalogTables={CATALOG}
          subsetting={subsetting}
          editable={true}
          onChange={setSubsetting}
        />
      );
    }

    // 1. Root table removed from policy allow-list.
    const removedTables = TABLES.filter((t) => t.table_name !== 'Patients');
    const { rerender } = render(<InvalidTargetHarness tables={removedTables} />);

    const targetSelect = screen.getByRole('combobox', { name: 'Target table' });
    expect(targetSelect).toHaveAttribute('aria-invalid', 'true');
    expect(targetSelect).toHaveValue('dbo.Patients');
    expect(targetSelect).toHaveAccessibleDescription(
      'Selected table is no longer eligible. Choose another table.',
    );

    const removedOption = within(targetSelect).getByRole('option', {
      name: 'dbo.Patients (invalid — removed)',
    });
    expect(removedOption).toBeDisabled();

    // 2. Root table switched to truncate mode.
    const truncatedTables: PolicyTableRule[] = TABLES.map((t) =>
      t.table_name === 'Patients' ? { ...t, mode: 'truncate' } : t,
    );
    rerender(<InvalidTargetHarness tables={truncatedTables} />);

    expect(targetSelect).toHaveAttribute('aria-invalid', 'true');
    const truncatedOption = within(targetSelect).getByRole('option', {
      name: 'dbo.Patients (invalid — truncated)',
    });
    expect(truncatedOption).toBeDisabled();

    // 3. No eligible tables remain -> keeps invalid-target warning alongside empty-targets fallback.
    const allTruncatedTables: PolicyTableRule[] = TABLES.map((t) => ({
      ...t,
      mode: 'truncate',
    }));
    rerender(<InvalidTargetHarness tables={allTruncatedTables} />);
    expect(
      within(targetSelect).getByRole('option', { name: 'dbo.Patients (invalid — truncated)' }),
    ).toBeDisabled();
    expect(
      within(targetSelect).getByRole('option', { name: '(no eligible non-truncated tables)' }),
    ).toBeDisabled();

    // 4. Switching back to a list with an eligible table and selecting it clears the error.
    rerender(<InvalidTargetHarness tables={removedTables} />);
    await user.selectOptions(targetSelect, 'dbo.Encounters');
    expect(targetSelect).toHaveValue('dbo.Encounters');
    expect(targetSelect).not.toHaveAttribute('aria-invalid');
    expect(
      screen.queryByText('Selected table is no longer eligible. Choose another table.'),
    ).not.toBeInTheDocument();
  });

  it('adds, edits, and removes single and composite virtual foreign keys and updates the cascade preview with Virtual badges', async () => {
    const user = userEvent.setup();
    const bakCatalog: CatalogTable[] = [
      {
        id: 'c1',
        schema_name: 'dbo',
        table_name: 'customers',
        description: null,
        estimated_rows: 1000,
        estimated_bytes: 10000,
        primary_key: ['id'],
        foreign_keys: [],
        columns: [
          {
            id: 'col-c1-id',
            name: 'id',
            ordinal: 0,
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            is_primary_key: true,
          },
          {
            id: 'col-c1-tenant',
            name: 'tenant_id',
            ordinal: 1,
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            is_primary_key: false,
          },
        ],
      },
      {
        id: 'c2',
        schema_name: 'dbo',
        table_name: 'orders',
        description: null,
        estimated_rows: 3000,
        estimated_bytes: 30000,
        primary_key: ['id'],
        foreign_keys: [],
        columns: [
          {
            id: 'col-c2-id',
            name: 'id',
            ordinal: 0,
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            is_primary_key: true,
          },
          {
            id: 'col-c2-cust',
            name: 'customer_id',
            ordinal: 1,
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            is_primary_key: false,
          },
          {
            id: 'col-c2-tenant',
            name: 'tenant_id',
            ordinal: 2,
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            is_primary_key: false,
          },
        ],
      },
      {
        id: 'c3',
        schema_name: 'dbo',
        table_name: 'order_items',
        description: null,
        estimated_rows: 9000,
        estimated_bytes: 90000,
        primary_key: ['id'],
        foreign_keys: [],
        columns: [
          {
            id: 'col-c3-id',
            name: 'id',
            ordinal: 0,
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            is_primary_key: true,
          },
          {
            id: 'col-c3-ord',
            name: 'order_id',
            ordinal: 1,
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            is_primary_key: false,
          },
        ],
      },
    ];
    const bakTables: PolicyTableRule[] = [
      {
        schema_name: 'dbo',
        table_name: 'customers',
        mode: 'de_identify',
        columns: [{ column: 'id', action: 'keep', classification: 'public' }],
        rows: [],
      },
      {
        schema_name: 'dbo',
        table_name: 'orders',
        mode: 'de_identify',
        columns: [{ column: 'id', action: 'keep', classification: 'public' }],
        rows: [],
      },
      {
        schema_name: 'dbo',
        table_name: 'order_items',
        mode: 'de_identify',
        columns: [{ column: 'id', action: 'keep', classification: 'public' }],
        rows: [],
      },
    ];

    function VirtualFkHarness({ editable }: { editable: boolean }) {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'customers',
            sample_percent: 10,
            root_predicate: null,
          },
        ],
        seed_ref: 'lower-env-seed-v1',
        lookup_mode: 'referenced_only',
        cycle_break_edges: [],
        virtual_foreign_keys: [],
      });
      return (
        <SubsettingPanel
          tables={bakTables}
          catalogTables={bakCatalog}
          subsetting={subsetting}
          editable={editable}
          onChange={setSubsetting}
        />
      );
    }

    const { rerender } = render(<VirtualFkHarness editable={true} />);

    // Initially zero FKs -> all 3 tables in Wave 1.
    const preview = screen.getByTestId('fk-cascade-preview');
    expect(preview).toHaveTextContent('1 execution wave');

    // Add a composite virtual FK: dbo.orders (tenant_id, customer_id) -> dbo.customers (tenant_id, id).
    await user.click(screen.getByRole('button', { name: /add virtual fk/i }));
    const editor = screen.getByTestId('virtual-fk-editor');
    await user.selectOptions(
      within(editor).getByRole('combobox', { name: 'Child table' }),
      'dbo.orders',
    );
    await user.selectOptions(
      within(editor).getByRole('combobox', { name: 'Parent table' }),
      'dbo.customers',
    );
    await user.type(within(editor).getByRole('combobox', { name: 'Child column' }), 'tenant_id');
    await user.type(within(editor).getByRole('combobox', { name: 'Parent column' }), 'tenant_id');
    await user.click(within(editor).getByRole('button', { name: /column pair/i }));
    await user.type(
      within(editor).getByRole('combobox', { name: 'Child column 2' }),
      'customer_id',
    );
    await user.type(within(editor).getByRole('combobox', { name: 'Parent column 2' }), 'id');
    await user.click(within(editor).getByRole('button', { name: 'Save' }));

    expect(screen.getByTestId('virtual-fk-row-vfk_orders_customers')).toBeInTheDocument();
    expect(preview).toHaveTextContent('2 execution waves');
    expect(preview).toHaveTextContent('Downstream FK');
    expect(preview).toHaveTextContent('Virtual');

    // Add a second virtual FK creating a cycle (dbo.customers -> dbo.orders), then remove it from the Cycle Inspector.
    await user.click(screen.getByRole('button', { name: /add virtual fk/i }));
    const cycleEditor = screen.getByTestId('virtual-fk-editor');
    await user.selectOptions(
      within(cycleEditor).getByRole('combobox', { name: 'Child table' }),
      'dbo.customers',
    );
    await user.selectOptions(
      within(cycleEditor).getByRole('combobox', { name: 'Parent table' }),
      'dbo.orders',
    );
    await user.type(within(cycleEditor).getByRole('combobox', { name: 'Child column' }), 'id');
    await user.type(within(cycleEditor).getByRole('combobox', { name: 'Parent column' }), 'id');
    await user.click(within(cycleEditor).getByRole('button', { name: 'Save' }));

    const removeCycleVfkBtn = within(preview).getByRole('button', {
      name: /remove virtual fk \(vfk_customers_orders\)/i,
    });
    await user.click(removeCycleVfkBtn);
    expect(preview).toHaveTextContent('2 execution waves');

    // Edit the remaining virtual FK name.
    await user.click(screen.getByRole('button', { name: 'Edit virtual FK vfk_orders_customers' }));
    const editForm = screen.getByTestId('virtual-fk-editor');
    const nameInput = within(editForm).getByRole('textbox', { name: 'Edge name' });
    await user.clear(nameInput);
    await user.type(nameInput, 'vfk_orders_to_customers');
    await user.click(within(editForm).getByRole('button', { name: 'Save' }));
    expect(screen.getByTestId('virtual-fk-row-vfk_orders_to_customers')).toBeInTheDocument();

    // When editable is false (non-draft state), all virtual FK controls are disabled.
    rerender(<VirtualFkHarness editable={false} />);
    expect(screen.getByRole('button', { name: /add virtual fk/i })).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Edit virtual FK vfk_orders_to_customers' }),
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Remove virtual FK vfk_orders_to_customers' }),
    ).toBeDisabled();
  });

  it('highlights orphaned virtual foreign key rows, renders one-click removal chips in the preview alert, and supports inline repair via invalid table selects', async () => {
    const user = userEvent.setup();
    const initialSubsetting: PolicySubsettingConfig = {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'Patients',
          sample_percent: 10,
          root_predicate: null,
        },
      ],
      seed_ref: 'lower-env-seed-v1',
      lookup_mode: 'full',
      cycle_break_edges: [],
      virtual_foreign_keys: [
        {
          name: 'vfk_claims_patients',
          child_schema: 'dbo',
          child_table: 'BillingClaims',
          child_columns: ['patient_id'],
          parent_schema: 'dbo',
          parent_table: 'Patients',
          parent_columns: ['patient_id'],
        },
      ],
    };

    function OrphanVfkHarness({ editable }: { editable: boolean }) {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>(
        initialSubsetting,
      );
      return (
        <main id="main-content" tabIndex={-1}>
          <SubsettingPanel
            tables={TABLES}
            catalogTables={CATALOG}
            subsetting={subsetting}
            editable={editable}
            onChange={setSubsetting}
          />
        </main>
      );
    }

    const { rerender } = render(<OrphanVfkHarness editable={false} />);

    // Orphaned row has warning border and "Removed table" badge next to missing table.
    const row = screen.getByTestId('virtual-fk-row-vfk_claims_patients');
    expect(row.className).toContain('border-rose-300');
    expect(within(row).getByText('Removed table')).toBeInTheDocument();

    // Cascade preview shows alert naming the orphaned relation, but hides removal chip when read-only.
    const previewRegion = screen.getByRole('region', { name: 'Foreign-key cascade preview' });
    const alert = within(previewRegion).getByRole('alert');
    expect(alert).toHaveTextContent(/vfk_claims_patients/);
    expect(alert).toHaveTextContent(/dbo\.BillingClaims/);
    expect(
      within(previewRegion).queryByRole('button', {
        name: /remove virtual fk: dbo\.BillingClaims \(vfk_claims_patients\)/i,
      }),
    ).not.toBeInTheDocument();

    // When editable, removal chip renders outside role="alert".
    rerender(<OrphanVfkHarness editable={true} />);
    expect(within(alert).queryByRole('button')).not.toBeInTheDocument();
    expect(
      within(previewRegion).getByRole('button', {
        name: /remove virtual fk: dbo\.BillingClaims \(vfk_claims_patients\)/i,
      }),
    ).toBeInTheDocument();

    // Open Edit on orphaned VFK: Child table select shows disabled invalid option + FieldError.
    await user.click(screen.getByRole('button', { name: 'Edit virtual FK vfk_claims_patients' }));
    const editor = screen.getByTestId('virtual-fk-editor');
    const childSelect = within(editor).getByRole('combobox', { name: 'Child table' });
    const parentSelect = within(editor).getByRole('combobox', { name: 'Parent table' });

    expect(childSelect).toHaveAttribute('aria-invalid', 'true');
    expect(childSelect).toHaveValue('dbo.BillingClaims');
    expect(childSelect).toHaveAccessibleDescription(
      'Selected table is no longer in the allow-list. Choose another table.',
    );
    expect(
      within(childSelect).getByRole('option', {
        name: 'dbo.BillingClaims (removed from allow-list)',
      }),
    ).toBeDisabled();
    expect(parentSelect).not.toHaveAttribute('aria-invalid');
    expect(parentSelect).toHaveValue('dbo.Patients');

    // Choosing an allow-listed replacement table clears the invalid state and saves cleanly.
    await user.selectOptions(childSelect, 'dbo.Encounters');
    expect(childSelect).not.toHaveAttribute('aria-invalid');
    expect(
      within(editor).queryByText(
        'Selected table is no longer in the allow-list. Choose another table.',
      ),
    ).not.toBeInTheDocument();

    await user.click(within(editor).getByRole('button', { name: 'Save' }));
    expect(screen.queryByTestId('virtual-fk-editor')).not.toBeInTheDocument();
    expect(within(previewRegion).queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('virtual-fk-row-vfk_claims_patients').className).not.toContain(
      'border-rose-300',
    );
  });

  it('removes an orphaned virtual foreign key in one click from the cascade preview alert and restores focus', async () => {
    const user = userEvent.setup();

    function OneClickRemoveHarness() {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'Patients',
            sample_percent: 10,
            root_predicate: null,
          },
        ],
        seed_ref: 'lower-env-seed-v1',
        lookup_mode: 'full',
        cycle_break_edges: [],
        virtual_foreign_keys: [
          {
            name: 'vfk_claims_patients',
            child_schema: 'dbo',
            child_table: 'BillingClaims',
            child_columns: ['patient_id'],
            parent_schema: 'dbo',
            parent_table: 'Patients',
            parent_columns: ['patient_id'],
          },
        ],
      });
      return (
        <main id="main-content" tabIndex={-1}>
          <SubsettingPanel
            tables={TABLES}
            catalogTables={CATALOG}
            subsetting={subsetting}
            editable={true}
            onChange={setSubsetting}
          />
        </main>
      );
    }

    render(<OneClickRemoveHarness />);

    const previewRegion = screen.getByRole('region', { name: 'Foreign-key cascade preview' });
    const removeChip = within(previewRegion).getByRole('button', {
      name: /remove virtual fk: dbo\.BillingClaims \(vfk_claims_patients\)/i,
    });
    await user.click(removeChip);

    expect(screen.queryByTestId('virtual-fk-row-vfk_claims_patients')).not.toBeInTheDocument();
    expect(within(previewRegion).queryByRole('alert')).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByLabelText('Target table')).toHaveFocus();
  });

  it('closes and resets vfkDraft when subsetting is toggled off and back on, and guards against out-of-bounds editingIndex on Save', async () => {
    const user = userEvent.setup();

    function ToggleAndStaleEditHarness({
      externalSubsetting,
    }: {
      externalSubsetting?: PolicySubsettingConfig | null;
    }) {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'Patients',
            sample_percent: 10,
            root_predicate: null,
          },
        ],
        seed_ref: 'lower-env-seed-v1',
        lookup_mode: 'full',
        cycle_break_edges: [],
        virtual_foreign_keys: [
          {
            name: 'vfk_encounters_patients',
            child_schema: 'dbo',
            child_table: 'Encounters',
            child_columns: ['patient_id'],
            parent_schema: 'dbo',
            parent_table: 'Patients',
            parent_columns: ['patient_id'],
          },
        ],
      });
      const active = externalSubsetting !== undefined ? externalSubsetting : subsetting;
      return (
        <SubsettingPanel
          tables={TABLES}
          catalogTables={CATALOG}
          subsetting={active}
          editable={true}
          onChange={setSubsetting}
        />
      );
    }

    const { rerender } = render(<ToggleAndStaleEditHarness />);

    // Open Edit on existing virtual FK, then toggle subsetting off and back on.
    await user.click(
      screen.getByRole('button', { name: 'Edit virtual FK vfk_encounters_patients' }),
    );
    expect(screen.getByTestId('virtual-fk-editor')).toBeInTheDocument();

    const toggle = screen.getByLabelText('Enable percentage subsetting');
    await user.click(toggle);
    expect(screen.queryByTestId('virtual-fk-editor')).not.toBeInTheDocument();

    await user.click(toggle);
    expect(screen.queryByTestId('virtual-fk-editor')).not.toBeInTheDocument();

    // Now test out-of-bounds editingIndex guard: open Edit on index 0, shrink virtual_foreign_keys externally, click Save.
    rerender(
      <ToggleAndStaleEditHarness
        externalSubsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Patients',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'lower-env-seed-v1',
          lookup_mode: 'full',
          cycle_break_edges: [],
          virtual_foreign_keys: [
            {
              name: 'vfk_encounters_patients',
              child_schema: 'dbo',
              child_table: 'Encounters',
              child_columns: ['patient_id'],
              parent_schema: 'dbo',
              parent_table: 'Patients',
              parent_columns: ['patient_id'],
            },
          ],
        }}
      />,
    );
    await user.click(
      screen.getByRole('button', { name: 'Edit virtual FK vfk_encounters_patients' }),
    );
    expect(screen.getByTestId('virtual-fk-editor')).toBeInTheDocument();

    // Externally clear virtual_foreign_keys while editor is open with editingIndex === 0.
    rerender(
      <ToggleAndStaleEditHarness
        externalSubsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Patients',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'lower-env-seed-v1',
          lookup_mode: 'full',
          cycle_break_edges: [],
          virtual_foreign_keys: [],
        }}
      />,
    );

    const editor = screen.getByTestId('virtual-fk-editor');
    await user.click(within(editor).getByRole('button', { name: 'Save' }));
    expect(within(editor).getByRole('alert')).toHaveTextContent(/no longer exists/i);
  });

  it('restores keyboard focus on Remove virtual FK, Remove column pair, and VFK editor Save/Cancel', async () => {
    const user = userEvent.setup();
    const bakCatalog: CatalogTable[] = [
      {
        id: 'c1',
        schema_name: 'dbo',
        table_name: 'customers',
        description: null,
        estimated_rows: 1000,
        estimated_bytes: 10000,
        primary_key: ['id'],
        foreign_keys: [],
        columns: [
          {
            id: 'col-c1-id',
            name: 'id',
            ordinal: 0,
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            is_primary_key: true,
          },
          {
            id: 'col-c1-tenant',
            name: 'tenant_id',
            ordinal: 1,
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            is_primary_key: false,
          },
        ],
      },
      {
        id: 'c2',
        schema_name: 'dbo',
        table_name: 'orders',
        description: null,
        estimated_rows: 3000,
        estimated_bytes: 30000,
        primary_key: ['id'],
        foreign_keys: [],
        columns: [
          {
            id: 'col-c2-id',
            name: 'id',
            ordinal: 0,
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            is_primary_key: true,
          },
          {
            id: 'col-c2-cust',
            name: 'customer_id',
            ordinal: 1,
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            is_primary_key: false,
          },
          {
            id: 'col-c2-tenant',
            name: 'tenant_id',
            ordinal: 2,
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            is_primary_key: false,
          },
        ],
      },
    ];
    const bakTables: PolicyTableRule[] = [
      {
        schema_name: 'dbo',
        table_name: 'customers',
        mode: 'de_identify',
        columns: [{ column: 'id', action: 'keep', classification: 'public' }],
        rows: [],
      },
      {
        schema_name: 'dbo',
        table_name: 'orders',
        mode: 'de_identify',
        columns: [{ column: 'id', action: 'keep', classification: 'public' }],
        rows: [],
      },
    ];

    function VfkFocusHarness() {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'customers',
            sample_percent: 10,
            root_predicate: null,
          },
        ],
        seed_ref: 'lower-env-seed-v1',
        lookup_mode: 'referenced_only',
        cycle_break_edges: [],
        virtual_foreign_keys: [
          {
            name: 'vfk_first',
            child_schema: 'dbo',
            child_table: 'orders',
            child_columns: ['customer_id'],
            parent_schema: 'dbo',
            parent_table: 'customers',
            parent_columns: ['id'],
          },
          {
            name: 'vfk_second',
            child_schema: 'dbo',
            child_table: 'orders',
            child_columns: ['tenant_id'],
            parent_schema: 'dbo',
            parent_table: 'customers',
            parent_columns: ['tenant_id'],
          },
        ],
      });
      return (
        <main id="main-content" tabIndex={-1}>
          <SubsettingPanel
            tables={bakTables}
            catalogTables={bakCatalog}
            subsetting={subsetting}
            editable={true}
            onChange={setSubsetting}
          />
        </main>
      );
    }

    render(<VfkFocusHarness />);

    // 1. Removing the first VFK moves focus to the surviving second VFK's remove button.
    const removeFirst = screen.getByRole('button', { name: 'Remove virtual FK vfk_first' });
    removeFirst.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Remove virtual FK vfk_second' })).toHaveFocus();

    // 2. Removing the last VFK moves focus to the Add virtual FK button, never document.body.
    await user.keyboard('{Enter}');
    const addVfkBtn = screen.getByRole('button', { name: /add virtual fk/i });
    expect(addVfkBtn).toHaveFocus();

    // 3. Inside the VFK editor, removing column pairs restores focus to surviving remove button,
    //    then to the + Column pair button when only 1 pair remains.
    await user.click(addVfkBtn);
    const editor = screen.getByTestId('virtual-fk-editor');
    const addPairBtn = within(editor).getByRole('button', { name: /column pair/i });
    await user.click(addPairBtn);
    await user.click(addPairBtn);

    const removePair2 = within(editor).getByRole('button', { name: 'Remove column pair 2' });
    removePair2.focus();
    await user.keyboard('{Enter}');
    expect(within(editor).getByRole('button', { name: 'Remove column pair 2' })).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(addPairBtn).toHaveFocus();

    // 4. Canceling the VFK editor restores focus to Add virtual FK.
    const cancelBtn = within(editor).getByRole('button', { name: 'Cancel' });
    cancelBtn.focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByTestId('virtual-fk-editor')).not.toBeInTheDocument();
    expect(addVfkBtn).toHaveFocus();

    // 5. Saving the VFK editor restores focus to Add virtual FK.
    await user.click(addVfkBtn);
    const saveEditor = screen.getByTestId('virtual-fk-editor');
    await user.type(
      within(saveEditor).getByRole('combobox', { name: 'Child column' }),
      'customer_id',
    );
    await user.type(within(saveEditor).getByRole('combobox', { name: 'Parent column' }), 'id');
    const saveBtn = within(saveEditor).getByRole('button', { name: 'Save' });
    saveBtn.focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByTestId('virtual-fk-editor')).not.toBeInTheDocument();
    expect(addVfkBtn).toHaveFocus();
  });

  it('renders server-side subset volume estimates, provenance pill, caveats, Unknown stats, and sortable Table view', async () => {
    const user = userEvent.setup();
    const policyId = '00000000-0000-4000-8008-000000000099';
    const estimateResponse: PolicySubsetEstimateResponse = {
      policy_id: policyId,
      snapshot_id: '00000000-0000-4000-8003-000000000001',
      provenance: 'run_calibrated',
      calibrated_run_id: '00000000-0000-4000-800c-000000000042',
      subsetting_enabled: true,
      wave_count: 2,
      tables_with_missing_stats: 1,
      total_source_rows: 4000,
      total_estimated_output_rows: 620,
      total_source_bytes: 40000,
      total_estimated_output_bytes: 6200,
      row_reduction_pct: 84.5,
      byte_reduction_pct: 84.5,
      caveats: [
        'Root predicate selectivity is not evaluated without reading source pages; root and downstream counts assume 100% predicate match before sampling.',
        'Catalog row/byte counts are missing for 1 table (dbo.AuditLogs); totals reflect partial coverage.',
      ],
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          table_ref: 'dbo.Patients',
          wave_index: 0,
          mode: 'de_identify',
          role: 'root',
          source_rows: 1000,
          estimated_output_rows: 100,
          source_bytes: 10000,
          estimated_output_bytes: 1000,
          row_retention_pct: 10.0,
          calibrated: false,
        },
        {
          schema_name: 'dbo',
          table_name: 'AuditLogs',
          table_ref: 'dbo.AuditLogs',
          wave_index: 0,
          mode: 'truncate',
          role: 'truncate',
          source_rows: null,
          estimated_output_rows: 0,
          source_bytes: null,
          estimated_output_bytes: 0,
          row_retention_pct: 0.0,
          calibrated: false,
        },
        {
          schema_name: 'dbo',
          table_name: 'Encounters',
          table_ref: 'dbo.Encounters',
          wave_index: 1,
          mode: 'de_identify',
          role: 'downstream',
          source_rows: 3000,
          estimated_output_rows: 520,
          source_bytes: 30000,
          estimated_output_bytes: 5200,
          row_retention_pct: 17.3,
          calibrated: true,
        },
      ],
    };

    server.use(
      http.post(`${API_BASE}/policies/${policyId}/subset-estimate`, () =>
        HttpResponse.json(estimateResponse),
      ),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={qc}>
        <SubsettingPanel
          policyId={policyId}
          snapshotId="00000000-0000-4000-8003-000000000001"
          tables={TABLES}
          catalogTables={CATALOG}
          subsetting={{
            targets: [
              {
                target_schema: 'dbo',
                target_table: 'Patients',
                sample_percent: 10,
                root_predicate: "region_code = 'US'",
              },
            ],
            seed_ref: 'lower-env-seed-v1',
            lookup_mode: 'full',
            cycle_break_edges: [],
          }}
          editable={true}
          onChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const preview = screen.getByTestId('fk-cascade-preview');

    // Wait for server estimate to populate provenance pill, volume strip, and caveats.
    await waitFor(() => {
      expect(screen.getByTestId('subset-estimate-provenance')).toHaveTextContent(
        'Calibrated from last run',
      );
    });

    const summaryStrip = screen.getByTestId('subset-volume-summary');
    expect(summaryStrip).toHaveTextContent('4,000 rows');
    expect(summaryStrip).toHaveTextContent('620 rows');
    expect(summaryStrip).toHaveTextContent('84.5%');

    const caveatsBanner = screen.getByTestId('subset-estimate-caveats');
    expect(caveatsBanner).toHaveTextContent(/Root predicate selectivity/i);
    expect(caveatsBanner).toHaveTextContent(/partial coverage/i);
    expect(caveatsBanner).not.toHaveAttribute('role', 'alert');

    // Waves view shows right-aligned source -> output counts and Unknown for missing stats.
    expect(preview).toHaveTextContent('1,000 → ~100 rows');
    expect(preview).toHaveTextContent('3,000 → ~520 rows');
    expect(preview).toHaveTextContent('Unknown → 0 rows');

    // Switch to Table view and verify sorting.
    const tableTab = within(preview).getByRole('button', { name: 'Table' });
    await user.click(tableTab);

    const table = within(preview).getByRole('table');
    const getRowOrder = () =>
      within(table)
        .getAllByRole('row')
        .slice(1)
        .map((r) => within(r).getAllByRole('cell')[0]?.textContent ?? '');

    // Default sort is Source rows descending: Encounters (3000), Patients (1000), AuditLogs (null last).
    expect(getRowOrder()).toEqual(['dbo.Encounters', 'dbo.Patients', 'dbo.AuditLogs']);

    // Click Est. output rows header once (desc), then again to flip to ascending.
    const estRowsBtn = within(table).getByRole('button', { name: /est\. output rows/i });
    await user.click(estRowsBtn);
    expect(getRowOrder()).toEqual(['dbo.Encounters', 'dbo.Patients', 'dbo.AuditLogs']);
    await user.click(estRowsBtn);
    expect(getRowOrder()).toEqual(['dbo.AuditLogs', 'dbo.Patients', 'dbo.Encounters']);

    // Click Source bytes header to sort descending (nulls last).
    await user.click(within(table).getByRole('button', { name: /source bytes/i }));
    expect(getRowOrder()).toEqual(['dbo.Encounters', 'dbo.Patients', 'dbo.AuditLogs']);
  });

  it('renders a Preserved badge and excludes preserve_destination tables from eligible subsetting targets', () => {
    const tablesWithPreserved: PolicyTableRule[] = TABLES.map((t) =>
      t.table_name === 'AuditLogs' ? { ...t, mode: 'preserve_destination' } : t,
    );
    const subsetting: PolicySubsettingConfig = {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'Patients',
          sample_percent: 10,
          root_predicate: null,
        },
      ],
      seed_ref: 'seed-preserve',
      lookup_mode: 'full',
      cycle_break_edges: [],
    };

    render(
      <SubsettingPanel
        tables={tablesWithPreserved}
        catalogTables={CATALOG}
        subsetting={subsetting}
        editable
        onChange={vi.fn()}
      />,
    );

    const targetSelect = screen.getByLabelText(/^target table$/i);
    expect(within(targetSelect).queryByRole('option', { name: 'dbo.AuditLogs' })).toBeNull();

    const preview = screen.getByTestId('fk-cascade-preview');
    expect(within(preview).getByText('Preserved')).toBeInTheDocument();
  });

  it('supports adding a related child target, shows union badges, and allows removing it', async () => {
    const user = userEvent.setup();

    function MultiTargetHarness() {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'Patients',
            sample_percent: 10,
            root_predicate: null,
          },
        ],
        seed_ref: 'multi-seed-v1',
        lookup_mode: 'full',
        cycle_break_edges: [],
      });
      return (
        <SubsettingPanel
          tables={TABLES}
          catalogTables={CATALOG}
          subsetting={subsetting}
          editable={true}
          onChange={setSubsetting}
        />
      );
    }

    render(<MultiTargetHarness />);

    expect(screen.getByTestId('policy-subsetting-panel')).toHaveTextContent('1 target · 2 waves');
    const addTargetBtn = screen.getByRole('button', { name: 'Add target table' });
    await user.click(addTargetBtn);

    // Second eligible table (dbo.Encounters) is added automatically and shows Union with dbo.Patients.
    expect(screen.getByTestId('policy-subsetting-panel')).toHaveTextContent('2 targets · 2 waves');
    const row1 = screen.getByTestId('subset-target-row-1');
    expect(within(row1).getByTestId('subset-target-union-badge-1')).toHaveTextContent(
      'Union with dbo.Patients',
    );
    const preview = screen.getByTestId('fk-cascade-preview');
    expect(preview).toHaveTextContent('Root (10%)');
    expect(preview).toHaveTextContent('Root + Downstream (Union)');

    // Remove the second target and verify we return to 1 target.
    await user.click(screen.getByRole('button', { name: 'Remove target dbo.Encounters' }));
    expect(screen.queryByTestId('subset-target-row-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('policy-subsetting-panel')).toHaveTextContent('1 target · 2 waves');
    expect(preview).toHaveTextContent('Downstream FK');
  });

  it('shows reserved LoadingStatus while initial subset estimate is pending', async () => {
    const policyId = '00000000-0000-4000-8008-000000000101';
    let resolveEstimate!: (res: Response) => void;
    const estimatePromise = new Promise<Response>((resolve) => {
      resolveEstimate = resolve;
    });

    server.use(
      http.post(`${API_BASE}/policies/${policyId}/subset-estimate`, () => estimatePromise),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={qc}>
        <SubsettingPanel
          policyId={policyId}
          snapshotId="00000000-0000-4000-8003-000000000001"
          tables={TABLES}
          catalogTables={CATALOG}
          subsetting={{
            targets: [
              {
                target_schema: 'dbo',
                target_table: 'Patients',
                sample_percent: 10,
                root_predicate: null,
              },
            ],
            seed_ref: 'lower-env-seed-v1',
            lookup_mode: 'full',
            cycle_break_edges: [],
          }}
          editable={true}
          onChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const loadingSlot = screen.getByTestId('subset-volume-loading');
    const status = within(loadingSlot).getByRole('status');
    expect(status).toHaveTextContent('Estimating subset volume…');
    expect(screen.queryByTestId('subset-volume-summary')).not.toBeInTheDocument();

    resolveEstimate(
      HttpResponse.json<PolicySubsetEstimateResponse>({
        policy_id: policyId,
        snapshot_id: '00000000-0000-4000-8003-000000000001',
        provenance: 'catalog_heuristic',
        calibrated_run_id: null,
        subsetting_enabled: true,
        wave_count: 2,
        tables_with_missing_stats: 0,
        total_source_rows: 4000,
        total_estimated_output_rows: 400,
        total_source_bytes: 40000,
        total_estimated_output_bytes: 4000,
        row_reduction_pct: 90.0,
        byte_reduction_pct: 90.0,
        caveats: [],
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            table_ref: 'dbo.Patients',
            wave_index: 0,
            mode: 'de_identify',
            role: 'root',
            source_rows: 1000,
            estimated_output_rows: 100,
            source_bytes: 10000,
            estimated_output_bytes: 1000,
            row_retention_pct: 10.0,
            calibrated: false,
          },
        ],
      }),
    );

    await waitFor(() => {
      expect(screen.getByTestId('subset-volume-summary')).toHaveTextContent('4,000 rows');
    });
    expect(screen.queryByTestId('subset-volume-loading')).not.toBeInTheDocument();
  });

  it('shows QueryErrorBanner with Retry recovery and unavailable cell markers when estimation fails', async () => {
    const user = userEvent.setup();
    const policyId = '00000000-0000-4000-8008-000000000102';
    let attempt = 0;

    server.use(
      http.post(`${API_BASE}/policies/${policyId}/subset-estimate`, () => {
        attempt += 1;
        if (attempt === 1) {
          return HttpResponse.json(
            {
              error: {
                code: 'internal_error',
                message: 'Estimation service timed out while scanning catalog statistics.',
              },
            },
            { status: 503 },
          );
        }
        return HttpResponse.json<PolicySubsetEstimateResponse>({
          policy_id: policyId,
          snapshot_id: '00000000-0000-4000-8003-000000000001',
          provenance: 'catalog_heuristic',
          calibrated_run_id: null,
          subsetting_enabled: true,
          wave_count: 2,
          tables_with_missing_stats: 1,
          total_source_rows: 4000,
          total_estimated_output_rows: 400,
          total_source_bytes: 40000,
          total_estimated_output_bytes: 4000,
          row_reduction_pct: 90.0,
          byte_reduction_pct: 90.0,
          caveats: [],
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              wave_index: 0,
              mode: 'de_identify',
              role: 'root',
              source_rows: 1000,
              estimated_output_rows: 100,
              source_bytes: 10000,
              estimated_output_bytes: 1000,
              row_retention_pct: 10.0,
              calibrated: false,
            },
            {
              schema_name: 'dbo',
              table_name: 'AuditLogs',
              table_ref: 'dbo.AuditLogs',
              wave_index: 0,
              mode: 'truncate',
              role: 'truncate',
              source_rows: null,
              estimated_output_rows: 0,
              source_bytes: null,
              estimated_output_bytes: 0,
              row_retention_pct: 0.0,
              calibrated: false,
            },
            {
              schema_name: 'dbo',
              table_name: 'Encounters',
              table_ref: 'dbo.Encounters',
              wave_index: 1,
              mode: 'de_identify',
              role: 'downstream',
              source_rows: 3000,
              estimated_output_rows: 300,
              source_bytes: 30000,
              estimated_output_bytes: 3000,
              row_retention_pct: 10.0,
              calibrated: false,
            },
          ],
        });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={qc}>
        <SubsettingPanel
          policyId={policyId}
          snapshotId="00000000-0000-4000-8003-000000000001"
          tables={TABLES}
          catalogTables={CATALOG}
          subsetting={{
            targets: [
              {
                target_schema: 'dbo',
                target_table: 'Patients',
                sample_percent: 10,
                root_predicate: null,
              },
            ],
            seed_ref: 'lower-env-seed-v1',
            lookup_mode: 'full',
            cycle_break_edges: [],
          }}
          editable={true}
          onChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const preview = screen.getByTestId('fk-cascade-preview');

    // Error banner renders with role="alert", while client-side FK wave topology stays visible.
    const errorBanner = await screen.findByTestId('subset-estimate-error');
    expect(errorBanner).toHaveAttribute('role', 'alert');
    expect(errorBanner).toHaveTextContent('Unable to estimate subset volume.');
    expect(errorBanner).toHaveTextContent(
      'Estimation service timed out while scanning catalog statistics.',
    );
    expect(preview).toHaveTextContent('dbo.Patients');
    expect(preview).toHaveTextContent('dbo.Encounters');

    // Switch to Table view: failed estimation shows "-" + sr-only "Estimate unavailable" instead of "Unknown".
    await user.click(within(preview).getByRole('button', { name: 'Table' }));
    const table = within(preview).getByRole('table');
    expect(table).not.toHaveTextContent('Unknown');
    expect(within(table).getAllByText('Estimate unavailable').length).toBeGreaterThan(0);
    expect(within(table).getAllByText('-').length).toBeGreaterThan(0);

    // Click Retry -> recovers and populates summary + explicit server null as "Unknown".
    const retryBtn = within(errorBanner).getByRole('button', { name: /retry/i });
    await user.click(retryBtn);

    await waitFor(() => {
      expect(screen.queryByTestId('subset-estimate-error')).not.toBeInTheDocument();
      expect(screen.getByTestId('subset-volume-summary')).toHaveTextContent('4,000 rows');
    });
    expect(attempt).toBe(2);
    expect(within(table).queryByText('Estimate unavailable')).not.toBeInTheDocument();
    expect(within(table).getAllByText('Unknown').length).toBeGreaterThan(0);
  });

  it('marks cached placeholder estimate as stale while a new estimate request is in flight', async () => {
    const policyId = '00000000-0000-4000-8008-000000000103';
    let requestCount = 0;
    let resolveSecond!: (res: Response) => void;
    const secondPromise = new Promise<Response>((resolve) => {
      resolveSecond = resolve;
    });

    const makeResponse = (outputRows: number): PolicySubsetEstimateResponse => ({
      policy_id: policyId,
      snapshot_id: '00000000-0000-4000-8003-000000000001',
      provenance: 'catalog_heuristic',
      calibrated_run_id: null,
      subsetting_enabled: true,
      wave_count: 2,
      tables_with_missing_stats: 0,
      total_source_rows: 4000,
      total_estimated_output_rows: outputRows,
      total_source_bytes: 40000,
      total_estimated_output_bytes: outputRows * 10,
      row_reduction_pct: ((4000 - outputRows) / 4000) * 100,
      byte_reduction_pct: ((4000 - outputRows) / 4000) * 100,
      caveats: [],
      tables: [],
    });

    server.use(
      http.post(`${API_BASE}/policies/${policyId}/subset-estimate`, () => {
        requestCount += 1;
        if (requestCount === 1) {
          return HttpResponse.json(makeResponse(400));
        }
        return secondPromise;
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const baseSubsetting: PolicySubsettingConfig = {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'Patients',
          sample_percent: 10,
          root_predicate: null,
        },
      ],
      seed_ref: 'lower-env-seed-v1',
      lookup_mode: 'full',
      cycle_break_edges: [],
    };

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <SubsettingPanel
          policyId={policyId}
          snapshotId="00000000-0000-4000-8003-000000000001"
          tables={TABLES}
          catalogTables={CATALOG}
          subsetting={baseSubsetting}
          editable={true}
          onChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('subset-volume-summary')).toHaveTextContent('400 rows');
    });

    // Update sample_percent to trigger a new debounced query while previous estimate stays visible.
    rerender(
      <QueryClientProvider client={qc}>
        <SubsettingPanel
          policyId={policyId}
          snapshotId="00000000-0000-4000-8003-000000000001"
          tables={TABLES}
          catalogTables={CATALOG}
          subsetting={{
            ...baseSubsetting,
            targets: baseSubsetting.targets.map((t, idx) =>
              idx === 0 ? { ...t, sample_percent: 25 } : t,
            ),
          }}
          editable={true}
          onChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      const summary = screen.getByTestId('subset-volume-summary');
      expect(summary).toHaveAttribute('data-stale', 'true');
      expect(summary).toHaveTextContent('Updating (previous estimate)…');
      expect(summary).toHaveTextContent('400 rows');
    });

    resolveSecond(HttpResponse.json(makeResponse(1000)));

    await waitFor(() => {
      const summary = screen.getByTestId('subset-volume-summary');
      expect(summary).not.toHaveAttribute('data-stale');
      expect(summary).not.toHaveTextContent('Updating (previous estimate)…');
      expect(summary).toHaveTextContent('1,000 rows');
    });
  });

  it('exposes scope="col" on all 8 headers and updates aria-sort on all 7 sortable columns', async () => {
    const user = userEvent.setup();

    render(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Patients',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'lower-env-seed-v1',
          lookup_mode: 'full',
          cycle_break_edges: [],
        }}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const preview = screen.getByTestId('fk-cascade-preview');
    await user.click(within(preview).getByRole('button', { name: 'Table' }));

    const table = within(preview).getByRole('table');
    const headers = within(table).getAllByRole('columnheader');
    expect(headers).toHaveLength(8);
    for (const th of headers) {
      expect(th).toHaveAttribute('scope', 'col');
    }

    const headerByName = (name: RegExp) => within(table).getByRole('columnheader', { name });

    // Role is non-sortable and omits aria-sort.
    expect(headerByName(/^Role$/)).not.toHaveAttribute('aria-sort');

    // Default sort is Source rows descending; all other 6 sortable columns expose aria-sort="none".
    expect(headerByName(/source rows/i)).toHaveAttribute('aria-sort', 'descending');
    expect(headerByName(/^Table$/i)).toHaveAttribute('aria-sort', 'none');
    expect(headerByName(/^Wave$/i)).toHaveAttribute('aria-sort', 'none');
    expect(headerByName(/est\. output rows/i)).toHaveAttribute('aria-sort', 'none');
    expect(headerByName(/retention/i)).toHaveAttribute('aria-sort', 'none');
    expect(headerByName(/source bytes/i)).toHaveAttribute('aria-sort', 'none');
    expect(headerByName(/est\. output bytes/i)).toHaveAttribute('aria-sort', 'none');

    // Clicking Est. output bytes sorts descending, then toggles to ascending on second click.
    const estBytesBtn = within(table).getByRole('button', { name: /est\. output bytes/i });
    await user.click(estBytesBtn);
    expect(headerByName(/est\. output bytes/i)).toHaveAttribute('aria-sort', 'descending');
    expect(headerByName(/source rows/i)).toHaveAttribute('aria-sort', 'none');

    await user.click(estBytesBtn);
    expect(headerByName(/est\. output bytes/i)).toHaveAttribute('aria-sort', 'ascending');

    // Clicking Table sorts ascending first, then toggles to descending.
    const tableSortBtn = within(table).getByRole('button', { name: /^Table$/i });
    await user.click(tableSortBtn);
    expect(headerByName(/^Table$/i)).toHaveAttribute('aria-sort', 'ascending');
    expect(headerByName(/est\. output bytes/i)).toHaveAttribute('aria-sort', 'none');

    await user.click(tableSortBtn);
    expect(headerByName(/^Table$/i)).toHaveAttribute('aria-sort', 'descending');
  });

  it('defers subset-estimate POST until snapshotReady is true and sends a single request with the resolved snapshot_id', async () => {
    const policyId = '00000000-0000-4000-8008-000000000098';
    const resolvedSnapshotId = '00000000-0000-4000-8003-000000000009';
    const capturedSnapshotIds: Array<string | null | undefined> = [];

    const estimateResponse: PolicySubsetEstimateResponse = {
      policy_id: policyId,
      snapshot_id: resolvedSnapshotId,
      provenance: 'catalog_heuristic',
      calibrated_run_id: null,
      subsetting_enabled: true,
      wave_count: 2,
      tables_with_missing_stats: 0,
      total_source_rows: 4000,
      total_estimated_output_rows: 400,
      total_source_bytes: 40000,
      total_estimated_output_bytes: 4000,
      row_reduction_pct: 90,
      byte_reduction_pct: 90,
      caveats: [],
      tables: [],
    };

    server.use(
      http.post(`${API_BASE}/policies/${policyId}/subset-estimate`, async ({ request }) => {
        const body = (await request.clone().json()) as { snapshot_id?: string | null };
        capturedSnapshotIds.push(body.snapshot_id);
        return HttpResponse.json(estimateResponse);
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const subsettingConfig: PolicySubsettingConfig = {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'Patients',
          sample_percent: 10,
          root_predicate: null,
        },
      ],
      seed_ref: 'lower-env-seed-v1',
      lookup_mode: 'full',
      cycle_break_edges: [],
    };

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <SubsettingPanel
          policyId={policyId}
          snapshotId={null}
          snapshotReady={false}
          tables={TABLES}
          catalogTables={CATALOG}
          subsetting={subsettingConfig}
          editable={true}
          onChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('fk-cascade-preview')).toBeInTheDocument();
    expect(capturedSnapshotIds).toHaveLength(0);

    // Transition snapshotReady false -> true simultaneously with snapshotId null -> resolvedSnapshotId.
    rerender(
      <QueryClientProvider client={qc}>
        <SubsettingPanel
          policyId={policyId}
          snapshotId={resolvedSnapshotId}
          snapshotReady={true}
          tables={TABLES}
          catalogTables={CATALOG}
          subsetting={subsettingConfig}
          editable={true}
          onChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('subset-volume-summary')).toBeInTheDocument();
    });
    expect(capturedSnapshotIds).toEqual([resolvedSnapshotId]);
  });

  it('switches to Graph view, renders physical and virtual FK edges, opens the Table Inspector, and preserves selection across estimate updates', async () => {
    const user = userEvent.setup();
    const policyId = '00000000-0000-4000-8008-000000000101';
    const graphCatalog: CatalogTable[] = [
      ...CATALOG,
      {
        id: 't4',
        schema_name: 'dbo',
        table_name: 'Payments',
        description: null,
        estimated_rows: 1500,
        estimated_bytes: 15000,
        primary_key: ['payment_id'],
        foreign_keys: [],
        columns: [],
      },
    ];
    const graphTables: PolicyTableRule[] = [
      ...TABLES,
      {
        schema_name: 'dbo',
        table_name: 'Payments',
        mode: 'de_identify',
        columns: [{ column: 'payment_id', action: 'keep', classification: 'public' }],
        rows: [],
      },
    ];

    let sampleResponseCount = 0;
    server.use(
      http.post(`${API_BASE}/policies/${policyId}/subset-estimate`, () => {
        sampleResponseCount += 1;
        const factor = sampleResponseCount === 1 ? 1 : 2;
        const response: PolicySubsetEstimateResponse = {
          policy_id: policyId,
          snapshot_id: '00000000-0000-4000-8003-000000000001',
          provenance: 'run_calibrated',
          calibrated_run_id: '00000000-0000-4000-800c-000000000042',
          subsetting_enabled: true,
          wave_count: 3,
          tables_with_missing_stats: 0,
          total_source_rows: 55500,
          total_estimated_output_rows: 550 * factor,
          total_source_bytes: 555000,
          total_estimated_output_bytes: 5500 * factor,
          row_reduction_pct: 99.0,
          byte_reduction_pct: 99.0,
          caveats: [],
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              wave_index: 0,
              mode: 'de_identify',
              role: 'root',
              source_rows: 1000,
              estimated_output_rows: 100 * factor,
              source_bytes: 10000,
              estimated_output_bytes: 1000 * factor,
              row_retention_pct: 10.0 * factor,
              calibrated: true,
            },
            {
              schema_name: 'dbo',
              table_name: 'Encounters',
              table_ref: 'dbo.Encounters',
              wave_index: 1,
              mode: 'de_identify',
              role: 'downstream',
              source_rows: 3000,
              estimated_output_rows: 300 * factor,
              source_bytes: 30000,
              estimated_output_bytes: 3000 * factor,
              row_retention_pct: 10.0 * factor,
              calibrated: true,
            },
            {
              schema_name: 'dbo',
              table_name: 'Payments',
              table_ref: 'dbo.Payments',
              wave_index: 2,
              mode: 'de_identify',
              role: 'downstream',
              source_rows: 1500,
              estimated_output_rows: 150 * factor,
              source_bytes: 15000,
              estimated_output_bytes: 1500 * factor,
              row_retention_pct: 10.0 * factor,
              calibrated: true,
            },
            {
              schema_name: 'dbo',
              table_name: 'AuditLogs',
              table_ref: 'dbo.AuditLogs',
              wave_index: 0,
              mode: 'truncate',
              role: 'truncate',
              source_rows: 50000,
              estimated_output_rows: 0,
              source_bytes: 500000,
              estimated_output_bytes: 0,
              row_retention_pct: 0.0,
              calibrated: false,
            },
          ],
        };
        return HttpResponse.json(response);
      }),
    );

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const baseSubsetting: PolicySubsettingConfig = {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'Patients',
          sample_percent: 10,
          root_predicate: null,
        },
      ],
      seed_ref: 'seed-graph',
      lookup_mode: 'full',
      cycle_break_edges: [],
      virtual_foreign_keys: [
        {
          name: 'vfk_payments_encounters',
          child_schema: 'dbo',
          child_table: 'Payments',
          child_columns: ['encounter_id'],
          parent_schema: 'dbo',
          parent_table: 'Encounters',
          parent_columns: ['encounter_id'],
        },
      ],
    };

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <SubsettingPanel
          policyId={policyId}
          snapshotId="00000000-0000-4000-8003-000000000001"
          tables={graphTables}
          catalogTables={graphCatalog}
          subsetting={baseSubsetting}
          editable={true}
          onChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const preview = screen.getByTestId('fk-cascade-preview');
    await waitFor(() => {
      expect(screen.getByTestId('subset-volume-summary')).toBeInTheDocument();
    });

    const graphBtn = within(preview).getByRole('button', { name: 'Graph' });
    await user.click(graphBtn);
    expect(graphBtn).toHaveAttribute('aria-pressed', 'true');

    const graph = within(preview).getByTestId('subset-dag-graph');
    const edges = within(graph).getAllByTestId('subset-dag-edge');
    expect(edges.some((e) => e.getAttribute('data-edge-origin') === 'physical')).toBe(true);
    expect(edges.some((e) => e.getAttribute('data-edge-origin') === 'virtual')).toBe(true);

    // Click dbo.Encounters node and verify inspector displays role, wave, FKs, and volume metrics.
    const encountersNode = within(graph).getByTestId('subset-graph-node-dbo.Encounters');
    await user.click(encountersNode);
    expect(encountersNode).toHaveAttribute('aria-pressed', 'true');

    const inspector = within(graph).getByTestId('subset-table-inspector');
    expect(inspector).toHaveTextContent('dbo.Encounters');
    expect(inspector).toHaveTextContent('Wave 2');
    expect(inspector).toHaveTextContent('Downstream FK');
    expect(inspector).toHaveTextContent('3,000 → ~300 rows');
    expect(inspector).toHaveTextContent('10.0% retention');
    expect(inspector).toHaveTextContent('dbo.Patients');
    expect(inspector).toHaveTextContent('dbo.Payments');
    expect(inspector).toHaveTextContent('Virtual');

    // Trigger an estimate update by changing sample_percent and verify Graph view + node selection persist.
    rerender(
      <QueryClientProvider client={qc}>
        <SubsettingPanel
          policyId={policyId}
          snapshotId="00000000-0000-4000-8003-000000000001"
          tables={graphTables}
          catalogTables={graphCatalog}
          subsetting={{
            ...baseSubsetting,
            targets: [{ ...baseSubsetting.targets[0]!, sample_percent: 20 }],
          }}
          editable={true}
          onChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(within(graph).getByTestId('subset-table-inspector')).toHaveTextContent(
        '3,000 → ~600 rows',
      );
    });
    expect(within(preview).getByRole('button', { name: 'Graph' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(graph).getByTestId('subset-graph-node-dbo.Encounters')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('filters Graph nodes and Table rows via role summary chips and table search, and supports zoom and keyboard navigation', async () => {
    const user = userEvent.setup();
    render(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Patients',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'seed-filter',
          lookup_mode: 'full',
          cycle_break_edges: [],
        }}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const preview = screen.getByTestId('fk-cascade-preview');
    await user.click(within(preview).getByRole('button', { name: 'Graph' }));

    // All 6 role summary filter chips plus All are rendered.
    const filterGroup = within(preview).getByRole('group', { name: 'Filter tables by role' });
    expect(within(filterGroup).getByRole('button', { name: 'All (3)' })).toBeInTheDocument();
    expect(within(filterGroup).getByRole('button', { name: 'Root (1)' })).toBeInTheDocument();
    expect(
      within(filterGroup).getByRole('button', { name: 'Downstream FK (1)' }),
    ).toBeInTheDocument();
    expect(within(filterGroup).getByRole('button', { name: 'Lookup (0)' })).toBeInTheDocument();
    expect(within(filterGroup).getByRole('button', { name: 'Full copy (0)' })).toBeInTheDocument();
    expect(within(filterGroup).getByRole('button', { name: 'Truncate (1)' })).toBeInTheDocument();
    expect(within(filterGroup).getByRole('button', { name: 'Preserved (0)' })).toBeInTheDocument();

    // Filter to Truncate (1): AuditLogs stays bright, Patients & Encounters dim via opaque tokens.
    await user.click(within(filterGroup).getByRole('button', { name: 'Truncate (1)' }));
    const activeAuditNode = within(preview).getByTestId('subset-graph-node-dbo.AuditLogs');
    expect(activeAuditNode).not.toHaveAttribute('data-dimmed');
    expect(activeAuditNode).toHaveClass('bg-white');
    expect(activeAuditNode).not.toHaveClass('opacity-45', 'border-dashed');

    const dimmedPatientsNode = within(preview).getByTestId('subset-graph-node-dbo.Patients');
    expect(dimmedPatientsNode).toHaveAttribute('data-dimmed', 'true');
    expect(dimmedPatientsNode).toBeEnabled();
    expect(dimmedPatientsNode).toHaveClass('bg-slate-100', 'border-dashed');
    expect(dimmedPatientsNode).not.toHaveClass('opacity-45');
    dimmedPatientsNode.focus();
    expect(dimmedPatientsNode).toHaveFocus();

    // Selecting a dimmed node preserves selection border and title styling precedence.
    await user.click(dimmedPatientsNode);
    expect(dimmedPatientsNode).toHaveAttribute('data-dimmed', 'true');
    expect(dimmedPatientsNode).toHaveAttribute('aria-pressed', 'true');
    expect(dimmedPatientsNode).toHaveClass('bg-slate-100', 'border-2', 'border-indigo-600');
    expect(dimmedPatientsNode).not.toHaveClass('opacity-45', 'border-dashed');
    expect(within(dimmedPatientsNode).getByText('dbo.Patients')).toHaveClass('text-indigo-800');

    // Switching to Table view preserves the active Truncate role filter.
    await user.click(within(preview).getByRole('button', { name: 'Table' }));
    const table = within(preview).getByRole('table');
    const bodyRows = within(table).getAllByRole('row').slice(1);
    expect(bodyRows).toHaveLength(1);
    expect(bodyRows[0]).toHaveTextContent('dbo.AuditLogs');

    // Clear filter and switch back to Graph view to test search + Enter selection, zoom, and keyboard navigation.
    await user.click(within(filterGroup).getByRole('button', { name: 'All (3)' }));
    await user.click(within(preview).getByRole('button', { name: 'Graph' }));

    const searchInput = within(preview).getByRole('searchbox', { name: 'Find table' });
    await user.type(searchInput, 'Encounters{Enter}');
    expect(within(preview).getByTestId('subset-table-inspector')).toHaveTextContent(
      'dbo.Encounters',
    );

    // Zoom controls update zoom percentage and Fit to view resets.
    expect(preview).toHaveTextContent('100%');
    await user.click(within(preview).getByRole('button', { name: 'Zoom in' }));
    expect(preview).toHaveTextContent('115%');
    await user.click(within(preview).getByRole('button', { name: 'Zoom out' }));
    expect(preview).toHaveTextContent('100%');
    await user.click(within(preview).getByRole('button', { name: 'Fit to view' }));
    expect(preview).toHaveTextContent('100%');

    // Keyboard arrow navigation moves focus across graph nodes.
    const auditNode = within(preview).getByTestId('subset-graph-node-dbo.AuditLogs');
    auditNode.focus();
    expect(auditNode).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(within(preview).getByTestId('subset-graph-node-dbo.Patients')).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(within(preview).getByTestId('subset-graph-node-dbo.Encounters')).toHaveFocus();
  });

  it('renders cyclic subgraph with red cycle edges in Graph view and allows breaking a physical edge in one click', async () => {
    const user = userEvent.setup();
    const cyclicCatalog: CatalogTable[] = [
      {
        id: 'c1',
        schema_name: 'dbo',
        table_name: 'Orders',
        description: null,
        estimated_rows: 1000,
        estimated_bytes: 10000,
        primary_key: ['order_id'],
        foreign_keys: [
          {
            constraint_name: 'FK_Orders_Invoices',
            columns: ['invoice_id'],
            referenced_schema: 'dbo',
            referenced_table: 'Invoices',
            referenced_columns: ['invoice_id'],
          },
        ],
        columns: [],
      },
      {
        id: 'c2',
        schema_name: 'dbo',
        table_name: 'Invoices',
        description: null,
        estimated_rows: 1000,
        estimated_bytes: 10000,
        primary_key: ['invoice_id'],
        foreign_keys: [
          {
            constraint_name: 'FK_Invoices_Orders',
            columns: ['order_id'],
            referenced_schema: 'dbo',
            referenced_table: 'Orders',
            referenced_columns: ['order_id'],
          },
        ],
        columns: [],
      },
    ];
    const cyclicTables: PolicyTableRule[] = [
      {
        schema_name: 'dbo',
        table_name: 'Orders',
        mode: 'de_identify',
        columns: [{ column: 'order_id', action: 'keep', classification: 'public' }],
        rows: [],
      },
      {
        schema_name: 'dbo',
        table_name: 'Invoices',
        mode: 'de_identify',
        columns: [{ column: 'invoice_id', action: 'keep', classification: 'public' }],
        rows: [],
      },
    ];

    function CyclicGraphHarness() {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'Orders',
            sample_percent: 10,
            root_predicate: null,
          },
        ],
        seed_ref: 'seed-cycle-graph',
        lookup_mode: 'full',
        cycle_break_edges: [],
      });
      return (
        <SubsettingPanel
          tables={cyclicTables}
          catalogTables={cyclicCatalog}
          subsetting={subsetting}
          editable={true}
          onChange={setSubsetting}
        />
      );
    }

    render(<CyclicGraphHarness />);
    const preview = screen.getByTestId('fk-cascade-preview');

    // Graph view opens automatically when a cycle exists without requiring a click on Graph.
    const graphBtn = within(preview).getByRole('button', { name: 'Graph' });
    const wavesBtn = within(preview).getByRole('button', { name: 'Waves' });
    const tableBtn = within(preview).getByRole('button', { name: 'Table' });
    expect(graphBtn).toHaveAttribute('aria-pressed', 'true');
    expect(wavesBtn).not.toBeDisabled();
    expect(wavesBtn).toHaveAttribute('aria-disabled', 'true');
    expect(tableBtn).not.toBeDisabled();
    expect(tableBtn).toHaveAttribute('aria-disabled', 'true');
    expect(wavesBtn).toHaveAccessibleDescription(
      'Resolve the foreign-key cycle to view execution waves and table estimates.',
    );
    expect(tableBtn).toHaveAccessibleDescription(
      'Resolve the foreign-key cycle to view execution waves and table estimates.',
    );

    // Focus opens the portaled tooltip, Escape closes it without moving focus, and activation is blocked.
    for (const blockedBtn of [wavesBtn, tableBtn]) {
      act(() => {
        blockedBtn.focus();
      });
      expect(blockedBtn).toHaveFocus();
      expect(screen.getByRole('tooltip')).toHaveTextContent(
        'Resolve the foreign-key cycle to view execution waves and table estimates.',
      );
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
      expect(blockedBtn).toHaveFocus();
      await user.keyboard('{Enter}');
      await user.keyboard(' ');
      await user.click(blockedBtn);
      expect(graphBtn).toHaveAttribute('aria-pressed', 'true');
      expect(blockedBtn).toHaveAttribute('aria-pressed', 'false');
      await user.unhover(blockedBtn);
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    }

    // Top alert banner does not repeat cycle-break pill buttons.
    expect(within(preview).queryByRole('button', { name: /break edge:/i })).not.toBeInTheDocument();

    const graph = within(preview).getByTestId('subset-dag-graph');
    expect(within(graph).getByTestId('subset-graph-node-dbo.Orders')).toBeInTheDocument();
    expect(within(graph).getByTestId('subset-graph-node-dbo.Invoices')).toBeInTheDocument();
    expect(within(graph).getAllByTestId('subset-cycle-edge-path')).toHaveLength(2);

    // Click a cycle edge pill on the diagram to focus it in the Cycle Inspector, then break it.
    await user.click(within(graph).getByRole('button', { name: 'FK_Orders_Invoices' }));
    const inspector = within(graph).getByTestId('subset-table-inspector');
    expect(inspector).toHaveTextContent('Selected cycle edge');
    await user.click(
      within(inspector).getByRole('button', {
        name: /Break physical edge \(FK_Orders_Invoices\)/i,
      }),
    );

    // Cycle is now resolved and the default valid Waves view is restored.
    expect(within(preview).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(preview).getByText('2 execution waves')).toBeInTheDocument();
    expect(within(preview).getByRole('button', { name: 'Waves' })).toBeEnabled();
    expect(within(preview).getByRole('button', { name: 'Waves' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(preview).getByRole('button', { name: 'Table' })).toBeEnabled();
  });

  it('remembers the user valid-state viewMode (Table or Graph) across a cycle and restores it when resolved', async () => {
    const user = userEvent.setup();
    const cyclicCatalog: CatalogTable[] = [
      {
        id: 'c1',
        schema_name: 'dbo',
        table_name: 'Orders',
        description: null,
        estimated_rows: 1000,
        estimated_bytes: 10000,
        primary_key: ['order_id'],
        foreign_keys: [
          {
            constraint_name: 'FK_Orders_Invoices',
            columns: ['invoice_id'],
            referenced_schema: 'dbo',
            referenced_table: 'Invoices',
            referenced_columns: ['invoice_id'],
          },
        ],
        columns: [],
      },
      {
        id: 'c2',
        schema_name: 'dbo',
        table_name: 'Invoices',
        description: null,
        estimated_rows: 1000,
        estimated_bytes: 10000,
        primary_key: ['invoice_id'],
        foreign_keys: [
          {
            constraint_name: 'FK_Invoices_Orders',
            columns: ['order_id'],
            referenced_schema: 'dbo',
            referenced_table: 'Orders',
            referenced_columns: ['order_id'],
          },
        ],
        columns: [],
      },
    ];
    const cyclicTables: PolicyTableRule[] = [
      {
        schema_name: 'dbo',
        table_name: 'Orders',
        mode: 'de_identify',
        columns: [{ column: 'order_id', action: 'keep', classification: 'public' }],
        rows: [],
      },
      {
        schema_name: 'dbo',
        table_name: 'Invoices',
        mode: 'de_identify',
        columns: [{ column: 'invoice_id', action: 'keep', classification: 'public' }],
        rows: [],
      },
    ];

    function ViewRestoreHarness() {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'Orders',
            sample_percent: 10,
            root_predicate: null,
          },
        ],
        seed_ref: 'seed-view-restore',
        lookup_mode: 'full',
        cycle_break_edges: [
          {
            from_schema: 'dbo',
            from_table: 'Orders',
            constraint_name: 'FK_Orders_Invoices',
          },
        ],
      });
      return (
        <SubsettingPanel
          tables={cyclicTables}
          catalogTables={cyclicCatalog}
          subsetting={subsetting}
          editable={true}
          onChange={setSubsetting}
        />
      );
    }

    render(<ViewRestoreHarness />);
    const preview = screen.getByTestId('fk-cascade-preview');
    const viewSwitcher = within(preview).getByRole('group', { name: 'Cascade preview view' });

    // Switch to Table view while valid.
    await user.click(within(viewSwitcher).getByRole('button', { name: 'Table' }));
    expect(within(viewSwitcher).getByRole('button', { name: 'Table' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(preview).getByRole('table')).toBeInTheDocument();

    // Remove the cycle-breaking edge chip to reintroduce the cycle -> auto-switches to Graph.
    await user.click(
      screen.getByRole('button', { name: 'Remove cycle-breaking edge FK_Orders_Invoices' }),
    );
    expect(within(preview).getByTestId('subset-dag-graph')).toBeInTheDocument();
    expect(within(viewSwitcher).getByRole('button', { name: 'Graph' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const disabledTableBtn = within(viewSwitcher).getByRole('button', { name: 'Table' });
    const disabledWavesBtn = within(viewSwitcher).getByRole('button', { name: 'Waves' });
    expect(disabledTableBtn).not.toBeDisabled();
    expect(disabledTableBtn).toHaveAttribute('aria-disabled', 'true');
    expect(disabledWavesBtn).not.toBeDisabled();
    expect(disabledWavesBtn).toHaveAttribute('aria-disabled', 'true');

    // Clicking the already-active Graph button during a cycle does not clobber the remembered Table view.
    await user.click(within(viewSwitcher).getByRole('button', { name: 'Graph' }));

    // Break the cycle from the Cycle Inspector -> restores Table view automatically.
    const inspector = within(preview).getByTestId('subset-table-inspector');
    await user.click(
      within(inspector).getByRole('button', {
        name: /Break physical edge \(FK_Orders_Invoices\)/i,
      }),
    );
    expect(within(viewSwitcher).getByRole('button', { name: 'Table' })).toBeEnabled();
    expect(within(viewSwitcher).getByRole('button', { name: 'Table' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(preview).getByRole('table')).toBeInTheDocument();

    // Switch to Graph view while valid, reintroduce cycle, resolve -> remains in Graph view.
    await user.click(within(viewSwitcher).getByRole('button', { name: 'Graph' }));
    expect(within(preview).getByTestId('subset-dag-graph')).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: 'Remove cycle-breaking edge FK_Orders_Invoices' }),
    );
    const inspector2 = within(preview).getByTestId('subset-table-inspector');
    await user.click(
      within(inspector2).getByRole('button', {
        name: /Break physical edge \(FK_Orders_Invoices\)/i,
      }),
    );
    expect(within(viewSwitcher).getByRole('button', { name: 'Graph' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(preview).getByTestId('subset-dag-graph')).toBeInTheDocument();
  });

  it('renders Clear table search with >= 24px target classes and restores focus on pointer and keyboard activation', async () => {
    const user = userEvent.setup();
    render(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Patients',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'seed-search-clear',
          lookup_mode: 'full',
          cycle_break_edges: [],
        }}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const preview = screen.getByTestId('fk-cascade-preview');
    const searchInput = within(preview).getByRole('searchbox', { name: 'Find table' });
    expect(
      within(preview).queryByRole('button', { name: 'Clear table search' }),
    ).not.toBeInTheDocument();

    // Pointer activation
    await user.type(searchInput, 'Patients');
    const clearButtonPointer = within(preview).getByRole('button', { name: 'Clear table search' });
    expect(clearButtonPointer).toHaveClass('min-h-8', 'min-w-8');
    await user.click(clearButtonPointer);
    expect(searchInput).toHaveValue('');
    expect(searchInput).toHaveFocus();

    // Keyboard Enter activation
    await user.type(searchInput, 'Encounters');
    const clearButtonEnter = within(preview).getByRole('button', { name: 'Clear table search' });
    clearButtonEnter.focus();
    expect(clearButtonEnter).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(searchInput).toHaveValue('');
    expect(searchInput).toHaveFocus();

    // Keyboard Space activation
    await user.type(searchInput, 'AuditLogs');
    const clearButtonSpace = within(preview).getByRole('button', { name: 'Clear table search' });
    clearButtonSpace.focus();
    expect(clearButtonSpace).toHaveFocus();
    await user.keyboard(' ');
    expect(searchInput).toHaveValue('');
    expect(searchInput).toHaveFocus();
  });

  it('restores focus to Find table when Waves empty-state Clear filters is activated via pointer or keyboard', async () => {
    const user = userEvent.setup();
    render(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Patients',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'seed-waves-clear',
          lookup_mode: 'full',
          cycle_break_edges: [],
        }}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const preview = screen.getByTestId('fk-cascade-preview');
    const filterGroup = within(preview).getByRole('group', { name: 'Filter tables by role' });
    const searchInput = within(preview).getByRole('searchbox', { name: 'Find table' });

    // Pointer activation from non-matching role + search filter
    await user.click(within(filterGroup).getByRole('button', { name: 'Truncate (1)' }));
    await user.type(searchInput, 'no-such-table');
    const clearFiltersPointer = await within(preview).findByRole('button', {
      name: 'Clear filters',
    });
    expect(clearFiltersPointer).toHaveClass('min-h-6');
    await user.click(clearFiltersPointer);
    expect(searchInput).toHaveValue('');
    expect(within(filterGroup).getByRole('button', { name: 'All (3)' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(searchInput).toHaveFocus();

    // Keyboard Enter activation (wait past 150ms search debounce)
    await user.type(searchInput, 'missing-enter');
    const clearFiltersEnter = await within(preview).findByRole('button', {
      name: 'Clear filters',
    });
    clearFiltersEnter.focus();
    expect(clearFiltersEnter).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(searchInput).toHaveValue('');
    expect(searchInput).toHaveFocus();

    // Keyboard Space activation
    await user.click(within(filterGroup).getByRole('button', { name: 'Truncate (1)' }));
    await user.type(searchInput, 'missing-space');
    const clearFiltersSpace = await within(preview).findByRole('button', {
      name: 'Clear filters',
    });
    clearFiltersSpace.focus();
    expect(clearFiltersSpace).toHaveFocus();
    await user.keyboard(' ');
    expect(within(filterGroup).getByRole('button', { name: 'All (3)' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(searchInput).toHaveFocus();
  });

  it('bounds rendered DOM nodes in Waves view, Table view, and a 20-target editor on a 500-table schema', async () => {
    const user = userEvent.setup();
    const tableCount = 500;
    const targetCount = 20;

    const largeTables: PolicyTableRule[] = [];
    const largeCatalog: CatalogTable[] = [];
    for (let i = 0; i < tableCount; i += 1) {
      const tableName = `Table_${String(i).padStart(4, '0')}`;
      const hasParent = i >= targetCount;
      const parentName = `Table_${String(i % targetCount).padStart(4, '0')}`;
      largeTables.push({
        schema_name: 'dbo',
        table_name: tableName,
        mode: 'de_identify',
        columns: [{ column: 'id', action: 'keep', classification: 'public' }],
        rows: [],
      });
      largeCatalog.push({
        id: `cat-${i}`,
        schema_name: 'dbo',
        table_name: tableName,
        description: null,
        estimated_rows: 1000 + i * 10,
        estimated_bytes: (1000 + i * 10) * 64,
        primary_key: ['id'],
        foreign_keys: hasParent
          ? [
              {
                constraint_name: `FK_${tableName}_${parentName}`,
                columns: ['parent_id'],
                referenced_schema: 'dbo',
                referenced_table: parentName,
                referenced_columns: ['id'],
              },
            ]
          : [],
        columns: [],
      });
    }

    const onChange = vi.fn();
    const largeSubsetting: PolicySubsettingConfig = {
      targets: Array.from({ length: targetCount }, (_, i) => ({
        target_schema: 'dbo',
        target_table: `Table_${String(i).padStart(4, '0')}`,
        sample_percent: 10,
        root_predicate: null,
      })),
      seed_ref: 'large-schema-seed-v1',
      lookup_mode: 'full',
      cycle_break_edges: [],
      virtual_foreign_keys: [],
    };

    render(
      <SubsettingPanel
        tables={largeTables}
        catalogTables={largeCatalog}
        subsetting={largeSubsetting}
        editable={true}
        onChange={onChange}
      />,
    );

    // Waves view virtualizes flattened wave headers + steps rather than mounting all 500 rows.
    const wavesList = screen.getByTestId('subset-waves-list');
    const renderedWaveItems = wavesList.querySelectorAll('li');
    expect(renderedWaveItems.length).toBeGreaterThan(0);
    expect(renderedWaveItems.length).toBeLessThan(60);

    // 20-target editor lazily mounts only the active option per unfocused row (20 total vs 10,000).
    const targetsSection = screen.getByTestId('subset-targets-section');
    expect(targetsSection.querySelectorAll('option')).toHaveLength(targetCount);

    // Focusing the first target <Select> populates all 500 eligible options and allows selection.
    const firstRow = screen.getByTestId('subset-target-row-0');
    const firstSelect = within(firstRow).getByRole('combobox', { name: 'Target table' });
    fireEvent.focus(firstSelect);
    expect(firstSelect.querySelectorAll('option')).toHaveLength(tableCount);

    fireEvent.change(firstSelect, { target: { value: 'dbo.Table_0499' } });
    expect(onChange).toHaveBeenCalledTimes(1);
    const updatedConfig = onChange.mock.calls[0]![0] as PolicySubsettingConfig;
    expect(updatedConfig.targets[0]?.target_table).toBe('Table_0499');

    // Blurring collapses the option list back down to O(M).
    fireEvent.blur(firstSelect);
    expect(targetsSection.querySelectorAll('option')).toHaveLength(targetCount);

    // Table view virtualizes <tbody> rows while preserving semantic <table>, 8 <th scope="col">,
    // and accurate aria-rowcount / aria-rowindex metadata across unmounted rows.
    const preview = screen.getByTestId('fk-cascade-preview');
    await user.click(within(preview).getByRole('button', { name: 'Table' }));
    const table = within(preview).getByRole('table', { name: 'Subset volume' });
    expect(table).toHaveAttribute('aria-rowcount', String(tableCount + 1));
    expect(table.querySelector('thead tr')).toHaveAttribute('aria-rowindex', '1');
    expect(within(table).getAllByRole('columnheader')).toHaveLength(8);
    const renderedBodyRows = table.querySelectorAll('tbody tr:not([aria-hidden="true"])');
    expect(renderedBodyRows.length).toBeGreaterThan(0);
    expect(renderedBodyRows.length).toBeLessThan(60);
    renderedBodyRows.forEach((row, index) => {
      expect(row).toHaveAttribute('aria-rowindex', String(index + 2));
    });
    const spacerRows = table.querySelectorAll('tbody tr[aria-hidden="true"]');
    expect(spacerRows.length).toBeGreaterThan(0);
    spacerRows.forEach((spacer) => {
      expect(spacer).not.toHaveAttribute('aria-rowindex');
    });
  });

  it('preserves invalid target option and field error on initial render when lazy select mode is active', () => {
    const tables: PolicyTableRule[] = Array.from({ length: 60 }, (_, i) => ({
      schema_name: 'dbo',
      table_name: `Table_${String(i).padStart(3, '0')}`,
      mode: i === 0 ? 'truncate' : i === 1 ? 'preserve_destination' : 'de_identify',
      columns: [{ column: 'id', action: 'keep', classification: 'public' }],
      rows: [],
    }));
    const catalogTables: CatalogTable[] = tables.map((t, i) => ({
      id: `cat-${i}`,
      schema_name: t.schema_name,
      table_name: t.table_name,
      description: null,
      estimated_rows: 100,
      estimated_bytes: 1000,
      primary_key: ['id'],
      foreign_keys: [],
      columns: [],
    }));

    render(
      <SubsettingPanel
        tables={tables}
        catalogTables={catalogTables}
        subsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Table_000',
              sample_percent: 10,
              root_predicate: null,
            },
            {
              target_schema: 'dbo',
              target_table: 'Table_001',
              sample_percent: 10,
              root_predicate: null,
            },
            {
              target_schema: 'dbo',
              target_table: 'DeletedTable',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'invalid-lazy-seed',
          lookup_mode: 'full',
          cycle_break_edges: [],
        }}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const row0 = screen.getByTestId('subset-target-row-0');
    const select0 = within(row0).getByRole('combobox', { name: 'Target table' });
    expect(select0).toHaveAttribute('aria-invalid', 'true');
    expect(select0.querySelector('option[disabled]')).toHaveTextContent(
      'dbo.Table_000 (invalid — truncated)',
    );
    expect(within(row0).getByRole('alert')).toHaveTextContent(
      'Selected table is no longer eligible. Choose another table.',
    );

    const row1 = screen.getByTestId('subset-target-row-1');
    const select1 = within(row1).getByRole('combobox', { name: 'Target table' });
    expect(select1.querySelector('option[disabled]')).toHaveTextContent(
      'dbo.Table_001 (invalid — preserved)',
    );

    const row2 = screen.getByTestId('subset-target-row-2');
    const select2 = within(row2).getByRole('combobox', { name: 'Target table' });
    expect(select2.querySelector('option[disabled]')).toHaveTextContent(
      'dbo.DeletedTable (invalid — removed)',
    );
  });

  it('debounces Waves and Table search filtering by 150ms, flushes immediately on clear, and keeps Graph Enter selection immediate', () => {
    vi.useFakeTimers();
    try {
      render(
        <SubsettingPanel
          tables={TABLES}
          catalogTables={CATALOG}
          subsetting={{
            targets: [
              {
                target_schema: 'dbo',
                target_table: 'Patients',
                sample_percent: 10,
                root_predicate: null,
              },
            ],
            seed_ref: 'debounce-seed',
            lookup_mode: 'full',
            cycle_break_edges: [],
          }}
          editable={true}
          onChange={vi.fn()}
        />,
      );

      const preview = screen.getByTestId('fk-cascade-preview');
      const searchInput = within(preview).getByRole('searchbox', { name: 'Find table' });

      // Typing in Waves view does not filter synchronously before 150ms.
      fireEvent.change(searchInput, { target: { value: 'Encounters' } });
      expect(within(preview).getByText('dbo.Patients')).toBeInTheDocument();
      expect(within(preview).getByText('dbo.Encounters')).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(149);
      });
      expect(within(preview).getByText('dbo.Patients')).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(within(preview).queryByText('dbo.Patients')).not.toBeInTheDocument();
      expect(within(preview).getByText('dbo.Encounters')).toBeInTheDocument();

      // Clearing search flushes immediately without waiting for the debounce window.
      fireEvent.click(within(preview).getByRole('button', { name: 'Clear table search' }));
      expect(within(preview).getByText('dbo.Patients')).toBeInTheDocument();
      expect(within(preview).getByText('dbo.Encounters')).toBeInTheDocument();

      // Switching to Table view also debounces filtering and flushes immediately on clear.
      fireEvent.click(within(preview).getByRole('button', { name: 'Table' }));
      fireEvent.change(searchInput, { target: { value: 'AuditLogs' } });
      expect(within(preview).getByText('dbo.Patients')).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(within(preview).queryByText('dbo.Patients')).not.toBeInTheDocument();
      expect(within(preview).getByText('dbo.AuditLogs')).toBeInTheDocument();

      fireEvent.change(searchInput, { target: { value: '' } });
      expect(within(preview).getByText('dbo.Patients')).toBeInTheDocument();

      // In Graph view, pressing Enter selects the matching table immediately from live searchQuery.
      fireEvent.click(within(preview).getByRole('button', { name: 'Graph' }));
      fireEvent.change(searchInput, { target: { value: 'Encounters' } });
      fireEvent.keyDown(searchInput, { key: 'Enter' });
      expect(within(preview).getByTestId('subset-table-inspector')).toHaveTextContent(
        'dbo.Encounters',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('updates aria-rowcount and aria-rowindex across column sorting and filtered empty state in Table view', async () => {
    const user = userEvent.setup();

    render(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Patients',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'aria-rowindex-seed',
          lookup_mode: 'full',
          cycle_break_edges: [],
        }}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const preview = screen.getByTestId('fk-cascade-preview');
    await user.click(within(preview).getByRole('button', { name: 'Table' }));

    const table = within(preview).getByRole('table');
    expect(table).toHaveAttribute('aria-rowcount', String(TABLES.length + 1));
    expect(table.querySelector('thead tr')).toHaveAttribute('aria-rowindex', '1');

    // Sort by Table ascending and verify row names and 1-based aria-rowindex values.
    const tableSortBtn = within(table).getByRole('button', { name: /^Table$/i });
    await user.click(tableSortBtn);
    const ascRows = Array.from(table.querySelectorAll('tbody tr:not([aria-hidden="true"])'));
    expect(ascRows).toHaveLength(TABLES.length);
    const ascTableRefs = ascRows.map((row) => row.querySelector('td')?.textContent);
    ascRows.forEach((row, index) => {
      expect(row).toHaveAttribute('aria-rowindex', String(index + 2));
    });

    // Toggle to descending sort and verify reversed order with updated aria-rowindex values.
    await user.click(tableSortBtn);
    const descRows = Array.from(table.querySelectorAll('tbody tr:not([aria-hidden="true"])'));
    expect(descRows).toHaveLength(TABLES.length);
    const descTableRefs = descRows.map((row) => row.querySelector('td')?.textContent);
    expect(descTableRefs).toEqual([...ascTableRefs].reverse());
    descRows.forEach((row, index) => {
      expect(row).toHaveAttribute('aria-rowindex', String(index + 2));
    });

    // Filter to a non-matching query and verify empty-state aria-rowcount="2" and aria-rowindex="2".
    const searchInput = within(preview).getByRole('searchbox', { name: 'Find table' });
    await user.type(searchInput, 'NoSuchTableMatches');
    const emptyCell = await within(table).findByText('No tables match the active filter.');
    expect(table).toHaveAttribute('aria-rowcount', '2');
    expect(table.querySelector('thead tr')).toHaveAttribute('aria-rowindex', '1');
    expect(emptyCell.closest('tr')).toHaveAttribute('aria-rowindex', '2');
  });

  it('disables inactive zero-count role filter chips while keeping an active zero-count chip clickable', async () => {
    const user = userEvent.setup();
    const subsetting: PolicySubsettingConfig = {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'Patients',
          sample_percent: 10,
          root_predicate: null,
        },
      ],
      seed_ref: 'seed-disabled-chips',
      lookup_mode: 'full',
      cycle_break_edges: [],
    };

    const { rerender } = render(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={subsetting}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const preview = screen.getByTestId('fk-cascade-preview');
    const filterGroup = within(preview).getByRole('group', { name: 'Filter tables by role' });

    // Inactive zero-count chips are disabled.
    expect(within(filterGroup).getByRole('button', { name: 'Lookup (0)' })).toBeDisabled();
    expect(within(filterGroup).getByRole('button', { name: 'Full copy (0)' })).toBeDisabled();
    expect(within(filterGroup).getByRole('button', { name: 'Preserved (0)' })).toBeDisabled();

    // Non-zero chips are enabled.
    const truncateChip = within(filterGroup).getByRole('button', { name: 'Truncate (1)' });
    expect(truncateChip).toBeEnabled();
    await user.click(truncateChip);
    expect(truncateChip).toHaveAttribute('aria-pressed', 'true');

    // If the active role's count drops to 0, the active chip stays enabled so the user can toggle it off.
    const noTruncateTables: PolicyTableRule[] = TABLES.map((t) =>
      t.table_name === 'AuditLogs' ? { ...t, mode: 'de_identify' } : t,
    );
    rerender(
      <SubsettingPanel
        tables={noTruncateTables}
        catalogTables={CATALOG}
        subsetting={subsetting}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const activeZeroChip = within(filterGroup).getByRole('button', { name: 'Truncate (0)' });
    expect(activeZeroChip).toHaveAttribute('aria-pressed', 'true');
    expect(activeZeroChip).toBeEnabled();

    await user.click(activeZeroChip);
    expect(activeZeroChip).toHaveAttribute('aria-pressed', 'false');
    expect(activeZeroChip).toBeDisabled();
  });

  it('selects the first matching table in filtered barycenter dagLayout.nodes order on Enter and preserves zoom scroll position', async () => {
    const user = userEvent.setup();
    const baryCatalog: CatalogTable[] = [
      {
        id: 'b1',
        schema_name: 'dbo',
        table_name: 'Alpha',
        description: null,
        estimated_rows: 100,
        estimated_bytes: 1000,
        primary_key: ['id'],
        foreign_keys: [],
        columns: [],
      },
      {
        id: 'b2',
        schema_name: 'dbo',
        table_name: 'Zeta',
        description: null,
        estimated_rows: 100,
        estimated_bytes: 1000,
        primary_key: ['id'],
        foreign_keys: [],
        columns: [],
      },
      {
        id: 'b3',
        schema_name: 'dbo',
        table_name: 'ItemFirst',
        description: null,
        estimated_rows: 200,
        estimated_bytes: 2000,
        primary_key: ['id'],
        foreign_keys: [
          {
            constraint_name: 'FK_ItemFirst_Zeta',
            columns: ['zeta_id'],
            referenced_schema: 'dbo',
            referenced_table: 'Zeta',
            referenced_columns: ['id'],
          },
        ],
        columns: [],
      },
      {
        id: 'b4',
        schema_name: 'dbo',
        table_name: 'ItemSecond',
        description: null,
        estimated_rows: 200,
        estimated_bytes: 2000,
        primary_key: ['id'],
        foreign_keys: [
          {
            constraint_name: 'FK_ItemSecond_Alpha',
            columns: ['alpha_id'],
            referenced_schema: 'dbo',
            referenced_table: 'Alpha',
            referenced_columns: ['id'],
          },
        ],
        columns: [],
      },
    ];
    const baryTables: PolicyTableRule[] = baryCatalog.map((t) => ({
      schema_name: t.schema_name,
      table_name: t.table_name,
      mode: 'de_identify',
      columns: [{ column: 'id', action: 'keep', classification: 'public' }],
      rows: [],
    }));

    render(
      <SubsettingPanel
        tables={baryTables}
        catalogTables={baryCatalog}
        subsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Alpha',
              sample_percent: 10,
              root_predicate: null,
            },
            {
              target_schema: 'dbo',
              target_table: 'Zeta',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'seed-barycenter',
          lookup_mode: 'full',
          cycle_break_edges: [],
        }}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const preview = screen.getByTestId('fk-cascade-preview');
    await user.click(within(preview).getByRole('button', { name: 'Graph' }));

    const filterGroup = within(preview).getByRole('group', { name: 'Filter tables by role' });
    const searchInput = within(preview).getByRole('searchbox', { name: 'Find table' });
    const inspector = within(preview).getByTestId('subset-table-inspector');

    // Filter to Downstream FK: pressing Enter for "Alpha" (a Root table) must NOT select it.
    await user.click(within(filterGroup).getByRole('button', { name: 'Downstream FK (2)' }));
    await user.type(searchInput, 'Alpha{Enter}');
    expect(inspector).not.toHaveTextContent('dbo.Alpha');

    // Attach scroll spy before searching and update the input atomically so an intermediate
    // keystroke debounce cannot highlight ItemFirst early and let the final "Item" scroll
    // fire later during the Zoom in / Zoom out assertions.
    const canvas = within(preview).getByRole('region', {
      name: 'Foreign-key cascade diagram canvas',
    });
    const scrollToSpy = vi.fn();
    canvas.scrollTo = scrollToSpy;
    Object.defineProperty(canvas, 'clientWidth', { configurable: true, value: 400 });
    Object.defineProperty(canvas, 'clientHeight', { configurable: true, value: 300 });

    // In preview.waves order, ItemFirst precedes ItemSecond; in barycenter dagLayout.nodes order,
    // ItemSecond (parent Alpha at xOrder 0) precedes ItemFirst (parent Zeta at xOrder 1).
    await user.clear(searchInput);
    fireEvent.change(searchInput, { target: { value: 'Item' } });
    await user.keyboard('{Enter}');
    expect(inspector).toHaveTextContent('dbo.ItemSecond');

    await waitFor(() => {
      expect(within(preview).getByTestId('subset-graph-node-dbo.ItemFirst')).toHaveClass(
        'border-primary',
      );
      expect(scrollToSpy).toHaveBeenCalledWith({ left: 40, top: 90, behavior: 'smooth' });
    });
    scrollToSpy.mockClear();

    await user.click(within(preview).getByRole('button', { name: 'Zoom in' }));
    await user.click(within(preview).getByRole('button', { name: 'Zoom out' }));
    expect(scrollToSpy).not.toHaveBeenCalled();

    await user.click(within(preview).getByRole('button', { name: 'Fit to view' }));
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenCalledWith({ left: 0, top: 0 });
  });

  it('shows Clear filters in Graph empty overlay and Table empty row and restores focus to Find table', async () => {
    const user = userEvent.setup();
    render(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Patients',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'seed-empty-states',
          lookup_mode: 'full',
          cycle_break_edges: [],
        }}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const preview = screen.getByTestId('fk-cascade-preview');
    const filterGroup = within(preview).getByRole('group', { name: 'Filter tables by role' });
    const searchInput = within(preview).getByRole('searchbox', { name: 'Find table' });

    // Graph view empty-state overlay and Table Inspector matching count.
    await user.click(within(preview).getByRole('button', { name: 'Graph' }));
    await user.click(within(filterGroup).getByRole('button', { name: 'Downstream FK (1)' }));
    await user.type(searchInput, 'invoices_v2');

    const overlay = await within(preview).findByTestId('subset-graph-empty-overlay');
    expect(overlay).toHaveTextContent('No tables match the active filter.');
    expect(within(preview).getByTestId('subset-inspector-matching-count')).toHaveTextContent(
      '0 of 3',
    );

    await user.click(within(overlay).getByRole('button', { name: 'Clear filters' }));
    expect(searchInput).toHaveValue('');
    expect(within(filterGroup).getByRole('button', { name: 'All (3)' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(searchInput).toHaveFocus();
    expect(within(preview).queryByTestId('subset-graph-empty-overlay')).not.toBeInTheDocument();

    // Table view empty row with Clear filters and focus restoration.
    await user.click(within(preview).getByRole('button', { name: 'Table' }));
    await user.click(within(filterGroup).getByRole('button', { name: 'Downstream FK (1)' }));
    await user.type(searchInput, 'invoices_v2');

    const table = within(preview).getByRole('table');
    const tableClearBtn = await within(table).findByRole('button', { name: 'Clear filters' });
    expect(table).toHaveTextContent('No tables match the active filter.');

    tableClearBtn.focus();
    expect(tableClearBtn).toHaveFocus();
    await user.keyboard('{Enter}');

    expect(searchInput).toHaveValue('');
    expect(within(filterGroup).getByRole('button', { name: 'All (3)' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(searchInput).toHaveFocus();
  });

  it('switches Out-of-subset tables between Full copy and Truncate (0 rows) and updates affected count and preview roles', async () => {
    const user = userEvent.setup();
    const oosTables: PolicyTableRule[] = [
      { schema_name: 'dbo', table_name: 'Patients', mode: 'de_identify', columns: [], rows: [] },
      { schema_name: 'dbo', table_name: 'Encounters', mode: 'de_identify', columns: [], rows: [] },
      { schema_name: 'dbo', table_name: 'SessionLogs', mode: 'de_identify', columns: [], rows: [] },
    ];
    const oosCatalog: CatalogTable[] = [
      {
        id: 't-oos-1',
        schema_name: 'dbo',
        table_name: 'Patients',
        primary_key: ['patient_id'],
        columns: [],
        foreign_keys: [],
      },
      {
        id: 't-oos-2',
        schema_name: 'dbo',
        table_name: 'Encounters',
        primary_key: ['encounter_id'],
        columns: [],
        foreign_keys: [
          {
            constraint_name: 'fk_enc_pat',
            columns: ['patient_id'],
            referenced_schema: 'dbo',
            referenced_table: 'Patients',
            referenced_columns: ['patient_id'],
          },
        ],
      },
      {
        id: 't-oos-3',
        schema_name: 'dbo',
        table_name: 'SessionLogs',
        primary_key: ['log_id'],
        columns: [],
        foreign_keys: [],
      },
    ];

    function ControlledPanel() {
      const [sub, setSub] = useState<PolicySubsettingConfig | null>({
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'Patients',
            sample_percent: 10,
            root_predicate: null,
          },
        ],
        seed_ref: 'seed-oos-ui',
        lookup_mode: 'full',
        out_of_subset_mode: 'full',
        cycle_break_edges: [],
      });
      return (
        <SubsettingPanel
          tables={oosTables}
          catalogTables={oosCatalog}
          subsetting={sub}
          editable={true}
          onChange={setSub}
        />
      );
    }

    render(<ControlledPanel />);

    const oosSelect = screen.getByLabelText(/Out-of-subset tables/i);
    expect(oosSelect).toHaveValue('full');
    expect(screen.getByTestId('out-of-subset-count')).toHaveTextContent(
      '1 unconnected table will copy all rows.',
    );

    const preview = screen.getByTestId('fk-cascade-preview');
    expect(within(preview).getByRole('button', { name: 'Full copy (1)' })).toBeInTheDocument();

    await user.selectOptions(oosSelect, 'truncate');

    expect(oosSelect).toHaveValue('truncate');
    expect(screen.getByTestId('out-of-subset-count')).toHaveTextContent(
      '1 unconnected table will emit 0 rows (schemas preserved). Upstream lookups remain protected.',
    );
    expect(within(preview).getByRole('button', { name: 'Truncate (1)' })).toBeInTheDocument();
  });

  it('keeps Out-of-subset tables accessible name clean and links out-of-subset-count via aria-describedby only when preview is valid', async () => {
    const user = userEvent.setup();
    const oosTables: PolicyTableRule[] = [
      { schema_name: 'dbo', table_name: 'Patients', mode: 'de_identify', columns: [], rows: [] },
      { schema_name: 'dbo', table_name: 'SessionLogs', mode: 'de_identify', columns: [], rows: [] },
    ];
    const oosCatalog: CatalogTable[] = [
      {
        id: 't-a11y-1',
        schema_name: 'dbo',
        table_name: 'Patients',
        primary_key: ['patient_id'],
        columns: [],
        foreign_keys: [],
      },
      {
        id: 't-a11y-2',
        schema_name: 'dbo',
        table_name: 'SessionLogs',
        primary_key: ['log_id'],
        columns: [],
        foreign_keys: [],
      },
    ];

    function ControlledPanel({ validTarget }: { validTarget: boolean }) {
      const [sub, setSub] = useState<PolicySubsettingConfig | null>({
        targets: validTarget
          ? [
              {
                target_schema: 'dbo',
                target_table: 'Patients',
                sample_percent: 10,
                root_predicate: null,
              },
            ]
          : [],
        seed_ref: 'seed-oos-a11y',
        lookup_mode: 'full',
        out_of_subset_mode: 'full',
        cycle_break_edges: [],
      });
      return (
        <SubsettingPanel
          tables={oosTables}
          catalogTables={oosCatalog}
          subsetting={sub}
          editable={true}
          onChange={setSub}
        />
      );
    }

    const { unmount } = render(<ControlledPanel validTarget={true} />);

    // Exact accessible name must not fold in the status paragraph text.
    const oosSelect = screen.getByRole('combobox', { name: 'Out-of-subset tables' });
    const countParagraph = screen.getByTestId('out-of-subset-count');
    expect(countParagraph.id).toBeTruthy();
    expect(oosSelect).toHaveAttribute('aria-describedby', countParagraph.id);
    expect(oosSelect).toHaveAccessibleDescription('1 unconnected table will copy all rows.');

    await user.selectOptions(oosSelect, 'truncate');
    expect(oosSelect).toHaveAccessibleDescription(
      '1 unconnected table will emit 0 rows (schemas preserved). Upstream lookups remain protected.',
    );

    unmount();

    // When preview is invalid (no target selected), omit aria-describedby so it does not dangle.
    render(<ControlledPanel validTarget={false} />);
    const invalidPreviewSelect = screen.getByRole('combobox', { name: 'Out-of-subset tables' });
    expect(screen.queryByTestId('out-of-subset-count')).not.toBeInTheDocument();
    expect(invalidPreviewSelect).not.toHaveAttribute('aria-describedby');
  });

  it('transfers focus to the enabled sibling zoom button at ZOOM_MAX and ZOOM_MIN in both main-graph and cycle-graph toolbars', async () => {
    const user = userEvent.setup();

    const mainRender = render(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Patients',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'seed-zoom-focus-main',
          lookup_mode: 'full',
          cycle_break_edges: [],
        }}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const mainPreview = screen.getByTestId('fk-cascade-preview');
    await user.click(within(mainPreview).getByRole('button', { name: 'Graph' }));

    const mainZoomIn = within(mainPreview).getByRole('button', { name: 'Zoom in' });
    const mainZoomOut = within(mainPreview).getByRole('button', { name: 'Zoom out' });
    const mainFit = within(mainPreview).getByRole('button', { name: 'Fit to view' });

    // 100% -> 115% -> 130% -> 145% -> 160% -> 175% (ZOOM_MAX)
    for (let i = 0; i < 5; i += 1) {
      await user.click(mainZoomIn);
    }
    expect(mainPreview).toHaveTextContent('175%');
    expect(mainZoomIn).toBeDisabled();
    expect(mainZoomOut).toHaveFocus();

    // 175% -> 160% -> 145% -> 130% -> 115% -> 100% -> 85% -> 70% -> 55% -> 50% (ZOOM_MIN)
    for (let i = 0; i < 9; i += 1) {
      await user.click(mainZoomOut);
    }
    expect(mainPreview).toHaveTextContent('50%');
    expect(mainZoomOut).toBeDisabled();
    expect(mainZoomIn).toHaveFocus();

    // Fit to view clears pending zoom focus and keeps focus on itself.
    await user.click(mainFit);
    expect(mainPreview).toHaveTextContent('100%');
    expect(mainFit).toHaveFocus();

    mainRender.unmount();

    const cyclicCatalog: CatalogTable[] = [
      {
        id: 'c1',
        schema_name: 'dbo',
        table_name: 'Orders',
        description: null,
        estimated_rows: 1000,
        estimated_bytes: 10000,
        primary_key: ['order_id'],
        foreign_keys: [
          {
            constraint_name: 'FK_Orders_Invoices',
            columns: ['invoice_id'],
            referenced_schema: 'dbo',
            referenced_table: 'Invoices',
            referenced_columns: ['invoice_id'],
          },
        ],
        columns: [],
      },
      {
        id: 'c2',
        schema_name: 'dbo',
        table_name: 'Invoices',
        description: null,
        estimated_rows: 1000,
        estimated_bytes: 10000,
        primary_key: ['invoice_id'],
        foreign_keys: [
          {
            constraint_name: 'FK_Invoices_Orders',
            columns: ['order_id'],
            referenced_schema: 'dbo',
            referenced_table: 'Orders',
            referenced_columns: ['order_id'],
          },
        ],
        columns: [],
      },
    ];
    const cyclicTables: PolicyTableRule[] = [
      {
        schema_name: 'dbo',
        table_name: 'Orders',
        mode: 'de_identify',
        columns: [{ column: 'order_id', action: 'keep', classification: 'public' }],
        rows: [],
      },
      {
        schema_name: 'dbo',
        table_name: 'Invoices',
        mode: 'de_identify',
        columns: [{ column: 'invoice_id', action: 'keep', classification: 'public' }],
        rows: [],
      },
    ];

    render(
      <SubsettingPanel
        tables={cyclicTables}
        catalogTables={cyclicCatalog}
        subsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Orders',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'seed-zoom-focus-cycle',
          lookup_mode: 'full',
          cycle_break_edges: [],
        }}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const cyclePreview = screen.getByTestId('fk-cascade-preview');
    const cycleZoomIn = within(cyclePreview).getByRole('button', { name: 'Zoom in' });
    const cycleZoomOut = within(cyclePreview).getByRole('button', { name: 'Zoom out' });

    for (let i = 0; i < 5; i += 1) {
      await user.click(cycleZoomIn);
    }
    expect(cyclePreview).toHaveTextContent('175%');
    expect(cycleZoomIn).toBeDisabled();
    expect(cycleZoomOut).toHaveFocus();

    for (let i = 0; i < 9; i += 1) {
      await user.click(cycleZoomOut);
    }
    expect(cyclePreview).toHaveTextContent('50%');
    expect(cycleZoomOut).toBeDisabled();
    expect(cycleZoomIn).toHaveFocus();
  });

  it('keeps an empty role="status" live region persistently mounted in subset-volume-summary across estimation updates', async () => {
    const policyId = '00000000-0000-4000-8002-000000000042';
    let requestCount = 0;
    let resolveSecond!: (value: Response) => void;
    const secondPromise = new Promise<Response>((resolve) => {
      resolveSecond = resolve;
    });

    const makeResponse = (outputRows: number) => ({
      policy_id: policyId,
      snapshot_id: '00000000-0000-4000-8003-000000000001',
      calibration_source: 'catalog_estimates',
      calibrated_run_id: null,
      subsetting_enabled: true,
      wave_count: 2,
      tables_with_missing_stats: 0,
      total_source_rows: 4000,
      total_estimated_output_rows: outputRows,
      total_source_bytes: 40000,
      total_estimated_output_bytes: outputRows * 10,
      row_reduction_pct: ((4000 - outputRows) / 4000) * 100,
      byte_reduction_pct: ((4000 - outputRows) / 4000) * 100,
      caveats: [],
      tables: [],
    });

    server.use(
      http.post(`${API_BASE}/policies/${policyId}/subset-estimate`, () => {
        requestCount += 1;
        if (requestCount === 1) {
          return HttpResponse.json(makeResponse(400));
        }
        return secondPromise;
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const baseSubsetting: PolicySubsettingConfig = {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'Patients',
          sample_percent: 10,
          root_predicate: null,
        },
      ],
      seed_ref: 'lower-env-seed-v1',
      lookup_mode: 'full',
      cycle_break_edges: [],
    };

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <SubsettingPanel
          policyId={policyId}
          snapshotId="00000000-0000-4000-8003-000000000001"
          tables={TABLES}
          catalogTables={CATALOG}
          subsetting={baseSubsetting}
          editable={true}
          onChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('subset-volume-summary')).toHaveTextContent('400 rows');
    });

    // The role="status" live region is already mounted and empty before re-estimation begins.
    const summary = screen.getByTestId('subset-volume-summary');
    const statusRegion = within(summary).getByRole('status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toBeEmptyDOMElement();

    rerender(
      <QueryClientProvider client={qc}>
        <SubsettingPanel
          policyId={policyId}
          snapshotId="00000000-0000-4000-8003-000000000001"
          tables={TABLES}
          catalogTables={CATALOG}
          subsetting={{
            ...baseSubsetting,
            targets: baseSubsetting.targets.map((t, idx) =>
              idx === 0 ? { ...t, sample_percent: 25 } : t,
            ),
          }}
          editable={true}
          onChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(within(summary).getByRole('status')).toBe(statusRegion);
      expect(statusRegion).toHaveTextContent('Updating (previous estimate)…');
    });

    resolveSecond(HttpResponse.json(makeResponse(1000)));

    await waitFor(() => {
      expect(summary).toHaveTextContent('1,000 rows');
      expect(within(summary).getByRole('status')).toBe(statusRegion);
      expect(statusRegion).toBeEmptyDOMElement();
    });
  });

  it('defers loading SubsettingPanelBody until subsetting is enabled and recovers from chunk failures via ErrorBoundary', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    resetAllLazyLoaders();
    const user = userEvent.setup();

    let shouldFail = true;
    let bodyAttempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'subsetting-panel-body') {
        bodyAttempts += 1;
        if (shouldFail) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: SubsettingPanelBody-err.js',
            ),
          );
        }
      }
      return importer();
    });

    const { rerender } = render(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={null}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    expect(screen.getByLabelText('Enable percentage subsetting')).not.toBeChecked();
    expect(bodyAttempts).toBe(0);

    rerender(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Patients',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'retry-seed',
          lookup_mode: 'full',
          out_of_subset_mode: 'full',
          cycle_break_edges: [],
          virtual_foreign_keys: [],
        }}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const alert = await screen.findByRole('alert');
    expect(bodyAttempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent(/unable to load subsetting configuration/i);

    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('combobox', { name: 'Target table' })).toBeInTheDocument();
    expect(screen.getByTestId('policy-subsetting-panel')).toHaveTextContent('1 target · 2 waves');
  });

  it('announces role chip, table search, empty state, and clear-filter updates across Waves, Table, and Graph views without announcing on mount', async () => {
    const user = userEvent.setup();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={qc}>
        <LiveAnnouncerProvider>
          <SubsettingPanel
            tables={TABLES}
            catalogTables={CATALOG}
            subsetting={{
              targets: [
                {
                  target_schema: 'dbo',
                  target_table: 'Patients',
                  sample_percent: 10,
                  root_predicate: null,
                },
              ],
              seed_ref: 'announce-seed',
              lookup_mode: 'full',
              out_of_subset_mode: 'full',
              cycle_break_edges: [],
              virtual_foreign_keys: [],
            }}
            editable={true}
            onChange={vi.fn()}
          />
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const preview = await screen.findByTestId('fk-cascade-preview');
    const announcer = screen.getByTestId('live-announcer');
    expect(announcer).toHaveTextContent('');

    // Selecting a role chip announces immediately.
    await user.click(within(preview).getByRole('button', { name: /^Root \(1\)$/ }));
    expect(announcer).toHaveTextContent('Showing 1 of 3 tables.');

    // Searching for a non-matching table announces the empty state after debounce.
    const searchInput = within(preview).getByRole('searchbox', { name: 'Find table' });
    await user.type(searchInput, 'nonexistent_table');
    await waitFor(() => {
      expect(announcer).toHaveTextContent('No tables match the active filter.');
    });

    // Clicking Clear filters immediately announces restored table count.
    await user.click(within(preview).getByRole('button', { name: 'Clear filters' }));
    expect(announcer).toHaveTextContent('Showing 3 of 3 tables.');

    // Switching to Table view and filtering by role also announces accurately.
    await user.click(within(preview).getByRole('button', { name: 'Table' }));
    await user.click(within(preview).getByRole('button', { name: /^Downstream FK \(1\)$/ }));
    expect(announcer).toHaveTextContent('Showing 1 of 3 tables.');

    // Switching to Graph view and resetting to All announces immediately.
    await user.click(within(preview).getByRole('button', { name: 'Graph' }));
    await user.click(within(preview).getByRole('button', { name: /^All \(3\)$/ }));
    expect(announcer).toHaveTextContent('Showing 3 of 3 tables.');
  });

  it('wires id, aria-invalid, aria-describedby, FieldError, and focus movement on inline VFK validation errors', async () => {
    const user = userEvent.setup();
    const vfkTables: PolicyTableRule[] = [
      { schema_name: 'dbo', table_name: 'customers', mode: 'de_identify', columns: [], rows: [] },
      { schema_name: 'dbo', table_name: 'orders', mode: 'de_identify', columns: [], rows: [] },
    ];
    const vfkCatalog: CatalogTable[] = [
      {
        id: 't-vfk-err-1',
        schema_name: 'dbo',
        table_name: 'customers',
        primary_key: ['id'],
        columns: [
          {
            id: 'c-vfk-err-1',
            name: 'id',
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            ordinal: 1,
            is_primary_key: true,
          },
          {
            id: 'c-vfk-err-2',
            name: 'tenant_id',
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            ordinal: 2,
            is_primary_key: false,
          },
        ],
        foreign_keys: [],
      },
      {
        id: 't-vfk-err-2',
        schema_name: 'dbo',
        table_name: 'orders',
        primary_key: ['id'],
        columns: [
          {
            id: 'c-vfk-err-3',
            name: 'id',
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            ordinal: 1,
            is_primary_key: true,
          },
          {
            id: 'c-vfk-err-4',
            name: 'tenant_id',
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            ordinal: 2,
            is_primary_key: false,
          },
          {
            id: 'c-vfk-err-5',
            name: 'customer_id',
            native_type: 'bigint',
            logical_type: 'int64',
            nullable: false,
            ordinal: 3,
            is_primary_key: false,
          },
        ],
        foreign_keys: [],
      },
    ];

    function VfkValidationHarness() {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'customers',
            sample_percent: 10,
            root_predicate: null,
          },
        ],
        seed_ref: 'vfk-error-a11y-seed',
        lookup_mode: 'full',
        cycle_break_edges: [],
        virtual_foreign_keys: [
          {
            name: 'vfk_existing_edge',
            child_schema: 'dbo',
            child_table: 'orders',
            child_columns: ['customer_id'],
            parent_schema: 'dbo',
            parent_table: 'customers',
            parent_columns: ['id'],
          },
        ],
      });
      return (
        <SubsettingPanel
          tables={vfkTables}
          catalogTables={vfkCatalog}
          subsetting={subsetting}
          editable={true}
          onChange={setSubsetting}
        />
      );
    }

    render(<VfkValidationHarness />);

    await user.click(screen.getByRole('button', { name: /add virtual fk/i }));
    const editor = screen.getByTestId('virtual-fk-editor');
    const edgeNameInput = within(editor).getByRole('textbox', { name: 'Edge name' });
    const childColInput = within(editor).getByRole('combobox', { name: 'Child column' });
    const parentColInput = within(editor).getByRole('combobox', { name: 'Parent column' });
    const saveBtn = within(editor).getByRole('button', { name: 'Save' });

    // Before any validation error: inputs have stable IDs and no dangling aria-describedby or aria-invalid.
    expect(edgeNameInput.id).toBeTruthy();
    expect(childColInput.id).toBeTruthy();
    expect(parentColInput.id).toBeTruthy();
    expect(edgeNameInput).not.toHaveAttribute('aria-invalid');
    expect(edgeNameInput).not.toHaveAttribute('aria-describedby');
    expect(childColInput).not.toHaveAttribute('aria-invalid');
    expect(childColInput).not.toHaveAttribute('aria-describedby');
    expect(parentColInput).not.toHaveAttribute('aria-invalid');
    expect(parentColInput).not.toHaveAttribute('aria-describedby');
    expect(within(editor).queryByRole('alert')).not.toBeInTheDocument();

    // 1. Empty Edge name
    await user.clear(edgeNameInput);
    await user.click(saveBtn);
    let errorAlert = within(editor).getByRole('alert');
    expect(errorAlert.id).toBeTruthy();
    expect(errorAlert.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
    expect(errorAlert).toHaveTextContent('Virtual FK edge name is required.');
    expect(edgeNameInput).toHaveAttribute('aria-invalid', 'true');
    expect(edgeNameInput).toHaveAttribute('aria-describedby', errorAlert.id);
    expect(edgeNameInput).toHaveAccessibleDescription('Virtual FK edge name is required.');
    expect(edgeNameInput).toHaveFocus();
    expect(childColInput).not.toHaveAttribute('aria-invalid');
    expect(childColInput).not.toHaveAttribute('aria-describedby');

    // Editing Edge name clears error and removes aria-invalid + aria-describedby.
    await user.type(edgeNameInput, 'vfk_existing_edge');
    expect(within(editor).queryByRole('alert')).not.toBeInTheDocument();
    expect(edgeNameInput).not.toHaveAttribute('aria-invalid');
    expect(edgeNameInput).not.toHaveAttribute('aria-describedby');

    // 2. Duplicate Edge name
    await user.click(saveBtn);
    errorAlert = within(editor).getByRole('alert');
    expect(errorAlert).toHaveTextContent(
      'A virtual foreign key named "vfk_existing_edge" already exists.',
    );
    expect(edgeNameInput).toHaveAttribute('aria-invalid', 'true');
    expect(edgeNameInput).toHaveAttribute('aria-describedby', errorAlert.id);
    expect(edgeNameInput).toHaveFocus();

    // Fix Edge name to a unique value.
    await user.clear(edgeNameInput);
    await user.type(edgeNameInput, 'vfk_composite_test');

    // 3. Empty Child column (single pair)
    await user.click(saveBtn);
    errorAlert = within(editor).getByRole('alert');
    expect(errorAlert).toHaveTextContent(
      'Every column pair must specify both a child column and a parent column.',
    );
    expect(childColInput).toHaveAttribute('aria-invalid', 'true');
    expect(childColInput).toHaveAttribute('aria-describedby', errorAlert.id);
    expect(childColInput).toHaveFocus();
    expect(parentColInput).not.toHaveAttribute('aria-invalid');
    expect(edgeNameInput).not.toHaveAttribute('aria-invalid');

    // 4. Empty Parent column (single pair)
    await user.type(childColInput, 'tenant_id');
    expect(within(editor).queryByRole('alert')).not.toBeInTheDocument();
    expect(childColInput).not.toHaveAttribute('aria-invalid');
    await user.click(saveBtn);
    errorAlert = within(editor).getByRole('alert');
    expect(parentColInput).toHaveAttribute('aria-invalid', 'true');
    expect(parentColInput).toHaveAttribute('aria-describedby', errorAlert.id);
    expect(parentColInput).toHaveFocus();
    expect(childColInput).not.toHaveAttribute('aria-invalid');

    // 5. Nonexistent catalog columns (child and parent)
    await user.type(parentColInput, 'no_such_parent_col');
    await user.click(saveBtn);
    errorAlert = within(editor).getByRole('alert');
    expect(errorAlert).toHaveTextContent(
      'Column "no_such_parent_col" does not exist on dbo.customers.',
    );
    expect(parentColInput).toHaveAttribute('aria-invalid', 'true');
    expect(parentColInput).toHaveAttribute('aria-describedby', errorAlert.id);
    expect(parentColInput).toHaveFocus();

    await user.clear(parentColInput);
    await user.type(parentColInput, 'tenant_id');
    await user.clear(childColInput);
    await user.type(childColInput, 'no_such_child_col');
    await user.click(saveBtn);
    errorAlert = within(editor).getByRole('alert');
    expect(errorAlert).toHaveTextContent(
      'Column "no_such_child_col" does not exist on dbo.orders.',
    );
    expect(childColInput).toHaveAttribute('aria-invalid', 'true');
    expect(childColInput).toHaveAttribute('aria-describedby', errorAlert.id);
    expect(childColInput).toHaveFocus();

    // Fix row 1 and add a second column pair to test multi-pair targeting.
    await user.clear(childColInput);
    await user.type(childColInput, 'tenant_id');
    await user.click(within(editor).getByRole('button', { name: /column pair/i }));
    const childCol2Input = within(editor).getByRole('combobox', { name: 'Child column 2' });
    const parentCol2Input = within(editor).getByRole('combobox', { name: 'Parent column 2' });
    expect(childCol2Input.id).toBeTruthy();
    expect(childCol2Input.id).not.toBe(childColInput.id);
    expect(parentCol2Input.id).toBeTruthy();
    expect(parentCol2Input.id).not.toBe(parentColInput.id);

    // 6. Empty Child column 2 only marks & focuses pair 2 child input.
    await user.click(saveBtn);
    errorAlert = within(editor).getByRole('alert');
    expect(childCol2Input).toHaveAttribute('aria-invalid', 'true');
    expect(childCol2Input).toHaveAttribute('aria-describedby', errorAlert.id);
    expect(childCol2Input).toHaveFocus();
    expect(childColInput).not.toHaveAttribute('aria-invalid');
    expect(parentColInput).not.toHaveAttribute('aria-invalid');
    expect(parentCol2Input).not.toHaveAttribute('aria-invalid');

    // 7. Empty Parent column 2 only marks & focuses pair 2 parent input.
    await user.type(childCol2Input, 'customer_id');
    await user.click(saveBtn);
    errorAlert = within(editor).getByRole('alert');
    expect(parentCol2Input).toHaveAttribute('aria-invalid', 'true');
    expect(parentCol2Input).toHaveAttribute('aria-describedby', errorAlert.id);
    expect(parentCol2Input).toHaveFocus();
    expect(childCol2Input).not.toHaveAttribute('aria-invalid');

    // Removing pair 2 clears any lingering error on pair 2.
    await user.click(within(editor).getByRole('button', { name: 'Remove column pair 2' }));
    expect(within(editor).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('merges allow-list and submit error IDs in aria-describedby and focuses missing table select on submit', async () => {
    const user = userEvent.setup();
    render(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Patients',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'vfk-missing-table-submit',
          lookup_mode: 'full',
          cycle_break_edges: [],
          virtual_foreign_keys: [
            {
              name: 'vfk_orphan_submit',
              child_schema: 'dbo',
              child_table: 'BillingClaims',
              child_columns: ['patient_id'],
              parent_schema: 'dbo',
              parent_table: 'Patients',
              parent_columns: ['patient_id'],
            },
          ],
        }}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Edit virtual FK vfk_orphan_submit' }));
    const editor = screen.getByTestId('virtual-fk-editor');
    const childSelect = within(editor).getByRole('combobox', { name: 'Child table' });
    const saveBtn = within(editor).getByRole('button', { name: 'Save' });

    const initialDescribedBy = childSelect.getAttribute('aria-describedby');
    expect(initialDescribedBy).toBeTruthy();

    await user.click(saveBtn);
    const alerts = within(editor).getAllByRole('alert');
    const submitAlert = alerts.find((el) =>
      el.textContent?.includes(
        'Choose both a child table and a parent table from the policy allow-list.',
      ),
    );
    expect(submitAlert).toBeDefined();
    expect(submitAlert!.id).toBeTruthy();

    const mergedTokens = (childSelect.getAttribute('aria-describedby') ?? '').split(/\s+/);
    expect(mergedTokens).toContain(initialDescribedBy);
    expect(mergedTokens).toContain(submitAlert!.id);
    expect(childSelect).toHaveAttribute('aria-invalid', 'true');
    expect(childSelect).toHaveFocus();
  });

  it('omits aria-controls on Virtual foreign keys toggle when collapsed and links to the mounted container when expanded', async () => {
    const user = userEvent.setup();
    render(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={{
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Patients',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'vfk-disclosure-aria',
          lookup_mode: 'full',
          cycle_break_edges: [],
          virtual_foreign_keys: [],
        }}
        editable={true}
        onChange={vi.fn()}
      />,
    );

    const vfkToggle = screen.getByRole('button', { name: /virtual foreign keys \(0\)/i });
    expect(vfkToggle).toHaveAttribute('aria-expanded', 'false');
    expect(vfkToggle).not.toHaveAttribute('aria-controls');

    await user.click(vfkToggle);
    expect(vfkToggle).toHaveAttribute('aria-expanded', 'true');
    const panelId = vfkToggle.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    const panel = document.getElementById(panelId!);
    expect(panel).toBeInTheDocument();
    expect(panel).toHaveTextContent(/define logical relationships/i);

    await user.click(vfkToggle);
    expect(vfkToggle).toHaveAttribute('aria-expanded', 'false');
    expect(vfkToggle).not.toHaveAttribute('aria-controls');
    expect(document.getElementById(panelId!)).toBeNull();
  });

  it('unifies policy-level and legacy virtual foreign keys, tags legacy rows, writes new entries to top-level, deletes legacy cleanly, and migrates edited legacy entries atomically', async () => {
    const user = userEvent.setup();
    const migrateSpy = vi.fn();

    function UnifiedVfkHarness() {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'Patients',
            sample_percent: 10,
            root_predicate: null,
          },
        ],
        seed_ref: 'unified-vfk-seed',
        lookup_mode: 'full',
        cycle_break_edges: [],
        virtual_foreign_keys: [
          {
            name: 'vfk_legacy_encounters',
            child_schema: 'dbo',
            child_table: 'Encounters',
            child_columns: ['patient_id'],
            parent_schema: 'dbo',
            parent_table: 'Patients',
            parent_columns: ['patient_id'],
          },
          {
            name: 'vfk_legacy_audit_delete_me',
            child_schema: 'dbo',
            child_table: 'AuditLogs',
            child_columns: ['patient_id'],
            parent_schema: 'dbo',
            parent_table: 'Patients',
            parent_columns: ['patient_id'],
          },
        ],
      });
      const [policyVfks, setPolicyVfks] = useState([
        {
          name: 'vfk_policy_audit',
          child_schema: 'dbo',
          child_table: 'AuditLogs',
          child_columns: ['encounter_id'],
          parent_schema: 'dbo',
          parent_table: 'Encounters',
          parent_columns: ['encounter_id'],
        },
      ]);

      return (
        <div>
          <SubsettingPanel
            tables={TABLES}
            catalogTables={CATALOG}
            subsetting={subsetting}
            policyVirtualForeignKeys={policyVfks}
            editable={true}
            onChange={setSubsetting}
            onChangePolicyVirtualForeignKeys={setPolicyVfks}
            onMigrateLegacyVirtualForeignKey={(nextSub, nextPolicy) => {
              migrateSpy(nextSub, nextPolicy);
              setSubsetting(nextSub);
              setPolicyVfks(nextPolicy);
            }}
          />
          <output data-testid="policy-vfk-names">{policyVfks.map((v) => v.name).join(',')}</output>
          <output data-testid="legacy-vfk-names">
            {(subsetting?.virtual_foreign_keys ?? []).map((v) => v.name).join(',')}
          </output>
        </div>
      );
    }

    render(<UnifiedVfkHarness />);

    // Both policy-level and legacy rows appear in one unified list.
    expect(screen.getByRole('button', { name: /virtual foreign keys \(3\)/i })).toBeInTheDocument();
    const policyRow = screen.getByTestId('virtual-fk-row-vfk_policy_audit');
    const legacyRow = screen.getByTestId('virtual-fk-row-vfk_legacy_encounters');
    expect(within(policyRow).getByText('Virtual')).toBeInTheDocument();
    expect(within(policyRow).queryByText('Legacy')).not.toBeInTheDocument();
    expect(within(legacyRow).getByText('Virtual')).toBeInTheDocument();
    expect(within(legacyRow).getByText('Legacy')).toBeInTheDocument();

    // Deleting a legacy VFK removes it cleanly from subsetting.virtual_foreign_keys.
    await user.click(
      screen.getByRole('button', { name: 'Remove virtual FK vfk_legacy_audit_delete_me' }),
    );
    expect(screen.getByTestId('legacy-vfk-names')).toHaveTextContent('vfk_legacy_encounters');
    expect(screen.getByTestId('policy-vfk-names')).toHaveTextContent('vfk_policy_audit');

    // Adding a new VFK writes to top-level policyVirtualForeignKeys (not legacy subsetting).
    await user.click(screen.getByRole('button', { name: /add virtual fk/i }));
    const editor = screen.getByTestId('virtual-fk-editor');
    await user.selectOptions(
      within(editor).getByRole('combobox', { name: 'Child table' }),
      'dbo.AuditLogs',
    );
    await user.selectOptions(
      within(editor).getByRole('combobox', { name: 'Parent table' }),
      'dbo.Patients',
    );
    const nameInput = within(editor).getByRole('textbox', { name: 'Edge name' });
    await user.clear(nameInput);
    await user.type(nameInput, 'vfk_audit_patients');
    await user.type(within(editor).getByRole('combobox', { name: 'Child column' }), 'patient_id');
    await user.type(within(editor).getByRole('combobox', { name: 'Parent column' }), 'patient_id');
    await user.click(within(editor).getByRole('button', { name: 'Save' }));

    expect(screen.getByTestId('policy-vfk-names')).toHaveTextContent(
      'vfk_policy_audit,vfk_audit_patients',
    );
    expect(screen.getByTestId('legacy-vfk-names')).toHaveTextContent('vfk_legacy_encounters');

    // Editing the legacy VFK migrates it atomically to top-level virtual_foreign_keys.
    await user.click(screen.getByRole('button', { name: 'Edit virtual FK vfk_legacy_encounters' }));
    const editForm = screen.getByTestId('virtual-fk-editor');
    const editName = within(editForm).getByRole('textbox', { name: 'Edge name' });
    await user.clear(editName);
    await user.type(editName, 'vfk_migrated_encounters');
    await user.click(within(editForm).getByRole('button', { name: 'Save' }));

    expect(migrateSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('legacy-vfk-names')).toHaveTextContent('');
    expect(screen.getByTestId('policy-vfk-names')).toHaveTextContent(
      'vfk_policy_audit,vfk_audit_patients,vfk_migrated_encounters',
    );
    const migratedRow = screen.getByTestId('virtual-fk-row-vfk_migrated_encounters');
    expect(within(migratedRow).queryByText('Legacy')).not.toBeInTheDocument();

    // Removing a policy-level VFK removes it from top-level policyVirtualForeignKeys.
    await user.click(screen.getByRole('button', { name: 'Remove virtual FK vfk_audit_patients' }));
    expect(screen.getByTestId('policy-vfk-names')).toHaveTextContent(
      'vfk_policy_audit,vfk_migrated_encounters',
    );
  });

  it('validates target root_predicate against target catalog columns and checks RLIKE patterns with the server', async () => {
    setBearerToken(issueMockSession('alex.steward').accessToken);
    let failServer = false;

    server.use(
      http.post(`${API_BASE}/policies/validate-predicate`, async ({ request }) => {
        if (failServer) {
          return HttpResponse.json({ error: 'unavailable' }, { status: 503 });
        }
        const body = (await request.json()) as { predicate: string };
        if (body.predicate.includes('(?=')) {
          return HttpResponse.json({
            valid: false,
            error: 'invalid RLIKE regex: look-around is not supported',
          });
        }
        return HttpResponse.json({ valid: true, error: null });
      }),
    );

    try {
      const catalogWithColumns: CatalogTable[] = CATALOG.map((ct) =>
        ct.schema_name === 'dbo' && ct.table_name === 'Patients'
          ? {
              ...ct,
              columns: [
                {
                  id: 'c-patient-id',
                  name: 'patient_id',
                  ordinal: 1,
                  native_type: 'int',
                  logical_type: 'int64',
                  nullable: false,
                  is_primary_key: true,
                },
                {
                  id: 'c-mrn',
                  name: 'mrn',
                  ordinal: 2,
                  native_type: 'varchar(64)',
                  logical_type: 'utf8',
                  nullable: false,
                  is_primary_key: false,
                },
              ],
            }
          : ct,
      );

      function SubsettingValidationHarness() {
        const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
          targets: [
            {
              target_schema: 'dbo',
              target_table: 'Patients',
              sample_percent: 10,
              root_predicate: null,
            },
          ],
          seed_ref: 'predicate-validation-test',
          lookup_mode: 'full',
          cycle_break_edges: [],
        });
        return (
          <SubsettingPanel
            tables={TABLES}
            catalogTables={catalogWithColumns}
            subsetting={subsetting}
            editable={true}
            onChange={setSubsetting}
          />
        );
      }

      render(<SubsettingValidationHarness />);

      const predicateInput = screen.getByRole('textbox', { name: 'Optional WHERE predicate' });

      // Unknown column in dbo.Patients -> immediate error banner + aria-invalid
      fireEvent.change(predicateInput, { target: { value: "ghost_col = 'x'" } });
      expect(screen.getByTestId('subset-predicate-error-banner-0')).toHaveTextContent(
        /Unknown column "ghost_col" in dbo\.Patients\./i,
      );
      expect(predicateInput).toHaveAttribute('aria-invalid', 'true');

      // Valid non-RLIKE column from CATALOG -> verified banner
      fireEvent.change(predicateInput, { target: { value: 'patient_id > 100' } });
      expect(screen.getByTestId('subset-predicate-valid-banner-0')).toHaveTextContent(
        /Valid predicate/i,
      );
      expect(predicateInput).not.toHaveAttribute('aria-invalid');

      // Invalid RLIKE regex -> debounced server rejection
      fireEvent.change(predicateInput, { target: { value: "mrn RLIKE '(?=foo)bar'" } });
      await waitFor(() => {
        expect(screen.getByTestId('subset-predicate-error-banner-0')).toHaveTextContent(
          /look-around is not supported/i,
        );
      });
      expect(predicateInput).toHaveAttribute('aria-invalid', 'true');

      // Valid RLIKE regex -> server verification succeeds
      fireEvent.change(predicateInput, { target: { value: "mrn RLIKE '^MRN-[0-9]+$'" } });
      await waitFor(() => {
        expect(screen.getByTestId('subset-predicate-valid-banner-0')).toHaveTextContent(
          /RLIKE pattern verified/i,
        );
      });
      expect(predicateInput).not.toHaveAttribute('aria-invalid');

      // Unreachable validation endpoint -> explicit warning banner
      failServer = true;
      fireEvent.change(predicateInput, { target: { value: "mrn RLIKE '^ALT-[0-9]+$'" } });
      await waitFor(() => {
        expect(screen.getByTestId('subset-predicate-warning-banner-0')).toHaveTextContent(
          /Could not verify RLIKE pattern with the server/i,
        );
      });
    } finally {
      setBearerToken(null);
    }
  });
});
