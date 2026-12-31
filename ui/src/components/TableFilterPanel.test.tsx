import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { TableFilterPanel } from './TableFilterPanel';
import type { IncrementalSourceConnection } from './IncrementalTableModeConfig';

function Harness({
  initialValue,
  sourceConnection = null,
  editable = true,
  catalogColumnNames = ['id', 'created_at', 'status', 'deleted_at'],
}: {
  initialValue?: string;
  sourceConnection?: IncrementalSourceConnection | null;
  editable?: boolean;
  catalogColumnNames?: readonly string[];
}) {
  const [value, setValue] = useState<string | undefined>(initialValue);
  return (
    <TableFilterPanel
      tableName="public.patients"
      value={value}
      catalogColumnNames={catalogColumnNames}
      sourceConnection={sourceConnection}
      editable={editable}
      onChange={setValue}
    />
  );
}

const PG_SOURCE: IncrementalSourceConnection = {
  id: 'conn-pg',
  name: 'prod-postgres',
  kind: 'postgres',
  replicationSlot: null,
  publicationName: null,
};

const MSSQL_SOURCE: IncrementalSourceConnection = {
  id: 'conn-mssql',
  name: 'prod-mssql-bak',
  kind: 'mssql_bak',
  replicationSlot: null,
  publicationName: null,
};

describe('TableFilterPanel', () => {
  it('validates a SQL predicate and shows the emerald PostgreSQL pushdown banner', () => {
    render(<Harness sourceConnection={PG_SOURCE} />);

    const input = screen.getByLabelText(/SQL WHERE predicate for public\.patients/i);
    fireEvent.change(input, {
      target: { value: "created_at >= '2024-01-01' AND status != 'archived'" },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));

    const status = screen.getByTestId('table-filter-pushdown-banner');
    expect(status).toHaveTextContent(/valid predicate/i);
    expect(status).toHaveTextContent(/SQL pushdown active on PostgreSQL/i);
  });

  it('shows worker-side evaluation notice for non-pushdown sources', () => {
    render(<Harness sourceConnection={MSSQL_SOURCE} />);

    const input = screen.getByLabelText(/SQL WHERE predicate for public\.patients/i);
    fireEvent.change(input, {
      target: { value: "status = 'active' AND deleted_at IS NULL" },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));

    const status = screen.getByTestId('table-filter-worker-banner');
    expect(status).toHaveTextContent(/Evaluated in worker after extraction/i);
  });

  it('shows an error alert for unknown columns or invalid syntax', () => {
    render(<Harness sourceConnection={PG_SOURCE} />);

    const input = screen.getByLabelText(/SQL WHERE predicate for public\.patients/i);
    fireEvent.change(input, { target: { value: "nonexistent_col = 'x'" } });
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));

    const err = screen.getByTestId('table-filter-error-banner');
    expect(err).toHaveTextContent(/unknown column/i);

    fireEvent.change(input, { target: { value: 'id IN (SELECT id FROM other)' } });
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));
    expect(screen.getByTestId('table-filter-error-banner')).toBeInTheDocument();
  });

  it('clears the predicate and hides validation feedback when Clear is clicked', () => {
    render(<Harness initialValue="status = 'active'" sourceConnection={PG_SOURCE} />);

    expect(screen.getByTestId('table-filter-pushdown-banner')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));

    expect(screen.getByLabelText(/SQL WHERE predicate for public\.patients/i)).toHaveValue('');
    expect(screen.queryByTestId('table-filter-pushdown-banner')).not.toBeInTheDocument();
  });

  it('normalizes whitespace-only input to undefined and trims surrounding whitespace on blur', () => {
    const changes: Array<string | undefined> = [];
    function SpyHarness() {
      const [value, setValue] = useState<string | undefined>(undefined);
      return (
        <TableFilterPanel
          tableName="public.patients"
          value={value}
          catalogColumnNames={['status']}
          sourceConnection={PG_SOURCE}
          editable
          onChange={(next) => {
            changes.push(next);
            setValue(next);
          }}
        />
      );
    }

    render(<SpyHarness />);
    const input = screen.getByLabelText(/SQL WHERE predicate for public\.patients/i);

    fireEvent.change(input, { target: { value: '   ' } });
    expect(changes.at(-1)).toBeUndefined();
    expect(input).toHaveValue('');

    fireEvent.change(input, { target: { value: "  status = 'active'  " } });
    fireEvent.blur(input);
    expect(changes.at(-1)).toBe("status = 'active'");
  });
});
