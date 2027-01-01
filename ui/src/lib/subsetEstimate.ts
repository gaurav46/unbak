import type {
  PolicyDefinition,
  PolicySubsettingConfig,
  PolicySubsetEstimateRequest,
  PolicyVirtualForeignKey,
} from '../api/types';
import { hashDeterministicValue } from './deterministicHash';
import type { SubsetTableSummary } from './subsetGraph';

/**
 * Project policy tables, subsetting config, and policy-level virtual foreign keys down to the
 * minimal {@link PolicyDefinition} inspected by `POST /api/policies/{id}/subset-estimate`
 * (`schema_name`, `table_name`, `mode`, `subsetting`, and `virtual_foreign_keys`).
 * Column-transform edits do not alter the projected payload.
 */
export function projectPolicyDefinitionForSubsetEstimate(
  tables: readonly SubsetTableSummary[],
  subsetting: PolicySubsettingConfig | null | undefined,
  policyVirtualForeignKeys?: readonly PolicyVirtualForeignKey[] | null,
): PolicyDefinition {
  const topLevelVirtualForeignKeys =
    policyVirtualForeignKeys && policyVirtualForeignKeys.length > 0
      ? [...policyVirtualForeignKeys]
      : undefined;
  return {
    tables: tables.map((table) => ({
      schema_name: table.schema_name,
      table_name: table.table_name,
      mode: table.mode ?? 'de_identify',
      columns: [],
      rows: [],
    })),
    subsetting: subsetting ?? null,
    ...(topLevelVirtualForeignKeys !== undefined
      ? { virtual_foreign_keys: topLevelVirtualForeignKeys }
      : {}),
  };
}

/**
 * Deterministic 128-bit FNV-1a digest for {@link PolicySubsetEstimateRequest} used as a stable
 * React Query cache key segment.
 */
export function hashPolicySubsetEstimateRequest(req: PolicySubsetEstimateRequest): string {
  return hashDeterministicValue(req);
}
