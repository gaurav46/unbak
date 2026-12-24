import { memo, useMemo, useRef, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { MinusCircle, PlusCircle, RefreshCw } from 'lucide-react';
import type { ChangeType, PolicyDiffEntry } from '../lib/policyDiff';
import { observeElementRectWithFallback } from '../lib/virtualizer';
import { ScrollableRegion } from './ScrollableRegion';

const STANDARD_ROW_ESTIMATE_PX = 40;
const COMPACT_ROW_ESTIMATE_PX = 34;
const STANDARD_HEADER_HEIGHT_PX = 36;
const COMPACT_HEADER_HEIGHT_PX = 32;
const STANDARD_INITIAL_RECT = { width: 920, height: 420 } as const;
const COMPACT_INITIAL_RECT = { width: 720, height: 320 } as const;

const STANDARD_GRID_COLS =
  'grid-cols-[104px_minmax(140px,1.1fr)_minmax(150px,1.1fr)_minmax(150px,1.3fr)_minmax(150px,1.3fr)]';
const STANDARD_GRID_COLS_WITH_PREVIEW =
  'grid-cols-[104px_minmax(140px,1.1fr)_minmax(150px,1.1fr)_minmax(150px,1.3fr)_minmax(150px,1.3fr)_96px]';
const COMPACT_GRID_COLS =
  'grid-cols-[92px_minmax(120px,1fr)_minmax(130px,1.1fr)_minmax(120px,1.2fr)_minmax(120px,1.2fr)]';
const COMPACT_GRID_COLS_WITH_PREVIEW =
  'grid-cols-[92px_minmax(120px,1fr)_minmax(130px,1.1fr)_minmax(120px,1.2fr)_minmax(120px,1.2fr)_88px]';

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
  renderPreviewAction?: (entry: PolicyDiffEntry, isActivePreview?: boolean) => ReactNode;
  activePreviewKey?: string | null;
  getPreviewKey?: (entry: PolicyDiffEntry) => string | null;
}

interface PolicyDiffRowProps {
  entry: PolicyDiffEntry;
  rowIndex: number;
  start: number;
  gridCols: string;
  cellPad: string;
  isActivePreview: boolean;
  renderPreviewAction?: (entry: PolicyDiffEntry, isActivePreview?: boolean) => ReactNode;
  measureRef: (node: HTMLDivElement | null) => void;
}

const PolicyDiffRow = memo(function PolicyDiffRow({
  entry,
  rowIndex,
  start,
  gridCols,
  cellPad,
  isActivePreview,
  renderPreviewAction,
  measureRef,
}: PolicyDiffRowProps) {
  return (
    <div
      ref={measureRef}
      role="row"
      aria-rowindex={rowIndex + 2}
      data-index={rowIndex}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        transform: `translateY(${start}px)`,
      }}
      className={`grid ${gridCols} items-stretch border-b border-slate-100 bg-white`}
    >
      <div role="cell" aria-colindex={1} className={`${cellPad} flex items-center`}>
        <DiffBadge changeType={entry.changeType} />
      </div>
      <div
        role="cell"
        aria-colindex={2}
        className={`${cellPad} flex items-center min-w-0 font-mono font-medium text-slate-900 wrap-break-word`}
      >
        <span className="min-w-0 wrap-break-word">{entry.table}</span>
      </div>
      <div
        role="cell"
        aria-colindex={3}
        className={`${cellPad} flex items-center min-w-0 font-mono text-slate-700 wrap-break-word`}
      >
        <span className="min-w-0 wrap-break-word">{entry.target}</span>
      </div>
      <div
        role="cell"
        aria-colindex={4}
        className={`${cellPad} flex items-center min-w-0 font-mono text-rose-800 bg-rose-50/40 wrap-break-word`}
      >
        <span className="min-w-0 wrap-break-word">{entry.before ?? '—'}</span>
      </div>
      <div
        role="cell"
        aria-colindex={5}
        className={`${cellPad} flex items-center min-w-0 font-mono text-emerald-900 bg-emerald-50/40 wrap-break-word`}
      >
        <span className="min-w-0 wrap-break-word">{entry.after ?? '—'}</span>
      </div>
      {renderPreviewAction && (
        <div role="cell" aria-colindex={6} className={`${cellPad} flex items-center justify-end`}>
          {renderPreviewAction(entry, isActivePreview)}
        </div>
      )}
    </div>
  );
});

interface PolicyDiffTableVirtualizedProps {
  entries: readonly PolicyDiffEntry[];
  ariaLabel: string;
  keyPrefix?: string;
  beforeLabel: string;
  afterLabel: string;
  compact: boolean;
  className: string;
  testId?: string;
  renderPreviewAction?: (entry: PolicyDiffEntry, isActivePreview?: boolean) => ReactNode;
  activePreviewKey?: string | null;
  getPreviewKey?: (entry: PolicyDiffEntry) => string | null;
}

function PolicyDiffTableVirtualized({
  entries,
  ariaLabel,
  keyPrefix,
  beforeLabel,
  afterLabel,
  compact,
  className,
  testId,
  renderPreviewAction,
  activePreviewKey,
  getPreviewKey,
}: PolicyDiffTableVirtualizedProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const estimatedRowHeight = compact ? COMPACT_ROW_ESTIMATE_PX : STANDARD_ROW_ESTIMATE_PX;
  const hasPreview = Boolean(renderPreviewAction);

  const entryKeys = useMemo(() => {
    const seen = new Map<string, number>();
    return entries.map((entry) => {
      const baseKey = `${keyPrefix ? `${keyPrefix}:` : ''}${entry.table}\0${entry.target}\0${entry.changeType}\0${entry.before ?? ''}\0${entry.after ?? ''}`;
      const occurrence = (seen.get(baseKey) ?? 0) + 1;
      seen.set(baseKey, occurrence);
      return occurrence === 1 ? baseKey : `${baseKey}\0#${occurrence}`;
    });
  }, [entries, keyPrefix]);

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => estimatedRowHeight,
    overscan: 6,
    initialRect: compact ? COMPACT_INITIAL_RECT : STANDARD_INITIAL_RECT,
    getItemKey: (index) => entryKeys[index] ?? index,
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : estimatedRowHeight;
    },
    observeElementRect: observeElementRectWithFallback,
  });

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();

  const cellPad = compact ? 'px-2 py-2 text-[11px]' : 'px-3.5 py-2.5';
  const headPad = compact ? 'px-2 py-2 text-[10px]' : 'px-3.5 py-2';
  const gridCols = compact
    ? hasPreview
      ? COMPACT_GRID_COLS_WITH_PREVIEW
      : COMPACT_GRID_COLS
    : hasPreview
      ? STANDARD_GRID_COLS_WITH_PREVIEW
      : STANDARD_GRID_COLS;
  const minWidthClass = compact
    ? hasPreview
      ? 'min-w-[668px]'
      : 'min-w-[580px]'
    : hasPreview
      ? 'min-w-[776px]'
      : 'min-w-[680px]';
  const maxHeightClass = compact ? 'max-h-[320px]' : 'max-h-[420px]';

  return (
    <ScrollableRegion
      ref={scrollContainerRef}
      axis="both"
      ariaLabel={ariaLabel}
      scrollPaddingTop={compact ? COMPACT_HEADER_HEIGHT_PX : STANDARD_HEADER_HEIGHT_PX}
      className={`${maxHeightClass} ${className}`}
      data-testid={testId}
    >
      <div
        role="table"
        aria-label={ariaLabel}
        aria-rowcount={entries.length + 1}
        aria-colcount={hasPreview ? 6 : 5}
        className={`w-full ${minWidthClass} text-left text-xs`}
      >
        <div role="rowgroup" className="sticky top-0 z-10">
          <div
            role="row"
            aria-rowindex={1}
            className={`grid ${gridCols} items-center border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-600`}
          >
            <div role="columnheader" aria-colindex={1} className={headPad}>
              Change
            </div>
            <div role="columnheader" aria-colindex={2} className={headPad}>
              Table
            </div>
            <div role="columnheader" aria-colindex={3} className={headPad}>
              Target
            </div>
            <div role="columnheader" aria-colindex={4} className={headPad}>
              {beforeLabel}
            </div>
            <div role="columnheader" aria-colindex={5} className={headPad}>
              {afterLabel}
            </div>
            {hasPreview && (
              <div role="columnheader" aria-colindex={6} className={`${headPad} text-right`}>
                Preview
              </div>
            )}
          </div>
        </div>
        <div role="rowgroup" style={{ height: `${totalHeight}px`, position: 'relative' }}>
          {virtualRows.map((virtualRow) => {
            const entry = entries[virtualRow.index];
            if (!entry) return null;
            const isActivePreview =
              activePreviewKey != null &&
              getPreviewKey !== undefined &&
              getPreviewKey(entry) === activePreviewKey;
            return (
              <PolicyDiffRow
                key={entryKeys[virtualRow.index] ?? virtualRow.index}
                entry={entry}
                rowIndex={virtualRow.index}
                start={virtualRow.start}
                gridCols={gridCols}
                cellPad={cellPad}
                isActivePreview={isActivePreview}
                renderPreviewAction={renderPreviewAction}
                measureRef={rowVirtualizer.measureElement}
              />
            );
          })}
        </div>
      </div>
    </ScrollableRegion>
  );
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
  activePreviewKey,
  getPreviewKey,
}: PolicyDiffTableProps) {
  if (entries.length === 0) {
    return <p className="text-xs text-slate-600">{emptyMessage}</p>;
  }

  return (
    <PolicyDiffTableVirtualized
      entries={entries}
      ariaLabel={ariaLabel}
      keyPrefix={keyPrefix}
      beforeLabel={beforeLabel}
      afterLabel={afterLabel}
      compact={compact}
      className={className}
      testId={testId}
      renderPreviewAction={renderPreviewAction}
      activePreviewKey={activePreviewKey}
      getPreviewKey={getPreviewKey}
    />
  );
}

export const PolicyDiffTable = memo(PolicyDiffTableInner);
PolicyDiffTable.displayName = 'PolicyDiffTable';
