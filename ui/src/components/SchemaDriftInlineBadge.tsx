import type { RefObject } from 'react';
import { TriangleExclamationPoint } from 'lucide-react';
import type { SchemaChange, SchemaChangeKind } from '../api/types';
import { formatChangeKindLabel } from '../lib/presentation';
import { DetailPopover } from './DetailPopover';

function formatShortDriftBadgeLabel(kind: SchemaChangeKind): string {
  switch (kind) {
    case 'table_added':
      return 'Table added';
    case 'table_removed':
      return 'Table removed';
    case 'column_added':
      return 'Added';
    case 'column_removed':
      return 'Removed';
    case 'type_changed':
      return 'Type changed';
    case 'nullability_changed':
      return 'Nullability';
    case 'primary_key_changed':
      return 'PK changed';
  }
}

export function SchemaDriftInlineBadge({
  change,
  scrollContainerRef,
  resetKey,
}: {
  change: SchemaChange;
  scrollContainerRef?: RefObject<HTMLElement | null>;
  resetKey?: string;
}) {
  const isBreaking = change.severity === 'breaking';
  const kindLabel = formatChangeKindLabel(change.change_kind);
  const content = change.details ? change.details : kindLabel;
  const targetName = change.column_name || change.table_name;

  return (
    <DetailPopover
      heading={kindLabel}
      content={content}
      ariaLabel={targetName ? `${kindLabel} details for ${targetName}` : `${kindLabel} details`}
      triggerTestId={`drift-badge-${change.change_kind}`}
      scrollContainerRef={scrollContainerRef}
      resetKey={resetKey}
      triggerClassName={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap cursor-pointer ${
        isBreaking
          ? 'border-rose-600 bg-rose-50 text-rose-800 hover:bg-rose-100'
          : 'border-amber-600 bg-amber-50 text-amber-900 hover:bg-amber-100'
      }`}
    >
      <TriangleExclamationPoint className="h-3 w-3 shrink-0" aria-hidden="true" />
      {formatShortDriftBadgeLabel(change.change_kind)}
    </DetailPopover>
  );
}
