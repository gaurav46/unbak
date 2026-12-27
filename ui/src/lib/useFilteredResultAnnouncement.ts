import { useCallback, useEffect, useRef, useState } from 'react';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';

/**
 * Default trailing debounce delay for free-text search filter announcements,
 * matching the 300ms screen-reader announcement rhythm used in `SystemStatusPanel`.
 */
export const DEFAULT_FILTER_ANNOUNCE_DEBOUNCE_MS = 300;

export type FilterAnnouncementMode = 'debounced' | 'immediate';

export interface FilteredResultMessageParams {
  filteredCount: number;
  totalCount?: number;
}

export interface FilteredResultAnnouncementOptions {
  /** Number of items matching the active filters. */
  filteredCount: number;
  /**
   * Optional total number of unfiltered items. When provided, default phrasing announces
   * `Showing <filteredCount> of <totalCount> <label>.`; when omitted (e.g. server-filtered
   * queries), default phrasing announces `Showing <filteredCount> <label>.`.
   */
  totalCount?: number;
  /** Singular noun used in default phrasing (e.g. `"user"`, `"table"`). Defaults to `"item"`. */
  singularLabel?: string;
  /** Plural noun used in default phrasing (e.g. `"users"`, `"tables"`). Defaults to `"items"`. */
  pluralLabel?: string;
  /** Custom zero-match message used by default phrasing when `filteredCount === 0`. */
  emptyMessage?: string;
  /**
   * Optional custom message builder invoked only when an announcement is actually ready to fire.
   * Returning `null` or whitespace suppresses that announcement.
   */
  formatMessage?: (params: FilteredResultMessageParams) => string | null;
  /**
   * When `true`, holds any pending filter announcement until async results finish loading/fetching.
   */
  isLoading?: boolean;
  /**
   * When `true` (and not loading), cancels any pending filter announcement so query errors do not
   * emit misleading zero-match status messages.
   */
  isError?: boolean;
  /** Debounce delay in milliseconds for `'debounced'` filter changes. Defaults to 300ms. */
  debounceMs?: number;
}

export interface UseFilteredResultAnnouncementResult {
  /**
   * Marks an explicit user-initiated filter action so the hook announces the resulting count once
   * settled (after `debounceMs` for `'debounced'`, or immediately for `'immediate'`).
   */
  notifyFilterChange: (mode: FilterAnnouncementMode) => void;
}

function buildDefaultMessage(options: {
  filteredCount: number;
  totalCount?: number;
  singularLabel: string;
  pluralLabel: string;
  emptyMessage?: string;
}): string {
  const { filteredCount, totalCount, singularLabel, pluralLabel, emptyMessage } = options;
  if (filteredCount === 0) {
    return emptyMessage ?? `No ${pluralLabel} match the current filter.`;
  }
  if (totalCount !== undefined) {
    const noun = totalCount === 1 ? singularLabel : pluralLabel;
    return `Showing ${filteredCount} of ${totalCount} ${noun}.`;
  }
  const noun = filteredCount === 1 ? singularLabel : pluralLabel;
  return `Showing ${filteredCount} ${noun}.`;
}

/**
 * Announces filtered list counts and zero-match empty states through the shared polite
 * `LiveAnnouncerProvider` (`role="status"`, WCAG 2.2 SC 4.1.3 / ARIA22).
 *
 * - Skips announcements on initial mount and passive background/manual refreshes.
 * - Announces only after callers invoke `notifyFilterChange('debounced' | 'immediate')`.
 * - Gates announcements while `isLoading` is `true` so server-filtered views speak after fresh
 *   results settle.
 */
export function useFilteredResultAnnouncement({
  filteredCount,
  totalCount,
  singularLabel = 'item',
  pluralLabel = 'items',
  emptyMessage,
  formatMessage,
  isLoading = false,
  isError = false,
  debounceMs = DEFAULT_FILTER_ANNOUNCE_DEBOUNCE_MS,
}: FilteredResultAnnouncementOptions): UseFilteredResultAnnouncementResult {
  const announce = useLiveAnnounce();
  const pendingModeRef = useRef<FilterAnnouncementMode | null>(null);
  const [requestSeq, setRequestSeq] = useState(0);

  const latestConfigRef = useRef({
    filteredCount,
    totalCount,
    singularLabel,
    pluralLabel,
    emptyMessage,
    formatMessage,
  });

  useEffect(() => {
    latestConfigRef.current = {
      filteredCount,
      totalCount,
      singularLabel,
      pluralLabel,
      emptyMessage,
      formatMessage,
    };
  });

  const notifyFilterChange = useCallback((mode: FilterAnnouncementMode) => {
    pendingModeRef.current = mode;
    setRequestSeq((seq) => seq + 1);
  }, []);

  useEffect(() => {
    const mode = pendingModeRef.current;
    if (!mode || isLoading) {
      return;
    }

    if (isError) {
      pendingModeRef.current = null;
      return;
    }

    const emit = () => {
      pendingModeRef.current = null;
      const cfg = latestConfigRef.current;
      const message = cfg.formatMessage
        ? cfg.formatMessage({
            filteredCount: cfg.filteredCount,
            totalCount: cfg.totalCount,
          })
        : buildDefaultMessage({
            filteredCount: cfg.filteredCount,
            totalCount: cfg.totalCount,
            singularLabel: cfg.singularLabel,
            pluralLabel: cfg.pluralLabel,
            emptyMessage: cfg.emptyMessage,
          });

      if (message && message.trim().length > 0) {
        announce(message);
      }
    };

    if (mode === 'immediate' || debounceMs <= 0) {
      emit();
      return;
    }

    const timer = window.setTimeout(emit, debounceMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [announce, debounceMs, filteredCount, isError, isLoading, requestSeq, totalCount]);

  return { notifyFilterChange };
}
