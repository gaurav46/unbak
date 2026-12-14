import {
  memo,
  startTransition,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronUp,
  Download,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserCheck,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react';
import { apiCall, errorMessage } from '../api/client';
import {
  useAuditLog,
  useCreateRole,
  useCreateUser,
  useDeleteRole,
  useDeleteUser,
  useExportAuditLog,
  usePermissions,
  usePqcKeys,
  useResetUserPassword,
  useRevokeUserSessions,
  useRoles,
  useRotatePqcKeys,
  useUpdateRole,
  useUpdateUser,
  useUsers,
  useVerifyAuditLog,
} from '../api/hooks';
import type {
  AuditEntry,
  Permission,
  PermissionEffect,
  PermissionInfo,
  PermissionOverride,
  PqcEncryptedEnvelope,
  PqcKeySummary,
  PqcPublicKeysResponse,
  RoleRecord,
  UserProfile,
} from '../api/types';
import { Checkbox, OutlinedButton, Select, TextInput } from '../components/FormControls';
import { InlineConfirmAction } from '../components/InlineConfirmAction';
import { InlineDisclosure } from '../components/InlineDisclosure';
import { LiveStatusRegion, LoadingStatus } from '../components/LiveStatusRegion';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { Tabs, type TabItem } from '../components/Tabs';
import { formatRoleLabel, useCurrentUser, useSession } from '../context/SessionContext';
import { triggerBlobDownload } from '../lib/export';
import { formatTimestamp } from '../lib/format';
import { shortFingerprint } from '../lib/pqcCommon';
import { verifyAuditEntriesInWorker, type ClientAuditVerifyResult } from '../lib/pqcVerifyClient';

type AccessTab = 'users' | 'roles' | 'pqc';
type FeedbackMessage = { kind: 'ok' | 'err'; text: string };

const HIGH_RISK_PERMISSIONS = new Set<Permission>([
  'samples:unmask',
  'policies:approve',
  'keys:manage',
  'users:manage',
  'roles:manage',
]);

const DELEGABLE_APPROVER_PERMISSIONS = new Set<Permission>(['samples:unmask', 'policies:approve']);

function hasFullAdminPermissions(perms: readonly Permission[]): boolean {
  return perms.includes('users:manage') && perms.includes('roles:manage');
}

function canGrantPermission(
  callerPermissions: readonly Permission[],
  perm: Permission,
  isSelf: boolean,
): boolean {
  if (callerPermissions.includes(perm)) return true;
  return (
    !isSelf &&
    hasFullAdminPermissions(callerPermissions) &&
    DELEGABLE_APPROVER_PERMISSIONS.has(perm)
  );
}

function missingGrantablePermissions(
  callerPermissions: readonly Permission[],
  targetPermissions: readonly Permission[],
  isSelf: boolean,
): Permission[] {
  return targetPermissions.filter((p) => !canGrantPermission(callerPermissions, p, isSelf));
}

function isDelegatedApproverRole(
  role: RoleRecord,
  callerPermissions: readonly Permission[],
  isSelf: boolean,
): boolean {
  if (isSelf || !hasFullAdminPermissions(callerPermissions)) return false;
  const usesDelegation = role.permissions.some(
    (p) => !callerPermissions.includes(p) && DELEGABLE_APPROVER_PERMISSIONS.has(p),
  );
  if (!usesDelegation) return false;
  return missingGrantablePermissions(callerPermissions, role.permissions, false).length === 0;
}

function groupPermissions(infos: readonly PermissionInfo[]): [string, PermissionInfo[]][] {
  const groups = new Map<string, PermissionInfo[]>();
  for (const info of infos) {
    const existing = groups.get(info.category);
    if (existing) existing.push(info);
    else groups.set(info.category, [info]);
  }
  return [...groups.entries()];
}

function computeLocalEffectivePermissions(
  selectedRoleNames: readonly string[],
  overrides: readonly PermissionOverride[],
  roles: readonly RoleRecord[],
): Map<Permission, 'role' | 'grant' | 'deny'> {
  const result = new Map<Permission, 'role' | 'grant' | 'deny'>();
  for (const roleName of selectedRoleNames) {
    const role = roles.find((r) => r.name === roleName);
    if (role) {
      for (const perm of role.permissions) result.set(perm, 'role');
    }
  }
  for (const ov of overrides) {
    if (ov.effect === 'grant') result.set(ov.permission, 'grant');
  }
  for (const ov of overrides) {
    if (ov.effect === 'deny') result.set(ov.permission, 'deny');
  }
  return result;
}

export interface UserManagementScreenProps {
  selectedTab?: AccessTab | null;
  onSelectTab?: (tab: AccessTab) => void;
}

export function UserManagementScreen({
  selectedTab: routeTab = null,
  onSelectTab,
}: UserManagementScreenProps = {}) {
  const currentUser = useCurrentUser();
  const { hasPermission } = useSession();

  const canManageUsers = hasPermission('users:manage');
  const canManageRoles = hasPermission('roles:manage');
  const canManageKeys = hasPermission('keys:manage');
  const canReadAudit = hasPermission('audit:read');

  const pqcKeysQuery = usePqcKeys();
  const permissionsQuery = usePermissions();

  const availableTabs = useMemo<TabItem<AccessTab>[]>(() => {
    const tabs: TabItem<AccessTab>[] = [];
    if (canManageUsers) tabs.push({ id: 'users', label: 'Users' });
    if (canManageRoles) tabs.push({ id: 'roles', label: 'Roles & Permissions' });
    if (canReadAudit || canManageKeys) {
      tabs.push({ id: 'pqc', label: 'Post-Quantum Security & Audit' });
    }
    return tabs;
  }, [canManageUsers, canManageRoles, canReadAudit, canManageKeys]);

  const [localTab, setLocalTab] = useState<AccessTab | null>(null);
  const selectedTab = onSelectTab ? routeTab : localTab;
  const activeTab: AccessTab | null =
    selectedTab && availableTabs.some((t) => t.id === selectedTab)
      ? selectedTab
      : (availableTabs[0]?.id ?? null);

  const handleTabChange = (tab: AccessTab) => {
    if (onSelectTab) {
      onSelectTab(tab);
    } else {
      setLocalTab(tab);
    }
  };

  const pqcKeys = pqcKeysQuery.data;
  const permissions = permissionsQuery.data ?? [];

  return (
    <div className="space-y-5">
      {/* Post-Quantum Security Posture Banner */}
      <section
        aria-label="Post-quantum security posture"
        className="rounded-2xl border border-emerald-200 bg-emerald-50/70 px-4 py-3 flex flex-wrap items-center justify-between gap-3"
      >
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-100 text-emerald-800">
            <ShieldCheck className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold text-emerald-900">
              End-to-End NIST Post-Quantum Cryptography Active
            </div>
            <div className="text-xs text-emerald-800 break-words">
              FIPS 203 <span className="font-mono font-medium">ML-KEM-768</span> credential
              encapsulation · FIPS 204 <span className="font-mono font-medium">ML-DSA-65</span>{' '}
              signed bearer tokens &amp; tamper-evident audit log
            </div>
          </div>
        </div>
        {pqcKeys && (
          <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-emerald-900">
            <span className="rounded-lg bg-white/80 border border-emerald-200 px-2 py-1">
              KEM: {pqcKeys.credential_kem.key_id} (
              {shortFingerprint(pqcKeys.credential_kem.fingerprint_sha256)})
            </span>
            <span className="rounded-lg bg-white/80 border border-emerald-200 px-2 py-1">
              DSA: {pqcKeys.audit_signing.key_id}
            </span>
          </div>
        )}
      </section>

      {availableTabs.length === 0 ? (
        <section className="rounded-2xl border border-slate-200 bg-white p-6 space-y-4">
          <div className="flex items-start gap-3">
            <Lock className="h-5 w-5 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Administrator permissions required
              </h2>
              <p className="mt-1 text-sm text-slate-600">
                Managing users, custom roles, granular permissions, and post-quantum keys requires{' '}
                <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">
                  users:manage
                </code>{' '}
                or{' '}
                <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">
                  roles:manage
                </code>{' '}
                (enforced server-side). Your current account holds{' '}
                <strong>{currentUser.permissions.length}</strong> effective permissions.
              </p>
            </div>
          </div>

          <div className="border-t border-slate-200 pt-4">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-2">
              Your Effective Permissions ({currentUser.username})
            </h3>
            <ul className="flex flex-wrap gap-1.5" aria-label="Your effective permissions">
              {currentUser.permissions.map((perm) => (
                <li
                  key={perm}
                  className="rounded-md bg-slate-100 px-2 py-1 font-mono text-xs text-slate-700"
                >
                  {perm}
                </li>
              ))}
            </ul>
          </div>
        </section>
      ) : (
        activeTab && (
          <Tabs
            tabs={availableTabs}
            activeTab={activeTab}
            onTabChange={handleTabChange}
            ariaLabel="Users and access sections"
            renderPanel={(tabId) => {
              if (tabId === 'users' && canManageUsers) {
                return (
                  <UsersTab
                    currentUserId={currentUser.id}
                    callerPermissions={currentUser.permissions}
                    permissions={permissions}
                    pqcKeys={pqcKeys}
                  />
                );
              }
              if (tabId === 'roles' && canManageRoles) {
                return <RolesTab permissions={permissions} />;
              }
              if (tabId === 'pqc' && (canReadAudit || canManageKeys)) {
                return (
                  <PqcAuditTab
                    pqcKeys={pqcKeys}
                    canManageKeys={canManageKeys}
                    canReadAudit={canReadAudit}
                    canReadRoles={canManageUsers || canManageRoles}
                  />
                );
              }
              return null;
            }}
          />
        )
      )}
    </div>
  );
}

// =============================================================================================
// Tab 1: Users Management
// =============================================================================================

interface UsersTabProps {
  currentUserId: string;
  callerPermissions: readonly Permission[];
  permissions: readonly PermissionInfo[];
  pqcKeys: PqcPublicKeysResponse | undefined;
}

function UsersTab({ currentUserId, callerPermissions, permissions, pqcKeys }: UsersTabProps) {
  const usersHeadingId = useId();
  const usersQuery = useUsers(true);
  const rolesQuery = useRoles(true);
  const createUser = useCreateUser();
  const updateUser = useUpdateUser();
  const resetPassword = useResetUserPassword();
  const revokeSessions = useRevokeUserSessions();
  const deleteUser = useDeleteUser();

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [resetUserId, setResetUserId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FeedbackMessage | null>(null);
  const feedbackRef = useRef<HTMLDivElement | null>(null);
  const shouldFocusFeedbackRef = useRef(false);

  useEffect(() => {
    if (shouldFocusFeedbackRef.current && feedback && feedbackRef.current) {
      shouldFocusFeedbackRef.current = false;
      feedbackRef.current.focus();
    }
  }, [feedback]);

  const users = useMemo(() => usersQuery.data ?? [], [usersQuery.data]);
  const roles = useMemo(() => rolesQuery.data ?? [], [rolesQuery.data]);

  const filteredUsers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return users.filter((u) => {
      if (statusFilter === 'active' && !u.active) return false;
      if (statusFilter === 'inactive' && u.active) return false;
      if (roleFilter !== 'all' && !u.roles.includes(roleFilter)) return false;
      if (!q) return true;
      return (
        u.username.toLowerCase().includes(q) ||
        u.display_name.toLowerCase().includes(q) ||
        u.roles.some((r) => r.toLowerCase().includes(q))
      );
    });
  }, [users, search, statusFilter, roleFilter]);

  const activeCount = users.filter((u) => u.active).length;
  const totalSessions = users.reduce((sum, u) => sum + u.active_sessions, 0);

  const handleToggleActive = async (target: UserProfile) => {
    setFeedback(null);
    try {
      const updated = await updateUser.mutateAsync({
        userId: target.id,
        body: { active: !target.active },
      });
      setFeedback({
        kind: 'ok',
        text: updated.active
          ? `Reactivated ${updated.username}.`
          : `Deactivated ${updated.username} and revoked active sessions.`,
      });
    } catch (err) {
      setFeedback({ kind: 'err', text: errorMessage(err, 'Failed to update account status.') });
    }
  };

  const handleRevokeSessions = async (target: UserProfile) => {
    setFeedback(null);
    try {
      const res = await revokeSessions.mutateAsync(target.id);
      setFeedback({
        kind: 'ok',
        text: `Revoked ${res.revoked_count} active session(s) for ${target.username}.`,
      });
    } catch (err) {
      setFeedback({ kind: 'err', text: errorMessage(err, 'Failed to revoke sessions.') });
    }
  };

  const handleDeleteUser = async (target: UserProfile) => {
    setFeedback(null);
    try {
      await deleteUser.mutateAsync(target.id);
      setConfirmDeleteId(null);
      if (editingUserId === target.id) setEditingUserId(null);
      shouldFocusFeedbackRef.current = true;
      setFeedback({ kind: 'ok', text: `Deleted user ${target.username}.` });
    } catch (err) {
      setFeedback({ kind: 'err', text: errorMessage(err, 'Failed to delete user.') });
      throw err;
    }
  };

  if (usersQuery.isLoading) {
    return (
      <LoadingStatus as="p" className="text-sm text-slate-600">
        Loading user directory…
      </LoadingStatus>
    );
  }
  if (usersQuery.error) {
    return (
      <QueryErrorBanner
        error={usersQuery.error}
        title="Unable to load users."
        fallback="Could not load users."
        onRetry={() => void usersQuery.refetch()}
        isRetrying={usersQuery.isFetching}
      />
    );
  }

  return (
    <div className="space-y-4">
      <h2 id={usersHeadingId} className="sr-only">
        User accounts
      </h2>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <KpiCard label="Total users" value={String(users.length)} />
        <KpiCard label="Active accounts" value={String(activeCount)} />
        <KpiCard label="Active sessions" value={String(totalSessions)} />
        <KpiCard label="Available roles" value={String(roles.length)} />
      </div>

      <InlineDisclosure open={showCreateForm} onOpenChange={setShowCreateForm}>
        {({ open, triggerProps, panelProps, toggle }) => (
          <>
            {/* Filter & Actions Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4">
              <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
                <TextInput
                  type="search"
                  aria-label="Search users"
                  placeholder="Search username, name, or role…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="w-full sm:w-64 rounded-lg px-3 py-2 text-sm"
                />
                <Select
                  aria-label="Filter by status"
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value as 'all' | 'active' | 'inactive')}
                  className="rounded-lg px-3 py-2 text-sm"
                >
                  <option value="all">All statuses</option>
                  <option value="active">Active only</option>
                  <option value="inactive">Inactive only</option>
                </Select>
                <Select
                  aria-label="Filter by role"
                  value={roleFilter}
                  onChange={(e) => setRoleFilter(e.target.value)}
                  className="rounded-lg px-3 py-2 text-sm"
                >
                  <option value="all">All roles</option>
                  {roles.map((r) => (
                    <option key={r.id} value={r.name}>
                      {r.display_name}
                    </option>
                  ))}
                </Select>
              </div>

              <button
                {...triggerProps}
                type="button"
                onClick={() => {
                  toggle();
                  setFeedback(null);
                }}
                className="inline-flex min-h-10 items-center gap-2 rounded-full bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700"
              >
                <UserPlus className="h-4 w-4" aria-hidden="true" />
                {open ? 'Close form' : 'New user'}
              </button>
            </div>

            <TabFeedbackBanner feedback={feedback} bannerRef={feedbackRef} />

            {open && (
              <div {...panelProps}>
                <CreateUserForm
                  roles={roles}
                  permissions={permissions}
                  callerPermissions={callerPermissions}
                  pqcKeys={pqcKeys}
                  pending={createUser.isPending}
                  onSubmit={async (payload) => {
                    const created = await createUser.mutateAsync(payload);
                    setShowCreateForm(false);
                    setFeedback({
                      kind: 'ok',
                      text: `Created user ${created.username} with ML-KEM-768 protected credentials.`,
                    });
                  }}
                  onCancel={() => setShowCreateForm(false)}
                />
              </div>
            )}
          </>
        )}
      </InlineDisclosure>

      {/* Users List */}
      <section className="space-y-3" aria-labelledby={usersHeadingId}>
        {filteredUsers.length === 0 ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-600">
            No user accounts match the current filters.
          </div>
        ) : (
          filteredUsers.map((u) => {
            const isSelf = u.id === currentUserId;
            const isEditing = editingUserId === u.id;
            const isResetting = resetUserId === u.id;
            const isConfirmingDelete = confirmDeleteId === u.id;
            return (
              <InlineDisclosure
                key={u.id}
                open={isEditing}
                onOpenChange={(next) => {
                  setEditingUserId(next ? u.id : null);
                  if (next) {
                    setResetUserId(null);
                    setConfirmDeleteId(null);
                  }
                }}
              >
                {(editDisclosure) => (
                  <InlineDisclosure
                    open={isResetting}
                    onOpenChange={(next) => {
                      setResetUserId(next ? u.id : null);
                      if (next) {
                        setEditingUserId(null);
                        setConfirmDeleteId(null);
                      }
                    }}
                  >
                    {(resetDisclosure) => (
                      <article
                        aria-label={`User ${u.username}`}
                        className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="text-base font-semibold text-slate-900">
                                {u.display_name}
                              </h3>
                              <span className="font-mono text-xs text-slate-500">
                                @{u.username}
                              </span>
                              <span
                                className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                                  u.active
                                    ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                                    : 'bg-slate-100 text-slate-600 border border-slate-200'
                                }`}
                              >
                                {u.active ? 'Active' : 'Inactive'}
                              </span>
                              {isSelf && (
                                <span className="rounded-full bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-xs font-semibold text-indigo-800">
                                  You
                                </span>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                              {u.roles.map((r) => (
                                <span
                                  key={r}
                                  className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-700"
                                >
                                  {formatRoleLabel(r)}
                                </span>
                              ))}
                              {u.permission_overrides.map((ov) => (
                                <span
                                  key={ov.permission}
                                  title={ov.reason || `${ov.effect} ${ov.permission}`}
                                  className={`rounded-lg px-2 py-0.5 font-mono text-[11px] font-medium border ${
                                    ov.effect === 'grant'
                                      ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                      : 'bg-rose-50 text-rose-800 border-rose-200'
                                  }`}
                                >
                                  {ov.effect === 'grant' ? '+' : '−'}
                                  {ov.permission}
                                </span>
                              ))}
                            </div>

                            <div className="text-xs text-slate-500">
                              {u.permissions.length} effective permissions · {u.active_sessions}{' '}
                              active session(s) · Created {formatTimestamp(u.created_at)}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            <OutlinedButton
                              {...editDisclosure.triggerProps}
                              tone={isEditing ? 'primary' : 'neutral'}
                              onClick={editDisclosure.toggle}
                              className={`inline-flex min-h-9 items-center gap-1 rounded-full px-3 py-1.5 text-xs font-semibold ${
                                isEditing ? 'bg-indigo-50! text-indigo-900' : ''
                              }`}
                            >
                              {isEditing && (
                                <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                              {isEditing ? 'Close editor' : 'Edit access'}
                            </OutlinedButton>
                            <OutlinedButton
                              {...resetDisclosure.triggerProps}
                              tone={isResetting ? 'primary' : 'neutral'}
                              onClick={resetDisclosure.toggle}
                              className={`inline-flex min-h-9 items-center gap-1 rounded-full px-3 py-1.5 text-xs font-semibold ${
                                isResetting ? 'bg-indigo-50! text-indigo-900' : ''
                              }`}
                            >
                              <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                              Reset password
                            </OutlinedButton>
                            <OutlinedButton
                              disabled={revokeSessions.isPending}
                              onClick={() => void handleRevokeSessions(u)}
                              className="min-h-9 rounded-full px-3 py-1.5 text-xs font-semibold"
                            >
                              Revoke sessions
                            </OutlinedButton>
                            <OutlinedButton
                              disabled={isSelf || updateUser.isPending}
                              title={
                                isSelf
                                  ? 'Self-lockout protection prevents deactivating yourself'
                                  : ''
                              }
                              onClick={() => void handleToggleActive(u)}
                              className="inline-flex min-h-9 items-center gap-1 rounded-full px-3 py-1.5 text-xs font-semibold disabled:opacity-40"
                            >
                              {u.active ? (
                                <>
                                  <UserMinus className="h-3.5 w-3.5" aria-hidden="true" />
                                  Deactivate
                                </>
                              ) : (
                                <>
                                  <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
                                  Activate
                                </>
                              )}
                            </OutlinedButton>
                            <InlineConfirmAction
                              confirming={isConfirmingDelete}
                              onConfirmingChange={(next) => setConfirmDeleteId(next ? u.id : null)}
                              triggerLabel="Delete"
                              triggerIcon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
                              triggerDisabled={isSelf}
                              triggerTitle={
                                isSelf ? 'Self-lockout protection prevents deleting yourself' : ''
                              }
                              confirmGroupLabel={`Confirm delete ${u.username}`}
                              pending={deleteUser.isPending}
                              onConfirm={() => handleDeleteUser(u)}
                              fallbackFocusRef={feedbackRef}
                            />
                          </div>
                        </div>

                        {editDisclosure.open && (
                          <div {...editDisclosure.panelProps}>
                            <EditUserAccessPanel
                              user={u}
                              isSelf={isSelf}
                              roles={roles}
                              permissions={permissions}
                              callerPermissions={callerPermissions}
                              pending={updateUser.isPending}
                              onSave={async (body) => {
                                const updated = await updateUser.mutateAsync({
                                  userId: u.id,
                                  body,
                                });
                                setEditingUserId(null);
                                setFeedback({
                                  kind: 'ok',
                                  text: `Updated access for ${updated.username} (${updated.permissions.length} effective permissions).`,
                                });
                              }}
                              onCancel={() => setEditingUserId(null)}
                            />
                          </div>
                        )}

                        {resetDisclosure.open && (
                          <div {...resetDisclosure.panelProps}>
                            <ResetPasswordPanel
                              user={u}
                              pqcKeys={pqcKeys}
                              pending={resetPassword.isPending}
                              onSubmit={async (newPassword) => {
                                if (!pqcKeys) throw new Error('PQC keys are still loading.');
                                const [initialChallengeRes, { encapsulateChallengedPassword }] =
                                  await Promise.all([
                                    apiCall('post', '/crypto/pqc-challenge'),
                                    import('../lib/pqcKem'),
                                  ]);
                                let challengeRes = initialChallengeRes;
                                const activeKeys =
                                  pqcKeys.credential_kem.key_id === challengeRes.key_id
                                    ? pqcKeys
                                    : await apiCall('get', '/crypto/pqc-keys');
                                if (activeKeys.credential_kem.key_id !== challengeRes.key_id) {
                                  challengeRes = await apiCall('post', '/crypto/pqc-challenge');
                                }
                                const env = await encapsulateChallengedPassword(
                                  activeKeys.credential_kem,
                                  `users.reset-password:${u.id}`,
                                  challengeRes.challenge,
                                  newPassword,
                                );
                                const res = await resetPassword.mutateAsync({
                                  userId: u.id,
                                  body: { pqc_encrypted_password: env },
                                });
                                setResetUserId(null);
                                setFeedback({
                                  kind: 'ok',
                                  text: `Reset password for ${u.username} via ML-KEM-768 and revoked ${res.revoked_count} active session(s).`,
                                });
                              }}
                              onCancel={() => setResetUserId(null)}
                            />
                          </div>
                        )}
                      </article>
                    )}
                  </InlineDisclosure>
                )}
              </InlineDisclosure>
            );
          })
        )}
      </section>
    </div>
  );
}

interface CreateUserFormProps {
  roles: readonly RoleRecord[];
  permissions: readonly PermissionInfo[];
  callerPermissions: readonly Permission[];
  pqcKeys: PqcPublicKeysResponse | undefined;
  pending: boolean;
  onSubmit: (body: {
    username: string;
    display_name: string;
    pqc_encrypted_password: PqcEncryptedEnvelope;
    roles: string[];
    permission_overrides: PermissionOverride[];
  }) => Promise<void>;
  onCancel: () => void;
}

function CreateUserForm({
  roles,
  permissions,
  callerPermissions,
  pqcKeys,
  pending,
  onSubmit,
  onCancel,
}: CreateUserFormProps) {
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [selectedRoles, setSelectedRoles] = useState<string[]>(['viewer']);
  const [overrides, setOverrides] = useState<PermissionOverride[]>([]);
  const [highRiskConfirmed, setHighRiskConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveMap = useMemo(
    () => computeLocalEffectivePermissions(selectedRoles, overrides, roles),
    [selectedRoles, overrides, roles],
  );
  const grantedHighRisk = useMemo(
    () =>
      [...effectiveMap.entries()]
        .filter(([perm, src]) => src !== 'deny' && HIGH_RISK_PERMISSIONS.has(perm))
        .map(([perm]) => perm),
    [effectiveMap],
  );
  const includesDelegatedApprover = useMemo(
    () =>
      hasFullAdminPermissions(callerPermissions) &&
      [...effectiveMap.entries()].some(
        ([perm, src]) =>
          src !== 'deny' &&
          DELEGABLE_APPROVER_PERMISSIONS.has(perm) &&
          !callerPermissions.includes(perm),
      ),
    [callerPermissions, effectiveMap],
  );
  const toggleRole = (roleName: string) => {
    setSelectedRoles((prev) =>
      prev.includes(roleName) ? prev.filter((r) => r !== roleName) : [...prev, roleName],
    );
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    if (!pqcKeys) {
      setError('Waiting for server ML-KEM-768 public key.');
      return;
    }
    if (selectedRoles.length === 0) {
      setError('Select at least one role.');
      return;
    }
    if (grantedHighRisk.length > 0 && !highRiskConfirmed) {
      setError('Confirm granting high-risk permissions before creating this user.');
      return;
    }
    try {
      const trimmedUser = username.trim();
      const [initialChallengeRes, { encapsulateChallengedPassword }] = await Promise.all([
        apiCall('post', '/crypto/pqc-challenge'),
        import('../lib/pqcKem'),
      ]);
      let challengeRes = initialChallengeRes;
      const activeKeys =
        pqcKeys.credential_kem.key_id === challengeRes.key_id
          ? pqcKeys
          : await apiCall('get', '/crypto/pqc-keys');
      if (activeKeys.credential_kem.key_id !== challengeRes.key_id) {
        challengeRes = await apiCall('post', '/crypto/pqc-challenge');
      }
      const envelope = await encapsulateChallengedPassword(
        activeKeys.credential_kem,
        `users.create:${trimmedUser}`,
        challengeRes.challenge,
        password,
      );
      await onSubmit({
        username: trimmedUser,
        display_name: displayName.trim(),
        pqc_encrypted_password: envelope,
        roles: selectedRoles,
        permission_overrides: overrides,
      });
    } catch (err) {
      setError(errorMessage(err, 'Failed to create user.'));
    }
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      aria-label="Create user"
      className="rounded-2xl border border-indigo-200 bg-white p-5 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold text-slate-900">Create local user account</h3>
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 text-xs font-medium text-emerald-800">
          <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
          ML-KEM-768 encrypted transport
        </span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <label htmlFor="new-user-username" className="block text-xs font-medium text-slate-700">
            Username
          </label>
          <TextInput
            id="new-user-username"
            type="text"
            required
            placeholder="taylor.auditor"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
          />
        </div>
        <div>
          <label
            htmlFor="new-user-display-name"
            className="block text-xs font-medium text-slate-700"
          >
            Display name
          </label>
          <TextInput
            id="new-user-display-name"
            type="text"
            required
            placeholder="Taylor Auditor"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
          />
        </div>
        <div>
          <label htmlFor="new-user-password" className="block text-xs font-medium text-slate-700">
            Initial password (min 8 chars)
          </label>
          <TextInput
            id="new-user-password"
            type="password"
            required
            minLength={8}
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
          />
        </div>
      </div>

      <fieldset className="rounded-xl border border-slate-200 bg-white px-3.5 pb-3 pt-2">
        <legend className="px-1.5 text-xs font-medium text-slate-700">Assign roles</legend>
        <div className="flex flex-wrap gap-2 pt-1">
          {roles.map((r) => {
            const checked = selectedRoles.includes(r.name);
            const missing = missingGrantablePermissions(callerPermissions, r.permissions, false);
            const disabled = !checked && missing.length > 0;
            const delegated = isDelegatedApproverRole(r, callerPermissions, false);
            return (
              <div key={r.id} className="inline-flex items-center gap-1.5">
                <label
                  title={
                    disabled
                      ? `Cannot assign role: caller lacks non-delegable permission(s) [${missing.join(', ')}]`
                      : undefined
                  }
                  className={`inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs font-medium ${
                    disabled
                      ? 'border-slate-200 bg-slate-100 text-slate-400 cursor-not-allowed'
                      : checked
                        ? 'border-indigo-500 bg-indigo-50 text-indigo-900 cursor-pointer'
                        : 'border-slate-200 bg-slate-50 text-slate-700 cursor-pointer'
                  }`}
                >
                  <Checkbox
                    checked={checked}
                    disabled={disabled}
                    onChange={() => toggleRole(r.name)}
                  />
                  <span>{r.display_name}</span>
                  {!r.built_in && (
                    <span className="rounded bg-white px-1.5 py-0.5 text-[10px] text-indigo-700 border border-indigo-200">
                      Custom
                    </span>
                  )}
                </label>
                {delegated && (
                  <span className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600">
                    Delegated
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </fieldset>

      <PermissionOverridesEditor
        overrides={overrides}
        permissions={permissions}
        callerPermissions={callerPermissions}
        isSelf={false}
        defaultEffect="grant"
        onChange={setOverrides}
        heading="Optional per-user permission overrides (deny always overrides grant)"
        permissionAriaLabel="Override permission"
        effectAriaLabel="Override effect"
        reasonAriaLabel="Override reason"
        reasonPlaceholder="Audit justification…"
        actionLabel="Add override"
        removeAriaLabel={(permission) => `Remove override ${permission}`}
      />

      <HighRiskConfirmationBanner
        permissions={grantedHighRisk}
        headingPrefix="High-risk permissions selected"
        confirmationLabel="I confirm granting these high-risk permissions (recorded in the ML-DSA-65 signed audit log)."
        note={
          includesDelegatedApprover
            ? 'Separation of duties enforced: you cannot assign Approver to yourself, and policy authors cannot approve their own versions.'
            : undefined
        }
        confirmed={highRiskConfirmed}
        onConfirmedChange={setHighRiskConfirmed}
      />

      <InlineErrorAlert error={error} />

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          disabled={pending}
          className="inline-flex min-h-10 items-center gap-2 rounded-full bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          <UserPlus className="h-4 w-4" aria-hidden="true" />
          {pending ? 'Encapsulating & creating…' : 'Create user (ML-KEM-768)'}
        </button>
        <OutlinedButton
          onClick={onCancel}
          className="min-h-10 rounded-full px-4 py-2 text-sm font-medium"
        >
          Cancel
        </OutlinedButton>
      </div>
    </form>
  );
}

interface EditUserAccessPanelProps {
  user: UserProfile;
  isSelf: boolean;
  roles: readonly RoleRecord[];
  permissions: readonly PermissionInfo[];
  callerPermissions: readonly Permission[];
  pending: boolean;
  onSave: (body: {
    display_name: string;
    roles: string[];
    permission_overrides: PermissionOverride[];
  }) => Promise<void>;
  onCancel: () => void;
}

function EditUserAccessPanel({
  user,
  isSelf,
  roles,
  permissions,
  callerPermissions,
  pending,
  onSave,
  onCancel,
}: EditUserAccessPanelProps) {
  const [displayName, setDisplayName] = useState(user.display_name);
  const [selectedRoles, setSelectedRoles] = useState<string[]>([...user.roles]);
  const [overrides, setOverrides] = useState<PermissionOverride[]>(
    user.permission_overrides.map((ov) => ({ ...ov })),
  );
  const [highRiskConfirmed, setHighRiskConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveMap = useMemo(
    () => computeLocalEffectivePermissions(selectedRoles, overrides, roles),
    [selectedRoles, overrides, roles],
  );

  const newlyGrantedHighRisk = useMemo(
    () =>
      [...effectiveMap.entries()]
        .filter(
          ([perm, src]) =>
            src !== 'deny' && HIGH_RISK_PERMISSIONS.has(perm) && !user.permissions.includes(perm),
        )
        .map(([perm]) => perm),
    [effectiveMap, user.permissions],
  );
  const newlyGrantsApprover = useMemo(
    () =>
      !isSelf &&
      hasFullAdminPermissions(callerPermissions) &&
      newlyGrantedHighRisk.some(
        (perm) => DELEGABLE_APPROVER_PERMISSIONS.has(perm) && !callerPermissions.includes(perm),
      ),
    [isSelf, callerPermissions, newlyGrantedHighRisk],
  );
  const grouped = useMemo(() => groupPermissions(permissions), [permissions]);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    if (selectedRoles.length === 0) {
      setError('User must retain at least one role.');
      return;
    }
    if (newlyGrantedHighRisk.length > 0 && !highRiskConfirmed) {
      setError('Confirm granting new high-risk permissions before saving.');
      return;
    }
    try {
      await onSave({
        display_name: displayName.trim(),
        roles: selectedRoles,
        permission_overrides: overrides,
      });
    } catch (err) {
      setError(errorMessage(err, 'Could not save user changes.'));
    }
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      aria-label={`Edit access for ${user.username}`}
      className="border-t border-slate-200 pt-4 space-y-4"
    >
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label
            htmlFor={`edit-display-${user.id}`}
            className="block text-xs font-medium text-slate-700"
          >
            Display name
          </label>
          <TextInput
            id={`edit-display-${user.id}`}
            type="text"
            required
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            className="mt-1 w-full rounded-lg px-3 py-1.5 text-sm"
          />
        </div>
        <fieldset className="rounded-xl border border-slate-200 bg-white px-3.5 pb-3 pt-2">
          <legend className="px-1.5 text-xs font-medium text-slate-700">Assigned roles</legend>
          <div className="flex flex-wrap gap-1.5 pt-1">
            {roles.map((r) => {
              const checked = selectedRoles.includes(r.name);
              const missing = missingGrantablePermissions(callerPermissions, r.permissions, isSelf);
              const disabled = !checked && missing.length > 0;
              const delegated = isDelegatedApproverRole(r, callerPermissions, isSelf);
              return (
                <div key={r.id} className="inline-flex items-center gap-1">
                  <label
                    title={
                      disabled
                        ? isSelf
                          ? `Separation of duties: cannot self-assign ${r.display_name} or unheld permission(s) [${missing.join(', ')}]`
                          : `Cannot assign role: caller lacks non-delegable permission(s) [${missing.join(', ')}]`
                        : undefined
                    }
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs ${
                      disabled
                        ? 'border-slate-200 bg-slate-100 text-slate-400 cursor-not-allowed'
                        : checked
                          ? 'border-indigo-500 bg-indigo-50 text-indigo-900 font-medium cursor-pointer'
                          : 'border-slate-200 bg-slate-50 text-slate-700 cursor-pointer'
                    }`}
                  >
                    <Checkbox
                      checked={checked}
                      disabled={disabled}
                      onChange={() =>
                        setSelectedRoles((prev) =>
                          prev.includes(r.name)
                            ? prev.filter((item) => item !== r.name)
                            : [...prev, r.name],
                        )
                      }
                    />
                    <span>{r.display_name}</span>
                  </label>
                  {delegated && (
                    <span className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600">
                      Delegated
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          {isSelf && (
            <p className="mt-2 text-[11px] text-slate-600">
              Separation of duties: you cannot assign Approver or grant unheld permissions to your
              own account.
            </p>
          )}
        </fieldset>
      </div>

      <PermissionOverridesEditor
        overrides={overrides}
        permissions={permissions}
        callerPermissions={callerPermissions}
        isSelf={isSelf}
        defaultEffect="deny"
        onChange={setOverrides}
        heading="Per-user permission overrides (deny overrides role & grant)"
        permissionAriaLabel="Edit override permission"
        effectAriaLabel="Edit override effect"
        reasonAriaLabel="Edit override reason"
        reasonPlaceholder="Reason…"
        actionLabel="Apply override"
        removeAriaLabel={(permission) => `Remove ${permission} override`}
      />

      {/* Live Effective Permissions Inspector */}
      <div className="rounded-xl border border-slate-200 bg-white p-3 space-y-2">
        <div className="text-xs font-semibold text-slate-700">
          Effective permissions preview (
          {[...effectiveMap.values()].filter((s) => s !== 'deny').length} granted)
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
          {grouped.map(([category, items]) => (
            <div key={category} className="rounded-lg border border-slate-100 bg-slate-50/70 p-2">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 mb-1">
                {category}
              </div>
              <ul className="space-y-1">
                {items.map((item) => {
                  const source = effectiveMap.get(item.permission);
                  return (
                    <li
                      key={item.permission}
                      className="flex items-center justify-between gap-2 text-xs"
                    >
                      <span
                        className={`font-mono truncate ${
                          source && source !== 'deny'
                            ? 'text-slate-900 font-medium'
                            : 'text-slate-500'
                        }`}
                      >
                        {item.permission}
                      </span>
                      {source === 'role' && (
                        <span className="shrink-0 rounded bg-slate-200 px-1.5 py-0.5 text-[10px] text-slate-700">
                          Role
                        </span>
                      )}
                      {source === 'grant' && (
                        <span className="shrink-0 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-800">
                          +Grant
                        </span>
                      )}
                      {source === 'deny' && (
                        <span className="shrink-0 rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-800">
                          −Deny
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      </div>

      <HighRiskConfirmationBanner
        permissions={newlyGrantedHighRisk}
        headingPrefix="New high-risk permissions"
        confirmationLabel={`I confirm granting elevated high-risk permissions to ${user.username}.`}
        note={
          !isSelf && newlyGrantsApprover
            ? 'Separation of duties enforced: you cannot assign Approver to yourself, and policy authors cannot approve their own versions.'
            : undefined
        }
        confirmed={highRiskConfirmed}
        onConfirmedChange={setHighRiskConfirmed}
      />

      <InlineErrorAlert error={error} />

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          disabled={pending}
          className="min-h-9 rounded-full bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          {pending ? 'Saving…' : 'Save user access'}
        </button>
        <OutlinedButton
          onClick={onCancel}
          className="min-h-9 rounded-full px-4 py-1.5 text-xs font-medium"
        >
          Cancel
        </OutlinedButton>
      </div>
    </form>
  );
}

interface ResetPasswordPanelProps {
  user: UserProfile;
  pqcKeys: PqcPublicKeysResponse | undefined;
  pending: boolean;
  onSubmit: (newPassword: string) => Promise<void>;
  onCancel: () => void;
}

function ResetPasswordPanel({
  user,
  pqcKeys,
  pending,
  onSubmit,
  onCancel,
}: ResetPasswordPanelProps) {
  const [newPassword, setNewPassword] = useState('');
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    if (newPassword.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    try {
      await onSubmit(newPassword);
    } catch (err) {
      setError(errorMessage(err, 'Password reset failed.'));
    }
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      aria-label={`Reset password for ${user.username}`}
      className="border-t border-slate-200 pt-3 flex flex-wrap items-end gap-3"
    >
      <div className="flex-1 min-w-[200px]">
        <label htmlFor={`reset-pw-${user.id}`} className="block text-xs font-medium text-slate-700">
          New password for {user.username} (encrypted via ML-KEM-768 · revokes sessions)
        </label>
        <TextInput
          id={`reset-pw-${user.id}`}
          type="password"
          required
          minLength={8}
          autoComplete="new-password"
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          className="mt-1 w-full rounded-lg px-3 py-1.5 text-sm"
        />
      </div>
      <div className="flex items-center gap-2">
        <button
          type="submit"
          disabled={pending || !pqcKeys}
          className="min-h-9 rounded-full bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          {pending ? 'Encapsulating…' : 'Set password (ML-KEM-768)'}
        </button>
        <OutlinedButton onClick={onCancel} className="min-h-9 rounded-full px-3 py-1.5 text-xs">
          Cancel
        </OutlinedButton>
      </div>
      {error && (
        <div
          role="alert"
          className="w-full rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-800"
        >
          {error}
        </div>
      )}
    </form>
  );
}

// =============================================================================================
// Tab 2: Roles & Granular Permission Matrix
// =============================================================================================

interface RolesTabProps {
  permissions: readonly PermissionInfo[];
}

function RolesTab({ permissions }: RolesTabProps) {
  const rolesQuery = useRoles(true);
  const createRole = useCreateRole();
  const updateRole = useUpdateRole();
  const deleteRole = useDeleteRole();

  const roles = useMemo(() => rolesQuery.data ?? [], [rolesQuery.data]);
  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackMessage | null>(null);
  const feedbackRef = useRef<HTMLDivElement | null>(null);
  const shouldFocusFeedbackRef = useRef(false);

  useEffect(() => {
    if (shouldFocusFeedbackRef.current && feedback && feedbackRef.current) {
      shouldFocusFeedbackRef.current = false;
      feedbackRef.current.focus();
    }
  }, [feedback]);

  const selectedRole = roles.find((r) => r.id === selectedRoleId) ?? roles[0] ?? null;

  if (rolesQuery.isLoading) {
    return (
      <LoadingStatus as="p" className="text-sm text-slate-600">
        Loading role definitions…
      </LoadingStatus>
    );
  }
  if (rolesQuery.error) {
    return (
      <QueryErrorBanner
        error={rolesQuery.error}
        title="Unable to load roles."
        fallback="Could not load roles."
        onRetry={() => void rolesQuery.refetch()}
        isRetrying={rolesQuery.isFetching}
      />
    );
  }

  return (
    <div className="space-y-4">
      <InlineDisclosure open={showCreate} onOpenChange={setShowCreate}>
        {({ open, triggerProps, panelProps, toggle }) => (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Role Definitions &amp; Permission Matrix
                </h2>
                <p className="text-xs text-slate-500">
                  Customize built-in roles or create custom roles. Shrinking permissions immediately
                  revokes active sessions for affected users.
                </p>
              </div>
              <button
                {...triggerProps}
                type="button"
                onClick={() => {
                  toggle();
                  setFeedback(null);
                }}
                className="inline-flex min-h-10 items-center gap-2 rounded-full bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                {open ? 'Close role form' : 'New custom role'}
              </button>
            </div>

            <TabFeedbackBanner feedback={feedback} bannerRef={feedbackRef} />

            {open && (
              <div {...panelProps}>
                <CreateRoleForm
                  permissions={permissions}
                  pending={createRole.isPending}
                  onSubmit={async (body) => {
                    const created = await createRole.mutateAsync(body);
                    setSelectedRoleId(created.id);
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
                  setSelectedRoleId(role.id);
                  setFeedback(null);
                }}
                className={`w-full text-left rounded-2xl border p-3.5 transition-colors ${
                  active
                    ? 'border-indigo-500 bg-indigo-50/70'
                    : 'border-slate-200 bg-white hover:bg-slate-50'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-sm text-slate-900">{role.display_name}</span>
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
              onSave={async (body) => {
                const updated = await updateRole.mutateAsync({ roleId: selectedRole.id, body });
                setFeedback({
                  kind: 'ok',
                  text: `Saved permission matrix for "${updated.display_name}" (${updated.permissions.length} permissions).`,
                });
              }}
              onDelete={async () => {
                await deleteRole.mutateAsync(selectedRole.id);
                setSelectedRoleId(null);
                shouldFocusFeedbackRef.current = true;
                setFeedback({
                  kind: 'ok',
                  text: `Deleted custom role "${selectedRole.display_name}".`,
                });
              }}
              deleteFallbackFocusRef={feedbackRef}
            />
          )}
        </div>
      </div>
    </div>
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
  const [error, setError] = useState<string | null>(null);

  const grouped = useMemo(() => groupPermissions(permissions), [permissions]);
  const selectedHighRisk = selected.filter((p) => HIGH_RISK_PERMISSIONS.has(p));

  const togglePerm = (perm: Permission) => {
    setSelected((prev) =>
      prev.includes(perm) ? prev.filter((item) => item !== perm) : [...prev, perm],
    );
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    if (selected.length === 0) {
      setError('Select at least one permission.');
      return;
    }
    if (selectedHighRisk.length > 0 && !highRiskConfirmed) {
      setError('Confirm including high-risk permissions in this custom role.');
      return;
    }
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
      onSubmit={(e) => void handleSubmit(e)}
      aria-label="Create custom role"
      className="rounded-2xl border border-indigo-200 bg-white p-5 space-y-4"
    >
      <h3 className="text-base font-semibold text-slate-900">New custom role</h3>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <label htmlFor="new-role-slug" className="block text-xs font-medium text-slate-700">
            Role slug (lowercase_snake)
          </label>
          <TextInput
            id="new-role-slug"
            type="text"
            required
            placeholder="compliance_auditor"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="mt-1 w-full rounded-lg px-3 py-2 text-sm font-mono"
          />
        </div>
        <div>
          <label
            htmlFor="new-role-display-name"
            className="block text-xs font-medium text-slate-700"
          >
            Display name
          </label>
          <TextInput
            id="new-role-display-name"
            type="text"
            required
            placeholder="Compliance Auditor"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
          />
        </div>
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
      />

      <HighRiskConfirmationBanner
        permissions={selectedHighRisk}
        headingPrefix="High-risk permissions selected"
        confirmationLabel="I confirm creating a custom role with elevated high-risk permissions."
        confirmed={highRiskConfirmed}
        onConfirmedChange={setHighRiskConfirmed}
      />

      <InlineErrorAlert error={error} />

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          disabled={pending}
          className="min-h-10 rounded-full bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          {pending ? 'Creating role…' : 'Create role'}
        </button>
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
  onSave: (body: {
    display_name: string;
    description: string;
    permissions: Permission[];
  }) => Promise<void>;
  onDelete: () => Promise<void>;
  deleteFallbackFocusRef?: RefObject<HTMLElement | null>;
}

function RolePermissionEditor({
  role,
  permissions,
  saving,
  deleting,
  onSave,
  onDelete,
  deleteFallbackFocusRef,
}: RolePermissionEditorProps) {
  const [displayName, setDisplayName] = useState(role.display_name);
  const [description, setDescription] = useState(role.description);
  const [selected, setSelected] = useState<Permission[]>([...role.permissions]);
  const [highRiskConfirmed, setHighRiskConfirmed] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const grouped = useMemo(() => groupPermissions(permissions), [permissions]);
  const lockedPermissions: Permission[] =
    role.name === 'admin' ? ['users:manage', 'roles:manage'] : [];

  const newlyGrantedHighRisk = selected.filter(
    (p) => HIGH_RISK_PERMISSIONS.has(p) && !role.permissions.includes(p),
  );
  const shrunk = role.permissions.some((p) => !selected.includes(p));

  const togglePerm = (perm: Permission) => {
    if (lockedPermissions.includes(perm)) return;
    setSelected((prev) =>
      prev.includes(perm) ? prev.filter((item) => item !== perm) : [...prev, perm],
    );
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    if (selected.length === 0) {
      setError('Role must retain at least one permission.');
      return;
    }
    if (newlyGrantedHighRisk.length > 0 && !highRiskConfirmed) {
      setError('Confirm adding new high-risk permissions before saving.');
      return;
    }
    try {
      await onSave({
        display_name: displayName.trim(),
        description: description.trim(),
        permissions: selected,
      });
      setHighRiskConfirmed(false);
    } catch (err) {
      setError(errorMessage(err, 'Could not update role.'));
    }
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      aria-label={`Edit role ${role.name}`}
      className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-base font-semibold text-slate-900">{role.display_name}</h3>
            <span className="font-mono text-xs text-slate-500">{role.name}</span>
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            Assigned to {role.user_count} user(s) · Updated {formatTimestamp(role.updated_at)}
          </p>
        </div>

        {!role.built_in && (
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

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor="edit-role-display" className="block text-xs font-medium text-slate-700">
            Display name
          </label>
          <TextInput
            id="edit-role-display"
            type="text"
            required
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            className="mt-1 w-full rounded-lg px-3 py-1.5 text-sm"
          />
        </div>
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
        onConfirmedChange={setHighRiskConfirmed}
      />

      <InlineErrorAlert error={error} />

      <button
        type="submit"
        disabled={saving}
        className="min-h-10 rounded-full bg-indigo-600 px-5 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
      >
        {saving ? 'Saving permissions…' : 'Save role permissions'}
      </button>
    </form>
  );
}

interface PermissionOverridesEditorProps {
  overrides: readonly PermissionOverride[];
  permissions: readonly PermissionInfo[];
  callerPermissions: readonly Permission[];
  isSelf?: boolean;
  defaultEffect: PermissionEffect;
  onChange: (next: PermissionOverride[]) => void;
  heading: string;
  permissionAriaLabel: string;
  effectAriaLabel: string;
  reasonAriaLabel: string;
  reasonPlaceholder: string;
  actionLabel: string;
  removeAriaLabel: (permission: Permission) => string;
}

function PermissionOverridesEditor({
  overrides,
  permissions,
  callerPermissions,
  isSelf = false,
  defaultEffect,
  onChange,
  heading,
  permissionAriaLabel,
  effectAriaLabel,
  reasonAriaLabel,
  reasonPlaceholder,
  actionLabel,
  removeAriaLabel,
}: PermissionOverridesEditorProps) {
  const [overridePerm, setOverridePerm] = useState<Permission>('audit:read');
  const [overrideEffect, setOverrideEffect] = useState<PermissionEffect>(defaultEffect);
  const [overrideReason, setOverrideReason] = useState('');

  const canApplyOverride =
    overrideEffect === 'deny' || canGrantPermission(callerPermissions, overridePerm, isSelf);

  const upsertOverride = () => {
    if (!canApplyOverride) return;
    onChange([
      ...overrides.filter((ov) => ov.permission !== overridePerm),
      { permission: overridePerm, effect: overrideEffect, reason: overrideReason.trim() },
    ]);
    setOverrideReason('');
  };

  const removeOverride = (permission: Permission) => {
    onChange(overrides.filter((item) => item.permission !== permission));
  };

  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2.5">
      <div className="text-xs font-semibold text-slate-700">{heading}</div>
      <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
        <Select
          aria-label={permissionAriaLabel}
          value={overridePerm}
          onChange={(e) => setOverridePerm(e.target.value as Permission)}
          className="sm:col-span-4 rounded-lg px-2.5 py-1.5 text-xs"
        >
          {permissions.map((p) => {
            const permDisabled =
              overrideEffect === 'grant' &&
              !canGrantPermission(callerPermissions, p.permission, isSelf);
            return (
              <option key={p.permission} value={p.permission} disabled={permDisabled}>
                {p.permission} — {p.label}
                {permDisabled ? (isSelf ? ' (self-escalation blocked)' : ' (unheld)') : ''}
              </option>
            );
          })}
        </Select>
        <Select
          aria-label={effectAriaLabel}
          value={overrideEffect}
          onChange={(e) => setOverrideEffect(e.target.value as PermissionEffect)}
          className="sm:col-span-2 rounded-lg px-2.5 py-1.5 text-xs"
        >
          <option value="grant">Grant (+)</option>
          <option value="deny">Deny (−)</option>
        </Select>
        <TextInput
          type="text"
          aria-label={reasonAriaLabel}
          placeholder={reasonPlaceholder}
          value={overrideReason}
          onChange={(e) => setOverrideReason(e.target.value)}
          className="sm:col-span-4 rounded-lg px-2.5 py-1.5 text-xs"
        />
        <OutlinedButton
          tone="primary"
          disabled={!canApplyOverride}
          onClick={upsertOverride}
          className="sm:col-span-2 rounded-lg px-3 py-1.5 text-xs font-semibold disabled:opacity-40"
        >
          {actionLabel}
        </OutlinedButton>
      </div>
      {overrides.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {overrides.map((ov) => (
            <span
              key={ov.permission}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-0.5 text-xs font-mono ${
                ov.effect === 'grant'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  : 'border-rose-200 bg-rose-50 text-rose-900'
              }`}
            >
              {ov.effect === 'grant' ? '+' : '−'}
              {ov.permission}
              <button
                type="button"
                aria-label={removeAriaLabel(ov.permission)}
                onClick={() => removeOverride(ov.permission)}
                className="ml-1 font-sans font-bold hover:opacity-75"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

interface HighRiskConfirmationBannerProps {
  permissions: readonly Permission[];
  headingPrefix: string;
  confirmationLabel: string;
  note?: string;
  confirmed: boolean;
  onConfirmedChange: (confirmed: boolean) => void;
}

function HighRiskConfirmationBanner({
  permissions,
  headingPrefix,
  confirmationLabel,
  note,
  confirmed,
  onConfirmedChange,
}: HighRiskConfirmationBannerProps) {
  if (permissions.length === 0) return null;
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 space-y-2 text-xs text-amber-950">
      <div className="flex items-center gap-2 font-semibold">
        <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0" aria-hidden="true" />
        {headingPrefix}: {permissions.join(', ')}
      </div>
      <label className="flex items-center gap-2 cursor-pointer">
        <Checkbox checked={confirmed} onChange={(e) => onConfirmedChange(e.target.checked)} />
        <span>{confirmationLabel}</span>
      </label>
      {note && <p className="pl-6 text-[11px] text-amber-900">{note}</p>}
    </div>
  );
}

interface TabFeedbackBannerProps {
  feedback: FeedbackMessage | null;
  bannerRef?: RefObject<HTMLDivElement | null>;
}

function TabFeedbackBanner({ feedback, bannerRef }: TabFeedbackBannerProps) {
  if (!feedback) return null;
  return (
    <div
      ref={bannerRef}
      tabIndex={-1}
      role={feedback.kind === 'err' ? 'alert' : 'status'}
      className={`rounded-xl border px-4 py-3 text-sm ${
        feedback.kind === 'err'
          ? 'border-rose-200 bg-rose-50 text-rose-900'
          : 'border-emerald-200 bg-emerald-50 text-emerald-900'
      }`}
    >
      {feedback.text}
    </div>
  );
}

function InlineErrorAlert({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <div
      role="alert"
      className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
    >
      {error}
    </div>
  );
}

interface PermissionMatrixGridProps {
  grouped: readonly [string, PermissionInfo[]][];
  selected: readonly Permission[];
  lockedPermissions: readonly Permission[];
  onToggle: (perm: Permission) => void;
}

function PermissionMatrixGrid({
  grouped,
  selected,
  lockedPermissions,
  onToggle,
}: PermissionMatrixGridProps) {
  const baseId = useId();
  return (
    <div
      role="group"
      className="grid grid-cols-1 md:grid-cols-2 gap-3"
      aria-label="Permission matrix"
    >
      {grouped.map(([category, items]) => (
        <fieldset
          key={category}
          className="rounded-xl border border-slate-200 bg-slate-50/60 p-3 space-y-2"
        >
          <legend className="px-1 text-xs font-semibold text-slate-700">{category}</legend>
          {items.map((item) => {
            const checked = selected.includes(item.permission);
            const locked = lockedPermissions.includes(item.permission);
            const inputId = `${baseId}-${item.permission}`;
            return (
              <div
                key={item.permission}
                className={`flex items-start gap-2.5 rounded-lg p-1.5 text-xs ${
                  locked ? 'border border-slate-200 bg-slate-100/70' : 'hover:bg-white'
                }`}
              >
                <Checkbox
                  id={inputId}
                  checked={checked}
                  disabled={locked}
                  onChange={() => onToggle(item.permission)}
                  className="mt-0.5 shrink-0"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <label
                      htmlFor={inputId}
                      className={`font-medium text-slate-900 ${
                        locked ? 'cursor-not-allowed' : 'cursor-pointer'
                      }`}
                    >
                      {item.label}
                    </label>
                    <code className="font-mono text-[11px] text-slate-500">{item.permission}</code>
                    {item.high_risk && (
                      <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-900">
                        High risk
                      </span>
                    )}
                    {locked && (
                      <span className="inline-flex items-center gap-1 rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700">
                        <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                        Required
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-500 mt-0.5">{item.description}</p>
                </div>
              </div>
            );
          })}
        </fieldset>
      ))}
    </div>
  );
}

// =============================================================================================
// Tab 3: Post-Quantum Cryptography Keys & Client-Side ML-DSA-65 Audit Verifier
// =============================================================================================

interface PqcAuditTabProps {
  pqcKeys: PqcPublicKeysResponse | undefined;
  canManageKeys: boolean;
  canReadAudit: boolean;
  canReadRoles: boolean;
}

const AUDIT_PAGE_SIZE = 100;

const AUDIT_ACTION_OPTIONS: readonly string[] = [
  'audit.export',
  'auth.login',
  'catalog.doc.upsert',
  'classification.review',
  'connection.create',
  'connection.delete',
  'connection.update',
  'discovery.complete',
  'discovery.enqueue',
  'discovery.fail',
  'key.create',
  'key.rotate',
  'pipeline.create',
  'policy.create',
  'policy.version.approve',
  'policy.version.draft',
  'policy.version.reject',
  'policy.version.submit',
  'pqc.keys.rotate',
  'role.create',
  'role.delete',
  'role.update',
  'run.abort',
  'run.commit',
  'run.commit_rejected',
  'run.start',
  'sample.unmask',
  'sink.create',
  'sink.delete',
  'sink.update',
  'user.create',
  'user.delete',
  'user.password_reset',
  'user.sessions_revoke',
  'user.update',
];

const AUDIT_RESOURCE_OPTIONS: readonly string[] = [
  'audit_log',
  'classification',
  'column',
  'connection',
  'discovery_job',
  'glossary',
  'pipeline',
  'policy',
  'policy_version',
  'pqc_key',
  'role',
  'run',
  'sample',
  'secret',
  'sink',
  'system',
  'table',
  'user',
];

const DEFAULT_AUDIT_ACTOR_ROLE_OPTIONS: readonly string[] = [
  'admin',
  'approver',
  'data_steward',
  'operator',
  'viewer',
  'system',
  'anonymous',
];

function PqcAuditTab({ pqcKeys, canManageKeys, canReadAudit, canReadRoles }: PqcAuditTabProps) {
  const rotateKeys = useRotatePqcKeys();
  const rolesQuery = useRoles(canReadRoles);
  const [auditOffset, setAuditOffset] = useState(0);
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [resourceFilter, setResourceFilter] = useState('');
  const [actorRoleFilter, setActorRoleFilter] = useState('');
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportTruncatedNotice, setExportTruncatedNotice] = useState<string | null>(null);
  const [exportingFormat, setExportingFormat] = useState<'csv' | 'json' | null>(null);

  const dateRangeInvalid = Boolean(startDate && endDate && startDate > endDate);
  const activeFilters = useMemo(
    () => ({
      action: actionFilter || undefined,
      resource_kind: resourceFilter || undefined,
      actor_role: actorRoleFilter || undefined,
      from: startDate ? `${startDate}T00:00:00Z` : undefined,
      to: endDate ? `${endDate}T23:59:59.999Z` : undefined,
    }),
    [actionFilter, resourceFilter, actorRoleFilter, startDate, endDate],
  );
  const hasActiveFilters = Boolean(
    startDate || endDate || actionFilter || resourceFilter || actorRoleFilter,
  );

  const auditQuery = useAuditLog(canReadAudit && !dateRangeInvalid, {
    limit: AUDIT_PAGE_SIZE,
    offset: auditOffset,
    ...activeFilters,
  });
  const exportAudit = useExportAuditLog();
  const serverVerify = useVerifyAuditLog();

  const [rotateReason, setRotateReason] = useState('');
  const [rotateKem, setRotateKem] = useState(true);
  const [rotateSigning, setRotateSigning] = useState(true);
  const [rotateFeedback, setRotateFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [clientVerifyResult, setClientVerifyResult] = useState<ClientAuditVerifyResult | null>(
    null,
  );
  const [clientVerifyError, setClientVerifyError] = useState<string | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const verifyAbortRef = useRef<AbortController | null>(null);

  const abortClientVerify = () => {
    if (verifyAbortRef.current) {
      verifyAbortRef.current.abort();
      verifyAbortRef.current = null;
    }
    setIsVerifying(false);
  };

  useEffect(() => {
    return () => {
      verifyAbortRef.current?.abort();
      verifyAbortRef.current = null;
    };
  }, []);

  const goToAuditOffset = (nextOffset: number) => {
    abortClientVerify();
    setAuditOffset(Math.max(0, nextOffset));
    setClientVerifyResult(null);
    setClientVerifyError(null);
  };

  const resetAuditFilters = () => {
    abortClientVerify();
    setStartDate('');
    setEndDate('');
    setActionFilter('');
    setResourceFilter('');
    setActorRoleFilter('');
    setAuditOffset(0);
    setClientVerifyResult(null);
    setClientVerifyError(null);
    setExportError(null);
    setExportTruncatedNotice(null);
  };

  const updateFilter = (setter: (value: string) => void) => (value: string) => {
    abortClientVerify();
    setter(value);
    setAuditOffset(0);
    setClientVerifyResult(null);
    setClientVerifyError(null);
    setExportError(null);
    setExportTruncatedNotice(null);
  };

  const handleExportAudit = async (format: 'csv' | 'json') => {
    if (dateRangeInvalid) {
      setExportError('Start date must be on or before end date.');
      return;
    }
    setExportError(null);
    setExportTruncatedNotice(null);
    setExportingFormat(format);
    try {
      const result = await exportAudit.mutateAsync({ format, filters: activeFilters });
      triggerBlobDownload(
        result.blob,
        result.filename ?? `unbak-audit-log.${format}`,
        result.contentType,
      );
      if (result.truncated) {
        setExportTruncatedNotice(
          'Audit export was capped at the server export limit (10,000 rows or 16 MiB). Narrow your date range or filters to download all matching entries.',
        );
      }
    } catch (err) {
      setExportError(errorMessage(err, `Failed to export audit log as ${format.toUpperCase()}.`));
    } finally {
      setExportingFormat(null);
    }
  };

  const handleRotate = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setRotateFeedback(null);
    abortClientVerify();
    try {
      const updated = await rotateKeys.mutateAsync({
        reason: rotateReason.trim(),
        rotate_kem: rotateKem,
        rotate_signing: rotateSigning,
      });
      setRotateReason('');
      abortClientVerify();
      setClientVerifyResult(null);
      setClientVerifyError(null);
      setRotateFeedback({
        kind: 'ok',
        text: `Rotated PQC keys cleanly. Active keys: ${updated.credential_kem.key_id}, ${updated.audit_signing.key_id}, ${updated.token_signing.key_id}.`,
      });
    } catch (err) {
      setRotateFeedback({
        kind: 'err',
        text: errorMessage(err, 'Failed to rotate PQC keys.'),
      });
    }
  };

  const handleClientVerify = async () => {
    const entries = auditQuery.data?.entries ?? [];
    if (!pqcKeys || entries.length === 0) return;

    verifyAbortRef.current?.abort();
    const controller = new AbortController();
    verifyAbortRef.current = controller;
    setClientVerifyError(null);
    setIsVerifying(true);

    const keysById = new Map<string, string>();
    keysById.set(pqcKeys.audit_signing.key_id, pqcKeys.audit_signing.public_key_b64);
    for (const retired of pqcKeys.retired_signing_keys) {
      if (retired.purpose === 'audit_signing') {
        keysById.set(retired.key_id, retired.public_key_b64);
      }
    }

    try {
      const result = await verifyAuditEntriesInWorker(entries, keysById, controller.signal);
      if (!controller.signal.aborted && verifyAbortRef.current === controller) {
        startTransition(() => {
          setClientVerifyError(null);
          setClientVerifyResult(result);
        });
      }
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return;
      }
      if (verifyAbortRef.current === controller) {
        setClientVerifyResult(null);
        setClientVerifyError(
          errorMessage(err, 'Client-side ML-DSA-65 signature verification failed.'),
        );
      }
    } finally {
      if (verifyAbortRef.current === controller) {
        verifyAbortRef.current = null;
        setIsVerifying(false);
      }
    }
  };

  const entries: readonly AuditEntry[] = useMemo(
    () => auditQuery.data?.entries ?? [],
    [auditQuery.data?.entries],
  );
  const actorRoleOptions = useMemo(() => {
    const seen = new Set<string>(DEFAULT_AUDIT_ACTOR_ROLE_OPTIONS);
    for (const role of rolesQuery.data ?? []) {
      if (role.name.trim()) seen.add(role.name.trim());
    }
    for (const entry of entries) {
      if (entry.actor_role.trim()) seen.add(entry.actor_role.trim());
    }
    return Array.from(seen).sort((a, b) => a.localeCompare(b));
  }, [rolesQuery.data, entries]);
  const reversedEntries = useMemo(() => [...entries].reverse(), [entries]);
  const totalEntries = auditQuery.data?.total ?? entries.length;
  const effectiveOffset = auditQuery.data?.offset ?? auditOffset;
  const effectiveLimit = auditQuery.data?.limit ?? AUDIT_PAGE_SIZE;
  const hasMore = auditQuery.data?.has_more ?? effectiveOffset + entries.length < totalEntries;
  const isPartialPage =
    Boolean(auditQuery.data) && (hasMore || effectiveOffset > 0 || entries.length < totalEntries);
  const isScopedClientVerify = hasActiveFilters || isPartialPage;
  const rangeStart = entries.length > 0 ? effectiveOffset + 1 : 0;
  const rangeEnd = effectiveOffset + entries.length;
  const currentPage = Math.floor(effectiveOffset / effectiveLimit) + 1;
  const totalPages = Math.max(1, Math.ceil(totalEntries / effectiveLimit));
  const lastPageOffset =
    totalEntries > 0 ? Math.floor((totalEntries - 1) / effectiveLimit) * effectiveLimit : 0;

  return (
    <div className="space-y-5">
      {/* Active PQC Key Cards */}
      {pqcKeys && (
        <section
          aria-label="Active post-quantum keys"
          className="grid grid-cols-1 md:grid-cols-3 gap-3"
        >
          <PqcKeyCard title="Credential Encapsulation" summary={pqcKeys.credential_kem} />
          <PqcKeyCard title="Audit Log Signing" summary={pqcKeys.audit_signing} />
          <PqcKeyCard title="Bearer Token Signing" summary={pqcKeys.token_signing} />
        </section>
      )}

      {pqcKeys && pqcKeys.retired_signing_keys.length > 0 && (
        <section className="rounded-2xl border border-slate-200 bg-white p-4 space-y-2">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
            Retired ML-DSA-65 Verifying Keys ({pqcKeys.retired_signing_keys.length})
          </h2>
          <p className="text-xs text-slate-600">
            Retained as public verifying keys so historical audit entries and unexpired sessions
            signed before rotation verify cleanly.
          </p>
          <ul className="flex flex-wrap gap-2">
            {pqcKeys.retired_signing_keys.map((key) => (
              <li
                key={key.key_id}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-xs text-slate-700"
              >
                {key.key_id} · {shortFingerprint(key.fingerprint_sha256)}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Key Rotation Panel */}
      {canManageKeys && (
        <form
          onSubmit={(e) => void handleRotate(e)}
          aria-label="Rotate post-quantum keys"
          className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3"
        >
          <div className="flex items-center gap-2">
            <RefreshCw className="h-4 w-4 text-indigo-600" aria-hidden="true" />
            <h2 className="text-base font-semibold text-slate-900">Rotate Post-Quantum Keys</h2>
          </div>
          <p className="text-xs text-slate-600">
            Generates fresh NIST FIPS 203/204 keypairs immediately. Historical ML-DSA-65 verifying
            keys remain archived for continuous audit verification.
          </p>

          <div className="flex flex-wrap items-center gap-4 text-xs text-slate-700">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <Checkbox checked={rotateKem} onChange={(e) => setRotateKem(e.target.checked)} />
              Rotate ML-KEM-768 (credential encapsulation)
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <Checkbox
                checked={rotateSigning}
                onChange={(e) => setRotateSigning(e.target.checked)}
              />
              Rotate ML-DSA-65 (audit &amp; bearer token signing)
            </label>
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <div className="flex-1 min-w-[220px]">
              <label
                htmlFor="pqc-rotate-reason"
                className="block text-xs font-medium text-slate-700"
              >
                Rotation justification (recorded in audit log)
              </label>
              <TextInput
                id="pqc-rotate-reason"
                type="text"
                required
                placeholder="Quarterly scheduled PQC key rotation"
                value={rotateReason}
                onChange={(e) => setRotateReason(e.target.value)}
                className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <button
              type="submit"
              disabled={rotateKeys.isPending || (!rotateKem && !rotateSigning)}
              className="inline-flex min-h-10 items-center gap-2 rounded-full bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              {rotateKeys.isPending ? 'Rotating…' : 'Rotate PQC keys'}
            </button>
          </div>

          {rotateFeedback && (
            <div
              role={rotateFeedback.kind === 'err' ? 'alert' : 'status'}
              className={`rounded-xl border px-3 py-2 text-xs ${
                rotateFeedback.kind === 'err'
                  ? 'border-rose-200 bg-rose-50 text-rose-900'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-900'
              }`}
            >
              {rotateFeedback.text}
            </div>
          )}
        </form>
      )}

      {/* Tamper-Evident Audit Log & Client-Side Verifier */}
      {canReadAudit && (
        <section
          aria-label="Post-quantum signed audit log"
          className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Tamper-Evident Audit Log (SHA-256 Chain + ML-DSA-65)
              </h2>
              <p className="text-xs text-slate-500">
                {isPartialPage
                  ? `Showing ${rangeStart}–${rangeEnd} of ${totalEntries} ${hasActiveFilters ? 'matching ' : ''}entries`
                  : hasActiveFilters
                    ? `${totalEntries} matching ${totalEntries === 1 ? 'entry' : 'entries'}`
                    : `${totalEntries} entries`}{' '}
                · Server chain status:{' '}
                <strong>
                  {auditQuery.data?.chain_valid && auditQuery.data?.pqc_verified
                    ? 'Intact & PQC-signed'
                    : auditQuery.data
                      ? 'Integrity check failed'
                      : 'Checking…'}
                </strong>
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!pqcKeys || entries.length === 0 || isVerifying}
                aria-busy={isVerifying || undefined}
                onClick={() => void handleClientVerify()}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-full bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                Verify ML-DSA-65 Signatures (Client-Side)
              </button>
              <OutlinedButton
                disabled={serverVerify.isPending}
                onClick={() => serverVerify.mutate()}
                className="min-h-10 rounded-full px-3.5 py-2 text-xs font-semibold"
              >
                {serverVerify.isPending ? 'Verifying…' : 'Server verify'}
              </OutlinedButton>
              <OutlinedButton
                disabled={exportingFormat !== null || dateRangeInvalid}
                onClick={() => void handleExportAudit('csv')}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-semibold"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                {exportingFormat === 'csv' ? 'Exporting…' : 'Export CSV'}
              </OutlinedButton>
              <OutlinedButton
                disabled={exportingFormat !== null || dateRangeInvalid}
                onClick={() => void handleExportAudit('json')}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-semibold"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                {exportingFormat === 'json' ? 'Exporting…' : 'Export JSON'}
              </OutlinedButton>
            </div>
          </div>

          <div>
            {/* Inline Audit Filter Bar */}
            <div
              role="search"
              aria-label="Filter audit log"
              className="rounded-xl border border-slate-200 bg-slate-50/80 px-3.5 py-2.5 flex flex-wrap items-end justify-between gap-3"
            >
              <div className="flex flex-wrap items-end gap-3">
                <div>
                  <label
                    htmlFor="audit-filter-start-date"
                    className="block text-[11px] font-medium text-slate-600 mb-1"
                  >
                    Start date
                  </label>
                  <TextInput
                    id="audit-filter-start-date"
                    type="date"
                    value={startDate}
                    onChange={(e) => updateFilter(setStartDate)(e.target.value)}
                    className="h-9 rounded-lg px-2.5 py-1 text-xs"
                  />
                </div>
                <div>
                  <label
                    htmlFor="audit-filter-end-date"
                    className="block text-[11px] font-medium text-slate-600 mb-1"
                  >
                    End date
                  </label>
                  <TextInput
                    id="audit-filter-end-date"
                    type="date"
                    value={endDate}
                    onChange={(e) => updateFilter(setEndDate)(e.target.value)}
                    className="h-9 rounded-lg px-2.5 py-1 text-xs"
                  />
                </div>
                <div>
                  <label
                    htmlFor="audit-filter-action"
                    className="block text-[11px] font-medium text-slate-600 mb-1"
                  >
                    Action
                  </label>
                  <Select
                    id="audit-filter-action"
                    value={actionFilter}
                    onChange={(e) => updateFilter(setActionFilter)(e.target.value)}
                    className="h-9 rounded-lg px-2.5 py-1 text-xs"
                  >
                    <option value="">All actions</option>
                    {AUDIT_ACTION_OPTIONS.map((act) => (
                      <option key={act} value={act}>
                        {act}
                      </option>
                    ))}
                  </Select>
                </div>
                <div>
                  <label
                    htmlFor="audit-filter-resource"
                    className="block text-[11px] font-medium text-slate-600 mb-1"
                  >
                    Resource
                  </label>
                  <Select
                    id="audit-filter-resource"
                    value={resourceFilter}
                    onChange={(e) => updateFilter(setResourceFilter)(e.target.value)}
                    className="h-9 rounded-lg px-2.5 py-1 text-xs"
                  >
                    <option value="">All resources</option>
                    {AUDIT_RESOURCE_OPTIONS.map((res) => (
                      <option key={res} value={res}>
                        {res}
                      </option>
                    ))}
                  </Select>
                </div>
                <div>
                  <label
                    htmlFor="audit-filter-actor-role"
                    className="block text-[11px] font-medium text-slate-600 mb-1"
                  >
                    Actor role
                  </label>
                  <Select
                    id="audit-filter-actor-role"
                    value={actorRoleFilter}
                    onChange={(e) => updateFilter(setActorRoleFilter)(e.target.value)}
                    className="h-9 rounded-lg px-2.5 py-1 text-xs"
                  >
                    <option value="">All roles</option>
                    {actorRoleOptions.map((role) => (
                      <option key={role} value={role}>
                        {formatRoleLabel(role)}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>
              <button
                type="button"
                onClick={resetAuditFilters}
                disabled={!hasActiveFilters && auditOffset === 0}
                className="text-xs font-medium text-slate-600 hover:text-indigo-700 hover:underline disabled:opacity-50 pb-2"
              >
                Reset filters
              </button>
            </div>

            {dateRangeInvalid && (
              <div
                role="alert"
                className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-900 flex items-center gap-2"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-700" aria-hidden="true" />
                <span>Start date must be on or before end date.</span>
              </div>
            )}

            {exportError && (
              <div
                role="alert"
                className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-900 flex items-center gap-2"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-700" aria-hidden="true" />
                <span>{exportError}</span>
              </div>
            )}

            {exportTruncatedNotice && (
              <div
                role="status"
                className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-950 flex items-start gap-2"
              >
                <AlertTriangle
                  className="h-4 w-4 shrink-0 mt-0.5 text-amber-700"
                  aria-hidden="true"
                />
                <span>{exportTruncatedNotice}</span>
              </div>
            )}

            {isScopedClientVerify && !dateRangeInvalid && (
              <div
                role="note"
                className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-950 flex items-start gap-2"
              >
                <AlertTriangle
                  className="h-4 w-4 shrink-0 mt-0.5 text-amber-700"
                  aria-hidden="true"
                />
                <span>
                  {hasActiveFilters ? (
                    <>
                      Active filters narrow the view to{' '}
                      <strong>
                        {entries.length} visible filtered{' '}
                        {entries.length === 1 ? 'entry' : 'entries'}
                      </strong>
                      {isPartialPage
                        ? ` (page ${currentPage} of ${totalPages}, ${totalEntries} matching)`
                        : ''}
                      . Client-side ML-DSA-65 verification covers only the visible filtered entries;
                      use <strong>Server verify</strong> to check the full audit chain.
                    </>
                  ) : (
                    <>
                      Viewing page <strong>{currentPage}</strong> of <strong>{totalPages}</strong> (
                      entries {rangeStart}–{rangeEnd} of {totalEntries}). Client-side verification
                      checks only the currently loaded page; use <strong>Server verify</strong> to
                      verify the complete audit chain.
                    </>
                  )}
                </span>
              </div>
            )}

            <LiveStatusRegion
              message={
                clientVerifyError
                  ? clientVerifyError
                  : clientVerifyResult
                    ? `Client-side NIST FIPS 204 ML-DSA-65 verification: ${clientVerifyResult.validCount}/${clientVerifyResult.checked} ${
                        hasActiveFilters
                          ? 'visible filtered audit signatures verified locally in browser (use Server verify to check the full chain).'
                          : isPartialPage
                            ? `audit signatures on this page verified locally in browser (${totalEntries} total entries — use Server verify for full-chain verification).`
                            : 'audit signatures verified locally in browser.'
                      }`
                    : null
              }
              tone={
                clientVerifyError || (clientVerifyResult && !clientVerifyResult.allValid)
                  ? 'error'
                  : isScopedClientVerify
                    ? 'info'
                    : 'success'
              }
              testId="client-verify-status"
              alertTestId="client-verify-alert"
              className="mt-4"
            />

            <LiveStatusRegion
              message={
                serverVerify.error
                  ? errorMessage(serverVerify.error, 'Server audit verification failed.')
                  : serverVerify.data
                    ? `Server cryptographic audit verification: ${serverVerify.data.signed_entries}/${serverVerify.data.entries_checked} ${serverVerify.data.algorithm} signatures valid · SHA-256 chain ${serverVerify.data.chain_valid ? 'valid' : 'BROKEN'}${serverVerify.data.error ? ` (${serverVerify.data.error})` : ''}.`
                    : null
              }
              tone={
                serverVerify.error ||
                (serverVerify.data &&
                  !(serverVerify.data.chain_valid && serverVerify.data.pqc_signatures_valid))
                  ? 'error'
                  : 'success'
              }
              testId="server-verify-status"
              alertTestId="server-verify-alert"
              className="mt-4"
            />
          </div>
          {auditQuery.isLoading ? (
            <LoadingStatus as="p" className="text-sm text-slate-600">
              Loading audit log…
            </LoadingStatus>
          ) : auditQuery.error ? (
            <QueryErrorBanner
              error={auditQuery.error}
              title="Unable to load audit log."
              fallback="Could not load audit log."
              onRetry={() => void auditQuery.refetch()}
              isRetrying={auditQuery.isFetching}
            />
          ) : (
            <>
              <AuditEntriesList
                entries={reversedEntries}
                verifiedBySeq={clientVerifyResult?.bySeq}
              />

              {isPartialPage && (
                <nav
                  aria-label="Audit log pagination"
                  className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-3 text-xs text-slate-600"
                >
                  <span>
                    Page <strong>{currentPage}</strong> of <strong>{totalPages}</strong> · Showing{' '}
                    {rangeStart}–{rangeEnd} of {totalEntries} entries
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <OutlinedButton
                      disabled={effectiveOffset === 0}
                      onClick={() => goToAuditOffset(0)}
                      className="min-h-9 rounded-full px-3 py-1 font-semibold"
                    >
                      First
                    </OutlinedButton>
                    <OutlinedButton
                      disabled={effectiveOffset === 0}
                      onClick={() => goToAuditOffset(effectiveOffset - effectiveLimit)}
                      className="min-h-9 rounded-full px-3 py-1 font-semibold"
                    >
                      Previous
                    </OutlinedButton>
                    <OutlinedButton
                      disabled={!hasMore}
                      onClick={() => goToAuditOffset(effectiveOffset + effectiveLimit)}
                      className="min-h-9 rounded-full px-3 py-1 font-semibold"
                    >
                      Next
                    </OutlinedButton>
                    <OutlinedButton
                      disabled={!hasMore}
                      onClick={() => goToAuditOffset(lastPageOffset)}
                      className="min-h-9 rounded-full px-3 py-1 font-semibold"
                    >
                      Latest
                    </OutlinedButton>
                  </div>
                </nav>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}

const AuditEntriesList = memo(function AuditEntriesList({
  entries,
  verifiedBySeq,
}: {
  entries: readonly AuditEntry[];
  verifiedBySeq: ReadonlyMap<number, boolean> | undefined;
}) {
  return (
    <div className="space-y-2">
      {entries.map((entry) => (
        <AuditEntryRow
          key={entry.id}
          entry={entry}
          verifiedLocally={verifiedBySeq?.get(entry.seq)}
        />
      ))}
    </div>
  );
});

const AuditEntryRow = memo(function AuditEntryRow({
  entry,
  verifiedLocally,
}: {
  entry: AuditEntry;
  verifiedLocally: boolean | undefined;
}) {
  return (
    <div
      style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 64px' }}
      className="rounded-xl border border-slate-200 bg-slate-50/60 p-3 flex flex-wrap items-center justify-between gap-2 text-xs"
    >
      <div className="min-w-0 space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono font-semibold text-slate-500">#{entry.seq}</span>
          <span className="font-mono font-semibold text-slate-900">{entry.action}</span>
          <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[11px] text-slate-700">
            {formatRoleLabel(entry.actor_role)}
          </span>
          <span className="text-slate-500">
            {entry.resource_kind} ·{' '}
            <span className="font-mono">{entry.resource_id.slice(0, 12)}</span>
          </span>
        </div>
        <div className="font-mono text-[11px] text-slate-500 break-all">
          SHA-256: {entry.entry_hash.slice(0, 24)}… · Key: {entry.pqc_key_id ?? 'unsigned'} ·{' '}
          {formatTimestamp(entry.occurred_at)}
        </div>
      </div>

      <div className="shrink-0">
        {verifiedLocally === true ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-900">
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
            ML-DSA-65 valid
          </span>
        ) : verifiedLocally === false ? (
          <span className="rounded-full bg-rose-100 px-2.5 py-0.5 text-[11px] font-semibold text-rose-900">
            Signature invalid
          </span>
        ) : (
          <span className="rounded-full bg-slate-200 px-2.5 py-0.5 text-[11px] font-medium text-slate-700">
            {entry.pqc_algorithm ?? 'SHA-256 only'}
          </span>
        )}
      </div>
    </div>
  );
});

function PqcKeyCard({ title, summary }: { title: string; summary: PqcKeySummary }) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">
          {title}
        </span>
        <span className="rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
          {summary.standard}
        </span>
      </div>
      <div className="text-base font-semibold font-mono text-slate-900">{summary.algorithm}</div>
      <div className="space-y-0.5 text-xs text-slate-600">
        <div>
          Key ID: <span className="font-mono font-medium text-slate-900">{summary.key_id}</span>
        </div>
        <div className="truncate">
          SHA-256: <span className="font-mono">{shortFingerprint(summary.fingerprint_sha256)}</span>
        </div>
        <div>Created: {formatTimestamp(summary.created_at)}</div>
      </div>
    </div>
  );
}

function KpiCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white px-4 py-3">
      <div className="text-xs text-slate-500">{label}</div>
      <div className="mt-1 text-xl font-semibold text-slate-900">{value}</div>
    </div>
  );
}
