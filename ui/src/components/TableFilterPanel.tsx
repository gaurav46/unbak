import { useId, useState } from 'react';
import { CircleCheck, CircleExclamationPoint, Info } from 'lucide-react';
import type { IncrementalSourceConnection } from './IncrementalTableModeConfig';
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

  return (
    <div
      data-testid="table-filter-panel"
      className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={inputId} className="text-xs font-semibold text-slate-900">
          Table Filter
        </label>
        <span className="text-[11px] font-medium text-slate-500">Row-level source predicate</span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div
          className={`flex flex-1 min-w-60 items-center overflow-hidden rounded-lg border bg-white focus-within:ring-2 ${
            activeValidation.status === 'invalid'
              ? 'border-rose-400 focus-within:border-rose-500 focus-within:ring-rose-200'
              : 'border-outline focus-within:border-indigo-500 focus-within:ring-indigo-200'
          }`}
        >
          <span
            aria-hidden="true"
            className="select-none border-r border-slate-200 bg-slate-100 px-2.5 py-1.5 font-mono text-[11px] font-semibold text-slate-600"
          >
            WHERE
          </span>
          <input
            id={inputId}
            type="text"
            value={currentValue}
            disabled={!editable}
            aria-label={`SQL WHERE predicate for ${tableName}`}
            aria-invalid={activeValidation.status === 'invalid' || undefined}
            aria-describedby={activeValidation.status === 'invalid' ? errorId : undefined}
            placeholder="e.g. status = 'active' AND region_code = 'US'"
            onChange={(e) => {
              const next = e.target.value;
              onChange(next.trim().length > 0 ? next : undefined);
            }}
            onBlur={() => {
              if (trimmed !== currentValue) {
                onChange(trimmed.length > 0 ? trimmed : undefined);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleValidate();
              }
            }}
            className="w-full border-0 bg-white px-2.5 py-1.5 font-mono text-xs text-on-surface placeholder:text-placeholder placeholder:opacity-100 focus:outline-hidden focus:ring-0 disabled:bg-slate-50 disabled:text-slate-500"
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

        {editable && trimmed.length > 0 && (
          <button
            type="button"
            onClick={handleClear}
            className="shrink-0 rounded-lg px-2 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200/60 hover:text-slate-900"
          >
            Clear
          </button>
        )}
      </div>

      {activeValidation.status === 'valid' &&
        (isPostgresPushdown ? (
          <div
            data-testid="table-filter-pushdown-banner"
            className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900"
          >
            <CircleCheck className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
            <span>
              Valid predicate · SQL pushdown active on PostgreSQL (non-matching and NULL rows
              skipped at source)
            </span>
          </div>
        ) : (
          <div
            data-testid="table-filter-worker-banner"
            className="flex items-center gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-950"
          >
            <Info className="h-4 w-4 shrink-0 text-sky-700" aria-hidden="true" />
            <span>
              Valid predicate · Evaluated in worker after extraction (non-matching and NULL rows
              dropped in worker)
            </span>
          </div>
        ))}

      {activeValidation.status === 'invalid' && (
        <div
          id={errorId}
          role="alert"
          data-testid="table-filter-error-banner"
          className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900"
        >
          <CircleExclamationPoint className="h-4 w-4 shrink-0 text-rose-700" aria-hidden="true" />
          <span>{activeValidation.message}</span>
        </div>
      )}
    </div>
  );
}
