import { LinkHorizontal, SlidersHorizontal, TriangleExclamationPoint } from 'lucide-react';
import type { FkPropagationSummaryStats } from '../lib/fkInheritance';
import { Checkbox } from './FormControls';

export interface FkPropagationSummaryBannerProps {
  stats: FkPropagationSummaryStats;
  showInheritedFks: boolean;
  onChangeShowInheritedFks: (next: boolean) => void;
  onOpenVirtualFks?: (trigger?: HTMLButtonElement | null) => void;
  scopeLabel?: string;
}

type BannerVariant = 'active' | 'conflict' | 'overridden' | 'inactive';

function resolveBannerVariant(stats: FkPropagationSummaryStats): BannerVariant {
  if (stats.inheritedCount > 0) return 'active';
  if (stats.conflictCount > 0) return 'conflict';
  if (stats.overriddenCount > 0) return 'overridden';
  return 'inactive';
}

const BANNER_STYLES: Record<
  BannerVariant,
  {
    container: string;
    iconWrapper: string;
    body: string;
    actionLink: string;
  }
> = {
  active: {
    container: 'border-emerald-200 bg-emerald-50/80 text-emerald-950',
    iconWrapper: 'bg-emerald-100 text-emerald-700',
    body: 'text-emerald-900',
    actionLink: 'text-emerald-800 hover:text-emerald-950',
  },
  conflict: {
    container: 'border-rose-200 bg-rose-50/80 text-rose-950',
    iconWrapper: 'bg-rose-100 text-rose-700',
    body: 'text-rose-900',
    actionLink: 'text-rose-800 hover:text-rose-950',
  },
  overridden: {
    container: 'border-amber-200 bg-amber-50/80 text-amber-950',
    iconWrapper: 'bg-amber-100 text-amber-800',
    body: 'text-amber-900',
    actionLink: 'text-amber-900 hover:text-amber-950',
  },
  inactive: {
    container: 'border-slate-200 bg-slate-50/80 text-slate-900',
    iconWrapper: 'bg-slate-200/80 text-slate-600',
    body: 'text-slate-700',
    actionLink: 'text-slate-700 hover:text-slate-950',
  },
};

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

  const variant = resolveBannerVariant(stats);
  const styles = BANNER_STYLES[variant];
  const scopeSuffix = scopeLabel ? ` (${scopeLabel})` : '';
  const overriddenSuffix =
    stats.overriddenCount > 0
      ? ` · ${stats.overriddenCount} custom ${stats.overriddenCount === 1 ? 'override' : 'overrides'}`
      : '';

  let heading: string;
  let description: string;
  switch (variant) {
    case 'active':
      heading = `Auto-propagation active${scopeSuffix}:`;
      description = `${stats.inheritedCount} ${
        stats.inheritedCount === 1 ? 'foreign key column inherits' : 'foreign key columns inherit'
      } deterministic generators from parent PKs${overriddenSuffix}`;
      break;
    case 'conflict':
      heading = `FK propagation conflicts${scopeSuffix}:`;
      description = `No foreign key columns currently inherit parent PK rules · ${stats.conflictCount} ${
        stats.conflictCount === 1 ? 'conflict requires' : 'conflicts require'
      } review${overriddenSuffix}`;
      break;
    case 'overridden':
      heading = `Custom FK overrides active${scopeSuffix}:`;
      description = `No foreign key columns currently inherit parent PK rules · ${stats.overriddenCount} custom ${
        stats.overriddenCount === 1 ? 'override' : 'overrides'
      } configured`;
      break;
    case 'inactive':
      heading = `Auto-propagation inactive${scopeSuffix}:`;
      description =
        stats.totalFkCount > 0
          ? `No foreign key columns currently inherit parent PK rules (${stats.totalFkCount} ${
              stats.totalFkCount === 1 ? 'foreign key' : 'foreign keys'
            } detected)`
          : 'No foreign key columns currently inherit parent PK rules';
      break;
  }

  return (
    <div
      data-testid="fk-propagation-summary-banner"
      data-variant={variant}
      className={`flex flex-wrap items-center justify-between gap-2.5 rounded-lg border px-3 py-2 text-xs ${styles.container}`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span
          className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${styles.iconWrapper}`}
        >
          {variant === 'conflict' ? (
            <TriangleExclamationPoint className="h-3.5 w-3.5" aria-hidden="true" />
          ) : variant === 'overridden' ? (
            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <LinkHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </span>
        <span className="font-medium">{heading}</span>
        <span className={styles.body}>{description}</span>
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
            className={`text-xs font-semibold hover:underline whitespace-nowrap ${styles.actionLink}`}
          >
            Manage virtual FKs
            {stats.virtualFkCount > 0 ? ` (${stats.virtualFkCount})` : ''}
          </button>
        )}
      </div>
    </div>
  );
}
