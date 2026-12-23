import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlertTriangle, GitBranch, X } from 'lucide-react';
import type {
  CatalogTable,
  LookupTableMode,
  PolicyCycleBreakEdge,
  PolicySubsettingConfig,
} from '../api/types';
import {
  buildSubsetGraphPreview,
  type SubsetPreviewRole,
  type SubsetTableSummary,
} from '../lib/subsetGraph';
import { Checkbox, FieldError, Select, TextInput } from './FormControls';
import { restoreFocusOrFallback } from './LiveStatusRegion';
import { useListRemovalFocus } from '../lib/useDismissFocusRestore';

export interface SubsettingPanelProps {
  tables: readonly SubsetTableSummary[];
  catalogTables: readonly CatalogTable[];
  subsetting: PolicySubsettingConfig | null | undefined;
  editable: boolean;
  onChange: (next: PolicySubsettingConfig | null) => void;
}

function tableKey(t: { schema_name: string; table_name: string }): string {
  return `${t.schema_name}.${t.table_name}`;
}

function roleBadgeClass(role: SubsetPreviewRole): string {
  switch (role) {
    case 'root':
      return 'bg-indigo-100 text-indigo-800 border-indigo-200';
    case 'downstream':
      return 'bg-sky-100 text-sky-800 border-sky-200';
    case 'upstream_lookup':
      return 'bg-emerald-100 text-emerald-800 border-emerald-200';
    case 'truncate':
      return 'bg-amber-100 text-amber-900 border-amber-200';
    case 'full':
      return 'bg-slate-100 text-slate-700 border-slate-200';
  }
}

function roleLabel(role: SubsetPreviewRole, samplePercent: number): string {
  switch (role) {
    case 'root':
      return `Root (${samplePercent}%)`;
    case 'downstream':
      return 'Downstream FK';
    case 'upstream_lookup':
      return 'Lookup (referenced)';
    case 'truncate':
      return 'Truncate (0 rows)';
    case 'full':
      return 'Full copy';
  }
}

export const SubsettingPanel = memo(function SubsettingPanel({
  tables,
  catalogTables,
  subsetting,
  editable,
  onChange,
}: SubsettingPanelProps) {
  const eligibleTargets = useMemo(
    () => tables.filter((t) => (t.mode ?? 'de_identify') !== 'truncate'),
    [tables],
  );

  const preview = useMemo(
    () => buildSubsetGraphPreview(tables, catalogTables, subsetting),
    [tables, catalogTables, subsetting],
  );

  const enabled = Boolean(subsetting);

  const handleToggle = (checked: boolean) => {
    if (!checked) {
      onChange(null);
      return;
    }
    const first = eligibleTargets[0] ?? tables[0];
    onChange({
      target_schema: first?.schema_name ?? 'dbo',
      target_table: first?.table_name ?? '',
      sample_percent: 10,
      root_predicate: null,
      seed_ref: 'lower-env-seed-v1',
      lookup_mode: 'full',
      cycle_break_edges: [],
    });
  };

  const patch = (partial: Partial<PolicySubsettingConfig>) => {
    if (!subsetting) return;
    onChange({ ...subsetting, ...partial });
  };

  const handleTargetChange = (key: string) => {
    const match = eligibleTargets.find((t) => tableKey(t) === key);
    if (!match) return;
    patch({
      target_schema: match.schema_name,
      target_table: match.table_name,
    });
  };

  const targetSelectId = useId();
  const targetErrorId = `${targetSelectId}-error`;
  const targetSelectRef = useRef<HTMLSelectElement | null>(null);
  const firstCycleBreakBtnRef = useRef<HTMLButtonElement | null>(null);
  const pendingCycleBreakFocusRef = useRef(false);

  const [samplePercentDraft, setSamplePercentDraft] = useState<{
    source: PolicySubsettingConfig | null | undefined;
    value: string;
  } | null>(null);

  const displayedSamplePercent =
    samplePercentDraft && samplePercentDraft.source === subsetting
      ? samplePercentDraft.value
      : subsetting
        ? String(subsetting.sample_percent)
        : '';

  const cycleBreakCount = subsetting?.cycle_break_edges?.length ?? 0;

  const { armRemovalFocus: armCycleBreakRemovalFocus, getItemRef: getCycleBreakChipRef } =
    useListRemovalFocus({
      itemCount: cycleBreakCount,
      fallbackRefs: [firstCycleBreakBtnRef, targetSelectRef],
    });

  useEffect(() => {
    if (!pendingCycleBreakFocusRef.current) return;
    pendingCycleBreakFocusRef.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body) {
      restoreFocusOrFallback({
        current: firstCycleBreakBtnRef.current ?? targetSelectRef.current,
      });
    }
  }, [preview.valid, preview.cycleEdgeCandidates.length, cycleBreakCount]);

  const handleAddCycleBreak = (edge: PolicyCycleBreakEdge) => {
    if (!subsetting) return;
    const existing = subsetting.cycle_break_edges ?? [];
    const exists = existing.some(
      (e) =>
        e.from_schema === edge.from_schema &&
        e.from_table === edge.from_table &&
        e.constraint_name === edge.constraint_name,
    );
    if (exists) return;
    pendingCycleBreakFocusRef.current = true;
    patch({ cycle_break_edges: [...existing, edge] });
  };

  const handleRemoveCycleBreak = (idx: number) => {
    if (!subsetting) return;
    const existing = subsetting.cycle_break_edges ?? [];
    armCycleBreakRemovalFocus(idx);
    patch({ cycle_break_edges: existing.filter((_, i) => i !== idx) });
  };

  const selectedTargetKey = subsetting
    ? `${subsetting.target_schema}.${subsetting.target_table}`
    : '';

  const invalidTargetReason = useMemo<'removed' | 'truncated' | null>(() => {
    if (!subsetting) return null;
    if (eligibleTargets.some((t) => tableKey(t) === selectedTargetKey)) {
      return null;
    }
    const matchingTable = tables.find((t) => tableKey(t) === selectedTargetKey);
    return (matchingTable?.mode ?? 'de_identify') === 'truncate' ? 'truncated' : 'removed';
  }, [subsetting, eligibleTargets, tables, selectedTargetKey]);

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
              {subsetting.sample_percent}% · {selectedTargetKey || '(no target)'}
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
        <div className="space-y-3 pt-1 border-t border-slate-100">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <div className="space-y-1">
              <label htmlFor={targetSelectId} className="block font-medium text-slate-700">
                Target root table
              </label>
              <Select
                id={targetSelectId}
                ref={targetSelectRef}
                disabled={!editable}
                invalid={Boolean(invalidTargetReason)}
                aria-describedby={invalidTargetReason ? targetErrorId : undefined}
                value={selectedTargetKey}
                onChange={(e) => handleTargetChange(e.target.value)}
                className="w-full rounded-md px-2 py-1.5 font-mono text-xs"
              >
                {invalidTargetReason && (
                  <option value={selectedTargetKey} disabled>
                    {selectedTargetKey} (invalid — {invalidTargetReason})
                  </option>
                )}
                {eligibleTargets.length === 0 && (
                  <option value="" disabled={Boolean(invalidTargetReason)}>
                    (no eligible non-truncated tables)
                  </option>
                )}
                {eligibleTargets.map((t) => {
                  const k = tableKey(t);
                  return (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  );
                })}
              </Select>
              <FieldError
                id={targetErrorId}
                error={
                  invalidTargetReason
                    ? 'Selected table is no longer eligible. Choose another table.'
                    : null
                }
              />
            </div>

            <label className="block space-y-1">
              <span className="font-medium text-slate-700">Sample percentage (1–100%)</span>
              <div className="flex items-center gap-1.5">
                <TextInput
                  type="number"
                  disabled={!editable}
                  min={1}
                  max={100}
                  value={displayedSamplePercent}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setSamplePercentDraft({ source: subsetting, value: raw });
                    const trimmed = raw.trim();
                    if (!/^\d+$/.test(trimmed)) return;
                    const parsed = Number.parseInt(trimmed, 10);
                    if (parsed >= 1 && parsed <= 100 && parsed !== subsetting.sample_percent) {
                      patch({ sample_percent: parsed });
                    }
                  }}
                  onBlur={() => {
                    const trimmed = displayedSamplePercent.trim();
                    setSamplePercentDraft(null);
                    if (!/^-?\d+$/.test(trimmed)) {
                      return;
                    }
                    const parsed = Number.parseInt(trimmed, 10);
                    if (Number.isNaN(parsed)) {
                      return;
                    }
                    const clamped = Math.min(100, Math.max(1, parsed));
                    if (clamped !== subsetting.sample_percent) {
                      patch({ sample_percent: clamped });
                    }
                  }}
                  className="w-full rounded-md px-2 py-1.5 font-mono text-xs"
                />
                <span aria-hidden="true" className="text-slate-500 font-semibold">
                  %
                </span>
              </div>
            </label>

            <label className="block space-y-1">
              <span className="font-medium text-slate-700">Deterministic seed ref</span>
              <TextInput
                disabled={!editable}
                value={subsetting.seed_ref}
                onChange={(e) => patch({ seed_ref: e.target.value })}
                placeholder="lower-env-seed-v1"
                className="w-full rounded-md px-2 py-1.5 font-mono text-xs"
              />
            </label>

            <label className="block space-y-1">
              <span className="font-medium text-slate-700">Upstream lookup tables</span>
              <Select
                disabled={!editable}
                value={subsetting.lookup_mode ?? 'full'}
                onChange={(e) => patch({ lookup_mode: e.target.value as LookupTableMode })}
                className="w-full rounded-md px-2 py-1.5 text-xs"
              >
                <option value="full">Full copy (default)</option>
                <option value="referenced_only">Referenced rows only</option>
              </Select>
            </label>
          </div>

          <label className="block space-y-1 text-xs">
            <span className="font-medium text-slate-700">
              Optional root filter predicate (applied before sampling)
            </span>
            <TextInput
              disabled={!editable}
              value={subsetting.root_predicate ?? ''}
              onChange={(e) => patch({ root_predicate: e.target.value || null })}
              onBlur={(e) => {
                const normalized = e.target.value.trim() || null;
                if ((subsetting.root_predicate ?? null) !== normalized) {
                  patch({ root_predicate: normalized });
                }
              }}
              placeholder="e.g. region_code = 'US'"
              className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
            />
          </label>

          {(subsetting.cycle_break_edges ?? []).length > 0 && (
            <div className="space-y-1">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                Cycle-breaking edges
              </p>
              <div className="flex flex-wrap gap-1.5">
                {(subsetting.cycle_break_edges ?? []).map((edge, idx) => (
                  <span
                    key={`${edge.from_schema}.${edge.from_table}:${edge.constraint_name}`}
                    className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 font-mono text-[11px] text-amber-900"
                  >
                    {edge.from_schema}.{edge.from_table} ({edge.constraint_name})
                    {editable && (
                      <button
                        ref={getCycleBreakChipRef(idx)}
                        type="button"
                        aria-label={`Remove cycle-breaking edge ${edge.constraint_name}`}
                        onClick={() => handleRemoveCycleBreak(idx)}
                        className="text-amber-700 hover:text-amber-950"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
            </div>
          )}

          <div
            role="region"
            data-testid="fk-cascade-preview"
            aria-label="Foreign-key cascade preview"
            className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-2"
          >
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-semibold text-slate-800">
                FK cascade preview (read-only)
              </h4>
              {preview.valid && (
                <span className="text-[11px] text-slate-500">
                  {preview.waves.length} execution {preview.waves.length === 1 ? 'wave' : 'waves'}
                </span>
              )}
            </div>

            {!preview.valid ? (
              <div className="rounded-md border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-900 space-y-2">
                <div role="alert" className="flex items-start gap-2">
                  <AlertTriangle
                    className="h-4 w-4 shrink-0 text-rose-700 mt-0.5"
                    aria-hidden="true"
                  />
                  <span>{preview.error}</span>
                </div>
                {editable && preview.cycleEdgeCandidates.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pl-6">
                    {preview.cycleEdgeCandidates.map((cand, index) => (
                      <button
                        key={`${cand.fromSchema}.${cand.fromTable}:${cand.constraintName}`}
                        ref={index === 0 ? firstCycleBreakBtnRef : undefined}
                        type="button"
                        onClick={() =>
                          handleAddCycleBreak({
                            from_schema: cand.fromSchema,
                            from_table: cand.fromTable,
                            constraint_name: cand.constraintName,
                          })
                        }
                        className="rounded-full border border-rose-300 bg-white px-2.5 py-0.5 font-mono text-[11px] font-medium text-rose-800 hover:bg-rose-100"
                      >
                        Break edge: {cand.fromSchema}.{cand.fromTable} ({cand.constraintName})
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <ol className="space-y-2">
                {preview.waves.map((wave) => (
                  <li
                    key={wave.index}
                    className="rounded-md border border-slate-200 bg-white px-3 py-2 space-y-1.5"
                  >
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      Wave {wave.index + 1}
                    </div>
                    <ul className="space-y-1">
                      {wave.steps.map((step) => (
                        <li
                          key={step.table}
                          className="flex flex-wrap items-center justify-between gap-2 text-xs"
                        >
                          <div className="flex flex-wrap items-center gap-2 min-w-0">
                            <span className="font-mono font-medium text-slate-900">
                              {step.table}
                            </span>
                            <span
                              className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${roleBadgeClass(step.role)}`}
                            >
                              {roleLabel(step.role, subsetting.sample_percent)}
                            </span>
                          </div>
                          {step.incomingEdges.length > 0 && (
                            <span className="font-mono text-[11px] text-slate-600">
                              {step.incomingEdges
                                .map((e) =>
                                  e.direction === 'parent_to_child'
                                    ? `← ${e.fromTable} (${e.columns.join(', ')} → ${e.referencedColumns.join(', ')})`
                                    : `← refs from ${e.fromTable} (${e.columns.join(', ')})`,
                                )
                                .join(' · ')}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      )}
    </section>
  );
});
