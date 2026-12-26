import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type SubmitEvent,
} from 'react';
import { AlertTriangle, Plus, Trash2, Users } from 'lucide-react';
import { errorMessage } from '../../api/client';
import { useCreateRole, useDeleteRole, useRoles, useUpdateRole } from '../../api/hooks';
import type { Permission, PermissionInfo, RoleRecord } from '../../api/types';
import { AsyncSection } from '../../components/AsyncSection';
import { EmptyState } from '../../components/EmptyState';
import {
  ActionButton,
  FormField,
  OutlinedButton,
  TextInput,
  focusFieldById,
} from '../../components/FormControls';
import { InlineConfirmAction } from '../../components/InlineConfirmAction';
import { InlineDisclosure } from '../../components/InlineDisclosure';
import { LiveStatusRegion } from '../../components/LiveStatusRegion';
import { useLiveAnnounce } from '../../context/LiveAnnouncerContext';
import {
  sameStringSet,
  type RegisterDirtyGuard,
  type RequestNavigation,
} from '../../lib/dirtyGuard';
import { formatTimestamp } from '../../lib/format';
import { useDismissFocusRestore } from '../../lib/useDismissFocusRestore';
import {
  ConcurrentUpdateBanner,
  HIGH_RISK_PERMISSIONS,
  HighRiskConfirmationBanner,
  InlineErrorAlert,
  PermissionMatrixGrid,
  groupPermissions,
  type FeedbackMessage,
} from './shared';

interface RoleBaseline {
  display_name: string;
  description: string;
  permissions: Permission[];
}

function snapshotRole(role: RoleRecord): RoleBaseline {
  return {
    display_name: role.display_name,
    description: role.description,
    permissions: [...role.permissions],
  };
}

export interface RolesTabProps {
  permissions: readonly PermissionInfo[];
  selectedRoleId?: string | null;
  onSelectRole?: (roleId: string | null) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
}

export function RolesTab({
  permissions,
  selectedRoleId: routeRoleId = null,
  onSelectRole,
  onRegisterDirtyGuard,
  onRequestNavigation,
}: RolesTabProps) {
  const rolesQuery = useRoles(true);
  const createRole = useCreateRole();
  const updateRole = useUpdateRole();
  const deleteRole = useDeleteRole();

  const roles = useMemo(() => rolesQuery.data ?? [], [rolesQuery.data]);
  const [localSelectedRoleId, setLocalSelectedRoleId] = useState<string | null>(routeRoleId);
  const selectedRoleId = onSelectRole ? routeRoleId : localSelectedRoleId;
  const selectRole = (roleId: string | null) => {
    setLocalSelectedRoleId(roleId);
    onSelectRole?.(roleId);
  };
  const guardAction = (action: () => void) => {
    if (onRequestNavigation) {
      onRequestNavigation(action);
    } else {
      action();
    }
  };
  const [showCreate, setShowCreate] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackMessage | null>(null);
  const [isEditorDirty, setIsEditorDirty] = useState(false);
  const [lastActiveRole, setLastActiveRole] = useState<RoleRecord | null>(null);
  const [selfDeletedRoleId, setSelfDeletedRoleId] = useState<string | null>(null);
  const feedbackRef = useRef<HTMLDivElement | null>(null);
  const rolesHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const shouldFocusFeedbackRef = useRef(false);

  useEffect(() => {
    if (shouldFocusFeedbackRef.current && feedback && feedbackRef.current) {
      shouldFocusFeedbackRef.current = false;
      feedbackRef.current.focus();
    }
  }, [feedback]);

  const liveSelectedRole = roles.find((r) => r.id === selectedRoleId) ?? roles[0] ?? null;
  const isDeletedByOtherAdmin = Boolean(
    rolesQuery.isSuccess &&
    isEditorDirty &&
    lastActiveRole &&
    selfDeletedRoleId !== lastActiveRole.id &&
    !roles.some((r) => r.id === lastActiveRole.id),
  );
  const selectedRole = isDeletedByOtherAdmin ? lastActiveRole : liveSelectedRole;

  if (!isDeletedByOtherAdmin && liveSelectedRole && liveSelectedRole !== lastActiveRole) {
    setLastActiveRole(liveSelectedRole);
  }
  if (selfDeletedRoleId && roles.every((r) => r.id !== selfDeletedRoleId)) {
    setSelfDeletedRoleId(null);
  }

  return (
    <AsyncSection
      isLoading={rolesQuery.isLoading}
      error={rolesQuery.error}
      onRetry={() => void rolesQuery.refetch()}
      isRetrying={rolesQuery.isFetching}
      loadingLabel="Loading role definitions…"
      loadingVariant="list"
      loadingCount={4}
      errorTitle="Unable to load roles."
      errorFallback="Could not load roles."
    >
      <div className="space-y-4">
        <InlineDisclosure open={showCreate} onOpenChange={setShowCreate}>
          {({ open, triggerProps, panelProps, toggle }) => (
            <>
              <div>
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
                  <div>
                    <h2
                      ref={rolesHeadingRef}
                      tabIndex={-1}
                      className="text-base font-semibold text-slate-900 focus-ring-visible"
                    >
                      Role Definitions &amp; Permission Matrix
                    </h2>
                    <p className="text-xs text-slate-500">
                      Customize built-in roles or create custom roles. Shrinking permissions
                      immediately revokes active sessions for affected users.
                    </p>
                  </div>
                  <ActionButton
                    {...triggerProps}
                    tone="primary"
                    icon={<Plus className="h-4 w-4" aria-hidden="true" />}
                    onClick={() => {
                      toggle();
                      setFeedback(null);
                    }}
                    className="min-h-10 rounded-full px-4 py-2 text-sm font-semibold"
                  >
                    {open ? 'Close role form' : 'New custom role'}
                  </ActionButton>
                </div>

                <LiveStatusRegion
                  message={feedback?.text ?? null}
                  tone={feedback?.kind === 'err' ? 'error' : 'success'}
                  onDismiss={() => setFeedback(null)}
                  statusRef={feedbackRef}
                  testId="roles-status-region"
                  alertTestId="roles-alert-region"
                  className="mt-4"
                />
              </div>

              {open && (
                <div {...panelProps}>
                  <CreateRoleForm
                    permissions={permissions}
                    pending={createRole.isPending}
                    onSubmit={async (body) => {
                      const created = await createRole.mutateAsync(body);
                      selectRole(created.id);
                      setShowCreate(false);
                      setFeedback({
                        kind: 'ok',
                        text: `Created custom role "${created.display_name}" (${created.name}) with ${created.permissions.length} permission(s).`,
                      });
                    }}
                    onCancel={() => setShowCreate(false)}
                  />
                </div>
              )}
            </>
          )}
        </InlineDisclosure>

        {roles.length === 0 && !isDeletedByOtherAdmin ? (
          <EmptyState
            icon={Users}
            title="No role definitions found."
            description="Create a custom role to define granular permissions for console users."
            action={{
              label: 'New custom role',
              onClick: () => {
                setShowCreate(true);
                setFeedback(null);
              },
            }}
          />
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            <div role="group" className="lg:col-span-4 space-y-2" aria-label="Role list">
              {roles.map((role) => {
                const active = selectedRole?.id === role.id;
                return (
                  <button
                    key={role.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      if (role.id === selectedRole?.id) return;
                      guardAction(() => {
                        setIsEditorDirty(false);
                        setLastActiveRole(role);
                        selectRole(role.id);
                        setFeedback(null);
                      });
                    }}
                    className={`w-full text-left rounded-xl border p-3.5 transition-colors ${
                      active
                        ? 'border-indigo-500 bg-indigo-50/70'
                        : 'border-outline bg-white hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-sm text-slate-900">
                        {role.display_name}
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                          role.built_in
                            ? 'bg-slate-100 text-slate-700'
                            : 'bg-indigo-100 text-indigo-800'
                        }`}
                      >
                        {role.built_in ? 'Built-in' : 'Custom'}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-xs text-slate-500">
                      <span className="font-mono">{role.name}</span>
                      <span className="inline-flex items-center gap-1">
                        <Users className="h-3 w-3" aria-hidden="true" />
                        {role.user_count} · {role.permissions.length} perms
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="lg:col-span-8">
              {selectedRole && (
                <RolePermissionEditor
                  key={selectedRole.id}
                  role={selectedRole}
                  permissions={permissions}
                  saving={updateRole.isPending}
                  deleting={deleteRole.isPending}
                  deletedByOtherAdmin={isDeletedByOtherAdmin}
                  onDirtyChange={setIsEditorDirty}
                  onDismissDeletedRole={() => {
                    setIsEditorDirty(false);
                    setLastActiveRole(roles[0] ?? null);
                    selectRole(roles[0]?.id ?? null);
                    onRegisterDirtyGuard?.(null);
                  }}
                  onSave={async (body) => {
                    const updated = await updateRole.mutateAsync({ roleId: selectedRole.id, body });
                    setFeedback({
                      kind: 'ok',
                      text: `Saved permission matrix for "${updated.display_name}" (${updated.permissions.length} permissions).`,
                    });
                  }}
                  onDelete={async () => {
                    setSelfDeletedRoleId(selectedRole.id);
                    try {
                      await deleteRole.mutateAsync(selectedRole.id);
                      setIsEditorDirty(false);
                      setLastActiveRole(null);
                      selectRole(null);
                      shouldFocusFeedbackRef.current = true;
                      setFeedback({
                        kind: 'ok',
                        text: `Deleted custom role "${selectedRole.display_name}".`,
                      });
                    } catch (err) {
                      setSelfDeletedRoleId(null);
                      throw err;
                    }
                  }}
                  onRegisterDirtyGuard={onRegisterDirtyGuard}
                  deleteFallbackFocusRef={feedbackRef}
                  deletedBannerReturnFocusRef={rolesHeadingRef}
                />
              )}
            </div>
          </div>
        )}
      </div>
    </AsyncSection>
  );
}

interface CreateRoleFormProps {
  permissions: readonly PermissionInfo[];
  pending: boolean;
  onSubmit: (body: {
    name: string;
    display_name: string;
    description: string;
    permissions: Permission[];
  }) => Promise<void>;
  onCancel: () => void;
}

function CreateRoleForm({ permissions, pending, onSubmit, onCancel }: CreateRoleFormProps) {
  const [name, setName] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [description, setDescription] = useState('');
  const [selected, setSelected] = useState<Permission[]>(['catalog:read']);
  const [highRiskConfirmed, setHighRiskConfirmed] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{
    name?: string;
    displayName?: string;
    permissions?: string;
    highRisk?: string;
  }>({});
  const [error, setError] = useState<string | null>(null);
  const matrixRef = useRef<HTMLDivElement | null>(null);

  const grouped = useMemo(() => groupPermissions(permissions), [permissions]);
  const selectedHighRisk = selected.filter((p) => HIGH_RISK_PERMISSIONS.has(p));

  const togglePerm = (perm: Permission) => {
    setFieldErrors((prev) => (prev.permissions ? { ...prev, permissions: undefined } : prev));
    setSelected((prev) =>
      prev.includes(perm) ? prev.filter((item) => item !== perm) : [...prev, perm],
    );
  };

  const handleSubmit = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    const nextFieldErrors: {
      name?: string;
      displayName?: string;
      permissions?: string;
      highRisk?: string;
    } = {};
    if (!name.trim()) {
      nextFieldErrors.name = 'Role slug is required.';
    }
    if (!displayName.trim()) {
      nextFieldErrors.displayName = 'Display name is required.';
    }
    if (selected.length === 0) {
      nextFieldErrors.permissions = 'Select at least one permission.';
    }
    if (selectedHighRisk.length > 0 && !highRiskConfirmed) {
      nextFieldErrors.highRisk = 'Confirm including high-risk permissions in this custom role.';
    }
    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      if (nextFieldErrors.name) {
        focusFieldById('new-role-slug');
      } else if (nextFieldErrors.displayName) {
        focusFieldById('new-role-display-name');
      } else if (nextFieldErrors.permissions) {
        matrixRef.current
          ?.querySelector<HTMLInputElement>('input[type="checkbox"]:not(:disabled)')
          ?.focus();
      } else if (nextFieldErrors.highRisk) {
        focusFieldById('create-role-high-risk-confirm');
      }
      return;
    }
    setFieldErrors({});
    try {
      await onSubmit({
        name: name.trim(),
        display_name: displayName.trim(),
        description: description.trim(),
        permissions: selected,
      });
    } catch (err) {
      setError(errorMessage(err, 'Failed to create role.'));
    }
  };

  return (
    <form
      noValidate
      onSubmit={(e) => void handleSubmit(e)}
      aria-label="Create custom role"
      className="rounded-xl border border-indigo-200 bg-white p-5 space-y-4"
    >
      <h3 className="text-base font-semibold text-slate-900">New custom role</h3>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <FormField id="new-role-slug" label="Role slug (lowercase_snake)" error={fieldErrors.name}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="text"
              required
              placeholder="compliance_auditor"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (fieldErrors.name) {
                  setFieldErrors((prev) => ({ ...prev, name: undefined }));
                }
              }}
              className="mt-1 w-full rounded-lg px-3 py-2 text-sm font-mono"
            />
          )}
        </FormField>
        <FormField id="new-role-display-name" label="Display name" error={fieldErrors.displayName}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="text"
              required
              placeholder="Compliance Auditor"
              value={displayName}
              onChange={(e) => {
                setDisplayName(e.target.value);
                if (fieldErrors.displayName) {
                  setFieldErrors((prev) => ({ ...prev, displayName: undefined }));
                }
              }}
              className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
            />
          )}
        </FormField>
        <div>
          <label
            htmlFor="new-role-description"
            className="block text-xs font-medium text-slate-700"
          >
            Description
          </label>
          <TextInput
            id="new-role-description"
            type="text"
            placeholder="Inspects catalog, key metadata, and PQC audit logs"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
          />
        </div>
      </div>

      <PermissionMatrixGrid
        grouped={grouped}
        selected={selected}
        lockedPermissions={[]}
        onToggle={togglePerm}
        error={fieldErrors.permissions}
        gridRef={matrixRef}
      />

      <HighRiskConfirmationBanner
        permissions={selectedHighRisk}
        headingPrefix="High-risk permissions selected"
        confirmationLabel="I confirm creating a custom role with elevated high-risk permissions."
        confirmed={highRiskConfirmed}
        onConfirmedChange={(next) => {
          setHighRiskConfirmed(next);
          if (next && fieldErrors.highRisk) {
            setFieldErrors((prev) => ({ ...prev, highRisk: undefined }));
          }
        }}
        checkboxId="create-role-high-risk-confirm"
        error={fieldErrors.highRisk}
      />

      <InlineErrorAlert error={error} />

      <div className="flex flex-wrap items-center gap-2">
        <ActionButton
          type="submit"
          tone="primary"
          pending={pending}
          pendingLabel="Creating role…"
          className="min-h-10 rounded-full px-4 py-2 text-sm font-semibold"
        >
          Create role
        </ActionButton>
        <OutlinedButton onClick={onCancel} className="min-h-10 rounded-full px-4 py-2 text-sm">
          Cancel
        </OutlinedButton>
      </div>
    </form>
  );
}

interface RolePermissionEditorProps {
  role: RoleRecord;
  permissions: readonly PermissionInfo[];
  saving: boolean;
  deleting: boolean;
  deletedByOtherAdmin?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onDismissDeletedRole?: () => void;
  onSave: (body: {
    display_name: string;
    description: string;
    permissions: Permission[];
  }) => Promise<void>;
  onDelete: () => Promise<void>;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  deleteFallbackFocusRef?: RefObject<HTMLElement | null>;
  deletedBannerReturnFocusRef?: RefObject<HTMLElement | null>;
}

function RolePermissionEditor({
  role,
  permissions,
  saving,
  deleting,
  deletedByOtherAdmin = false,
  onDirtyChange,
  onDismissDeletedRole,
  onSave,
  onDelete,
  onRegisterDirtyGuard,
  deleteFallbackFocusRef,
  deletedBannerReturnFocusRef,
}: RolePermissionEditorProps) {
  const announce = useLiveAnnounce();
  const [baseline, setBaseline] = useState<RoleBaseline>(() => snapshotRole(role));
  const [displayName, setDisplayName] = useState(role.display_name);
  const [description, setDescription] = useState(role.description);
  const [selected, setSelected] = useState<Permission[]>([...role.permissions]);
  const [highRiskConfirmed, setHighRiskConfirmed] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{
    displayName?: string;
    permissions?: string;
    highRisk?: string;
  }>({});
  const [error, setError] = useState<string | null>(null);
  const matrixRef = useRef<HTMLDivElement | null>(null);
  const displayNameInputRef = useRef<HTMLInputElement | null>(null);
  const announcedDeletedRef = useRef(false);
  const armDeletedBannerFocus = useDismissFocusRestore({
    isVisible: deletedByOtherAdmin,
    returnFocusRef: deletedBannerReturnFocusRef,
    restoreOnUnmount: true,
  });

  const grouped = useMemo(() => groupPermissions(permissions), [permissions]);
  const lockedPermissions: Permission[] =
    role.name === 'admin' ? ['users:manage', 'roles:manage'] : [];

  const isDirty =
    displayName !== baseline.display_name ||
    description !== baseline.description ||
    !sameStringSet(selected, baseline.permissions);
  const armDiscardEditsFocus = useDismissFocusRestore({
    isVisible: isDirty && !deletedByOtherAdmin,
    returnFocusRef: displayNameInputRef,
  });

  const serverDiffersFromBaseline =
    !deletedByOtherAdmin &&
    (role.display_name !== baseline.display_name ||
      role.description !== baseline.description ||
      !sameStringSet(role.permissions, baseline.permissions));

  if (!isDirty && serverDiffersFromBaseline) {
    setBaseline(snapshotRole(role));
    setDisplayName(role.display_name);
    setDescription(role.description);
    setSelected([...role.permissions]);
    setHighRiskConfirmed(false);
    setFieldErrors({});
  }

  const hasConflict = isDirty && serverDiffersFromBaseline;

  const newlyGrantedHighRisk = selected.filter(
    (p) => HIGH_RISK_PERMISSIONS.has(p) && !role.permissions.includes(p),
  );
  const shrunk = role.permissions.some((p) => !selected.includes(p));

  const saveDisabledReason = deletedByOtherAdmin
    ? 'This role was deleted by another administrator and can no longer be saved.'
    : displayName.trim().length === 0
      ? 'Display name is required before saving.'
      : selected.length === 0
        ? 'Role must retain at least one permission.'
        : newlyGrantedHighRisk.length > 0 && !highRiskConfirmed
          ? 'Confirm adding new high-risk permissions before saving.'
          : undefined;
  const canSave = saveDisabledReason === undefined;

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    return () => onDirtyChange?.(false);
  }, [onDirtyChange]);

  useEffect(() => {
    if (deletedByOtherAdmin && !announcedDeletedRef.current) {
      announcedDeletedRef.current = true;
      announce(
        `Role deleted by another admin. ${role.display_name} was deleted while you were editing.`,
      );
    } else if (!deletedByOtherAdmin) {
      announcedDeletedRef.current = false;
    }
  }, [deletedByOtherAdmin, announce, role.display_name]);

  const reloadLatest = useCallback(() => {
    setBaseline(snapshotRole(role));
    setDisplayName(role.display_name);
    setDescription(role.description);
    setSelected([...role.permissions]);
    setHighRiskConfirmed(false);
    setFieldErrors({});
    setError(null);
  }, [role]);

  const keepMyEdits = useCallback(() => {
    setBaseline(snapshotRole(role));
  }, [role]);

  const discardEdits = useCallback(() => {
    armDiscardEditsFocus();
    reloadLatest();
  }, [armDiscardEditsFocus, reloadLatest]);

  const saveRoleChanges = useCallback(async () => {
    if (deletedByOtherAdmin) {
      const msg = 'This role was deleted by another administrator and can no longer be saved.';
      setError(msg);
      throw new Error(msg);
    }
    setError(null);
    const trimmedDisplay = displayName.trim();
    const trimmedDescription = description.trim();
    if (!trimmedDisplay) {
      const msg = 'Display name is required.';
      setError(msg);
      throw new Error(msg);
    }
    if (selected.length === 0) {
      const msg = 'Role must retain at least one permission.';
      setError(msg);
      throw new Error(msg);
    }
    if (newlyGrantedHighRisk.length > 0 && !highRiskConfirmed) {
      const msg = 'Confirm adding new high-risk permissions before saving.';
      setError(msg);
      throw new Error(msg);
    }
    await onSave({
      display_name: trimmedDisplay,
      description: trimmedDescription,
      permissions: selected,
    });
    setBaseline({
      display_name: trimmedDisplay,
      description: trimmedDescription,
      permissions: [...selected],
    });
    setDisplayName(trimmedDisplay);
    setDescription(trimmedDescription);
    setHighRiskConfirmed(false);
  }, [
    deletedByOtherAdmin,
    displayName,
    description,
    selected,
    newlyGrantedHighRisk.length,
    highRiskConfirmed,
    onSave,
  ]);

  const saveRoleRef = useRef(saveRoleChanges);
  const discardEditsRef = useRef(discardEdits);

  useEffect(() => {
    saveRoleRef.current = saveRoleChanges;
    discardEditsRef.current = discardEdits;
  }, [saveRoleChanges, discardEdits]);

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!isDirty) {
      onRegisterDirtyGuard(null);
      return;
    }
    onRegisterDirtyGuard({
      title: 'Unsaved role changes',
      description: (
        <>
          You have unsaved edits on <strong>{role.display_name}</strong>. Save them, discard them,
          or stay on this role?
        </>
      ),
      saveLabel: 'Save & continue',
      canSave,
      saveDisabledReason,
      discard: () => discardEditsRef.current(),
      save: () => saveRoleRef.current(),
    });
    return () => onRegisterDirtyGuard(null);
  }, [isDirty, onRegisterDirtyGuard, role.display_name, canSave, saveDisabledReason]);

  const togglePerm = (perm: Permission) => {
    if (lockedPermissions.includes(perm)) return;
    setFieldErrors((prev) => (prev.permissions ? { ...prev, permissions: undefined } : prev));
    setSelected((prev) =>
      prev.includes(perm) ? prev.filter((item) => item !== perm) : [...prev, perm],
    );
  };

  const handleSubmit = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    const nextFieldErrors: { displayName?: string; permissions?: string; highRisk?: string } = {};
    if (!displayName.trim()) {
      nextFieldErrors.displayName = 'Display name is required.';
    }
    if (selected.length === 0) {
      nextFieldErrors.permissions = 'Role must retain at least one permission.';
    }
    if (newlyGrantedHighRisk.length > 0 && !highRiskConfirmed) {
      nextFieldErrors.highRisk = 'Confirm adding new high-risk permissions before saving.';
    }
    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      if (nextFieldErrors.displayName) {
        focusFieldById('edit-role-display');
      } else if (nextFieldErrors.permissions) {
        matrixRef.current
          ?.querySelector<HTMLInputElement>('input[type="checkbox"]:not(:disabled)')
          ?.focus();
      } else if (nextFieldErrors.highRisk) {
        focusFieldById(`edit-role-high-risk-confirm-${role.id}`);
      }
      return;
    }
    setFieldErrors({});
    try {
      await saveRoleChanges();
    } catch (err) {
      setError(errorMessage(err, 'Could not update role.'));
    }
  };

  return (
    <form
      noValidate
      onSubmit={(e) => void handleSubmit(e)}
      aria-label={`Edit role ${role.name}`}
      className="rounded-xl border border-slate-200 bg-white p-5 space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-slate-900">{role.display_name}</h3>
            <span className="font-mono text-xs text-slate-500">{role.name}</span>
            {isDirty && (
              <span
                data-testid="role-unsaved-changes-badge"
                className="rounded-full border border-amber-300 bg-amber-100 px-2.5 py-0.5 text-[11px] font-semibold text-amber-900"
              >
                Unsaved changes
              </span>
            )}
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            Assigned to {role.user_count} user(s) · Updated {formatTimestamp(role.updated_at)}
          </p>
        </div>

        {!role.built_in && !deletedByOtherAdmin && (
          <div>
            <InlineConfirmAction
              confirming={confirmDelete}
              onConfirmingChange={setConfirmDelete}
              triggerLabel="Delete role"
              triggerIcon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
              triggerDisabled={role.user_count > 0}
              triggerTitle={
                role.user_count > 0
                  ? 'Reassign users from this role before deleting'
                  : 'Delete custom role'
              }
              confirmGroupLabel={`Confirm delete role ${role.name}`}
              pending={deleting}
              onConfirm={async () => {
                try {
                  await onDelete();
                } catch (err) {
                  setError(errorMessage(err));
                  throw err;
                }
              }}
              fallbackFocusRef={deleteFallbackFocusRef}
            />
          </div>
        )}
      </div>

      {deletedByOtherAdmin && (
        <div
          role="region"
          aria-label="Deleted role notice"
          data-testid="role-deleted-banner"
          className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-950"
        >
          <div className="flex items-start sm:items-center gap-2.5 min-w-0 flex-1">
            <AlertTriangle
              className="h-4 w-4 text-amber-700 shrink-0 mt-0.5 sm:mt-0"
              aria-hidden="true"
            />
            <p className="leading-relaxed">
              <strong className="font-semibold">Role deleted by another admin</strong> — Another
              administrator deleted &ldquo;{role.display_name}&rdquo; while you were editing. Your
              unsaved edits are preserved below for reference, but can no longer be saved to this
              role.
            </p>
          </div>
          {onDismissDeletedRole && (
            <OutlinedButton
              onClick={() => {
                armDeletedBannerFocus();
                onDismissDeletedRole();
              }}
              className="min-h-8 rounded-full border-amber-400! bg-white! px-3.5 py-1 text-xs font-semibold text-amber-950! hover:bg-amber-100!"
            >
              Return to roles
            </OutlinedButton>
          )}
        </div>
      )}

      {hasConflict && (
        <ConcurrentUpdateBanner
          testId="role-conflict-banner"
          message={`Another administrator updated ${role.display_name} while you were editing.`}
          onReloadLatest={reloadLatest}
          onKeepEdits={keepMyEdits}
          disabled={saving}
          restoreFocusTo={displayNameInputRef}
        />
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <FormField id="edit-role-display" label="Display name" error={fieldErrors.displayName}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              ref={displayNameInputRef}
              type="text"
              required
              value={displayName}
              onChange={(e) => {
                setDisplayName(e.target.value);
                if (fieldErrors.displayName) {
                  setFieldErrors((prev) => ({ ...prev, displayName: undefined }));
                }
              }}
              className="mt-1 w-full rounded-lg px-3 py-1.5 text-sm"
            />
          )}
        </FormField>
        <div>
          <label htmlFor="edit-role-desc" className="block text-xs font-medium text-slate-700">
            Description
          </label>
          <TextInput
            id="edit-role-desc"
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="mt-1 w-full rounded-lg px-3 py-1.5 text-sm"
          />
        </div>
      </div>

      <PermissionMatrixGrid
        grouped={grouped}
        selected={selected}
        lockedPermissions={lockedPermissions}
        onToggle={togglePerm}
        error={fieldErrors.permissions}
        gridRef={matrixRef}
      />

      {shrunk && role.user_count > 0 && (
        <div className="rounded-xl border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-900">
          Removing permissions from this role will immediately revoke active sessions for{' '}
          {role.user_count} assigned user(s).
        </div>
      )}

      <HighRiskConfirmationBanner
        permissions={newlyGrantedHighRisk}
        headingPrefix="Adding high-risk permissions"
        confirmationLabel={`I confirm adding elevated high-risk permissions to ${role.display_name}.`}
        confirmed={highRiskConfirmed}
        onConfirmedChange={(next) => {
          setHighRiskConfirmed(next);
          if (next && fieldErrors.highRisk) {
            setFieldErrors((prev) => ({ ...prev, highRisk: undefined }));
          }
        }}
        checkboxId={`edit-role-high-risk-confirm-${role.id}`}
        error={fieldErrors.highRisk}
      />

      <InlineErrorAlert error={error} />

      <div className="flex flex-wrap items-center gap-2">
        <ActionButton
          type="submit"
          tone="primary"
          disabled={!isDirty || deletedByOtherAdmin}
          pending={saving}
          pendingLabel="Saving permissions…"
          className="min-h-10 rounded-full px-5 py-2 text-sm font-semibold"
        >
          Save role permissions
        </ActionButton>
        {isDirty && !deletedByOtherAdmin && (
          <OutlinedButton
            onClick={discardEdits}
            disabled={saving}
            className="min-h-10 rounded-full px-4 py-2 text-sm font-medium"
          >
            Discard edits
          </OutlinedButton>
        )}
      </div>
    </form>
  );
}
