import { useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  policy?: Policy;
  canPreview?: boolean;
  isSyncing?: boolean;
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
  const onClose = vi.fn();
  const onApplyRules = options?.onApplyRules ?? vi.fn();

  const buildTree = (overrides?: {
    policy?: Policy;
    summary?: PolicyPrivacySummaryResponse;
    isSyncing?: boolean;
  }) => (
    <QueryClientProvider client={queryClient}>
      <SessionProvider initialSession={session}>
        <RecommendedRulesDrawer
          open={true}
          openKey={1}
          policy={overrides?.policy ?? options?.policy ?? SAMPLE_POLICY}
          snapshotId="snap-1"
          definition={options?.definition ?? SAMPLE_DEFINITION}
          summary={overrides?.summary ?? options?.summary ?? SAMPLE_SUMMARY}
          canAuthor={true}
          editable={true}
          canPreview={options?.canPreview ?? false}
          isSyncing={overrides?.isSyncing ?? options?.isSyncing ?? false}
          onClose={onClose}
          onApplyRules={onApplyRules}
        />
      </SessionProvider>
    </QueryClientProvider>
  );

  const result = render(buildTree());
  return {
    ...result,
    rerenderDrawer: (overrides: {
      policy?: Policy;
      summary?: PolicyPrivacySummaryResponse;
      isSyncing?: boolean;
    }) => result.rerender(buildTree(overrides)),
  };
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
    storage_backend: 'internal_envelope',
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

    // The recommended_action status pill renders visibly as a sibling outside the button using plain-language labels.
    const actionBadge = within(group).getByText('Tokenize');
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

  it('enforces lower-env action rules with plain-language labels and keeps all actions enabled in prod-analytics', async () => {
    const user = userEvent.setup();
    const multiLabelSummary: PolicyPrivacySummaryResponse = {
      ...SAMPLE_SUMMARY,
      total_columns: 4,
      at_risk_columns: 4,
      total_recommendations: 4,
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
              rationale: 'Direct PHI',
              confidence_score: 0.99,
              detector: 'mrn_pattern',
            },
          ],
        },
        {
          label: 'free_text_possible_phi',
          column_count: 1,
          recommended_action: 'redact',
          v1_action: 'redact',
          items: [
            {
              schema_name: 'dbo',
              table_name: 'Notes',
              table_ref: 'dbo.Notes',
              column_name: 'clinical_note',
              logical_type: 'utf8',
              label: 'free_text_possible_phi',
              label_source: 'approved',
              current_action: 'keep',
              recommended_action: 'redact',
              v1_action: 'redact',
              rationale: 'Free-text PHI',
              confidence_score: 0.92,
              detector: 'free_text',
            },
          ],
        },
        {
          label: 'secret',
          column_count: 1,
          recommended_action: 'null',
          v1_action: 'null',
          items: [
            {
              schema_name: 'dbo',
              table_name: 'ApiCredentials',
              table_ref: 'dbo.ApiCredentials',
              column_name: 'api_token',
              logical_type: 'utf8',
              label: 'secret',
              label_source: 'approved',
              current_action: 'keep',
              recommended_action: 'null',
              v1_action: 'null',
              rationale: 'Secret credential',
              confidence_score: 0.98,
              detector: 'secret_token',
            },
          ],
        },
        {
          label: 'phi.quasi',
          column_count: 1,
          recommended_action: 'date_shift',
          v1_action: 'date_shift',
          items: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              column_name: 'birth_date',
              logical_type: 'date32',
              label: 'phi.quasi',
              label_source: 'approved',
              current_action: 'keep',
              recommended_action: 'date_shift',
              v1_action: 'date_shift',
              rationale: 'Quasi-identifier date',
              confidence_score: 0.95,
              detector: 'dob_pattern',
            },
          ],
        },
      ],
    };

    const { unmount } = renderDrawer({ summary: multiLabelSummary });

    // phi.direct: generalize blocked, redact enabled, plain-language labels used.
    const mrnSelect = screen.getByLabelText('Recommended action for dbo.Patients.mrn');
    expect(
      within(mrnSelect).getByRole('option', { name: 'Generalize (blocked in lower-env)' }),
    ).toBeDisabled();
    expect(within(mrnSelect).getByRole('option', { name: 'Redact' })).toBeEnabled();
    expect(within(mrnSelect).getByRole('option', { name: 'Date Shift' })).toBeEnabled();

    // free_text_possible_phi: generalize blocked, redact enabled.
    const noteSelect = screen.getByLabelText('Recommended action for dbo.Notes.clinical_note');
    expect(
      within(noteSelect).getByRole('option', { name: 'Generalize (blocked in lower-env)' }),
    ).toBeDisabled();
    expect(within(noteSelect).getByRole('option', { name: 'Redact' })).toBeEnabled();

    // secret: both generalize and redact blocked.
    const secretSelect = screen.getByLabelText(
      'Recommended action for dbo.ApiCredentials.api_token',
    );
    expect(
      within(secretSelect).getByRole('option', { name: 'Generalize (blocked in lower-env)' }),
    ).toBeDisabled();
    expect(
      within(secretSelect).getByRole('option', { name: 'Redact (blocked in lower-env)' }),
    ).toBeDisabled();
    expect(within(secretSelect).getByRole('option', { name: 'Null' })).toBeEnabled();
    expect(within(secretSelect).getByRole('option', { name: 'Drop' })).toBeEnabled();

    // phi.quasi: all protective actions enabled and collapsed badge renders formatted label ("Date Shift").
    const dobSelect = screen.getByLabelText('Recommended action for dbo.Patients.birth_date');
    expect(within(dobSelect).getByRole('option', { name: 'Generalize' })).toBeEnabled();
    expect(within(dobSelect).getByRole('option', { name: 'Redact' })).toBeEnabled();

    const quasiGroup = screen.getByTestId('recommendation-group-phi.quasi');
    await user.click(within(quasiGroup).getByRole('button', { name: 'Collapse phi.quasi group' }));
    expect(within(quasiGroup).getByText('Date Shift')).toBeVisible();

    unmount();

    // prod-analytics keeps all protective actions enabled without lower-env blocking.
    renderDrawer({
      policy: { ...SAMPLE_POLICY, environment: 'prod-analytics' },
      summary: { ...multiLabelSummary, environment: 'prod-analytics' },
    });
    const prodSecretSelect = screen.getByLabelText(
      'Recommended action for dbo.ApiCredentials.api_token',
    );
    expect(within(prodSecretSelect).getByRole('option', { name: 'Generalize' })).toBeEnabled();
    expect(within(prodSecretSelect).getByRole('option', { name: 'Redact' })).toBeEnabled();
  });

  it('falls back from forbidden lower-env backend recommendations and ignores forbidden overrides', async () => {
    const user = userEvent.setup();
    const onApplyRules = vi.fn();
    const unsafeSummary: PolicyPrivacySummaryResponse = {
      ...SAMPLE_SUMMARY,
      total_columns: 2,
      at_risk_columns: 2,
      total_recommendations: 2,
      recommendation_groups: [
        {
          label: 'phi.direct',
          column_count: 1,
          recommended_action: 'generalize',
          v1_action: 'generalize',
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
              recommended_action: 'generalize',
              v1_action: 'generalize',
              rationale: 'Unexpected generalize',
              confidence_score: 0.99,
              detector: 'mrn_pattern',
            },
          ],
        },
        {
          label: 'secret',
          column_count: 1,
          recommended_action: 'redact',
          v1_action: 'redact',
          items: [
            {
              schema_name: 'dbo',
              table_name: 'ApiCredentials',
              table_ref: 'dbo.ApiCredentials',
              column_name: 'api_token',
              logical_type: 'utf8',
              label: 'secret',
              label_source: 'approved',
              current_action: 'keep',
              recommended_action: 'redact',
              v1_action: 'redact',
              rationale: 'Unexpected redact',
              confidence_score: 0.98,
              detector: 'secret_token',
            },
          ],
        },
      ],
    };

    renderDrawer({ summary: unsafeSummary, onApplyRules });

    const mrnSelect = screen.getByLabelText('Recommended action for dbo.Patients.mrn');
    const secretSelect = screen.getByLabelText(
      'Recommended action for dbo.ApiCredentials.api_token',
    );
    expect(mrnSelect).toHaveValue('tokenize');
    expect(secretSelect).toHaveValue('drop');

    // Programmatically attempting to select forbidden lower-env actions must be ignored.
    fireEvent.change(mrnSelect, { target: { value: 'generalize' } });
    fireEvent.change(secretSelect, { target: { value: 'redact' } });
    expect(mrnSelect).toHaveValue('tokenize');
    expect(secretSelect).toHaveValue('drop');

    await user.click(screen.getByTestId('recommended-rules-apply-btn'));
    expect(onApplyRules).toHaveBeenCalledWith([
      expect.objectContaining({ column_name: 'mrn', action: 'tokenize' }),
      expect.objectContaining({ column_name: 'api_token', action: 'drop' }),
    ]);
  });

  it('disables Apply and shows syncing notice while coverage is updating', () => {
    const onApplyRules = vi.fn();
    const { rerenderDrawer } = renderDrawer({ isSyncing: true, onApplyRules });

    expect(screen.getByTestId('recommended-rules-syncing-notice')).toHaveTextContent(
      /updating coverage/i,
    );
    const applyBtn = screen.getByTestId('recommended-rules-apply-btn');
    expect(applyBtn).not.toBeDisabled();
    expect(applyBtn).toHaveAttribute('aria-disabled', 'true');
    expect(applyBtn).not.toHaveAttribute('title');
    expect(applyBtn).toHaveAccessibleDescription('Waiting for coverage to finish updating');

    rerenderDrawer({ isSyncing: false });
    expect(screen.queryByTestId('recommended-rules-syncing-notice')).not.toBeInTheDocument();
    expect(applyBtn).toBeEnabled();
  });

  it('reconciles checked items and expanded groups on live summary updates while preserving user toggles', async () => {
    const user = userEvent.setup();
    const initialSummary: PolicyPrivacySummaryResponse = {
      ...SAMPLE_SUMMARY,
      total_columns: 3,
      at_risk_columns: 3,
      total_recommendations: 3,
      recommendation_groups: [
        {
          label: 'phi.direct',
          column_count: 2,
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
              rationale: 'Direct PHI',
              confidence_score: 0.99,
              detector: 'mrn_pattern',
            },
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              column_name: 'full_name',
              logical_type: 'utf8',
              label: 'phi.direct',
              label_source: 'approved',
              current_action: 'keep',
              recommended_action: 'fake',
              v1_action: 'fake',
              rationale: 'Direct PHI',
              confidence_score: 0.97,
              detector: 'name_pattern',
            },
          ],
        },
        {
          label: 'phi.quasi',
          column_count: 1,
          recommended_action: 'generalize',
          v1_action: 'generalize',
          items: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              column_name: 'zip_code',
              logical_type: 'utf8',
              label: 'phi.quasi',
              label_source: 'approved',
              current_action: 'keep',
              recommended_action: 'generalize',
              v1_action: 'generalize',
              rationale: 'Quasi-identifier',
              confidence_score: 0.95,
              detector: 'zip_pattern',
            },
          ],
        },
      ],
    };

    const { rerenderDrawer } = renderDrawer({ summary: initialSummary });

    // User unchecks mrn and collapses phi.quasi.
    await user.click(screen.getByRole('checkbox', { name: 'Select dbo.Patients.mrn' }));
    await user.click(screen.getByRole('button', { name: 'Collapse phi.quasi group' }));
    expect(screen.getByTestId('recommended-rules-selection-count')).toHaveTextContent(
      '2 of 3 rules selected',
    );

    // Live update: full_name resolved, ssn newly discovered in phi.direct, secret group newly discovered.
    const updatedSummary: PolicyPrivacySummaryResponse = {
      ...SAMPLE_SUMMARY,
      total_columns: 4,
      at_risk_columns: 4,
      total_recommendations: 4,
      recommendation_groups: [
        {
          label: 'phi.direct',
          column_count: 2,
          recommended_action: 'tokenize',
          v1_action: 'tokenize',
          items: [
            initialSummary.recommendation_groups[0]!.items[0]!,
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              column_name: 'ssn',
              logical_type: 'utf8',
              label: 'phi.direct',
              label_source: 'approved',
              current_action: 'keep',
              recommended_action: 'tokenize',
              v1_action: 'tokenize',
              rationale: 'Direct PHI',
              confidence_score: 0.99,
              detector: 'ssn_pattern',
            },
          ],
        },
        initialSummary.recommendation_groups[1]!,
        {
          label: 'secret',
          column_count: 1,
          recommended_action: 'drop',
          v1_action: 'drop',
          items: [
            {
              schema_name: 'dbo',
              table_name: 'ApiCredentials',
              table_ref: 'dbo.ApiCredentials',
              column_name: 'api_token',
              logical_type: 'utf8',
              label: 'secret',
              label_source: 'approved',
              current_action: 'keep',
              recommended_action: 'drop',
              v1_action: 'drop',
              rationale: 'Secret',
              confidence_score: 0.98,
              detector: 'secret_token',
            },
          ],
        },
      ],
    };

    rerenderDrawer({ summary: updatedSummary });

    // User's explicit uncheck on mrn and collapse on phi.quasi are preserved.
    expect(screen.getByRole('checkbox', { name: 'Select dbo.Patients.mrn' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Expand phi.quasi group' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    // Newly discovered ssn and secret group are auto-selected and auto-expanded.
    expect(screen.getByRole('checkbox', { name: 'Select dbo.Patients.ssn' })).toBeChecked();
    expect(
      screen.getByRole('checkbox', { name: 'Select dbo.ApiCredentials.api_token' }),
    ).toBeChecked();
    expect(screen.getByRole('button', { name: 'Collapse secret group' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    // Resolved full_name is pruned from selection count: ssn + zip_code + api_token = 3 of 4.
    expect(screen.getByTestId('recommended-rules-selection-count')).toHaveTextContent(
      '3 of 4 rules selected',
    );

    // Live update resolving every column clears checkedKeys and disables Apply cleanly.
    rerenderDrawer({
      summary: {
        ...SAMPLE_SUMMARY,
        total_recommendations: 0,
        recommendation_groups: [],
      },
    });
    expect(
      screen.getByText('No unprotected sensitive columns require recommendations.'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('recommended-rules-selection-count')).toHaveTextContent(
      '0 of 0 rules selected',
    );
    expect(screen.getByTestId('recommended-rules-apply-btn')).toBeDisabled();
  });

  it('displays bound preset badge and rationale, preselects preset key, and snapshots transform_params and preset_id on apply', async () => {
    const user = userEvent.setup();
    const onApplyRules = vi.fn();
    const presetId = '33333333-3333-3333-3333-333333333333';

    const presetSummary: PolicyPrivacySummaryResponse = {
      ...SAMPLE_SUMMARY,
      total_recommendations: 1,
      recommendation_groups: [
        {
          label: 'phi.direct',
          v1_action: 'tokenize_or_fake',
          recommended_action: 'tokenize',
          column_count: 1,
          items: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              column_name: 'mrn',
              logical_type: 'utf8',
              label: 'phi.direct',
              label_source: 'suggested',
              current_action: 'keep',
              v1_action: 'tokenize_or_fake',
              recommended_action: 'tokenize',
              recommended_key_name: 'mrn-custom-key',
              recommended_transform_params: { format_preserving: true },
              recommended_preset_id: presetId,
              recommended_preset_name: 'Tokenize Clinical MRN',
              detector: 'custom.member_mrn_ext',
              confidence_score: 0.96,
              rationale:
                'custom rule `custom.member_mrn_ext` bound preset `Tokenize Clinical MRN` applies `tokenize` with key `mrn-custom-key`',
            },
          ],
        },
      ],
    };

    renderDrawer({ summary: presetSummary, onApplyRules });

    const row = screen.getByTestId('recommendation-row-dbo.Patients.mrn');
    expect(
      within(row).getByTestId('recommendation-preset-badge-dbo.Patients.mrn'),
    ).toHaveTextContent('Preset: Tokenize Clinical MRN');
    expect(within(row).getByTestId('recommendation-rationale-dbo.Patients.mrn')).toHaveTextContent(
      /custom\.member_mrn_ext.*Tokenize Clinical MRN/i,
    );
    expect(within(row).getByLabelText('Tokenization key for dbo.Patients.mrn')).toHaveValue(
      'mrn-custom-key',
    );

    // Applying with preset action kept snapshots action, key_name, transform_params, and preset_id.
    await user.click(screen.getByTestId('recommended-rules-apply-btn'));
    expect(onApplyRules).toHaveBeenCalledWith([
      {
        schema_name: 'dbo',
        table_name: 'Patients',
        column_name: 'mrn',
        label: 'phi.direct',
        action: 'tokenize',
        key_name: 'mrn-custom-key',
        transform_params: { format_preserving: true },
        preset_id: presetId,
      },
    ]);

    // Switching action away from the bound preset clears preset_id and transform_params on apply.
    await user.selectOptions(
      within(row).getByLabelText('Recommended action for dbo.Patients.mrn'),
      'redact',
    );
    await user.click(screen.getByTestId('recommended-rules-apply-btn'));
    expect(onApplyRules).toHaveBeenLastCalledWith([
      {
        schema_name: 'dbo',
        table_name: 'Patients',
        column_name: 'mrn',
        label: 'phi.direct',
        action: 'redact',
        key_name: null,
      },
    ]);
  });

  it('displays exact action labels for all non-keep bound preset actions without falling back to Tokenize', () => {
    const presetCases = [
      { col: 'col_scramble', action: 'character_scramble', label: 'Character Scramble' },
      { col: 'col_constant', action: 'constant', label: 'Constant' },
      { col: 'col_noise', action: 'noise', label: 'Noise' },
      { col: 'col_custom_cat', action: 'custom_categorical', label: 'Custom Categorical' },
      { col: 'col_json', action: 'json_mask', label: 'JSON Mask' },
      { col: 'col_xml', action: 'xml_mask', label: 'XML Mask' },
      { col: 'col_regex', action: 'regex_mask', label: 'Regex Mask' },
    ] as const;

    const customActionSummary: PolicyPrivacySummaryResponse = {
      ...SAMPLE_SUMMARY,
      environment: 'prod-analytics',
      total_columns: presetCases.length,
      at_risk_columns: presetCases.length,
      total_recommendations: presetCases.length,
      recommendation_groups: [
        {
          label: 'pii',
          column_count: presetCases.length,
          recommended_action: 'json_mask',
          v1_action: 'tokenize_or_fake',
          items: presetCases.map((entry, idx) => ({
            schema_name: 'dbo',
            table_name: 'Records',
            table_ref: 'dbo.Records',
            column_name: entry.col,
            logical_type: 'utf8',
            label: 'pii',
            label_source: 'approved',
            current_action: 'keep',
            recommended_action: entry.action,
            recommended_preset_id: `00000000-0000-0000-0000-00000000000${idx + 1}`,
            recommended_preset_name: `Preset ${entry.label}`,
            v1_action: 'tokenize_or_fake',
            rationale: `Bound preset applies ${entry.action}`,
            confidence_score: 0.95,
            detector: `custom.${entry.action}`,
          })),
        },
      ],
    };

    renderDrawer({
      policy: { ...SAMPLE_POLICY, environment: 'prod-analytics' },
      summary: customActionSummary,
    });

    for (const entry of presetCases) {
      const select = screen.getByLabelText<HTMLSelectElement>(
        `Recommended action for dbo.Records.${entry.col}`,
      );
      expect(select.value).toBe(entry.action);
      expect(select.selectedOptions[0]?.textContent).toBe(entry.label);
    }
  });

  it('disables noise and categorical in lower-env for phi.direct, free_text_possible_phi, and secret rows and shows blocked hint', () => {
    const guardrailSummary: PolicyPrivacySummaryResponse = {
      ...SAMPLE_SUMMARY,
      total_columns: 3,
      at_risk_columns: 3,
      total_recommendations: 3,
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
              rationale: 'Direct PHI',
              confidence_score: 0.99,
              detector: 'mrn_pattern',
            },
          ],
        },
        {
          label: 'free_text_possible_phi',
          column_count: 1,
          recommended_action: 'drop',
          v1_action: 'drop',
          items: [
            {
              schema_name: 'dbo',
              table_name: 'Notes',
              table_ref: 'dbo.Notes',
              column_name: 'clinical_summary',
              logical_type: 'utf8',
              label: 'free_text_possible_phi',
              label_source: 'approved',
              current_action: 'keep',
              recommended_action: 'drop',
              v1_action: 'drop',
              rationale: 'Free text',
              confidence_score: 0.92,
              detector: 'free_text',
            },
          ],
        },
        {
          label: 'secret',
          column_count: 1,
          recommended_action: 'drop',
          v1_action: 'drop',
          items: [
            {
              schema_name: 'dbo',
              table_name: 'Secrets',
              table_ref: 'dbo.Secrets',
              column_name: 'api_key',
              logical_type: 'utf8',
              label: 'secret',
              label_source: 'approved',
              current_action: 'keep',
              recommended_action: 'drop',
              v1_action: 'drop',
              rationale: 'Secret',
              confidence_score: 0.98,
              detector: 'secret_key',
            },
          ],
        },
      ],
    };

    renderDrawer({ summary: guardrailSummary });

    for (const colRef of [
      'dbo.Patients.mrn',
      'dbo.Notes.clinical_summary',
      'dbo.Secrets.api_key',
    ]) {
      const select = screen.getByLabelText(`Recommended action for ${colRef}`);
      expect(
        within(select).getByRole('option', { name: 'Noise (blocked in lower-env)' }),
      ).toBeDisabled();
      expect(
        within(select).getByRole('option', { name: 'Categorical (blocked in lower-env)' }),
      ).toBeDisabled();
      expect(screen.getByTestId(`recommendation-blocked-hint-${colRef}`)).toHaveTextContent(
        colRef === 'dbo.Secrets.api_key'
          ? /Blocked in lower-env:.*noise.*categorical/
          : /Blocked in lower-env:.*noise.*event_timestamps/,
      );
    }
  });

  it('blocks applying an active preset that violates lower-env parameterized guardrails until changed or unchecked', async () => {
    const user = userEvent.setup();
    const onApplyRules = vi.fn();

    const blockedPresetSummary: PolicyPrivacySummaryResponse = {
      ...SAMPLE_SUMMARY,
      total_columns: 1,
      at_risk_columns: 1,
      total_recommendations: 1,
      recommendation_groups: [
        {
          label: 'phi.direct',
          column_count: 1,
          recommended_action: 'redact',
          v1_action: 'tokenize_or_fake',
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
              recommended_action: 'redact',
              recommended_transform_params: { keep_last: 6 },
              recommended_preset_id: '44444444-4444-4444-4444-444444444444',
              recommended_preset_name: 'Wide Redact',
              v1_action: 'tokenize_or_fake',
              rationale: 'Bound preset uses redact with keep_last=6',
              confidence_score: 0.99,
              detector: 'custom.wide_redact',
            },
          ],
        },
      ],
    };

    renderDrawer({ summary: blockedPresetSummary, onApplyRules });

    const blockAlert = screen.getByTestId('recommendation-preset-block-dbo.Patients.mrn');
    expect(blockAlert).toHaveAttribute('role', 'alert');
    expect(blockAlert).toHaveAttribute('id', 'recommendation-preset-block-dbo-Patients-mrn');
    expect(document.getElementById(blockAlert.id)).toBe(blockAlert);
    expect(blockAlert).toHaveTextContent(/keep_last > 4/i);

    const rowCheckbox = screen.getByRole('checkbox', { name: 'Select dbo.Patients.mrn' });
    const actionSelect = screen.getByLabelText('Recommended action for dbo.Patients.mrn');
    expect(rowCheckbox).toHaveAttribute('aria-invalid', 'true');
    expect(rowCheckbox).toHaveAttribute('aria-describedby', blockAlert.id);
    expect(actionSelect).toHaveAttribute('aria-invalid', 'true');
    expect(actionSelect).toHaveAttribute('aria-describedby', blockAlert.id);

    const applyBtn = screen.getByTestId('recommended-rules-apply-btn');
    expect(applyBtn).not.toBeDisabled();
    expect(applyBtn).toHaveAttribute('aria-disabled', 'true');

    // Switching away from the blocked preset clears the alert, ARIA error links, and enables Apply.
    await user.selectOptions(actionSelect, 'tokenize');
    expect(
      screen.queryByTestId('recommendation-preset-block-dbo.Patients.mrn'),
    ).not.toBeInTheDocument();
    expect(rowCheckbox).not.toHaveAttribute('aria-invalid');
    expect(rowCheckbox).not.toHaveAttribute('aria-describedby');
    expect(actionSelect).not.toHaveAttribute('aria-invalid');
    expect(actionSelect).not.toHaveAttribute('aria-describedby');
    expect(applyBtn).toBeEnabled();

    await user.click(applyBtn);
    expect(onApplyRules).toHaveBeenCalledWith([
      expect.objectContaining({
        column_name: 'mrn',
        action: 'tokenize',
      }),
    ]);
  });

  it('sanitizes whitespace and punctuation in ARIA IDs for blocked presets and manual key hints', () => {
    const specialNameSummary: PolicyPrivacySummaryResponse = {
      ...SAMPLE_SUMMARY,
      total_columns: 1,
      at_risk_columns: 1,
      total_recommendations: 1,
      recommendation_groups: [
        {
          label: 'phi.direct',
          column_count: 1,
          recommended_action: 'redact',
          v1_action: 'tokenize_or_fake',
          items: [
            {
              schema_name: 'dbo',
              table_name: 'Patient Visits',
              table_ref: 'dbo.Patient Visits',
              column_name: 'mrn #1',
              logical_type: 'utf8',
              label: 'phi.direct',
              label_source: 'approved',
              current_action: 'keep',
              recommended_action: 'redact',
              recommended_transform_params: { keep_last: 6 },
              recommended_preset_id: '44444444-4444-4444-4444-444444444444',
              recommended_preset_name: 'Wide Redact',
              v1_action: 'tokenize_or_fake',
              rationale: 'Bound preset uses redact with keep_last=6',
              confidence_score: 0.99,
              detector: 'custom.wide_redact',
            },
          ],
        },
      ],
    };

    renderDrawer({ summary: specialNameSummary });

    const blockAlert = screen.getByTestId('recommendation-preset-block-dbo.Patient Visits.mrn #1');
    expect(blockAlert.id).toBe('recommendation-preset-block-dbo-Patient-Visits-mrn-1');
    expect(blockAlert.id).not.toMatch(/\s/);
    expect(document.getElementById(blockAlert.id)).toBe(blockAlert);

    const rowCheckbox = screen.getByRole('checkbox', { name: 'Select dbo.Patient Visits.mrn #1' });
    const actionSelect = screen.getByLabelText('Recommended action for dbo.Patient Visits.mrn #1');
    expect(rowCheckbox).toHaveAttribute('aria-invalid', 'true');
    expect(rowCheckbox).toHaveAttribute('aria-describedby', blockAlert.id);
    expect(actionSelect).toHaveAttribute('aria-invalid', 'true');
    expect(actionSelect).toHaveAttribute('aria-describedby', blockAlert.id);
  });

  it('surfaces backend 422 and 403 error messages inside the preview alert with Retry support', async () => {
    const user = userEvent.setup();
    let attempt = 0;

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () => {
        attempt += 1;
        if (attempt === 1) {
          return HttpResponse.json(
            {
              error: {
                code: 'validation_error',
                message: 'json_mask path_rules[0] requires a valid JSONPath expression.',
              },
            },
            { status: 422 },
          );
        }
        return HttpResponse.json(
          {
            error: {
              code: 'forbidden',
              message: 'Missing policies:preview permission for this snapshot.',
            },
          },
          { status: 403 },
        );
      }),
    );

    renderDrawer({ canPreview: true });

    const row = screen.getByTestId('recommendation-row-dbo.Patients.mrn');
    await user.click(within(row).getByRole('button', { name: /preview masked output/i }));

    const firstAlert = await within(row).findByRole('alert');
    expect(firstAlert).toHaveTextContent(
      'json_mask path_rules[0] requires a valid JSONPath expression.',
    );
    expect(firstAlert).not.toHaveTextContent('Preview unavailable for this column.');

    // Retry invokes the preview endpoint again and surfaces the 403 message.
    await user.click(within(row).getByRole('button', { name: /retry masked preview/i }));
    await waitFor(() => {
      expect(within(row).getByRole('alert')).toHaveTextContent(
        'Missing policies:preview permission for this snapshot.',
      );
    });
  });

  it('shows a loading status while keys fetch and a compact warning banner with Retry when key loading fails', async () => {
    const user = userEvent.setup();
    const keysDeferred: { resolve: (() => void) | null } = { resolve: null };
    let attempt = 0;

    server.use(
      http.get(`${API_BASE}/keys`, async () => {
        attempt += 1;
        if (attempt === 1) {
          await new Promise<void>((resolve) => {
            keysDeferred.resolve = resolve;
          });
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Key catalog timed out.' } },
            { status: 500 },
          );
        }
        return HttpResponse.json([
          {
            id: 'key-1',
            name: 'recovered-token-key',
            purpose: 'tokenization',
            kek_id: 'kek-1',
            storage_backend: 'internal_envelope',
            algorithm: 'AES-256-GCM',
            version: 1,
            created_by: 'admin-1',
            created_at: '2026-04-01T00:00:00Z',
            rotated_at: null,
            used_by: [],
          },
        ]);
      }),
    );

    renderDrawer();

    // While the keys query is in-flight, a role="status" loading notice renders and the manual key
    // input references its inline loading hint via aria-describedby.
    const loadingNotice = screen.getByTestId('recommended-rules-keys-loading');
    expect(loadingNotice).toHaveAttribute('role', 'status');
    expect(loadingNotice).toHaveTextContent(/loading tokenization keys/i);

    const row = screen.getByTestId('recommendation-row-dbo.Patients.mrn');
    const loadingHint = within(row).getByText(
      'Loading key list… You can enter a key name manually.',
    );
    expect(loadingHint).toHaveAttribute('id', 'rec-key-hint-dbo-Patients-mrn');
    expect(within(row).getByLabelText('Tokenization key for dbo.Patients.mrn')).toHaveAttribute(
      'aria-describedby',
      loadingHint.id,
    );

    // Fail the first request -> compact warning banner renders with server error and Retry button,
    // while manual key entry remains available.
    await waitFor(() => {
      expect(keysDeferred.resolve).not.toBeNull();
    });
    keysDeferred.resolve?.();

    const errorBanner = await screen.findByTestId('recommended-rules-keys-error');
    expect(errorBanner).toHaveAttribute('role', 'alert');
    expect(errorBanner).toHaveTextContent('Could not load tokenization keys');
    expect(errorBanner).toHaveTextContent('Key catalog timed out.');

    const manualInput = within(row).getByLabelText('Tokenization key for dbo.Patients.mrn');
    expect(manualInput.tagName).toBe('INPUT');
    const manualHint = within(row).getByText('Manual entry while key list is unavailable');
    expect(manualHint).toHaveAttribute('id', 'rec-key-hint-dbo-Patients-mrn');
    expect(document.getElementById(manualHint.id)).toBe(manualHint);
    expect(manualInput).toHaveAttribute('aria-describedby', manualHint.id);

    // Clicking Retry refetches keys and switches to the key selector on success.
    await user.click(within(errorBanner).getByRole('button', { name: /retry/i }));
    await waitFor(() => {
      expect(screen.queryByTestId('recommended-rules-keys-error')).not.toBeInTheDocument();
    });
    const recoveredSelect = within(row).getByLabelText('Tokenization key for dbo.Patients.mrn');
    expect(recoveredSelect.tagName).toBe('SELECT');
    expect(recoveredSelect).not.toHaveAttribute('aria-describedby');
    expect(document.getElementById('rec-key-hint-dbo-Patients-mrn')).toBeNull();
    expect(
      within(recoveredSelect).getByRole('option', { name: 'recovered-token-key' }),
    ).toBeInTheDocument();
  });

  it('restores focus to returnFocusRef when auto-opened without a connected trigger and falls back to #main-content when hidden or disabled', async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const session = issueMockSession('casey.admin');

    function AutoOpenHarness({ triggerMode }: { triggerMode: 'enabled' | 'disabled' | 'hidden' }) {
      const [open, setOpen] = useState(true);
      const triggerRef = useRef<HTMLButtonElement | null>(null);

      return (
        <QueryClientProvider client={queryClient}>
          <SessionProvider initialSession={session}>
            <main id="main-content" tabIndex={-1}>
              {triggerMode !== 'hidden' && (
                <button
                  ref={triggerRef}
                  type="button"
                  disabled={triggerMode === 'disabled'}
                  onClick={() => setOpen(true)}
                >
                  Review &amp; Apply
                </button>
              )}
              <RecommendedRulesDrawer
                open={open}
                openKey={1}
                policy={SAMPLE_POLICY}
                snapshotId="snap-1"
                definition={SAMPLE_DEFINITION}
                summary={SAMPLE_SUMMARY}
                canAuthor={true}
                editable={true}
                canPreview={false}
                onClose={() => setOpen(false)}
                onApplyRules={() => setOpen(false)}
                returnFocusRef={triggerRef}
              />
            </main>
          </SessionProvider>
        </QueryClientProvider>
      );
    }

    const enabledCase = render(<AutoOpenHarness triggerMode="enabled" />);
    expect(screen.getByTestId('recommended-rules-drawer')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('recommended-rules-drawer')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review & Apply' })).toHaveFocus();
    enabledCase.unmount();

    const disabledCase = render(<AutoOpenHarness triggerMode="disabled" />);
    expect(screen.getByTestId('recommended-rules-drawer')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('recommended-rules-drawer')).not.toBeInTheDocument();
    expect(document.getElementById('main-content')).toHaveFocus();
    disabledCase.unmount();

    const hiddenCase = render(<AutoOpenHarness triggerMode="hidden" />);
    expect(screen.getByTestId('recommended-rules-drawer')).toBeInTheDocument();
    await user.click(screen.getByTestId('recommended-rules-apply-btn'));
    expect(screen.queryByTestId('recommended-rules-drawer')).not.toBeInTheDocument();
    expect(document.getElementById('main-content')).toHaveFocus();
    hiddenCase.unmount();
  });

  it('exposes rowKey-scoped accessible names across Preview, Retry, and Refresh masked preview states', async () => {
    const user = userEvent.setup();
    let shouldFail = true;
    server.use(
      http.post(`${API_BASE}/policies/:policyId/preview`, () => {
        if (shouldFail) {
          return HttpResponse.json({ message: 'Preview failed' }, { status: 500 });
        }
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
              action: 'tokenize',
              dropped: false,
              samples: [{ before: '***-1001', after: 'tok_9821' }],
            },
          ],
        });
      }),
    );

    renderDrawer({ canPreview: true });
    const rowKey = 'dbo.Patients.mrn';

    const previewBtn = await screen.findByRole('button', {
      name: `Preview masked output for ${rowKey}`,
    });
    expect(previewBtn).toHaveTextContent('Preview masked output');

    await user.click(previewBtn);
    const retryBtn = await screen.findByRole('button', {
      name: `Retry masked preview for ${rowKey}`,
    });
    expect(retryBtn).toHaveTextContent('Retry masked preview');

    shouldFail = false;
    await user.click(retryBtn);
    const refreshBtn = await screen.findByRole('button', {
      name: `Refresh masked preview for ${rowKey}`,
    });
    expect(refreshBtn).toHaveTextContent('Refresh masked preview');
  });

  it('wires conditional aria-controls on group headers to currently mounted item rows only', async () => {
    const user = userEvent.setup();
    renderDrawer();

    const toggleBtn = await screen.findByRole('button', {
      name: /collapse phi\.direct group/i,
    });
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    const expandedControls = toggleBtn.getAttribute('aria-controls');
    expect(expandedControls).toBeTruthy();

    const idRefs = expandedControls!.split(/\s+/).filter(Boolean);
    expect(idRefs.length).toBeGreaterThan(0);
    for (const idRef of idRefs) {
      const target = document.getElementById(idRef);
      expect(target).toBeInTheDocument();
      expect(target?.getAttribute('data-testid')).toMatch(/^recommendation-row-/);
    }

    await user.click(toggleBtn);
    const collapsedBtn = screen.getByRole('button', {
      name: /expand phi\.direct group/i,
    });
    expect(collapsedBtn).toHaveAttribute('aria-expanded', 'false');
    expect(collapsedBtn).not.toHaveAttribute('aria-controls');
    for (const idRef of idRefs) {
      expect(document.getElementById(idRef)).toBeNull();
    }
  });
});
