import { Archive, Building2, Plus, RotateCcw, Trash, Users, UsersRound } from 'lucide-react';
import { useMemo, useState, type SubmitEvent } from 'react';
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
import { ActionButton, Heading, OutlinedButton, TextInput } from '../../components/FormControls';
import { LiveStatusRegion, LoadingStatus } from '../../components/LiveStatusRegion';
import { ModalDialog } from '../../components/ModalDialog';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { formatRoleLabel, useCurrentUser, useSession } from '../../context/SessionContext';

const DEFAULT_WORKSPACE_SLUG = 'default';

function slugifyWorkspaceName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export function WorkspacesTab() {
  const user = useCurrentUser();
  const { activeWorkspaceId, switchWorkspace } = useSession();
  const [includeArchived, setIncludeArchived] = useState(false);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newSlug, setNewSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [newDescription, setNewDescription] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const [editDisplayName, setEditDisplayName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editingMetaForId, setEditingMetaForId] = useState<string | null>(null);

  const [addMemberUserId, setAddMemberUserId] = useState('');
  const [addMemberRole, setAddMemberRole] = useState('operator');
  const [addGroupId, setAddGroupId] = useState('');
  const [addGroupRole, setAddGroupRole] = useState('viewer');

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

  const beginEditMeta = (ws: WorkspaceSummary) => {
    setEditingMetaForId(ws.id);
    setEditDisplayName(ws.display_name);
    setEditDescription(ws.description);
    setFormError(null);
  };

  const handleCreateSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);
    const trimmedName = newDisplayName.trim();
    const trimmedSlug = newSlug.trim().toLowerCase();
    if (!trimmedName || !trimmedSlug) {
      setFormError('Display name and slug are required.');
      return;
    }
    try {
      const created = await createWorkspace.mutateAsync({
        slug: trimmedSlug,
        display_name: trimmedName,
        description: newDescription.trim(),
      });
      setCreateOpen(false);
      setNewDisplayName('');
      setNewSlug('');
      setSlugTouched(false);
      setNewDescription('');
      setSelectedWorkspaceId(created.id);
      setActionNotice(`Created workspace "${created.display_name}".`);
    } catch (err) {
      setFormError(errorMessage(err, 'Failed to create workspace.'));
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
      setEditingMetaForId(null);
      setActionNotice(`Updated workspace "${editDisplayName.trim()}".`);
    } catch (err) {
      setFormError(errorMessage(err, 'Failed to update workspace.'));
    }
  };

  const handleToggleArchive = async (ws: WorkspaceSummary) => {
    setFormError(null);
    const nextStatus = ws.status === 'archived' ? 'active' : 'archived';
    try {
      await updateWorkspace.mutateAsync({
        id: ws.id,
        body: { status: nextStatus },
      });
      setActionNotice(
        nextStatus === 'archived'
          ? `Archived workspace "${ws.display_name}".`
          : `Restored workspace "${ws.display_name}".`,
      );
    } catch (err) {
      setFormError(errorMessage(err, 'Failed to update workspace status.'));
    }
  };

  const handleAddOrUpdateMember = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!effectiveSelectedId || !addMemberUserId) return;
    setFormError(null);
    try {
      await setMemberRoles.mutateAsync({
        workspaceId: effectiveSelectedId,
        userId: addMemberUserId,
        body: { roles: [addMemberRole] },
      });
      setAddMemberUserId('');
      setActionNotice('Updated workspace member binding.');
    } catch (err) {
      setFormError(errorMessage(err, 'Failed to update member binding.'));
    }
  };

  const handleRemoveMember = async (userId: string) => {
    if (!effectiveSelectedId) return;
    setFormError(null);
    try {
      await removeMember.mutateAsync({ workspaceId: effectiveSelectedId, userId });
      setActionNotice('Removed direct member binding.');
    } catch (err) {
      setFormError(errorMessage(err, 'Failed to remove member binding.'));
    }
  };

  const handleAddOrUpdateGroup = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!effectiveSelectedId || !addGroupId) return;
    setFormError(null);
    try {
      await setGroupRoles.mutateAsync({
        workspaceId: effectiveSelectedId,
        groupId: addGroupId,
        body: { roles: [addGroupRole] },
      });
      setAddGroupId('');
      setActionNotice('Updated workspace group binding.');
    } catch (err) {
      setFormError(errorMessage(err, 'Failed to update group binding.'));
    }
  };

  const handleRemoveGroup = async (groupId: string) => {
    if (!effectiveSelectedId) return;
    setFormError(null);
    try {
      await removeGroup.mutateAsync({ workspaceId: effectiveSelectedId, groupId });
      setActionNotice('Removed group binding.');
    } catch (err) {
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
          <ActionButton
            className="inline-flex items-center gap-1.5"
            onClick={() => {
              setFormError(null);
              setCreateOpen(true);
            }}
          >
            <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>New workspace</span>
          </ActionButton>
        </div>
      </div>

      <LiveStatusRegion message={actionNotice} tone="success" />

      {formError && (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs font-medium text-rose-800"
        >
          {formError}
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
                onClick={() => {
                  setSelectedWorkspaceId(ws.id);
                  setEditingMetaForId(null);
                  setFormError(null);
                }}
                className={`w-full rounded-xl border p-3.5 text-left transition-colors ${
                  isSelected
                    ? 'border-emerald-600/60 bg-emerald-50/60'
                    : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/60'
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
                  {editingMetaForId === selectedWs.id ? (
                    <div className="space-y-3">
                      <div>
                        <label
                          className="mb-1 block text-xs font-medium text-on-surface-variant"
                          htmlFor="edit-ws-name"
                        >
                          Display name
                        </label>
                        <TextInput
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
                          disabled={updateWorkspace.isPending}
                          onClick={() => void handleSaveMeta(selectedWs)}
                        >
                          Save
                        </ActionButton>
                        <OutlinedButton onClick={() => setEditingMetaForId(null)}>
                          Cancel
                        </OutlinedButton>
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

                {editingMetaForId !== selectedWs.id && (
                  <div className="flex flex-wrap items-center gap-2">
                    {selectedWs.id !== currentWorkspaceId && selectedWs.status === 'active' && (
                      <OutlinedButton onClick={() => void switchWorkspace(selectedWs.id)}>
                        Switch to workspace
                      </OutlinedButton>
                    )}
                    <OutlinedButton onClick={() => beginEditMeta(selectedWs)}>Edit</OutlinedButton>
                    {selectedWs.slug !== DEFAULT_WORKSPACE_SLUG && (
                      <OutlinedButton
                        className="inline-flex items-center gap-1.5"
                        disabled={updateWorkspace.isPending}
                        onClick={() => void handleToggleArchive(selectedWs)}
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
                <div className="flex items-center gap-2">
                  <Users className="h-4 w-4 text-on-surface-variant" aria-hidden="true" />
                  <h4 className="text-sm font-semibold text-on-surface">Direct Member Bindings</h4>
                </div>
                <form
                  onSubmit={(e) => void handleAddOrUpdateMember(e)}
                  className="flex flex-wrap items-end gap-2"
                >
                  <div className="min-w-44 flex-1">
                    <label
                      className="mb-1 block text-xs font-medium text-on-surface-variant"
                      htmlFor="ws-member-user"
                    >
                      User
                    </label>
                    <select
                      id="ws-member-user"
                      value={addMemberUserId}
                      onChange={(e) => setAddMemberUserId(e.target.value)}
                      className="w-full rounded-lg border border-outline-variant bg-white px-2.5 py-1.5 text-sm text-on-surface"
                    >
                      <option value="">Select user…</option>
                      {(usersQuery.data ?? []).map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.display_name} ({u.username})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="w-40">
                    <label
                      className="mb-1 block text-xs font-medium text-on-surface-variant"
                      htmlFor="ws-member-role"
                    >
                      Workspace role
                    </label>
                    <select
                      id="ws-member-role"
                      value={addMemberRole}
                      onChange={(e) => setAddMemberRole(e.target.value)}
                      className="w-full rounded-lg border border-outline-variant bg-white px-2.5 py-1.5 text-sm text-on-surface"
                    >
                      {roleOptions.map((role) => (
                        <option key={role} value={role}>
                          {formatRoleLabel(role)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <OutlinedButton
                    type="submit"
                    disabled={!addMemberUserId || setMemberRoles.isPending}
                  >
                    Assign
                  </OutlinedButton>
                </form>

                <div className="divide-y divide-slate-200 rounded-lg border border-slate-200">
                  {(selectedDetail?.members ?? []).length === 0 ? (
                    <p className="px-3 py-3 text-xs text-on-surface-variant">
                      No direct user bindings in this workspace.
                    </p>
                  ) : (
                    (selectedDetail?.members ?? []).map((m) => (
                      <div
                        key={m.user_id}
                        className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <p className="font-medium text-on-surface">{m.display_name}</p>
                          <p className="text-on-surface-variant">{m.username}</p>
                        </div>
                        <div className="flex items-center gap-2">
                          {m.roles.map((r) => (
                            <span
                              key={r}
                              className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                            >
                              {formatRoleLabel(r)}
                            </span>
                          ))}
                          <button
                            type="button"
                            aria-label={`Remove ${m.username} from workspace`}
                            onClick={() => void handleRemoveMember(m.user_id)}
                            className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                          >
                            <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </section>

              {/* Group Bindings */}
              <section className="space-y-3" aria-label="Workspace group bindings">
                <div className="flex items-center gap-2">
                  <UsersRound className="h-4 w-4 text-on-surface-variant" aria-hidden="true" />
                  <h4 className="text-sm font-semibold text-on-surface">Group Role Bindings</h4>
                </div>
                <form
                  onSubmit={(e) => void handleAddOrUpdateGroup(e)}
                  className="flex flex-wrap items-end gap-2"
                >
                  <div className="min-w-44 flex-1">
                    <label
                      className="mb-1 block text-xs font-medium text-on-surface-variant"
                      htmlFor="ws-group-select"
                    >
                      Group
                    </label>
                    <select
                      id="ws-group-select"
                      value={addGroupId}
                      onChange={(e) => setAddGroupId(e.target.value)}
                      className="w-full rounded-lg border border-outline-variant bg-white px-2.5 py-1.5 text-sm text-on-surface"
                    >
                      <option value="">Select group…</option>
                      {(groupsQuery.data ?? []).map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.display_name} ({g.slug})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="w-40">
                    <label
                      className="mb-1 block text-xs font-medium text-on-surface-variant"
                      htmlFor="ws-group-role"
                    >
                      Workspace role
                    </label>
                    <select
                      id="ws-group-role"
                      value={addGroupRole}
                      onChange={(e) => setAddGroupRole(e.target.value)}
                      className="w-full rounded-lg border border-outline-variant bg-white px-2.5 py-1.5 text-sm text-on-surface"
                    >
                      {roleOptions.map((role) => (
                        <option key={role} value={role}>
                          {formatRoleLabel(role)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <OutlinedButton type="submit" disabled={!addGroupId || setGroupRoles.isPending}>
                    Bind group
                  </OutlinedButton>
                </form>

                <div className="divide-y divide-slate-200 rounded-lg border border-slate-200">
                  {(selectedDetail?.group_bindings ?? []).length === 0 ? (
                    <p className="px-3 py-3 text-xs text-on-surface-variant">
                      No group role bindings configured for this workspace.
                    </p>
                  ) : (
                    (selectedDetail?.group_bindings ?? []).map((g) => (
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
                        <div className="flex items-center gap-2">
                          {g.roles.map((r) => (
                            <span
                              key={r}
                              className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                            >
                              {formatRoleLabel(r)}
                            </span>
                          ))}
                          <button
                            type="button"
                            aria-label={`Remove group ${g.group_slug} from workspace`}
                            onClick={() => void handleRemoveGroup(g.group_id)}
                            className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                          >
                            <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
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
        onClose={() => setCreateOpen(false)}
        dialogId="create-workspace-dialog"
        labelledBy="create-workspace-title"
        className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
      >
        <form onSubmit={(e) => void handleCreateSubmit(e)} className="space-y-4">
          <Heading as="h3" id="create-workspace-title" level="section">
            New workspace
          </Heading>
          <p className="text-xs text-on-surface-variant">
            Create an isolated tenant boundary with its own connections, policies, pipelines, and
            RBAC bindings.
          </p>
          <div>
            <label
              className="mb-1 block text-xs font-medium text-on-surface-variant"
              htmlFor="new-workspace-name"
            >
              Display name
            </label>
            <TextInput
              className="w-full rounded-lg px-2.5 py-1.5 text-sm"
              id="new-workspace-name"
              required
              placeholder="Finance Analytics"
              value={newDisplayName}
              onChange={(e) => {
                setNewDisplayName(e.target.value);
                if (!slugTouched) {
                  setNewSlug(slugifyWorkspaceName(e.target.value));
                }
              }}
            />
          </div>
          <div>
            <label
              className="mb-1 block text-xs font-medium text-on-surface-variant"
              htmlFor="new-workspace-slug"
            >
              Slug
            </label>
            <TextInput
              className="w-full rounded-lg px-2.5 py-1.5 text-sm"
              id="new-workspace-slug"
              required
              placeholder="finance-analytics"
              value={newSlug}
              onChange={(e) => {
                setSlugTouched(true);
                setNewSlug(e.target.value);
              }}
            />
          </div>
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
          <div className="flex justify-end gap-2 pt-2">
            <OutlinedButton type="button" onClick={() => setCreateOpen(false)}>
              Cancel
            </OutlinedButton>
            <ActionButton type="submit" disabled={createWorkspace.isPending}>
              {createWorkspace.isPending ? 'Creating…' : 'Create workspace'}
            </ActionButton>
          </div>
        </form>
      </ModalDialog>
    </div>
  );
}
