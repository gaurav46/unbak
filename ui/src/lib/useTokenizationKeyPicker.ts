import { useMemo } from 'react';
import { useKeys } from '../api/hooks';
import type { SecretRef } from '../api/types';
import { usePickerQueryStatus, type PickerQueryStatus } from '../components/PickerQueryState';

export interface UseTokenizationKeyPickerOptions {
  /** Whether the underlying `useKeys` query is enabled. Defaults to `true`. */
  enabled?: boolean;
  /** Whether to build a `PickerQueryStatus` object. Defaults to `enabled`. */
  includeStatus?: boolean;
}

export interface UseTokenizationKeyPickerResult {
  keysQuery: ReturnType<typeof useKeys>;
  tokenizationKeys: SecretRef[];
  keysQueryStatus: PickerQueryStatus | undefined;
}

export function useTokenizationKeyPicker({
  enabled = true,
  includeStatus = enabled,
}: UseTokenizationKeyPickerOptions = {}): UseTokenizationKeyPickerResult {
  const keysQuery = useKeys(enabled);
  const keysQueryStatus = usePickerQueryStatus(keysQuery, includeStatus);
  const tokenizationKeys = useMemo(
    () => (keysQuery.data ?? []).filter((k) => k.purpose === 'tokenization'),
    [keysQuery.data],
  );

  return {
    keysQuery,
    tokenizationKeys,
    keysQueryStatus,
  };
}
