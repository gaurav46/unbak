import { TriangleExclamationPoint } from 'lucide-react';
import type { SchemaChange, SchemaChangeKind } from '../api/types';
import { formatChangeKindLabel } from '../lib/presentation';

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

export function SchemaDriftInlineBadge({ change }: { change: SchemaChange }) {
  const isBreaking = change.severity === 'breaking';
  const title = change.details
    ? `${formatChangeKindLabel(change.change_kind)}: ${change.details}`
    : formatChangeKindLabel(change.change_kind);

  return (
    <span
      data-testid={`drift-badge-${change.change_kind}`}
      title={title}
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap ${
        isBreaking
          ? 'border-rose-300 bg-rose-50 text-rose-800'
          : 'border-amber-300 bg-amber-50 text-amber-900'
      }`}
    >
      <TriangleExclamationPoint className="h-3 w-3 shrink-0" aria-hidden="true" />
      {formatShortDriftBadgeLabel(change.change_kind)}
    </span>
  );
}
