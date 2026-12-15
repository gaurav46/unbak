import type { ReactNode } from 'react';
import { MinusCircle, PlusCircle, RefreshCw } from 'lucide-react';
import type { ChangeType, PolicyDiffEntry } from '../lib/policyDiff';
import { ScrollableRegion } from './ScrollableRegion';

export function DiffBadge({ changeType }: { changeType: ChangeType }) {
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
  keyPrefix: string;
  beforeLabel?: string;
  afterLabel?: string;
  emptyMessage?: string;
  testId?: string;
  renderPreviewAction?: (entry: PolicyDiffEntry) => ReactNode;
}

export function PolicyDiffTable({
  entries,
  ariaLabel,
  keyPrefix,
  beforeLabel = 'Before',
  afterLabel = 'After',
  emptyMessage = 'No changes.',
  testId,
  renderPreviewAction,
}: PolicyDiffTableProps) {
  if (entries.length === 0) {
    return <p className="text-xs text-slate-600">{emptyMessage}</p>;
  }

  return (
    <ScrollableRegion
      ariaLabel={ariaLabel}
      data-testid={testId}
      className="rounded-lg border border-slate-200 bg-white"
    >
      <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
        <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
          <tr>
            <th scope="col" className="px-3.5 py-2">
              Change
            </th>
            <th scope="col" className="px-3.5 py-2">
              Table
            </th>
            <th scope="col" className="px-3.5 py-2">
              Target
            </th>
            <th scope="col" className="px-3.5 py-2">
              {beforeLabel}
            </th>
            <th scope="col" className="px-3.5 py-2">
              {afterLabel}
            </th>
            {renderPreviewAction && (
              <th scope="col" className="px-3.5 py-2 text-right">
                Preview
              </th>
            )}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {entries.map((entry, idx) => (
            <tr key={`${keyPrefix}-diff-${idx}`}>
              <td className="px-3.5 py-2.5">
                <DiffBadge changeType={entry.changeType} />
              </td>
              <td className="px-3.5 py-2.5 font-mono font-medium text-slate-900">{entry.table}</td>
              <td className="px-3.5 py-2.5 font-mono text-slate-700">{entry.target}</td>
              <td className="px-3.5 py-2.5 font-mono text-rose-800 bg-rose-50/40">
                {entry.before ?? '—'}
              </td>
              <td className="px-3.5 py-2.5 font-mono text-emerald-900 bg-emerald-50/40">
                {entry.after ?? '—'}
              </td>
              {renderPreviewAction && (
                <td className="px-3.5 py-2.5 text-right">{renderPreviewAction(entry)}</td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollableRegion>
  );
}
