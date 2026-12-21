import type { ClassificationLabel, ClassificationSuggestion, SuggestionStatus } from '../api/types';

export type StatusFilter = 'all' | SuggestionStatus;

export interface QueueFilters {
  statusFilter: StatusFilter;
  searchText: string;
  tableFilter: string;
  labelFilter: '' | ClassificationLabel;
  minScore: number;
}

export function matchesSuggestionFilters(
  suggestion: ClassificationSuggestion,
  filters: QueueFilters,
  normalizedSearchTerm: string,
): boolean {
  if (filters.statusFilter !== 'all' && suggestion.status !== filters.statusFilter) return false;
  if (filters.tableFilter && suggestion.table_ref !== filters.tableFilter) return false;
  if (filters.labelFilter) {
    const effectiveLabel = suggestion.approved_classification?.label ?? suggestion.suggested_label;
    if (effectiveLabel !== filters.labelFilter) return false;
  }
  if (filters.minScore > 0 && Math.round(suggestion.score * 100) < filters.minScore) return false;
  if (normalizedSearchTerm) {
    const qualified = `${suggestion.table_ref}.${suggestion.column_name}`.toLowerCase();
    if (!qualified.includes(normalizedSearchTerm)) return false;
  }
  return true;
}

export function filterSuggestions(
  all: readonly ClassificationSuggestion[],
  filters: QueueFilters,
): ClassificationSuggestion[] {
  const term = filters.searchText.trim().toLowerCase();
  return all.filter((s) => matchesSuggestionFilters(s, filters, term));
}
