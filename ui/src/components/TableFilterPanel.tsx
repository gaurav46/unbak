import { useId, useState } from 'react';
import type { IncrementalSourceConnection } from './IncrementalTableModeConfig';
import { ClearableTextInput } from './FormControls';
import { LiveStatusRegion, type LiveStatusTone } from './LiveStatusRegion';
import { validateRowPredicate } from '../lib/rowPredicate';

export interface TableFilterPanelProps {
  tableName: string;
  value: string | null | undefined;
  catalogColumnNames: readonly string[];
  sourceConnection?: IncrementalSourceConnection | null;
  editable: boolean;
  onChange: (next: string | undefined) => void;
}

type ValidationState =
  | { status: 'idle' }
  | { status: 'valid'; predicate: string }
  | { status: 'invalid'; predicate: string; message: string };

export function TableFilterPanel({
  tableName,
  value,
  catalogColumnNames,
  sourceConnection = null,
  editable,
  onChange,
}: TableFilterPanelProps) {
  const inputId = useId();
  const errorId = useId();
  const currentValue = value ?? '';
  const trimmed = currentValue.trim();

  const [validation, setValidation] = useState<ValidationState>(() => {
    if (!trimmed) return { status: 'idle' };
    const result = validateRowPredicate(
      trimmed,
      catalogColumnNames.length > 0 ? catalogColumnNames : undefined,
      tableName,
    );
    return result.ok
      ? { status: 'valid', predicate: trimmed }
      : { status: 'invalid', predicate: trimmed, message: result.error };
  });

  // Only show validation feedback that matches the current predicate text.
  const activeValidation: ValidationState =
    validation.status !== 'idle' && validation.predicate === trimmed
      ? validation
      : { status: 'idle' };

  const isPostgresPushdown = sourceConnection?.kind === 'postgres';

  const handleValidate = () => {
    if (!trimmed) {
      setValidation({ status: 'idle' });
      return;
    }
    const result = validateRowPredicate(
      trimmed,
      catalogColumnNames.length > 0 ? catalogColumnNames : undefined,
      tableName,
    );
    if (result.ok) {
      setValidation({ status: 'valid', predicate: trimmed });
    } else {
      setValidation({ status: 'invalid', predicate: trimmed, message: result.error });
    }
  };

  const handleClear = () => {
    onChange(undefined);
    setValidation({ status: 'idle' });
  };

  const isInvalid = activeValidation.status === 'invalid';

  const statusBanner: {
    tone: LiveStatusTone;
    message: string | null;
    bannerTestId?: string;
    id?: string;
  } =
    activeValidation.status === 'valid'
      ? isPostgresPushdown
        ? {
            tone: 'success',
            message:
              'Valid predicate · SQL pushdown active on PostgreSQL (non-matching and NULL rows skipped at source)',
            bannerTestId: 'table-filter-pushdown-banner',
          }
        : {
            tone: 'info',
            message:
              'Valid predicate · Evaluated in worker after extraction (non-matching and NULL rows dropped in worker)',
            bannerTestId: 'table-filter-worker-banner',
          }
      : activeValidation.status === 'invalid'
        ? {
            tone: 'error',
            message: activeValidation.message,
            bannerTestId: 'table-filter-error-banner',
            id: errorId,
          }
        : {
            tone: 'info',
            message: null,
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

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-1 min-w-60 items-stretch">
          <span
            aria-hidden="true"
            className={`flex items-center select-none rounded-l-lg border border-r-0 bg-slate-100 px-2.5 py-1.5 font-mono text-[11px] font-semibold text-slate-600 ${
              isInvalid ? 'border-rose-600' : 'border-outline'
            }`}
          >
            WHERE
          </span>
          <ClearableTextInput
            id={inputId}
            type="text"
            value={currentValue}
            disabled={!editable}
            invalid={isInvalid}
            aria-describedby={isInvalid ? errorId : undefined}
            placeholder="e.g. status = 'active' AND region_code = 'US'"
            showClear={trimmed.length > 0}
            clearButtonContent="Clear"
            clearLabel="Clear table filter"
            onClear={handleClear}
            onChange={(e) => {
              const next = e.target.value;
              onChange(next.trim().length > 0 ? next : undefined);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleValidate();
              }
            }}
            containerClassName="flex-1 min-w-0"
            className="self-stretch rounded-r-lg px-2.5 py-1.5 font-mono text-xs"
          />
        </div>

        <button
          type="button"
          onClick={handleValidate}
          disabled={!trimmed}
          className="shrink-0 rounded-lg border border-outline bg-white px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Validate
        </button>
      </div>

      <LiveStatusRegion
        id={statusBanner.id}
        tone={statusBanner.tone}
        message={statusBanner.message}
        bannerTestId={statusBanner.bannerTestId}
        className="rounded-lg px-3 py-2 text-xs font-normal"
      />
    </div>
  );
}
