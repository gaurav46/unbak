import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type {
  ClassificationLabel,
  Policy,
  PolicyDefinition,
  PolicyPrivacySummaryResponse,
  RecommendedColumnRule,
  SecretRef,
  SensitivityRecommendationGroup,
} from '../api/types';
import { SessionProvider } from '../context/SessionContext';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import type * as FormControlsModule from './FormControls';
import { RecommendedRulesDrawer, type AppliedRecommendedRule } from './RecommendedRulesDrawer';

const checkboxRenderCounts = new Map<string, number>();

vi.mock('./FormControls', async (importOriginal) => {
  const actual = await importOriginal<typeof FormControlsModule>();
  const TrackedCheckbox = (props: FormControlsModule.CheckboxProps) => {
    const label = props['aria-label'];
    if (label) {
      checkboxRenderCounts.set(label, (checkboxRenderCounts.get(label) ?? 0) + 1);
    }
    return <actual.Checkbox {...props} />;
  };
  return {
    ...actual,
    Checkbox: TrackedCheckbox,
  };
});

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
  similar_column_groups: [],
};

function renderDrawer(options?: {
  canPreview?: boolean;
  onApplyRules?: (rules: readonly AppliedRecommendedRule[]) => void;
  summary?: PolicyPrivacySummaryResponse;
  definition?: PolicyDefinition;
  initialKeys?: SecretRef[];
}) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
      mutations: { retry: false },
    },
  });
  if (options?.initialKeys) {
    queryClient.setQueryData(['keys'], options.initialKeys);
  }
  const session = issueMockSession('casey.admin');

  return render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider initialSession={session}>
        <RecommendedRulesDrawer
          open={true}
          openKey={1}
          policy={SAMPLE_POLICY}
          snapshotId="snap-1"
          definition={options?.definition ?? SAMPLE_DEFINITION}
          summary={options?.summary ?? SAMPLE_SUMMARY}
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

const BENCHMARK_LABELS: readonly ClassificationLabel[] = [
  'phi.direct',
  'phi.quasi',
  'pii',
  'secret',
  'confidential',
];

function buildLargeRecommendationFixture(columnCount: number, keyCount: number) {
  const groups = new Map<ClassificationLabel, RecommendedColumnRule[]>();
  for (const label of BENCHMARK_LABELS) groups.set(label, []);

  for (let i = 0; i < columnCount; i += 1) {
    const label = BENCHMARK_LABELS[i % BENCHMARK_LABELS.length]!;
    groups.get(label)!.push({
      schema_name: 'dbo',
      table_name: `Table_${i % 10}`,
      table_ref: `dbo.Table_${i % 10}`,
      column_name: `col_${i}`,
      logical_type: 'utf8',
      label,
      label_source: 'approved',
      current_action: 'keep',
      recommended_action: 'tokenize',
      v1_action: 'tokenize',
      rationale: 'Synthetic high-scale recommendation column.',
      confidence_score: 0.95,
      detector: 'synthetic_detector',
    });
  }

  const recommendation_groups: SensitivityRecommendationGroup[] = BENCHMARK_LABELS.map((label) => {
    const items = groups.get(label)!;
    return {
      label,
      column_count: items.length,
      recommended_action: 'tokenize',
      v1_action: 'tokenize',
      items,
    };
  });

  const summary: PolicyPrivacySummaryResponse = {
    ...SAMPLE_SUMMARY,
    total_columns: columnCount,
    at_risk_columns: columnCount,
    total_recommendations: columnCount,
    recommendation_groups,
  };

  const definition: PolicyDefinition = {
    tables: Array.from({ length: 10 }, (_, idx) => ({
      schema_name: 'dbo',
      table_name: `Table_${idx}`,
      mode: 'de_identify' as const,
      columns: [],
      rows: [],
    })),
  };

  const keys: SecretRef[] = Array.from({ length: keyCount }, (_, idx) => ({
    id: `tok-key-${idx}`,
    name: `token-key-${idx}`,
    purpose: 'tokenization',
    kek_id: 'kek-primary-2026',
    algorithm: 'AES-256-GCM',
    version: 1,
    created_by: 'admin-1',
    created_at: '2026-04-01T00:00:00Z',
    rotated_at: null,
    used_by: [],
  }));

  return { summary, definition, keys };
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

  it('virtualizes 500 recommended columns with 20 tokenization keys while preserving selection, overrides, and off-screen apply', async () => {
    const user = userEvent.setup();
    const onApplyRules = vi.fn();
    const { summary, definition, keys } = buildLargeRecommendationFixture(500, 20);
    server.use(http.get(`${API_BASE}/keys`, () => HttpResponse.json(keys)));

    const { container } = renderDrawer({
      summary,
      definition,
      initialKeys: keys,
      onApplyRules,
    });

    const list = screen.getByTestId('recommended-rules-list');
    expect(list).toBeInTheDocument();

    // Mounted rows must stay bounded to viewport + overscan rather than mounting all 500 rows.
    const mountedRows = container.querySelectorAll('[data-testid^="recommendation-row-"]');
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThan(30);

    // Off-screen tail item is not mounted in the DOM.
    expect(screen.queryByTestId('recommendation-row-dbo.Table_9.col_499')).not.toBeInTheDocument();

    // Uncheck the first visible item and verify total selection count updates.
    const firstRow = screen.getByTestId('recommendation-row-dbo.Table_0.col_0');
    await user.click(within(firstRow).getByRole('checkbox', { name: 'Select dbo.Table_0.col_0' }));
    expect(screen.getByTestId('recommended-rules-selection-count')).toHaveTextContent(
      '499 of 500 rules selected',
    );

    // Override action and tokenization key on the second visible item.
    const secondRow = screen.getByTestId('recommendation-row-dbo.Table_5.col_5');
    await user.selectOptions(
      within(secondRow).getByLabelText('Recommended action for dbo.Table_5.col_5'),
      'fake',
    );
    await user.selectOptions(
      within(secondRow).getByLabelText('Tokenization key for dbo.Table_5.col_5'),
      'token-key-12',
    );

    // Applying submits all 499 selected rules, including unmounted off-screen columns.
    await user.click(screen.getByTestId('recommended-rules-apply-btn'));
    expect(onApplyRules).toHaveBeenCalledTimes(1);
    const applied = onApplyRules.mock.calls[0]?.[0] as readonly AppliedRecommendedRule[];
    expect(applied).toHaveLength(499);
    expect(applied.find((r) => r.column_name === 'col_0')).toBeUndefined();
    expect(applied.find((r) => r.column_name === 'col_5')).toMatchObject({
      action: 'fake',
      key_name: 'token-key-12',
    });
    expect(applied.find((r) => r.column_name === 'col_499')).toMatchObject({
      schema_name: 'dbo',
      table_name: 'Table_9',
      column_name: 'col_499',
      action: 'tokenize',
      key_name: 'token-key-0',
    });
  });

  it('does not re-render unaffected visible rows when toggling a single row checkbox', async () => {
    const user = userEvent.setup();
    const { summary, definition, keys } = buildLargeRecommendationFixture(10, 4);
    server.use(http.get(`${API_BASE}/keys`, () => HttpResponse.json(keys)));

    renderDrawer({
      summary,
      definition,
      initialKeys: keys,
    });

    // Confirm multiple visible rows and groups are mounted in the initial viewport.
    expect(screen.getByTestId('recommendation-row-dbo.Table_0.col_0')).toBeInTheDocument();
    expect(screen.getByTestId('recommendation-row-dbo.Table_5.col_5')).toBeInTheDocument();
    expect(screen.getByTestId('recommendation-group-phi.quasi')).toBeInTheDocument();

    // Wait for any initial query settling before taking render baseline.
    await waitFor(() => {
      expect(checkboxRenderCounts.get('Select dbo.Table_0.col_0')).toBeGreaterThan(0);
    });
    checkboxRenderCounts.clear();

    // Toggle only dbo.Table_0.col_0 (in phi.direct).
    await user.click(screen.getByRole('checkbox', { name: 'Select dbo.Table_0.col_0' }));

    // The toggled row and its own group header (mixed state) re-render.
    expect(checkboxRenderCounts.get('Select dbo.Table_0.col_0')).toBe(1);
    expect(checkboxRenderCounts.get('Select all phi.direct recommendations')).toBe(1);

    // Unaffected sibling visible row in the same group and unaffected other group header do not re-render.
    expect(checkboxRenderCounts.get('Select dbo.Table_5.col_5') ?? 0).toBe(0);
    expect(checkboxRenderCounts.get('Select all phi.quasi recommendations') ?? 0).toBe(0);
  });

  it('renders the empty state inside a scrollable region when there are no recommendation groups', () => {
    renderDrawer({
      summary: {
        ...SAMPLE_SUMMARY,
        total_recommendations: 0,
        recommendation_groups: [],
      },
    });

    expect(
      screen.getByText('No unprotected sensitive columns require recommendations.'),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('recommended-rules-list')).not.toBeInTheDocument();
    expect(screen.getByTestId('recommended-rules-apply-btn')).toBeDisabled();
  });
});
