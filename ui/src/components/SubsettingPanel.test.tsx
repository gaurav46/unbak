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
});
