import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { API_BASE, setBearerToken, validatePolicyPredicate } from '../api/client';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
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
  beforeEach(() => {
    setBearerToken(issueMockSession('alex.steward').accessToken);
  });

  afterEach(() => {
    setBearerToken(null);
  });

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

  it('updates validation reactively as the user types without requiring Validate or Enter', () => {
    render(<Harness sourceConnection={PG_SOURCE} />);

    const input = screen.getByLabelText(/SQL WHERE predicate for public\.patients/i);
    fireEvent.change(input, { target: { value: "status = 'active'" } });
    expect(screen.getByTestId('table-filter-pushdown-banner')).toHaveTextContent(
      /valid predicate/i,
    );

    fireEvent.change(input, { target: { value: "status = 'active' AND bad_col = 1" } });
    expect(screen.getByTestId('table-filter-error-banner')).toHaveTextContent(/unknown column/i);
    expect(screen.queryByTestId('table-filter-pushdown-banner')).not.toBeInTheDocument();
  });

  it('revalidates existing predicates immediately when catalogColumnNames loads after mount', () => {
    const { rerender } = render(
      <Harness
        initialValue="ghost_col = 'active'"
        catalogColumnNames={[]}
        sourceConnection={PG_SOURCE}
      />,
    );

    // Before catalog columns load, syntax is valid and column check is deferred.
    expect(screen.getByTestId('table-filter-pushdown-banner')).toBeInTheDocument();

    // Once catalog columns arrive, the stale valid badge is replaced with an unknown-column error.
    rerender(
      <Harness
        initialValue="ghost_col = 'active'"
        catalogColumnNames={['id', 'status']}
        sourceConnection={PG_SOURCE}
      />,
    );
    expect(screen.queryByTestId('table-filter-pushdown-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('table-filter-error-banner')).toHaveTextContent(
      /Unknown column "ghost_col" in public\.patients\./i,
    );
  });

  it('validates Rust RLIKE inline flags via the server endpoint and rejects JS lookarounds', async () => {
    render(<Harness sourceConnection={PG_SOURCE} />);

    const input = screen.getByLabelText(/SQL WHERE predicate for public\.patients/i);
    fireEvent.change(input, { target: { value: "status RLIKE '(?i)^active$'" } });

    expect(screen.getByTestId('table-filter-checking-banner')).toHaveTextContent(
      /Validating RLIKE pattern/i,
    );

    await waitFor(() => {
      expect(screen.getByTestId('table-filter-pushdown-banner')).toHaveTextContent(
        /valid predicate/i,
      );
    });

    fireEvent.change(input, { target: { value: "status RLIKE '(?=foo)bar'" } });
    await waitFor(() => {
      expect(screen.getByTestId('table-filter-error-banner')).toHaveTextContent(
        /lookahead|look-around|invalid rlike/i,
      );
    });
  });

  it('ignores out-of-order server responses during rapid RLIKE edits', async () => {
    const firstResolver: { current: ((res: Response) => void) | null } = { current: null };
    let callCount = 0;

    server.use(
      http.post(`${API_BASE}/policies/validate-predicate`, async ({ request }) => {
        callCount += 1;
        const body = (await request.json()) as { predicate: string };
        if (callCount === 1) {
          return new Promise<Response>((resolve) => {
            firstResolver.current = resolve;
          });
        }
        return HttpResponse.json({
          valid: body.predicate.includes('active'),
          error: body.predicate.includes('active') ? undefined : 'stale error',
          referenced_columns: ['status'],
        });
      }),
    );

    render(<Harness sourceConnection={PG_SOURCE} />);
    const input = screen.getByLabelText(/SQL WHERE predicate for public\.patients/i);

    // Trigger first RLIKE request immediately via Validate button.
    fireEvent.change(input, { target: { value: "status RLIKE '(?=slow)bar'" } });
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));
    await waitFor(() => {
      expect(firstResolver.current).not.toBeNull();
    });

    // User rapidly edits to a valid RLIKE pattern and validates before the first response returns.
    fireEvent.change(input, { target: { value: "status RLIKE '(?i)^active$'" } });
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));

    await waitFor(() => {
      expect(screen.getByTestId('table-filter-pushdown-banner')).toBeInTheDocument();
    });

    // Now resolve the stale first request with an error; UI must ignore it.
    firstResolver.current?.(
      HttpResponse.json({
        valid: false,
        error: 'stale lookahead error',
        referenced_columns: [],
      }),
    );

    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByTestId('table-filter-pushdown-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('table-filter-error-banner')).not.toBeInTheDocument();
  });

  it('shows a warning fallback instead of valid when the validation endpoint is unreachable', async () => {
    server.use(
      http.post(`${API_BASE}/policies/validate-predicate`, () =>
        HttpResponse.json(
          { error: { code: 'SERVER_UNREACHABLE', message: 'Service unavailable' } },
          { status: 503 },
        ),
      ),
    );

    render(<Harness sourceConnection={PG_SOURCE} />);
    const input = screen.getByLabelText(/SQL WHERE predicate for public\.patients/i);
    fireEvent.change(input, { target: { value: "status RLIKE '(?i)^active$'" } });
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));

    await waitFor(() => {
      expect(screen.getByTestId('table-filter-warning-banner')).toHaveTextContent(
        /Could not verify RLIKE pattern/i,
      );
    });
    expect(screen.queryByTestId('table-filter-pushdown-banner')).not.toBeInTheDocument();
  });

  it('distinguishes HTTP 403 errors from network unreachability', async () => {
    server.use(
      http.post(`${API_BASE}/policies/validate-predicate`, () =>
        HttpResponse.json(
          { error: { code: 'forbidden', message: 'Missing catalog:read permission' } },
          { status: 403 },
        ),
      ),
    );

    render(<Harness sourceConnection={PG_SOURCE} />);
    const input = screen.getByLabelText(/SQL WHERE predicate for public\.patients/i);
    fireEvent.change(input, { target: { value: "status RLIKE '(?i)^active$'" } });
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));

    await waitFor(() => {
      const banner = screen.getByTestId('table-filter-warning-banner');
      expect(banner).toHaveTextContent(/HTTP 403/i);
      expect(banner).toHaveTextContent(/Missing catalog:read permission/i);
      expect(banner).not.toHaveTextContent(/Check your connection/i);
    });
    expect(screen.queryByTestId('table-filter-pushdown-banner')).not.toBeInTheDocument();
  });

  it('surfaces HTTP 413 and 422 rejections as invalid predicate errors rather than unreachable warnings', async () => {
    server.use(
      http.post(`${API_BASE}/policies/validate-predicate`, () =>
        HttpResponse.json(
          { error: { code: 'payload_too_large', message: 'Predicate payload exceeds 128 KiB' } },
          { status: 413 },
        ),
      ),
    );

    render(<Harness sourceConnection={PG_SOURCE} />);
    const input = screen.getByLabelText(/SQL WHERE predicate for public\.patients/i);
    fireEvent.change(input, { target: { value: "status RLIKE '(?i)^active$'" } });
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));

    await waitFor(() => {
      const banner = screen.getByTestId('table-filter-error-banner');
      expect(banner).toHaveTextContent(/HTTP 413/i);
      expect(banner).toHaveTextContent(/Predicate payload exceeds 128 KiB/i);
    });
    expect(screen.queryByTestId('table-filter-warning-banner')).not.toBeInTheDocument();

    server.use(
      http.post(`${API_BASE}/policies/validate-predicate`, () =>
        HttpResponse.json(
          { error: { code: 'unprocessable_entity', message: 'Malformed predicate payload' } },
          { status: 422 },
        ),
      ),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));
    await waitFor(() => {
      const banner = screen.getByTestId('table-filter-error-banner');
      expect(banner).toHaveTextContent(/HTTP 422/i);
      expect(banner).toHaveTextContent(/Malformed predicate payload/i);
    });
    expect(screen.queryByTestId('table-filter-warning-banner')).not.toBeInTheDocument();
  });

  it('returns sorted referenced_columns from the MSW handler on unknown-column errors', async () => {
    const res = await validatePolicyPredicate({
      predicate: "zebra = 'x' AND status = 'active' AND alpha = 1",
      columns: ['id', 'status'],
      table_name: 'public.patients',
    });
    expect(res.valid).toBe(false);
    expect(res.error).toMatch(/Unknown columns "zebra", "alpha" in public\.patients\./);
    expect(res.referenced_columns).toEqual(['alpha', 'status', 'zebra']);
  });
});
