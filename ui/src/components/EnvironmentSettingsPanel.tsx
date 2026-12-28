import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { RefreshCw, Search, TriangleExclamationPoint } from 'lucide-react';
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
import { ActionButton, OutlinedButton, Select, Switch, TextInput } from './FormControls';
import { LoadingStatus } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';
import { PermissionNotice } from './PermissionNotice';
import { QueryErrorBanner } from './QueryErrorBanner';
import { ScrollableRegion } from './ScrollableRegion';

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
  if (entry.unit === 'seconds') {
    return { primary: `${text}s`, hint: null, isUnset: false };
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

export function EnvironmentSettingsPanel() {
  const { hasPermission } = useSession();
  const announce = useLiveAnnounce();
  const canManageSettings = hasPermission('system:settings_manage');

  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<RuntimeEnvironmentSettingCategory | 'all'>(
    'all',
  );
  const [overridesOnly, setOverridesOnly] = useState(false);

  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftValue, setDraftValue] = useState('');
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [resettingKey, setResettingKey] = useState<string | null>(null);
  const [loopbackConfirmOpen, setLoopbackConfirmOpen] = useState(false);

  const overridesSwitchId = useId();
  const overridesSwitchLabelId = useId();
  const loopbackModalTitleId = useId();
  const loopbackModalDescId = useId();
  const loopbackCancelRef = useRef<HTMLButtonElement | null>(null);

  const settingsQuery = useSystemSettings({ enabled: canManageSettings });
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

  const startEditing = (entry: RuntimeEnvironmentSettingEntry) => {
    if (!canManageSettings || entry.reload_mode !== 'live') return;
    setEditingKey(entry.key);
    setDraftValue(
      entry.effective_value === null || entry.effective_value === undefined
        ? entry.value_type === 'boolean'
          ? 'false'
          : ''
        : stringifySettingValue(entry.effective_value),
    );
    setInlineError(null);
    setActionError(null);
  };

  const cancelEditing = () => {
    setEditingKey(null);
    setDraftValue('');
    setInlineError(null);
    setLoopbackConfirmOpen(false);
  };

  const commitSave = async (entry: RuntimeEnvironmentSettingEntry, valueToSave: string) => {
    setInlineError(null);
    setActionError(null);
    const trimmed = valueToSave.trim();
    if (entry.key === 'public_url' && trimmed === '') {
      try {
        await resetMutation.mutateAsync(entry.key);
        setEditingKey(null);
        setDraftValue('');
        setLoopbackConfirmOpen(false);
        announce(`Reset ${entry.key} to its startup or default value.`);
      } catch (err) {
        setInlineError(errorMessage(err));
        setLoopbackConfirmOpen(false);
      }
      return;
    }
    let payloadValue: unknown;
    if (entry.value_type === 'boolean') {
      payloadValue = trimmed.toLowerCase() === 'true';
    } else if (entry.value_type === 'integer') {
      const parsed = Number(trimmed);
      payloadValue = trimmed !== '' && Number.isInteger(parsed) ? parsed : trimmed;
    } else {
      payloadValue = trimmed;
    }
    try {
      await updateMutation.mutateAsync({
        key: entry.key,
        body: { value: payloadValue },
      });
      setEditingKey(null);
      setDraftValue('');
      setLoopbackConfirmOpen(false);
      announce(`Updated ${entry.key}.`);
    } catch (err) {
      setInlineError(errorMessage(err));
      setLoopbackConfirmOpen(false);
    }
  };

  const handleSaveClick = (entry: RuntimeEnvironmentSettingEntry) => {
    if (
      entry.key === 'probe_allow_loopback' &&
      draftValue.trim().toLowerCase() === 'true' &&
      entry.effective_value !== true
    ) {
      setLoopbackConfirmOpen(true);
      return;
    }
    void commitSave(entry, draftValue);
  };

  const handleResetClick = async (entry: RuntimeEnvironmentSettingEntry) => {
    if (!canManageSettings || entry.reload_mode !== 'live') return;
    setActionError(null);
    setInlineError(null);
    setResettingKey(entry.key);
    try {
      await resetMutation.mutateAsync(entry.key);
      if (editingKey === entry.key) {
        setEditingKey(null);
        setDraftValue('');
      }
      announce(`Reset ${entry.key} to its startup or default value.`);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setResettingKey(null);
    }
  };

  const handleEditKeyDown = (
    event: KeyboardEvent<HTMLInputElement | HTMLSelectElement>,
    entry: RuntimeEnvironmentSettingEntry,
  ) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      handleSaveClick(entry);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelEditing();
    }
  };

  const editingEntry = useMemo(
    () => (editingKey ? (settings.find((item) => item.key === editingKey) ?? null) : null),
    [editingKey, settings],
  );

  if (!canManageSettings) {
    return (
      <div className="space-y-4">
        <PermissionNotice title="System settings access required" badge="Restricted">
          Viewing, editing, or resetting live runtime environment settings requires the{' '}
          <code className="font-mono text-xs bg-white/80 text-indigo-950 px-1.5 py-0.5 rounded border border-indigo-200">
            system:settings_manage
          </code>{' '}
          permission (enforced server-side).
        </PermissionNotice>
      </div>
    );
  }

  return (
    <div className="space-y-4">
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
          disabled={settingsQuery.isFetching}
          aria-label="Refresh environment settings"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${settingsQuery.isFetching ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          Refresh
        </OutlinedButton>
      </div>

      {settingsQuery.isLoading ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8">
          <LoadingStatus className="text-sm text-slate-600">
            Loading runtime environment settings...
          </LoadingStatus>
        </div>
      ) : (
        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          <ScrollableRegion axis="x" ariaLabel="Runtime environment settings table">
            <table className="w-full min-w-[760px] border-collapse text-left">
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
                    const isSavingThis =
                      isEditing && (updateMutation.isPending || resetMutation.isPending);
                    const isResettingThis = resettingKey === entry.key && resetMutation.isPending;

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
                        <td className="px-4 py-3.5 align-middle" title={entry.description}>
                          <div className="font-mono text-sm font-medium text-slate-900">
                            {entry.key}
                          </div>
                          {entry.dev_only && (
                            <div className="mt-0.5 text-xs text-slate-500">Dev-only</div>
                          )}
                        </td>

                        <td className="px-4 py-3.5 align-middle">
                          {isEditing ? (
                            <div className="space-y-1.5">
                              {entry.value_type === 'boolean' ? (
                                <Select
                                  value={draftValue}
                                  onChange={(event) => {
                                    setDraftValue(event.target.value);
                                    setInlineError(null);
                                  }}
                                  onKeyDown={(event) => handleEditKeyDown(event, entry)}
                                  aria-label={`Edit ${entry.key}`}
                                  disabled={isSavingThis}
                                  className="font-mono text-sm w-full max-w-[260px]"
                                >
                                  <option value="false">false</option>
                                  <option value="true">true</option>
                                </Select>
                              ) : (
                                <TextInput
                                  type={entry.value_type === 'integer' ? 'number' : 'text'}
                                  inputMode={entry.value_type === 'integer' ? 'numeric' : undefined}
                                  value={draftValue}
                                  onChange={(event) => {
                                    setDraftValue(event.target.value);
                                    setInlineError(null);
                                  }}
                                  onKeyDown={(event) => handleEditKeyDown(event, entry)}
                                  aria-label={`Edit ${entry.key}`}
                                  placeholder={
                                    entry.key === 'public_url'
                                      ? 'https://console.example.com'
                                      : undefined
                                  }
                                  disabled={isSavingThis}
                                  className="font-mono text-sm w-full max-w-[280px]"
                                />
                              )}
                              {inlineError && (
                                <p role="alert" className="text-xs text-rose-700 leading-snug">
                                  {inlineError}
                                </p>
                              )}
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
                            <span className="text-sm text-slate-400" aria-label="Restart required">
                              —
                            </span>
                          ) : !canManageSettings ? (
                            <span className="text-xs text-slate-400">Read-only</span>
                          ) : isEditing ? (
                            <div className="inline-flex items-center justify-end gap-2">
                              <ActionButton
                                tone="primary"
                                size="sm"
                                pending={isSavingThis}
                                pendingLabel="Saving..."
                                onClick={() => handleSaveClick(entry)}
                              >
                                Save
                              </ActionButton>
                              <OutlinedButton
                                size="sm"
                                disabled={isSavingThis}
                                onClick={cancelEditing}
                              >
                                Cancel
                              </OutlinedButton>
                            </div>
                          ) : (
                            <div className="inline-flex items-center justify-end gap-3">
                              <button
                                type="button"
                                onClick={() => startEditing(entry)}
                                className="text-xs font-semibold text-indigo-700 hover:text-indigo-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 rounded"
                              >
                                Edit
                              </button>
                              {entry.source === 'override' && (
                                <button
                                  type="button"
                                  disabled={isResettingThis}
                                  onClick={() => void handleResetClick(entry)}
                                  className="text-xs font-medium text-slate-600 hover:text-slate-900 disabled:opacity-50 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 rounded"
                                >
                                  {isResettingThis ? 'Resetting...' : 'Reset'}
                                </button>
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

      <ModalDialog
        open={loopbackConfirmOpen && editingEntry?.key === 'probe_allow_loopback'}
        onClose={() => setLoopbackConfirmOpen(false)}
        labelledBy={loopbackModalTitleId}
        describedBy={loopbackModalDescId}
        initialFocusRef={loopbackCancelRef}
        preventClose={updateMutation.isPending}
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
              disabled={updateMutation.isPending}
              onClick={() => setLoopbackConfirmOpen(false)}
            >
              Cancel
            </OutlinedButton>
            <ActionButton
              tone="danger"
              size="md"
              pending={updateMutation.isPending}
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
