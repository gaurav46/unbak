import { Archive, Building2, Plus, RotateCcw, Trash, Users, UsersRound } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type SubmitEvent } from 'react';
import { errorMessage } from '../../api/client';
import {
  useCreateWorkspace,
  useGroups,
  useRemoveWorkspaceGroup,
  useRemoveWorkspaceMember,
  useRoles,
  useSetWorkspaceGroupRoles,
  useSetWorkspaceMemberRoles,
  useUpdateWorkspace,
  useUsers,
  useWorkspaceDetail,
} from '../../api/hooks';
import { useWorkspaces } from '../../api/shellHooks';
import type { WorkspaceSummary } from '../../api/types';
import {
  ActionButton,
  focusFieldById,
  FormErrorSummary,
  FormField,
  Heading,
  OutlinedButton,
  TextInput,
} from '../../components/FormControls';
import { LiveStatusRegion, LoadingStatus } from '../../components/LiveStatusRegion';
import { ModalDialog } from '../../components/ModalDialog';
import { PickerQueryState, QueryBackedSelect } from '../../components/PickerQueryState';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { formatRoleLabel, useCurrentUser, useSession } from '../../context/SessionContext';
import type { RequestWorkspaceSwitch } from '../../lib/dirtyGuard';
import { useDismissFocusRestore, useListRemovalFocus } from '../../lib/useDismissFocusRestore';

const DEFAULT_WORKSPACE_SLUG = 'default';

export interface WorkspaceActionNotice {
  tone: 'success' | 'error';
  message: string;
}

export interface WorkspacesTabProps {
  onRequestWorkspaceSwitch?: RequestWorkspaceSwitch;
  openCreateWorkspace?: boolean;
  onConsumeOpenCreateWorkspace?: () => void;
  workspaceActionNotice?: WorkspaceActionNotice | null;
  onWorkspaceActionNoticeChange?: (notice: WorkspaceActionNotice | null) => void;
}

function slugifyWorkspaceName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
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

export function WorkspacesTab({
  onRequestWorkspaceSwitch,
  openCreateWorkspace = false,
  onConsumeOpenCreateWorkspace,
  workspaceActionNotice = null,
  onWorkspaceActionNoticeChange,
}: WorkspacesTabProps = {}) {
  const user = useCurrentUser();
  const { activeWorkspaceId, isSwitchingWorkspace, switchWorkspace } = useSession();
  const [includeArchived, setIncludeArchived] = useState(false);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [prevOpenCreateWorkspace, setPrevOpenCreateWorkspace] = useState(false);
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newSlug, setNewSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [newDescription, setNewDescription] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [createFieldErrors, setCreateFieldErrors] = useState<{
    displayName?: string;
    slug?: string;
  }>({});
  const [archiveTarget, setArchiveTarget] = useState<WorkspaceSummary | null>(null);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [isArchiving, setIsArchiving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [switchingWorkspaceId, setSwitchingWorkspaceId] = useState<string | null>(null);

  if (openCreateWorkspace && !prevOpenCreateWorkspace) {
    setPrevOpenCreateWorkspace(true);
    setCreateError(null);
    setCreateFieldErrors({});
    setCreateOpen(true);
  } else if (!openCreateWorkspace && prevOpenCreateWorkspace) {
    setPrevOpenCreateWorkspace(false);
  }

  useEffect(() => {
    if (openCreateWorkspace) {
      onConsumeOpenCreateWorkspace?.();
    }
  }, [openCreateWorkspace, onConsumeOpenCreateWorkspace]);

  const [editDisplayName, setEditDisplayName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editingMetaForId, setEditingMetaForId] = useState<string | null>(null);

  const editNameInputRef = useRef<HTMLInputElement | null>(null);
  const editMetaButtonRef = useRef<HTMLButtonElement | null>(null);
  const editingMetaForIdRef = useRef<string | null>(null);
  const memberUserSelectRef = useRef<HTMLSelectElement | null>(null);
  const memberRolesGroupRef = useRef<HTMLDivElement | null>(null);
  const groupSelectRef = useRef<HTMLSelectElement | null>(null);
  const groupRolesGroupRef = useRef<HTMLDivElement | null>(null);

  const [addMemberUserId, setAddMemberUserId] = useState('');
  const [addMemberRoles, setAddMemberRoles] = useState<string[]>(['operator']);
  const [addGroupId, setAddGroupId] = useState('');
  const [addGroupRoles, setAddGroupRoles] = useState<string[]>(['viewer']);

  const workspacesQuery = useWorkspaces({ includeArchived });
  const workspaces = useMemo(() => workspacesQuery.data ?? [], [workspacesQuery.data]);
  const currentWorkspaceId = activeWorkspaceId ?? user.active_workspace_id ?? null;
  const effectiveSelectedId =
    selectedWorkspaceId ?? currentWorkspaceId ?? workspaces[0]?.id ?? null;

  const detailQuery = useWorkspaceDetail(effectiveSelectedId, Boolean(effectiveSelectedId));
  const usersQuery = useUsers();
  const groupsQuery = useGroups();
  const rolesQuery = useRoles();

  const createWorkspace = useCreateWorkspace();
  const updateWorkspace = useUpdateWorkspace();
  const setMemberRoles = useSetWorkspaceMemberRoles();
  const removeMember = useRemoveWorkspaceMember();
  const setGroupRoles = useSetWorkspaceGroupRoles();
  const removeGroup = useRemoveWorkspaceGroup();

  const roleOptions = useMemo(() => {
    const roles = rolesQuery.data ?? [];
    if (roles.length === 0) {
      return ['viewer', 'operator', 'approver', 'admin'];
    }
    return roles.map((r) => r.name);
  }, [rolesQuery.data]);

  const selectedDetail = detailQuery.data ?? null;
  const selectedWs: WorkspaceSummary | null =
    selectedDetail?.workspace ?? workspaces.find((w) => w.id === effectiveSelectedId) ?? null;

  const isEditingSelectedMeta = Boolean(selectedWs && editingMetaForId === selectedWs.id);
  const members = selectedDetail?.members ?? [];
  const groupBindings = selectedDetail?.group_bindings ?? [];
  const selectedExistingMember = addMemberUserId
    ? (members.find((m) => m.user_id === addMemberUserId) ?? null)
    : null;
  const selectedExistingGroup = addGroupId
    ? (groupBindings.find((g) => g.group_id === addGroupId) ?? null)
    : null;
  const memberRoleChoices = useMemo(
    () => [...roleOptions, ...addMemberRoles.filter((role) => !roleOptions.includes(role))],
    [roleOptions, addMemberRoles],
  );
  const groupRoleChoices = useMemo(
    () => [...roleOptions, ...addGroupRoles.filter((role) => !roleOptions.includes(role))],
    [roleOptions, addGroupRoles],
  );
  const defaultMemberRole = roleOptions.includes('operator')
    ? 'operator'
    : (roleOptions[0] ?? 'operator');
  const defaultGroupRole = roleOptions.includes('viewer') ? 'viewer' : (roleOptions[0] ?? 'viewer');

  const armEditMetaFocusRestore = useDismissFocusRestore({
    isVisible: isEditingSelectedMeta,
    returnFocusRef: editMetaButtonRef,
  });

  const memberRemovalFocus = useListRemovalFocus({
    itemCount: members.length,
    fallbackRef: memberUserSelectRef,
  });

  const groupRemovalFocus = useListRemovalFocus({
    itemCount: groupBindings.length,
    fallbackRef: groupSelectRef,
  });

  useLayoutEffect(() => {
    editingMetaForIdRef.current = editingMetaForId;
  }, [editingMetaForId]);

  useLayoutEffect(() => {
    if (isEditingSelectedMeta) {
      editNameInputRef.current?.focus();
    }
  }, [isEditingSelectedMeta]);

  const openCreateDialog = () => {
    setCreateError(null);
    setCreateFieldErrors({});
    setCreateOpen(true);
  };

  const closeCreateDialog = () => {
    setCreateOpen(false);
    setCreateError(null);
    setCreateFieldErrors({});
  };

  const beginEditMeta = (ws: WorkspaceSummary) => {
    setEditingMetaForId(ws.id);
    setEditDisplayName(ws.display_name);
    setEditDescription(ws.description);
    setFormError(null);
  };

  const cancelEditMeta = () => {
    armEditMetaFocusRestore();
    setEditingMetaForId(null);
  };

  const handleCreateSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setCreateError(null);
    const trimmedName = newDisplayName.trim();
    const trimmedSlug = newSlug.trim().toLowerCase();
    const nextFieldErrors: { displayName?: string; slug?: string } = {};
    if (!trimmedName) {
      nextFieldErrors.displayName = 'Display name is required.';
    }
    if (!trimmedSlug) {
      nextFieldErrors.slug = 'Slug is required.';
    }
    if (nextFieldErrors.displayName || nextFieldErrors.slug) {
      setCreateFieldErrors(nextFieldErrors);
      focusFieldById(nextFieldErrors.displayName ? 'new-workspace-name' : 'new-workspace-slug');
      return;
    }
    setCreateFieldErrors({});
    try {
      const created = await createWorkspace.mutateAsync({
        slug: trimmedSlug,
        display_name: trimmedName,
        description: newDescription.trim(),
      });
      setCreateOpen(false);
      setCreateError(null);
      setCreateFieldErrors({});
      setNewDisplayName('');
      setNewSlug('');
      setSlugTouched(false);
      setNewDescription('');
      setSelectedWorkspaceId(created.id);
      setActionNotice(`Created workspace "${created.display_name}".`);
    } catch (err) {
      setCreateError(errorMessage(err, 'Failed to create workspace.'));
    }
  };

  const handleSaveMeta = async (ws: WorkspaceSummary) => {
    setFormError(null);
    try {
      await updateWorkspace.mutateAsync({
        id: ws.id,
        body: {
          display_name: editDisplayName.trim(),
          description: editDescription.trim(),
        },
      });
      if (editingMetaForIdRef.current === ws.id) {
        armEditMetaFocusRestore();
        setEditingMetaForId(null);
      }
      setActionNotice(`Updated workspace "${editDisplayName.trim()}".`);
    } catch (err) {
      setFormError(errorMessage(err, 'Failed to update workspace.'));
    }
  };

  const handleSwitchWorkspace = async (workspaceId: string) => {
    if (isSwitchingWorkspace) return;
    setFormError(null);
    setSwitchingWorkspaceId(workspaceId);
    try {
      if (onRequestWorkspaceSwitch) {
        await onRequestWorkspaceSwitch(workspaceId);
      } else {
        await switchWorkspace(workspaceId);
      }
    } catch (err) {
      setFormError(errorMessage(err, 'Failed to switch workspace.'));
    } finally {
      setSwitchingWorkspaceId(null);
    }
  };

  const effectiveActionNotice =
    actionNotice ??
    (workspaceActionNotice?.tone === 'success' ? workspaceActionNotice.message : null);
  const effectiveFormError =
    formError ?? (workspaceActionNotice?.tone === 'error' ? workspaceActionNotice.message : null);

  const publishSuccessNotice = (message: string) => {
    setActionNotice(message);
    onWorkspaceActionNoticeChange?.({ tone: 'success', message });
  };

  const clearActionNotice = () => {
    setActionNotice(null);
    if (workspaceActionNotice?.tone === 'success') {
      onWorkspaceActionNoticeChange?.(null);
    }
  };

  const fallbackActiveWorkspace = useMemo(
    () =>
      workspaces.find((ws) => ws.slug === DEFAULT_WORKSPACE_SLUG && ws.status === 'active') ??
      workspaces.find((ws) => ws.id !== archiveTarget?.id && ws.status === 'active') ??
      null,
    [workspaces, archiveTarget],
  );
  const isArchivingActiveWorkspace = Boolean(
    archiveTarget && archiveTarget.id === currentWorkspaceId,
  );
  const archiveSwitchTargetName = fallbackActiveWorkspace?.display_name ?? 'Default Workspace';

  const openArchiveDialog = (ws: WorkspaceSummary) => {
    setArchiveError(null);
    setArchiveTarget(ws);
  };

  const closeArchiveDialog = () => {
    if (isArchiving) return;
    setArchiveTarget(null);
    setArchiveError(null);
  };

  const handleRestoreWorkspace = async (ws: WorkspaceSummary) => {
    setFormError(null);
    onWorkspaceActionNoticeChange?.(null);
    try {
      await updateWorkspace.mutateAsync({
        id: ws.id,
        body: { status: 'active' },
      });
      publishSuccessNotice(`Restored workspace "${ws.display_name}".`);
    } catch (err) {
      setFormError(errorMessage(err, 'Failed to update workspace status.'));
    }
  };

  const handleConfirmArchive = async () => {
    if (!archiveTarget || isArchiving) return;
    const target = archiveTarget;
    const shouldSwitch = target.id === currentWorkspaceId;
    const switchTarget = fallbackActiveWorkspace;
    setArchiveError(null);
    setFormError(null);
    onWorkspaceActionNoticeChange?.(null);
    setIsArchiving(true);
    try {
      if (shouldSwitch && !switchTarget) {
        setArchiveError(
          'Unable to switch to an active workspace before archiving. Reload and try again.',
        );
        return;
      }
      await updateWorkspace.mutateAsync({
        id: target.id,
        body: { status: 'archived' },
      });
      setArchiveTarget(null);
      setArchiveError(null);
      if (!includeArchived) {
        setSelectedWorkspaceId(switchTarget?.id ?? null);
      }
      if (shouldSwitch && switchTarget) {
        const switched = onRequestWorkspaceSwitch
          ? await onRequestWorkspaceSwitch(switchTarget.id)
          : (await switchWorkspace(switchTarget.id), true);
        if (switched) {
          publishSuccessNotice(
            `Archived ${target.display_name}. Switched active workspace to ${switchTarget.display_name}.`,
          );
        } else {
          publishSuccessNotice(
            `Archived ${target.display_name}. Switch to ${switchTarget.display_name} to continue working.`,
          );
        }
      } else {
        publishSuccessNotice(`Archived workspace "${target.display_name}".`);
      }
    } catch (err) {
      const msg = errorMessage(err, 'Failed to archive workspace.');
      setArchiveError(msg);
      if (shouldSwitch) {
        onWorkspaceActionNoticeChange?.({ tone: 'error', message: msg });
      }
    } finally {
      setIsArchiving(false);
    }
  };

  const handleSelectMemberUser = (nextUserId: string) => {
    setAddMemberUserId(nextUserId);
    const existing = members.find((m) => m.user_id === nextUserId);
    setAddMemberRoles(
      existing && existing.roles.length > 0 ? [...existing.roles] : [defaultMemberRole],
    );
  };

  const handleEditMemberRow = (userId: string, currentRoles: readonly string[]) => {
    setAddMemberUserId(userId);
    setAddMemberRoles(currentRoles.length > 0 ? [...currentRoles] : [defaultMemberRole]);
    const firstCheckbox = memberRolesGroupRef.current?.querySelector<HTMLInputElement>(
      'input[type="checkbox"]:not(:disabled)',
    );
    if (firstCheckbox) {
      firstCheckbox.focus();
    } else {
      memberUserSelectRef.current?.focus();
    }
  };

  const handleAddOrUpdateMember = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const rolesToSubmit = dedupeRoles(addMemberRoles);
    if (!effectiveSelectedId || !addMemberUserId || rolesToSubmit.length === 0) return;
    setFormError(null);
    try {
      await setMemberRoles.mutateAsync({
        workspaceId: effectiveSelectedId,
        userId: addMemberUserId,
        body: { roles: rolesToSubmit },
      });
      setAddMemberUserId('');
      setAddMemberRoles([defaultMemberRole]);
      setActionNotice('Updated workspace member binding.');
    } catch (err) {
      setFormError(errorMessage(err, 'Failed to update member binding.'));
    }
  };

  const handleRemoveMember = async (userId: string, index: number) => {
    if (!effectiveSelectedId) return;
    setFormError(null);
    memberRemovalFocus.armRemovalFocus(index);
    try {
      await removeMember.mutateAsync({ workspaceId: effectiveSelectedId, userId });
      setActionNotice('Removed direct member binding.');
    } catch (err) {
      memberRemovalFocus.cancelRemovalFocus();
      setFormError(errorMessage(err, 'Failed to remove member binding.'));
    }
  };

  const handleSelectGroup = (nextGroupId: string) => {
    setAddGroupId(nextGroupId);
    const existing = groupBindings.find((g) => g.group_id === nextGroupId);
    setAddGroupRoles(
      existing && existing.roles.length > 0 ? [...existing.roles] : [defaultGroupRole],
    );
  };

  const handleEditGroupRow = (groupId: string, currentRoles: readonly string[]) => {
    setAddGroupId(groupId);
    setAddGroupRoles(currentRoles.length > 0 ? [...currentRoles] : [defaultGroupRole]);
    const firstCheckbox = groupRolesGroupRef.current?.querySelector<HTMLInputElement>(
      'input[type="checkbox"]:not(:disabled)',
    );
    if (firstCheckbox) {
      firstCheckbox.focus();
    } else {
      groupSelectRef.current?.focus();
    }
  };

  const handleAddOrUpdateGroup = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const rolesToSubmit = dedupeRoles(addGroupRoles);
    if (!effectiveSelectedId || !addGroupId || rolesToSubmit.length === 0) return;
    setFormError(null);
    try {
      await setGroupRoles.mutateAsync({
        workspaceId: effectiveSelectedId,
        groupId: addGroupId,
        body: { roles: rolesToSubmit },
      });
      setAddGroupId('');
      setAddGroupRoles([defaultGroupRole]);
      setActionNotice('Updated workspace group binding.');
    } catch (err) {
      setFormError(errorMessage(err, 'Failed to update group binding.'));
    }
  };

  const handleRemoveGroup = async (groupId: string, index: number) => {
    if (!effectiveSelectedId) return;
    setFormError(null);
    groupRemovalFocus.armRemovalFocus(index);
    try {
      await removeGroup.mutateAsync({ workspaceId: effectiveSelectedId, groupId });
      setActionNotice('Removed group binding.');
    } catch (err) {
      groupRemovalFocus.cancelRemovalFocus();
      setFormError(errorMessage(err, 'Failed to remove group binding.'));
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading as="h2" level="section">
            Workspaces
          </Heading>
          <p className="text-sm text-on-surface-variant">
            Isolate connections, policies, secrets, pipelines, and audit trails by team or business
            unit.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <label className="inline-flex items-center gap-2 text-xs font-medium text-on-surface-variant">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={(e) => setIncludeArchived(e.target.checked)}
              className="rounded border-outline text-emerald-700 focus:ring-emerald-700"
            />
            Show archived
          </label>
          <ActionButton className="inline-flex items-center gap-1.5" onClick={openCreateDialog}>
            <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>New workspace</span>
          </ActionButton>
        </div>
      </div>

      <LiveStatusRegion
        message={effectiveActionNotice}
        tone="success"
        onDismiss={clearActionNotice}
      />

      {effectiveFormError && (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs font-medium text-rose-800"
        >
          {effectiveFormError}
        </div>
      )}

      {workspacesQuery.error && (
        <QueryErrorBanner
          error={workspacesQuery.error}
          title="Unable to load workspaces."
          fallback="Could not load workspace list."
          onRetry={() => void workspacesQuery.refetch()}
          isRetrying={workspacesQuery.isFetching}
        />
      )}

      <LoadingStatus active={workspacesQuery.isLoading} as="p" className="text-xs text-slate-600">
        Loading workspaces…
      </LoadingStatus>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Workspace list */}
        <div className="space-y-2 lg:col-span-5">
          {workspaces.map((ws) => {
            const isSelected = ws.id === effectiveSelectedId;
            const isCurrent = ws.id === currentWorkspaceId;
            return (
              <button
                key={ws.id}
                type="button"
                aria-pressed={isSelected}
                onClick={() => {
                  setSelectedWorkspaceId(ws.id);
                  setEditingMetaForId(null);
                  setFormError(null);
                  setAddMemberUserId('');
                  setAddMemberRoles([defaultMemberRole]);
                  setAddGroupId('');
                  setAddGroupRoles([defaultGroupRole]);
                }}
                className={`w-full rounded-xl border p-3.5 text-left transition-colors ${
                  isSelected
                    ? 'border-emerald-600 bg-emerald-50/60'
                    : 'border-outline bg-white hover:border-primary hover:bg-slate-50/60'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Building2 className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
                      <span className="truncate text-sm font-semibold text-on-surface">
                        {ws.display_name}
                      </span>
                      {isCurrent && (
                        <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold text-emerald-800">
                          Active
                        </span>
                      )}
                      {ws.status === 'archived' && (
                        <span className="rounded-full bg-slate-200 px-2 py-0.5 text-[10px] font-semibold text-slate-700">
                          Archived
                        </span>
                      )}
                    </div>
                    <p className="mt-1 font-mono text-xs text-on-surface-variant">{ws.slug}</p>
                    {ws.description && (
                      <p className="mt-1 line-clamp-2 text-xs text-on-surface-variant">
                        {ws.description}
                      </p>
                    )}
                  </div>
                </div>
                <div className="mt-2.5 flex flex-wrap items-center gap-3 text-[11px] text-on-surface-variant">
                  <span>{ws.pipeline_count} pipelines</span>
                  <span>·</span>
                  <span>{ws.connection_count} connections</span>
                  <span>·</span>
                  <span>{ws.member_count} direct members</span>
                </div>
              </button>
            );
          })}
        </div>

        {/* Workspace detail & bindings */}
        <div className="lg:col-span-7">
          {selectedWs ? (
            <div className="space-y-5 rounded-xl border border-slate-200 bg-white p-5">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-4">
                <div className="min-w-0 flex-1">
                  {isEditingSelectedMeta ? (
                    <div className="space-y-3">
                      <div>
                        <label
                          className="mb-1 block text-xs font-medium text-on-surface-variant"
                          htmlFor="edit-ws-name"
                        >
                          Display name
                        </label>
                        <TextInput
                          ref={editNameInputRef}
                          className="w-full rounded-lg px-2.5 py-1.5 text-sm"
                          id="edit-ws-name"
                          value={editDisplayName}
                          onChange={(e) => setEditDisplayName(e.target.value)}
                        />
                      </div>
                      <div>
                        <label
                          className="mb-1 block text-xs font-medium text-on-surface-variant"
                          htmlFor="edit-ws-desc"
                        >
                          Description
                        </label>
                        <TextInput
                          className="w-full rounded-lg px-2.5 py-1.5 text-sm"
                          id="edit-ws-desc"
                          value={editDescription}
                          onChange={(e) => setEditDescription(e.target.value)}
                        />
                      </div>
                      <div className="flex items-center gap-2">
                        <ActionButton
                          pending={updateWorkspace.isPending}
                          pendingLabel="Saving…"
                          onClick={() => void handleSaveMeta(selectedWs)}
                        >
                          Save
                        </ActionButton>
                        <OutlinedButton onClick={cancelEditMeta}>Cancel</OutlinedButton>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-base font-semibold text-on-surface">
                          {selectedWs.display_name}
                        </h3>
                        <span className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-xs text-slate-600">
                          {selectedWs.slug}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-on-surface-variant">
                        {selectedWs.description || 'No description provided.'}
                      </p>
                    </>
                  )}
                </div>

                {!isEditingSelectedMeta && (
                  <div className="flex flex-wrap items-center gap-2">
                    {selectedWs.status === 'active' &&
                      (selectedWs.id !== currentWorkspaceId ||
                        switchingWorkspaceId === selectedWs.id) && (
                        <OutlinedButton
                          pending={isSwitchingWorkspace}
                          pendingAriaLabel="Switching workspace…"
                          onClick={() => void handleSwitchWorkspace(selectedWs.id)}
                        >
                          {isSwitchingWorkspace ? 'Switching…' : 'Switch to workspace'}
                        </OutlinedButton>
                      )}
                    <OutlinedButton
                      ref={editMetaButtonRef}
                      onClick={() => beginEditMeta(selectedWs)}
                    >
                      Edit
                    </OutlinedButton>
                    {selectedWs.slug !== DEFAULT_WORKSPACE_SLUG && (
                      <OutlinedButton
                        className="inline-flex items-center gap-1.5"
                        tone={selectedWs.status === 'archived' ? 'neutral' : 'danger'}
                        pending={
                          selectedWs.status === 'archived' ? updateWorkspace.isPending : false
                        }
                        onClick={() => {
                          if (selectedWs.status === 'archived') {
                            void handleRestoreWorkspace(selectedWs);
                          } else {
                            openArchiveDialog(selectedWs);
                          }
                        }}
                      >
                        {selectedWs.status === 'archived' ? (
                          <>
                            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                            Restore
                          </>
                        ) : (
                          <>
                            <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                            Archive
                          </>
                        )}
                      </OutlinedButton>
                    )}
                  </div>
                )}
              </div>

              {/* Direct Members */}
              <section className="space-y-3" aria-label="Direct workspace members">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Users className="h-4 w-4 text-on-surface-variant" aria-hidden="true" />
                    <h4 className="text-sm font-semibold text-on-surface">
                      Direct Member Bindings
                    </h4>
                  </div>
                  {!detailQuery.isLoading && !detailQuery.error && selectedDetail !== null && (
                    <span className="text-xs text-on-surface-variant tabular-nums">
                      {members.length} {members.length === 1 ? 'member' : 'members'}
                    </span>
                  )}
                </div>
                <form
                  onSubmit={(e) => void handleAddOrUpdateMember(e)}
                  className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/60 p-3.5"
                >
                  <div>
                    <label
                      className="mb-1 block text-xs font-medium text-on-surface-variant"
                      htmlFor="ws-member-user"
                    >
                      User
                    </label>
                    <QueryBackedSelect
                      ref={memberUserSelectRef}
                      id="ws-member-user"
                      value={addMemberUserId}
                      onChange={(e) => handleSelectMemberUser(e.target.value)}
                      className="w-full rounded-lg px-2.5 py-1.5 text-sm"
                      isLoading={usersQuery.isLoading}
                      error={usersQuery.error}
                      isFetching={usersQuery.isFetching}
                      onRetry={() => void usersQuery.refetch()}
                      loadingLabel="Loading users…"
                      errorTitle="Unable to load users."
                      errorFallback="Could not load user directory."
                    >
                      <option value="">Select user…</option>
                      {(usersQuery.data ?? []).map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.display_name} ({u.username})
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
                          ref={memberRolesGroupRef}
                          role="group"
                          aria-label="Member workspace roles"
                          className="flex flex-wrap items-center gap-1.5"
                        >
                          {memberRoleChoices.map((role) => {
                            const checked = addMemberRoles.includes(role);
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
                                  onChange={() =>
                                    setAddMemberRoles((prev) => toggleRoleSelection(prev, role))
                                  }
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
                        !addMemberUserId ||
                        addMemberRoles.length === 0 ||
                        usersQuery.isLoading ||
                        Boolean(usersQuery.error) ||
                        rolesQuery.isLoading ||
                        Boolean(rolesQuery.error)
                      }
                      pending={setMemberRoles.isPending}
                    >
                      {selectedExistingMember ? 'Update roles' : 'Assign'}
                    </OutlinedButton>
                  </div>
                </form>

                <LoadingStatus
                  active={detailQuery.isLoading}
                  as="p"
                  className="text-xs text-slate-600"
                >
                  Loading direct member bindings…
                </LoadingStatus>

                {!detailQuery.isLoading && detailQuery.error ? (
                  <QueryErrorBanner
                    compact
                    error={detailQuery.error}
                    title="Unable to load direct member bindings."
                    fallback="Could not load workspace member bindings."
                    onRetry={() => void detailQuery.refetch()}
                    isRetrying={detailQuery.isFetching}
                  />
                ) : !detailQuery.isLoading && !detailQuery.error && selectedDetail !== null ? (
                  <div className="divide-y divide-slate-200 rounded-lg border border-slate-200">
                    {members.length === 0 ? (
                      <p className="px-3 py-3 text-xs text-on-surface-variant">
                        No direct user bindings in this workspace.
                      </p>
                    ) : (
                      members.map((m, index) => (
                        <div
                          key={m.user_id}
                          className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                        >
                          <div className="min-w-0">
                            <p className="font-medium text-on-surface">{m.display_name}</p>
                            <p className="text-on-surface-variant">{m.username}</p>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            {m.roles.map((r) => (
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
                              aria-label={`Edit roles for ${m.username}`}
                              onClick={() => handleEditMemberRow(m.user_id, m.roles)}
                            >
                              Edit
                            </OutlinedButton>
                            <button
                              ref={memberRemovalFocus.getItemRef(index)}
                              type="button"
                              aria-label={`Remove ${m.username} from workspace`}
                              onClick={() => void handleRemoveMember(m.user_id, index)}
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

              {/* Group Bindings */}
              <section className="space-y-3" aria-label="Workspace group bindings">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <UsersRound className="h-4 w-4 text-on-surface-variant" aria-hidden="true" />
                    <h4 className="text-sm font-semibold text-on-surface">Group Role Bindings</h4>
                  </div>
                  {!detailQuery.isLoading && !detailQuery.error && selectedDetail !== null && (
                    <span className="text-xs text-on-surface-variant tabular-nums">
                      {groupBindings.length} {groupBindings.length === 1 ? 'group' : 'groups'}
                    </span>
                  )}
                </div>
                <form
                  onSubmit={(e) => void handleAddOrUpdateGroup(e)}
                  className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/60 p-3.5"
                >
                  <div>
                    <label
                      className="mb-1 block text-xs font-medium text-on-surface-variant"
                      htmlFor="ws-group-select"
                    >
                      Group
                    </label>
                    <QueryBackedSelect
                      ref={groupSelectRef}
                      id="ws-group-select"
                      value={addGroupId}
                      onChange={(e) => handleSelectGroup(e.target.value)}
                      className="w-full rounded-lg px-2.5 py-1.5 text-sm"
                      isLoading={groupsQuery.isLoading}
                      error={groupsQuery.error}
                      isFetching={groupsQuery.isFetching}
                      onRetry={() => void groupsQuery.refetch()}
                      loadingLabel="Loading groups…"
                      errorTitle="Unable to load groups."
                      errorFallback="Could not load group directory."
                    >
                      <option value="">Select group…</option>
                      {(groupsQuery.data ?? []).map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.display_name} ({g.slug})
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
                          ref={groupRolesGroupRef}
                          role="group"
                          aria-label="Group workspace roles"
                          className="flex flex-wrap items-center gap-1.5"
                        >
                          {groupRoleChoices.map((role) => {
                            const checked = addGroupRoles.includes(role);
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
                                  onChange={() =>
                                    setAddGroupRoles((prev) => toggleRoleSelection(prev, role))
                                  }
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
                        !addGroupId ||
                        addGroupRoles.length === 0 ||
                        groupsQuery.isLoading ||
                        Boolean(groupsQuery.error) ||
                        rolesQuery.isLoading ||
                        Boolean(rolesQuery.error)
                      }
                      pending={setGroupRoles.isPending}
                    >
                      {selectedExistingGroup ? 'Update roles' : 'Bind group'}
                    </OutlinedButton>
                  </div>
                </form>

                <LoadingStatus
                  active={detailQuery.isLoading}
                  as="p"
                  className="text-xs text-slate-600"
                >
                  Loading group role bindings…
                </LoadingStatus>

                {!detailQuery.isLoading && detailQuery.error ? (
                  <QueryErrorBanner
                    compact
                    error={detailQuery.error}
                    title="Unable to load group role bindings."
                    fallback="Could not load workspace group bindings."
                    onRetry={() => void detailQuery.refetch()}
                    isRetrying={detailQuery.isFetching}
                  />
                ) : !detailQuery.isLoading && !detailQuery.error && selectedDetail !== null ? (
                  <div className="divide-y divide-slate-200 rounded-lg border border-slate-200">
                    {groupBindings.length === 0 ? (
                      <p className="px-3 py-3 text-xs text-on-surface-variant">
                        No group role bindings configured for this workspace.
                      </p>
                    ) : (
                      groupBindings.map((g, index) => (
                        <div
                          key={g.group_id}
                          className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                        >
                          <div className="min-w-0">
                            <p className="font-medium text-on-surface">{g.group_display_name}</p>
                            <p className="text-on-surface-variant">
                              {g.group_slug} · {g.member_count}{' '}
                              {g.member_count === 1 ? 'member' : 'members'}
                            </p>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            {g.roles.map((r) => (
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
                              aria-label={`Edit roles for group ${g.group_slug}`}
                              onClick={() => handleEditGroupRow(g.group_id, g.roles)}
                            >
                              Edit
                            </OutlinedButton>
                            <button
                              ref={groupRemovalFocus.getItemRef(index)}
                              type="button"
                              aria-label={`Remove group ${g.group_slug} from workspace`}
                              onClick={() => void handleRemoveGroup(g.group_id, index)}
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
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-on-surface-variant">
              Select a workspace to inspect its members and group role bindings.
            </div>
          )}
        </div>
      </div>

      <ModalDialog
        open={createOpen}
        onClose={closeCreateDialog}
        dialogId="create-workspace-dialog"
        labelledBy="create-workspace-title"
        className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
      >
        <form onSubmit={(e) => void handleCreateSubmit(e)} noValidate className="space-y-4">
          <Heading as="h3" id="create-workspace-title" level="section">
            New workspace
          </Heading>
          <p className="text-xs text-on-surface-variant">
            Create an isolated tenant boundary with its own connections, policies, pipelines, and
            RBAC bindings.
          </p>
          <FormField
            id="new-workspace-name"
            label="Display name"
            labelClassName="mb-1 text-on-surface-variant"
            error={createFieldErrors.displayName}
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                className="w-full rounded-lg px-2.5 py-1.5 text-sm"
                required
                placeholder="Finance Analytics"
                value={newDisplayName}
                onChange={(e) => {
                  const nextName = e.target.value;
                  setNewDisplayName(nextName);
                  if (createError) {
                    setCreateError(null);
                  }
                  if (createFieldErrors.displayName && nextName.trim()) {
                    setCreateFieldErrors((prev) => ({ ...prev, displayName: undefined }));
                  }
                  if (!slugTouched) {
                    const nextSlug = slugifyWorkspaceName(nextName);
                    setNewSlug(nextSlug);
                    if (createFieldErrors.slug && nextSlug) {
                      setCreateFieldErrors((prev) => ({ ...prev, slug: undefined }));
                    }
                  }
                }}
              />
            )}
          </FormField>
          <FormField
            id="new-workspace-slug"
            label="Slug"
            labelClassName="mb-1 text-on-surface-variant"
            error={createFieldErrors.slug}
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                className="w-full rounded-lg px-2.5 py-1.5 text-sm"
                required
                placeholder="finance-analytics"
                value={newSlug}
                onChange={(e) => {
                  const nextSlug = e.target.value;
                  setSlugTouched(true);
                  setNewSlug(nextSlug);
                  if (createError) {
                    setCreateError(null);
                  }
                  if (createFieldErrors.slug && nextSlug.trim()) {
                    setCreateFieldErrors((prev) => ({ ...prev, slug: undefined }));
                  }
                }}
              />
            )}
          </FormField>
          <div>
            <label
              className="mb-1 block text-xs font-medium text-on-surface-variant"
              htmlFor="new-workspace-description"
            >
              Description (optional)
            </label>
            <TextInput
              className="w-full rounded-lg px-2.5 py-1.5 text-sm"
              id="new-workspace-description"
              placeholder="Production financial reporting pipelines"
              value={newDescription}
              onChange={(e) => setNewDescription(e.target.value)}
            />
          </div>
          <FormErrorSummary error={createError} />
          <div className="flex justify-end gap-2 pt-2">
            <OutlinedButton type="button" onClick={closeCreateDialog}>
              Cancel
            </OutlinedButton>
            <ActionButton
              type="submit"
              pending={createWorkspace.isPending}
              pendingLabel="Creating…"
            >
              Create workspace
            </ActionButton>
          </div>
        </form>
      </ModalDialog>

      <ModalDialog
        open={archiveTarget !== null}
        onClose={closeArchiveDialog}
        preventClose={isArchiving}
        dialogId="archive-workspace-dialog"
        labelledBy="archive-workspace-title"
        describedBy="archive-workspace-description"
        className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
      >
        {archiveTarget && (
          <div className="space-y-4">
            <Heading as="h3" id="archive-workspace-title" level="section">
              Archive {archiveTarget.display_name}?
            </Heading>
            <p id="archive-workspace-description" className="text-sm text-on-surface-variant">
              {isArchivingActiveWorkspace
                ? `This is your active workspace. Archiving it removes it from active workspace selectors and automatically switches your session to ${archiveSwitchTargetName}. You can restore it later using Show archived.`
                : `Archiving ${archiveTarget.display_name} removes it from active workspace selectors and prevents new activity in this workspace. You can restore it later using Show archived.`}
            </p>
            <FormErrorSummary error={archiveError} />
            <div className="flex justify-end gap-2 pt-2">
              <OutlinedButton type="button" disabled={isArchiving} onClick={closeArchiveDialog}>
                Cancel
              </OutlinedButton>
              <ActionButton
                type="button"
                tone="danger"
                pending={isArchiving}
                pendingLabel="Archiving…"
                onClick={() => void handleConfirmArchive()}
              >
                {isArchivingActiveWorkspace ? 'Archive and switch' : 'Archive workspace'}
              </ActionButton>
            </div>
          </div>
        )}
      </ModalDialog>
    </div>
  );
}
