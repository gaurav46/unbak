import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type {
  Policy,
  PolicyDefinition,
  PolicyExport,
  PolicyVersion,
  PolicyVersionSummary,
} from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { SessionProvider } from '../context/SessionContext';
import { createInitialMockState, POLICY_CLINICAL } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { PolicyVersionHistoryDrawer } from './PolicyVersionHistoryDrawer';

const SAMPLE_POLICY: Policy = {
  id: POLICY_CLINICAL,
  connection_id: 'conn-1',
  sink_id: 'sink-1',
  name: 'clinical-lower-env',
  description: 'Synthetic clinical policy',
  environment: 'lower-env',
  target_mode: 'lake',
  latest_version: 3,
  latest_version_state: 'in_review',
  latest_approved_version: 2,
  archived_at: null,
  created_by: 'casey.admin',
  created_at: '2026-04-01T00:00:00Z',
};

function makeDefinition(
  columnAction: 'tokenize' | 'redact' | 'null',
  extraColumn?: string,
): PolicyDefinition {
  return {
    tables: [
      {
        schema_name: 'dbo',
        table_name: 'Patients',
        entity_type: 'patient',
        entity_key_column: 'patient_id',
        columns: [
          {
            column: 'mrn',
            action: columnAction,
            classification: 'phi.direct',
            ...(columnAction === 'tokenize'
              ? { key_name: 'hipaa-token-key', entity_type: 'patient' }
              : {}),
          },
          ...(extraColumn
            ? [
                {
                  column: extraColumn,
                  action: 'redact' as const,
                  classification: 'phi.direct' as const,
                },
              ]
            : []),
        ],
        rows: [],
      },
    ],
  };
}

function makeVersion(
  policyId: string,
  version: number,
  state: PolicyVersion['state'],
  definition: PolicyDefinition,
): PolicyVersion {
  return {
    id: `11111111-1111-1111-1111-11111111110${version}`,
    policy_id: policyId,
    version,
    state,
    author_id: '33333333-3333-3333-3333-333333333301',
    author_username: 'alex.steward',
    author_display_name: 'Alex Steward',
    definition,
    definition_hash: `hash-v${version}-abcdef1234`,
    created_at: `2026-04-0${version}T09:00:00Z`,
    submitted_at: state === 'in_review' ? `2026-04-0${version}T10:00:00Z` : null,
    finalized_at:
      state === 'approved' || state === 'retired' || state === 'rejected'
        ? `2026-04-0${version}T11:00:00Z`
        : null,
  };
}

function toSummary(v: PolicyVersion): PolicyVersionSummary {
  return {
    id: v.id,
    policy_id: v.policy_id,
    version: v.version,
    state: v.state,
    author_id: v.author_id,
    author_username: v.author_username,
    author_display_name: v.author_display_name,
    definition_hash: v.definition_hash,
    created_at: v.created_at,
    submitted_at: v.submitted_at,
    finalized_at: v.finalized_at,
  };
}

function mockPolicyVersions(policy: Policy, versions: readonly PolicyVersion[]) {
  const exportedVersions: number[] = [];
  server.use(
    http.get(`${API_BASE}/policies/${policy.id}/versions`, () =>
      HttpResponse.json([...versions].sort((a, b) => b.version - a.version).map(toSummary)),
    ),
    http.get(`${API_BASE}/policies/${policy.id}/export`, ({ request }) => {
      const url = new URL(request.url);
      const requestedVersion = Number(url.searchParams.get('version') ?? policy.latest_version);
      exportedVersions.push(requestedVersion);
      const match = versions.find((v) => v.version === requestedVersion);
      if (!match) {
        return HttpResponse.json({ message: 'Not found' }, { status: 404 });
      }
      const payload: PolicyExport = {
        export_version: 'v1',
        policy,
        version: match,
        approvals: [],
      };
      return HttpResponse.json(payload);
    }),
  );
  return { exportedVersions };
}

function renderDrawer(options?: {
  policy?: Policy;
  latest?: PolicyVersion | undefined;
  canAuthor?: boolean;
  onClose?: () => void;
  onRestoreVersion?: (version: PolicyVersion) => void;
}) {
  const onClose = options?.onClose ?? vi.fn<() => void>();
  const onRestoreVersion = options?.onRestoreVersion ?? vi.fn<(version: PolicyVersion) => void>();
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
      mutations: { retry: false },
    },
  });
  const session = issueMockSession('casey.admin');

  return {
    onClose,
    onRestoreVersion,
    ...render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <LiveAnnouncerProvider>
            <PolicyVersionHistoryDrawer
              open
              policy={options?.policy ?? SAMPLE_POLICY}
              latest={options?.latest}
              canAuthor={options?.canAuthor ?? true}
              canReviewPreSubmit={false}
              onClose={onClose}
              onRestoreVersion={onRestoreVersion}
              onOpenPreSubmitDiff={() => {}}
            />
          </LiveAnnouncerProvider>
        </SessionProvider>
      </QueryClientProvider>,
    ),
  };
}

describe('PolicyVersionHistoryDrawer', () => {
  it('uses semantic scrim backdrop classes and preserves its 540px slide-over panel width', () => {
    renderDrawer();

    const backdrop = screen.getByRole('presentation');
    expect(backdrop).toHaveClass('justify-end', 'bg-scrim/40', 'dark:bg-scrim/60');
    expect(backdrop).not.toHaveClass('bg-slate-900/25');

    const dialog = screen.getByRole('dialog', { name: /version history/i });
    expect(dialog).toHaveClass('max-w-[540px]', 'border-l', 'border-outline');
  });

  it('closes on Escape and backdrop click', async () => {
    const user = userEvent.setup();
    const { onClose } = renderDrawer();

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('presentation'));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('supports the Retired filter pill and shows retired and active baseline captions', async () => {
    const user = userEvent.setup();
    renderDrawer();

    const v1Card = await screen.findByTestId('version-history-item-v1');
    const v2Card = screen.getByTestId('version-history-item-v2');
    const v3Card = screen.getByTestId('version-history-item-v3');

    expect(within(v1Card).getByText('Previously approved (retired)')).toBeInTheDocument();
    expect(within(v2Card).getByText('Active approved baseline')).toBeInTheDocument();
    expect(within(v3Card).getByText('Latest saved version')).toBeInTheDocument();

    // Definition hash trigger is a sibling button (never nested inside the version selection button)
    // and exposes the full hash via keyboard-accessible DetailPopover.
    const v1HashTrigger = screen.getByTestId('version-history-hash-v1');
    expect(v1Card.contains(v1HashTrigger)).toBe(false);
    v1HashTrigger.focus();
    await user.keyboard('{Enter}');
    const expectedV1Hash = createInitialMockState().policyVersions.find(
      (v) => v.policy_id === POLICY_CLINICAL && v.version === 1,
    )!.definition_hash;
    expect(
      screen.getByRole('dialog', { name: 'Full definition hash for version v1' }),
    ).toHaveTextContent(expectedV1Hash);
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: 'Full definition hash for version v1' }),
    ).not.toBeInTheDocument();
    expect(v1HashTrigger).toHaveFocus();

    const retiredPill = screen.getByRole('button', { name: /^retired$/i });
    await user.click(retiredPill);

    expect(retiredPill).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('version-history-item-v1')).toBeInTheDocument();
    expect(screen.queryByTestId('version-history-item-v2')).not.toBeInTheDocument();
    expect(screen.queryByTestId('version-history-item-v3')).not.toBeInTheDocument();
  });

  it('defaults diffs of the latest unapproved version against policy.latest_approved_version and keeps restore disabled', async () => {
    const user = userEvent.setup();
    const policyId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaa10';
    const policy: Policy = {
      ...SAMPLE_POLICY,
      id: policyId,
      latest_version: 3,
      latest_version_state: 'draft',
      latest_approved_version: 2,
    };
    const v1 = makeVersion(policyId, 1, 'retired', makeDefinition('null'));
    const v2 = makeVersion(policyId, 2, 'approved', makeDefinition('tokenize'));
    const v3 = makeVersion(policyId, 3, 'draft', makeDefinition('tokenize', 'ssn'));
    const { exportedVersions } = mockPolicyVersions(policy, [v1, v2, v3]);

    renderDrawer({ policy, latest: v3 });

    const v3Card = await screen.findByTestId('version-history-item-v3');
    await user.click(v3Card);

    const baselineSelect = screen.getByLabelText(/compare against/i);
    expect(baselineSelect).toHaveValue('2');
    expect(
      within(baselineSelect).getByRole('option', { name: /v2 · active approved baseline/i }),
    ).toBeInTheDocument();
    expect(
      within(baselineSelect).getByRole('option', { name: /v1 · retired/i }),
    ).toBeInTheDocument();
    expect(
      within(baselineSelect).queryByRole('option', { name: /^v3\b/i }),
    ).not.toBeInTheDocument();

    const diffTable = await screen.findByTestId('version-history-diff-table');
    expect(screen.getByText(/diff v2 → v3 \(latest\)/i)).toBeInTheDocument();
    expect(
      within(diffTable).getByRole('columnheader', { name: 'v2 (Approved)' }),
    ).toBeInTheDocument();
    expect(
      within(diffTable).getByRole('columnheader', { name: 'v3 (Latest)' }),
    ).toBeInTheDocument();
    expect(within(diffTable).getByText('column ssn')).toBeInTheDocument();

    // Reused the `latest` prop for v3 instead of fetching v3 over the network.
    expect(exportedVersions).toContain(2);
    expect(exportedVersions).not.toContain(3);

    // Selecting the latest version keeps Restore disabled even while a diff is displayed.
    const restoreBtn = screen.getByRole('button', { name: /^restore as draft$/i });
    expect(restoreBtn).toBeDisabled();
  });

  it('switches diff baselines while keeping restore decoupled for non-latest versions', async () => {
    const user = userEvent.setup();
    const policyId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaa11';
    const policy: Policy = {
      ...SAMPLE_POLICY,
      id: policyId,
      latest_version: 3,
      latest_version_state: 'rejected',
      latest_approved_version: 2,
    };
    const v1 = makeVersion(policyId, 1, 'retired', makeDefinition('null'));
    const v2 = makeVersion(policyId, 2, 'approved', makeDefinition('tokenize'));
    const v3 = makeVersion(policyId, 3, 'rejected', makeDefinition('redact', 'ssn'));
    mockPolicyVersions(policy, [v1, v2, v3]);

    const onRestoreVersion = vi.fn();
    renderDrawer({ policy, latest: v3, onRestoreVersion });

    // Default selection is v2 (active approved) compared against v3 (latest).
    await screen.findByTestId('version-history-diff-table');
    const baselineSelect = screen.getByLabelText(/compare against/i);
    expect(baselineSelect).toHaveValue('3');

    // Switch baseline from v3 to v1 (retired).
    await user.selectOptions(baselineSelect, '1');
    expect(baselineSelect).toHaveValue('1');
    expect(screen.getByText(/^diff v1 → v2$/i)).toBeInTheDocument();

    const diffTable = await screen.findByTestId('version-history-diff-table');
    expect(within(diffTable).getByRole('columnheader', { name: 'v1' })).toBeInTheDocument();
    expect(
      within(diffTable).getByRole('columnheader', { name: 'v2 (Approved)' }),
    ).toBeInTheDocument();

    // Restore button stays enabled for v2 regardless of chosen diff baseline.
    const restoreBtn = screen.getByRole('button', { name: /restore v2 as draft/i });
    expect(restoreBtn).toBeEnabled();
    await user.click(restoreBtn);
    expect(onRestoreVersion).toHaveBeenCalledWith(v2);
  });

  it('falls back to prior/latest versions and hides approved baseline option when latest_approved_version is null', async () => {
    const user = userEvent.setup();
    const policyId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaa12';
    const policy: Policy = {
      ...SAMPLE_POLICY,
      id: policyId,
      latest_version: 2,
      latest_version_state: 'draft',
      latest_approved_version: null,
    };
    const v1 = makeVersion(policyId, 1, 'rejected', makeDefinition('null'));
    const v2 = makeVersion(policyId, 2, 'draft', makeDefinition('tokenize'));
    mockPolicyVersions(policy, [v1, v2]);

    renderDrawer({ policy, latest: v2 });

    // Default selection is v1 (non-latest), compared against v2 (latest).
    await screen.findByTestId('version-history-diff-table');
    const baselineSelect = screen.getByLabelText(/compare against/i);
    expect(baselineSelect).toHaveValue('2');
    expect(
      within(baselineSelect).queryByRole('option', { name: /active approved baseline/i }),
    ).not.toBeInTheDocument();

    // Select latest v2 -> falls back to immediate prior version v1.
    await user.click(screen.getByTestId('version-history-item-v2'));
    expect(screen.getByLabelText(/compare against/i)).toHaveValue('1');
    expect(screen.getByText(/diff v1 → v2 \(latest\)/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^restore as draft$/i })).toBeDisabled();
  });

  it('hides the baseline selector and shows a static notice for single-version policies', async () => {
    const policyId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaa13';
    const policy: Policy = {
      ...SAMPLE_POLICY,
      id: policyId,
      latest_version: 1,
      latest_version_state: 'draft',
      latest_approved_version: null,
    };
    const v1 = makeVersion(policyId, 1, 'draft', makeDefinition('tokenize'));
    mockPolicyVersions(policy, [v1]);

    renderDrawer({ policy, latest: v1 });

    await screen.findByTestId('version-history-item-v1');
    expect(screen.queryByLabelText(/compare against/i)).not.toBeInTheDocument();
    expect(screen.getByTestId('version-history-single-version-notice')).toHaveTextContent(
      /v1 is the only saved version/i,
    );
    expect(screen.getByRole('button', { name: /^restore as draft$/i })).toBeDisabled();
  });

  it('announces state filter counts and empty states politely without spurious announcements', async () => {
    const user = userEvent.setup();
    renderDrawer();

    const liveRegion = screen.getByTestId('live-announcer');
    expect(liveRegion).toHaveAttribute('role', 'status');
    expect(liveRegion).toHaveAttribute('aria-live', 'polite');
    expect(liveRegion).toHaveAttribute('aria-atomic', 'true');
    expect(liveRegion).toHaveTextContent('');

    // Initial load completes silently.
    await screen.findByTestId('version-history-item-v1');
    expect(liveRegion).toHaveTextContent('');

    // Selecting a version card or changing the diff baseline does not trigger filter announcements.
    await user.click(screen.getByTestId('version-history-item-v3'));
    const baselineSelect = screen.getByLabelText(/compare against/i);
    await user.selectOptions(baselineSelect, '1');
    expect(liveRegion).toHaveTextContent('');

    // Re-clicking the already active All pill does not announce.
    const allPill = screen.getByRole('button', { name: /^all$/i });
    await user.click(allPill);
    expect(liveRegion).toHaveTextContent('');

    // Clicking a matching state filter announces the filtered count and label.
    const retiredPill = screen.getByRole('button', { name: /^retired$/i });
    await user.click(retiredPill);
    expect(liveRegion).toHaveTextContent('Showing 1 of 3 versions for Retired.');

    // Re-clicking the active Retired pill does not re-announce (no trailing NBSP toggle).
    const beforeReclick = liveRegion.textContent;
    await user.click(retiredPill);
    expect(liveRegion.textContent).toBe(beforeReclick);

    // Consecutive zero-match filters each announce their respective filter label,
    // and the empty-state paragraph does not duplicate live-region attributes.
    await user.click(screen.getByRole('button', { name: /^draft$/i }));
    expect(liveRegion).toHaveTextContent('No Draft versions match the selected filter.');
    const emptyNotice = screen.getByText('No versions match the selected filter.');
    expect(emptyNotice).not.toHaveAttribute('role', 'status');
    expect(emptyNotice).not.toHaveAttribute('aria-live');

    await user.click(screen.getByRole('button', { name: /^rejected$/i }));
    expect(liveRegion).toHaveTextContent('No Rejected versions match the selected filter.');

    // Resetting back to All announces all versions restored.
    await user.click(allPill);
    expect(liveRegion).toHaveTextContent('Showing all 3 versions.');
  });

  it('uses singular version wording in filter announcements for single-version policies', async () => {
    const user = userEvent.setup();
    const policyId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaa14';
    const policy: Policy = {
      ...SAMPLE_POLICY,
      id: policyId,
      latest_version: 1,
      latest_version_state: 'draft',
      latest_approved_version: null,
    };
    const v1 = makeVersion(policyId, 1, 'draft', makeDefinition('tokenize'));
    mockPolicyVersions(policy, [v1]);

    renderDrawer({ policy, latest: v1 });
    const liveRegion = screen.getByTestId('live-announcer');

    await screen.findByTestId('version-history-item-v1');
    expect(liveRegion).toHaveTextContent('');

    await user.click(screen.getByRole('button', { name: /^draft$/i }));
    expect(liveRegion).toHaveTextContent('Showing 1 of 1 version for Draft.');

    await user.click(screen.getByRole('button', { name: /^all$/i }));
    expect(liveRegion).toHaveTextContent('Showing all 1 version.');
  });

  it('defers filter announcement until initial versions finish loading', async () => {
    const user = userEvent.setup();
    const policyId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaa15';
    const policy: Policy = {
      ...SAMPLE_POLICY,
      id: policyId,
      latest_version: 2,
      latest_version_state: 'approved',
      latest_approved_version: 2,
    };
    const v1 = makeVersion(policyId, 1, 'retired', makeDefinition('null'));
    const v2 = makeVersion(policyId, 2, 'approved', makeDefinition('tokenize'));

    let resolveVersions: (() => void) | undefined;
    server.use(
      http.get(`${API_BASE}/policies/${policyId}/versions`, async () => {
        await new Promise<void>((resolve) => {
          resolveVersions = resolve;
        });
        return HttpResponse.json([v2, v1].map(toSummary));
      }),
    );

    renderDrawer({ policy, latest: v2 });
    const liveRegion = screen.getByTestId('live-announcer');

    // Click Approved while the initial query is still loading.
    await user.click(screen.getByRole('button', { name: /^approved$/i }));
    expect(liveRegion).toHaveTextContent('');

    // Once the query resolves, the pending filter result is announced accurately.
    resolveVersions?.();
    await screen.findByTestId('version-history-item-v2');
    expect(liveRegion).toHaveTextContent('Showing 1 of 2 versions for Approved.');
  });
});
