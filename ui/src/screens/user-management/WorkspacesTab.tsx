import { Archive, Building2, Plus, RotateCcw, Users, UsersRound } from 'lucide-react';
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
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { useCurrentUser, useSession } from '../../context/SessionContext';
import type { RequestWorkspaceSwitch } from '../../lib/dirtyGuard';
import { useDismissFocusRestore } from '../../lib/useDismissFocusRestore';
import { WorkspaceRoleBindingSection } from './WorkspaceRoleBindingSection';

const DEFAULT_WORKSPACE_SLUG = 'default';

const MEMBER_BINDING_COPY = {
  sectionAriaLabel: 'Direct workspace members',
  heading: 'Direct Member Bindings',
  singularCountLabel: 'member',
  pluralCountLabel: 'members',
  selectLabel: 'User',
  selectPlaceholder: 'Select user…',
  pickerLoadingLabel: 'Loading users…',
  pickerErrorTitle: 'Unable to load users.',
  pickerErrorFallback: 'Could not load user directory.',
  rolesGroupAriaLabel: 'Member workspace roles',
  submitLabel: 'Assign',
  detailLoadingLabel: 'Loading direct member bindings…',
  detailErrorTitle: 'Unable to load direct member bindings.',
  detailErrorFallback: 'Could not load workspace member bindings.',
  emptyState: 'No direct user bindings in this workspace.',
  updatedNotice: 'Updated workspace member binding.',
  updateErrorFallback: 'Failed to update member binding.',
  removedNotice: 'Removed direct member binding.',
  removeErrorFallback: 'Failed to remove member binding.',
} as const;

const GROUP_BINDING_COPY = {
  sectionAriaLabel: 'Workspace group bindings',
  heading: 'Group Role Bindings',
  singularCountLabel: 'group',
  pluralCountLabel: 'groups',
  selectLabel: 'Group',
  selectPlaceholder: 'Select group…',
  pickerLoadingLabel: 'Loading groups…',
  pickerErrorTitle: 'Unable to load groups.',
  pickerErrorFallback: 'Could not load group directory.',
  rolesGroupAriaLabel: 'Group workspace roles',
  submitLabel: 'Bind group',
  detailLoadingLabel: 'Loading group role bindings…',
  detailErrorTitle: 'Unable to load group role bindings.',
  detailErrorFallback: 'Could not load workspace group bindings.',
  emptyState: 'No group role bindings configured for this workspace.',
  updatedNotice: 'Updated workspace group binding.',
  updateErrorFallback: 'Failed to update group binding.',
  removedNotice: 'Removed group binding.',
  removeErrorFallback: 'Failed to remove group binding.',
} as const;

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
  const [bindingResetNonce, setBindingResetNonce] = useState(0);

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

  const memberOptions = useMemo(
    () =>
      (usersQuery.data ?? []).map((u) => ({
        id: u.id,
        label: `${u.display_name} (${u.username})`,
      })),
    [usersQuery.data],
  );
  const groupOptions = useMemo(
    () =>
      (groupsQuery.data ?? []).map((g) => ({ id: g.id, label: `${g.display_name} (${g.slug})` })),
    [groupsQuery.data],
  );

  const memberRows = useMemo(
    () =>
      (selectedDetail?.members ?? []).map((m) => ({
        id: m.user_id,
        primaryText: m.display_name,
        secondaryText: m.username,
        roles: m.roles,
        editAriaLabel: `Edit roles for ${m.username}`,
        removeAriaLabel: `Remove ${m.username} from workspace`,
      })),
    [selectedDetail?.members],
  );

  const groupRows = useMemo(
    () =>
      (selectedDetail?.group_bindings ?? []).map((g) => ({
        id: g.group_id,
        primaryText: g.group_display_name,
        secondaryText: `${g.group_slug} · ${g.member_count} ${g.member_count === 1 ? 'member' : 'members'}`,
        roles: g.roles,
        editAriaLabel: `Edit roles for group ${g.group_slug}`,
        removeAriaLabel: `Remove group ${g.group_slug} from workspace`,
      })),
    [selectedDetail?.group_bindings],
  );

  const armEditMetaFocusRestore = useDismissFocusRestore({
    isVisible: isEditingSelectedMeta,
    returnFocusRef: editMetaButtonRef,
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
                  setBindingResetNonce((prev) => prev + 1);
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
              <WorkspaceRoleBindingSection
                workspaceId={effectiveSelectedId}
                selectId="ws-member-user"
                icon={<Users className="h-4 w-4 text-on-surface-variant" aria-hidden="true" />}
                options={memberOptions}
                rows={memberRows}
                roleOptions={roleOptions}
                defaultRole="operator"
                hasDetail={selectedDetail !== null}
                pickerQuery={usersQuery}
                rolesQuery={rolesQuery}
                detailQuery={detailQuery}
                isSaving={setMemberRoles.isPending}
                resetNonce={bindingResetNonce}
                onSaveRoles={(workspaceId, userId, roles) =>
                  setMemberRoles.mutateAsync({ workspaceId, userId, body: { roles } })
                }
                onRemoveBinding={(workspaceId, userId) =>
                  removeMember.mutateAsync({ workspaceId, userId })
                }
                onError={setFormError}
                onNotice={setActionNotice}
                copy={MEMBER_BINDING_COPY}
              />

              {/* Group Bindings */}
              <WorkspaceRoleBindingSection
                workspaceId={effectiveSelectedId}
                selectId="ws-group-select"
                icon={<UsersRound className="h-4 w-4 text-on-surface-variant" aria-hidden="true" />}
                options={groupOptions}
                rows={groupRows}
                roleOptions={roleOptions}
                defaultRole="viewer"
                hasDetail={selectedDetail !== null}
                pickerQuery={groupsQuery}
                rolesQuery={rolesQuery}
                detailQuery={detailQuery}
                isSaving={setGroupRoles.isPending}
                resetNonce={bindingResetNonce}
                onSaveRoles={(workspaceId, groupId, roles) =>
                  setGroupRoles.mutateAsync({ workspaceId, groupId, body: { roles } })
                }
                onRemoveBinding={(workspaceId, groupId) =>
                  removeGroup.mutateAsync({ workspaceId, groupId })
                }
                onError={setFormError}
                onNotice={setActionNotice}
                copy={GROUP_BINDING_COPY}
              />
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
