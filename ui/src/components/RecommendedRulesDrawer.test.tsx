import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { Policy, PolicyDefinition, PolicyPrivacySummaryResponse } from '../api/types';
import { SessionProvider } from '../context/SessionContext';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { RecommendedRulesDrawer, type AppliedRecommendedRule } from './RecommendedRulesDrawer';

const SAMPLE_POLICY: Policy = {
  id: 'pol-test-1',
  connection_id: 'conn-1',
  sink_id: 'sink-1',
  name: 'clinical-lower-env',
  description: 'Synthetic clinical policy',
  environment: 'lower-env',
  target_mode: 'lake',
  latest_version: 1,
  archived_at: null,
  created_by: 'casey.admin',
  created_at: '2026-04-01T00:00:00Z',
};

const SAMPLE_DEFINITION: PolicyDefinition = {
  tables: [
    {
      schema_name: 'dbo',
      table_name: 'Patients',
      mode: 'de_identify',
      columns: [{ column: 'mrn', action: 'keep', classification: 'phi.direct' }],
      rows: [],
    },
  ],
};

const SAMPLE_SUMMARY: PolicyPrivacySummaryResponse = {
  policy_id: 'pol-test-1',
  environment: 'lower-env',
  snapshot_id: 'snap-1',
  total_columns: 1,
  protected_columns: 0,
  protected_pct: 0,
  at_risk_columns: 1,
  at_risk_pct: 100,
  not_sensitive_columns: 0,
  not_sensitive_pct: 0,
  total_recommendations: 1,
  tables: [],
  columns: [],
  recommendation_groups: [
    {
      label: 'phi.direct',
      column_count: 1,
      recommended_action: 'tokenize',
      v1_action: 'tokenize',
      items: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          table_ref: 'dbo.Patients',
          column_name: 'mrn',
          logical_type: 'utf8',
          label: 'phi.direct',
          label_source: 'approved',
          current_action: 'keep',
          recommended_action: 'tokenize',
          v1_action: 'tokenize',
          rationale: 'Direct PHI identifier requires tokenization.',
          confidence_score: 0.99,
          detector: 'mrn_pattern',
        },
      ],
    },
  ],
};

function renderDrawer(options?: {
  canPreview?: boolean;
  onApplyRules?: (rules: readonly AppliedRecommendedRule[]) => void;
}) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
      mutations: { retry: false },
    },
  });
  const session = issueMockSession('casey.admin');

  return render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider initialSession={session}>
        <RecommendedRulesDrawer
          open={true}
          openKey={1}
          policy={SAMPLE_POLICY}
          snapshotId="snap-1"
          definition={SAMPLE_DEFINITION}
          summary={SAMPLE_SUMMARY}
          canAuthor={true}
          editable={true}
          canPreview={options?.canPreview ?? false}
          onClose={vi.fn()}
          onApplyRules={options?.onApplyRules ?? vi.fn()}
        />
      </SessionProvider>
    </QueryClientProvider>,
  );
}

describe('RecommendedRulesDrawer', () => {
  it('uses semantic scrim backdrop classes in light and dark mode and preserves 480px width', () => {
    renderDrawer();

    const backdrop = screen.getByRole('presentation');
    expect(backdrop).toHaveClass('justify-end', 'bg-scrim/40', 'dark:bg-scrim/60');
    expect(backdrop).not.toHaveClass('bg-slate-900/25');

    const dialog = screen.getByTestId('recommended-rules-drawer');
    expect(dialog).toHaveClass('max-w-[480px]', 'border-l', 'border-outline');
  });

  it('renders the collapsed recommended_action badge outside the toggle button while preserving aria-expanded and Expand/Collapse naming', async () => {
    const user = userEvent.setup();
    renderDrawer();

    const group = screen.getByTestId('recommendation-group-phi.direct');
    const collapseButton = within(group).getByRole('button', {
      name: 'Collapse phi.direct group',
    });
    expect(collapseButton).toHaveAttribute('aria-expanded', 'true');
    expect(collapseButton).toHaveTextContent('');

    await user.click(collapseButton);

    const expandButton = within(group).getByRole('button', {
      name: 'Expand phi.direct group',
    });
    expect(expandButton).toHaveAttribute('aria-expanded', 'false');
    // Icon-only toggle button must not contain visible recommended_action text (WCAG 2.2 SC 2.5.3).
    expect(expandButton).toHaveTextContent('');

    // The recommended_action status pill renders visibly as a sibling outside the button.
    const actionBadge = within(group).getByText('tokenize');
    expect(actionBadge).toBeVisible();
    expect(expandButton).not.toContainElement(actionBadge);
    expect(actionBadge.parentElement).toContainElement(expandButton);

    // Legitimate aria-label on the unlabeled group checkbox remains intact.
    expect(
      within(group).getByRole('checkbox', { name: 'Select all phi.direct recommendations' }),
    ).toBeInTheDocument();
  });

  it('shows the key selector and passes key_name on preview and apply for fake and date_shift actions', async () => {
    const user = userEvent.setup();
    const previewPayloads: Array<{
      table_rule: { columns: Array<{ action: string; key_name?: string | null }> };
    }> = [];
    const onApplyRules = vi.fn();

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, async ({ request }) => {
        const body = (await request.json()) as {
          table_rule: { columns: Array<{ action: string; key_name?: string | null }> };
        };
        previewPayloads.push(body);
        return HttpResponse.json({
          policy_id: SAMPLE_POLICY.id,
          snapshot_id: 'snap-1',
          schema_name: 'dbo',
          table_name: 'Patients',
          sample_rows: 1,
          used_unmasked: false,
          columns: [
            {
              column: 'mrn',
              action: body.table_rule.columns[0]?.action ?? 'fake',
              dropped: false,
              samples: [{ before: '***-4821', after: 'FAKE-9912' }],
            },
          ],
        });
      }),
    );

    renderDrawer({ canPreview: true, onApplyRules });

    const row = screen.getByTestId('recommendation-row-dbo.Patients.mrn');
    const actionSelect = within(row).getByLabelText('Recommended action for dbo.Patients.mrn');

    // Switch to fake -> key selector stays visible and populates available keys.
    await user.selectOptions(actionSelect, 'fake');
    const keySelect = await within(row).findByLabelText('Tokenization key for dbo.Patients.mrn');
    await waitFor(() => {
      expect(
        within(keySelect).getByRole('option', { name: 'patient-token-key' }),
      ).toBeInTheDocument();
    });
    await user.selectOptions(keySelect, 'patient-token-key');

    // Masked preview sends the selected key_name for fake.
    await user.click(within(row).getByRole('button', { name: /preview masked output/i }));
    await waitFor(() => expect(previewPayloads).toHaveLength(1));
    expect(previewPayloads[0]?.table_rule.columns[0]).toMatchObject({
      action: 'fake',
      key_name: 'patient-token-key',
    });

    // Switch to date_shift -> key selector remains visible and preserves the chosen key on apply.
    await user.selectOptions(actionSelect, 'date_shift');
    expect(within(row).getByLabelText('Tokenization key for dbo.Patients.mrn')).toHaveValue(
      'patient-token-key',
    );
    await user.click(screen.getByRole('button', { name: /apply 1 rule/i }));
    expect(onApplyRules).toHaveBeenCalledWith([
      expect.objectContaining({
        schema_name: 'dbo',
        table_name: 'Patients',
        column_name: 'mrn',
        action: 'date_shift',
        key_name: 'patient-token-key',
      }),
    ]);

    // Switch to null -> key selector is hidden and key_name is cleared on apply.
    await user.selectOptions(actionSelect, 'null');
    expect(
      within(row).queryByLabelText('Tokenization key for dbo.Patients.mrn'),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /apply 1 rule/i }));
    expect(onApplyRules).toHaveBeenLastCalledWith([
      expect.objectContaining({
        action: 'null',
        key_name: null,
      }),
    ]);
  });
});
