import { useId, type Ref } from 'react';
import type { IncrementalSourceConnection } from './IncrementalTableModeConfig';
import { RowPredicateField } from './RowPredicateField';

export interface TableFilterPanelProps {
  tableName: string;
  value: string | null | undefined;
  catalogColumnNames: readonly string[];
  sourceConnection?: IncrementalSourceConnection | null;
  editable: boolean;
  onChange: (next: string | undefined) => void;
  inputRef?: Ref<HTMLInputElement>;
}

export function TableFilterPanel({
  tableName,
  value,
  catalogColumnNames,
  sourceConnection = null,
  editable,
  onChange,
  inputRef,
}: TableFilterPanelProps) {
  const inputId = useId();
  const isPostgresPushdown = sourceConnection?.kind === 'postgres';

  const validBanner = isPostgresPushdown
    ? {
        tone: 'success' as const,
        message:
          'Valid predicate · SQL pushdown active on PostgreSQL (non-matching and NULL rows skipped at source)',
        bannerTestId: 'table-filter-pushdown-banner',
      }
    : {
        tone: 'info' as const,
        message:
          'Valid predicate · Evaluated in worker after extraction (non-matching and NULL rows dropped in worker)',
        bannerTestId: 'table-filter-worker-banner',
      };

  return (
    <div
      data-testid="table-filter-panel"
      className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={inputId} className="text-xs font-semibold text-slate-900">
          Table Filter <span className="sr-only">SQL WHERE predicate for {tableName}</span>
        </label>
        <span className="text-[11px] font-medium text-slate-500">Row-level source predicate</span>
      </div>

      <RowPredicateField
        layout="full"
        id={inputId}
        inputRef={inputRef}
        tableName={tableName}
        value={value}
        catalogColumnNames={catalogColumnNames}
        editable={editable}
        placeholder="e.g. status = 'active' AND region_code = 'US'"
        clearLabel="Clear table filter"
        showValidateButton={true}
        validBanner={validBanner}
        statusBannerTestIds={{
          invalid: 'table-filter-error-banner',
          checking: 'table-filter-checking-banner',
          warning: 'table-filter-warning-banner',
        }}
        onClear={() => onChange(undefined)}
        onChange={(next) => onChange(next.trim().length > 0 ? next : undefined)}
      />
    </div>
  );
}
