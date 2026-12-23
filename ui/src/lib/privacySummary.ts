import type { PolicyDefinition, PolicyPrivacySummaryRequest } from '../api/types';
import { hashDeterministicValue } from './deterministicHash';

/**
 * Project a {@link PolicyDefinition} down to the minimal subset of fields inspected by
 * `POST /api/policies/{id}/privacy-summary` (`schema_name`, `table_name`, `column`,
 * `action`, and `classification`).
 *
 * Non-privacy fields (`subsetting`, `mode`, `entity_type`, `entity_key_column`, `rows`,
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
