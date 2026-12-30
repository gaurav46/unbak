import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type SubmitEvent,
} from 'react';
import { Pencil, Plus, RefreshCw, Search, Trash, UserPlus, Users } from 'lucide-react';
import { errorMessage } from '../../api/client';
import {
  useAddGroupMember,
  useCreateGroup,
  useDeleteGroup,
  useGroups,
  useRemoveGroupMember,
  useRoles,
  useSetGroupRoles,
  useUpdateGroup,
  useUsers,
} from '../../api/hooks';
import type { Permission, RoleRecord, UserGroupRecord, UserProfile } from '../../api/types';
import { AsyncSection } from '../../components/AsyncSection';
import { EmptyState } from '../../components/EmptyState';
import {
  ActionButton,
  Checkbox,
  CheckboxGroup,
  focusFieldById,
  FormField,
  Heading,
  OutlinedButton,
  Select,
  SoftDisabledButton,
  TextInput,
} from '../../components/FormControls';
import { InlineConfirmAction } from '../../components/InlineConfirmAction';
import { InlineDisclosure } from '../../components/InlineDisclosure';
import { LiveStatusRegion } from '../../components/LiveStatusRegion';
import {
  sameStringSet,
  type RegisterDirtyGuard,
  type RequestNavigation,
} from '../../lib/dirtyGuard';
import { useListRemovalFocus } from '../../lib/useDismissFocusRestore';
import { InlineErrorAlert, type FeedbackMessage } from './shared';

const GROUP_SLUG_RE = /^[a-z][a-z0-9_-]{1,63}$/;

function roleGrantsSodPrivilege(role: RoleRecord): boolean {
  return (
    role.name === 'approver' ||
    role.permissions.includes('policies:approve') ||
    role.permissions.includes('samples:unmask')
  );
}

export interface GroupsTabProps {
  currentUserId: string;
  canManageUsers: boolean;
  canManageRoles: boolean;
  selectedGroupId?: string | null;
  onSelectGroup?: (groupId: string | null) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
}

export function GroupsTab({
  currentUserId,
  canManageUsers,
  canManageRoles,
  selectedGroupId: routeGroupId = null,
  onSelectGroup,
  onRegisterDirtyGuard,
  onRequestNavigation,
}: GroupsTabProps) {
  const groupsQuery = useGroups(true);
  const rolesQuery = useRoles(true);
  const usersQuery = useUsers(canManageUsers);
  const createGroup = useCreateGroup();
  const updateGroup = useUpdateGroup();
  const deleteGroup = useDeleteGroup();
  const addGroupMember = useAddGroupMember();
  const removeGroupMember = useRemoveGroupMember();
  const setGroupRoles = useSetGroupRoles();

  const groups = useMemo(() => groupsQuery.data ?? [], [groupsQuery.data]);
  const roles = useMemo(() => rolesQuery.data ?? [], [rolesQuery.data]);
  const users = useMemo(() => usersQuery.data ?? [], [usersQuery.data]);

  const [search, setSearch] = useState('');
  const [localSelectedGroupId, setLocalSelectedGroupId] = useState<string | null>(routeGroupId);
  const selectedGroupId = onSelectGroup ? routeGroupId : localSelectedGroupId;
  const selectGroup = useCallback(
    (groupId: string | null) => {
      setLocalSelectedGroupId(groupId);
      onSelectGroup?.(groupId);
    },
    [onSelectGroup],
  );
  const guardAction = (action: () => void) => {
    if (onRequestNavigation) {
      onRequestNavigation(action);
    } else {
      action();
    }
  };

  const [showCreate, setShowCreate] = useState(false);
  const [removingMemberId, setRemovingMemberId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FeedbackMessage | null>(null);
  const [isEditorDirty, setIsEditorDirty] = useState(false);
  const feedbackRef = useRef<HTMLDivElement | null>(null);
  const groupsHeadingRef = useRef<HTMLHeadingElement | null>(null);

  const filteredGroups = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return groups;
    return groups.filter(
      (g) =>
        g.display_name.toLowerCase().includes(q) ||
        g.slug.toLowerCase().includes(q) ||
        g.description.toLowerCase().includes(q) ||
        (g.external_claim?.toLowerCase().includes(q) ?? false),
    );
  }, [groups, search]);

  const selectedGroup =
    filteredGroups.find((g) => g.id === selectedGroupId) ??
    groups.find((g) => g.id === selectedGroupId) ??
    filteredGroups[0] ??
    groups[0] ??
    null;

  return (
    <AsyncSection
      isLoading={groupsQuery.isLoading}
      error={groupsQuery.error}
      onRetry={() => void groupsQuery.refetch()}
      isRetrying={groupsQuery.isFetching}
      loadingLabel="Loading user groups…"
      loadingVariant="list"
      loadingCount={4}
      errorTitle="Unable to load user groups."
      errorFallback="Could not load user groups."
    >
      <div className="space-y-4">
        <InlineDisclosure open={showCreate} onOpenChange={setShowCreate}>
          {({ open, triggerProps, panelProps, toggle }) => (
            <>
              <div>
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
                  <div>
                    <Heading
                      level="section"
                      ref={groupsHeadingRef}
                      tabIndex={-1}
                      className="focus-ring-visible"
                    >
                      User Groups &amp; Role Inheritance
                    </Heading>
                    <p className="text-xs text-slate-500">
                      Assign RBAC roles to named groups. Removing a member or role immediately
                      revokes active sessions.
                    </p>
                  </div>
                  {canManageUsers && (
                    <ActionButton
                      {...triggerProps}
                      tone="primary"
                      icon={<Plus className="h-4 w-4" aria-hidden="true" />}
                      onClick={() => {
                        toggle();
                        setFeedback(null);
                      }}
                      size="lg"
                    >
                      {open ? 'Close group form' : 'New group'}
                    </ActionButton>
                  )}
                </div>

                <LiveStatusRegion
                  message={feedback?.text ?? null}
                  tone={feedback?.kind === 'err' ? 'error' : 'success'}
                  onDismiss={() => setFeedback(null)}
                  statusRef={feedbackRef}
                  testId="groups-status-region"
                  alertTestId="groups-alert-region"
                  className="mt-4"
                />
              </div>

              {open && canManageUsers && (
                <div {...panelProps}>
                  <CreateGroupForm
                    roles={roles}
                    canManageRoles={canManageRoles}
                    pending={createGroup.isPending}
                    onSubmit={async (body) => {
                      const created = await createGroup.mutateAsync(body);
                      selectGroup(created.id);
                      setShowCreate(false);
                      setFeedback({
                        kind: 'ok',
                        text: `Created group "${created.display_name}" (${created.slug}).`,
                      });
                    }}
                    onCancel={() => setShowCreate(false)}
                  />
                </div>
              )}
            </>
          )}
        </InlineDisclosure>

        {groups.length === 0 ? (
          <EmptyState
            icon={Users}
            title="No user groups yet."
            description="Create a named group to assign RBAC roles and sync OIDC identity provider claims."
            action={
              canManageUsers
                ? {
                    label: 'New group',
                    onClick: () => {
                      setShowCreate(true);
                      setFeedback(null);
                    },
                  }
                : undefined
            }
          />
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <div className="space-y-3 lg:col-span-4">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search groups…"
                  aria-label="Search groups"
                  className="focus-ring-visible w-full rounded-lg border border-outline bg-white py-2 pr-3 pl-9 text-sm text-slate-900 placeholder:text-slate-400"
                />
              </div>

              <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">
                {search.trim()
                  ? filteredGroups.length === 0
                    ? `No groups match "${search.trim()}".`
                    : `Showing ${filteredGroups.length} ${filteredGroups.length === 1 ? 'group' : 'groups'} matching "${search.trim()}".`
                  : ''}
              </p>

              <div role="group" className="space-y-2.5" aria-label="User group list">
                {filteredGroups.length === 0 ? (
                  <div className="rounded-xl border border-slate-200 bg-white p-4 text-xs text-slate-500">
                    No groups match &ldquo;{search.trim()}&rdquo;.
                  </div>
                ) : (
                  filteredGroups.map((group) => {
                    const active = selectedGroup?.id === group.id;
                    return (
                      <button
                        key={group.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          if (group.id === selectedGroup?.id) return;
                          guardAction(() => {
                            setIsEditorDirty(false);
                            selectGroup(group.id);
                            setFeedback(null);
                          });
                        }}
                        className={`w-full rounded-xl border p-3.5 text-left transition-colors ${
                          active
                            ? 'border-primary bg-primary-container/30'
                            : 'border-outline bg-white hover:bg-slate-50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-sm font-semibold text-slate-900">
                            {group.display_name}
                          </span>
                          {group.external_claim && (
                            <span className="shrink-0 rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-[11px] font-medium text-slate-700">
                              OIDC synced
                            </span>
                          )}
                        </div>
                        <div className="mt-1.5 flex items-center gap-2 text-xs text-slate-500">
                          <span>
                            {group.member_count} {group.member_count === 1 ? 'member' : 'members'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {group.roles.length} {group.roles.length === 1 ? 'role' : 'roles'}
                          </span>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            <div className="lg:col-span-8">
              {selectedGroup && (
                <GroupDetailEditor
                  key={selectedGroup.id}
                  group={selectedGroup}
                  roles={roles}
                  users={users}
                  currentUserId={currentUserId}
                  canManageUsers={canManageUsers}
                  canManageRoles={canManageRoles}
                  saving={updateGroup.isPending || setGroupRoles.isPending}
                  deleting={deleteGroup.isPending}
                  addingMember={addGroupMember.isPending}
                  removingMemberId={removingMemberId}
                  groupsHeadingRef={groupsHeadingRef}
                  onDirtyChange={setIsEditorDirty}
                  onRegisterDirtyGuard={onRegisterDirtyGuard}
                  onSave={async (metaPatch, nextRoles) => {
                    try {
                      if (metaPatch) {
                        await updateGroup.mutateAsync({
                          groupId: selectedGroup.id,
                          body: metaPatch,
                        });
                      }
                      if (nextRoles !== null) {
                        await setGroupRoles.mutateAsync({
                          groupId: selectedGroup.id,
                          body: { roles: nextRoles },
                        });
                      }
                      setFeedback({
                        kind: 'ok',
                        text: `Saved changes for "${metaPatch?.display_name ?? selectedGroup.display_name}".`,
                      });
                    } catch (err) {
                      setFeedback({ kind: 'err', text: errorMessage(err) });
                      throw err;
                    }
                  }}
                  onAddMember={async (userId) => {
                    try {
                      const updated = await addGroupMember.mutateAsync({
                        groupId: selectedGroup.id,
                        body: { user_id: userId },
                      });
                      const added = updated.members.find((m) => m.user_id === userId);
                      setFeedback({
                        kind: 'ok',
                        text: `Added ${added?.display_name ?? 'member'} to "${updated.display_name}".`,
                      });
                    } catch (err) {
                      setFeedback({ kind: 'err', text: errorMessage(err) });
                      throw err;
                    }
                  }}
                  onRemoveMember={async (userId, displayName) => {
                    setRemovingMemberId(userId);
                    try {
                      await removeGroupMember.mutateAsync({
                        groupId: selectedGroup.id,
                        userId,
                      });
                      setFeedback({
                        kind: 'ok',
                        text: `Removed ${displayName} from "${selectedGroup.display_name}" and revoked their active sessions.`,
                      });
                    } catch (err) {
                      setFeedback({ kind: 'err', text: errorMessage(err) });
                      throw err;
                    } finally {
                      setRemovingMemberId((prev) => (prev === userId ? null : prev));
                    }
                  }}
                  onDelete={async () => {
                    try {
                      const res = await deleteGroup.mutateAsync(selectedGroup.id);
                      setIsEditorDirty(false);
                      selectGroup(null);
                      setFeedback({
                        kind: 'ok',
                        text: `Deleted group "${selectedGroup.display_name}" (${res.revoked_sessions} active session${res.revoked_sessions === 1 ? '' : 's'} revoked).`,
                      });
                    } catch (err) {
                      setFeedback({ kind: 'err', text: errorMessage(err) });
                      throw err;
                    }
                  }}
                />
              )}
            </div>
          </div>
        )}
        {isEditorDirty && <span className="sr-only">Unsaved group edits</span>}
      </div>
    </AsyncSection>
  );
}

interface CreateGroupFormProps {
  roles: readonly RoleRecord[];
  canManageRoles: boolean;
  pending: boolean;
  onSubmit: (body: {
    slug: string;
    display_name: string;
    description: string;
    external_claim: string | null;
    roles: string[];
  }) => Promise<void>;
  onCancel: () => void;
}

function CreateGroupForm({
  roles,
  canManageRoles,
  pending,
  onSubmit,
  onCancel,
}: CreateGroupFormProps) {
  const [slug, setSlug] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [description, setDescription] = useState('');
  const [externalClaim, setExternalClaim] = useState('');
  const [selectedRoles, setSelectedRoles] = useState<string[]>([]);
  const [fieldErrors, setFieldErrors] = useState<{ displayName?: string; slug?: string }>({});
  const [submitError, setSubmitError] = useState<string | null>(null);

  const handleSubmit = async (e: SubmitEvent) => {
    e.preventDefault();
    const normalizedSlug = slug.trim().toLowerCase();
    const nextFieldErrors: { displayName?: string; slug?: string } = {};
    if (!displayName.trim()) {
      nextFieldErrors.displayName = 'Display name is required.';
    }
    if (!GROUP_SLUG_RE.test(normalizedSlug)) {
      nextFieldErrors.slug =
        'Group slug must start with a lowercase letter and contain 2–64 lowercase letters, digits, `_`, or `-`.';
    }
    if (nextFieldErrors.displayName || nextFieldErrors.slug) {
      setFieldErrors(nextFieldErrors);
      setSubmitError(null);
      if (nextFieldErrors.displayName) {
        focusFieldById('new-group-display-name');
      } else if (nextFieldErrors.slug) {
        focusFieldById('new-group-slug');
      }
      return;
    }
    setFieldErrors({});
    setSubmitError(null);
    try {
      await onSubmit({
        slug: normalizedSlug,
        display_name: displayName.trim(),
        description: description.trim(),
        external_claim: externalClaim.trim() ? externalClaim.trim() : null,
        roles: canManageRoles ? selectedRoles : [],
      });
    } catch (err) {
      setSubmitError(errorMessage(err));
    }
  };

  return (
    <form
      noValidate
      onSubmit={(e) => void handleSubmit(e)}
      className="space-y-4 rounded-xl border border-slate-200 bg-white p-5"
    >
      <div className="flex items-center justify-between gap-2">
        <Heading level="card">Create user group</Heading>
        <OutlinedButton size="sm" onClick={onCancel}>
          Cancel
        </OutlinedButton>
      </div>
      <InlineErrorAlert error={submitError} />
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <FormField label="Display name" id="new-group-display-name" error={fieldErrors.displayName}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              value={displayName}
              onChange={(e) => {
                setDisplayName(e.target.value);
                setFieldErrors((prev) =>
                  prev.displayName ? { ...prev, displayName: undefined } : prev,
                );
              }}
              placeholder="e.g. Data Stewards EMEA"
              required
            />
          )}
        </FormField>
        <FormField
          label="Group slug"
          id="new-group-slug"
          hint="Unique lowercase identifier (letters, digits, _ or -)."
          error={fieldErrors.slug}
        >
          {(controlProps) => (
            <TextInput
              {...controlProps}
              value={slug}
              onChange={(e) => {
                setSlug(e.target.value);
                setFieldErrors((prev) => (prev.slug ? { ...prev, slug: undefined } : prev));
              }}
              placeholder="e.g. data_stewards_emea"
              required
            />
          )}
        </FormField>
        <FormField
          label="External OIDC claim (optional)"
          id="new-group-external-claim"
          hint="IdP group claim value to reconcile automatically on OIDC login."
        >
          {(controlProps) => (
            <TextInput
              {...controlProps}
              value={externalClaim}
              onChange={(e) => setExternalClaim(e.target.value)}
              placeholder="e.g. okta-data-stewards-emea"
            />
          )}
        </FormField>
        <FormField label="Description" id="new-group-description">
          {(controlProps) => (
            <TextInput
              {...controlProps}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Purpose and scope of this group"
            />
          )}
        </FormField>
      </div>

      {canManageRoles && roles.length > 0 && (
        <CheckboxGroup
          legend="Initial RBAC roles (optional)"
          legendClassName="text-xs font-medium text-slate-700"
          className="space-y-2"
        >
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {roles.map((role) => {
              const checked = selectedRoles.includes(role.name);
              const checkboxId = `new-group-role-${role.id}`;
              return (
                <label
                  key={role.id}
                  htmlFor={checkboxId}
                  className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-200 p-2.5 hover:bg-slate-50"
                >
                  <Checkbox
                    id={checkboxId}
                    checked={checked}
                    onChange={(e) => {
                      setSelectedRoles((prev) =>
                        e.target.checked
                          ? [...prev, role.name]
                          : prev.filter((r) => r !== role.name),
                      );
                    }}
                  />
                  <span className="min-w-0 text-xs font-semibold text-slate-900">
                    {role.display_name}
                    <span className="block font-normal text-[11px] text-slate-500">
                      {role.description}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </CheckboxGroup>
      )}

      <div className="flex items-center justify-end gap-2">
        <OutlinedButton onClick={onCancel}>Cancel</OutlinedButton>
        <ActionButton
          type="submit"
          tone="primary"
          pending={pending}
          pendingAriaLabel="Creating group…"
        >
          Create group
        </ActionButton>
      </div>
    </form>
  );
}

interface GroupDetailEditorProps {
  group: UserGroupRecord;
  roles: readonly RoleRecord[];
  users: readonly UserProfile[];
  currentUserId: string;
  canManageUsers: boolean;
  canManageRoles: boolean;
  saving: boolean;
  deleting: boolean;
  addingMember: boolean;
  removingMemberId: string | null;
  groupsHeadingRef: RefObject<HTMLHeadingElement | null>;
  onDirtyChange: (dirty: boolean) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onSave: (
    metaPatch: {
      display_name?: string;
      description?: string;
      external_claim?: string | null;
    } | null,
    nextRoles: string[] | null,
  ) => Promise<void>;
  onAddMember: (userId: string) => Promise<void>;
  onRemoveMember: (userId: string, displayName: string) => Promise<void>;
  onDelete: () => Promise<void>;
}

function GroupDetailEditor({
  group,
  roles,
  users,
  currentUserId,
  canManageUsers,
  canManageRoles,
  saving,
  deleting,
  addingMember,
  removingMemberId,
  groupsHeadingRef,
  onDirtyChange,
  onRegisterDirtyGuard,
  onSave,
  onAddMember,
  onRemoveMember,
  onDelete,
}: GroupDetailEditorProps) {
  const [displayName, setDisplayName] = useState(group.display_name);
  const [description, setDescription] = useState(group.description);
  const [externalClaim, setExternalClaim] = useState(group.external_claim ?? '');
  const [draftRoles, setDraftRoles] = useState<string[]>(() => [...group.roles]);
  const [editingMeta, setEditingMeta] = useState(false);
  const [showAddMember, setShowAddMember] = useState(false);
  const [selectedUserId, setSelectedUserId] = useState('');
  const addMemberTriggerRef = useRef<HTMLButtonElement | null>(null);
  const {
    armRemovalFocus: armMemberRemovalFocus,
    cancelRemovalFocus: cancelMemberRemovalFocus,
    getItemRef: getMemberRemoveRef,
  } = useListRemovalFocus({
    itemCount: group.members.length,
    fallbackRef: addMemberTriggerRef,
  });

  const handleAddMemberOpenChange = useCallback((next: boolean) => {
    setShowAddMember(next);
    if (!next) {
      setSelectedUserId('');
    }
  }, []);

  const metaDirty =
    displayName.trim() !== group.display_name ||
    description.trim() !== group.description ||
    (externalClaim.trim() || null) !== (group.external_claim ?? null);
  const rolesDirty = !sameStringSet(draftRoles, group.roles);
  const isDirty = (canManageUsers && metaDirty) || (canManageRoles && rolesDirty);

  useEffect(() => {
    onDirtyChange(isDirty);
  }, [isDirty, onDirtyChange]);

  const handleSave = useCallback(async () => {
    const normalizedClaim = externalClaim.trim() || null;
    const claimChanged = normalizedClaim !== (group.external_claim ?? null);
    const metaPatch =
      canManageUsers && metaDirty
        ? {
            display_name: displayName.trim(),
            description: description.trim(),
            ...(claimChanged ? { external_claim: normalizedClaim ?? '' } : {}),
          }
        : null;
    const nextRoles = canManageRoles && rolesDirty ? draftRoles : null;
    await onSave(metaPatch, nextRoles);
    setEditingMeta(false);
  }, [
    canManageRoles,
    canManageUsers,
    description,
    displayName,
    draftRoles,
    externalClaim,
    group.external_claim,
    metaDirty,
    onSave,
    rolesDirty,
  ]);

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!isDirty) {
      onRegisterDirtyGuard(null);
      return;
    }
    onRegisterDirtyGuard({
      title: 'Unsaved group changes',
      description: `You have unsaved changes to group "${group.display_name}". Save or discard them before leaving.`,
      discard: () => {
        setDisplayName(group.display_name);
        setDescription(group.description);
        setExternalClaim(group.external_claim ?? '');
        setDraftRoles([...group.roles]);
        setEditingMeta(false);
      },
      save: handleSave,
    });
    return () => {
      onRegisterDirtyGuard(null);
    };
  }, [
    group.description,
    group.display_name,
    group.external_claim,
    group.roles,
    handleSave,
    isDirty,
    onRegisterDirtyGuard,
  ]);

  const callerIsMember = useMemo(
    () => group.members.some((m) => m.user_id === currentUserId),
    [group.members, currentUserId],
  );

  const groupGrantsSod = useMemo(() => {
    const roleMap = new Map(roles.map((r) => [r.name, r]));
    return group.roles.some((slug) => {
      const role = roleMap.get(slug);
      return role ? roleGrantsSodPrivilege(role) : slug === 'approver';
    });
  }, [group.roles, roles]);

  const resolvedPermissions = useMemo<Permission[]>(() => {
    const roleMap = new Map(roles.map((r) => [r.name, r]));
    const perms = new Set<Permission>();
    for (const slug of draftRoles) {
      const role = roleMap.get(slug);
      if (role) {
        for (const p of role.permissions) perms.add(p);
      }
    }
    return [...perms].sort();
  }, [draftRoles, roles]);

  const memberIds = useMemo(() => new Set(group.members.map((m) => m.user_id)), [group.members]);
  const addableUsers = useMemo(
    () =>
      users
        .filter((u) => u.active && !memberIds.has(u.id))
        .sort((a, b) => a.display_name.localeCompare(b.display_name)),
    [memberIds, users],
  );

  return (
    <div className="space-y-5 rounded-xl border border-slate-200 bg-white p-5">
      {/* Header & optional inline metadata editor */}
      <InlineDisclosure open={editingMeta} onOpenChange={setEditingMeta}>
        {({ open, triggerProps, panelProps, toggle }) => (
          <>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <Heading level="card" className="text-lg">
                  {displayName.trim() || group.display_name}
                </Heading>
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                  <span>Group slug:</span>
                  <code className="rounded bg-slate-100 px-2 py-0.5 font-mono text-xs text-slate-700">
                    {group.slug}
                  </code>
                </div>
                {description.trim() && !open && (
                  <p className="pt-0.5 text-xs text-slate-600">{description.trim()}</p>
                )}
              </div>
              {canManageUsers && (
                <OutlinedButton
                  {...triggerProps}
                  size="sm"
                  onClick={toggle}
                  className="inline-flex items-center gap-1.5"
                >
                  <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  {open ? 'Hide details' : 'Edit details'}
                </OutlinedButton>
              )}
            </div>

            {/* OIDC Sync Callout */}
            {externalClaim.trim() && (
              <div className="flex items-center gap-2.5 rounded-lg border border-primary/25 bg-primary-container/25 px-3.5 py-2.5 text-xs text-slate-800">
                <RefreshCw className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                <span className="wrap-break-word">
                  Synced from OIDC claim:{' '}
                  <code className="font-mono font-semibold text-slate-900">
                    {externalClaim.trim()}
                  </code>
                </span>
              </div>
            )}

            {/* Optional inline metadata & OIDC claim editor */}
            {open && canManageUsers && (
              <div
                {...panelProps}
                className="grid grid-cols-1 gap-3 rounded-lg border border-slate-200 bg-slate-50/70 p-4 sm:grid-cols-2"
              >
                <FormField label="Display name" id="edit-group-display-name">
                  {(controlProps) => (
                    <TextInput
                      {...controlProps}
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                    />
                  )}
                </FormField>
                <FormField
                  label="External OIDC claim"
                  id="edit-group-external-claim"
                  hint="Leave blank to disable automatic OIDC claim sync."
                >
                  {(controlProps) => (
                    <TextInput
                      {...controlProps}
                      value={externalClaim}
                      onChange={(e) => setExternalClaim(e.target.value)}
                      placeholder="e.g. okta-data-stewards-emea"
                    />
                  )}
                </FormField>
                <div className="sm:col-span-2">
                  <FormField label="Description" id="edit-group-description">
                    {(controlProps) => (
                      <TextInput
                        {...controlProps}
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                      />
                    )}
                  </FormField>
                </div>
              </div>
            )}
          </>
        )}
      </InlineDisclosure>

      {/* Assigned RBAC Roles */}
      <section className="space-y-2.5" aria-label="Assigned RBAC Roles">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-semibold text-slate-900">Assigned RBAC Roles</h4>
          {!canManageRoles && (
            <span className="text-[11px] text-slate-500">
              Requires <code className="font-mono">roles:manage</code> to edit
            </span>
          )}
        </div>
        <CheckboxGroup legend="Assigned RBAC Roles" srOnlyLegend>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {roles.map((role) => {
              const checked = draftRoles.includes(role.name);
              const sodBlocked =
                callerIsMember && !group.roles.includes(role.name) && roleGrantsSodPrivilege(role);
              const disabled = !canManageRoles || sodBlocked;
              const checkboxId = `group-${group.id}-role-${role.id}`;
              return (
                <label
                  key={role.id}
                  htmlFor={checkboxId}
                  className={`flex items-start gap-2.5 rounded-lg border p-3 transition-colors ${
                    disabled
                      ? 'cursor-not-allowed border-slate-200 bg-slate-50/80 opacity-70'
                      : checked
                        ? 'cursor-pointer border-primary/50 bg-primary-container/15'
                        : 'cursor-pointer border-slate-200 bg-white hover:border-slate-300'
                  }`}
                >
                  <Checkbox
                    id={checkboxId}
                    checked={checked}
                    disabled={disabled}
                    onChange={(e) => {
                      setDraftRoles((prev) =>
                        e.target.checked
                          ? [...prev, role.name]
                          : prev.filter((slug) => slug !== role.name),
                      );
                    }}
                  />
                  <span className="min-w-0 text-sm font-medium text-slate-900">
                    {role.display_name}
                    <span className="mt-0.5 block text-xs font-normal text-slate-500">
                      {sodBlocked
                        ? 'Disabled: separation-of-duties policy prevents self-granting approval or unmask roles'
                        : role.description}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </CheckboxGroup>

        {/* Resolved effective permissions summary */}
        <div className="rounded-lg border border-slate-200 bg-slate-50/60 px-3.5 py-2.5">
          <p className="text-[11px] font-medium text-slate-600">
            Inherited permissions ({resolvedPermissions.length}) — per-user explicit denies still
            take precedence
          </p>
          {resolvedPermissions.length === 0 ? (
            <p className="mt-1 text-xs text-slate-500">
              No permissions inherited yet. Assign one or more roles above.
            </p>
          ) : (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {resolvedPermissions.map((perm) => (
                <code
                  key={perm}
                  className="rounded bg-white px-2 py-0.5 font-mono text-[11px] text-slate-700 ring-1 ring-slate-200"
                >
                  {perm}
                </code>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Members */}
      <section className="space-y-2.5" aria-label="Group members">
        <InlineDisclosure open={showAddMember} onOpenChange={handleAddMemberOpenChange}>
          {({ open, triggerProps, panelProps, toggle, close }) => (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-semibold text-slate-900">
                  Members ({group.member_count})
                </h4>
                {canManageUsers && (
                  <OutlinedButton
                    {...triggerProps}
                    ref={(node) => {
                      triggerProps.ref.current = node;
                      addMemberTriggerRef.current = node;
                    }}
                    size="sm"
                    onClick={() => {
                      toggle();
                      setSelectedUserId('');
                    }}
                    className="inline-flex items-center gap-1.5"
                  >
                    <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
                    Add member
                  </OutlinedButton>
                )}
              </div>

              {open && canManageUsers && (
                <div
                  {...panelProps}
                  className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3"
                >
                  <div className="min-w-48 grow">
                    <FormField label="Select active user" id="add-group-member-select">
                      {(controlProps) => (
                        <Select
                          {...controlProps}
                          value={selectedUserId}
                          onChange={(e) => setSelectedUserId(e.target.value)}
                        >
                          <option value="">Choose a user…</option>
                          {addableUsers.map((u) => {
                            const selfSodBlocked = u.id === currentUserId && groupGrantsSod;
                            return (
                              <option key={u.id} value={u.id} disabled={selfSodBlocked}>
                                {u.display_name} (@{u.username})
                                {selfSodBlocked ? ' — SoD restricted' : ''}
                              </option>
                            );
                          })}
                        </Select>
                      )}
                    </FormField>
                  </div>
                  <ActionButton
                    tone="primary"
                    size="sm"
                    disabled={!selectedUserId}
                    pending={addingMember}
                    pendingAriaLabel="Adding member…"
                    onClick={() => {
                      if (!selectedUserId) return;
                      void onAddMember(selectedUserId)
                        .then(() => {
                          setSelectedUserId('');
                          close();
                        })
                        .catch(() => {});
                    }}
                  >
                    Add
                  </ActionButton>
                  <OutlinedButton size="sm" onClick={close}>
                    Cancel
                  </OutlinedButton>
                </div>
              )}
            </>
          )}
        </InlineDisclosure>

        {group.members.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-200 px-4 py-5 text-center text-xs text-slate-500">
            No members in this group yet.
          </div>
        ) : (
          <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200">
            {group.members.map((member, index) => (
              <li
                key={member.user_id}
                className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-sm"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="font-medium text-slate-900">{member.display_name}</span>
                  <span className="font-mono text-xs text-slate-500">@{member.username}</span>
                  {member.source === 'oidc' && (
                    <span className="rounded-full bg-primary-container/40 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-on-primary-container">
                      OIDC
                    </span>
                  )}
                  {!member.active && (
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600">
                      Inactive
                    </span>
                  )}
                </div>
                {canManageUsers && (
                  <SoftDisabledButton
                    ref={getMemberRemoveRef(index)}
                    type="button"
                    pending={removingMemberId === member.user_id}
                    disabled={removingMemberId !== null && removingMemberId !== member.user_id}
                    disabledReason={
                      removingMemberId !== null && removingMemberId !== member.user_id
                        ? 'Another member removal is in progress.'
                        : undefined
                    }
                    aria-label={`Remove ${member.display_name}`}
                    pendingAriaLabel={`Removing ${member.display_name}…`}
                    onClick={() => {
                      armMemberRemovalFocus(index);
                      void onRemoveMember(member.user_id, member.display_name).catch(() => {
                        cancelMemberRemovalFocus();
                      });
                    }}
                    className="focus-ring-visible rounded px-2 py-1 text-xs font-medium text-slate-600 hover:bg-rose-50 hover:text-rose-700"
                  >
                    Remove
                  </SoftDisabledButton>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Footer actions */}
      {(canManageUsers || canManageRoles) && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4">
          <div>
            {canManageUsers && (
              <InlineConfirmAction
                triggerLabel="Delete group"
                triggerIcon={<Trash className="h-3.5 w-3.5" aria-hidden="true" />}
                confirmLabel="Confirm delete"
                confirmPendingLabel="Deleting…"
                confirmPendingAriaLabel="Deleting group…"
                pending={deleting}
                confirmSummary={`Delete "${group.display_name}"? Active sessions for all ${group.member_count} member(s) will be revoked immediately.`}
                onConfirm={onDelete}
                fallbackFocusRef={groupsHeadingRef}
              />
            )}
          </div>
          <ActionButton
            tone="primary"
            disabled={!isDirty}
            pending={saving}
            pendingAriaLabel="Saving group changes…"
            onClick={() => void handleSave()}
          >
            Save changes
          </ActionButton>
        </div>
      )}
    </div>
  );
}
