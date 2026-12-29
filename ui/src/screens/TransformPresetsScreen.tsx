import { useVirtualizer, type Rect } from '@tanstack/react-virtual';
import {
  ArrowUpRight,
  CircleCheck,
  Download,
  ExternalLink,
  FileBraces,
  Lock,
  Pencil,
  Plus,
  Search,
  Send,
  Settings2,
  Trash,
  TriangleExclamationPoint,
  Upload,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type SubmitEvent,
} from 'react';
import { errorMessage } from '../api/client';
import {
  useCreateTransformPreset,
  useDeleteTransformPreset,
  useExportTransformPresets,
  useImportTransformPresets,
  usePropagateTransformPreset,
  useTransformPresetUsage,
  useTransformPresets,
  useUpdateTransformPreset,
} from '../api/hooks';
import type {
  ColumnAction,
  ExportedTransformPreset,
  ImportTransformPresetsResponse,
  PresetImportConflictMode,
  PropagateTransformPresetResponse,
  TransformParams,
  TransformPresetOccurrence,
  TransformPresetRecord,
  TransformPresetUsage,
} from '../api/types';
import type { NavigateOptions, ScreenId } from '../components/AppShell';
import { EmptyState } from '../components/EmptyState';
import {
  ActionButton,
  Checkbox,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  Select,
  TextArea,
  TextInput,
  focusFieldById,
  Heading,
} from '../components/FormControls';
import {
  KeyReferenceField,
  LeafTransformParamsEditor,
} from '../components/LeafTransformParamsEditor';
import { LinkGroupField } from '../components/LinkGroupField';
import { LiveStatusRegion, LoadingStatus } from '../components/LiveStatusRegion';
import { SkeletonTableRows } from '../components/Skeleton';
import { ModalDialog } from '../components/ModalDialog';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { ScrollableRegion } from '../components/ScrollableRegion';
import { VirtualizedList } from '../components/VirtualizedList';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useCurrentUser, useSession } from '../context/SessionContext';
import { formatTimestamp } from '../lib/format';
import { getContinuousTransformValidationError } from '../lib/lowerEnvGuardrails';
import { POLICY_COLUMN_ACTIONS } from '../lib/policyJson';
import { isModifiedClick, serializeRoute, type AppRoute } from '../lib/router';
import { buildDefaultScreenAction } from '../lib/screenAccess';
import { useTokenizationKeyPicker } from '../lib/useTokenizationKeyPicker';
import {
  actionSupportsKeyName,
  formatColumnActionLabel,
  getConsistentWithFromParams,
  getFindAndReplaceValidationError,
  LEAF_COLUMN_ACTIONS,
  sanitizeTransformParamsForAction,
  seedTransformParamsForAction,
  stripConsistentWithFromParams,
  validateLinkGroupName,
} from '../lib/transformParams';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { observeElementRectWithFallback } from '../lib/virtualizer';

export interface TransformPresetsScreenProps {
  selectedPresetId?: string | null;
  onSelectPreset?: (presetId: string | null) => void;
  onOpenPolicyTable?: (policyId: string, tableKey?: string) => void;
  onSelectScreen?: (screen: ScreenId) => void;
  onNavigate?: (route: AppRoute, options?: NavigateOptions) => boolean | void;
}

type SourceFilter = 'all' | 'custom' | 'built_in';

const FORBIDDEN_SECRET_KEYS = new Set([
  'key_material',
  'raw_key',
  'secret_value',
  'private_key',
  'plaintext_key',
  'key_bytes',
]);

const VALID_ACTIONS = new Set<string>(POLICY_COLUMN_ACTIONS);

const NON_LEAF_ACTIONS: ReadonlySet<ColumnAction> = new Set([
  'json_mask',
  'xml_mask',
  'html_mask',
  'csv_mask',
  'regex_mask',
  'algebraic',
  'cross_table_sum',
  'template',
]);

function isNonLeafAction(action: ColumnAction): boolean {
  return NON_LEAF_ACTIONS.has(action);
}

function formatParamsSummary(params: TransformParams | null | undefined): string {
  if (!params) return 'Default parameters';
  const entries = Object.entries(params).filter(
    ([, value]) => value !== undefined && value !== null,
  );
  if (entries.length === 0) return 'Default parameters';
  return entries
    .map(([key, value]) => {
      if (typeof value === 'object') {
        return `${key}=${JSON.stringify(value)}`;
      }
      return `${key}=${String(value)}`;
    })
    .join(', ');
}

function formatPolicyStateLabel(state: string): string {
  switch (state) {
    case 'approved':
      return 'Approved';
    case 'in_review':
      return 'In review';
    case 'draft':
      return 'Draft';
    case 'rejected':
      return 'Rejected';
    case 'retired':
      return 'Retired';
    default:
      return state;
  }
}

const MAX_IMPORT_BYTES = 1024 * 1024;
const MAX_IMPORT_JSON_DEPTH = 32;

function exceedsJsonNestingDepth(raw: string, maxDepth: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      depth += 1;
      if (depth > maxDepth) {
        return true;
      }
    } else if (ch === '}' || ch === ']') {
      depth = Math.max(0, depth - 1);
    }
  }
  return false;
}

interface ParsedImportPreview {
  presets: ExportedTransformPreset[];
  error: string | null;
}

function parseImportJson(raw: string): ParsedImportPreview {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { presets: [], error: null };
  }
  if (new TextEncoder().encode(trimmed).byteLength > MAX_IMPORT_BYTES) {
    return {
      presets: [],
      error: 'Import payload exceeds the 1 MiB maximum size.',
    };
  }
  if (exceedsJsonNestingDepth(trimmed, MAX_IMPORT_JSON_DEPTH)) {
    return {
      presets: [],
      error: `Import JSON nesting exceeds maximum depth of ${MAX_IMPORT_JSON_DEPTH}.`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      presets: [],
      error: `Invalid JSON: ${err instanceof Error ? err.message : 'parse error'}`,
    };
  }
  if (!parsed || typeof parsed !== 'object') {
    return {
      presets: [],
      error:
        'Import payload must be a JSON object with a "presets" array or a JSON array of presets.',
    };
  }
  const rawList: unknown[] | null = Array.isArray(parsed)
    ? (parsed as unknown[])
    : Array.isArray((parsed as { presets?: unknown }).presets)
      ? (parsed as { presets: unknown[] }).presets
      : null;
  if (!rawList) {
    return {
      presets: [],
      error: 'Expected a JSON bundle with a "presets" array (e.g. from Export JSON).',
    };
  }
  if (rawList.length === 0) {
    return { presets: [], error: 'The import file contains zero presets.' };
  }

  const normalized: ExportedTransformPreset[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const entry = rawList[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { presets: [], error: `Preset #${i + 1} must be a JSON object.` };
    }
    const record = entry as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) {
        return {
          presets: [],
          error: `Preset #${i + 1} contains forbidden raw secret field "${key}". Only logical key_name references are allowed.`,
        };
      }
    }
    const name = typeof record.name === 'string' ? record.name : '';
    const action = typeof record.action === 'string' ? record.action : '';
    if (!VALID_ACTIONS.has(action)) {
      return {
        presets: [],
        error: `Preset #${i + 1} ("${name || 'unnamed'}") has unsupported action "${action}".`,
      };
    }
    normalized.push({
      name,
      description: typeof record.description === 'string' ? record.description : '',
      action: action as ColumnAction,
      key_name: typeof record.key_name === 'string' ? record.key_name : null,
      transform_params:
        record.transform_params &&
        typeof record.transform_params === 'object' &&
        !Array.isArray(record.transform_params)
          ? record.transform_params
          : null,
    });
  }
  return { presets: normalized, error: null };
}

const CATALOG_ROW_ESTIMATE_PX = 60;
const CATALOG_HEADER_HEIGHT_PX = 36;
const CATALOG_OVERSCAN = 6;
const CATALOG_INITIAL_RECT: Rect = { width: 720, height: 560 };

const BASELINE_OCCURRENCE_ESTIMATE_PX = 56;
const OVERRIDE_OCCURRENCE_ESTIMATE_PX = 84;
const POLICY_CHECKLIST_ITEM_ESTIMATE_PX = 28;
const INSPECTOR_LIST_OVERSCAN = 6;
const OCCURRENCE_LIST_INITIAL_RECT: Rect = { width: 440, height: 320 };
const POLICY_LIST_INITIAL_RECT: Rect = { width: 440, height: 192 };

interface PresetCatalogTableProps {
  filteredPresets: readonly TransformPresetRecord[];
  usageByPresetId: ReadonlyMap<string, TransformPresetUsage>;
  selectedPresetId: string | null;
  usageUnavailable: boolean;
  usageLoading: boolean;
  onSelectPreset: (presetId: string) => void;
}

function PresetCatalogTable({
  filteredPresets,
  usageByPresetId,
  selectedPresetId,
  usageUnavailable,
  usageLoading,
  onSelectPreset,
}: PresetCatalogTableProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: filteredPresets.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => CATALOG_ROW_ESTIMATE_PX,
    overscan: CATALOG_OVERSCAN,
    initialRect: CATALOG_INITIAL_RECT,
    getItemKey: (index) => filteredPresets[index]?.id ?? index,
    observeElementRect: observeElementRectWithFallback,
  });

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();
  const paddingTop = virtualRows.length > 0 ? virtualRows[0]!.start : 0;
  const paddingBottom =
    virtualRows.length > 0 ? Math.max(0, totalHeight - virtualRows.at(-1)!.end) : 0;

  return (
    <ScrollableRegion
      ref={scrollContainerRef}
      axis="both"
      ariaLabel="Transform presets catalog"
      scrollPaddingTop={CATALOG_HEADER_HEIGHT_PX}
      className="max-h-[600px]"
    >
      <table
        aria-rowcount={filteredPresets.length + 1}
        className="w-full text-left border-collapse"
      >
        <thead className="sticky top-0 z-10">
          <tr
            aria-rowindex={1}
            className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500"
          >
            <th scope="col" className="px-4 py-2.5">
              Preset Name
            </th>
            <th scope="col" className="px-3 py-2.5">
              Action
            </th>
            <th scope="col" className="px-3 py-2.5">
              Source
            </th>
            <th scope="col" className="px-3 py-2.5 text-right">
              Baseline
            </th>
            <th scope="col" className="px-4 py-2.5 text-right">
              Overrides
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 text-sm">
          {paddingTop > 0 && (
            <tr aria-hidden="true">
              <td colSpan={5} style={{ height: `${paddingTop}px`, padding: 0, border: 0 }} />
            </tr>
          )}
          {virtualRows.map((virtualRow) => {
            const preset = filteredPresets[virtualRow.index];
            if (!preset) return null;
            const usage = usageByPresetId.get(preset.id);
            const baseline = usage?.baseline_count ?? 0;
            const overrides = usage?.override_count ?? 0;
            const isSelected = selectedPresetId === preset.id;
            return (
              <tr
                key={preset.id}
                aria-rowindex={virtualRow.index + 2}
                className={
                  isSelected
                    ? 'bg-indigo-50/70 transition-colors'
                    : 'hover:bg-slate-50 transition-colors'
                }
              >
                <td className="px-4 py-3">
                  <button
                    type="button"
                    onClick={() => onSelectPreset(preset.id)}
                    aria-current={isSelected ? 'true' : undefined}
                    className="group w-full text-left focus:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-600 rounded"
                  >
                    <div className="font-medium text-slate-900 group-hover:text-indigo-800">
                      {preset.name}
                    </div>
                    {preset.description && (
                      <div className="mt-0.5 line-clamp-1 text-xs text-slate-500">
                        {preset.description}
                      </div>
                    )}
                  </button>
                </td>
                <td className="px-3 py-3 whitespace-nowrap">
                  <span className="inline-flex items-center rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-700">
                    {formatColumnActionLabel(preset.action)}
                  </span>
                </td>
                <td className="px-3 py-3 whitespace-nowrap">
                  {preset.built_in ? (
                    <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                      Built-in
                    </span>
                  ) : (
                    <span className="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-800">
                      Custom
                    </span>
                  )}
                </td>
                <td className="px-3 py-3 text-right tabular-nums text-slate-700">
                  {usageUnavailable ? (
                    <span
                      role="img"
                      className="text-slate-600"
                      aria-label={usageLoading ? 'Loading usage' : 'Usage unavailable'}
                    >
                      —
                    </span>
                  ) : (
                    baseline
                  )}
                </td>
                <td className="px-4 py-3 text-right tabular-nums">
                  {usageUnavailable ? (
                    <span
                      role="img"
                      className="text-slate-600"
                      aria-label={usageLoading ? 'Loading usage' : 'Usage unavailable'}
                    >
                      —
                    </span>
                  ) : overrides > 0 ? (
                    <span className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-800">
                      {overrides}
                    </span>
                  ) : (
                    <span className="text-slate-600">0</span>
                  )}
                </td>
              </tr>
            );
          })}
          {paddingBottom > 0 && (
            <tr aria-hidden="true">
              <td colSpan={5} style={{ height: `${paddingBottom}px`, padding: 0, border: 0 }} />
            </tr>
          )}
        </tbody>
      </table>
    </ScrollableRegion>
  );
}

export function TransformPresetsScreen({
  selectedPresetId = null,
  onSelectPreset,
  onOpenPolicyTable,
  onSelectScreen,
  onNavigate,
}: TransformPresetsScreenProps) {
  const user = useCurrentUser();
  const { hasPermission } = useSession();
  const announce = useLiveAnnounce();

  const canRead = hasPermission('catalog:read');
  const canAuthor = hasPermission('policies:author');
  const canReadKeys = hasPermission('keys:read');

  const presetsQuery = useTransformPresets(canRead);
  const usageQuery = useTransformPresetUsage({ includeOccurrences: false, enabled: canRead });
  const { tokenizationKeys, keysQueryStatus } = useTokenizationKeyPicker({
    enabled: canRead && canReadKeys,
    includeStatus: canReadKeys,
  });

  const createPreset = useCreateTransformPreset();
  const updatePreset = useUpdateTransformPreset();
  const deletePreset = useDeleteTransformPreset();
  const propagatePreset = usePropagateTransformPreset();
  const exportPresets = useExportTransformPresets();
  const importPresets = useImportTransformPresets();

  const [searchText, setSearchText] = useState('');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [actionFilter, setActionFilter] = useState<string>('all');
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(selectedPresetId);

  // Sync URL prop -> local state
  const effectiveSelectedId = selectedPresetId ?? localSelectedId;
  const selectPreset = useCallback(
    (id: string | null) => {
      setLocalSelectedId(id);
      onSelectPreset?.(id);
    },
    [onSelectPreset],
  );

  // Create / Edit modal state
  const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null);
  const [editingPresetId, setEditingPresetId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [draftDescription, setDraftDescription] = useState('');
  const [draftAction, setDraftAction] = useState<ColumnAction>('tokenize');
  const [draftKeyName, setDraftKeyName] = useState<string | null>(null);
  const [draftParams, setDraftParams] = useState<TransformParams | null>({
    format_preserving: false,
  });
  const [editorNameError, setEditorNameError] = useState<string | null>(null);
  const [editorSubmitError, setEditorSubmitError] = useState<string | null>(null);
  const [invalidLinkGroupDraft, setInvalidLinkGroupDraft] = useState<string | null>(null);
  const flushParamsRef = useRef<(() => TransformParams | null) | null>(null);
  const exportButtonRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Delete confirmation modal state
  const [deleteTarget, setDeleteTarget] = useState<TransformPresetRecord | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Import modal state
  const [importOpen, setImportOpen] = useState(false);
  const [importJsonText, setImportJsonText] = useState('');
  const [importConflictMode, setImportConflictMode] = useState<PresetImportConflictMode>('skip');
  const [importResult, setImportResult] = useState<ImportTransformPresetsResponse | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Export feedback state
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  // Propagation state scoped to the active preset ID (avoids setState in useEffect)
  const [propagationState, setPropagationState] = useState<{
    presetId: string | null;
    selectedPolicyIds: string[] | null;
    includeOverrides: boolean;
    result: PropagateTransformPresetResponse | null;
    error: string | null;
  }>({
    presetId: null,
    selectedPolicyIds: null,
    includeOverrides: false,
    result: null,
    error: null,
  });
  const [recentEditPresetId, setRecentEditPresetId] = useState<string | null>(null);

  const searchInputId = useId();
  const sourceSelectId = useId();
  const actionSelectId = useId();
  const editorTitleId = useId();
  const deleteTitleId = useId();
  const importTitleId = useId();
  const nameFieldId = useId();
  const descFieldId = useId();
  const actionFieldId = useId();
  const linkGroupFieldId = useId();
  const linkGroupDatalistId = useId();
  const importTextareaId = useId();
  const conflictModeId = useId();
  const baselineHeadingId = useId();
  const overridesHeadingId = useId();
  const targetPoliciesHeadingId = useId();

  const presets = useMemo(() => presetsQuery.data ?? [], [presetsQuery.data]);
  const existingLinkGroups = useMemo(() => {
    if (draftAction !== 'fake' && draftAction !== 'continuous') return [];
    const groups = new Set<string>();
    for (const preset of presets) {
      if (preset.action === draftAction) {
        const trimmed = preset.transform_params?.link_group?.trim();
        if (trimmed) groups.add(trimmed);
      }
    }
    return Array.from(groups).sort();
  }, [presets, draftAction]);
  const usageByPresetId = useMemo(() => {
    const map = new Map<string, TransformPresetUsage>();
    for (const item of usageQuery.data ?? []) {
      map.set(item.preset_id, item);
    }
    return map;
  }, [usageQuery.data]);

  const filteredPresets = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return presets.filter((preset) => {
      if (sourceFilter === 'custom' && preset.built_in) return false;
      if (sourceFilter === 'built_in' && !preset.built_in) return false;
      if (actionFilter !== 'all' && preset.action !== actionFilter) return false;
      if (!q) return true;
      return (
        preset.name.toLowerCase().includes(q) ||
        preset.description.toLowerCase().includes(q) ||
        preset.action.toLowerCase().includes(q) ||
        formatColumnActionLabel(preset.action).toLowerCase().includes(q) ||
        (preset.key_name?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [presets, searchText, sourceFilter, actionFilter]);

  const selectedPreset = useMemo(() => {
    if (filteredPresets.length === 0) return null;
    if (effectiveSelectedId) {
      const match = filteredPresets.find((p) => p.id === effectiveSelectedId);
      if (match) return match;
    }
    return filteredPresets[0] ?? null;
  }, [filteredPresets, effectiveSelectedId]);

  const selectedLegacyConsistentWith = selectedPreset
    ? getConsistentWithFromParams(selectedPreset.transform_params)
    : null;
  const editingPreset = useMemo(
    () => (editingPresetId ? (presets.find((p) => p.id === editingPresetId) ?? null) : null),
    [editingPresetId, presets],
  );
  const editingLegacyConsistentWith =
    getConsistentWithFromParams(draftParams) ??
    (editorMode === 'edit' ? getConsistentWithFromParams(editingPreset?.transform_params) : null);

  const selectedUsageDetailQuery = useTransformPresetUsage({
    includeOccurrences: true,
    presetId: selectedPreset?.id,
    enabled: canRead && Boolean(selectedPreset?.id),
  });

  const selectedUsage = useMemo<TransformPresetUsage | null>(() => {
    if (!selectedPreset) return null;
    const detail = selectedUsageDetailQuery.data?.find(
      (item) => item.preset_id === selectedPreset.id,
    );
    if (detail) return detail;
    return {
      preset_id: selectedPreset.id,
      baseline_count: 0,
      override_count: 0,
      affected_policy_count: 0,
      occurrences: [],
    };
  }, [selectedPreset, selectedUsageDetailQuery.data]);

  const baselineOccurrences = useMemo(
    () => (selectedUsage?.occurrences ?? []).filter((occ) => !occ.is_override),
    [selectedUsage],
  );
  const overrideOccurrences = useMemo(
    () => (selectedUsage?.occurrences ?? []).filter((occ) => occ.is_override),
    [selectedUsage],
  );

  const affectedPolicies = useMemo(() => {
    const byPolicy = new Map<
      string,
      {
        policyId: string;
        policyName: string;
        version: number;
        state: string;
        baselineCount: number;
        overrideCount: number;
      }
    >();
    for (const occ of selectedUsage?.occurrences ?? []) {
      const existing = byPolicy.get(occ.policy_id);
      if (existing) {
        if (occ.is_override) existing.overrideCount += 1;
        else existing.baselineCount += 1;
      } else {
        byPolicy.set(occ.policy_id, {
          policyId: occ.policy_id,
          policyName: occ.policy_name,
          version: occ.policy_version,
          state: occ.policy_version_state,
          baselineCount: occ.is_override ? 0 : 1,
          overrideCount: occ.is_override ? 1 : 0,
        });
      }
    }
    return Array.from(byPolicy.values());
  }, [selectedUsage]);

  const selectedPresetIdKey = selectedPreset?.id ?? null;
  const activePropagation =
    propagationState.presetId === selectedPresetIdKey
      ? propagationState
      : {
          presetId: selectedPresetIdKey,
          selectedPolicyIds: null,
          includeOverrides: false,
          result: null,
          error: null,
        };
  const includeOverrides = activePropagation.includeOverrides;
  const propagateResult = activePropagation.result;
  const propagateError = activePropagation.error;

  const activeSelectedPolicyIds = useMemo(() => {
    const allIds = affectedPolicies.map((p) => p.policyId);
    if (activePropagation.selectedPolicyIds === null) return allIds;
    const valid = new Set(allIds);
    return activePropagation.selectedPolicyIds.filter((id) => valid.has(id));
  }, [affectedPolicies, activePropagation.selectedPolicyIds]);

  const activeSelectedPolicyIdSet = useMemo(
    () => new Set(activeSelectedPolicyIds),
    [activeSelectedPolicyIds],
  );

  const selectedOverrideCount = useMemo(
    () => overrideOccurrences.filter((occ) => activeSelectedPolicyIdSet.has(occ.policy_id)).length,
    [overrideOccurrences, activeSelectedPolicyIdSet],
  );

  const parsedImport = useMemo(() => parseImportJson(importJsonText), [importJsonText]);
  const existingNameSet = useMemo(
    () => new Set(presets.map((p) => p.name.toLowerCase())),
    [presets],
  );
  const importCollisions = useMemo(
    () =>
      parsedImport.presets.filter((p) => existingNameSet.has(p.name.trim().toLowerCase())).length,
    [parsedImport.presets, existingNameSet],
  );

  const hasActiveFilters = Boolean(searchText) || sourceFilter !== 'all' || actionFilter !== 'all';
  const isClearFiltersVisible =
    !presetsQuery.isLoading && filteredPresets.length === 0 && hasActiveFilters;
  const armClearFiltersFocusRestore = useDismissFocusRestore({
    isVisible: isClearFiltersVisible,
    returnFocusRef: searchInputRef,
  });

  const hasFilteredRef = useRef(false);
  const prevFilterKeyRef = useRef(`${searchText}\0${sourceFilter}\0${actionFilter}`);

  useEffect(() => {
    const nextFilterKey = `${searchText}\0${sourceFilter}\0${actionFilter}`;
    if (prevFilterKeyRef.current !== nextFilterKey) {
      hasFilteredRef.current = true;
      prevFilterKeyRef.current = nextFilterKey;
    }
    if (!hasFilteredRef.current || presetsQuery.isLoading) return;
    const timer = window.setTimeout(() => {
      announce(`Showing ${filteredPresets.length} of ${presets.length} presets.`);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [
    actionFilter,
    announce,
    filteredPresets.length,
    presets.length,
    presetsQuery.isLoading,
    searchText,
    sourceFilter,
  ]);

  const openCreateModal = () => {
    setEditorMode('create');
    setEditingPresetId(null);
    setDraftName('');
    setDraftDescription('');
    setDraftAction('tokenize');
    setDraftKeyName(null);
    setDraftParams({ format_preserving: false });
    setEditorNameError(null);
    setEditorSubmitError(null);
    setInvalidLinkGroupDraft(null);
  };

  const openEditModal = (preset: TransformPresetRecord) => {
    setEditorMode('edit');
    setEditingPresetId(preset.id);
    setDraftName(preset.name);
    setDraftDescription(preset.description);
    setDraftAction(preset.action);
    setDraftKeyName(preset.key_name ?? null);
    setDraftParams(preset.transform_params ? { ...preset.transform_params } : null);
    setEditorNameError(null);
    setEditorSubmitError(null);
    setInvalidLinkGroupDraft(null);
  };

  const handleActionChange = (nextAction: ColumnAction) => {
    const nextParams = seedTransformParamsForAction(nextAction, draftParams);
    setDraftAction(nextAction);
    setDraftParams(nextParams);
    setInvalidLinkGroupDraft(null);
    if (!actionSupportsKeyName(nextAction, nextParams)) {
      setDraftKeyName(null);
    }
  };

  const supportsLinkGroup = draftAction === 'fake' || draftAction === 'continuous';
  const linkGroupInputValue = invalidLinkGroupDraft ?? draftParams?.link_group ?? '';
  const linkGroupError =
    supportsLinkGroup && invalidLinkGroupDraft !== null
      ? validateLinkGroupName(invalidLinkGroupDraft)
      : supportsLinkGroup && draftParams?.link_group
        ? validateLinkGroupName(draftParams.link_group)
        : null;

  const findAndReplaceValidationError = getFindAndReplaceValidationError(draftAction, draftParams);
  const hasInvalidFindAndReplace = findAndReplaceValidationError !== null;

  const [continuousDraftError, setContinuousDraftError] = useState<string | null>(null);
  const continuousValidationError =
    getContinuousTransformValidationError(draftAction, draftParams) ??
    (draftAction === 'continuous' ? continuousDraftError : null);
  const hasInvalidContinuous = continuousValidationError !== null;

  const handleSubmitEditor = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (createPreset.isPending || updatePreset.isPending) return;
    setEditorNameError(null);
    setEditorSubmitError(null);
    const trimmedName = draftName.trim();
    if (!trimmedName) {
      setEditorNameError('Preset name is required.');
      focusFieldById(nameFieldId);
      return;
    }
    if (supportsLinkGroup && linkGroupError) {
      focusFieldById(linkGroupFieldId);
      return;
    }
    if (hasInvalidFindAndReplace) {
      setEditorSubmitError(findAndReplaceValidationError);
      return;
    }
    if (hasInvalidContinuous) {
      setEditorSubmitError(continuousValidationError);
      return;
    }
    const flushedParams =
      !isNonLeafAction(draftAction) && flushParamsRef.current
        ? flushParamsRef.current()
        : draftParams;
    const sanitizedParams = stripConsistentWithFromParams(
      sanitizeTransformParamsForAction(draftAction, flushedParams),
    );
    const keyName = actionSupportsKeyName(draftAction, sanitizedParams)
      ? draftKeyName?.trim() || null
      : null;

    try {
      if (editorMode === 'create') {
        const created = await createPreset.mutateAsync({
          name: trimmedName,
          description: draftDescription.trim(),
          action: draftAction,
          key_name: keyName,
          transform_params: sanitizedParams,
        });
        setEditorMode(null);
        selectPreset(created.id);
        announce(`Created transform preset ${created.name}.`);
      } else if (editorMode === 'edit' && editingPresetId) {
        const updated = await updatePreset.mutateAsync({
          id: editingPresetId,
          body: {
            name: trimmedName,
            description: draftDescription.trim(),
            action: draftAction,
            key_name: keyName,
            transform_params: sanitizedParams,
          },
        });
        setEditorMode(null);
        setRecentEditPresetId(updated.id);
        announce(`Updated transform preset ${updated.name}.`);
      }
    } catch (err) {
      setEditorSubmitError(errorMessage(err));
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deletePreset.isPending) return;
    setDeleteError(null);
    try {
      await deletePreset.mutateAsync(deleteTarget.id);
      const deletedName = deleteTarget.name;
      setDeleteTarget(null);
      if (effectiveSelectedId === deleteTarget.id) {
        selectPreset(null);
      }
      announce(`Deleted transform preset ${deletedName}.`);
    } catch (err) {
      setDeleteError(errorMessage(err));
    }
  };

  const handleExportJson = async () => {
    if (exportPresets.isPending) return;
    setExportError(null);
    setExportStatus(null);
    try {
      const bundle = await exportPresets.mutateAsync();
      const json = JSON.stringify(bundle, null, 2);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `unbak-transform-presets-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
      setExportStatus(`Exported ${bundle.presets.length} custom preset(s) to JSON.`);
      announce(`Exported ${bundle.presets.length} custom presets.`);
    } catch (err) {
      setExportError(errorMessage(err));
    }
  };

  const resetImportModalState = () => {
    setImportJsonText('');
    setImportConflictMode('skip');
    setImportResult(null);
    setImportError(null);
  };

  const openImportModal = () => {
    resetImportModalState();
    setImportOpen(true);
  };

  const closeImportModal = () => {
    if (importPresets.isPending) return;
    resetImportModalState();
    setImportOpen(false);
  };

  const handleFileUpload = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      setImportResult(null);
      setImportError('Import file exceeds the 1 MiB maximum size.');
      event.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setImportJsonText(typeof reader.result === 'string' ? reader.result : '');
      setImportResult(null);
      setImportError(null);
    };
    reader.onerror = () => {
      setImportResult(null);
      setImportError('Could not read the selected file. Please check the file and try again.');
    };
    reader.onabort = () => {
      setImportResult(null);
      setImportError('Reading the selected file was cancelled. Please try again.');
    };
    reader.readAsText(file);
    event.target.value = '';
  };

  const handleRunImport = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (importPresets.isPending) return;
    setImportError(null);
    setImportResult(null);
    if (parsedImport.error || parsedImport.presets.length === 0) {
      if (!parsedImport.error) {
        setImportError('Provide at least one preset to import.');
      }
      focusFieldById(importTextareaId);
      return;
    }
    try {
      const result = await importPresets.mutateAsync({
        schema_version: 1,
        presets: parsedImport.presets,
        on_conflict: importConflictMode,
      });
      setImportResult(result);
      announce(
        `Import complete: ${result.created_count + result.renamed_count} imported, ${result.skipped_count} skipped, ${result.error_count} failed.`,
      );
    } catch (err) {
      setImportError(errorMessage(err));
    }
  };

  const handlePropagate = async () => {
    if (!selectedPreset || activeSelectedPolicyIds.length === 0 || propagatePreset.isPending)
      return;
    const targetPresetId = selectedPreset.id;
    const effectiveIncludeOverrides = selectedOverrideCount > 0 && includeOverrides;
    setPropagationState({
      presetId: targetPresetId,
      selectedPolicyIds: activeSelectedPolicyIds,
      includeOverrides: effectiveIncludeOverrides,
      result: null,
      error: null,
    });
    try {
      const response = await propagatePreset.mutateAsync({
        id: targetPresetId,
        body: {
          policy_ids: activeSelectedPolicyIds,
          include_overrides: effectiveIncludeOverrides,
        },
      });
      setPropagationState((prev) => ({
        ...prev,
        presetId: targetPresetId,
        result: response,
        error: null,
      }));
      setRecentEditPresetId(null);
      const totalDrafts = response.drafts_created + response.drafts_updated;
      announce(
        totalDrafts === 0
          ? `No policy drafts needed updates for ${response.preset_name} (all selected columns already match).`
          : `Propagated ${response.preset_name} to ${totalDrafts} policy draft${totalDrafts === 1 ? '' : 's'} (${response.total_columns_updated} column${response.total_columns_updated === 1 ? '' : 's'} updated).`,
      );
    } catch (err) {
      setPropagationState((prev) => ({
        ...prev,
        presetId: targetPresetId,
        error: errorMessage(err),
      }));
    }
  };

  const handleOpenOccurrence = (
    event: React.MouseEvent<HTMLAnchorElement>,
    occ: Pick<TransformPresetOccurrence, 'policy_id' | 'schema' | 'table'>,
  ) => {
    if (isModifiedClick(event)) return;
    event.preventDefault();
    const tableKey = `${occ.schema}.${occ.table}`;
    if (onOpenPolicyTable) {
      onOpenPolicyTable(occ.policy_id, tableKey);
    } else if (onNavigate) {
      onNavigate({ screen: 'policies', params: { policyId: occ.policy_id, table: tableKey } });
    }
  };

  const handleOpenDraftPolicy = (event: React.MouseEvent<HTMLAnchorElement>, policyId: string) => {
    if (isModifiedClick(event)) return;
    event.preventDefault();
    if (onOpenPolicyTable) {
      onOpenPolicyTable(policyId);
    } else if (onNavigate) {
      onNavigate({ screen: 'policies', params: { policyId } });
    }
  };

  const togglePolicySelection = (policyId: string) => {
    const current = new Set(activeSelectedPolicyIdSet);
    if (current.has(policyId)) {
      current.delete(policyId);
    } else {
      current.add(policyId);
    }
    setPropagationState({
      presetId: selectedPresetIdKey,
      selectedPolicyIds: Array.from(current),
      includeOverrides,
      result: propagateResult,
      error: propagateError,
    });
  };

  if (!canRead) {
    const fallbackAction = buildDefaultScreenAction('presets', user.permissions, onSelectScreen);
    return (
      <div className="p-6">
        <PermissionGateNotice
          title="Transform Presets access requires catalog:read"
          actionDescription="Viewing transform presets and policy usage audits"
          requiredPermissions={['catalog:read']}
          username={user.username}
          effectivePermissions={user.permissions}
          primaryAction={fallbackAction}
        />
      </div>
    );
  }

  const summaryUsageUnavailable = usageQuery.isLoading || usageQuery.isError;
  const detailUsageUnavailable =
    selectedUsageDetailQuery.isLoading || selectedUsageDetailQuery.isError;
  const deleteUsage =
    !summaryUsageUnavailable && deleteTarget ? usageByPresetId.get(deleteTarget.id) : null;
  const deleteOccurrenceCount = deleteUsage
    ? deleteUsage.baseline_count + deleteUsage.override_count
    : 0;
  const deletePolicyCount = deleteUsage?.affected_policy_count ?? 0;
  const editorPending = createPreset.isPending || updatePreset.isPending;

  const isEditingNonLeaf = editorMode === 'edit' && isNonLeafAction(draftAction);
  const modalActionOptions: readonly ColumnAction[] =
    editorMode === 'edit' && !LEAF_COLUMN_ACTIONS.includes(draftAction)
      ? [draftAction, ...LEAF_COLUMN_ACTIONS]
      : LEAF_COLUMN_ACTIONS;

  return (
    <div className="flex flex-col gap-5 p-6">
      {/* Screen Header */}
      <div className="flex flex-col">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2.5">
              <Heading level="section">Transform Presets</Heading>
              <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-xs font-medium text-slate-600">
                {presets.length} presets
              </span>
            </div>
            <p className="text-sm text-slate-600">
              Manage reusable masking presets, audit policy usage, and propagate updates safely
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canAuthor && (
              <OutlinedButton type="button" onClick={openImportModal}>
                <Upload className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Import JSON
              </OutlinedButton>
            )}
            <ActionButton
              ref={exportButtonRef}
              tone="outlined"
              type="button"
              pending={exportPresets.isPending}
              pendingLabel="Exporting…"
              preserveFocusWhenPending
              icon={<Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
              onClick={() => void handleExportJson()}
            >
              Export JSON
            </ActionButton>
            {canAuthor && (
              <ActionButton
                type="button"
                onClick={openCreateModal}
                icon={<Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
              >
                New preset
              </ActionButton>
            )}
          </div>
        </div>

        <LiveStatusRegion
          message={exportError ?? exportStatus}
          tone={exportError ? 'error' : 'success'}
          onDismiss={() => {
            setExportStatus(null);
            setExportError(null);
          }}
          dismissLabel="Dismiss export notice"
          returnFocusRef={exportButtonRef}
          className="mt-4"
        />
      </div>

      {presetsQuery.isError && (
        <QueryErrorBanner
          title="Could not load transform presets"
          error={presetsQuery.error}
          isRetrying={presetsQuery.isFetching}
          onRetry={() => {
            void presetsQuery.refetch();
            void usageQuery.refetch();
            void selectedUsageDetailQuery.refetch();
          }}
        />
      )}

      {/* 60% / 40% Master-Detail Split */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12 items-start">
        {/* Left 60% Catalog */}
        <section
          aria-label="Transform presets catalog"
          className="lg:col-span-7 rounded-xl border border-slate-200 bg-white overflow-hidden"
        >
          {/* Filter toolbar */}
          <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-slate-50/70 px-4 py-3">
            <div className="relative flex-1 min-w-[200px]">
              <label htmlFor={searchInputId} className="sr-only">
                Search presets
              </label>
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                aria-hidden="true"
              />
              <TextInput
                ref={searchInputRef}
                id={searchInputId}
                type="search"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="Search presets…"
                className="w-full rounded-lg py-1.5 pl-9 pr-3 text-sm"
              />
            </div>

            <div className="w-36">
              <label htmlFor={sourceSelectId} className="sr-only">
                Filter by source
              </label>
              <Select
                id={sourceSelectId}
                value={sourceFilter}
                onChange={(e) => setSourceFilter(e.target.value as SourceFilter)}
                className="w-full rounded-lg px-2.5 py-1.5 text-sm"
              >
                <option value="all">All sources</option>
                <option value="custom">Custom</option>
                <option value="built_in">Built-in</option>
              </Select>
            </div>

            <div className="w-40">
              <label htmlFor={actionSelectId} className="sr-only">
                Filter by action
              </label>
              <Select
                id={actionSelectId}
                value={actionFilter}
                onChange={(e) => setActionFilter(e.target.value)}
                className="w-full rounded-lg px-2.5 py-1.5 text-sm"
              >
                <option value="all">All actions</option>
                {POLICY_COLUMN_ACTIONS.map((action) => (
                  <option key={action} value={action}>
                    {formatColumnActionLabel(action)}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          {!presetsQuery.isError && usageQuery.isError && (
            <div className="border-b border-slate-200 px-4 py-2.5">
              <QueryErrorBanner
                tone="warning"
                compact
                title="Summary counts unavailable"
                error={usageQuery.error}
                isRetrying={usageQuery.isFetching}
                onRetry={() => void usageQuery.refetch()}
              />
            </div>
          )}

          {presetsQuery.isLoading ? (
            <div className="p-4">
              <SkeletonTableRows
                rows={6}
                columns={5}
                showHeader
                label="Loading transform presets…"
              />
            </div>
          ) : filteredPresets.length === 0 ? (
            <div className="p-8">
              <EmptyState
                icon={<Settings2 className="h-5 w-5" />}
                title="No matching transform presets"
                description={
                  hasActiveFilters
                    ? 'Try clearing your search or filter criteria.'
                    : 'Create a custom preset or import a JSON bundle to standardize masking rules across policies.'
                }
                action={
                  hasActiveFilters ? (
                    <OutlinedButton
                      type="button"
                      onClick={() => {
                        armClearFiltersFocusRestore();
                        setSearchText('');
                        setSourceFilter('all');
                        setActionFilter('all');
                      }}
                    >
                      Clear filters
                    </OutlinedButton>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <PresetCatalogTable
              filteredPresets={filteredPresets}
              usageByPresetId={usageByPresetId}
              selectedPresetId={selectedPreset?.id ?? null}
              usageUnavailable={summaryUsageUnavailable}
              usageLoading={usageQuery.isLoading}
              onSelectPreset={selectPreset}
            />
          )}
        </section>

        {/* Right 40% Inspector Panel */}
        <aside
          aria-label="Preset details and usage audit"
          className="lg:col-span-5 rounded-xl border border-slate-200 bg-white overflow-hidden"
        >
          {!selectedPreset ? (
            <div className="p-8">
              <EmptyState
                icon={<Settings2 className="h-5 w-5" />}
                title="Select a preset"
                description="Choose a transform preset from the catalog to inspect its configuration, audit policy usage, and propagate updates."
              />
            </div>
          ) : (
            <div className="flex flex-col">
              {/* Inspector Header */}
              <div className="border-b border-slate-200 p-5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-base font-semibold text-slate-900 truncate">
                        {selectedPreset.name}
                      </h3>
                      {selectedPreset.built_in ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                          <Lock className="h-3 w-3" aria-hidden="true" />
                          Built-in
                        </span>
                      ) : (
                        <span className="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-800">
                          Custom
                        </span>
                      )}
                    </div>
                    {selectedPreset.description && (
                      <p className="text-xs leading-relaxed text-slate-600">
                        {selectedPreset.description}
                      </p>
                    )}
                    {!selectedPreset.built_in && (
                      <p className="text-[11px] text-slate-500">
                        Updated {formatTimestamp(selectedPreset.updated_at)}
                      </p>
                    )}
                  </div>

                  {canAuthor && !selectedPreset.built_in && (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <OutlinedButton
                        type="button"
                        onClick={() => openEditModal(selectedPreset)}
                        size="sm"
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        Edit
                      </OutlinedButton>
                      <OutlinedButton
                        type="button"
                        onClick={() => {
                          setDeleteTarget(selectedPreset);
                          setDeleteError(null);
                        }}
                        size="sm"
                        className="text-rose-700 border-rose-200 hover:bg-rose-50"
                      >
                        <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                        Delete
                      </OutlinedButton>
                    </div>
                  )}
                </div>

                <LiveStatusRegion
                  tone="info"
                  testId="recent-edit-propagation-status"
                  message={
                    recentEditPresetId === selectedPreset.id &&
                    !detailUsageUnavailable &&
                    affectedPolicies.length > 0
                      ? 'Preset updated. Use the propagation bar below to roll this change into policy drafts for four-eyes approval.'
                      : null
                  }
                  className="mt-3 rounded-lg px-3 py-2 text-xs"
                />

                {selectedLegacyConsistentWith && (
                  <div
                    role="note"
                    data-testid="legacy-preset-consistent-with-banner"
                    className="mt-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
                  >
                    <TriangleExclamationPoint
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                      aria-hidden="true"
                    />
                    <p className="leading-snug">
                      This legacy preset stores table-scoped column binding{' '}
                      <code className="font-mono font-medium">{selectedLegacyConsistentWith}</code>.
                      Workspace presets cannot store column bindings; it is ignored when applied and
                      will be removed when you edit and save this preset.
                    </p>
                  </div>
                )}
              </div>

              {/* Configuration Card */}
              <div className="border-b border-slate-200 bg-slate-50/50 p-5">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-3">
                  Configuration
                </h4>
                <dl className="grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-2">
                  <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                    <dt className="text-[11px] font-medium text-slate-500">Action</dt>
                    <dd className="mt-0.5 font-medium text-slate-900">
                      {formatColumnActionLabel(selectedPreset.action)}
                    </dd>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                    <dt className="text-[11px] font-medium text-slate-500">Key reference</dt>
                    <dd className="mt-0.5 font-mono text-slate-900 truncate">
                      {selectedPreset.key_name ?? 'None'}
                    </dd>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 sm:col-span-2">
                    <dt className="text-[11px] font-medium text-slate-500">Params</dt>
                    <dd className="mt-0.5 font-mono text-slate-800 wrap-break-word">
                      {formatParamsSummary(selectedPreset.transform_params)}
                    </dd>
                  </div>
                </dl>
              </div>

              {/* Policy Usage Audit */}
              <div className="p-5 space-y-5">
                {selectedUsageDetailQuery.isLoading ? (
                  <LoadingStatus>Loading policy usage audit…</LoadingStatus>
                ) : selectedUsageDetailQuery.isError ? (
                  <QueryErrorBanner
                    tone="warning"
                    compact
                    title="Usage audit unavailable"
                    error={selectedUsageDetailQuery.error}
                    isRetrying={selectedUsageDetailQuery.isFetching}
                    onRetry={() => void selectedUsageDetailQuery.refetch()}
                  />
                ) : (
                  <>
                    {/* Baseline matches */}
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between">
                        <h4
                          id={baselineHeadingId}
                          className="text-xs font-semibold uppercase tracking-wider text-slate-600"
                        >
                          Baseline matches ({baselineOccurrences.length})
                        </h4>
                      </div>
                      {baselineOccurrences.length === 0 ? (
                        <p className="rounded-lg border border-dashed border-slate-200 px-3 py-2.5 text-xs text-slate-500">
                          No columns currently match this preset&apos;s exact baseline
                          configuration.
                        </p>
                      ) : (
                        <VirtualizedList
                          key={selectedPreset.id}
                          ariaLabelledBy={baselineHeadingId}
                          items={baselineOccurrences}
                          estimateSize={BASELINE_OCCURRENCE_ESTIMATE_PX}
                          measureElement={true}
                          overscan={INSPECTOR_LIST_OVERSCAN}
                          initialRect={OCCURRENCE_LIST_INITIAL_RECT}
                          getItemKey={(occ, index) =>
                            `${occ.policy_id}-${occ.schema}.${occ.table}-${occ.column}-${occ.row_rule_when ?? 'col'}-${index}`
                          }
                          className="max-h-80 rounded-lg border border-slate-200 bg-white"
                          itemClassName={(_occ, index) =>
                            `flex items-center justify-between gap-3 px-3 py-2.5 text-xs${
                              index < baselineOccurrences.length - 1
                                ? ' border-b border-slate-100'
                                : ''
                            }`
                          }
                          data-testid="preset-baseline-occurrences-list"
                          renderItem={(occ) => {
                            const tableKey = `${occ.schema}.${occ.table}`;
                            const href = serializeRoute({
                              screen: 'policies',
                              params: { policyId: occ.policy_id, table: tableKey },
                            });
                            return (
                              <>
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5">
                                    <span className="font-medium text-slate-900 truncate">
                                      {occ.policy_name}
                                    </span>
                                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                                      v{occ.policy_version} ·{' '}
                                      {formatPolicyStateLabel(occ.policy_version_state)}
                                    </span>
                                  </div>
                                  <div className="mt-0.5 font-mono text-[11px] text-slate-600 truncate">
                                    {tableKey}.{occ.column}
                                    {occ.row_rule_when ? ` (when ${occ.row_rule_when})` : ''}
                                  </div>
                                </div>
                                <a
                                  href={href}
                                  onClick={(e) => handleOpenOccurrence(e, occ)}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-50"
                                >
                                  Open
                                  <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                                </a>
                              </>
                            );
                          }}
                        />
                      )}
                    </div>

                    {/* Overrides */}
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between">
                        <h4
                          id={overridesHeadingId}
                          className="text-xs font-semibold uppercase tracking-wider text-slate-600"
                        >
                          Overrides ({overrideOccurrences.length})
                        </h4>
                      </div>
                      {overrideOccurrences.length === 0 ? (
                        <p className="rounded-lg border border-dashed border-slate-200 px-3 py-2.5 text-xs text-slate-500">
                          No columns have diverged from this preset&apos;s configuration.
                        </p>
                      ) : (
                        <VirtualizedList
                          key={selectedPreset.id}
                          ariaLabelledBy={overridesHeadingId}
                          items={overrideOccurrences}
                          estimateSize={OVERRIDE_OCCURRENCE_ESTIMATE_PX}
                          measureElement={true}
                          overscan={INSPECTOR_LIST_OVERSCAN}
                          initialRect={OCCURRENCE_LIST_INITIAL_RECT}
                          getItemKey={(occ, index) =>
                            `${occ.policy_id}-${occ.schema}.${occ.table}-${occ.column}-${occ.row_rule_when ?? 'col'}-${index}`
                          }
                          className="max-h-80 rounded-lg border border-amber-200 bg-amber-50/30"
                          itemClassName={(_occ, index) =>
                            `flex items-start justify-between gap-3 px-3 py-2.5 text-xs${
                              index < overrideOccurrences.length - 1
                                ? ' border-b border-amber-100'
                                : ''
                            }`
                          }
                          data-testid="preset-override-occurrences-list"
                          renderItem={(occ) => {
                            const tableKey = `${occ.schema}.${occ.table}`;
                            const href = serializeRoute({
                              screen: 'policies',
                              params: { policyId: occ.policy_id, table: tableKey },
                            });
                            return (
                              <>
                                <div className="min-w-0 space-y-0.5">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="font-medium text-slate-900 truncate">
                                      {occ.policy_name}
                                    </span>
                                    <span className="rounded-full border border-amber-200 bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-900">
                                      Custom params
                                    </span>
                                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                                      v{occ.policy_version}
                                    </span>
                                  </div>
                                  <div className="font-mono text-[11px] text-slate-700 truncate">
                                    {tableKey}.{occ.column}
                                    {occ.row_rule_when ? ` (when ${occ.row_rule_when})` : ''}
                                  </div>
                                  <div className="text-[11px] text-amber-900/90 wrap-break-word">
                                    <span className="font-medium">
                                      {formatColumnActionLabel(occ.action)}
                                    </span>
                                    <span className="font-mono">
                                      {occ.key_name ? ` · key=${occ.key_name}` : ''} ·{' '}
                                      {formatParamsSummary(occ.transform_params)}
                                    </span>
                                  </div>
                                </div>
                                <a
                                  href={href}
                                  onClick={(e) => handleOpenOccurrence(e, occ)}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-50"
                                >
                                  Open
                                  <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                                </a>
                              </>
                            );
                          }}
                        />
                      )}
                    </div>
                  </>
                )}
              </div>

              {/* Sticky Bottom Propagation Bar */}
              {canAuthor && !detailUsageUnavailable && affectedPolicies.length > 0 && (
                <div className="border-t border-slate-200 bg-slate-50/90 p-4 space-y-3">
                  <div className="space-y-1.5">
                    <div
                      id={targetPoliciesHeadingId}
                      className="text-xs font-semibold text-slate-800"
                    >
                      Target policies ({activeSelectedPolicyIds.length} of {affectedPolicies.length}
                      )
                    </div>
                    <VirtualizedList
                      key={selectedPreset.id}
                      ariaLabelledBy={targetPoliciesHeadingId}
                      items={affectedPolicies}
                      estimateSize={POLICY_CHECKLIST_ITEM_ESTIMATE_PX}
                      measureElement={true}
                      gap={6}
                      overscan={INSPECTOR_LIST_OVERSCAN}
                      initialRect={POLICY_LIST_INITIAL_RECT}
                      getItemKey={(pol) => pol.policyId}
                      className="max-h-48"
                      data-testid="preset-target-policies-list"
                      renderItem={(pol) => {
                        const checked = activeSelectedPolicyIdSet.has(pol.policyId);
                        return (
                          <label className="flex items-start gap-2 text-xs text-slate-700 cursor-pointer">
                            <Checkbox
                              checked={checked}
                              onChange={() => togglePolicySelection(pol.policyId)}
                              className="mt-0.5"
                            />
                            <span>
                              {pol.policyName} (v{pol.version} {formatPolicyStateLabel(pol.state)} ·{' '}
                              {pol.baselineCount} baseline, {pol.overrideCount} override)
                            </span>
                          </label>
                        );
                      }}
                    />
                  </div>

                  {selectedOverrideCount > 0 && (
                    <div className="border-t border-slate-200 pt-2.5">
                      <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                        <Checkbox
                          checked={includeOverrides}
                          onChange={(e) =>
                            setPropagationState({
                              presetId: selectedPresetIdKey,
                              selectedPolicyIds: activePropagation.selectedPolicyIds,
                              includeOverrides: e.target.checked,
                              result: propagateResult,
                              error: propagateError,
                            })
                          }
                        />
                        <span>
                          Include {selectedOverrideCount} overridden column
                          {selectedOverrideCount === 1 ? '' : 's'}
                        </span>
                      </label>
                    </div>
                  )}

                  {propagateError && (
                    <div
                      role="alert"
                      className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
                    >
                      {propagateError}
                    </div>
                  )}

                  {propagateResult && (
                    <div
                      role="region"
                      aria-label="Propagation results"
                      className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-xs text-emerald-950 space-y-1.5"
                    >
                      <div className="font-semibold flex items-center gap-1.5">
                        <CircleCheck
                          className="h-3.5 w-3.5 text-emerald-600 shrink-0"
                          aria-hidden="true"
                        />
                        {propagateResult.drafts_created + propagateResult.drafts_updated === 0
                          ? 'No policy drafts needed updates (all selected columns already match).'
                          : `Propagated to ${propagateResult.drafts_created + propagateResult.drafts_updated} policy draft${propagateResult.drafts_created + propagateResult.drafts_updated === 1 ? '' : 's'} (${propagateResult.total_columns_updated} column${propagateResult.total_columns_updated === 1 ? '' : 's'} updated).`}
                      </div>
                      {propagateResult.policies.length > 0 && (
                        <ul className="space-y-1 pt-0.5">
                          {propagateResult.policies.map((r) => (
                            <li
                              key={`${r.policy_id}-${r.version_id ?? 'skipped'}`}
                              className="flex items-center justify-between gap-2"
                            >
                              <span>
                                {r.policy_name}:{' '}
                                {r.outcome === 'created_draft'
                                  ? `Created draft v${r.version ?? ''}`
                                  : r.outcome === 'updated_draft'
                                    ? `Updated draft v${r.version ?? ''}`
                                    : 'No changes needed'}
                                {r.updated_columns > 0 ? ` (${r.updated_columns} updated)` : ''}
                              </span>
                              {r.outcome !== 'skipped' && (
                                <a
                                  href={serializeRoute({
                                    screen: 'policies',
                                    params: { policyId: r.policy_id },
                                  })}
                                  onClick={(e) => handleOpenDraftPolicy(e, r.policy_id)}
                                  className="inline-flex shrink-0 items-center gap-0.5 font-medium text-indigo-800 underline hover:text-indigo-950"
                                >
                                  Open draft
                                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                                </a>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <ActionButton
                      type="button"
                      disabled={activeSelectedPolicyIds.length === 0}
                      pending={propagatePreset.isPending}
                      pendingLabel="Propagating…"
                      preserveFocusWhenPending
                      icon={<Send className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                      onClick={() => void handlePropagate()}
                      className="w-full"
                    >
                      {`Propagate to ${activeSelectedPolicyIds.length} policy draft${activeSelectedPolicyIds.length === 1 ? '' : 's'}`}
                    </ActionButton>
                    <p className="text-center text-[11px] text-slate-500">
                      Creates draft versions for four-eyes approval
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}
        </aside>
      </div>

      {/* Create / Edit Preset Modal */}
      <ModalDialog
        open={editorMode !== null}
        onClose={() => setEditorMode(null)}
        labelledBy={editorTitleId}
        preventClose={editorPending}
        className="w-full max-w-xl rounded-xl border border-slate-200 bg-white shadow-xl"
        header={
          <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
            <h3 id={editorTitleId} className="text-base font-semibold text-slate-900">
              {editorMode === 'create' ? 'New Transform Preset' : 'Edit Transform Preset'}
            </h3>
            <button
              type="button"
              disabled={editorPending}
              aria-label="Close preset editor"
              onClick={() => setEditorMode(null)}
              className="rounded-md p-1 text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        }
        formProps={{
          noValidate: true,
          onSubmit: (e) => void handleSubmitEditor(e),
        }}
        bodyClassName="space-y-4 p-5"
        footer={
          <div className="flex items-center justify-end gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3">
            <OutlinedButton
              type="button"
              disabled={editorPending}
              onClick={() => setEditorMode(null)}
            >
              Cancel
            </OutlinedButton>
            <ActionButton
              type="submit"
              disabled={hasInvalidFindAndReplace || hasInvalidContinuous}
              pending={editorPending}
              pendingLabel="Saving…"
              preserveFocusWhenPending
            >
              {editorMode === 'create' ? 'Create preset' : 'Save changes'}
            </ActionButton>
          </div>
        }
      >
        <FormErrorSummary error={editorSubmitError} />

        <FormField id={nameFieldId} label="Preset name" error={editorNameError}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              value={draftName}
              onChange={(e) => {
                setDraftName(e.target.value);
                if (editorNameError) setEditorNameError(null);
              }}
              placeholder="e.g. Email Deterministic Token"
              maxLength={128}
              required
              className="w-full rounded-lg px-3 py-2 text-sm"
            />
          )}
        </FormField>

        <FormField id={descFieldId} label="Description">
          {(controlProps) => (
            <TextInput
              {...controlProps}
              value={draftDescription}
              onChange={(e) => setDraftDescription(e.target.value)}
              placeholder="Short governance note describing intended use"
              maxLength={512}
              className="w-full rounded-lg px-3 py-2 text-sm"
            />
          )}
        </FormField>

        <FormField
          id={actionFieldId}
          label="Transform action"
          hint="Leaf transform actions only; edit JSON, XML, HTML, CSV, regex, algebraic, cross-table sum, and template rules in Policy Editor."
        >
          {(controlProps) => (
            <Select
              {...controlProps}
              value={draftAction}
              disabled={isEditingNonLeaf}
              onChange={(e) => handleActionChange(e.target.value as ColumnAction)}
              className="w-full rounded-lg px-3 py-2 text-sm"
            >
              {modalActionOptions.map((action) => (
                <option key={action} value={action}>
                  {formatColumnActionLabel(action)}
                </option>
              ))}
            </Select>
          )}
        </FormField>

        {actionSupportsKeyName(draftAction, draftParams) && (
          <KeyReferenceField
            label="Logical key name (optional)"
            emptyOptionLabel="No default key (use policy/column key)"
            placeholder="e.g. patient-token-key"
            value={draftKeyName}
            tokenizationKeys={tokenizationKeys}
            canReadKeys={canReadKeys}
            keysQueryStatus={keysQueryStatus}
            editable={true}
            hint={
              draftParams?.consistent === true
                ? 'Preserved when Consistent mode is enabled'
                : undefined
            }
            onChange={setDraftKeyName}
          />
        )}

        <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5">
          <div className="text-xs font-semibold text-slate-700 mb-2">Transform parameters</div>
          {editingLegacyConsistentWith && (
            <div
              role="status"
              data-testid="legacy-preset-edit-warning"
              className="mb-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
            >
              <TriangleExclamationPoint
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                aria-hidden="true"
              />
              <p className="leading-snug">
                Legacy column binding{' '}
                <code className="font-mono font-medium">{editingLegacyConsistentWith}</code> is
                table-specific and will be removed automatically when you save this preset.
              </p>
            </div>
          )}
          {isEditingNonLeaf ? (
            <p className="text-xs leading-relaxed text-slate-600">
              {draftAction === 'algebraic' ||
              draftAction === 'cross_table_sum' ||
              draftAction === 'template'
                ? `Table-contextual transform rules (${formatColumnActionLabel(draftAction)}) must be edited in the Policy Editor drawer. Saving here updates preset metadata while preserving its existing rules.`
                : `Composite transform rules (${formatColumnActionLabel(draftAction)}) must be edited in the Policy Editor drawer. Saving here updates preset metadata while preserving its existing rules.`}
            </p>
          ) : (
            <LeafTransformParamsEditor
              action={draftAction}
              params={draftParams}
              editable={true}
              maxKeepLast={64}
              draftSourceKey={`${editorMode ?? 'closed'}:${editingPresetId ?? 'new'}:${draftAction}`}
              onChange={setDraftParams}
              onContinuousDraftErrorChange={setContinuousDraftError}
              flushRef={flushParamsRef}
              extraContinuousContent={
                <LinkGroupField
                  id={linkGroupFieldId}
                  datalistId={linkGroupDatalistId}
                  action="continuous"
                  value={linkGroupInputValue}
                  activeLinkGroup={draftParams?.link_group?.trim() || null}
                  existingLinkGroups={existingLinkGroups}
                  error={linkGroupError}
                  onChange={(raw) => {
                    const trimmed = raw.trim();
                    if (!trimmed) {
                      setInvalidLinkGroupDraft(null);
                      setDraftParams((prev) => ({ ...(prev ?? {}), link_group: undefined }));
                      return;
                    }
                    if (validateLinkGroupName(trimmed) === null) {
                      setInvalidLinkGroupDraft(null);
                      setDraftParams((prev) => ({ ...(prev ?? {}), link_group: trimmed }));
                    } else {
                      setInvalidLinkGroupDraft(raw);
                    }
                  }}
                  onClear={() => {
                    setInvalidLinkGroupDraft(null);
                    setDraftParams((prev) => ({ ...(prev ?? {}), link_group: undefined }));
                  }}
                />
              }
              extraFakeContent={
                <LinkGroupField
                  id={linkGroupFieldId}
                  datalistId={linkGroupDatalistId}
                  action="fake"
                  value={linkGroupInputValue}
                  activeLinkGroup={draftParams?.link_group?.trim() || null}
                  existingLinkGroups={existingLinkGroups}
                  error={linkGroupError}
                  onChange={(raw) => {
                    const trimmed = raw.trim();
                    if (!trimmed) {
                      setInvalidLinkGroupDraft(null);
                      setDraftParams((prev) => ({ ...(prev ?? {}), link_group: undefined }));
                      return;
                    }
                    if (validateLinkGroupName(trimmed) === null) {
                      setInvalidLinkGroupDraft(null);
                      setDraftParams((prev) => ({ ...(prev ?? {}), link_group: trimmed }));
                    } else {
                      setInvalidLinkGroupDraft(raw);
                    }
                  }}
                  onClear={() => {
                    setInvalidLinkGroupDraft(null);
                    setDraftParams((prev) => ({ ...(prev ?? {}), link_group: undefined }));
                  }}
                />
              }
            />
          )}
        </div>
      </ModalDialog>

      {/* Delete Confirmation Modal */}
      <ModalDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        labelledBy={deleteTitleId}
        returnFocusRef={searchInputRef}
        preventClose={deletePreset.isPending}
        className="w-full max-w-md rounded-xl border border-slate-200 bg-white shadow-xl"
      >
        <div className="p-5 space-y-4">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-rose-100 text-rose-700">
              <TriangleExclamationPoint className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="space-y-1">
              <h3 id={deleteTitleId} className="text-base font-semibold text-slate-900">
                Delete preset &ldquo;{deleteTarget?.name}&rdquo;?
              </h3>
              {usageQuery.isLoading ? (
                <div className="space-y-2">
                  <p className="text-sm text-amber-800">
                    Policy usage is currently unverified while the usage audit is loading. Existing
                    policy snapshots remain unaffected.
                  </p>
                  <LoadingStatus>Loading policy usage audit…</LoadingStatus>
                </div>
              ) : usageQuery.isError ? (
                <div className="space-y-2">
                  <p className="text-sm text-amber-800">
                    Policy usage is unverified because the usage audit failed to load. Deleting now
                    proceeds without reference counts; existing policy snapshots remain unaffected.
                  </p>
                  <QueryErrorBanner
                    tone="warning"
                    compact
                    title="Policy usage audit unavailable"
                    error={usageQuery.error}
                    isRetrying={usageQuery.isFetching}
                    onRetry={() => void usageQuery.refetch()}
                  />
                </div>
              ) : (
                <p className="text-sm text-slate-600">
                  {deleteOccurrenceCount > 0 ? (
                    <>
                      This preset is currently referenced by{' '}
                      <strong>
                        {deleteOccurrenceCount} column{deleteOccurrenceCount === 1 ? '' : 's'}
                      </strong>{' '}
                      across{' '}
                      <strong>
                        {deletePolicyCount} polic{deletePolicyCount === 1 ? 'y' : 'ies'}
                      </strong>
                      . Existing policy versions keep their snapshotted transform configuration
                      intact and will not be modified.
                    </>
                  ) : (
                    'This custom preset is not currently referenced by any active policy. Existing policy snapshots remain unaffected.'
                  )}
                </p>
              )}
            </div>
          </div>

          <FormErrorSummary error={deleteError} />

          <div className="flex items-center justify-end gap-2 pt-2">
            <OutlinedButton
              type="button"
              disabled={deletePreset.isPending}
              onClick={() => setDeleteTarget(null)}
            >
              Cancel
            </OutlinedButton>
            <ActionButton
              tone="danger"
              type="button"
              pending={deletePreset.isPending}
              pendingLabel="Deleting…"
              preserveFocusWhenPending
              onClick={() => void handleConfirmDelete()}
              size="lg"
            >
              Delete preset
            </ActionButton>
          </div>
        </div>
      </ModalDialog>

      {/* Import JSON Modal */}
      <ModalDialog
        open={importOpen}
        onClose={closeImportModal}
        labelledBy={importTitleId}
        preventClose={importPresets.isPending}
        className="w-full max-w-xl rounded-xl border border-slate-200 bg-white shadow-xl"
        header={
          <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
            <div className="flex items-center gap-2">
              <FileBraces className="h-5 w-5 text-indigo-700" aria-hidden="true" />
              <h3 id={importTitleId} className="text-base font-semibold text-slate-900">
                Import Transform Presets (JSON)
              </h3>
            </div>
            <button
              type="button"
              disabled={importPresets.isPending}
              aria-label="Close import dialog"
              onClick={closeImportModal}
              className="rounded-md p-1 text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        }
        formProps={{
          noValidate: true,
          onSubmit: (e) => void handleRunImport(e),
        }}
        bodyClassName="space-y-4 p-5"
        footer={
          <div className="flex items-center justify-end gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3">
            <OutlinedButton
              type="button"
              disabled={importPresets.isPending}
              onClick={closeImportModal}
            >
              Close
            </OutlinedButton>
            <ActionButton
              type="submit"
              disabled={Boolean(parsedImport.error) || parsedImport.presets.length === 0}
              pending={importPresets.isPending}
              pendingLabel="Importing…"
              preserveFocusWhenPending
            >
              Import presets
            </ActionButton>
          </div>
        }
      >
        <p className="text-xs text-slate-600">
          Upload or paste a JSON bundle exported from Unbak. Raw key material is never exported or
          accepted; only logical <code className="font-mono">key_name</code> references are
          imported.
        </p>

        <div className="flex items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            tabIndex={-1}
            aria-hidden="true"
            onChange={handleFileUpload}
            className="sr-only"
          />
          <OutlinedButton type="button" onClick={() => fileInputRef.current?.click()}>
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            Choose JSON file
          </OutlinedButton>
        </div>

        <FormField
          id={importTextareaId}
          label="Preset bundle JSON"
          error={parsedImport.error}
          errorLive="polite"
        >
          {(controlProps) => (
            <TextArea
              {...controlProps}
              rows={7}
              value={importJsonText}
              onChange={(e) => {
                setImportJsonText(e.target.value);
                setImportResult(null);
                setImportError(null);
              }}
              placeholder='{"schema_version": 1, "presets": [{"name": "Email Token", "action": "tokenize", "key_name": "pii-key"}]}'
              className="w-full rounded-lg px-3 py-2 font-mono text-xs"
            />
          )}
        </FormField>

        {!parsedImport.error && parsedImport.presets.length > 0 && (
          <div
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700"
          >
            Detected <strong>{parsedImport.presets.length}</strong> preset
            {parsedImport.presets.length === 1 ? '' : 's'}
            {importCollisions > 0 ? (
              <>
                {' '}
                ·{' '}
                <span className="font-medium text-amber-800">
                  {importCollisions} name collision{importCollisions === 1 ? '' : 's'} with existing
                  presets
                </span>
              </>
            ) : (
              ' · no name collisions'
            )}
          </div>
        )}

        <FormField id={conflictModeId} label="On name collision">
          {(controlProps) => (
            <Select
              {...controlProps}
              value={importConflictMode}
              onChange={(e) => setImportConflictMode(e.target.value as PresetImportConflictMode)}
              className="w-full rounded-lg px-3 py-2 text-sm"
            >
              <option value="skip">Skip colliding presets</option>
              <option value="rename">Auto-rename colliding presets (e.g. Name (2))</option>
            </Select>
          )}
        </FormField>

        <FormErrorSummary error={importError} />

        {importResult && (
          <div
            role="status"
            className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs space-y-2"
          >
            <div className="font-semibold text-slate-900">
              Import summary: {importResult.created_count} created · {importResult.renamed_count}{' '}
              renamed · {importResult.skipped_count} skipped · {importResult.error_count} failed
            </div>
            <ul className="space-y-1">
              {importResult.results.map((item) => (
                <li
                  key={`${item.index}-${item.original_name}`}
                  className="flex items-start justify-between gap-2"
                >
                  <span className="font-medium text-slate-800">
                    {item.final_name ?? (item.original_name || `Item #${item.index + 1}`)}
                  </span>
                  <span
                    className={
                      item.status === 'error'
                        ? 'text-rose-700'
                        : item.status === 'skipped'
                          ? 'text-amber-800'
                          : 'text-emerald-700'
                    }
                  >
                    {item.status}
                    {item.error ? ` — ${item.error}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </ModalDialog>
    </div>
  );
}
