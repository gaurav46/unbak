import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogTable, PolicySubsettingConfig, PolicyTableRule } from '../api/types';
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

    await user.click(screen.getByLabelText('Enable FK-graph percentage subsetting'));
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
});
