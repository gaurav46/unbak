import {
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type FocusEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { BookOpen, Plus, Search, Trash } from 'lucide-react';
import type { SecretRef } from '../api/types';
import {
  isGuideSectionId,
  useSetupGuideVisibility,
  type GuideSectionId,
} from '../lib/connectorSetupGuideState';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import { formatSecretResourceCardLabel } from '../lib/secretMetadata';
import { useFilteredResultAnnouncement } from '../lib/useFilteredResultAnnouncement';
import { validateWorkerZone } from '../lib/workerZone';
import { AsyncSection } from './AsyncSection';
import { TestResultBox } from './TestResultBox';
import { EmptyState, type EmptyStateIconComponent } from './EmptyState';
import {
  ActionButton,
  ClearableTextInput,
  CompactPillButton,
  FormErrorSummary,
  Heading,
  OutlinedButton,
} from './FormControls';
import { InlineDisclosure } from './InlineDisclosure';
import { SecretBackendBadge } from './SecretProvenanceSummary';
import { SampleBadge } from './StatusBadge';
import type {
  ConnectorFieldErrors,
  ConnectorResourceCrudState,
  ConnectorSecretBaseline,
} from './useConnectorResourceCrud';

export interface ConnectorResourceItem {
  id: string;
  name: string;
  kind: string;
  config: unknown;
  secret_id?: string | null;
  ssh_tunnel_secret_id?: string | null;
  worker_zone?: string | null;
  is_sample?: boolean;
}

interface ConnectorFieldRenderProps<TForm> {
  mode: 'add' | 'edit';
  idPrefix: string;
  value: TForm;
  onChange: (next: TForm) => void;
  fieldErrors: ConnectorFieldErrors;
  baselineSecrets?: ConnectorSecretBaseline | null;
  onCreateSecret: () => void;
  onCreateSshTunnelSecret?: () => void;
}

interface ConnectorEmptyStateConfig {
  title: string;
  description: string;
  readOnlyDescription: string;
  actionLabel: string;
  actionVariant: 'primary' | 'outlined';
  secondaryAction?: ReactNode;
}

interface ConnectorSetupGuideRenderProps<TForm> {
  id: string;
  mode: 'add' | 'edit';
  value: TForm;
  activeSection: GuideSectionId | null;
  onSelectSection: (sectionId: GuideSectionId) => void;
}

function readFocusedGuideSection(event: FocusEvent<HTMLElement>): GuideSectionId | null {
  const target = event.target;
  if (!(target instanceof Element)) return null;
  const region = target.closest<HTMLElement>('[data-guide-section]');
  const section = region?.dataset.guideSection;
  return isGuideSectionId(section) ? section : null;
}

export interface ConnectorResourceSectionProps<
  TItem extends ConnectorResourceItem,
  TForm extends { secretId: string; workerZone?: string | null },
> {
  headingId: string;
  headingRef?: RefObject<HTMLHeadingElement | null>;
  className?: string;
  title: string;
  subtitle: string;
  headerIcon: EmptyStateIconComponent;
  rowIcon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  kindBadgeClassName: string;
  configSummaryClassName: string;
  resourcePluralLabel: string;
  addButtonLabel: string;
  addFormAriaLabel: string;
  editFormAriaLabel: string;
  idPrefix: string;
  testButtonLabel: string;
  saveAddButtonLabel: string;
  loadingLabel: string;
  errorTitle: string;
  emptyState: ConnectorEmptyStateConfig;
  items: readonly TItem[];
  isLoading: boolean;
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
  canRegister: boolean;
  keysById: Map<string, SecretRef>;
  crud: ConnectorResourceCrudState<TItem, TForm>;
  selectedItemId?: string | null;
  onSelectItem?: (itemId: string | null) => void;
  renderFields: (props: ConnectorFieldRenderProps<TForm>) => ReactNode;
  renderSetupGuide?: (props: ConnectorSetupGuideRenderProps<TForm>) => ReactNode;
  getAutoHighlightSection?: (prev: TForm, next: TForm) => GuideSectionId | null;
  renderRowExtra?: (item: TItem) => ReactNode;
  searchPlaceholder?: string;
  getPipelineUsageCount?: (item: TItem) => number | null | undefined;
  onOpenPipelines?: (item: TItem) => void;
  onRequestDelete: (item: TItem) => void;
  onCreateSecret: (mode: 'add' | 'edit') => void;
  onCreateSshTunnelSecret?: (mode: 'add' | 'edit') => void;
}

const SSH_TUNNEL_SUMMARY_KEYS = new Set([
  'ssh_tunnel_method',
  'ssh_tunnel_host',
  'ssh_tunnel_port',
  'ssh_tunnel_user',
  'ssh_tunnel_host_key_fingerprint',
]);

function readTlsClientSecretId(config: unknown): string | null {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return null;
  const value = (config as Record<string, unknown>).tls_client_secret_id;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function configSummary(config: unknown): string {
  if (config === null || typeof config !== 'object') return '—';
  const record = config as Record<string, unknown>;
  const entries = Object.entries(record).filter(
    ([k]) => !SSH_TUNNEL_SUMMARY_KEYS.has(k) && k !== 'tls_client_secret_id',
  );
  const parts = entries.map(([k, v]) => {
    if (k === 'ca_certificate' && typeof v === 'string' && v.trim().length > 0) {
      return 'ca_certificate=PEM';
    }
    return `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`;
  });
  const method =
    typeof record.ssh_tunnel_method === 'string' ? record.ssh_tunnel_method.trim() : '';
  const host = typeof record.ssh_tunnel_host === 'string' ? record.ssh_tunnel_host.trim() : '';
  if ((method === 'ssh_key' || method === 'password') && host) {
    const port =
      typeof record.ssh_tunnel_port === 'number' || typeof record.ssh_tunnel_port === 'string'
        ? String(record.ssh_tunnel_port).trim()
        : '22';
    parts.push(`ssh_tunnel=${method}@${host}:${port || '22'}`);
  }
  if (parts.length === 0) return '—';
  return parts.join(' · ');
}

function formatSecretLabel(secretId: string, keysById: Map<string, SecretRef>): string {
  const key = keysById.get(secretId);
  return key ? formatSecretResourceCardLabel(key) : secretId;
}

function ConnectorSecretRow({
  label,
  secretId,
  keysById,
  className,
}: {
  label: string;
  secretId: string;
  keysById: Map<string, SecretRef>;
  className: string;
}) {
  const key = keysById.get(secretId);
  return (
    <div className={`${className} flex flex-wrap items-center gap-1.5 text-xs text-slate-500`}>
      <span>{label}</span>
      <span className="font-mono">{formatSecretLabel(secretId, keysById)}</span>
      {key && <SecretBackendBadge backend={key.storage_backend} />}
    </div>
  );
}

function ConnectorResourceRow<
  TItem extends ConnectorResourceItem,
  TForm extends { secretId: string; workerZone?: string | null },
>({
  item,
  isSelected,
  hasSelectionSupport,
  onSelectItem,
  rowIcon: RowIcon,
  kindBadgeClassName,
  configSummaryClassName,
  resourcePluralLabel,
  editFormAriaLabel,
  idPrefix,
  testButtonLabel,
  canRegister,
  keysById,
  crud,
  renderFields,
  renderSetupGuide,
  getAutoHighlightSection,
  renderRowExtra,
  pipelineUsageCount,
  onOpenPipelines,
  isGuideVisible,
  onRequestDelete,
  onCreateSecret,
  onCreateSshTunnelSecret,
}: {
  item: TItem;
  isSelected: boolean;
  hasSelectionSupport: boolean;
  onSelectItem?: (itemId: string | null) => void;
  rowIcon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  kindBadgeClassName: string;
  configSummaryClassName: string;
  resourcePluralLabel: string;
  editFormAriaLabel: string;
  idPrefix: string;
  testButtonLabel: string;
  canRegister: boolean;
  keysById: Map<string, SecretRef>;
  crud: ConnectorResourceCrudState<TItem, TForm>;
  renderFields: (props: ConnectorFieldRenderProps<TForm>) => ReactNode;
  renderSetupGuide?: (props: ConnectorSetupGuideRenderProps<TForm>) => ReactNode;
  getAutoHighlightSection?: (prev: TForm, next: TForm) => GuideSectionId | null;
  renderRowExtra?: (item: TItem) => ReactNode;
  pipelineUsageCount?: number | null;
  onOpenPipelines?: (item: TItem) => void;
  isGuideVisible: boolean;
  onRequestDelete: (item: TItem) => void;
  onCreateSecret: (mode: 'add' | 'edit') => void;
  onCreateSshTunnelSecret?: (mode: 'add' | 'edit') => void;
}) {
  const selectButtonRef = useRef<HTMLButtonElement | null>(null);
  const rowTestButtonRef = useRef<HTMLButtonElement | null>(null);
  const editTestButtonRef = useRef<HTMLButtonElement | null>(null);
  const [editActiveSection, setEditActiveSection] = useState<GuideSectionId | null>(null);
  const editGuideId = `edit-${idPrefix}-${item.id}-setup-guide`;

  const handleEditFormChange = (next: TForm) => {
    const autoSection = getAutoHighlightSection?.(crud.editForm, next) ?? null;
    if (autoSection) {
      setEditActiveSection(autoSection);
    }
    crud.handleEditFormChange(next);
  };

  const isEditing = crud.editingId === item.id;
  const editWorkerZoneValidation = useMemo(
    () => validateWorkerZone(crud.editForm.workerZone ?? ''),
    [crud.editForm.workerZone],
  );
  const isProbingRow = crud.probingIds.has(item.id);
  const isSample = item.is_sample === true;
  const sampleTestDisabledReason =
    'Synthetic sample connectors use local fixtures and cannot run live probes.';
  const rowProbe = crud.rowProbes[item.id];
  const rowProbeError = crud.rowProbeErrors[item.id];
  const tlsClientSecretId = readTlsClientSecretId(item.config);

  return (
    <InlineDisclosure
      open={isEditing}
      onOpenChange={(nextOpen) => {
        if (nextOpen) {
          crud.handleOpenEdit(item);
        } else {
          crud.handleCancelEdit();
        }
      }}
    >
      {({ open: isEditOpen, triggerProps, panelProps, toggle }) => (
        <div
          data-selected={isSelected ? 'true' : undefined}
          className={
            hasSelectionSupport
              ? `px-5 py-3.5 transition-colors ${
                  isSelected ? 'bg-indigo-50/60 ring-2 ring-inset ring-indigo-500/70' : ''
                }`
              : 'px-5 py-3.5'
          }
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <RowIcon className="h-4 w-4 text-slate-400 shrink-0" aria-hidden={true} />
                {onSelectItem ? (
                  <button
                    ref={selectButtonRef}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => onSelectItem(isSelected ? null : item.id)}
                    className="text-left text-sm font-semibold text-slate-900 hover:text-indigo-700 focus-ring-visible rounded-sm transition-colors cursor-pointer"
                  >
                    {item.name}
                  </button>
                ) : (
                  <span className="text-sm font-semibold text-slate-900">{item.name}</span>
                )}
                {item.is_sample && <SampleBadge />}
                <span
                  className={`rounded px-1.5 py-0.5 text-[11px] font-mono ${kindBadgeClassName}`}
                >
                  {item.kind}
                </span>
                {pipelineUsageCount !== null &&
                  pipelineUsageCount !== undefined &&
                  (pipelineUsageCount > 0 ? (
                    onOpenPipelines ? (
                      <CompactPillButton
                        tone="soft-primary"
                        shape="rounded"
                        onClick={() => onOpenPipelines(item)}
                        aria-label={`View ${pipelineUsageCount} ${pipelineUsageCount === 1 ? 'pipeline' : 'pipelines'} using ${item.name}`}
                        className="text-[11px] leading-4"
                      >
                        {pipelineUsageCount} {pipelineUsageCount === 1 ? 'pipeline' : 'pipelines'}
                      </CompactPillButton>
                    ) : (
                      <span className="rounded bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">
                        {pipelineUsageCount} {pipelineUsageCount === 1 ? 'pipeline' : 'pipelines'}
                      </span>
                    )
                  ) : (
                    <span className="rounded bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                      Unused
                    </span>
                  ))}
                {isSelected && onSelectItem && (
                  <button
                    type="button"
                    onClick={() => {
                      onSelectItem(null);
                      selectButtonRef.current?.focus();
                    }}
                    className="text-xs font-medium text-indigo-700 hover:text-indigo-900 hover:underline focus-ring-visible rounded-sm cursor-pointer"
                  >
                    Clear selection
                  </button>
                )}
              </div>
              {renderRowExtra?.(item)}
              <div
                className={`mt-1 text-xs font-mono whitespace-normal wrap-anywhere ${configSummaryClassName}`}
              >
                {configSummary(item.config)}
              </div>
              {item.secret_id && (
                <ConnectorSecretRow
                  label="Secret:"
                  secretId={item.secret_id}
                  keysById={keysById}
                  className="mt-1"
                />
              )}
              {tlsClientSecretId && (
                <ConnectorSecretRow
                  label="mTLS Secret:"
                  secretId={tlsClientSecretId}
                  keysById={keysById}
                  className={item.secret_id ? 'mt-0.5' : 'mt-1'}
                />
              )}
              {item.ssh_tunnel_secret_id && (
                <ConnectorSecretRow
                  label="SSH Tunnel Secret:"
                  secretId={item.ssh_tunnel_secret_id}
                  keysById={keysById}
                  className={item.secret_id || tlsClientSecretId ? 'mt-0.5' : 'mt-1'}
                />
              )}
              {item.worker_zone && (
                <div
                  data-testid={`${idPrefix}-item-zone-${item.id}`}
                  className={`${
                    item.secret_id || tlsClientSecretId || item.ssh_tunnel_secret_id
                      ? 'mt-0.5'
                      : 'mt-1'
                  } text-xs text-slate-500`}
                >
                  Worker Zone:{' '}
                  <span className="inline-flex items-center rounded border border-slate-200 bg-surface-container-low px-1.5 py-0.5 font-mono text-[11px] font-medium text-on-surface">
                    {item.worker_zone}
                  </span>
                </div>
              )}
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <ActionButton
                ref={rowTestButtonRef}
                tone="outlined"
                pending={isProbingRow}
                disabled={!canRegister || isSample}
                disabledReason={
                  isSample
                    ? sampleTestDisabledReason
                    : !canRegister
                      ? `Testing ${resourcePluralLabel} requires the Operator or Admin role.`
                      : undefined
                }
                onClick={() => crud.handleTestRow(item.id)}
                aria-label={`Test ${item.name}`}
                size="sm"
              >
                Test
              </ActionButton>
              <OutlinedButton
                {...triggerProps}
                disabled={!canRegister}
                disabledReason={`Editing ${resourcePluralLabel} requires the Operator or Admin role.`}
                onClick={toggle}
                aria-label={`Edit ${item.name}`}
                size="sm"
                className={`${isEditOpen ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : ''}`}
              >
                Edit
              </OutlinedButton>
              <OutlinedButton
                tone="danger"
                disabled={!canRegister}
                disabledReason={`Deleting ${resourcePluralLabel} requires the Operator or Admin role.`}
                onClick={() => onRequestDelete(item)}
                aria-label={`Delete ${item.name}`}
                iconOnly
              >
                <Trash className="h-3.5 w-3.5" aria-hidden="true" />
              </OutlinedButton>
            </div>
          </div>

          {rowProbeError && (
            <div role="alert" className="mt-2.5 text-xs text-rose-700">
              {rowProbeError}
            </div>
          )}

          {rowProbe && !isEditOpen && (
            <div className="mt-3">
              <TestResultBox
                result={rowProbe}
                onDismiss={() => crud.dismissRowProbe(item.id)}
                returnFocusRef={rowTestButtonRef}
                onRetry={() => crud.handleTestRow(item.id)}
                retrying={isProbingRow}
              />
            </div>
          )}

          {isEditOpen && (
            <div {...panelProps}>
              <div className="mt-3.5 rounded-lg border border-slate-200 bg-slate-50/80">
                <div className="grid grid-cols-1 lg:grid-cols-12">
                  <div
                    className={`min-w-0 p-4 ${
                      renderSetupGuide && isGuideVisible ? 'lg:col-span-7' : 'lg:col-span-12'
                    }`}
                  >
                    {renderSetupGuide && (
                      <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-sm font-semibold text-slate-900 truncate">
                          {editFormAriaLabel}
                        </h3>
                        <span className="rounded-full bg-indigo-100 px-2.5 py-0.5 text-[11px] font-medium text-indigo-800 shrink-0">
                          Editing
                        </span>
                      </div>
                    )}
                    <form
                      onSubmit={(e) => crud.handleSaveEdit(e, item.id)}
                      onFocusCapture={(e) => {
                        const focused = readFocusedGuideSection(e);
                        if (focused) setEditActiveSection(focused);
                      }}
                      noValidate
                      aria-label={`${editFormAriaLabel} ${item.name}`}
                      className="space-y-3.5"
                    >
                      {renderFields({
                        mode: 'edit',
                        idPrefix: `edit-${idPrefix}-${item.id}`,
                        value: crud.editForm,
                        onChange: handleEditFormChange,
                        fieldErrors: crud.editFieldErrors,
                        baselineSecrets: crud.editBaselineSecrets,
                        onCreateSecret: () => onCreateSecret('edit'),
                        onCreateSshTunnelSecret: onCreateSshTunnelSecret
                          ? () => onCreateSshTunnelSecret('edit')
                          : undefined,
                      })}
                      <FormErrorSummary error={crud.editError} />
                      {crud.editProbe && (
                        <TestResultBox
                          result={crud.editProbe}
                          onDismiss={crud.dismissEditProbe}
                          returnFocusRef={editTestButtonRef}
                          onRetry={crud.handleTestEdit}
                          retrying={crud.isTestingEdit}
                          onSaveWithoutLiveVerification={() =>
                            void crud.handleSaveEditWithoutLiveVerification(item.id)
                          }
                          savingWithoutLiveVerification={crud.isUpdating}
                        />
                      )}
                      <div className="flex flex-wrap justify-end gap-2 pt-1">
                        <OutlinedButton
                          onClick={crud.handleCancelEdit}
                          disabled={crud.isTestingEdit || crud.isUpdating}
                          className="hover:bg-slate-100"
                        >
                          Cancel
                        </OutlinedButton>
                        <ActionButton
                          ref={editTestButtonRef}
                          tone="outlined"
                          onClick={crud.handleTestEdit}
                          pending={crud.isTestingEdit}
                          disabled={isSample || crud.isUpdating}
                          disabledReason={isSample ? sampleTestDisabledReason : undefined}
                          className="hover:bg-slate-100"
                        >
                          {testButtonLabel}
                        </ActionButton>
                        <ActionButton
                          type="submit"
                          disabled={crud.isTestingEdit || !editWorkerZoneValidation.ok}
                          disabledReason={
                            !editWorkerZoneValidation.ok
                              ? editWorkerZoneValidation.error
                              : undefined
                          }
                          pending={crud.isUpdating}
                          pendingLabel="Saving…"
                        >
                          Save Changes
                        </ActionButton>
                      </div>
                    </form>
                  </div>
                  {renderSetupGuide && isGuideVisible && (
                    <div className="lg:col-span-5 min-w-0 border-t lg:border-t-0 lg:border-l border-slate-200 bg-white rounded-b-lg lg:rounded-bl-none lg:rounded-r-lg">
                      {renderSetupGuide({
                        id: editGuideId,
                        mode: 'edit',
                        value: crud.editForm,
                        activeSection: editActiveSection,
                        onSelectSection: setEditActiveSection,
                      })}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </InlineDisclosure>
  );
}

export function ConnectorResourceSection<
  TItem extends ConnectorResourceItem,
  TForm extends { secretId: string; workerZone?: string | null },
>({
  headingId,
  headingRef,
  className,
  title,
  subtitle,
  headerIcon: HeaderIcon,
  rowIcon,
  kindBadgeClassName,
  configSummaryClassName,
  resourcePluralLabel,
  addButtonLabel,
  addFormAriaLabel,
  editFormAriaLabel,
  idPrefix,
  testButtonLabel,
  saveAddButtonLabel,
  loadingLabel,
  errorTitle,
  emptyState,
  items,
  isLoading,
  error,
  isFetching,
  onRetry,
  canRegister,
  keysById,
  crud,
  selectedItemId,
  onSelectItem,
  renderFields,
  renderSetupGuide,
  getAutoHighlightSection,
  renderRowExtra,
  searchPlaceholder,
  getPipelineUsageCount,
  onOpenPipelines,
  onRequestDelete,
  onCreateSecret,
  onCreateSshTunnelSecret,
}: ConnectorResourceSectionProps<TItem, TForm>) {
  const addTestButtonRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const { isGuideVisible, toggleGuideVisibility } = useSetupGuideVisibility();
  const [addActiveSection, setAddActiveSection] = useState<GuideSectionId | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedKind, setSelectedKind] = useState<string | null>(null);
  const addGuideId = `add-${idPrefix}-setup-guide`;
  const addWorkerZoneValidation = useMemo(
    () => validateWorkerZone(crud.addForm.workerZone ?? ''),
    [crud.addForm.workerZone],
  );
  const isAnyFormOpen = crud.showForm || crud.editingId !== null;
  const controlledGuideId = crud.showForm
    ? addGuideId
    : crud.editingId !== null
      ? `edit-${idPrefix}-${crud.editingId}-setup-guide`
      : undefined;

  const availableKinds = useMemo(() => {
    const seen = new Set<string>();
    const kinds: string[] = [];
    for (const item of items) {
      if (!seen.has(item.kind)) {
        seen.add(item.kind);
        kinds.push(item.kind);
      }
    }
    return kinds;
  }, [items]);

  const effectiveSelectedKind =
    selectedKind !== null && availableKinds.includes(selectedKind) ? selectedKind : null;
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const hasActiveFilter = normalizedQuery.length > 0 || effectiveSelectedKind !== null;

  const filteredItems = useMemo(() => {
    if (!hasActiveFilter) return items;
    return items.filter((item) => {
      if (
        (selectedItemId != null && item.id === selectedItemId) ||
        (crud.editingId !== null && item.id === crud.editingId)
      ) {
        return true;
      }
      if (effectiveSelectedKind !== null && item.kind !== effectiveSelectedKind) {
        return false;
      }
      if (normalizedQuery.length === 0) {
        return true;
      }
      const haystack = `${item.name} ${item.kind} ${configSummary(item.config)}`.toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [
    items,
    hasActiveFilter,
    selectedItemId,
    crud.editingId,
    effectiveSelectedKind,
    normalizedQuery,
  ]);

  const resourceSingularLabel = resourcePluralLabel.endsWith('s')
    ? resourcePluralLabel.slice(0, -1)
    : resourcePluralLabel;

  const { notifyFilterChange } = useFilteredResultAnnouncement({
    filteredCount: filteredItems.length,
    totalCount: items.length,
    singularLabel: resourceSingularLabel,
    pluralLabel: resourcePluralLabel,
    emptyMessage: `No ${resourcePluralLabel} match the current filter.`,
    isLoading,
    isError: Boolean(error),
  });

  const handleClearFilters = () => {
    setSearchQuery('');
    setSelectedKind(null);
    notifyFilterChange('immediate');
    searchInputRef.current?.focus();
  };

  const handleAddFormChange = (next: TForm) => {
    const autoSection = getAutoHighlightSection?.(crud.addForm, next) ?? null;
    if (autoSection) {
      setAddActiveSection(autoSection);
    }
    crud.handleAddFormChange(next);
  };

  return (
    <section
      aria-labelledby={headingId}
      className={`rounded-xl border border-slate-200 bg-white shadow-xs${className ? ` ${className}` : ''}`}
    >
      <InlineDisclosure open={crud.showForm} onOpenChange={crud.handleAddDisclosureChange}>
        {({ open, triggerProps, panelProps, toggle }) => (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 sm:px-5 py-3.5 sm:py-4">
              <div className="flex items-center gap-2.5 min-w-0">
                <HeaderIcon className="h-5 w-5 text-indigo-600 shrink-0" aria-hidden={true} />
                <div className="min-w-0">
                  <Heading
                    level="section"
                    id={headingId}
                    ref={headingRef}
                    tabIndex={headingRef ? -1 : undefined}
                    className="focus-ring-visible"
                  >
                    {title}
                  </Heading>
                  <p className="text-xs text-slate-500">{subtitle}</p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {renderSetupGuide && isAnyFormOpen && (
                  <button
                    type="button"
                    onClick={toggleGuideVisibility}
                    aria-expanded={isGuideVisible}
                    aria-controls={isGuideVisible ? controlledGuideId : undefined}
                    className="inline-flex items-center gap-1.5 rounded-full border border-outline bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 hover:text-slate-900 focus-ring-visible transition-colors whitespace-nowrap shrink-0"
                  >
                    <BookOpen className="h-3.5 w-3.5 text-indigo-600" aria-hidden="true" />
                    <span>{isGuideVisible ? 'Hide Guide' : 'Show Guide'}</span>
                  </button>
                )}
                <ActionButton
                  {...triggerProps}
                  disabled={!canRegister}
                  disabledReason={`Registering ${resourcePluralLabel} requires the Operator or Admin role.`}
                  onClick={toggle}
                  icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                  className="whitespace-nowrap shrink-0"
                >
                  {addButtonLabel}
                </ActionButton>
              </div>
            </div>

            {open && (
              <div {...panelProps} className="border-b border-slate-200 bg-slate-50">
                <div className="grid grid-cols-1 lg:grid-cols-12">
                  <div
                    className={`min-w-0 px-5 py-4 ${
                      renderSetupGuide && isGuideVisible ? 'lg:col-span-7' : 'lg:col-span-12'
                    }`}
                  >
                    {renderSetupGuide && (
                      <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-sm font-semibold text-slate-900">{addFormAriaLabel}</h3>
                        <span className="rounded-full bg-indigo-100 px-2.5 py-0.5 text-[11px] font-medium text-indigo-800 shrink-0">
                          New
                        </span>
                      </div>
                    )}
                    <form
                      onSubmit={crud.handleCreate}
                      onFocusCapture={(e) => {
                        const focused = readFocusedGuideSection(e);
                        if (focused) setAddActiveSection(focused);
                      }}
                      noValidate
                      className="space-y-3.5"
                      aria-label={addFormAriaLabel}
                    >
                      {renderFields({
                        mode: 'add',
                        idPrefix: `add-${idPrefix}`,
                        value: crud.addForm,
                        onChange: handleAddFormChange,
                        fieldErrors: crud.addFieldErrors,
                        baselineSecrets: null,
                        onCreateSecret: () => onCreateSecret('add'),
                        onCreateSshTunnelSecret: onCreateSshTunnelSecret
                          ? () => onCreateSshTunnelSecret('add')
                          : undefined,
                      })}
                      <FormErrorSummary error={crud.addError} />
                      {crud.addProbe && (
                        <TestResultBox
                          result={crud.addProbe}
                          onDismiss={crud.dismissAddProbe}
                          returnFocusRef={addTestButtonRef}
                          onRetry={crud.handleTestAdd}
                          retrying={crud.isTestingAdd}
                          onSaveWithoutLiveVerification={() =>
                            void crud.handleCreateWithoutLiveVerification()
                          }
                          savingWithoutLiveVerification={crud.isCreating}
                        />
                      )}
                      <div className="flex flex-wrap justify-end gap-2">
                        <OutlinedButton
                          onClick={() => crud.handleAddDisclosureChange(false)}
                          disabled={crud.isTestingAdd || crud.isCreating}
                          className="hover:bg-slate-100"
                        >
                          Cancel
                        </OutlinedButton>
                        <ActionButton
                          ref={addTestButtonRef}
                          tone="outlined"
                          onClick={crud.handleTestAdd}
                          pending={crud.isTestingAdd}
                          disabled={crud.isCreating}
                          className="hover:bg-slate-100"
                        >
                          {testButtonLabel}
                        </ActionButton>
                        <ActionButton
                          type="submit"
                          disabled={crud.isTestingAdd || !addWorkerZoneValidation.ok}
                          disabledReason={
                            !addWorkerZoneValidation.ok ? addWorkerZoneValidation.error : undefined
                          }
                          pending={crud.isCreating}
                          pendingLabel="Saving…"
                        >
                          {saveAddButtonLabel}
                        </ActionButton>
                      </div>
                    </form>
                  </div>
                  {renderSetupGuide && isGuideVisible && (
                    <div className="lg:col-span-5 min-w-0 border-t lg:border-t-0 lg:border-l border-slate-200 bg-white">
                      {renderSetupGuide({
                        id: addGuideId,
                        mode: 'add',
                        value: crud.addForm,
                        activeSection: addActiveSection,
                        onSelectSection: setAddActiveSection,
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </InlineDisclosure>

      {!isLoading && !error && items.length > 0 && (
        <div className="flex flex-wrap items-center gap-2.5 border-b border-slate-200 px-4 sm:px-5 py-3">
          <ClearableTextInput
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              notifyFilterChange('debounced');
            }}
            onClear={() => {
              setSearchQuery('');
              notifyFilterChange('immediate');
            }}
            placeholder={searchPlaceholder ?? `Search ${resourcePluralLabel}…`}
            aria-label={`Search ${resourcePluralLabel}`}
            clearLabel={`Clear ${resourcePluralLabel} search`}
            leadingIcon={<Search className="h-3.5 w-3.5" aria-hidden="true" />}
            containerClassName="flex-1 min-w-[180px]"
            className="w-full rounded-lg py-1.5 text-xs"
          />
          {availableKinds.length > 1 && (
            <div
              role="group"
              aria-label={`Filter ${resourcePluralLabel} by kind`}
              className="flex flex-wrap items-center gap-1.5"
            >
              <button
                type="button"
                aria-pressed={effectiveSelectedKind === null}
                onClick={() => {
                  if (effectiveSelectedKind !== null) {
                    setSelectedKind(null);
                    notifyFilterChange('immediate');
                  }
                }}
                className={`rounded px-2.5 py-1 text-xs font-medium transition-colors focus-ring-visible cursor-pointer ${
                  effectiveSelectedKind === null
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200/70 hover:text-slate-900'
                }`}
              >
                All
              </button>
              {availableKinds.map((kind) => {
                const isActive = effectiveSelectedKind === kind;
                return (
                  <button
                    key={kind}
                    type="button"
                    aria-pressed={isActive}
                    onClick={() => {
                      setSelectedKind(isActive ? null : kind);
                      notifyFilterChange('immediate');
                    }}
                    className={`rounded px-2.5 py-1 text-xs font-mono transition-colors focus-ring-visible cursor-pointer ${
                      isActive
                        ? 'bg-indigo-600 text-white font-medium'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200/70 hover:text-slate-900'
                    }`}
                  >
                    {kind}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div className="divide-y divide-slate-100">
        <AsyncSection
          isLoading={isLoading}
          error={error}
          isEmpty={items.length === 0}
          onRetry={onRetry}
          isRetrying={isFetching}
          loadingLabel={loadingLabel}
          loadingVariant="list"
          loadingCount={3}
          loadingClassName="p-4 sm:p-5"
          errorTitle={errorTitle}
          errorClassName="p-5"
          empty={
            <EmptyState
              surface="plain"
              icon={HeaderIcon}
              title={emptyState.title}
              description={canRegister ? emptyState.description : emptyState.readOnlyDescription}
              note={
                !canRegister
                  ? formatRbacRequirement('connections:manage', `register ${resourcePluralLabel}`)
                  : undefined
              }
              action={
                canRegister
                  ? {
                      label: emptyState.actionLabel,
                      onClick: () => crud.handleAddDisclosureChange(true),
                      variant: emptyState.actionVariant,
                    }
                  : undefined
              }
              secondaryAction={canRegister ? emptyState.secondaryAction : undefined}
            />
          }
        >
          {filteredItems.length === 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-6 text-xs text-slate-600">
              <span>No {resourcePluralLabel} match the current filter.</span>
              <OutlinedButton size="sm" onClick={handleClearFilters}>
                Clear filters
              </OutlinedButton>
            </div>
          ) : (
            filteredItems.map((item) => (
              <ConnectorResourceRow
                key={item.id}
                item={item}
                isSelected={selectedItemId != null && selectedItemId === item.id}
                hasSelectionSupport={selectedItemId !== undefined}
                onSelectItem={onSelectItem}
                rowIcon={rowIcon}
                kindBadgeClassName={kindBadgeClassName}
                configSummaryClassName={configSummaryClassName}
                resourcePluralLabel={resourcePluralLabel}
                editFormAriaLabel={editFormAriaLabel}
                idPrefix={idPrefix}
                testButtonLabel={testButtonLabel}
                canRegister={canRegister}
                keysById={keysById}
                crud={crud}
                renderFields={renderFields}
                renderSetupGuide={renderSetupGuide}
                getAutoHighlightSection={getAutoHighlightSection}
                renderRowExtra={renderRowExtra}
                pipelineUsageCount={getPipelineUsageCount?.(item)}
                onOpenPipelines={onOpenPipelines}
                isGuideVisible={isGuideVisible}
                onRequestDelete={onRequestDelete}
                onCreateSecret={onCreateSecret}
                onCreateSshTunnelSecret={onCreateSshTunnelSecret}
              />
            ))
          )}
        </AsyncSection>
      </div>
    </section>
  );
}
