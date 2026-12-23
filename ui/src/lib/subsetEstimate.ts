import type {
  PolicyDefinition,
  PolicySubsettingConfig,
  PolicySubsetEstimateRequest,
} from '../api/types';
import { hashDeterministicValue } from './deterministicHash';
import type { SubsetTableSummary } from './subsetGraph';

/**
 * Project policy tables and subsetting config down to the minimal {@link PolicyDefinition}
 * inspected by `POST /api/policies/{id}/subset-estimate` (`schema_name`, `table_name`, `mode`,
 * and `subsetting`). Column-transform edits do not alter the projected payload.
 */
export function projectPolicyDefinitionForSubsetEstimate(
  tables: readonly SubsetTableSummary[],
  subsetting: PolicySubsettingConfig | null | undefined,
): PolicyDefinition {
  return {
    tables: tables.map((table) => ({
      schema_name: table.schema_name,
      table_name: table.table_name,
      mode: table.mode ?? 'de_identify',
      columns: [],
      rows: [],
    })),
    subsetting: subsetting ?? null,
  };
}

/**
 * Deterministic 128-bit FNV-1a digest for {@link PolicySubsetEstimateRequest} used as a stable
 * React Query cache key segment.
 */
export function hashPolicySubsetEstimateRequest(req: PolicySubsetEstimateRequest): string {
  return hashDeterministicValue(req);
}
