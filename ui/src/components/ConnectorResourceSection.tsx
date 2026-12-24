import { useRef, type ComponentType, type ReactNode, type RefObject } from 'react';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import type { SecretRef } from '../api/types';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import { AsyncSection } from './AsyncSection';
import { TestResultBox } from './ConnectorFormFields';
import { EmptyState, type EmptyStateIconComponent } from './EmptyState';
import { ActionButton, FormErrorSummary, OutlinedButton } from './FormControls';
import { InlineDisclosure } from './InlineDisclosure';
import { SampleBadge } from './StatusBadge';
import type { ConnectorFieldErrors, ConnectorResourceCrudState } from './useConnectorResourceCrud';

export interface ConnectorResourceItem {
  id: string;
  name: string;
  kind: string;
  config: unknown;
  secret_id?: string | null;
  ssh_tunnel_secret_id?: string | null;
  is_sample?: boolean;
}

interface ConnectorFieldRenderProps<TForm> {
  mode: 'add' | 'edit';
  idPrefix: string;
  value: TForm;
  onChange: (next: TForm) => void;
  fieldErrors: ConnectorFieldErrors;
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

export interface ConnectorResourceSectionProps<
  TItem extends ConnectorResourceItem,
  TForm extends { secretId: string },
> {
  headingId: string;
  headingRef?: RefObject<HTMLHeadingElement | null>;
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
  renderFields: (props: ConnectorFieldRenderProps<TForm>) => ReactNode;
  renderRowExtra?: (item: TItem) => ReactNode;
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

function configSummary(config: unknown): string {
  if (config === null || typeof config !== 'object') return '—';
  const record = config as Record<string, unknown>;
  const entries = Object.entries(record).filter(([k]) => !SSH_TUNNEL_SUMMARY_KEYS.has(k));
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
  return key ? `${key.name} (v${key.version})` : secretId;
}

function ConnectorResourceRow<
  TItem extends ConnectorResourceItem,
  TForm extends { secretId: string },
>({
  item,
  isSelected,
  hasSelectionSupport,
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
  renderRowExtra,
  onRequestDelete,
  onCreateSecret,
  onCreateSshTunnelSecret,
}: {
  item: TItem;
  isSelected: boolean;
  hasSelectionSupport: boolean;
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
  renderRowExtra?: (item: TItem) => ReactNode;
  onRequestDelete: (item: TItem) => void;
  onCreateSecret: (mode: 'add' | 'edit') => void;
  onCreateSshTunnelSecret?: (mode: 'add' | 'edit') => void;
}) {
  const rowTestButtonRef = useRef<HTMLButtonElement | null>(null);
  const editTestButtonRef = useRef<HTMLButtonElement | null>(null);

  const isEditing = crud.editingId === item.id;
  const isProbingRow = crud.probingId === item.id;
  const isSample = item.is_sample === true;
  const sampleTestDisabledReason =
    'Synthetic sample connectors use local fixtures and cannot run live probes.';
  const rowProbe = crud.rowProbes[item.id];
  const rowProbeError = crud.rowProbeErrors[item.id];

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
                <span className="text-sm font-semibold text-slate-900">{item.name}</span>
                {item.is_sample && <SampleBadge />}
                <span
                  className={`rounded px-1.5 py-0.5 text-[11px] font-mono ${kindBadgeClassName}`}
                >
                  {item.kind}
                </span>
              </div>
              {renderRowExtra?.(item)}
              <div
                className={`mt-1 text-xs font-mono whitespace-normal break-words [overflow-wrap:anywhere] ${configSummaryClassName}`}
              >
                {configSummary(item.config)}
              </div>
              {item.secret_id && (
                <div className="mt-1 text-xs text-slate-500">
                  Secret:{' '}
                  <span className="font-mono">{formatSecretLabel(item.secret_id, keysById)}</span>
                </div>
              )}
              {item.ssh_tunnel_secret_id && (
                <div className="mt-0.5 text-xs text-slate-500">
                  SSH Tunnel Secret:{' '}
                  <span className="font-mono">
                    {formatSecretLabel(item.ssh_tunnel_secret_id, keysById)}
                  </span>
                </div>
              )}
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <OutlinedButton
                ref={rowTestButtonRef}
                disabled={!canRegister || isSample || isProbingRow}
                disabledReason={
                  isSample
                    ? sampleTestDisabledReason
                    : !canRegister
                      ? `Testing ${resourcePluralLabel} requires the Operator or Admin role.`
                      : undefined
                }
                onClick={() => crud.handleTestRow(item.id)}
                aria-label={`Test ${item.name}`}
                className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium"
              >
                {isProbingRow && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
                Test
              </OutlinedButton>
              <OutlinedButton
                {...triggerProps}
                disabled={!canRegister}
                disabledReason={`Editing ${resourcePluralLabel} requires the Operator or Admin role.`}
                onClick={toggle}
                aria-label={`Edit ${item.name}`}
                className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                  isEditOpen ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : ''
                }`}
              >
                Edit
              </OutlinedButton>
              <OutlinedButton
                tone="danger"
                disabled={!canRegister}
                disabledReason={`Deleting ${resourcePluralLabel} requires the Operator or Admin role.`}
                onClick={() => onRequestDelete(item)}
                aria-label={`Delete ${item.name}`}
                className="inline-flex items-center justify-center rounded-md p-1.5"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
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
              <form
                onSubmit={(e) => crud.handleSaveEdit(e, item.id)}
                noValidate
                aria-label={`${editFormAriaLabel} ${item.name}`}
                className="mt-3.5 rounded-lg border border-slate-200 bg-slate-50/80 p-4 space-y-3.5"
              >
                {renderFields({
                  mode: 'edit',
                  idPrefix: `edit-${idPrefix}-${item.id}`,
                  value: crud.editForm,
                  onChange: crud.handleEditFormChange,
                  fieldErrors: crud.editFieldErrors,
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
                    retrying={crud.isTesting}
                    onSaveWithoutLiveVerification={() =>
                      void crud.handleSaveEditWithoutLiveVerification(item.id)
                    }
                    savingWithoutLiveVerification={crud.isUpdating}
                  />
                )}
                <div className="flex flex-wrap justify-end gap-2 pt-1">
                  <OutlinedButton
                    onClick={crud.handleCancelEdit}
                    disabled={crud.isTesting || crud.isUpdating}
                    className="rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                  >
                    Cancel
                  </OutlinedButton>
                  <OutlinedButton
                    ref={editTestButtonRef}
                    onClick={crud.handleTestEdit}
                    disabled={isSample || crud.isTesting || crud.isUpdating}
                    disabledReason={isSample ? sampleTestDisabledReason : undefined}
                    className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                  >
                    {crud.isTesting && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    )}
                    {testButtonLabel}
                  </OutlinedButton>
                  <ActionButton
                    type="submit"
                    disabled={crud.isTesting}
                    pending={crud.isUpdating}
                    pendingLabel="Saving…"
                    className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
                  >
                    Save Changes
                  </ActionButton>
                </div>
              </form>
            </div>
          )}
        </div>
      )}
    </InlineDisclosure>
  );
}

export function ConnectorResourceSection<
  TItem extends ConnectorResourceItem,
  TForm extends { secretId: string },
>({
  headingId,
  headingRef,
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
  renderFields,
  renderRowExtra,
  onRequestDelete,
  onCreateSecret,
  onCreateSshTunnelSecret,
}: ConnectorResourceSectionProps<TItem, TForm>) {
  const addTestButtonRef = useRef<HTMLButtonElement | null>(null);

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-xl border border-slate-200 bg-white shadow-xs"
    >
      <InlineDisclosure open={crud.showForm} onOpenChange={crud.handleAddDisclosureChange}>
        {({ open, triggerProps, panelProps, toggle }) => (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 sm:px-5 py-3.5 sm:py-4">
              <div className="flex items-center gap-2.5 min-w-0">
                <HeaderIcon className="h-5 w-5 text-indigo-600 shrink-0" aria-hidden={true} />
                <div className="min-w-0">
                  <h2
                    id={headingId}
                    ref={headingRef}
                    tabIndex={headingRef ? -1 : undefined}
                    className="text-base font-semibold text-slate-900 focus:outline-none focus-visible:outline-2 focus-visible:outline-solid"
                  >
                    {title}
                  </h2>
                  <p className="text-xs text-slate-500">{subtitle}</p>
                </div>
              </div>
              <ActionButton
                {...triggerProps}
                disabled={!canRegister}
                disabledReason={`Registering ${resourcePluralLabel} requires the Operator or Admin role.`}
                onClick={toggle}
                icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                className="rounded-full px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0"
              >
                {addButtonLabel}
              </ActionButton>
            </div>

            {open && (
              <div {...panelProps}>
                <form
                  onSubmit={crud.handleCreate}
                  noValidate
                  className="border-b border-slate-200 bg-slate-50 px-5 py-4 space-y-3.5"
                  aria-label={addFormAriaLabel}
                >
                  {renderFields({
                    mode: 'add',
                    idPrefix: `add-${idPrefix}`,
                    value: crud.addForm,
                    onChange: crud.handleAddFormChange,
                    fieldErrors: crud.addFieldErrors,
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
                      retrying={crud.isTesting}
                      onSaveWithoutLiveVerification={() =>
                        void crud.handleCreateWithoutLiveVerification()
                      }
                      savingWithoutLiveVerification={crud.isCreating}
                    />
                  )}
                  <div className="flex flex-wrap justify-end gap-2">
                    <OutlinedButton
                      onClick={() => crud.handleAddDisclosureChange(false)}
                      className="rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                    >
                      Cancel
                    </OutlinedButton>
                    <OutlinedButton
                      ref={addTestButtonRef}
                      onClick={crud.handleTestAdd}
                      disabled={crud.isTesting || crud.isCreating}
                      className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium hover:bg-slate-100"
                    >
                      {crud.isTesting && (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      )}
                      {testButtonLabel}
                    </OutlinedButton>
                    <ActionButton
                      type="submit"
                      disabled={crud.isTesting}
                      pending={crud.isCreating}
                      pendingLabel="Saving…"
                      className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
                    >
                      {saveAddButtonLabel}
                    </ActionButton>
                  </div>
                </form>
              </div>
            )}
          </>
        )}
      </InlineDisclosure>

      <div className="divide-y divide-slate-100">
        <AsyncSection
          isLoading={isLoading}
          error={error}
          isEmpty={items.length === 0}
          onRetry={onRetry}
          isRetrying={isFetching}
          loadingLabel={loadingLabel}
          loadingClassName="px-5 py-6"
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
                      onClick: () => crud.setShowForm(true),
                      variant: emptyState.actionVariant,
                    }
                  : undefined
              }
              secondaryAction={canRegister ? emptyState.secondaryAction : undefined}
            />
          }
        >
          {items.map((item) => (
            <ConnectorResourceRow
              key={item.id}
              item={item}
              isSelected={selectedItemId != null && selectedItemId === item.id}
              hasSelectionSupport={selectedItemId !== undefined}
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
              renderRowExtra={renderRowExtra}
              onRequestDelete={onRequestDelete}
              onCreateSecret={onCreateSecret}
              onCreateSshTunnelSecret={onCreateSshTunnelSecret}
            />
          ))}
        </AsyncSection>
      </div>
    </section>
  );
}
