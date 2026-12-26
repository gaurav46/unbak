import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type Ref,
  type RefObject,
  type SubmitEvent,
} from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Info,
  Pencil,
  Plus,
  Search,
  Settings2,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import { useCreatePipelineTag, useDeletePipelineTag, useUpdatePipelineTag } from '../api/hooks';
import type { Pipeline, PipelineTag, PipelineTagColor } from '../api/types';
import { useListRemovalFocus } from '../lib/useDismissFocusRestore';
import { useFocusHandoff } from '../lib/useFocusHandoff';
import { ActionButton, FormErrorSummary, OutlinedButton, TextInput } from './FormControls';
import { ModalDialog } from './ModalDialog';

export const MAX_PIPELINE_TAG_NAME_LEN = 40;
export const MAX_TAGS_PER_PIPELINE = 10;

export const PIPELINE_TAG_COLORS: readonly PipelineTagColor[] = [
  'blue',
  'purple',
  'emerald',
  'amber',
  'rose',
  'slate',
];

export interface PipelineTagColorStyle {
  label: string;
  pill: string;
  dot: string;
  swatch: string;
  ring: string;
}

/**
 * Maps backend `PipelineTagColor` preset tokens to design-system palettes that automatically
 * invert under `data-theme="dark"` in `ui/src/index.css`.
 */
export const PIPELINE_TAG_COLOR_STYLES: Record<PipelineTagColor, PipelineTagColorStyle> = {
  blue: {
    label: 'Blue',
    pill: 'border-sky-200 bg-sky-50 text-sky-800',
    dot: 'bg-sky-600',
    swatch: 'bg-sky-600',
    ring: 'ring-sky-600',
  },
  purple: {
    label: 'Purple',
    pill: 'border-violet-200 bg-violet-50 text-violet-800',
    dot: 'bg-violet-600',
    swatch: 'bg-violet-600',
    ring: 'ring-violet-600',
  },
  emerald: {
    label: 'Emerald',
    pill: 'border-emerald-200 bg-emerald-50 text-emerald-800',
    dot: 'bg-emerald-600',
    swatch: 'bg-emerald-600',
    ring: 'ring-emerald-600',
  },
  amber: {
    label: 'Amber',
    pill: 'border-amber-200 bg-amber-50 text-amber-800',
    dot: 'bg-amber-600',
    swatch: 'bg-amber-600',
    ring: 'ring-amber-600',
  },
  rose: {
    label: 'Rose',
    pill: 'border-rose-200 bg-rose-50 text-rose-800',
    dot: 'bg-rose-600',
    swatch: 'bg-rose-600',
    ring: 'ring-rose-600',
  },
  slate: {
    label: 'Slate',
    pill: 'border-slate-300 bg-slate-100 text-slate-800',
    dot: 'bg-slate-600',
    swatch: 'bg-slate-600',
    ring: 'ring-slate-600',
  },
};

const MANAGE_TAGS_DISABLED_REASON = 'Managing pipeline tags requires the Operator or Admin role.';

export interface ReconciledPipelineTagSelection {
  tagIds: string[];
  setTagIds: (nextTagIds: string[]) => void;
  removedDeletedTagCount: number;
  dismissRemovedDeletedTagNotice: () => void;
}

/**
 * Maintains a pipeline form's draft `tagIds` and automatically strips any tag IDs
 * that no longer exist in `workspaceTags` once the workspace tags query has succeeded.
 * Never prunes while `workspaceTagsReady` is false (loading or errored) so transient
 * network failures cannot wipe valid selections.
 */
export function useReconciledPipelineTagIds({
  initialTagIds,
  workspaceTags,
  workspaceTagsReady,
}: {
  initialTagIds: readonly string[];
  workspaceTags: readonly PipelineTag[];
  workspaceTagsReady: boolean;
}): ReconciledPipelineTagSelection {
  const [tagIds, setTagIdsState] = useState<string[]>(() => [...initialTagIds]);
  const [removedDeletedTagCount, setRemovedDeletedTagCount] = useState(0);

  const validTagIds = useMemo(() => {
    if (!workspaceTagsReady) return null;
    return new Set(workspaceTags.map((tag) => tag.id));
  }, [workspaceTags, workspaceTagsReady]);

  const reconciledTagIds = useMemo(() => {
    if (!validTagIds || tagIds.length === 0) return tagIds;
    const filtered = tagIds.filter((id) => validTagIds.has(id));
    return filtered.length === tagIds.length ? tagIds : filtered;
  }, [tagIds, validTagIds]);

  if (reconciledTagIds.length !== tagIds.length) {
    const removedCount = tagIds.length - reconciledTagIds.length;
    setTagIdsState(reconciledTagIds);
    setRemovedDeletedTagCount((prev) => prev + removedCount);
  }

  const dismissRemovedDeletedTagNotice = useCallback(() => {
    setRemovedDeletedTagCount(0);
  }, []);

  return {
    tagIds: reconciledTagIds,
    setTagIds: setTagIdsState,
    removedDeletedTagCount,
    dismissRemovedDeletedTagNotice,
  };
}

export function computePipelineTagUsageCounts(
  pipelines: readonly Pipeline[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const pipe of pipelines) {
    for (const tag of pipe.tags ?? []) {
      counts.set(tag.id, (counts.get(tag.id) ?? 0) + 1);
    }
  }
  return counts;
}

export function PipelineTagPill({
  tag,
  onRemove,
  removeLabel,
  removeButtonRef,
  className = '',
}: {
  tag: PipelineTag;
  onRemove?: () => void;
  removeLabel?: string;
  removeButtonRef?: Ref<HTMLButtonElement>;
  className?: string;
}) {
  const style = PIPELINE_TAG_COLOR_STYLES[tag.color] ?? PIPELINE_TAG_COLOR_STYLES.slate;
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border text-[11px] font-semibold ${
        onRemove ? 'py-0 pl-2 pr-0.5' : 'px-2 py-0.5'
      } ${style.pill} ${className}`}
    >
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${style.dot}`} aria-hidden="true" />
      <span className="max-w-44 truncate">{tag.name}</span>
      {onRemove && (
        <button
          ref={removeButtonRef}
          type="button"
          onClick={onRemove}
          aria-label={removeLabel ?? `Remove tag ${tag.name}`}
          className="inline-flex min-h-6 min-w-6 items-center justify-center rounded-full hover:bg-slate-900/10 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-600"
        >
          <X className="h-3 w-3" aria-hidden="true" />
        </button>
      )}
    </span>
  );
}

function ColorSwatchPicker({
  value,
  onChange,
  groupLabel,
  disabled = false,
}: {
  value: PipelineTagColor;
  onChange: (color: PipelineTagColor) => void;
  groupLabel: string;
  disabled?: boolean;
}) {
  return (
    <div role="group" aria-label={groupLabel} className="flex items-center gap-1.5">
      {PIPELINE_TAG_COLORS.map((color) => {
        const style = PIPELINE_TAG_COLOR_STYLES[color];
        const selected = value === color;
        return (
          <button
            key={color}
            type="button"
            disabled={disabled}
            aria-label={style.label}
            aria-pressed={selected}
            onClick={() => onChange(color)}
            className={`inline-flex h-5 w-5 items-center justify-center rounded-full transition-transform focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:cursor-not-allowed disabled:opacity-50 ${
              style.swatch
            } ${selected ? `ring-2 ring-offset-2 ${style.ring}` : 'opacity-80 hover:opacity-100'}`}
          >
            {selected && <Check className="h-3 w-3 text-white" aria-hidden="true" />}
          </button>
        );
      })}
    </div>
  );
}

export function PipelineTagsFilterPopover({
  tags,
  selectedTagIds,
  usageCounts,
  canManage,
  onToggleTag,
  onClear,
  onOpenManage,
}: {
  tags: readonly PipelineTag[];
  selectedTagIds: readonly string[];
  usageCounts: ReadonlyMap<string, number>;
  canManage: boolean;
  onToggleTag: (tagId: string) => void;
  onClear: () => void;
  onOpenManage: (returnFocusTo?: HTMLElement | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const popoverId = useId();

  const selectedSet = useMemo(() => new Set(selectedTagIds), [selectedTagIds]);
  const filteredTags = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return tags;
    return tags.filter((tag) => tag.name.toLowerCase().includes(q));
  }, [tags, search]);

  useEffect(() => {
    if (!open) return;
    searchInputRef.current?.focus();

    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const activeCount = selectedTagIds.length;
  const emptyStatusMessage =
    tags.length === 0
      ? 'No workspace tags yet.'
      : filteredTags.length === 0
        ? `No tags match \u201c${search.trim()}\u201d.`
        : null;

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-haspopup="dialog"
        data-testid="pipeline-tags-filter-trigger"
        onClick={() => {
          setOpen((prev) => !prev);
          setSearch('');
        }}
        className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 ${
          activeCount > 0
            ? 'border-indigo-300 bg-indigo-50 text-indigo-800 hover:bg-indigo-100/70'
            : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
        }`}
      >
        <Tag
          className={`h-3.5 w-3.5 ${activeCount > 0 ? 'text-indigo-700' : 'text-slate-500'}`}
          aria-hidden="true"
        />
        <span>{activeCount > 0 ? `Tags (${activeCount})` : 'Tags'}</span>
        <ChevronDown
          className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          id={popoverId}
          role="dialog"
          aria-label="Filter pipelines by tags"
          data-testid="pipeline-tags-filter-popover"
          className="absolute right-0 z-30 mt-1.5 w-72 rounded-xl border border-slate-200 bg-white shadow-lg"
        >
          <div className="border-b border-slate-200 p-2.5">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500"
                aria-hidden="true"
              />
              <TextInput
                ref={searchInputRef}
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search tags…"
                aria-label="Search tags"
                className="w-full rounded-lg pl-8 pr-2.5 py-1.5 text-xs"
              />
            </div>
          </div>

          <div className="max-h-60 overflow-y-auto p-1.5">
            <div role="status" aria-live="polite" aria-atomic="true">
              {emptyStatusMessage && (
                <p className="px-2.5 py-3 text-center text-xs text-slate-500">
                  {emptyStatusMessage}
                </p>
              )}
            </div>
            {filteredTags.length > 0 && (
              <div className="space-y-0.5">
                {filteredTags.map((tag) => {
                  const checked = selectedSet.has(tag.id);
                  const style =
                    PIPELINE_TAG_COLOR_STYLES[tag.color] ?? PIPELINE_TAG_COLOR_STYLES.slate;
                  const count = usageCounts.get(tag.id) ?? 0;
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
                          className="h-3.5 w-3.5 shrink-0 rounded border border-outline accent-indigo-600 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
                        />
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${style.dot}`}
                          aria-hidden="true"
                        />
                        <span className="truncate font-medium">{tag.name}</span>
                      </span>
                      <span className="shrink-0 rounded-full bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
                        {count}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-slate-200 px-2.5 py-2 text-xs">
            <button
              type="button"
              disabled={activeCount === 0}
              onClick={() => {
                onClear();
                searchInputRef.current?.focus();
              }}
              className="rounded px-1.5 py-0.5 font-medium text-slate-600 hover:text-slate-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Clear
            </button>
            <button
              type="button"
              disabled={!canManage}
              title={!canManage ? MANAGE_TAGS_DISABLED_REASON : undefined}
              onClick={() => {
                setOpen(false);
                onOpenManage(triggerRef.current);
              }}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-semibold text-indigo-700 hover:text-indigo-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Settings2 className="h-3 w-3" aria-hidden="true" />
              Manage tags
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function InlinePipelineTagPicker({
  pipelineId,
  pipelineName,
  assignedTags,
  workspaceTags,
  canManage,
  isUpdating,
  onSaveTagIds,
  onOpenManage,
}: {
  pipelineId: string;
  pipelineName: string;
  assignedTags: readonly PipelineTag[];
  workspaceTags: readonly PipelineTag[];
  canManage: boolean;
  isUpdating: boolean;
  onSaveTagIds: (nextTagIds: string[]) => Promise<void>;
  onOpenManage: (returnFocusTo?: HTMLElement | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [newTagColor, setNewTagColor] = useState<PipelineTagColor>('blue');
  const [pickerError, setPickerError] = useState<string | null>(null);
  const createTag = useCreatePipelineTag();

  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const popoverId = useId();

  const assignedIds = useMemo(() => assignedTags.map((t) => t.id), [assignedTags]);
  const assignedSet = useMemo(() => new Set(assignedIds), [assignedIds]);
  const atLimit = assignedIds.length >= MAX_TAGS_PER_PIPELINE;

  const trimmedSearch = search.trim();
  const filteredTags = useMemo(() => {
    const q = trimmedSearch.toLowerCase();
    if (!q) return workspaceTags;
    return workspaceTags.filter((tag) => tag.name.toLowerCase().includes(q));
  }, [workspaceTags, trimmedSearch]);

  const exactMatchExists = useMemo(() => {
    const q = trimmedSearch.toLowerCase();
    if (!q) return true;
    return workspaceTags.some((tag) => tag.name.toLowerCase() === q);
  }, [workspaceTags, trimmedSearch]);

  const wantsQuickCreate =
    canManage &&
    trimmedSearch.length > 0 &&
    trimmedSearch.length <= MAX_PIPELINE_TAG_NAME_LEN &&
    !exactMatchExists;
  const canQuickCreate = wantsQuickCreate && !atLimit;

  useEffect(() => {
    if (!open) return;
    searchInputRef.current?.focus();

    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const handleToggle = async (tagId: string) => {
    if (isUpdating) return;
    setPickerError(null);
    const nextIds = assignedSet.has(tagId)
      ? assignedIds.filter((id) => id !== tagId)
      : [...assignedIds, tagId];
    if (nextIds.length > MAX_TAGS_PER_PIPELINE) {
      setPickerError(`A pipeline can have at most ${MAX_TAGS_PER_PIPELINE} tags.`);
      return;
    }
    try {
      await onSaveTagIds(nextIds);
    } catch (err) {
      setPickerError(errorMessage(err));
    }
  };

  const handleQuickCreate = async () => {
    if (!canQuickCreate || atLimit || createTag.isPending) return;
    setPickerError(null);
    try {
      const created = await createTag.mutateAsync({
        name: trimmedSearch,
        color: newTagColor,
      });
      setSearch('');
      searchInputRef.current?.focus();
      await onSaveTagIds([...assignedIds, created.id]);
    } catch (err) {
      setPickerError(errorMessage(err));
    }
  };

  const emptyStatusMessage =
    filteredTags.length === 0 && !canQuickCreate
      ? trimmedSearch.length > MAX_PIPELINE_TAG_NAME_LEN
        ? `Tag names must be at most ${MAX_PIPELINE_TAG_NAME_LEN} characters.`
        : workspaceTags.length === 0
          ? 'No workspace tags yet.'
          : 'No matching tags.'
      : null;

  return (
    <div ref={containerRef} className="relative inline-flex">
      <button
        ref={triggerRef}
        type="button"
        disabled={!canManage}
        title={!canManage ? MANAGE_TAGS_DISABLED_REASON : undefined}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-haspopup="dialog"
        aria-label={`Tag ${pipelineName}`}
        data-testid={`pipeline-add-tag-${pipelineId}`}
        onClick={() => {
          setPickerError(null);
          setSearch('');
          setOpen((prev) => !prev);
        }}
        className="inline-flex items-center gap-1 rounded-full border border-dashed border-outline bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600 transition-colors hover:border-indigo-400 hover:text-indigo-700 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Plus className="h-3 w-3" aria-hidden="true" />
        Tag
      </button>

      {open && (
        <div
          id={popoverId}
          role="dialog"
          aria-label={`Assign tags to ${pipelineName}`}
          data-testid={`pipeline-tag-picker-${pipelineId}`}
          className="absolute left-0 top-full z-30 mt-1.5 w-68 rounded-xl border border-slate-200 bg-white shadow-lg"
        >
          <div className="border-b border-slate-200 p-2.5 space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-medium text-slate-600">
              <span>Assign tags</span>
              <span>
                {assignedIds.length}/{MAX_TAGS_PER_PIPELINE}
              </span>
            </div>
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500"
                aria-hidden="true"
              />
              <TextInput
                ref={searchInputRef}
                type="search"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPickerError(null);
                }}
                placeholder="Filter or create tag…"
                aria-label={`Filter or create tag for ${pipelineName}`}
                className="w-full rounded-lg pl-8 pr-2.5 py-1 text-xs"
              />
            </div>
          </div>

          <div className="max-h-52 overflow-y-auto p-1.5">
            {filteredTags.length > 0 && (
              <div className="space-y-0.5">
                {filteredTags.map((tag) => {
                  const checked = assignedSet.has(tag.id);
                  const blockedByLimit = !checked && atLimit;
                  const isInactive = isUpdating || blockedByLimit;
                  const style =
                    PIPELINE_TAG_COLOR_STYLES[tag.color] ?? PIPELINE_TAG_COLOR_STYLES.slate;
                  return (
                    <label
                      key={tag.id}
                      className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs ${
                        isInactive
                          ? 'cursor-not-allowed opacity-50'
                          : 'cursor-pointer hover:bg-slate-50'
                      } ${checked ? 'bg-indigo-50/70 text-slate-900' : 'text-slate-700'}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={blockedByLimit}
                        aria-disabled={isUpdating ? 'true' : undefined}
                        onChange={() => {
                          if (isUpdating || blockedByLimit) return;
                          void handleToggle(tag.id);
                        }}
                        className="h-3.5 w-3.5 shrink-0 rounded border border-outline accent-indigo-600 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
                      />
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${style.dot}`}
                        aria-hidden="true"
                      />
                      <span className="truncate font-medium">{tag.name}</span>
                    </label>
                  );
                })}
              </div>
            )}

            <div role="status" aria-live="polite" aria-atomic="true">
              {emptyStatusMessage && (
                <p className="px-2 py-2.5 text-center text-xs text-slate-500">
                  {emptyStatusMessage}
                </p>
              )}
            </div>
          </div>

          {canQuickCreate && (
            <div className="border-t border-slate-200 bg-slate-50/70 p-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-slate-600">Color</span>
                <ColorSwatchPicker
                  value={newTagColor}
                  onChange={setNewTagColor}
                  groupLabel="New tag color"
                  disabled={createTag.isPending || isUpdating}
                />
              </div>
              <ActionButton
                type="button"
                pending={createTag.isPending}
                pendingLabel="Creating…"
                disabled={isUpdating}
                onClick={() => void handleQuickCreate()}
                icon={<Plus className="h-3 w-3" aria-hidden="true" />}
                className="w-full justify-center rounded-lg px-2.5 py-1 text-xs font-semibold"
              >
                Create &ldquo;{trimmedSearch}&rdquo;
              </ActionButton>
            </div>
          )}

          <div role="status" aria-live="polite" aria-atomic="true">
            {atLimit && (
              <div
                data-testid={`pipeline-tag-limit-notice-${pipelineId}`}
                className="mx-2 my-1.5 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-2 text-[11px] text-amber-900"
              >
                <AlertTriangle
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                  aria-hidden="true"
                />
                <p>
                  {wantsQuickCreate
                    ? `Maximum ${MAX_TAGS_PER_PIPELINE} tags per pipeline reached. Remove a tag to create and assign a new one.`
                    : `Maximum ${MAX_TAGS_PER_PIPELINE} tags per pipeline reached.`}
                </p>
              </div>
            )}
          </div>

          {pickerError && (
            <p
              role="alert"
              className="border-t border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-800"
            >
              {pickerError}
            </p>
          )}

          <div className="flex items-center justify-end border-t border-slate-200 px-2.5 py-1.5">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onOpenManage(triggerRef.current);
              }}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-semibold text-indigo-700 hover:text-indigo-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
            >
              <Settings2 className="h-3 w-3" aria-hidden="true" />
              Manage tags
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function ManagePipelineTagsModal({
  open,
  tags,
  usageCounts,
  returnFocusRef,
  onClose,
}: {
  open: boolean;
  tags: readonly PipelineTag[];
  usageCounts: ReadonlyMap<string, number>;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const createTag = useCreatePipelineTag();
  const updateTag = useUpdatePipelineTag();
  const deleteTag = useDeletePipelineTag();

  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState<PipelineTagColor>('blue');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editColor, setEditColor] = useState<PipelineTagColor>('blue');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const newNameRef = useRef<HTMLInputElement | null>(null);
  const focusHandoff = useFocusHandoff([editingId, confirmDeleteId, tags.length]);
  const { armRemovalFocus, getItemRef } = useListRemovalFocus({
    itemCount: tags.length,
    fallbackRef: newNameRef,
    fallbackToMainContent: false,
  });

  const handleClose = () => {
    focusHandoff.cancelFocus();
    setEditingId(null);
    setConfirmDeleteId(null);
    setError(null);
    onClose();
  };

  const handleCreate = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) {
      setError('Tag name is required.');
      newNameRef.current?.focus();
      return;
    }
    if (trimmed.length > MAX_PIPELINE_TAG_NAME_LEN) {
      setError(`Tag name must be at most ${MAX_PIPELINE_TAG_NAME_LEN} characters.`);
      return;
    }
    setError(null);
    createTag.mutate(
      { name: trimmed, color: newColor },
      {
        onSuccess: () => {
          setNewName('');
          setNewColor('blue');
        },
        onError: (err) => setError(errorMessage(err)),
      },
    );
  };

  const handleStartEdit = (tag: PipelineTag) => {
    setError(null);
    setConfirmDeleteId(null);
    setEditingId(tag.id);
    setEditName(tag.name);
    setEditColor(tag.color);
    focusHandoff.requestFocus([`edit-input:${tag.id}`]);
  };

  const handleSaveEdit = (tagId: string) => {
    const trimmed = editName.trim();
    if (!trimmed) {
      setError('Tag name is required.');
      return;
    }
    if (trimmed.length > MAX_PIPELINE_TAG_NAME_LEN) {
      setError(`Tag name must be at most ${MAX_PIPELINE_TAG_NAME_LEN} characters.`);
      return;
    }
    setError(null);
    updateTag.mutate(
      { tagId, body: { name: trimmed, color: editColor } },
      {
        onSuccess: () => {
          setEditingId(null);
          focusHandoff.requestFocus([`edit-btn:${tagId}`]);
        },
        onError: (err) => setError(errorMessage(err)),
      },
    );
  };

  const handleConfirmDelete = (tagId: string, index: number) => {
    setError(null);
    armRemovalFocus(index);
    deleteTag.mutate(tagId, {
      onSuccess: () => {
        setConfirmDeleteId(null);
        if (editingId === tagId) setEditingId(null);
      },
      onError: (err) => setError(errorMessage(err)),
    });
  };

  return (
    <ModalDialog
      open={open}
      onClose={handleClose}
      labelledBy={titleId}
      initialFocusRef={newNameRef}
      returnFocusRef={returnFocusRef}
      dialogTestId="manage-pipeline-tags-modal"
      className="flex max-h-[calc(100dvh-2rem)] w-full max-w-lg flex-col rounded-xl border border-slate-200 bg-white shadow-xl"
      header={
        <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="flex items-center gap-2">
            <Tag className="h-4 w-4 text-indigo-700" aria-hidden="true" />
            <h3 id={titleId} className="text-sm font-semibold text-slate-900">
              Manage Workspace Pipeline Tags
            </h3>
          </div>
          <button
            type="button"
            aria-label="Close tag manager"
            onClick={handleClose}
            className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      }
      footer={
        <div className="flex items-center justify-end border-t border-slate-200 px-5 py-3">
          <OutlinedButton
            onClick={handleClose}
            className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
          >
            Done
          </OutlinedButton>
        </div>
      }
      bodyClassName="space-y-4 px-5 py-4"
    >
      <form
        onSubmit={handleCreate}
        noValidate
        className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-2.5"
      >
        <p className="text-xs font-semibold text-slate-800">Create new tag</p>
        <div className="flex flex-wrap items-center gap-2">
          <TextInput
            ref={newNameRef}
            value={newName}
            maxLength={MAX_PIPELINE_TAG_NAME_LEN}
            onChange={(e) => {
              setNewName(e.target.value);
              setError(null);
            }}
            placeholder="e.g. clinical, production, lower-env"
            aria-label="New tag name"
            className="min-w-44 flex-1 rounded-md px-2.5 py-1.5 text-xs"
          />
          <ActionButton
            type="submit"
            pending={createTag.isPending}
            pendingLabel="Creating…"
            disabled={!newName.trim()}
            icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
            className="rounded-full px-3 py-1.5 text-xs font-semibold"
          >
            Create Tag
          </ActionButton>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-medium text-slate-600">Tag color</span>
          <ColorSwatchPicker
            value={newColor}
            onChange={setNewColor}
            groupLabel="Choose color for new tag"
            disabled={createTag.isPending}
          />
        </div>
      </form>

      <FormErrorSummary error={error} />

      <div className="space-y-2">
        <div className="flex items-center justify-between text-xs">
          <span className="font-semibold text-slate-800">Workspace tags ({tags.length})</span>
          <span className="text-[11px] text-slate-500">
            Changes apply immediately across all pipelines.
          </span>
        </div>

        {tags.length === 0 ? (
          <p className="rounded-lg border border-dashed border-slate-200 px-4 py-6 text-center text-xs text-slate-500">
            No tags created yet. Add a tag above to organize and filter pipelines.
          </p>
        ) : (
          <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200">
            {tags.map((tag, index) => {
              const count = usageCounts.get(tag.id) ?? 0;
              const isEditing = editingId === tag.id;
              const isConfirmingDelete = confirmDeleteId === tag.id;
              const editBtnHandoffRef = focusHandoff.register(`edit-btn:${tag.id}`);
              const itemRemovalRef = getItemRef(index);
              return (
                <li key={tag.id} className="p-3 space-y-2">
                  {isEditing ? (
                    <div className="space-y-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <TextInput
                          ref={focusHandoff.register(`edit-input:${tag.id}`)}
                          value={editName}
                          maxLength={MAX_PIPELINE_TAG_NAME_LEN}
                          onChange={(e) => {
                            setEditName(e.target.value);
                            setError(null);
                          }}
                          aria-label={`Edit name for tag ${tag.name}`}
                          className="min-w-40 flex-1 rounded-md px-2.5 py-1 text-xs"
                        />
                        <ColorSwatchPicker
                          value={editColor}
                          onChange={setEditColor}
                          groupLabel={`Edit color for tag ${tag.name}`}
                          disabled={updateTag.isPending}
                        />
                      </div>
                      <div className="flex items-center justify-end gap-2">
                        <OutlinedButton
                          disabled={updateTag.isPending}
                          onClick={() => {
                            setEditingId(null);
                            focusHandoff.requestFocus([`edit-btn:${tag.id}`]);
                          }}
                          className="rounded-full px-2.5 py-1 text-xs font-medium"
                        >
                          Cancel
                        </OutlinedButton>
                        <ActionButton
                          type="button"
                          pending={updateTag.isPending}
                          pendingLabel="Saving…"
                          disabled={!editName.trim()}
                          onClick={() => handleSaveEdit(tag.id)}
                          className="rounded-full px-3 py-1 text-xs font-semibold"
                        >
                          Save
                        </ActionButton>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <PipelineTagPill tag={tag} />
                        <span className="text-[11px] text-slate-500">
                          {count === 0
                            ? 'Unused'
                            : count === 1
                              ? '1 pipeline'
                              : `${count} pipelines`}
                        </span>
                      </div>
                      {isConfirmingDelete ? (
                        <div className="flex items-center gap-1.5">
                          <span className="text-[11px] font-medium text-rose-800">
                            {count > 0
                              ? `Remove from ${count} ${count === 1 ? 'pipeline' : 'pipelines'}?`
                              : 'Delete tag?'}
                          </span>
                          <OutlinedButton
                            ref={focusHandoff.register(`delete-cancel:${tag.id}`)}
                            disabled={deleteTag.isPending}
                            onClick={() => {
                              setConfirmDeleteId(null);
                              focusHandoff.requestFocus([`delete-btn:${tag.id}`]);
                            }}
                            className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                          >
                            Cancel
                          </OutlinedButton>
                          <ActionButton
                            type="button"
                            tone="danger"
                            pending={deleteTag.isPending}
                            pendingLabel="Deleting…"
                            onClick={() => handleConfirmDelete(tag.id, index)}
                            className="rounded-full px-2.5 py-0.5 text-[11px] font-semibold"
                          >
                            Delete
                          </ActionButton>
                        </div>
                      ) : (
                        <div className="flex items-center gap-1">
                          <OutlinedButton
                            ref={(node) => {
                              editBtnHandoffRef(node);
                              itemRemovalRef(node);
                            }}
                            aria-label={`Edit tag ${tag.name}`}
                            onClick={() => handleStartEdit(tag)}
                            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
                          >
                            <Pencil className="h-3 w-3" aria-hidden="true" />
                            Edit
                          </OutlinedButton>
                          <OutlinedButton
                            ref={focusHandoff.register(`delete-btn:${tag.id}`)}
                            tone="danger"
                            aria-label={`Delete tag ${tag.name}`}
                            onClick={() => {
                              setEditingId(null);
                              setConfirmDeleteId(tag.id);
                              focusHandoff.requestFocus([`delete-cancel:${tag.id}`]);
                            }}
                            className="inline-flex items-center justify-center rounded-full p-1.5"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </OutlinedButton>
                        </div>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </ModalDialog>
  );
}

export function PipelineTagSelector({
  idPrefix,
  tags,
  selectedTagIds,
  onChange,
  onOpenManage,
  disabled = false,
  removedDeletedTagCount = 0,
  onDismissRemovedDeletedTagNotice,
}: {
  idPrefix: string;
  tags: readonly PipelineTag[];
  selectedTagIds: readonly string[];
  onChange: (nextTagIds: string[]) => void;
  onOpenManage?: (returnFocusTo?: HTMLElement | null) => void;
  disabled?: boolean;
  removedDeletedTagCount?: number;
  onDismissRemovedDeletedTagNotice?: () => void;
}) {
  const manageButtonRef = useRef<HTMLButtonElement | null>(null);
  const firstTagToggleRef = useRef<HTMLButtonElement | null>(null);
  const fallbackRefs = useMemo(() => [manageButtonRef], []);
  const validTagIdSet = useMemo(() => new Set(tags.map((tag) => tag.id)), [tags]);
  const selectedSet = useMemo(() => new Set(selectedTagIds), [selectedTagIds]);
  const selectedTags = useMemo(
    () => tags.filter((tag) => selectedSet.has(tag.id)),
    [tags, selectedSet],
  );
  const atLimit = selectedTags.length >= MAX_TAGS_PER_PIPELINE;
  const { armRemovalFocus, getItemRef } = useListRemovalFocus({
    itemCount: selectedTags.length,
    fallbackRef: firstTagToggleRef,
    fallbackRefs,
  });

  const toggleTag = (tagId: string) => {
    const knownSelectedIds = selectedTagIds.filter((id) => validTagIdSet.has(id));
    if (selectedSet.has(tagId)) {
      onChange(knownSelectedIds.filter((id) => id !== tagId));
    } else if (!atLimit && validTagIdSet.has(tagId)) {
      onChange([...knownSelectedIds, tagId]);
    }
  };

  return (
    <div
      data-testid={`${idPrefix}-tag-selector`}
      className="rounded-lg border border-slate-200 bg-white p-3 space-y-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-slate-700">
          Tags ({selectedTags.length}/{MAX_TAGS_PER_PIPELINE})
        </span>
        {onOpenManage && (
          <button
            ref={manageButtonRef}
            type="button"
            disabled={disabled}
            onClick={() => onOpenManage(manageButtonRef.current)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-semibold text-indigo-700 hover:text-indigo-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:opacity-50"
          >
            <Settings2 className="h-3 w-3" aria-hidden="true" />
            Manage tags
          </button>
        )}
      </div>

      {removedDeletedTagCount > 0 && (
        <div
          role="status"
          data-testid={`${idPrefix}-deleted-tags-notice`}
          className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-700"
        >
          <div className="flex items-center gap-2 min-w-0">
            <Info className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
            <p>
              {removedDeletedTagCount === 1
                ? '1 deleted tag was automatically removed from this selection.'
                : `${removedDeletedTagCount} deleted tags were automatically removed from this selection.`}
            </p>
          </div>
          {onDismissRemovedDeletedTagNotice && (
            <button
              type="button"
              onClick={onDismissRemovedDeletedTagNotice}
              aria-label="Dismiss deleted tags notice"
              className="shrink-0 rounded px-2 py-0.5 font-medium text-slate-600 transition-colors hover:bg-slate-200/70 hover:text-slate-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
            >
              Dismiss
            </button>
          )}
        </div>
      )}

      {selectedTags.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {selectedTags.map((tag, index) => (
            <PipelineTagPill
              key={tag.id}
              tag={tag}
              removeButtonRef={getItemRef(index)}
              onRemove={
                disabled
                  ? undefined
                  : () => {
                      armRemovalFocus(index);
                      toggleTag(tag.id);
                    }
              }
            />
          ))}
        </div>
      )}

      {tags.length === 0 ? (
        <p className="text-[11px] text-slate-500">
          No workspace tags exist yet. Create tags from the tag manager to assign them here.
        </p>
      ) : (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {tags.map((tag, index) => {
            const isSelected = selectedSet.has(tag.id);
            const isDisabled = disabled || (!isSelected && atLimit);
            const style = PIPELINE_TAG_COLOR_STYLES[tag.color] ?? PIPELINE_TAG_COLOR_STYLES.slate;
            return (
              <button
                key={tag.id}
                ref={index === 0 ? firstTagToggleRef : undefined}
                type="button"
                disabled={isDisabled}
                aria-pressed={isSelected}
                onClick={() => toggleTag(tag.id)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:cursor-not-allowed disabled:opacity-45 ${
                  isSelected
                    ? `${style.pill} font-semibold`
                    : 'border-outline bg-slate-50 text-slate-700 hover:border-indigo-400 hover:bg-slate-100'
                }`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${style.dot}`} aria-hidden="true" />
                <span>{tag.name}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
