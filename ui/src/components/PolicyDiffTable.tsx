import { memo, type ReactNode } from 'react';
import { MinusCircle, PlusCircle, RefreshCw } from 'lucide-react';
import type { ChangeType, PolicyDiffEntry } from '../lib/policyDiff';
import { ScrollableRegion } from './ScrollableRegion';

function DiffBadge({ changeType }: { changeType: ChangeType }) {
  if (changeType === 'added') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
        <PlusCircle className="h-3 w-3" aria-hidden="true" />
        Added
      </span>
    );
  }
  if (changeType === 'removed') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-800">
        <MinusCircle className="h-3 w-3" aria-hidden="true" />
        Removed
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
      <RefreshCw className="h-3 w-3" aria-hidden="true" />
      Changed
    </span>
  );
}

export interface PolicyDiffTableProps {
  entries: readonly PolicyDiffEntry[];
  ariaLabel: string;
  keyPrefix?: string;
  emptyMessage?: string;
  beforeLabel?: string;
  afterLabel?: string;
  compact?: boolean;
  className?: string;
  testId?: string;
  renderPreviewAction?: (entry: PolicyDiffEntry) => ReactNode;
}

function PolicyDiffTableInner({
  entries,
  ariaLabel,
  keyPrefix,
  emptyMessage = 'No changes.',
  beforeLabel = 'Before',
  afterLabel = 'After',
  compact = false,
  className = 'rounded-lg border border-slate-200 bg-white',
  testId,
  renderPreviewAction,
}: PolicyDiffTableProps) {
  if (entries.length === 0) {
    return <p className="text-xs text-slate-600">{emptyMessage}</p>;
  }

  const cellPad = compact ? 'px-2 py-2 text-[11px]' : 'px-3.5 py-2.5';
  const headPad = compact ? 'px-2 py-2 text-[10px]' : 'px-3.5 py-2';

  return (
    <ScrollableRegion ariaLabel={ariaLabel} className={className} data-testid={testId}>
      <table className="w-full divide-y divide-slate-200 text-left text-xs">
        <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-600">
          <tr>
            <th scope="col" className={headPad}>
              Change
            </th>
            <th scope="col" className={headPad}>
              Table
            </th>
            <th scope="col" className={headPad}>
              Target
            </th>
            <th scope="col" className={headPad}>
              {beforeLabel}
            </th>
            <th scope="col" className={headPad}>
              {afterLabel}
            </th>
            {renderPreviewAction && (
              <th scope="col" className={`${headPad} text-right`}>
                Preview
              </th>
            )}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {entries.map((d, idx) => (
            <tr
              key={
                keyPrefix
                  ? `${keyPrefix}-diff-${idx}`
                  : `${d.table}-${d.target}-${d.changeType}-${idx}`
              }
            >
              <td className={cellPad}>
                <DiffBadge changeType={d.changeType} />
              </td>
              <td className={`${cellPad} font-mono font-medium text-slate-900`}>{d.table}</td>
              <td className={`${cellPad} font-mono text-slate-700`}>{d.target}</td>
              <td className={`${cellPad} font-mono text-rose-800 bg-rose-50/40`}>
                {d.before ?? '—'}
              </td>
              <td className={`${cellPad} font-mono text-emerald-900 bg-emerald-50/40`}>
                {d.after ?? '—'}
              </td>
              {renderPreviewAction && (
                <td className={`${cellPad} text-right`}>{renderPreviewAction(d)}</td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollableRegion>
  );
}

export const PolicyDiffTable = memo(PolicyDiffTableInner);
PolicyDiffTable.displayName = 'PolicyDiffTable';
