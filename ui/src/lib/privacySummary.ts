import type { InvalidateQueryFilters, QueryKey } from '@tanstack/react-query';
import type {
  PolicyDefinition,
  PolicyPrivacySummaryRequest,
  PolicyPrivacySummaryResponse,
} from '../api/types';
import { hashDeterministicValue } from './deterministicHash';

/**
 * Bound Privacy Hub coverage summary and the exact policy version, draft, snapshot,
 * and request hash metadata it was resolved for.
 */
export interface ResolvedPrivacySummary {
  summary: PolicyPrivacySummaryResponse;
  versionLabel: string;
  isDraft: boolean;
  snapshotId: string | null;
  requestHash: string;
}

/**
 * Normalize the human-readable policy version label for Privacy Hub exports.
 * Brand-new policies with no saved version (`viewedVersionNumber <= 0`) and no
 * draft edits use `'unversioned'` instead of `'v0'`.
 */
export function formatPrivacySummaryVersionLabel(
  viewedVersionNumber: number,
  isDraft: boolean,
): string {
  if (isDraft) {
    return viewedVersionNumber > 0 ? `v${viewedVersionNumber}-draft` : 'draft';
  }
  return viewedVersionNumber > 0 ? `v${viewedVersionNumber}` : 'unversioned';
}

/**
 * Project a {@link PolicyDefinition} down to the minimal subset of fields inspected by
 * `POST /api/policies/{id}/privacy-summary` (`schema_name`, `table_name`, `mode`, `column`,
 * `action`, and `classification`).
 *
 * Non-privacy fields (`subsetting`, `entity_type`, `entity_key_column`, `rows`,
 * `key_name`, `transform_params`, `preset_id`) are omitted so edits to those fields do
 * not alter the privacy summary request or trigger redundant server recomputations.
 */
export function projectPolicyDefinitionForPrivacySummary(
  definition: PolicyDefinition,
): PolicyDefinition {
  return {
    tables: definition.tables.map((table) => ({
      schema_name: table.schema_name,
      table_name: table.table_name,
      mode: table.mode ?? 'de_identify',
      columns: table.columns.map((col) => ({
        column: col.column,
        action: col.action,
        classification: col.classification ?? null,
      })),
    })),
  };
}

/**
 * Compute a compact, deterministic 32-character hexadecimal hash for a
 * {@link PolicyPrivacySummaryRequest} without invoking `JSON.stringify`.
 */
export function hashPolicyPrivacySummaryRequest(body: PolicyPrivacySummaryRequest): string {
  return hashDeterministicValue(body);
}

function isPrivacySummaryQueryKey(queryKey: QueryKey): boolean {
  return queryKey.length === 4 && queryKey[0] === 'policies' && queryKey[2] === 'privacy-summary';
}

function extractPrivacySummarySnapshotId(data: unknown): string | null | undefined {
  if (typeof data !== 'object' || data === null || !('snapshot_id' in data)) {
    return undefined;
  }
  const { snapshot_id: cachedSnapshotId } = data;
  if (typeof cachedSnapshotId === 'string') {
    return cachedSnapshotId.length > 0 ? cachedSnapshotId : null;
  }
  return cachedSnapshotId === null ? null : undefined;
}

/**
 * Create a React Query invalidation predicate matching `privacy-summary` queries under
 * `['policies', *, 'privacy-summary', *]`.
 *
 * When a non-empty `snapshotId` is provided, matches cached entries whose
 * `PolicyPrivacySummaryResponse.snapshot_id` equals `snapshotId` or is null/absent
 * (e.g. unresolved or in-flight queries). When `snapshotId` is omitted, null, or empty,
 * matches all `privacy-summary` queries.
 */
export function createPrivacySummaryQueryPredicate(
  snapshotId?: string | null,
): NonNullable<InvalidateQueryFilters['predicate']> {
  const targetSnapshotId = snapshotId && snapshotId.length > 0 ? snapshotId : null;
  return (query) => {
    if (!isPrivacySummaryQueryKey(query.queryKey)) {
      return false;
    }
    if (targetSnapshotId === null) {
      return true;
    }
    const cachedSnapshotId = extractPrivacySummarySnapshotId(query.state.data);
    return (
      cachedSnapshotId === undefined ||
      cachedSnapshotId === null ||
      cachedSnapshotId === targetSnapshotId
    );
  };
}
