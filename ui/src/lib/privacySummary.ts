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
