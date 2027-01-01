import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  classifyPredicateValidationError,
  formatPredicateValidationError,
  validatePolicyPredicate,
} from '../api/client';
import { predicateContainsRlike, validateRowPredicate } from './rowPredicate';

export const RLIKE_VALIDATION_DEBOUNCE_MS = 250;
export const SERVER_UNREACHABLE_WARNING =
  'Could not verify RLIKE pattern with the server right now. Check your connection or try Validate again.';

type ServerValidationState =
  | { status: 'idle' }
  | { status: 'checking'; key: string }
  | { status: 'valid'; key: string }
  | { status: 'invalid'; key: string; message: string }
  | { status: 'warning'; key: string; message: string };

export type RowPredicateValidationState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'valid' }
  | { status: 'invalid'; message: string }
  | { status: 'warning'; message: string };

export interface UseRowPredicateValidationOptions {
  value: string | null | undefined;
  tableName: string;
  catalogColumnNames: readonly string[];
  editable?: boolean;
  debounceMs?: number;
}

export interface UseRowPredicateValidationResult {
  trimmed: string;
  needsServerValidation: boolean;
  status: RowPredicateValidationState;
  validateNow: () => Promise<RowPredicateValidationState>;
  resetServerValidation: () => void;
}

export type RowPredicatePreflightResult =
  | { ok: true }
  | {
      ok: false;
      kind: 'invalid' | 'rate_limited' | 'client_error' | 'unreachable';
      message: string;
    };

function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) && error.name === 'AbortError';
}

export async function validateRowPredicateWithServer(options: {
  predicate: string;
  columns?: readonly string[];
  tableName: string;
  signal?: AbortSignal;
}): Promise<RowPredicatePreflightResult> {
  const trimmed = options.predicate.trim();
  if (!trimmed) {
    return { ok: true };
  }

  const columns = options.columns && options.columns.length > 0 ? options.columns : undefined;
  const localResult = validateRowPredicate(trimmed, columns, options.tableName);
  if (!localResult.ok) {
    return { ok: false, kind: 'invalid', message: localResult.error };
  }

  if (!predicateContainsRlike(trimmed)) {
    return { ok: true };
  }

  try {
    const serverResult = await validatePolicyPredicate(
      {
        predicate: trimmed,
        columns: columns ? [...columns] : undefined,
        table_name: options.tableName,
      },
      options.signal,
    );
    if (serverResult.valid) {
      return { ok: true };
    }
    return {
      ok: false,
      kind: 'invalid',
      message: serverResult.error?.trim() || 'Invalid RLIKE predicate.',
    };
  } catch (err: unknown) {
    const classified = classifyPredicateValidationError(err);
    return {
      ok: false,
      kind: classified.kind,
      message: formatPredicateValidationError(err, {
        context: 'save',
        tableName: options.tableName,
      }),
    };
  }
}

export function useRowPredicateValidation({
  value,
  tableName,
  catalogColumnNames,
  editable = true,
  debounceMs = RLIKE_VALIDATION_DEBOUNCE_MS,
}: UseRowPredicateValidationOptions): UseRowPredicateValidationResult {
  const trimmed = (value ?? '').trim();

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

  const containsRlike = Boolean(trimmed && localValidation?.ok && predicateContainsRlike(trimmed));
  const needsServerValidation = Boolean(editable && containsRlike);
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
    (
      key: string,
      predicate: string,
      columns: readonly string[],
      targetTable: string,
    ): Promise<RowPredicateValidationState> => {
      cancelPendingServerCheck();
      const seq = requestSeqRef.current;
      const controller = new AbortController();
      abortControllerRef.current = controller;
      setServerValidation({ status: 'checking', key });

      return validatePolicyPredicate(
        {
          predicate,
          columns: columns.length > 0 ? [...columns] : undefined,
          table_name: targetTable,
        },
        controller.signal,
      )
        .then<RowPredicateValidationState>((res) => {
          if (controller.signal.aborted || seq !== requestSeqRef.current) {
            return { status: 'checking' };
          }
          if (res.valid) {
            setServerValidation({ status: 'valid', key });
            return { status: 'valid' };
          }
          const message = res.error?.trim() || 'Invalid RLIKE predicate.';
          setServerValidation({ status: 'invalid', key, message });
          return { status: 'invalid', message };
        })
        .catch<RowPredicateValidationState>((err: unknown) => {
          if (controller.signal.aborted || seq !== requestSeqRef.current || isAbortError(err)) {
            return { status: 'checking' };
          }
          const message = formatPredicateValidationError(err, {
            context: 'panel',
            tableName: targetTable,
          });
          setServerValidation({ status: 'warning', key, message });
          return { status: 'warning', message };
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
      void runServerValidation(validationKey, trimmed, stableCatalogColumns, tableName);
    }, debounceMs);

    return () => {
      cancelPendingServerCheck();
    };
  }, [
    needsServerValidation,
    validationKey,
    trimmed,
    stableCatalogColumns,
    tableName,
    debounceMs,
    cancelPendingServerCheck,
    runServerValidation,
  ]);

  const status: RowPredicateValidationState =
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

  const validateNow = useCallback(async (): Promise<RowPredicateValidationState> => {
    if (!editable) {
      cancelPendingServerCheck();
      return !trimmed || !localValidation
        ? { status: 'idle' }
        : !localValidation.ok
          ? { status: 'invalid', message: localValidation.error }
          : { status: 'valid' };
    }
    if (!trimmed) {
      cancelPendingServerCheck();
      setServerValidation({ status: 'idle' });
      return { status: 'idle' };
    }
    if (!localValidation || !localValidation.ok) {
      cancelPendingServerCheck();
      return { status: 'invalid', message: localValidation?.error ?? 'Invalid predicate.' };
    }
    if (!needsServerValidation) {
      cancelPendingServerCheck();
      return { status: 'valid' };
    }
    return runServerValidation(validationKey, trimmed, stableCatalogColumns, tableName);
  }, [
    editable,
    trimmed,
    localValidation,
    needsServerValidation,
    validationKey,
    stableCatalogColumns,
    tableName,
    cancelPendingServerCheck,
    runServerValidation,
  ]);

  const resetServerValidation = useCallback(() => {
    cancelPendingServerCheck();
    setServerValidation({ status: 'idle' });
  }, [cancelPendingServerCheck]);

  return {
    trimmed,
    needsServerValidation,
    status,
    validateNow,
    resetServerValidation,
  };
}
