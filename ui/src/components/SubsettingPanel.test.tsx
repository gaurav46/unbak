import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type {
  CatalogTable,
  PolicySubsetEstimateResponse,
  PolicySubsettingConfig,
  PolicyTableRule,
} from '../api/types';
import * as subsetGraph from '../lib/subsetGraph';
import { server } from '../mocks/server';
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
    expect(created.target_table).toBe('Patients');
    expect(created.sample_percent).toBe(10);

    rerender(
      <SubsettingPanel
        tables={TABLES}
        catalogTables={CATALOG}
        subsetting={created}
        editable={true}
        onChange={onChange}
      />,
    );

    const targetSelect = screen.getByRole('combobox', { name: 'Target root table' });
    expect(targetSelect).not.toHaveAttribute('aria-label');

    const sampleInput = screen.getByRole('spinbutton', { name: 'Sample percentage (1–100%)' });
    expect(sampleInput).not.toHaveAttribute('aria-label');

    const seedInput = screen.getByRole('textbox', { name: 'Deterministic seed ref' });
    expect(seedInput).not.toHaveAttribute('aria-label');

    const lookupSelect = screen.getByRole('combobox', { name: 'Upstream lookup tables' });
    expect(lookupSelect).not.toHaveAttribute('aria-label');

    const predicateInput = screen.getByRole('textbox', {
      name: 'Optional root filter predicate (applied before sampling)',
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
        target_schema: 'dbo',
        target_table: 'Orders',
        sample_percent: 10,
        root_predicate: null,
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

    const breakBtn = within(previewRegion).getByRole('button', {
      name: /break edge: dbo\.orders \(FK_Orders_Invoices\)/i,
    });
    await user.click(breakBtn);

    expect(within(previewRegion).queryByRole('alert')).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByLabelText('Target root table')).toHaveFocus();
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
        target_schema: 'dbo',
        target_table: 'Orders',
        sample_percent: 10,
        root_predicate: null,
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

    // Remove last chip -> cycle reappears, so focus falls back to the first Break edge button.
    await user.keyboard('{Enter}');
    expect(document.activeElement).not.toBe(document.body);
    expect(
      screen.getByRole('button', { name: /break edge: dbo\.invoices \(FK_Invoices_Orders\)/i }),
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
      target_schema: 'dbo',
      target_table: 'Patients',
      get sample_percent() {
        renderReads += 1;
        return 10;
      },
      root_predicate: null,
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

    const targetSelect = screen.getByRole('combobox', { name: 'Target root table' });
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
        target_schema: 'dbo',
        target_table: 'Patients',
        sample_percent: 10,
        root_predicate: null,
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
      name: 'Optional root filter predicate (applied before sampling)',
    });

    await user.type(predicateInput, "  region_code = 'US' AND active = 1  ");
    expect(predicateInput).toHaveValue("  region_code = 'US' AND active = 1  ");
    expect(latestRef.current?.root_predicate).toBe("  region_code = 'US' AND active = 1  ");

    await user.tab();
    expect(predicateInput).toHaveValue("region_code = 'US' AND active = 1");
    expect(latestRef.current?.root_predicate).toBe("region_code = 'US' AND active = 1");

    await user.clear(predicateInput);
    await user.type(predicateInput, '   ');
    expect(predicateInput).toHaveValue('   ');
    await user.tab();
    expect(predicateInput).toHaveValue('');
    expect(latestRef.current?.root_predicate).toBeNull();
  });

  it('allows clearing and retyping sample_percent, clamps out-of-range values on blur, restores on empty blur, and syncs external updates', async () => {
    const user = userEvent.setup();
    const latestRef: { current: PolicySubsettingConfig | null } = { current: null };

    function SamplePercentHarness({ externalPercent }: { externalPercent?: number }) {
      const [subsetting, setSubsetting] = useState<PolicySubsettingConfig | null>({
        target_schema: 'dbo',
        target_table: 'Patients',
        sample_percent: 10,
        root_predicate: null,
        seed_ref: 'lower-env-seed-v1',
        lookup_mode: 'full',
        cycle_break_edges: [],
      });
      const displayed =
        externalPercent !== undefined && subsetting
          ? { ...subsetting, sample_percent: externalPercent }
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

    const sampleInput = screen.getByRole('spinbutton', { name: 'Sample percentage (1–100%)' });
    expect(sampleInput).toHaveValue(10);

    // Clear completely with Backspace and type 25.
    await user.click(sampleInput);
    await user.keyboard('{Backspace}{Backspace}');
    expect(sampleInput).toHaveValue(null);
    expect(latestRef.current?.sample_percent).toBe(1);

    await user.keyboard('25');
    expect(sampleInput).toHaveValue(25);
    expect(latestRef.current?.sample_percent).toBe(25);

    // Clear and blur restores last valid value (25).
    await user.clear(sampleInput);
    expect(sampleInput).toHaveValue(null);
    await user.tab();
    expect(sampleInput).toHaveValue(25);
    expect(latestRef.current?.sample_percent).toBe(25);

    // Out-of-range values clamp on blur: 150 -> 100, 0 -> 1.
    await user.clear(sampleInput);
    await user.type(sampleInput, '150');
    expect(sampleInput).toHaveValue(150);
    expect(latestRef.current?.sample_percent).toBe(15);
    await user.tab();
    expect(sampleInput).toHaveValue(100);
    expect(latestRef.current?.sample_percent).toBe(100);

    await user.clear(sampleInput);
    await user.type(sampleInput, '0');
    expect(latestRef.current?.sample_percent).toBe(100);
    await user.tab();
    expect(sampleInput).toHaveValue(1);
    expect(latestRef.current?.sample_percent).toBe(1);

    // External prop update syncs the displayed draft string.
    rerender(<SamplePercentHarness externalPercent={42} />);
    expect(sampleInput).toHaveValue(42);
  });

  it('shows an explicit invalid-target option and inline error when the root table is removed or truncated', async () => {
    const user = userEvent.setup();
    const initialSubsetting: PolicySubsettingConfig = {
      target_schema: 'dbo',
      target_table: 'Patients',
      sample_percent: 25,
      root_predicate: "region_code = 'US' AND active = 1",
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

    const targetSelect = screen.getByRole('combobox', { name: 'Target root table' });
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
        target_schema: 'dbo',
        target_table: 'customers',
        sample_percent: 10,
        root_predicate: null,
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

    // Add a second virtual FK creating a cycle (dbo.customers -> dbo.orders), then remove it from the cycle banner.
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

    const removeCycleVfkBtn = screen.getByRole('button', {
      name: /remove virtual fk: dbo\.customers \(vfk_customers_orders\)/i,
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
            target_schema: 'dbo',
            target_table: 'Patients',
            sample_percent: 10,
            root_predicate: "region_code = 'US'",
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
});
