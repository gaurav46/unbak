import { Trash } from 'lucide-react';
import { useMemo, useRef, useState, type ReactNode, type SubmitEvent } from 'react';
import { errorMessage } from '../../api/client';
import { OutlinedButton } from '../../components/FormControls';
import { LoadingStatus } from '../../components/LiveStatusRegion';
import {
  PickerQueryState,
  QueryBackedSelect,
  type PickerQueryLike,
} from '../../components/PickerQueryState';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { formatRoleLabel } from '../../context/SessionContext';
import { useListRemovalFocus } from '../../lib/useDismissFocusRestore';

interface RoleBindingOption {
  id: string;
  label: string;
}

interface RoleBindingRow {
  id: string;
  primaryText: string;
  secondaryText: string;
  roles: readonly string[];
  editAriaLabel: string;
  removeAriaLabel: string;
}

interface WorkspaceRoleBindingCopy {
  sectionAriaLabel: string;
  heading: string;
  singularCountLabel: string;
  pluralCountLabel: string;
  selectLabel: string;
  selectPlaceholder: string;
  pickerLoadingLabel: string;
  pickerErrorTitle: string;
  pickerErrorFallback: string;
  rolesGroupAriaLabel: string;
  submitLabel: string;
  detailLoadingLabel: string;
  detailErrorTitle: string;
  detailErrorFallback: string;
  emptyState: string;
  updatedNotice: string;
  updateErrorFallback: string;
  removedNotice: string;
  removeErrorFallback: string;
}

interface WorkspaceRoleBindingSectionProps {
  workspaceId: string | null;
  selectId: string;
  icon: ReactNode;
  options: readonly RoleBindingOption[];
  rows: readonly RoleBindingRow[];
  roleOptions: readonly string[];
  defaultRole: string;
  hasDetail: boolean;
  pickerQuery: PickerQueryLike;
  rolesQuery: PickerQueryLike;
  detailQuery: PickerQueryLike;
  isSaving: boolean;
  resetNonce?: number;
  onSaveRoles: (workspaceId: string, targetId: string, roles: string[]) => Promise<unknown>;
  onRemoveBinding: (workspaceId: string, targetId: string) => Promise<unknown>;
  onError: (message: string | null) => void;
  onNotice: (message: string) => void;
  copy: WorkspaceRoleBindingCopy;
}

function toggleRoleSelection(current: readonly string[], role: string): string[] {
  return current.includes(role) ? current.filter((item) => item !== role) : [...current, role];
}

function dedupeRoles(selected: readonly string[]): string[] {
  const ordered: string[] = [];
  for (const role of selected) {
    if (!ordered.includes(role)) {
      ordered.push(role);
    }
  }
  return ordered;
}

export function WorkspaceRoleBindingSection({
  workspaceId,
  selectId,
  icon,
  options,
  rows,
  roleOptions,
  defaultRole,
  hasDetail,
  pickerQuery,
  rolesQuery,
  detailQuery,
  isSaving,
  resetNonce = 0,
  onSaveRoles,
  onRemoveBinding,
  onError,
  onNotice,
  copy,
}: WorkspaceRoleBindingSectionProps) {
  const selectRef = useRef<HTMLSelectElement | null>(null);
  const rolesGroupRef = useRef<HTMLDivElement | null>(null);

  const [selectedTargetId, setSelectedTargetId] = useState('');
  const [selectedRoles, setSelectedRoles] = useState<string[]>(() => [defaultRole]);
  const [prevResetNonce, setPrevResetNonce] = useState(resetNonce);

  const resolvedDefaultRole = roleOptions.includes(defaultRole)
    ? defaultRole
    : (roleOptions[0] ?? defaultRole);

  if (resetNonce !== prevResetNonce) {
    setPrevResetNonce(resetNonce);
    setSelectedTargetId('');
    setSelectedRoles([resolvedDefaultRole]);
  }

  const selectedExisting = selectedTargetId
    ? (rows.find((row) => row.id === selectedTargetId) ?? null)
    : null;

  const roleChoices = useMemo(
    () => [...roleOptions, ...selectedRoles.filter((role) => !roleOptions.includes(role))],
    [roleOptions, selectedRoles],
  );

  const removalFocus = useListRemovalFocus({
    itemCount: rows.length,
    fallbackRef: selectRef,
  });

  const handleSelectTarget = (nextTargetId: string) => {
    setSelectedTargetId(nextTargetId);
    const existing = rows.find((row) => row.id === nextTargetId);
    setSelectedRoles(
      existing && existing.roles.length > 0 ? [...existing.roles] : [resolvedDefaultRole],
    );
  };

  const handleEditRow = (targetId: string, currentRoles: readonly string[]) => {
    setSelectedTargetId(targetId);
    setSelectedRoles(currentRoles.length > 0 ? [...currentRoles] : [resolvedDefaultRole]);
    const firstCheckbox = rolesGroupRef.current?.querySelector<HTMLInputElement>(
      'input[type="checkbox"]:not(:disabled)',
    );
    if (firstCheckbox) {
      firstCheckbox.focus();
    } else {
      selectRef.current?.focus();
    }
  };

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const rolesToSubmit = dedupeRoles(selectedRoles);
    if (!workspaceId || !selectedTargetId || rolesToSubmit.length === 0) return;
    onError(null);
    try {
      await onSaveRoles(workspaceId, selectedTargetId, rolesToSubmit);
      setSelectedTargetId('');
      setSelectedRoles([resolvedDefaultRole]);
      onNotice(copy.updatedNotice);
    } catch (err) {
      onError(errorMessage(err, copy.updateErrorFallback));
    }
  };

  const handleRemove = async (targetId: string, index: number) => {
    if (!workspaceId) return;
    onError(null);
    removalFocus.armRemovalFocus(index);
    try {
      await onRemoveBinding(workspaceId, targetId);
      onNotice(copy.removedNotice);
    } catch (err) {
      removalFocus.cancelRemovalFocus();
      onError(errorMessage(err, copy.removeErrorFallback));
    }
  };

  return (
    <section className="space-y-3" aria-label={copy.sectionAriaLabel}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {icon}
          <h4 className="text-sm font-semibold text-on-surface">{copy.heading}</h4>
        </div>
        {!detailQuery.isLoading && !detailQuery.error && hasDetail && (
          <span className="text-xs text-on-surface-variant tabular-nums">
            {rows.length} {rows.length === 1 ? copy.singularCountLabel : copy.pluralCountLabel}
          </span>
        )}
      </div>
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/60 p-3.5"
      >
        <div>
          <label
            className="mb-1 block text-xs font-medium text-on-surface-variant"
            htmlFor={selectId}
          >
            {copy.selectLabel}
          </label>
          <QueryBackedSelect
            ref={selectRef}
            id={selectId}
            value={selectedTargetId}
            onChange={(e) => handleSelectTarget(e.target.value)}
            className="w-full rounded-lg px-2.5 py-1.5 text-sm"
            isLoading={pickerQuery.isLoading}
            error={pickerQuery.error}
            isFetching={pickerQuery.isFetching}
            onRetry={() => void pickerQuery.refetch()}
            loadingLabel={copy.pickerLoadingLabel}
            errorTitle={copy.pickerErrorTitle}
            errorFallback={copy.pickerErrorFallback}
          >
            <option value="">{copy.selectPlaceholder}</option>
            {options.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </QueryBackedSelect>
        </div>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            <span className="block text-xs font-medium text-on-surface-variant">
              Workspace roles
            </span>
            <PickerQueryState
              isLoading={rolesQuery.isLoading}
              error={rolesQuery.error}
              isFetching={rolesQuery.isFetching}
              onRetry={() => void rolesQuery.refetch()}
              loadingLabel="Loading roles…"
              errorTitle="Unable to load workspace roles."
              errorFallback="Could not load role options."
            >
              <div
                ref={rolesGroupRef}
                role="group"
                aria-label={copy.rolesGroupAriaLabel}
                className="flex flex-wrap items-center gap-1.5"
              >
                {roleChoices.map((role) => {
                  const checked = selectedRoles.includes(role);
                  return (
                    <label
                      key={role}
                      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                        checked
                          ? 'border-emerald-600 bg-emerald-50 text-emerald-900'
                          : 'border-outline bg-white text-on-surface-variant hover:bg-slate-50'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => setSelectedRoles((prev) => toggleRoleSelection(prev, role))}
                        className="h-3.5 w-3.5 rounded border-outline text-emerald-700 focus:ring-emerald-700"
                      />
                      <span>{formatRoleLabel(role)}</span>
                    </label>
                  );
                })}
              </div>
            </PickerQueryState>
          </div>
          <OutlinedButton
            type="submit"
            disabled={
              !selectedTargetId ||
              selectedRoles.length === 0 ||
              pickerQuery.isLoading ||
              Boolean(pickerQuery.error) ||
              rolesQuery.isLoading ||
              Boolean(rolesQuery.error)
            }
            pending={isSaving}
          >
            {selectedExisting ? 'Update roles' : copy.submitLabel}
          </OutlinedButton>
        </div>
      </form>

      <LoadingStatus active={detailQuery.isLoading} as="p" className="text-xs text-slate-600">
        {copy.detailLoadingLabel}
      </LoadingStatus>

      {!detailQuery.isLoading && detailQuery.error ? (
        <QueryErrorBanner
          compact
          error={detailQuery.error}
          title={copy.detailErrorTitle}
          fallback={copy.detailErrorFallback}
          onRetry={() => void detailQuery.refetch()}
          isRetrying={detailQuery.isFetching}
        />
      ) : !detailQuery.isLoading && !detailQuery.error && hasDetail ? (
        <div className="divide-y divide-slate-200 rounded-lg border border-slate-200">
          {rows.length === 0 ? (
            <p className="px-3 py-3 text-xs text-on-surface-variant">{copy.emptyState}</p>
          ) : (
            rows.map((row, index) => (
              <div
                key={row.id}
                className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="min-w-0">
                  <p className="font-medium text-on-surface">{row.primaryText}</p>
                  <p className="text-on-surface-variant">{row.secondaryText}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {row.roles.map((r) => (
                    <span
                      key={r}
                      className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                    >
                      {formatRoleLabel(r)}
                    </span>
                  ))}
                  <OutlinedButton
                    type="button"
                    size="sm"
                    aria-label={row.editAriaLabel}
                    onClick={() => handleEditRow(row.id, row.roles)}
                  >
                    Edit
                  </OutlinedButton>
                  <button
                    ref={removalFocus.getItemRef(index)}
                    type="button"
                    aria-label={row.removeAriaLabel}
                    onClick={() => void handleRemove(row.id, index)}
                    className="inline-flex min-h-6 min-w-6 items-center justify-center rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                  >
                    <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      ) : null}
    </section>
  );
}
