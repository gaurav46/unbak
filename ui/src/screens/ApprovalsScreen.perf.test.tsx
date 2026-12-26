import { Profiler, useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { ApprovalQueueEntry } from '../api/hooks';
import type {
  Policy,
  PolicyColumnRule,
  PolicyExport,
  PolicyTableRule,
  PolicyVersion,
} from '../api/types';
import { PolicyDiffTable, type PolicyDiffTableProps } from '../components/PolicyDiffTable';
import type * as PolicyDiffTableModule from '../components/PolicyDiffTable';
import type * as StatusBadgeModule from '../components/StatusBadge';
import { diffPolicyDefinitions } from '../lib/policyDiff';
import { CONN_CLINICAL, POLICY_CLINICAL, SINK_CLICKHOUSE } from '../mocks/data';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

const spyStats = {
  wrapperRenders: 0,
  previewActionCalls: 0,
  classificationBadgeRenders: 0,
  policyStateBadgeRenders: 0,
};

type RenderPreviewFn = NonNullable<PolicyDiffTableProps['renderPreviewAction']>;
const previewSpyCache = new WeakMap<RenderPreviewFn, RenderPreviewFn>();

vi.mock('../components/StatusBadge', async (importOriginal) => {
  const actual = await importOriginal<typeof StatusBadgeModule>();
  const SpyClassificationBadge: typeof actual.ClassificationBadge = (props) => {
    spyStats.classificationBadgeRenders += 1;
    return <actual.ClassificationBadge {...props} />;
  };
  const SpyPolicyStateBadge: typeof actual.PolicyStateBadge = (props) => {
    spyStats.policyStateBadgeRenders += 1;
    return <actual.PolicyStateBadge {...props} />;
  };
  return {
    ...actual,
    ClassificationBadge: SpyClassificationBadge,
    PolicyStateBadge: SpyPolicyStateBadge,
  };
});

vi.mock('../components/PolicyDiffTable', async (importOriginal) => {
  const actual = await importOriginal<typeof PolicyDiffTableModule>();
  const SpyPolicyDiffTable = (props: PolicyDiffTableProps) => {
    spyStats.wrapperRenders += 1;
    let wrappedPreview = props.renderPreviewAction;
    if (wrappedPreview) {
      let cached = previewSpyCache.get(wrappedPreview);
      if (!cached) {
        const original = wrappedPreview;
        cached = (entry, isActivePreview) => {
          spyStats.previewActionCalls += 1;
          return original(entry, isActivePreview);
        };
        previewSpyCache.set(wrappedPreview, cached);
      }
      wrappedPreview = cached;
    }
    return <actual.PolicyDiffTable {...props} renderPreviewAction={wrappedPreview} />;
  };
  SpyPolicyDiffTable.displayName = actual.PolicyDiffTable.displayName ?? 'PolicyDiffTable';
  return {
    ...actual,
    PolicyDiffTable: SpyPolicyDiffTable,
  };
});

function buildSyntheticWideApprovalEntry(
  tableCount = 5,
  columnsPerTable = 200,
  options?: {
    policyId?: string;
    versionId?: string;
    policyName?: string;
  },
): ApprovalQueueEntry & { current: PolicyExport } {
  const policyId = options?.policyId ?? POLICY_CLINICAL;
  const versionId = options?.versionId ?? '00000000-0000-4000-8710-000000000001';
  const policyName = options?.policyName ?? 'Synthetic Wide 5x200 Policy';
  const tables: PolicyTableRule[] = [];
  for (let t = 0; t < tableCount; t += 1) {
    const columns: PolicyColumnRule[] = [];
    for (let c = 0; c < columnsPerTable; c += 1) {
      columns.push({
        column: `col_${String(c).padStart(3, '0')}`,
        classification: c % 3 === 0 ? 'phi.direct' : c % 3 === 1 ? 'phi.quasi' : 'public',
        action: c % 3 === 0 ? 'redact' : 'keep',
      });
    }
    tables.push({
      schema_name: 'dbo',
      table_name: `SyntheticWideTable_${String(t).padStart(2, '0')}`,
      entity_type: 'synthetic_entity',
      entity_key_column: 'col_000',
      columns,
      rows: [],
    });
  }

  const policy: Policy = {
    id: policyId,
    name: policyName,
    description: 'Synthetic 5-table, 1,000-column approval benchmark policy.',
    connection_id: CONN_CLINICAL,
    sink_id: SINK_CLICKHOUSE,
    environment: 'lower-env',
    target_mode: 'lake',
    latest_version: 1,
    latest_version_state: 'in_review',
    latest_approved_version: null,
    archived_at: null,
    archived_by: null,
    created_by: '00000000-0000-4000-8001-000000000002',
    created_at: '2026-12-01T00:00:00Z',
  };

  const version: PolicyVersion = {
    id: versionId,
    policy_id: policyId,
    version: 1,
    state: 'in_review',
    definition: { tables },
    definition_hash: 'synthetic-wide-hash-v1',
    author_id: '00000000-0000-4000-8001-000000000002',
    author_display_name: 'Alex Chen',
    author_username: 'alex.steward',
    created_at: '2026-12-01T00:00:00Z',
    submitted_at: '2026-12-01T01:00:00Z',
    finalized_at: null,
  };

  return {
    policy,
    current: {
      export_version: '1',
      policy,
      version,
      approvals: [],
    },
    previous: null,
  };
}

describe('ApprovalsScreen performance benchmark (5 tables, 1,000 columns)', () => {
  beforeEach(() => {
    spyStats.wrapperRenders = 0;
    spyStats.previewActionCalls = 0;
    spyStats.classificationBadgeRenders = 0;
    spyStats.policyStateBadgeRenders = 0;
  });

  it('renders a 1,000-column initial policy diff without re-rendering PolicyDiffTable on comment typing or audit toggles', async () => {
    const entry = buildSyntheticWideApprovalEntry(5, 200);
    const totalColumns = entry.current.version.definition.tables.reduce(
      (sum, t) => sum + t.columns.length,
      0,
    );
    expect(entry.current.version.definition.tables).toHaveLength(5);
    expect(totalColumns).toBe(1000);

    server.use(
      http.get(`${API_BASE}/approvals/queue`, () => HttpResponse.json([entry])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([entry.policy])),
    );

    const mountStart = performance.now();
    renderAppAs('morgan.approver', 'approvals');
    const card = await screen.findByRole('article', {
      name: /approval review for Synthetic Wide 5x200 Policy version 1/i,
    });
    const initialRenderMs = performance.now() - mountStart;

    const initialWrapperRenders = spyStats.wrapperRenders;
    const initialPreviewActionCalls = spyStats.previewActionCalls;
    // Virtualization bounds initial mounted diff rows to the visible viewport plus overscan
    // instead of all 1,005 entries (5 tables + 1,000 columns).
    expect(initialPreviewActionCalls).toBeGreaterThan(0);
    expect(initialPreviewActionCalls).toBeLessThan(50);

    // 1. Type 20 sequential characters into the review comment box.
    const commentBox = within(card).getByLabelText(/review comment/i);
    const wrapperBeforeTyping = spyStats.wrapperRenders;
    const previewCallsBeforeTyping = spyStats.previewActionCalls;
    const keystrokeText = 'Verified all columns';
    expect(keystrokeText).toHaveLength(20);

    const typingStart = performance.now();
    for (let i = 1; i <= keystrokeText.length; i += 1) {
      fireEvent.change(commentBox, { target: { value: keystrokeText.slice(0, i) } });
    }
    const typingTotalMs = performance.now() - typingStart;
    const typingWrapperDelta = spyStats.wrapperRenders - wrapperBeforeTyping;
    const typingPreviewDelta = spyStats.previewActionCalls - previewCallsBeforeTyping;

    // 2. Toggle Audit details open and closed.
    const auditToggle = within(card).getByRole('button', { name: /audit details/i });
    const previewCallsBeforeAudit = spyStats.previewActionCalls;
    fireEvent.click(auditToggle);
    expect(within(card).getByText('synthetic-wide-hash-v1')).toBeInTheDocument();
    fireEvent.click(auditToggle);
    expect(within(card).queryByText('synthetic-wide-hash-v1')).not.toBeInTheDocument();
    const auditPreviewDelta = spyStats.previewActionCalls - previewCallsBeforeAudit;

    console.info(
      JSON.stringify({
        benchmark: 'approvals-5-tables-1000-columns',
        initialRenderMs: Number(initialRenderMs.toFixed(2)),
        initialWrapperRenders,
        initialPreviewActionCalls,
        commentTyping: {
          keystrokes: keystrokeText.length,
          totalMs: Number(typingTotalMs.toFixed(2)),
          avgMsPerKeystroke: Number((typingTotalMs / keystrokeText.length).toFixed(2)),
          wrapperRendersDelta: typingWrapperDelta,
          previewActionCallsDelta: typingPreviewDelta,
        },
        auditToggle: {
          previewActionCallsDelta: auditPreviewDelta,
        },
      }),
    );

    expect(commentBox).toHaveValue(keystrokeText);
    expect(typingWrapperDelta).toBe(0);
    expect(typingPreviewDelta).toBe(0);
    expect(auditPreviewDelta).toBe(0);
  });

  it('skips PolicyDiffTable row reconciliation via React.memo when unrelated parent state updates', () => {
    const entry = buildSyntheticWideApprovalEntry(2, 20);
    const diff = diffPolicyDefinitions(undefined, entry.current.version.definition);
    const profilerPhases: string[] = [];
    const renderPreviewAction = vi.fn(() => null);

    expect(PolicyDiffTable.displayName).toBe('PolicyDiffTable');

    function Harness() {
      const [unrelatedCount, setUnrelatedCount] = useState(0);
      return (
        <div>
          <button type="button" onClick={() => setUnrelatedCount((n) => n + 1)}>
            Tick {unrelatedCount}
          </button>
          <Profiler
            id="policy-diff-table"
            onRender={(_id, phase) => {
              profilerPhases.push(phase);
            }}
          >
            <PolicyDiffTable
              entries={diff}
              ariaLabel="Synthetic diff"
              renderPreviewAction={renderPreviewAction}
            />
          </Profiler>
        </div>
      );
    }

    render(<Harness />);
    expect(profilerPhases).toEqual(['mount']);
    const initialCalls = renderPreviewAction.mock.calls.length;
    expect(initialCalls).toBeGreaterThan(0);
    expect(initialCalls).toBeLessThanOrEqual(diff.length);

    fireEvent.click(screen.getByRole('button', { name: /tick 0/i }));
    fireEvent.click(screen.getByRole('button', { name: /tick 1/i }));

    expect(screen.getByRole('button', { name: /tick 2/i })).toBeInTheDocument();
    expect(renderPreviewAction).toHaveBeenCalledTimes(initialCalls);
  });

  it('re-renders only affected diff rows when clicking Preview on columns in ApprovalsScreen', async () => {
    const entry = buildSyntheticWideApprovalEntry(5, 200);
    server.use(
      http.get(`${API_BASE}/approvals/queue`, () => HttpResponse.json([entry])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([entry.policy])),
    );

    renderAppAs('morgan.approver', 'approvals');
    const card = await screen.findByRole('article', {
      name: /approval review for Synthetic Wide 5x200 Policy version 1/i,
    });

    const col0Btn = within(card).getByRole('button', {
      name: /preview dbo\.SyntheticWideTable_00\.col_000/i,
    });
    const col1Btn = within(card).getByRole('button', {
      name: /preview dbo\.SyntheticWideTable_00\.col_001/i,
    });

    const callsBeforeSelect = spyStats.previewActionCalls;
    fireEvent.click(col0Btn);
    expect(col0Btn).toHaveAttribute('aria-pressed', 'true');
    expect(col1Btn).toHaveAttribute('aria-pressed', 'false');
    // Only the newly selected row re-renders.
    expect(spyStats.previewActionCalls - callsBeforeSelect).toBe(1);

    const callsBeforeSwitch = spyStats.previewActionCalls;
    fireEvent.click(col1Btn);
    expect(col0Btn).toHaveAttribute('aria-pressed', 'false');
    expect(col1Btn).toHaveAttribute('aria-pressed', 'true');
    // Only the previously selected row and newly selected row re-render.
    expect(spyStats.previewActionCalls - callsBeforeSwitch).toBe(2);

    const drawer = await screen.findByRole('dialog', { name: /column preview/i });
    const closeBtn = within(drawer).getByRole('button', { name: /close column preview/i });
    const callsBeforeClose = spyStats.previewActionCalls;
    fireEvent.click(closeBtn);
    expect(col1Btn).toHaveAttribute('aria-pressed', 'false');
    // Only the deselected row re-renders on close.
    expect(spyStats.previewActionCalls - callsBeforeClose).toBe(1);
  });

  it('bounds mounted Full Policy rows on a 5-table, 1,000-column policy and isolates preview updates to affected rows and cards', async () => {
    const primaryEntry = buildSyntheticWideApprovalEntry(5, 200, {
      policyId: POLICY_CLINICAL,
      versionId: '00000000-0000-4000-8710-000000000001',
      policyName: 'Synthetic Wide 5x200 Policy',
    });
    const peerEntry = buildSyntheticWideApprovalEntry(2, 20, {
      policyId: '00000000-0000-4000-8710-000000000099',
      versionId: '00000000-0000-4000-8710-000000000002',
      policyName: 'Synthetic Peer Policy',
    });

    server.use(
      http.get(`${API_BASE}/approvals/queue`, () => HttpResponse.json([primaryEntry, peerEntry])),
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json([primaryEntry.policy, peerEntry.policy]),
      ),
    );

    renderAppAs('morgan.approver', 'approvals');
    const primaryCard = await screen.findByRole('article', {
      name: /approval review for Synthetic Wide 5x200 Policy version 1/i,
    });
    expect(
      screen.getByRole('article', { name: /approval review for Synthetic Peer Policy version 1/i }),
    ).toBeInTheDocument();

    // Switch primary card to Full policy tab and measure render time + mounted rows.
    const fullTab = within(primaryCard).getByRole('tab', { name: /full policy \(5 tables\)/i });
    const badgesBeforeFullTab = spyStats.classificationBadgeRenders;
    const fullTabStart = performance.now();
    fireEvent.click(fullTab);
    const fullTabRenderMs = performance.now() - fullTabStart;

    const fullPanel = within(primaryCard).getByRole('tabpanel', {
      name: /full policy \(5 tables\)/i,
    });
    const mountedPreviewButtons = within(fullPanel).getAllByRole('button', {
      name: /^preview dbo\./i,
    });
    const mountedColumnRows = mountedPreviewButtons.length;
    const fullTabBadgeRenders = spyStats.classificationBadgeRenders - badgesBeforeFullTab;

    // 1. Click Preview on col_000 in Full Policy tab.
    const col0Btn = within(fullPanel).getByRole('button', {
      name: /preview dbo\.SyntheticWideTable_00\.col_000/i,
    });
    const col1Btn = within(fullPanel).getByRole('button', {
      name: /preview dbo\.SyntheticWideTable_00\.col_001/i,
    });

    const badgesBeforeSelect = spyStats.classificationBadgeRenders;
    const cardsBeforeSelect = spyStats.policyStateBadgeRenders;
    fireEvent.click(col0Btn);
    expect(col0Btn).toHaveAttribute('aria-pressed', 'true');
    expect(col1Btn).toHaveAttribute('aria-pressed', 'false');
    const selectRowRenders = spyStats.classificationBadgeRenders - badgesBeforeSelect;
    const selectCardRenders = spyStats.policyStateBadgeRenders - cardsBeforeSelect;

    // 2. Switch Preview to col_001 in Full Policy tab.
    const badgesBeforeSwitch = spyStats.classificationBadgeRenders;
    const cardsBeforeSwitch = spyStats.policyStateBadgeRenders;
    fireEvent.click(col1Btn);
    expect(col0Btn).toHaveAttribute('aria-pressed', 'false');
    expect(col1Btn).toHaveAttribute('aria-pressed', 'true');
    const switchRowRenders = spyStats.classificationBadgeRenders - badgesBeforeSwitch;
    const switchCardRenders = spyStats.policyStateBadgeRenders - cardsBeforeSwitch;

    // 3. Close preview drawer.
    const drawer = await screen.findByRole('dialog', { name: /column preview/i });
    const closeBtn = within(drawer).getByRole('button', { name: /close column preview/i });
    const badgesBeforeClose = spyStats.classificationBadgeRenders;
    const cardsBeforeClose = spyStats.policyStateBadgeRenders;
    fireEvent.click(closeBtn);
    expect(col1Btn).toHaveAttribute('aria-pressed', 'false');
    const closeRowRenders = spyStats.classificationBadgeRenders - badgesBeforeClose;
    const closeCardRenders = spyStats.policyStateBadgeRenders - cardsBeforeClose;

    // 4. Typing a review comment or toggling Audit details while on Full Policy skips FullPolicyTableList re-renders.
    const commentBox = within(primaryCard).getByLabelText(/review comment/i);
    const badgesBeforeComment = spyStats.classificationBadgeRenders;
    fireEvent.change(commentBox, { target: { value: 'Looks good' } });
    const auditToggle = within(primaryCard).getByRole('button', { name: /audit details/i });
    fireEvent.click(auditToggle);
    fireEvent.click(auditToggle);
    const unrelatedFullTabRowRenders = spyStats.classificationBadgeRenders - badgesBeforeComment;

    console.info(
      JSON.stringify({
        benchmark: 'approvals-full-policy-5-tables-1000-columns',
        before: {
          fullTabRenderMs: 1112.93,
          mountedColumnRows: 1000,
          previewSelect: { rowRenders: 1000, cardRenders: 2 },
        },
        after: {
          fullTabRenderMs: Number(fullTabRenderMs.toFixed(2)),
          mountedColumnRows,
          fullTabBadgeRenders,
          previewSelect: { rowRenders: selectRowRenders, cardRenders: selectCardRenders },
          previewSwitch: { rowRenders: switchRowRenders, cardRenders: switchCardRenders },
          previewClose: { rowRenders: closeRowRenders, cardRenders: closeCardRenders },
          unrelatedFullTabRowRenders,
        },
      }),
    );

    // Virtualization bounds mounted column rows to viewport + overscan instead of all 1,000.
    expect(mountedColumnRows).toBeGreaterThan(0);
    expect(mountedColumnRows).toBeLessThan(50);
    // Only affected rows re-render on preview toggle; unaffected ApprovalCard skips re-render.
    expect(selectRowRenders).toBe(1);
    expect(selectCardRenders).toBe(1);
    expect(switchRowRenders).toBe(2);
    expect(switchCardRenders).toBe(1);
    expect(closeRowRenders).toBe(1);
    expect(closeCardRenders).toBe(1);
    expect(unrelatedFullTabRowRenders).toBe(0);
  });
});
