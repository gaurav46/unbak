import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogTable, PolicySubsettingConfig, PolicyTableRule } from '../api/types';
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
});
