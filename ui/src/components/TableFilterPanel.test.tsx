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
    fireEvent.click(screen.getByRole('button', { name: 'Clear table filter' }));

    expect(screen.getByLabelText(/SQL WHERE predicate for public\.patients/i)).toHaveValue('');
    expect(screen.queryByTestId('table-filter-pushdown-banner')).not.toBeInTheDocument();
  });

  it('starts the filter input accessible name with the visible Table Filter label', () => {
    render(<Harness sourceConnection={PG_SOURCE} />);

    const input = screen.getByRole('textbox', {
      name: /^Table Filter SQL WHERE predicate for public\.patients$/i,
    });
    expect(input).not.toHaveAttribute('aria-label');
  });

  it('restores focus to the filter input when Clear unmounts', () => {
    render(<Harness initialValue="status = 'active'" sourceConnection={PG_SOURCE} />);

    const input = screen.getByLabelText(/SQL WHERE predicate for public\.patients/i);
    const clearButton = screen.getByRole('button', { name: 'Clear table filter' });
    clearButton.focus();
    expect(clearButton).toHaveFocus();

    fireEvent.click(clearButton);

    expect(screen.queryByRole('button', { name: 'Clear table filter' })).not.toBeInTheDocument();
    expect(input).toHaveFocus();
  });

  it('keeps a persistent polite role="status" region mounted and announces valid banners', () => {
    const { rerender } = render(<Harness sourceConnection={PG_SOURCE} />);

    const statusRegion = screen.getByRole('status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toBeEmptyDOMElement();

    const input = screen.getByLabelText(/SQL WHERE predicate for public\.patients/i);
    fireEvent.change(input, { target: { value: "status = 'active'" } });
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));

    expect(statusRegion).toHaveTextContent(/SQL pushdown active on PostgreSQL/i);
    expect(screen.getByTestId('table-filter-pushdown-banner')).toContainElement(statusRegion);

    rerender(<Harness sourceConnection={MSSQL_SOURCE} />);
    expect(statusRegion).toHaveTextContent(/Evaluated in worker after extraction/i);
    expect(screen.getByTestId('table-filter-worker-banner')).toContainElement(statusRegion);
  });

  it('wires aria-describedby and aria-invalid to the role="alert" error banner', () => {
    render(<Harness sourceConnection={PG_SOURCE} />);

    const input = screen.getByLabelText(/SQL WHERE predicate for public\.patients/i);
    fireEvent.change(input, { target: { value: "unknown_col = 'x'" } });
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/unknown column/i);
    expect(alert.id).toBeTruthy();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAttribute('aria-describedby', alert.id);
    expect(screen.getByTestId('table-filter-error-banner')).toContainElement(alert);
  });

  it('does not suppress the global focus-visible outline with focus:outline-hidden or low-contrast rings', () => {
    render(<Harness sourceConnection={PG_SOURCE} />);

    const input = screen.getByLabelText(/SQL WHERE predicate for public\.patients/i);
    expect(input.className).not.toContain('focus:outline-hidden');
    expect(input.className).not.toContain('focus:ring-indigo-200');
    expect(input.className).not.toContain('focus:ring-rose-200');
  });

  it('hides Clear when read-only or when the filter only contains whitespace', () => {
    const { unmount } = render(
      <Harness initialValue="status = 'active'" editable={false} sourceConnection={PG_SOURCE} />,
    );

    const input = screen.getByLabelText(/SQL WHERE predicate for public\.patients/i);
    expect(input).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Clear table filter' })).not.toBeInTheDocument();

    unmount();
    render(<Harness initialValue="   " editable={true} sourceConnection={PG_SOURCE} />);
    expect(screen.queryByRole('button', { name: 'Clear table filter' })).not.toBeInTheDocument();
  });
});
