import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import type { PolicyColumnRule, PolicyPreviewResponse, PolicyTableRule } from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { SessionProvider } from '../context/SessionContext';
import { POLICY_CLINICAL } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { TablePreviewPanel } from './TablePreviewPanel';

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
}: {
  initialRule?: PolicyTableRule;
  policyId?: string;
  username?: string;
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
        onUpdateColumn={(colName, patch: Partial<PolicyColumnRule>) => {
          setRule((prev) => ({
            ...prev,
            columns: prev.columns.map((c) => (c.column === colName ? { ...c, ...patch } : c)),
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
});
