import { LinkHorizontal, TriangleExclamationPoint } from 'lucide-react';
import type { FkPropagationSummaryStats } from '../lib/fkInheritance';
import { Checkbox } from './FormControls';

export interface FkPropagationSummaryBannerProps {
  stats: FkPropagationSummaryStats;
  showInheritedFks: boolean;
  onChangeShowInheritedFks: (next: boolean) => void;
  onOpenVirtualFks?: (trigger?: HTMLButtonElement | null) => void;
  scopeLabel?: string;
}

export function FkPropagationSummaryBanner({
  stats,
  showInheritedFks,
  onChangeShowInheritedFks,
  onOpenVirtualFks,
  scopeLabel,
}: FkPropagationSummaryBannerProps) {
  if (stats.totalFkCount === 0 && stats.virtualFkCount === 0) {
    return null;
  }

  return (
    <div
      data-testid="fk-propagation-summary-banner"
      className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-emerald-200 bg-emerald-50/80 px-3 py-2 text-xs text-emerald-950"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-emerald-700">
          <LinkHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
        <span className="font-medium">
          Auto-propagation active{scopeLabel ? ` (${scopeLabel})` : ''}:
        </span>
        <span className="text-emerald-900">
          {stats.inheritedCount}{' '}
          {stats.inheritedCount === 1
            ? 'foreign key column inherits'
            : 'foreign key columns inherit'}{' '}
          deterministic generators from parent PKs
          {stats.overriddenCount > 0
            ? ` · ${stats.overriddenCount} custom ${stats.overriddenCount === 1 ? 'override' : 'overrides'}`
            : ''}
        </span>
        {stats.conflictCount > 0 && (
          <span className="inline-flex items-center gap-1 rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-800">
            <TriangleExclamationPoint className="h-3 w-3" aria-hidden="true" />
            {stats.conflictCount} {stats.conflictCount === 1 ? 'conflict' : 'conflicts'}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        {stats.inheritedCount > 0 && (
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-emerald-900 whitespace-nowrap">
            <Checkbox
              checked={showInheritedFks}
              onChange={(e) => onChangeShowInheritedFks(e.target.checked)}
            />
            <span>Show inherited FKs ({stats.inheritedCount})</span>
          </label>
        )}
        {onOpenVirtualFks && (
          <button
            type="button"
            onClick={(e) => onOpenVirtualFks(e.currentTarget)}
            className="text-xs font-semibold text-emerald-800 hover:text-emerald-950 hover:underline whitespace-nowrap"
          >
            Manage virtual FKs
            {stats.virtualFkCount > 0 ? ` (${stats.virtualFkCount})` : ''}
          </button>
        )}
      </div>
    </div>
  );
}
