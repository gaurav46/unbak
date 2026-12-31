import { useCallback, useEffect, useId, useMemo, useRef, useState, type Ref } from 'react';
import type { IncrementalSourceConnection } from './IncrementalTableModeConfig';
import { ClearableTextInput } from './FormControls';
import { LiveStatusRegion, type LiveStatusTone } from './LiveStatusRegion';
import { ApiClientError, validatePolicyPredicate } from '../api/client';
import { predicateContainsRlike, validateRowPredicate } from '../lib/rowPredicate';

export interface TableFilterPanelProps {
  tableName: string;
  value: string | null | undefined;
  catalogColumnNames: readonly string[];
  sourceConnection?: IncrementalSourceConnection | null;
  editable: boolean;
  onChange: (next: string | undefined) => void;
  inputRef?: Ref<HTMLInputElement>;
}

const RLIKE_VALIDATION_DEBOUNCE_MS = 250;
const SERVER_UNREACHABLE_WARNING =
  'Could not verify RLIKE pattern with the server right now. Check your connection or try Validate again.';

type ServerValidationState =
  | { status: 'idle' }
  | { status: 'checking'; key: string }
  | { status: 'valid'; key: string }
  | { status: 'invalid'; key: string; message: string }
  | { status: 'warning'; key: string; message: string };

type ActiveValidationState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'valid' }
  | { status: 'invalid'; message: string }
  | { status: 'warning'; message: string };

function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) && error.name === 'AbortError';
}

function isNetworkOrGatewayError(error: unknown): boolean {
  if (error instanceof ApiClientError) {
    return (
      error.status === 0 ||
      error.code === 'NETWORK_ERROR' ||
      error.code === 'SERVER_UNREACHABLE' ||
      error.status === 502 ||
      error.status === 503 ||
      error.status === 504
    );
  }
  return true;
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
  const errorId = useId();
  const currentValue = value ?? '';
  const trimmed = currentValue.trim();

  const catalogColumnsKey = catalogColumnNames.join('\0');
  const stableCatalogColumns = useMemo(
    () => (catalogColumnsKey ? catalogColumnsKey.split('\0') : []),
    [catalogColumnsKey],
  );

  const localValidation = useMemo(() => {
    if (!trimmed) return null;
    return validateRowPredicate(
      trimmed,
      stableCatalogColumns.length > 0 ? stableCatalogColumns : undefined,
      tableName,
    );
  }, [trimmed, stableCatalogColumns, tableName]);

  const needsServerValidation = Boolean(
    trimmed && localValidation?.ok && predicateContainsRlike(trimmed),
  );
  const validationKey = `${tableName}\0${catalogColumnsKey}\0${trimmed}`;

  const [serverValidation, setServerValidation] = useState<ServerValidationState>({
    status: 'idle',
  });

  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);

  const cancelPendingServerCheck = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (abortControllerRef.current !== null) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    requestSeqRef.current += 1;
  }, []);

  const runServerValidation = useCallback(
    (key: string, predicate: string, columns: readonly string[], targetTable: string) => {
      cancelPendingServerCheck();
      const seq = requestSeqRef.current;
      const controller = new AbortController();
      abortControllerRef.current = controller;
      setServerValidation({ status: 'checking', key });

      void validatePolicyPredicate(
        {
          predicate,
          columns: columns.length > 0 ? [...columns] : undefined,
          table_name: targetTable,
        },
        controller.signal,
      )
        .then((res) => {
          if (controller.signal.aborted || seq !== requestSeqRef.current) {
            return;
          }
          if (res.valid) {
            setServerValidation({ status: 'valid', key });
          } else {
            setServerValidation({
              status: 'invalid',
              key,
              message: res.error?.trim() || 'Invalid RLIKE predicate.',
            });
          }
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted || seq !== requestSeqRef.current || isAbortError(err)) {
            return;
          }
          if (err instanceof ApiClientError && !isNetworkOrGatewayError(err)) {
            const detail = err.message.trim() || `Request failed with HTTP ${err.status}.`;
            if (err.status === 400 || err.status === 413 || err.status === 422) {
              setServerValidation({
                status: 'invalid',
                key,
                message: `Server rejected RLIKE predicate (HTTP ${err.status}): ${detail}`,
              });
              return;
            }
            setServerValidation({
              status: 'warning',
              key,
              message: `Could not verify RLIKE pattern (HTTP ${err.status}): ${detail}`,
            });
            return;
          }
          setServerValidation({
            status: 'warning',
            key,
            message: SERVER_UNREACHABLE_WARNING,
          });
        });
    },
    [cancelPendingServerCheck],
  );

  useEffect(() => {
    if (!needsServerValidation) {
      cancelPendingServerCheck();
      return undefined;
    }
    cancelPendingServerCheck();
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      runServerValidation(validationKey, trimmed, stableCatalogColumns, tableName);
    }, RLIKE_VALIDATION_DEBOUNCE_MS);

    return () => {
      cancelPendingServerCheck();
    };
  }, [
    needsServerValidation,
    validationKey,
    trimmed,
    stableCatalogColumns,
    tableName,
    cancelPendingServerCheck,
    runServerValidation,
  ]);

  const activeValidation: ActiveValidationState =
    !trimmed || !localValidation
      ? { status: 'idle' }
      : !localValidation.ok
        ? { status: 'invalid', message: localValidation.error }
        : !needsServerValidation
          ? { status: 'valid' }
          : serverValidation.status !== 'idle' && serverValidation.key === validationKey
            ? serverValidation.status === 'invalid'
              ? { status: 'invalid', message: serverValidation.message }
              : serverValidation.status === 'warning'
                ? { status: 'warning', message: serverValidation.message }
                : { status: serverValidation.status }
            : { status: 'checking' };

  const isPostgresPushdown = sourceConnection?.kind === 'postgres';

  const handleValidate = () => {
    if (!trimmed) {
      cancelPendingServerCheck();
      setServerValidation({ status: 'idle' });
      return;
    }
    if (needsServerValidation) {
      runServerValidation(validationKey, trimmed, stableCatalogColumns, tableName);
    }
  };

  const handleClear = () => {
    cancelPendingServerCheck();
    setServerValidation({ status: 'idle' });
    onChange(undefined);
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
        : activeValidation.status === 'checking'
          ? {
              tone: 'neutral',
              message: 'Validating RLIKE pattern…',
              bannerTestId: 'table-filter-checking-banner',
            }
          : activeValidation.status === 'warning'
            ? {
                tone: 'warning',
                message: activeValidation.message,
                bannerTestId: 'table-filter-warning-banner',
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
            ref={inputRef}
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
