import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { Policy, PolicyDefinition, PolicyPrivacySummaryResponse } from '../api/types';
import { SessionProvider } from '../context/SessionContext';
import { issueMockSession } from '../mocks/handlers';
import { RecommendedRulesDrawer } from './RecommendedRulesDrawer';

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

function renderDrawer() {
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
          canPreview={false}
          onClose={vi.fn()}
          onApplyRules={vi.fn()}
        />
      </SessionProvider>
    </QueryClientProvider>,
  );
}

describe('RecommendedRulesDrawer', () => {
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
});
