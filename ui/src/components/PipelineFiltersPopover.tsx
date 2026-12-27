import { useId, useMemo, useRef, useState } from 'react';
import { ChevronDown, Search, Settings2, SlidersHorizontal } from 'lucide-react';
import type { Connection, PipelineScheduleStatus, PipelineTag, SinkRecord } from '../api/types';
import { useDismissiblePopover } from '../lib/useDismissiblePopover';
import { CheckboxGroup, Select, SoftDisabledButton, TextInput } from './FormControls';
import { PIPELINE_TAG_COLOR_STYLES } from './PipelineTagControls';
import { ScrollableRegion } from './ScrollableRegion';

const MANAGE_TAGS_DISABLED_REASON = 'Managing workspace tags requires the Operator or Admin role.';

export interface PipelineFiltersPopoverProps {
  connections: readonly Connection[];
  sinks: readonly SinkRecord[];
  connectionFilter: string;
  sinkFilter: string;
  scheduleFilter: PipelineScheduleStatus | '';
  tags: readonly PipelineTag[];
  selectedTagIds: readonly string[];
  tagUsageCounts: ReadonlyMap<string, number>;
  canManageTags: boolean;
  onConnectionChange: (value: string) => void;
  onSinkChange: (value: string) => void;
  onScheduleChange: (value: PipelineScheduleStatus | '') => void;
  onToggleTag: (tagId: string) => void;
  onClearTags: () => void;
  onResetPopoverFilters: () => void;
  onOpenManageTags: (returnFocusTo?: HTMLElement | null) => void;
}

/**
 * Compact `Filters` popover for the unified Pipelines toolbar, consolidating source connection,
 * destination sink, schedule status, and workspace tag filters into one dismissible dialog.
 */
export function PipelineFiltersPopover({
  connections,
  sinks,
  connectionFilter,
  sinkFilter,
  scheduleFilter,
  tags,
  selectedTagIds,
  tagUsageCounts,
  canManageTags,
  onConnectionChange,
  onSinkChange,
  onScheduleChange,
  onToggleTag,
  onClearTags,
  onResetPopoverFilters,
  onOpenManageTags,
}: PipelineFiltersPopoverProps) {
  const [open, setOpen] = useState(false);
  const [tagSearch, setTagSearch] = useState('');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const sourceSelectRef = useRef<HTMLSelectElement | null>(null);
  const tagSearchInputRef = useRef<HTMLInputElement | null>(null);
  const popoverId = useId();
  const sourceFieldId = useId();
  const sinkFieldId = useId();
  const scheduleFieldId = useId();

  const selectedTagSet = useMemo(() => new Set(selectedTagIds), [selectedTagIds]);
  const filteredTags = useMemo(() => {
    const q = tagSearch.trim().toLowerCase();
    if (!q) return tags;
    return tags.filter((tag) => tag.name.toLowerCase().includes(q));
  }, [tags, tagSearch]);

  useDismissiblePopover({
    open,
    onDismiss: () => setOpen(false),
    containerRef,
    triggerRef,
    onOpenFocus: () => {
      sourceSelectRef.current?.focus();
    },
  });

  const activeFilterCount =
    (connectionFilter ? 1 : 0) +
    (sinkFilter ? 1 : 0) +
    (scheduleFilter ? 1 : 0) +
    selectedTagIds.length;

  const emptyTagStatusMessage =
    tags.length === 0
      ? 'No workspace tags yet.'
      : filteredTags.length === 0
        ? `No tags match \u201c${tagSearch.trim()}\u201d.`
        : null;

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-haspopup="dialog"
        data-testid="pipeline-filters-trigger"
        onClick={() => {
          setOpen((prev) => !prev);
          setTagSearch('');
        }}
        className={`relative z-30 inline-flex min-h-7 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors cursor-pointer focus-ring-visible ${
          activeFilterCount > 0
            ? 'border-indigo-600 bg-indigo-50 text-indigo-800 font-semibold hover:bg-indigo-100/70'
            : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
        }`}
      >
        <SlidersHorizontal
          className={`h-3.5 w-3.5 ${activeFilterCount > 0 ? 'text-indigo-700' : 'text-slate-500'}`}
          aria-hidden="true"
        />
        <span>{activeFilterCount > 0 ? `Filters (${activeFilterCount})` : 'Filters'}</span>
        <ChevronDown
          className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <>
          <div
            aria-hidden="true"
            data-testid="pipeline-filters-backdrop"
            onMouseDown={() => setOpen(false)}
            className="fixed inset-0 z-20"
          />
          <div
            id={popoverId}
            role="dialog"
            aria-label="Filter pipelines"
            data-testid="pipeline-filters-popover"
            className="absolute right-0 sm:left-0 sm:right-auto z-30 mt-1.5 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-slate-200 bg-white shadow-lg p-3 space-y-3"
          >
            <div className="space-y-2.5">
              <div className="space-y-1">
                <label
                  htmlFor={sourceFieldId}
                  className="block text-[11px] font-medium text-slate-600"
                >
                  Source connection
                </label>
                <Select
                  ref={sourceSelectRef}
                  id={sourceFieldId}
                  data-testid="pipeline-connection-filter"
                  value={connectionFilter}
                  onChange={(e) => onConnectionChange(e.target.value)}
                  className="w-full rounded-lg px-2.5 py-1.5 text-xs"
                >
                  <option value="">All sources</option>
                  {connections.map((conn) => (
                    <option key={conn.id} value={conn.id}>
                      {conn.name}
                    </option>
                  ))}
                </Select>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor={sinkFieldId}
                  className="block text-[11px] font-medium text-slate-600"
                >
                  Target sink
                </label>
                <Select
                  id={sinkFieldId}
                  data-testid="pipeline-sink-filter"
                  value={sinkFilter}
                  onChange={(e) => onSinkChange(e.target.value)}
                  className="w-full rounded-lg px-2.5 py-1.5 text-xs"
                >
                  <option value="">All sinks</option>
                  {sinks.map((sink) => (
                    <option key={sink.id} value={sink.id}>
                      {sink.name}
                    </option>
                  ))}
                </Select>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor={scheduleFieldId}
                  className="block text-[11px] font-medium text-slate-600"
                >
                  Schedule status
                </label>
                <Select
                  id={scheduleFieldId}
                  data-testid="pipeline-schedule-filter"
                  value={scheduleFilter}
                  onChange={(e) => onScheduleChange(e.target.value as PipelineScheduleStatus | '')}
                  className="w-full rounded-lg px-2.5 py-1.5 text-xs"
                >
                  <option value="">All schedules</option>
                  <option value="active">Active schedules</option>
                  <option value="paused">Paused schedules</option>
                  <option value="manual">Manual schedules</option>
                </Select>
              </div>
            </div>

            <div className="border-t border-slate-200 pt-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-slate-600">
                  Tags{selectedTagIds.length > 0 ? ` (${selectedTagIds.length})` : ''}
                </span>
                <div className="flex items-center gap-2">
                  {selectedTagIds.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        onClearTags();
                        tagSearchInputRef.current?.focus();
                      }}
                      className="text-[11px] font-medium text-slate-600 hover:text-slate-900 cursor-pointer focus-ring-visible rounded px-1"
                    >
                      Clear tags
                    </button>
                  )}
                  <SoftDisabledButton
                    type="button"
                    disabled={!canManageTags}
                    disabledReason={MANAGE_TAGS_DISABLED_REASON}
                    onClick={() => {
                      setOpen(false);
                      onOpenManageTags(triggerRef.current);
                    }}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-800 hover:text-indigo-900 cursor-pointer focus-ring-visible rounded px-1"
                  >
                    <Settings2 className="h-3 w-3" aria-hidden="true" />
                    Manage tags
                  </SoftDisabledButton>
                </div>
              </div>

              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500"
                  aria-hidden="true"
                />
                <TextInput
                  ref={tagSearchInputRef}
                  type="search"
                  value={tagSearch}
                  onChange={(e) => setTagSearch(e.target.value)}
                  placeholder="Search tags…"
                  aria-label="Search tags"
                  className="w-full rounded-lg pl-8 pr-2.5 py-1.5 text-xs"
                />
              </div>

              <ScrollableRegion axis="y" ariaLabel="Tag filters" className="max-h-40 -mx-1 px-1">
                <div role="status" aria-live="polite" aria-atomic="true">
                  {emptyTagStatusMessage && (
                    <p className="px-2 py-2 text-center text-xs text-slate-500">
                      {emptyTagStatusMessage}
                    </p>
                  )}
                </div>
                {filteredTags.length > 0 && (
                  <CheckboxGroup legend="Tags" srOnlyLegend className="space-y-0.5">
                    {filteredTags.map((tag) => {
                      const checked = selectedTagSet.has(tag.id);
                      const style =
                        PIPELINE_TAG_COLOR_STYLES[tag.color] ?? PIPELINE_TAG_COLOR_STYLES.slate;
                      const count = tagUsageCounts.get(tag.id) ?? 0;
                      return (
                        <label
                          key={tag.id}
                          className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs transition-colors ${
                            checked
                              ? 'bg-indigo-50/80 text-slate-900'
                              : 'text-slate-700 hover:bg-slate-50'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => onToggleTag(tag.id)}
                              className="h-3.5 w-3.5 shrink-0 rounded border border-outline accent-indigo-600 focus-ring-visible"
                            />
                            <span
                              className={`h-2 w-2 shrink-0 rounded-full ${style.dot}`}
                              aria-hidden="true"
                            />
                            <span className="truncate font-medium">{tag.name}</span>
                          </span>
                          <span className="shrink-0 font-mono text-[11px] text-slate-500 tabular-nums">
                            {count}
                          </span>
                        </label>
                      );
                    })}
                  </CheckboxGroup>
                )}
              </ScrollableRegion>
            </div>

            {activeFilterCount > 0 && (
              <div className="border-t border-slate-200 pt-2 flex justify-end">
                <button
                  type="button"
                  onClick={() => {
                    onResetPopoverFilters();
                    sourceSelectRef.current?.focus();
                  }}
                  className="rounded-md px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 cursor-pointer focus-ring-visible"
                >
                  Reset filters
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
