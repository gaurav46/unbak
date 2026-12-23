import { Profiler, useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { ApprovalQueueEntry } from '../api/hooks';
import type { Policy, PolicyColumnRule, PolicyTableRule, PolicyVersion } from '../api/types';
import { PolicyDiffTable, type PolicyDiffTableProps } from '../components/PolicyDiffTable';
import type * as PolicyDiffTableModule from '../components/PolicyDiffTable';
import { diffPolicyDefinitions } from '../lib/policyDiff';
import { CONN_CLINICAL, POLICY_CLINICAL, SINK_CLICKHOUSE } from '../mocks/data';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

const spyStats = {
  wrapperRenders: 0,
  previewActionCalls: 0,
};

type RenderPreviewFn = NonNullable<PolicyDiffTableProps['renderPreviewAction']>;
const previewSpyCache = new WeakMap<RenderPreviewFn, RenderPreviewFn>();

vi.mock('../components/PolicyDiffTable', async (importOriginal) => {
  const actual = await importOriginal<typeof PolicyDiffTableModule>();
  const SpyPolicyDiffTable = (props: PolicyDiffTableProps) => {
    spyStats.wrapperRenders += 1;
    let wrappedPreview = props.renderPreviewAction;
    if (wrappedPreview) {
      let cached = previewSpyCache.get(wrappedPreview);
      if (!cached) {
        const original = wrappedPreview;
        cached = (entry) => {
          spyStats.previewActionCalls += 1;
          return original(entry);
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
): ApprovalQueueEntry {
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
    id: POLICY_CLINICAL,
    name: 'Synthetic Wide 5x200 Policy',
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
    id: '00000000-0000-4000-8710-000000000001',
    policy_id: POLICY_CLINICAL,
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
    // 5 table entries + 1,000 column entries = 1,005 diff rows on an initial submission.
    expect(initialPreviewActionCalls).toBe(1005);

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
    expect(renderPreviewAction).toHaveBeenCalledTimes(diff.length);

    fireEvent.click(screen.getByRole('button', { name: /tick 0/i }));
    fireEvent.click(screen.getByRole('button', { name: /tick 1/i }));

    expect(screen.getByRole('button', { name: /tick 2/i })).toBeInTheDocument();
    expect(renderPreviewAction).toHaveBeenCalledTimes(diff.length);
  });
});
