import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { LoaderCircle, RefreshCw, Search, TriangleExclamationPoint } from 'lucide-react';
import { errorMessage } from '../api/client';
import { useResetSystemSetting, useSystemSettings, useUpdateSystemSetting } from '../api/hooks';
import type {
  RuntimeEnvironmentSettingCategory,
  RuntimeEnvironmentSettingEntry,
  RuntimeEnvironmentSettingReloadMode,
  RuntimeEnvironmentSettingSource,
} from '../api/types';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import type { RegisterDirtyGuard, RequestNavigation } from '../lib/dirtyGuard';
import { restoreFocusOrFallback } from '../lib/useDismissFocusRestore';
import {
  ActionButton,
  FieldError,
  focusFieldById,
  OutlinedButton,
  Select,
  SoftDisabledButton,
  Switch,
  TextInput,
} from './FormControls';
import { LoadingStatus } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';
import { PermissionGateNotice } from './PermissionGateNotice';
import { PermissionNotice } from './PermissionNotice';
import { QueryErrorBanner } from './QueryErrorBanner';
import { ScrollableRegion } from './ScrollableRegion';

const SEARCH_ANNOUNCE_DEBOUNCE_MS = 250;

type PendingFocusRequest =
  { kind: 'editor'; key: string } | { kind: 'edit-button'; key: string; fallbackRowIndex?: number };

const CATEGORY_OPTIONS: readonly {
  value: RuntimeEnvironmentSettingCategory | 'all';
  label: string;
}[] = [
  { value: 'all', label: 'All categories' },
  { value: 'network', label: 'Network & Probes' },
  { value: 'security', label: 'Security & CORS' },
  { value: 'audit', label: 'Audit & Export' },
];

function stringifySettingValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) {
    return value.map((item) => String(item)).join(', ');
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
}

function formatByteHint(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const bytes = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes >= 1024 * 1024) {
    const mib = bytes / (1024 * 1024);
    const label = Number.isInteger(mib) ? String(mib) : mib.toFixed(1);
    return `(${label} MiB)`;
  }
  if (bytes >= 1024) {
    const kib = bytes / 1024;
    const label = Number.isInteger(kib) ? String(kib) : kib.toFixed(1);
    return `(${label} KiB)`;
  }
  return `(${bytes} B)`;
}

function sourceBadgeMeta(source: RuntimeEnvironmentSettingSource): {
  label: string;
  className: string;
} {
  switch (source) {
    case 'override':
      return {
        label: 'Override',
        className: 'bg-amber-50 text-amber-800 border-amber-200',
      };
    case 'startup':
      return {
        label: 'Startup',
        className: 'bg-slate-100 text-slate-700 border-slate-200',
      };
    case 'default':
    default:
      return {
        label: 'Default',
        className: 'bg-slate-100 text-slate-700 border-slate-200',
      };
  }
}

function reloadBadgeMeta(reloadMode: RuntimeEnvironmentSettingReloadMode): {
  label: string;
  className: string;
} {
  if (reloadMode === 'live') {
    return {
      label: 'Live',
      className: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    };
  }
  return {
    label: 'Restart-only',
    className: 'bg-slate-100 text-slate-600 border-slate-200',
  };
}

function formatDurationSecondsHint(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const seconds = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(seconds) || !Number.isInteger(seconds) || seconds < 60) return null;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remSecs = seconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (remSecs > 0) parts.push(`${remSecs}s`);
  return parts.join(' ');
}

function formatDurationHoursHint(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const hours = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(hours) || !Number.isInteger(hours) || hours < 24 || hours % 24 !== 0) {
    return null;
  }
  return `${hours / 24}d`;
}

function formatInlineEditHint(entry: RuntimeEnvironmentSettingEntry, draft: string): string | null {
  if (entry.value_type !== 'integer') return null;
  const trimmed = draft.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (entry.key === 'session_inactivity_timeout_secs' && parsed === 0) {
    return 'Disabled';
  }
  if (entry.unit === 'seconds') {
    return formatDurationSecondsHint(parsed);
  }
  if (entry.unit === 'hours') {
    return formatDurationHoursHint(parsed);
  }
  return null;
}

function formatEffectiveValue(entry: RuntimeEnvironmentSettingEntry): {
  primary: string;
  hint: string | null;
  isUnset: boolean;
} {
  const value = entry.effective_value;
  if (
    value === null ||
    value === undefined ||
    value === '' ||
    (Array.isArray(value) && value.length === 0)
  ) {
    return { primary: 'Unset', hint: null, isUnset: true };
  }
  const text = stringifySettingValue(value);
  if (entry.key === 'session_inactivity_timeout_secs' && Number(value) === 0) {
    return { primary: 'Disabled', hint: null, isUnset: false };
  }
  if (entry.unit === 'seconds') {
    const durationHint = formatDurationSecondsHint(value);
    return {
      primary: `${text}s`,
      hint: durationHint ? `(${durationHint})` : null,
      isUnset: false,
    };
  }
  if (entry.unit === 'hours') {
    const durationHint = formatDurationHoursHint(value);
    return {
      primary: `${text}h`,
      hint: durationHint ? `(${durationHint})` : null,
      isUnset: false,
    };
  }
  if (entry.unit === 'bytes') {
    return {
      primary: text,
      hint: formatByteHint(value),
      isUnset: false,
    };
  }
  return { primary: text, hint: null, isUnset: false };
}

function getInitialDraftValue(entry: RuntimeEnvironmentSettingEntry): string {
  if (entry.effective_value === null || entry.effective_value === undefined) {
    return entry.value_type === 'boolean' ? 'false' : '';
  }
  return stringifySettingValue(entry.effective_value);
}

export interface EnvironmentSettingsPanelProps {
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
}

export function EnvironmentSettingsPanel({
  onRegisterDirtyGuard,
  onRequestNavigation,
}: EnvironmentSettingsPanelProps = {}) {
  const { hasPermission, isPlatformAdmin, user } = useSession();
  const announce = useLiveAnnounce();
  const canManageSettings = isPlatformAdmin && hasPermission('system:settings_manage');

  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<RuntimeEnvironmentSettingCategory | 'all'>(
    'all',
  );
  const [overridesOnly, setOverridesOnly] = useState(false);

  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftValue, setDraftValue] = useState('');
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [resettingKeys, setResettingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [loopbackConfirmOpen, setLoopbackConfirmOpen] = useState(false);
  const [focusTick, setFocusTick] = useState(0);

  const idPrefix = useId();
  const overridesSwitchId = useId();
  const overridesSwitchLabelId = useId();
  const loopbackModalTitleId = useId();
  const loopbackModalDescId = useId();
  const overridesSwitchRef = useRef<HTMLButtonElement | null>(null);
  const loopbackCancelRef = useRef<HTMLButtonElement | null>(null);
  const loopbackRestoreFocusRef = useRef(true);
  const pendingFocusRef = useRef<PendingFocusRequest | null>(null);
  const resettingKeysRef = useRef<Set<string>>(new Set());
  const savingKeyRef = useRef<string | null>(null);
  const editingKeyRef = useRef<string | null>(null);

  const getEditButtonId = useCallback((key: string) => `${idPrefix}-edit-${key}`, [idPrefix]);
  const getEditorFieldId = useCallback((key: string) => `${idPrefix}-editor-${key}`, [idPrefix]);
  const getErrorFieldId = useCallback((key: string) => `${idPrefix}-error-${key}`, [idPrefix]);

  const queueFocus = useCallback((request: PendingFocusRequest) => {
    pendingFocusRef.current = request;
    setFocusTick((prev) => prev + 1);
  }, []);

  const settingsQuery = useSystemSettings({ enabled: isPlatformAdmin });
  const updateMutation = useUpdateSystemSetting();
  const resetMutation = useResetSystemSetting();

  const settings = useMemo(() => settingsQuery.data?.settings ?? [], [settingsQuery.data]);

  const filteredSettings = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return settings.filter((entry) => {
      if (categoryFilter !== 'all' && entry.category !== categoryFilter) {
        return false;
      }
      if (overridesOnly && entry.source !== 'override') {
        return false;
      }
      if (!needle) return true;
      return (
        entry.key.toLowerCase().includes(needle) ||
        entry.description.toLowerCase().includes(needle) ||
        stringifySettingValue(entry.effective_value).toLowerCase().includes(needle)
      );
    });
  }, [settings, categoryFilter, overridesOnly, searchQuery]);

  const prevFilterRef = useRef({ searchQuery, categoryFilter, overridesOnly });

  useEffect(() => {
    const searchChanged = prevFilterRef.current.searchQuery !== searchQuery;
    const categoryChanged = prevFilterRef.current.categoryFilter !== categoryFilter;
    const overridesChanged = prevFilterRef.current.overridesOnly !== overridesOnly;

    if (!searchChanged && !categoryChanged && !overridesChanged) {
      return undefined;
    }

    prevFilterRef.current = { searchQuery, categoryFilter, overridesOnly };

    if (settingsQuery.isLoading || settings.length === 0) {
      return undefined;
    }

    const hasActiveFilter =
      searchQuery.trim().length > 0 || categoryFilter !== 'all' || overridesOnly;
    const message =
      filteredSettings.length === 0
        ? overridesOnly
          ? 'No runtime setting overrides match your current filters.'
          : 'No runtime settings match your current filters.'
        : hasActiveFilter
          ? `Showing ${filteredSettings.length} of ${settings.length} runtime settings.`
          : `Showing all ${settings.length} runtime settings.`;

    if (searchChanged && !categoryChanged && !overridesChanged) {
      const timer = window.setTimeout(() => {
        announce(message);
      }, SEARCH_ANNOUNCE_DEBOUNCE_MS);
      return () => {
        window.clearTimeout(timer);
      };
    }

    announce(message);
    return undefined;
  }, [
    announce,
    categoryFilter,
    filteredSettings.length,
    overridesOnly,
    searchQuery,
    settings.length,
    settingsQuery.isLoading,
  ]);

  useLayoutEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    pendingFocusRef.current = null;

    if (pending.kind === 'editor') {
      focusFieldById(getEditorFieldId(pending.key));
      return;
    }

    if (focusFieldById(getEditButtonId(pending.key))) {
      return;
    }

    if (pending.fallbackRowIndex !== undefined) {
      for (let i = pending.fallbackRowIndex; i < filteredSettings.length; i += 1) {
        const candidate = filteredSettings[i];
        if (candidate && focusFieldById(getEditButtonId(candidate.key))) {
          return;
        }
      }
      for (
        let i = Math.min(pending.fallbackRowIndex - 1, filteredSettings.length - 1);
        i >= 0;
        i -= 1
      ) {
        const candidate = filteredSettings[i];
        if (candidate && focusFieldById(getEditButtonId(candidate.key))) {
          return;
        }
      }
    }

    restoreFocusOrFallback(overridesSwitchRef);
  }, [filteredSettings, focusTick, getEditButtonId, getEditorFieldId]);

  const editingEntry = useMemo(
    () => (editingKey ? (settings.find((item) => item.key === editingKey) ?? null) : null),
    [editingKey, settings],
  );

  const isEditingDirty =
    editingEntry !== null && draftValue.trim() !== getInitialDraftValue(editingEntry).trim();

  const isEditingRowResetting = editingEntry !== null && resettingKeys.has(editingEntry.key);

  const requiresLoopbackConfirmation =
    editingEntry !== null &&
    editingEntry.key === 'probe_allow_loopback' &&
    draftValue.trim().toLowerCase() === 'true' &&
    editingEntry.effective_value !== true;

  const openRowEditor = (entry: RuntimeEnvironmentSettingEntry) => {
    setEditingKey(entry.key);
    setDraftValue(getInitialDraftValue(entry));
    setInlineError(null);
    setActionError(null);
    setLoopbackConfirmOpen(false);
    queueFocus({ kind: 'editor', key: entry.key });
  };

  const startEditing = (entry: RuntimeEnvironmentSettingEntry) => {
    if (!canManageSettings || entry.reload_mode !== 'live') return;
    if (editingKey === entry.key) return;
    if (resettingKeysRef.current.has(entry.key) || savingKeyRef.current !== null) return;
    if (isEditingDirty && onRequestNavigation) {
      onRequestNavigation(() => openRowEditor(entry));
      return;
    }
    openRowEditor(entry);
  };

  const clearEditingState = () => {
    setEditingKey(null);
    setDraftValue('');
    setInlineError(null);
    setLoopbackConfirmOpen(false);
  };

  const cancelEditing = () => {
    const keyToRestore = editingKey;
    clearEditingState();
    if (keyToRestore) {
      queueFocus({ kind: 'edit-button', key: keyToRestore });
    }
  };

  const commitSave = async (
    entry: RuntimeEnvironmentSettingEntry,
    valueToSave: string,
    options?: { rethrow?: boolean; restoreFocus?: boolean },
  ) => {
    const shouldRethrow = options?.rethrow ?? false;
    const shouldRestoreFocus = options?.restoreFocus ?? true;
    if (savingKeyRef.current !== null || resettingKeysRef.current.has(entry.key)) {
      if (shouldRethrow) {
        throw new Error(`Wait for ${entry.key} to finish updating before saving.`);
      }
      return;
    }
    if (
      shouldRethrow &&
      entry.key === 'probe_allow_loopback' &&
      valueToSave.trim().toLowerCase() === 'true' &&
      entry.effective_value !== true
    ) {
      throw new Error(
        'Enabling probe_allow_loopback requires confirming the dev-only security dialog before saving.',
      );
    }
    setInlineError(null);
    setActionError(null);
    const currentRowIndex = filteredSettings.findIndex((item) => item.key === entry.key);
    let payloadValue: unknown;
    const trimmed = valueToSave.trim();
    const isClearingPublicUrl =
      entry.value_type !== 'boolean' &&
      entry.value_type !== 'integer' &&
      trimmed === '' &&
      entry.key === 'public_url';
    if (entry.value_type === 'boolean') {
      payloadValue = trimmed.toLowerCase() === 'true';
    } else if (entry.value_type === 'integer') {
      const parsed = Number(trimmed);
      payloadValue = trimmed !== '' && Number.isInteger(parsed) ? parsed : trimmed;
    } else if (!isClearingPublicUrl) {
      payloadValue = trimmed;
    }

    savingKeyRef.current = entry.key;
    setSavingKey(entry.key);
    try {
      if (isClearingPublicUrl) {
        await resetMutation.mutateAsync(entry.key);
      } else {
        await updateMutation.mutateAsync({
          key: entry.key,
          body: { value: payloadValue },
        });
      }
      loopbackRestoreFocusRef.current = false;
      const shouldRestoreSavedFocus =
        editingKeyRef.current === null || editingKeyRef.current === entry.key;
      if (editingKeyRef.current === entry.key) {
        clearEditingState();
      }
      if (shouldRestoreFocus && shouldRestoreSavedFocus) {
        queueFocus({
          kind: 'edit-button',
          key: entry.key,
          fallbackRowIndex: currentRowIndex >= 0 ? currentRowIndex : 0,
        });
      }
      announce(isClearingPublicUrl ? `Cleared ${entry.key}.` : `Updated ${entry.key}.`);
    } catch (err) {
      setInlineError(errorMessage(err));
      loopbackRestoreFocusRef.current = false;
      setLoopbackConfirmOpen(false);
      if (shouldRethrow) {
        throw err;
      }
      if (shouldRestoreFocus) {
        queueFocus({ kind: 'editor', key: entry.key });
      }
    } finally {
      savingKeyRef.current = null;
      setSavingKey(null);
    }
  };

  const handleSaveClick = (entry: RuntimeEnvironmentSettingEntry) => {
    if (savingKeyRef.current !== null || resettingKeysRef.current.has(entry.key)) return;
    if (
      entry.key === 'probe_allow_loopback' &&
      draftValue.trim().toLowerCase() === 'true' &&
      entry.effective_value !== true
    ) {
      loopbackRestoreFocusRef.current = true;
      setLoopbackConfirmOpen(true);
      return;
    }
    void commitSave(entry, draftValue);
  };

  const handleResetClick = async (entry: RuntimeEnvironmentSettingEntry) => {
    if (!canManageSettings || entry.reload_mode !== 'live') return;
    if (resettingKeysRef.current.has(entry.key) || savingKeyRef.current === entry.key) return;
    const currentRowIndex = filteredSettings.findIndex((item) => item.key === entry.key);
    setActionError(null);
    if (editingKeyRef.current === entry.key) {
      setInlineError(null);
    }
    resettingKeysRef.current.add(entry.key);
    setResettingKeys((prev) => {
      const next = new Set(prev);
      next.add(entry.key);
      return next;
    });
    try {
      await resetMutation.mutateAsync(entry.key);
      const shouldRestoreFocus =
        editingKeyRef.current === null || editingKeyRef.current === entry.key;
      if (editingKeyRef.current === entry.key) {
        clearEditingState();
      }
      if (shouldRestoreFocus) {
        queueFocus({
          kind: 'edit-button',
          key: entry.key,
          fallbackRowIndex: currentRowIndex >= 0 ? currentRowIndex : 0,
        });
      }
      announce(`Reset ${entry.key} to its startup or default value.`);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      resettingKeysRef.current.delete(entry.key);
      setResettingKeys((prev) => {
        if (!prev.has(entry.key)) return prev;
        const next = new Set(prev);
        next.delete(entry.key);
        return next;
      });
    }
  };

  const discardFromGuardRef = useRef<() => void>(clearEditingState);
  const saveFromGuardRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    editingKeyRef.current = editingKey;
    discardFromGuardRef.current = clearEditingState;
    saveFromGuardRef.current = async () => {
      if (!editingEntry) return;
      await commitSave(editingEntry, draftValue, { rethrow: true, restoreFocus: false });
    };
  });

  const canSaveFromGuard = !requiresLoopbackConfirmation && !isEditingRowResetting;
  const saveDisabledReason = requiresLoopbackConfirmation
    ? 'Enabling probe_allow_loopback requires confirming the dev-only security dialog before saving.'
    : isEditingRowResetting && editingEntry
      ? `Wait for ${editingEntry.key} to finish resetting before saving.`
      : undefined;

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!isEditingDirty || !editingEntry) {
      onRegisterDirtyGuard(null);
      return;
    }
    onRegisterDirtyGuard({
      title: 'Unsaved environment setting changes',
      description: (
        <>
          You have unsaved changes to{' '}
          <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded border border-slate-200 text-slate-900">
            {editingEntry.key}
          </code>
          . Save or discard them before leaving Environment Settings.
        </>
      ),
      discardLabel: 'Discard changes',
      saveLabel: 'Save & continue',
      canSave: canSaveFromGuard,
      saveDisabledReason,
      discard: () => discardFromGuardRef.current(),
      save: () => saveFromGuardRef.current(),
    });
    return () => onRegisterDirtyGuard(null);
  }, [canSaveFromGuard, editingEntry, isEditingDirty, onRegisterDirtyGuard, saveDisabledReason]);

  const handleEditKeyDown = (
    event: KeyboardEvent<HTMLInputElement | HTMLSelectElement>,
    entry: RuntimeEnvironmentSettingEntry,
    isSavingThis: boolean,
  ) => {
    if (isSavingThis) {
      if (
        event.key === 'Enter' ||
        event.key === 'Escape' ||
        event.key === ' ' ||
        event.key === 'ArrowUp' ||
        event.key === 'ArrowDown'
      ) {
        event.preventDefault();
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      handleSaveClick(entry);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelEditing();
    }
  };

  const isInitialLoadError = settingsQuery.isError && settings.length === 0;
  const isSavingLoopback = savingKey === 'probe_allow_loopback';

  if (!isPlatformAdmin) {
    return (
      <PermissionGateNotice
        title="Platform administrator access required"
        actionDescription="Viewing and managing runtime environment settings"
        platformAdminScopeMessage="Viewing and managing instance-wide runtime environment settings requires a platform administrator account. Workspace-scoped permissions apply only to the active workspace and are not sufficient (enforced server-side)."
        requiredPermissions={['system:settings_manage']}
        username={user?.username ?? ''}
        effectivePermissions={user?.permissions ?? []}
      />
    );
  }

  return (
    <div className="space-y-4">
      {!canManageSettings && (
        <PermissionNotice title="Read-only environment settings" badge="View only">
          Editing or resetting live runtime settings requires the{' '}
          <code className="font-mono text-xs bg-white/80 text-indigo-950 px-1.5 py-0.5 rounded border border-indigo-200">
            system:settings_manage
          </code>{' '}
          permission (enforced server-side).
        </PermissionNotice>
      )}

      {settingsQuery.isError && (
        <QueryErrorBanner
          error={settingsQuery.error}
          title="Unable to load runtime environment settings."
          fallback="Could not load the runtime environment settings catalog."
          onRetry={() => void settingsQuery.refetch()}
          isRetrying={settingsQuery.isFetching}
        />
      )}

      {actionError && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs sm:text-sm text-rose-800"
        >
          {actionError}
        </div>
      )}

      {!isInitialLoadError && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3 flex-1 min-w-0">
              <div className="relative flex-1 min-w-[220px] max-w-sm">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400"
                  aria-hidden="true"
                />
                <TextInput
                  type="search"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder="Filter settings by key or description..."
                  aria-label="Filter settings by key or description"
                  className="pl-9 w-full"
                />
              </div>

              <Select
                value={categoryFilter}
                onChange={(event) =>
                  setCategoryFilter(event.target.value as RuntimeEnvironmentSettingCategory | 'all')
                }
                aria-label="Filter settings by category"
                className="w-44"
              >
                {CATEGORY_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </Select>

              <div className="inline-flex items-center gap-2.5 pl-1">
                <Switch
                  ref={overridesSwitchRef}
                  id={overridesSwitchId}
                  checked={overridesOnly}
                  size="sm"
                  aria-labelledby={overridesSwitchLabelId}
                  onClick={() => setOverridesOnly((prev) => !prev)}
                />
                <label
                  id={overridesSwitchLabelId}
                  htmlFor={overridesSwitchId}
                  className="text-xs sm:text-sm font-medium text-slate-700 select-none cursor-pointer"
                >
                  Overrides only
                </label>
              </div>
            </div>

            <OutlinedButton
              size="sm"
              onClick={() => void settingsQuery.refetch()}
              pending={settingsQuery.isFetching}
              aria-label="Refresh environment settings"
              pendingAriaLabel="Refreshing environment settings"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${settingsQuery.isFetching ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              Refresh
            </OutlinedButton>
          </div>

          <LoadingStatus
            active={settingsQuery.isLoading}
            className="rounded-xl border border-slate-200 bg-white p-8 text-sm text-slate-600"
          >
            Loading runtime environment settings...
          </LoadingStatus>
          {!settingsQuery.isLoading && (
            <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
              <ScrollableRegion axis="x" ariaLabel="Runtime environment settings table">
                <table
                  aria-label="Runtime environment settings"
                  className="w-full min-w-[760px] border-collapse text-left"
                >
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70">
                      <th
                        scope="col"
                        className="px-4 py-3 text-xs font-semibold text-slate-600 w-[30%]"
                      >
                        Setting
                      </th>
                      <th
                        scope="col"
                        className="px-4 py-3 text-xs font-semibold text-slate-600 w-[30%]"
                      >
                        Effective Value
                      </th>
                      <th
                        scope="col"
                        className="px-4 py-3 text-xs font-semibold text-slate-600 w-[13%]"
                      >
                        Source
                      </th>
                      <th
                        scope="col"
                        className="px-4 py-3 text-xs font-semibold text-slate-600 w-[13%]"
                      >
                        Reload
                      </th>
                      <th
                        scope="col"
                        className="px-4 py-3 text-xs font-semibold text-slate-600 text-right w-[14%]"
                      >
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {filteredSettings.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="px-4 py-10 text-center text-sm text-slate-500">
                          {overridesOnly
                            ? 'No runtime setting overrides match your current filters.'
                            : 'No runtime settings match your current filters.'}
                        </td>
                      </tr>
                    ) : (
                      filteredSettings.map((entry) => {
                        const isEditing = editingKey === entry.key;
                        const sourceBadge = sourceBadgeMeta(entry.source);
                        const reloadBadge = reloadBadgeMeta(entry.reload_mode);
                        const formattedValue = formatEffectiveValue(entry);
                        const isSavingThis = isEditing && savingKey === entry.key;
                        const isResettingThis = resettingKeys.has(entry.key);
                        const isRowMutating = isSavingThis || isResettingThis;
                        const editButtonId = getEditButtonId(entry.key);
                        const editorFieldId = getEditorFieldId(entry.key);
                        const errorFieldId = getErrorFieldId(entry.key);

                        return (
                          <tr
                            key={entry.key}
                            data-testid={`setting-row-${entry.key}`}
                            className={
                              isEditing
                                ? 'bg-indigo-50/35 transition-colors'
                                : 'hover:bg-slate-50/60 transition-colors'
                            }
                          >
                            <td className="px-4 py-3.5 align-middle">
                              <div className="font-mono text-sm font-medium text-slate-900">
                                {entry.key}
                              </div>
                              {entry.description && (
                                <p className="mt-1 text-xs text-slate-600 leading-snug">
                                  {entry.description}
                                </p>
                              )}
                              {entry.dev_only && (
                                <div className="mt-0.5 text-xs text-slate-500">Dev-only</div>
                              )}
                            </td>

                            <td className="px-4 py-3.5 align-middle">
                              {isEditing ? (
                                <div className="space-y-1.5">
                                  {entry.value_type === 'boolean' ? (
                                    <Select
                                      id={editorFieldId}
                                      value={draftValue}
                                      onChange={(event) => {
                                        if (isSavingThis) return;
                                        setDraftValue(event.target.value);
                                        setInlineError(null);
                                      }}
                                      onKeyDown={(event) =>
                                        handleEditKeyDown(event, entry, isSavingThis)
                                      }
                                      onMouseDown={(event) => {
                                        if (isSavingThis) event.preventDefault();
                                      }}
                                      aria-label={`Edit ${entry.key}`}
                                      invalid={Boolean(inlineError)}
                                      aria-describedby={inlineError ? errorFieldId : undefined}
                                      aria-disabled={isSavingThis || undefined}
                                      className="font-mono text-sm w-full max-w-[260px] aria-disabled:bg-slate-100 aria-disabled:text-slate-500 aria-disabled:cursor-not-allowed"
                                    >
                                      <option value="false">false</option>
                                      <option value="true">true</option>
                                    </Select>
                                  ) : (
                                    <div className="flex items-center gap-2">
                                      <TextInput
                                        id={editorFieldId}
                                        type={entry.value_type === 'integer' ? 'number' : 'text'}
                                        inputMode={
                                          entry.value_type === 'integer' ? 'numeric' : undefined
                                        }
                                        value={draftValue}
                                        onChange={(event) => {
                                          if (isSavingThis) return;
                                          setDraftValue(event.target.value);
                                          setInlineError(null);
                                        }}
                                        onKeyDown={(event) =>
                                          handleEditKeyDown(event, entry, isSavingThis)
                                        }
                                        aria-label={`Edit ${entry.key}`}
                                        invalid={Boolean(inlineError)}
                                        aria-describedby={inlineError ? errorFieldId : undefined}
                                        placeholder={
                                          entry.key === 'public_url'
                                            ? 'https://console.example.com'
                                            : undefined
                                        }
                                        readOnly={isSavingThis}
                                        aria-disabled={isSavingThis || undefined}
                                        className="font-mono text-sm w-full max-w-[280px] aria-disabled:bg-slate-100 aria-disabled:text-slate-500 aria-disabled:cursor-not-allowed"
                                      />
                                      {formatInlineEditHint(entry, draftValue) && (
                                        <span className="font-sans text-xs text-slate-500 whitespace-nowrap">
                                          {formatInlineEditHint(entry, draftValue)}
                                        </span>
                                      )}
                                    </div>
                                  )}
                                  <FieldError id={errorFieldId} error={inlineError} />
                                </div>
                              ) : (
                                <div className="flex flex-wrap items-baseline gap-1.5 font-mono text-sm">
                                  <span
                                    className={
                                      formattedValue.isUnset
                                        ? 'text-slate-400 italic font-sans'
                                        : 'text-slate-900 break-all'
                                    }
                                  >
                                    {formattedValue.primary}
                                  </span>
                                  {formattedValue.hint && (
                                    <span className="font-sans text-xs text-slate-500">
                                      {formattedValue.hint}
                                    </span>
                                  )}
                                </div>
                              )}
                            </td>

                            <td className="px-4 py-3.5 align-middle">
                              <span
                                className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${sourceBadge.className}`}
                              >
                                {sourceBadge.label}
                              </span>
                            </td>

                            <td className="px-4 py-3.5 align-middle">
                              <span
                                className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${reloadBadge.className}`}
                              >
                                {reloadBadge.label}
                              </span>
                            </td>

                            <td className="px-4 py-3.5 align-middle text-right whitespace-nowrap">
                              {entry.reload_mode === 'restart_only' ? (
                                <>
                                  <span aria-hidden="true" className="text-sm text-slate-400">
                                    —
                                  </span>
                                  <span className="sr-only">Restart required</span>
                                </>
                              ) : !canManageSettings ? (
                                <span className="text-xs text-slate-400">Read-only</span>
                              ) : isEditing ? (
                                <div className="inline-flex items-center justify-end gap-2">
                                  <ActionButton
                                    tone="primary"
                                    size="sm"
                                    pending={isSavingThis}
                                    disabled={isResettingThis}
                                    disabledReason={
                                      isResettingThis
                                        ? `Wait for ${entry.key} to finish resetting.`
                                        : undefined
                                    }
                                    pendingLabel="Saving..."
                                    aria-label={`Save ${entry.key}`}
                                    pendingAriaLabel={`Saving ${entry.key}`}
                                    onClick={() => handleSaveClick(entry)}
                                  >
                                    Save
                                  </ActionButton>
                                  <OutlinedButton
                                    size="sm"
                                    disabled={isSavingThis}
                                    aria-label={`Cancel editing ${entry.key}`}
                                    onClick={cancelEditing}
                                  >
                                    Cancel
                                  </OutlinedButton>
                                </div>
                              ) : (
                                <div className="inline-flex items-center justify-end gap-3">
                                  <SoftDisabledButton
                                    id={editButtonId}
                                    type="button"
                                    disabled={isRowMutating || savingKey !== null}
                                    disabledReason={
                                      isResettingThis
                                        ? `Wait for ${entry.key} to finish resetting.`
                                        : savingKey !== null && savingKey !== entry.key
                                          ? `Wait for ${savingKey} to finish saving.`
                                          : undefined
                                    }
                                    aria-label={`Edit ${entry.key}`}
                                    onClick={() => startEditing(entry)}
                                    className="text-xs font-semibold text-indigo-700 hover:text-indigo-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 rounded"
                                  >
                                    Edit
                                  </SoftDisabledButton>
                                  {entry.source === 'override' && (
                                    <SoftDisabledButton
                                      type="button"
                                      pending={isResettingThis}
                                      disabled={isSavingThis}
                                      aria-label={`Reset ${entry.key}`}
                                      pendingAriaLabel={`Resetting ${entry.key}`}
                                      onClick={() => void handleResetClick(entry)}
                                      className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 rounded"
                                    >
                                      {isResettingThis && (
                                        <LoaderCircle
                                          className="h-3.5 w-3.5 animate-spin shrink-0"
                                          aria-hidden="true"
                                        />
                                      )}
                                      {isResettingThis ? 'Resetting...' : 'Reset'}
                                    </SoftDisabledButton>
                                  )}
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </ScrollableRegion>
            </div>
          )}
        </>
      )}

      <ModalDialog
        open={loopbackConfirmOpen && editingEntry?.key === 'probe_allow_loopback'}
        onClose={() => setLoopbackConfirmOpen(false)}
        labelledBy={loopbackModalTitleId}
        describedBy={loopbackModalDescId}
        initialFocusRef={loopbackCancelRef}
        restoreFocusRef={loopbackRestoreFocusRef}
        preventClose={isSavingLoopback}
        header={
          <div className="flex items-start gap-3 border-b border-slate-200 px-6 py-4">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-amber-200 bg-amber-50 text-amber-700">
              <TriangleExclamationPoint className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <h2 id={loopbackModalTitleId} className="text-base font-semibold text-slate-900">
                Enable loopback probe targets?
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">Dev-only security override</p>
            </div>
          </div>
        }
        footer={
          <div className="flex items-center justify-end gap-2.5 border-t border-slate-200 px-6 py-4">
            <OutlinedButton
              ref={loopbackCancelRef}
              size="md"
              disabled={isSavingLoopback}
              onClick={() => setLoopbackConfirmOpen(false)}
            >
              Cancel
            </OutlinedButton>
            <ActionButton
              tone="danger"
              size="md"
              pending={isSavingLoopback}
              pendingLabel="Enabling..."
              onClick={() => {
                if (editingEntry) {
                  void commitSave(editingEntry, 'true');
                }
              }}
            >
              Enable loopback probes
            </ActionButton>
          </div>
        }
      >
        <div id={loopbackModalDescId} className="space-y-3 px-6 py-4 text-sm text-slate-700">
          <p>
            Enabling{' '}
            <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded border border-slate-200">
              probe_allow_loopback
            </code>{' '}
            allows outbound connection, sink, and webhook probes to target loopback addresses (
            <code className="font-mono text-xs">127.0.0.0/8</code> and{' '}
            <code className="font-mono text-xs">::1</code>) on the control-plane host.
          </p>
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900">
            This setting is strictly <strong>dev-only</strong> and must never be enabled in
            production environments. Every override is recorded in the ML-DSA-65-signed audit log.
          </p>
        </div>
      </ModalDialog>
    </div>
  );
}
