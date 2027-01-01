import { memo, Suspense, useMemo, useState } from 'react';
import { GitBranch } from 'lucide-react';
import type { CatalogTable, PolicySubsettingConfig, PolicyVirtualForeignKey } from '../api/types';
import { lazyWithRetry } from '../lib/lazyWithRetry';
import type { SubsetTableSummary } from '../lib/subsetGraph';
import { ErrorBoundary } from './ErrorBoundary';
import { Checkbox } from './FormControls';
import { LoadingStatus } from './LiveStatusRegion';

const SubsettingPanelBody = lazyWithRetry(
  () => import('./SubsettingPanelBody').then((m) => ({ default: m.SubsettingPanelBody })),
  { id: 'subsetting-panel-body' },
);

export interface SubsettingPanelProps {
  tables: readonly SubsetTableSummary[];
  catalogTables: readonly CatalogTable[];
  subsetting: PolicySubsettingConfig | null | undefined;
  policyVirtualForeignKeys?: readonly PolicyVirtualForeignKey[] | null;
  editable: boolean;
  onChange: (next: PolicySubsettingConfig | null) => void;
  onChangePolicyVirtualForeignKeys?: (next: PolicyVirtualForeignKey[]) => void;
  onMigrateLegacyVirtualForeignKey?: (
    nextSubsetting: PolicySubsettingConfig,
    nextPolicyVirtualForeignKeys: PolicyVirtualForeignKey[],
  ) => void;
  /** Optional policy ID enabling live server-side volume estimation via `POST /api/policies/{id}/subset-estimate`. */
  policyId?: string | null;
  /** Optional catalog snapshot ID passed to the subset estimator. */
  snapshotId?: string | null;
  /** Whether the upstream snapshots query has settled (defaults to `true` for standalone callers). */
  snapshotReady?: boolean;
  /** Optional focus request emitted when save-time validation rejects a target's root_predicate. */
  predicateFocusRequest?: { targetIndex: number; token: number } | null;
}

export const SubsettingPanel = memo(function SubsettingPanel({
  tables,
  catalogTables,
  subsetting,
  policyVirtualForeignKeys,
  editable,
  onChange,
  onChangePolicyVirtualForeignKeys,
  onMigrateLegacyVirtualForeignKey,
  policyId = null,
  snapshotId = null,
  snapshotReady = true,
  predicateFocusRequest = null,
}: SubsettingPanelProps) {
  const eligibleTargets = useMemo(
    () => tables.filter((t) => (t.mode ?? 'de_identify') === 'de_identify'),
    [tables],
  );

  const [waveCount, setWaveCount] = useState(0);

  const enabled = Boolean(subsetting);
  const targetsCount = subsetting?.targets?.length ?? 0;
  const displayedWaveCount = subsetting ? waveCount : 0;

  const handleToggle = (checked: boolean) => {
    if (!checked) {
      setWaveCount(0);
      SubsettingPanelBody.resetIfFailed();
      onChange(null);
      return;
    }
    const first = eligibleTargets[0] ?? tables[0];
    onChange({
      targets: [
        {
          target_schema: first?.schema_name ?? 'dbo',
          target_table: first?.table_name ?? '',
          sample_percent: 10,
          root_predicate: null,
        },
      ],
      seed_ref: 'lower-env-seed-v1',
      lookup_mode: 'full',
      out_of_subset_mode: 'full',
      cycle_break_edges: [],
      virtual_foreign_keys: [],
    });
  };

  return (
    <section
      aria-labelledby="subsetting-panel-heading"
      data-testid="policy-subsetting-panel"
      className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <GitBranch className="h-4 w-4 text-indigo-600" aria-hidden="true" />
          <h3 id="subsetting-panel-heading" className="text-sm font-semibold text-slate-900">
            Subsetting
          </h3>
          {subsetting ? (
            <span className="rounded-full bg-indigo-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-indigo-800 border border-indigo-200">
              {targetsCount} {targetsCount === 1 ? 'target' : 'targets'}
              {displayedWaveCount > 0
                ? ` · ${displayedWaveCount} ${displayedWaveCount === 1 ? 'wave' : 'waves'}`
                : ''}
            </span>
          ) : (
            <span className="text-xs text-slate-500">
              Disabled — all non-truncated tables copy 100% of rows
            </span>
          )}
        </div>
        <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
          <Checkbox
            checked={enabled}
            disabled={!editable || (eligibleTargets.length === 0 && !enabled)}
            onChange={(e) => handleToggle(e.target.checked)}
          />
          <span>Enable percentage subsetting</span>
        </label>
      </div>

      {subsetting && (
        <ErrorBoundary
          title="Unable to load subsetting configuration."
          description="Something went wrong while loading the subsetting editor. Your policy edits are still intact."
          onReset={() => {
            SubsettingPanelBody.reset();
          }}
        >
          <Suspense
            fallback={
              <div className="pt-1 border-t border-slate-100">
                <LoadingStatus as="p" className="text-xs text-slate-600">
                  Loading subsetting configuration…
                </LoadingStatus>
              </div>
            }
          >
            <SubsettingPanelBody
              tables={tables}
              catalogTables={catalogTables}
              subsetting={subsetting}
              policyVirtualForeignKeys={policyVirtualForeignKeys}
              editable={editable}
              onChange={onChange}
              onChangePolicyVirtualForeignKeys={onChangePolicyVirtualForeignKeys}
              onMigrateLegacyVirtualForeignKey={onMigrateLegacyVirtualForeignKey}
              policyId={policyId}
              snapshotId={snapshotId}
              snapshotReady={snapshotReady}
              onWaveCountChange={setWaveCount}
              predicateFocusRequest={predicateFocusRequest}
            />
          </Suspense>
        </ErrorBoundary>
      )}
    </section>
  );
});
