import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
  type SubmitEvent,
} from 'react';
import { ChevronUp, KeyRound, MoreVertical, Search, UserPlus, Users } from 'lucide-react';
import { errorMessage } from '../../api/client';
import {
  useCreateUser,
  useDeleteUser,
  usePqcKeys,
  useResetUserPassword,
  useRevokeUserSessions,
  useRoles,
  useUpdateUser,
  useUsers,
} from '../../api/hooks';
import type {
  Permission,
  PermissionInfo,
  PermissionOverride,
  PqcEncryptedEnvelope,
  PqcPublicKeysResponse,
  RoleRecord,
  UserProfile,
} from '../../api/types';
import { AsyncSection } from '../../components/AsyncSection';
import { EmptyState } from '../../components/EmptyState';
import {
  ActionButton,
  Checkbox,
  FieldError,
  FormField,
  OutlinedButton,
  Select,
  TextInput,
  focusFieldById,
} from '../../components/FormControls';
import { InlineDisclosure } from '../../components/InlineDisclosure';
import { LiveStatusRegion, LoadingStatus } from '../../components/LiveStatusRegion';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { SecureContextBanner } from '../../components/SecureContextBanner';
import { formatRoleLabel } from '../../context/SessionContext';
import { sealChallengedPassword } from '../../lib/pqcChallenge';
import { isWebCryptoAvailable } from '../../lib/pqcCommon';
import {
  sameStringSet,
  type RegisterDirtyGuard,
  type RequestNavigation,
} from '../../lib/dirtyGuard';
import { formatTimestamp } from '../../lib/format';
import {
  DELEGABLE_APPROVER_PERMISSIONS,
  HIGH_RISK_PERMISSIONS,
  HighRiskConfirmationBanner,
  InlineErrorAlert,
  KpiCard,
  PendingOverridePrompt,
  PermissionOverridesEditor,
  canApplyOverrideDraft,
  computeLocalEffectivePermissions,
  groupPermissions,
  hasFullAdminPermissions,
  isDelegatedApproverRole,
  missingGrantablePermissions,
  usePermissionOverrideDraft,
  type FeedbackMessage,
} from './shared';

function sameOverrides(
  a: readonly PermissionOverride[],
  b: readonly PermissionOverride[],
): boolean {
  if (a.length !== b.length) return false;
  const mapB = new Map(b.map((ov) => [ov.permission, ov]));
  return a.every((ov) => {
    const other = mapB.get(ov.permission);
    return other !== undefined && other.effect === ov.effect && other.reason === ov.reason;
  });
}

type PendingUserActionKind = 'revoke_sessions' | 'deactivate' | 'delete';

interface PendingUserAction {
  userId: string;
  kind: PendingUserActionKind;
}

export interface UsersTabProps {
  currentUserId: string;
  callerPermissions: readonly Permission[];
  permissions: readonly PermissionInfo[];
  selectedUserId?: string | null;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
}

export function UsersTab({
  currentUserId,
  callerPermissions,
  permissions,
  selectedUserId = null,
  onRegisterDirtyGuard,
  onRequestNavigation,
}: UsersTabProps) {
  const guardAction = (action: () => void) => {
    if (onRequestNavigation) {
      onRequestNavigation(action);
    } else {
      action();
    }
  };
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
  const [pendingAction, setPendingAction] = useState<PendingUserAction | null>(null);
  const [feedback, setFeedback] = useState<FeedbackMessage | null>(null);
  const feedbackRef = useRef<HTMLDivElement | null>(null);
  const shouldFocusFeedbackRef = useRef(false);
  const moreTriggerRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const restoreMoreFocusUserIdRef = useRef<string | null>(null);

  // Only fetch PQC public keys when creating a user or resetting a password so client-side
  // ML-KEM-768 credential encapsulation works without surfacing raw key telemetry in the directory.
  const pqcKeysQuery = usePqcKeys({ enabled: showCreateForm || resetUserId !== null });
  const pqcKeys = pqcKeysQuery.data;

  useEffect(() => {
    if (shouldFocusFeedbackRef.current && feedback && feedbackRef.current) {
      shouldFocusFeedbackRef.current = false;
      feedbackRef.current.focus();
    }
  }, [feedback]);

  useEffect(() => {
    const userId = restoreMoreFocusUserIdRef.current;
    if (userId && pendingAction?.userId !== userId && resetUserId !== userId) {
      restoreMoreFocusUserIdRef.current = null;
      moreTriggerRefs.current.get(userId)?.focus();
    }
  }, [pendingAction, resetUserId]);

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
      setPendingAction((prev) => (prev?.userId === target.id ? null : prev));
      shouldFocusFeedbackRef.current = true;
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
      setPendingAction((prev) => (prev?.userId === target.id ? null : prev));
      shouldFocusFeedbackRef.current = true;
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
      setPendingAction((prev) => (prev?.userId === target.id ? null : prev));
      if (editingUserId === target.id) setEditingUserId(null);
      if (resetUserId === target.id) setResetUserId(null);
      shouldFocusFeedbackRef.current = true;
      setFeedback({ kind: 'ok', text: `Deleted user ${target.username}.` });
    } catch (err) {
      setFeedback({ kind: 'err', text: errorMessage(err, 'Failed to delete user.') });
    }
  };

  const handleConfirmPendingAction = async (target: UserProfile, kind: PendingUserActionKind) => {
    if (kind === 'revoke_sessions') {
      await handleRevokeSessions(target);
      return;
    }
    if (kind === 'deactivate') {
      await handleToggleActive(target);
      return;
    }
    await handleDeleteUser(target);
  };

  const cancelPendingAction = (userId: string) => {
    restoreMoreFocusUserIdRef.current = userId;
    setPendingAction(null);
  };

  const closeResetPanel = (userId: string) => {
    restoreMoreFocusUserIdRef.current = userId;
    setResetUserId(null);
  };

  const hasActiveFilters = Boolean(search.trim() || statusFilter !== 'all' || roleFilter !== 'all');

  return (
    <AsyncSection
      isLoading={usersQuery.isLoading}
      error={usersQuery.error}
      onRetry={() => void usersQuery.refetch()}
      isRetrying={usersQuery.isFetching}
      loadingLabel="Loading user directory…"
      errorTitle="Unable to load users."
      errorFallback="Could not load users."
    >
      <div className="space-y-4">
        <h2 id={usersHeadingId} className="sr-only">
          User accounts
        </h2>

        {/* KPI Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <KpiCard label="Total users" value={String(users.length)} />
          <KpiCard label="Active accounts" value={String(activeCount)} />
          <KpiCard label="Active sessions" value={String(totalSessions)} />
          <KpiCard
            label="Available roles"
            value={rolesQuery.isLoading || rolesQuery.error ? '—' : String(roles.length)}
          />
        </div>

        {rolesQuery.error && (
          <QueryErrorBanner
            error={rolesQuery.error}
            title="Unable to load roles."
            fallback="Could not load available roles. Role filters and role assignment lists are unavailable."
            onRetry={() => void rolesQuery.refetch()}
            isRetrying={rolesQuery.isFetching}
          />
        )}

        <InlineDisclosure open={showCreateForm} onOpenChange={setShowCreateForm}>
          {({ open, triggerProps, panelProps, toggle }) => (
            <>
              <div>
                {/* Filter & Actions Bar */}
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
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
                      onChange={(e) =>
                        setStatusFilter(e.target.value as 'all' | 'active' | 'inactive')
                      }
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

                  <ActionButton
                    {...triggerProps}
                    tone="primary"
                    icon={<UserPlus className="h-4 w-4" aria-hidden="true" />}
                    onClick={() => {
                      toggle();
                      setFeedback(null);
                    }}
                    className="min-h-10 rounded-full px-4 py-2 text-sm font-semibold"
                  >
                    {open ? 'Close form' : 'New user'}
                  </ActionButton>
                </div>

                <LiveStatusRegion
                  message={feedback?.text ?? null}
                  tone={feedback?.kind === 'err' ? 'error' : 'success'}
                  onDismiss={() => setFeedback(null)}
                  statusRef={feedbackRef}
                  testId="users-status-region"
                  alertTestId="users-alert-region"
                  className="mt-4"
                />
              </div>

              {open && (
                <div {...panelProps}>
                  <CreateUserForm
                    roles={roles}
                    permissions={permissions}
                    callerPermissions={callerPermissions}
                    pqcKeys={pqcKeys}
                    pqcKeysError={pqcKeysQuery.error}
                    pqcKeysLoading={pqcKeysQuery.isLoading}
                    pqcKeysFetching={pqcKeysQuery.isFetching}
                    onRetryPqcKeys={() => void pqcKeysQuery.refetch()}
                    pending={createUser.isPending}
                    onSubmit={async (payload) => {
                      const created = await createUser.mutateAsync(payload);
                      setShowCreateForm(false);
                      setFeedback({
                        kind: 'ok',
                        text: `Created user ${created.username}.`,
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
            <EmptyState
              icon={hasActiveFilters ? Search : Users}
              title={
                hasActiveFilters
                  ? 'No user accounts match the current filters.'
                  : 'No user accounts registered yet.'
              }
              description={
                hasActiveFilters
                  ? 'Adjust your search term, status, or role filter, or reset filters to view all user accounts.'
                  : 'Create a local user account to grant console access.'
              }
              action={
                hasActiveFilters
                  ? {
                      label: 'Reset filters',
                      onClick: () => {
                        setSearch('');
                        setStatusFilter('all');
                        setRoleFilter('all');
                      },
                    }
                  : {
                      label: 'New user',
                      onClick: () => {
                        setShowCreateForm(true);
                        setFeedback(null);
                      },
                    }
              }
            />
          ) : (
            filteredUsers.map((u) => {
              const isSelf = u.id === currentUserId;
              const isSelected = selectedUserId === u.id;
              const isEditing = editingUserId === u.id;
              const isResetting = resetUserId === u.id;
              const rowPendingAction = pendingAction?.userId === u.id ? pendingAction : null;
              const actionPending =
                (rowPendingAction?.kind === 'revoke_sessions' && revokeSessions.isPending) ||
                (rowPendingAction?.kind === 'deactivate' && updateUser.isPending) ||
                (rowPendingAction?.kind === 'delete' && deleteUser.isPending);

              return (
                <InlineDisclosure
                  key={u.id}
                  open={isEditing}
                  onOpenChange={(next) => {
                    if (next && isEditing) return;
                    if (!next && !isEditing) return;
                    guardAction(() => {
                      setEditingUserId(next ? u.id : null);
                      if (next) {
                        setResetUserId(null);
                        setPendingAction(null);
                      }
                    });
                  }}
                >
                  {(editDisclosure) => (
                    <article
                      aria-label={`User ${u.username}`}
                      data-selected={isSelected ? 'true' : undefined}
                      className={`rounded-xl border bg-white p-4 space-y-3 transition-colors ${
                        isSelected
                          ? 'border-indigo-500 ring-2 ring-indigo-200 bg-indigo-50/30'
                          : 'border-slate-200'
                      }`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-base font-semibold text-slate-900">
                              {u.display_name}
                            </h3>
                            <span className="font-mono text-xs text-slate-500">@{u.username}</span>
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

                        {rowPendingAction ? (
                          <UserActionConfirmationBar
                            user={u}
                            kind={rowPendingAction.kind}
                            pending={actionPending}
                            onConfirm={() =>
                              void handleConfirmPendingAction(u, rowPendingAction.kind)
                            }
                            onCancel={() => cancelPendingAction(u.id)}
                          />
                        ) : (
                          <div className="flex flex-wrap items-center gap-2">
                            <OutlinedButton
                              {...editDisclosure.triggerProps}
                              tone={isEditing ? 'primary' : 'neutral'}
                              onClick={editDisclosure.toggle}
                              className={`inline-flex min-h-9 items-center gap-1 rounded-full px-3.5 py-1.5 text-xs font-semibold ${
                                isEditing ? 'bg-indigo-50! text-indigo-900' : ''
                              }`}
                            >
                              {isEditing && (
                                <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                              {isEditing ? 'Close editor' : 'Edit access'}
                            </OutlinedButton>

                            <UserRowActionMenu
                              user={u}
                              isSelf={isSelf}
                              activatePending={updateUser.isPending}
                              triggerRef={(el) => {
                                if (el) moreTriggerRefs.current.set(u.id, el);
                                else moreTriggerRefs.current.delete(u.id);
                              }}
                              onResetPassword={() => {
                                guardAction(() => {
                                  setEditingUserId(null);
                                  setPendingAction(null);
                                  setResetUserId(u.id);
                                });
                              }}
                              onRevokeSessions={() => {
                                guardAction(() => {
                                  setEditingUserId(null);
                                  setResetUserId(null);
                                  setPendingAction({ userId: u.id, kind: 'revoke_sessions' });
                                });
                              }}
                              onDeactivate={() => {
                                guardAction(() => {
                                  setEditingUserId(null);
                                  setResetUserId(null);
                                  setPendingAction({ userId: u.id, kind: 'deactivate' });
                                });
                              }}
                              onActivate={() => {
                                guardAction(() => {
                                  setEditingUserId(null);
                                  setResetUserId(null);
                                  setPendingAction(null);
                                  void handleToggleActive(u);
                                });
                              }}
                              onDelete={() => {
                                guardAction(() => {
                                  setEditingUserId(null);
                                  setResetUserId(null);
                                  setPendingAction({ userId: u.id, kind: 'delete' });
                                });
                              }}
                            />
                          </div>
                        )}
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
                            onRegisterDirtyGuard={onRegisterDirtyGuard}
                          />
                        </div>
                      )}

                      {isResetting && (
                        <ResetPasswordPanel
                          user={u}
                          pqcKeys={pqcKeys}
                          pqcKeysError={pqcKeysQuery.error}
                          pqcKeysLoading={pqcKeysQuery.isLoading}
                          pqcKeysFetching={pqcKeysQuery.isFetching}
                          onRetryPqcKeys={() => void pqcKeysQuery.refetch()}
                          pending={resetPassword.isPending}
                          onSubmit={async (newPassword) => {
                            if (!pqcKeys) {
                              throw new Error(
                                pqcKeysQuery.error
                                  ? 'Encryption key failed to load. Retry loading the encryption key first.'
                                  : 'PQC keys are still loading.',
                              );
                            }
                            const env = await sealChallengedPassword(
                              {
                                aadPrefix: `users.reset-password:${u.id}`,
                                plaintext: newPassword,
                              },
                              { cachedKeys: pqcKeys },
                            );
                            const res = await resetPassword.mutateAsync({
                              userId: u.id,
                              body: { pqc_encrypted_password: env },
                            });
                            setResetUserId(null);
                            shouldFocusFeedbackRef.current = true;
                            setFeedback({
                              kind: 'ok',
                              text: `Reset password for ${u.username} and revoked ${res.revoked_count} active session(s).`,
                            });
                          }}
                          onCancel={() => closeResetPanel(u.id)}
                        />
                      )}
                    </article>
                  )}
                </InlineDisclosure>
              );
            })
          )}
        </section>
      </div>
    </AsyncSection>
  );
}

interface UserRowActionMenuProps {
  user: UserProfile;
  isSelf: boolean;
  activatePending: boolean;
  triggerRef: (el: HTMLButtonElement | null) => void;
  onResetPassword: () => void;
  onRevokeSessions: () => void;
  onDeactivate: () => void;
  onActivate: () => void;
  onDelete: () => void;
}

function UserRowActionMenu({
  user,
  isSelf,
  activatePending,
  triggerRef,
  onResetPassword,
  onRevokeSessions,
  onDeactivate,
  onActivate,
  onDelete,
}: UserRowActionMenuProps) {
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const localTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const focusTargetOnOpenRef = useRef<'first' | 'last'>('first');

  const setTriggerRefs = useCallback(
    (el: HTMLButtonElement | null) => {
      localTriggerRef.current = el;
      triggerRef(el);
    },
    [triggerRef],
  );

  const getEnabledItems = useCallback((): HTMLButtonElement[] => {
    const menu = menuRef.current;
    if (!menu) return [];
    return Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
  }, []);

  useEffect(() => {
    if (!open) return;

    const items = getEnabledItems();
    if (items.length > 0) {
      const target = focusTargetOnOpenRef.current === 'last' ? items[items.length - 1] : items[0];
      target?.focus();
    }

    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
    };
  }, [open, getEnabledItems]);

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusTargetOnOpenRef.current = 'first';
      setOpen(true);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusTargetOnOpenRef.current = 'last';
      setOpen(true);
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      setOpen(false);
    }
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      localTriggerRef.current?.focus();
      return;
    }
    if (event.key === 'Tab') {
      setOpen(false);
      return;
    }

    const items = getEnabledItems();
    if (items.length === 0) return;
    const currentIndex = items.findIndex((item) => item === document.activeElement);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = items[(currentIndex + 1 + items.length) % items.length];
      next?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = items[(currentIndex - 1 + items.length) % items.length];
      prev?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  const runItem = (action: () => void) => {
    setOpen(false);
    action();
  };

  return (
    <div ref={containerRef} className="relative">
      <OutlinedButton
        ref={setTriggerRefs}
        aria-label={`More actions for ${user.username}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          focusTargetOnOpenRef.current = 'first';
          setOpen((prev) => !prev);
        }}
        onKeyDown={handleTriggerKeyDown}
        className={`inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold ${
          open ? 'bg-slate-100!' : ''
        }`}
      >
        <MoreVertical className="h-3.5 w-3.5" aria-hidden="true" />
        More
      </OutlinedButton>

      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          tabIndex={-1}
          aria-label={`More actions for ${user.username}`}
          onKeyDown={handleMenuKeyDown}
          className="absolute right-0 top-full z-20 mt-1.5 w-48 rounded-xl border border-slate-200 bg-white py-1.5 shadow-lg"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => runItem(onResetPassword)}
            className="w-full px-3.5 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-50 focus:bg-indigo-50/70 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary"
          >
            Reset password
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => runItem(onRevokeSessions)}
            className="w-full px-3.5 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-50 focus:bg-indigo-50/70 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary"
          >
            Revoke sessions
          </button>
          <div role="separator" className="my-1 border-t border-slate-200" />
          {user.active ? (
            <button
              type="button"
              role="menuitem"
              disabled={isSelf}
              title={isSelf ? 'Self-lockout protection prevents deactivating yourself' : undefined}
              onClick={() => runItem(onDeactivate)}
              className="w-full px-3.5 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-50 focus:bg-indigo-50/70 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-45"
            >
              Deactivate
            </button>
          ) : (
            <button
              type="button"
              role="menuitem"
              disabled={isSelf || activatePending}
              title={
                isSelf
                  ? 'Self-lockout protection prevents changing your own active state'
                  : undefined
              }
              onClick={() => runItem(onActivate)}
              className="w-full px-3.5 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-50 focus:bg-indigo-50/70 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-45"
            >
              Activate
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            disabled={isSelf}
            title={isSelf ? 'Self-lockout protection prevents deleting yourself' : undefined}
            onClick={() => runItem(onDelete)}
            className="w-full px-3.5 py-2 text-left text-xs font-medium text-rose-700 hover:bg-rose-50 focus:bg-rose-50 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-45"
          >
            Delete
          </button>
        </div>
      )}
    </div>
  );
}

interface UserActionConfirmationBarProps {
  user: UserProfile;
  kind: PendingUserActionKind;
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

function UserActionConfirmationBar({
  user,
  kind,
  pending,
  onConfirm,
  onCancel,
}: UserActionConfirmationBarProps) {
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, [kind, user.id]);

  const config: Record<
    PendingUserActionKind,
    {
      groupLabel: string;
      message: string;
      confirmLabel: string;
      pendingLabel: string;
      tone: 'primary' | 'danger';
    }
  > = {
    revoke_sessions: {
      groupLabel: `Confirm revoke sessions for ${user.username}`,
      message: `Revoke ${user.active_sessions} active session(s) for ${user.display_name}?`,
      confirmLabel: 'Confirm revoke',
      pendingLabel: 'Revoking…',
      tone: 'primary',
    },
    deactivate: {
      groupLabel: `Confirm deactivate ${user.username}`,
      message: `Deactivate ${user.display_name} and revoke active sessions?`,
      confirmLabel: 'Confirm deactivate',
      pendingLabel: 'Deactivating…',
      tone: 'danger',
    },
    delete: {
      groupLabel: `Confirm delete ${user.username}`,
      message: `Delete ${user.display_name} permanently?`,
      confirmLabel: 'Confirm delete',
      pendingLabel: 'Deleting…',
      tone: 'danger',
    },
  };

  const current = config[kind];

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  };

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      role="group"
      aria-label={current.groupLabel}
      onKeyDown={handleKeyDown}
      className="flex flex-wrap items-center gap-2.5 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2"
    >
      <span className="text-xs font-medium text-slate-700">{current.message}</span>
      <div className="flex items-center gap-2">
        <ActionButton
          tone={current.tone}
          pending={pending}
          pendingLabel={current.pendingLabel}
          onClick={onConfirm}
          className="min-h-9 rounded-full px-3.5 py-1.5 text-xs font-semibold"
        >
          {current.confirmLabel}
        </ActionButton>
        <OutlinedButton
          ref={cancelRef}
          onClick={onCancel}
          className="min-h-9 rounded-full px-3 py-1.5 text-xs font-medium"
        >
          Cancel
        </OutlinedButton>
      </div>
    </div>
  );
}

interface CreateUserFormProps {
  roles: readonly RoleRecord[];
  permissions: readonly PermissionInfo[];
  callerPermissions: readonly Permission[];
  pqcKeys: PqcPublicKeysResponse | undefined;
  pqcKeysError: unknown;
  pqcKeysLoading: boolean;
  pqcKeysFetching: boolean;
  onRetryPqcKeys: () => void;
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
  pqcKeysError,
  pqcKeysLoading,
  pqcKeysFetching,
  onRetryPqcKeys,
  pending,
  onSubmit,
  onCancel,
}: CreateUserFormProps) {
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [selectedRoles, setSelectedRoles] = useState<string[]>(['viewer']);
  const [overrides, setOverrides] = useState<PermissionOverride[]>([]);
  const overrideDraft = usePermissionOverrideDraft('grant');
  const [showPendingOverridePrompt, setShowPendingOverridePrompt] = useState(false);
  const [highRiskConfirmed, setHighRiskConfirmed] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{
    username?: string;
    displayName?: string;
    password?: string;
    roles?: string;
    highRisk?: string;
  }>({});
  const [error, setError] = useState<string | null>(null);
  const rolesFieldsetRef = useRef<HTMLFieldSetElement | null>(null);
  const webCryptoAvailable = isWebCryptoAvailable();

  const canApplyDraft = canApplyOverrideDraft(
    callerPermissions,
    overrideDraft.permission,
    overrideDraft.effect,
    false,
  );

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
    setFieldErrors((prev) => (prev.roles ? { ...prev, roles: undefined } : prev));
    setSelectedRoles((prev) =>
      prev.includes(roleName) ? prev.filter((r) => r !== roleName) : [...prev, roleName],
    );
  };

  const submitCreateUser = async (effectiveOverrides: PermissionOverride[]) => {
    setError(null);
    if (!webCryptoAvailable) return;
    const nextEffective = computeLocalEffectivePermissions(
      selectedRoles,
      effectiveOverrides,
      roles,
    );
    const nextGrantedHighRisk = [...nextEffective.entries()]
      .filter(([perm, src]) => src !== 'deny' && HIGH_RISK_PERMISSIONS.has(perm))
      .map(([perm]) => perm);
    const nextFieldErrors: {
      username?: string;
      displayName?: string;
      password?: string;
      roles?: string;
      highRisk?: string;
    } = {};
    if (!username.trim()) {
      nextFieldErrors.username = 'Username is required.';
    }
    if (!displayName.trim()) {
      nextFieldErrors.displayName = 'Display name is required.';
    }
    if (password.length < 8) {
      nextFieldErrors.password = 'Initial password must be at least 8 characters.';
    }
    if (selectedRoles.length === 0) {
      nextFieldErrors.roles = 'Select at least one role.';
    }
    if (nextGrantedHighRisk.length > 0 && !highRiskConfirmed) {
      nextFieldErrors.highRisk =
        'Confirm granting high-risk permissions before creating this user.';
    }
    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      if (nextFieldErrors.username) {
        focusFieldById('new-user-username');
      } else if (nextFieldErrors.displayName) {
        focusFieldById('new-user-display-name');
      } else if (nextFieldErrors.password) {
        focusFieldById('new-user-password');
      } else if (nextFieldErrors.roles) {
        rolesFieldsetRef.current
          ?.querySelector<HTMLInputElement>('input[type="checkbox"]:not(:disabled)')
          ?.focus();
      } else if (nextFieldErrors.highRisk) {
        focusFieldById('create-user-high-risk-confirm');
      }
      return;
    }
    setFieldErrors({});
    if (!pqcKeys) {
      setError(
        pqcKeysError
          ? 'Encryption key failed to load. Retry loading the encryption key before creating this user.'
          : 'Waiting for encryption key from server.',
      );
      return;
    }
    try {
      const trimmedUser = username.trim();
      const envelope = await sealChallengedPassword(
        {
          aadPrefix: `users.create:${trimmedUser}`,
          plaintext: password,
        },
        { cachedKeys: pqcKeys },
      );
      await onSubmit({
        username: trimmedUser,
        display_name: displayName.trim(),
        pqc_encrypted_password: envelope,
        roles: selectedRoles,
        permission_overrides: effectiveOverrides,
      });
    } catch (err) {
      setError(errorMessage(err, 'Failed to create user.'));
    }
  };

  const handleSubmit = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    if (overrideDraft.hasPendingDraft) {
      setShowPendingOverridePrompt(true);
      return;
    }
    setShowPendingOverridePrompt(false);
    await submitCreateUser(overrides);
  };

  const handleApplyPendingOverrideAndSave = async () => {
    if (!canApplyDraft) return;
    const nextOverrides = [
      ...overrides.filter((ov) => ov.permission !== overrideDraft.permission),
      overrideDraft.buildOverride(),
    ];
    setOverrides(nextOverrides);
    overrideDraft.clearDraft();
    setShowPendingOverridePrompt(false);
    await submitCreateUser(nextOverrides);
  };

  const handleClearPendingOverride = () => {
    overrideDraft.clearDraft();
    setShowPendingOverridePrompt(false);
  };

  return (
    <form
      noValidate
      onSubmit={(e) => void handleSubmit(e)}
      aria-label="Create user"
      className="rounded-xl border border-indigo-200 bg-white p-5 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold text-slate-900">Create local user account</h3>
        {webCryptoAvailable && (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 text-xs font-medium text-emerald-800">
            <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
            Encrypted transport
          </span>
        )}
      </div>

      {!webCryptoAvailable ? (
        <SecureContextBanner ariaLabel="Post-quantum transport status" />
      ) : pqcKeysError ? (
        <QueryErrorBanner
          error={pqcKeysError}
          title="Unable to load encryption key."
          fallback="Could not fetch the server ML-KEM-768 public key required to encrypt the initial password."
          onRetry={onRetryPqcKeys}
          isRetrying={pqcKeysFetching}
        />
      ) : (
        pqcKeysLoading &&
        !pqcKeys && (
          <LoadingStatus as="p" className="text-xs text-slate-600">
            Loading server encryption key…
          </LoadingStatus>
        )
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <FormField id="new-user-username" label="Username" error={fieldErrors.username}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="text"
              required
              placeholder="taylor.auditor"
              value={username}
              onChange={(e) => {
                setUsername(e.target.value);
                if (fieldErrors.username) {
                  setFieldErrors((prev) => ({ ...prev, username: undefined }));
                }
              }}
              className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
            />
          )}
        </FormField>
        <FormField id="new-user-display-name" label="Display name" error={fieldErrors.displayName}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="text"
              required
              placeholder="Taylor Auditor"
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
        <FormField
          id="new-user-password"
          label="Initial password (min 8 chars)"
          error={fieldErrors.password}
        >
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (fieldErrors.password) {
                  setFieldErrors((prev) => ({ ...prev, password: undefined }));
                }
              }}
              className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
            />
          )}
        </FormField>
      </div>

      <fieldset
        ref={rolesFieldsetRef}
        aria-invalid={fieldErrors.roles ? true : undefined}
        aria-describedby={fieldErrors.roles ? 'create-user-roles-error' : undefined}
        className={`rounded-xl border bg-white px-3.5 pb-3 pt-2 ${
          fieldErrors.roles ? 'border-rose-600 ring-2 ring-rose-600/20' : 'border-slate-200'
        }`}
      >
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
        <FieldError id="create-user-roles-error" error={fieldErrors.roles} />
      </fieldset>

      <PermissionOverridesEditor
        overrides={overrides}
        permissions={permissions}
        callerPermissions={callerPermissions}
        isSelf={false}
        defaultEffect="grant"
        draft={overrideDraft}
        onChange={setOverrides}
        onDraftApplied={() => setShowPendingOverridePrompt(false)}
        heading="Optional per-user permission overrides (deny always overrides grant)"
        permissionAriaLabel="Override permission"
        effectAriaLabel="Override effect"
        reasonAriaLabel="Override reason"
        reasonPlaceholder="Audit justification…"
        actionLabel="Add override"
        removeAriaLabel={(permission) => `Remove override ${permission}`}
      />

      {showPendingOverridePrompt && overrideDraft.hasPendingDraft && (
        <PendingOverridePrompt
          draft={overrideDraft}
          canApply={canApplyDraft}
          pending={pending}
          onApplyAndSave={() => void handleApplyPendingOverrideAndSave()}
          onClearDraft={handleClearPendingOverride}
        />
      )}

      <HighRiskConfirmationBanner
        permissions={grantedHighRisk}
        headingPrefix="High-risk permissions selected"
        confirmationLabel="I confirm granting these high-risk permissions (recorded in the signed audit log)."
        note={
          includesDelegatedApprover
            ? 'Separation of duties enforced: you cannot assign Approver to yourself, and policy authors cannot approve their own versions.'
            : undefined
        }
        confirmed={highRiskConfirmed}
        onConfirmedChange={(next) => {
          setHighRiskConfirmed(next);
          if (next && fieldErrors.highRisk) {
            setFieldErrors((prev) => ({ ...prev, highRisk: undefined }));
          }
        }}
        checkboxId="create-user-high-risk-confirm"
        error={fieldErrors.highRisk}
      />

      <InlineErrorAlert error={error} />

      <div className="flex flex-wrap items-center gap-2">
        <ActionButton
          type="submit"
          tone="primary"
          pending={pending}
          pendingLabel="Creating user…"
          disabled={!webCryptoAvailable}
          icon={<UserPlus className="h-4 w-4" aria-hidden="true" />}
          className="min-h-10 rounded-full px-4 py-2 text-sm font-semibold"
        >
          Create user
        </ActionButton>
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
  onRegisterDirtyGuard?: RegisterDirtyGuard;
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
  onRegisterDirtyGuard,
}: EditUserAccessPanelProps) {
  const [displayName, setDisplayName] = useState(user.display_name);
  const [selectedRoles, setSelectedRoles] = useState<string[]>([...user.roles]);
  const [overrides, setOverrides] = useState<PermissionOverride[]>(
    user.permission_overrides.map((ov) => ({ ...ov })),
  );
  const overrideDraft = usePermissionOverrideDraft('deny');
  const [showPendingOverridePrompt, setShowPendingOverridePrompt] = useState(false);
  const [highRiskConfirmed, setHighRiskConfirmed] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{
    displayName?: string;
    roles?: string;
    highRisk?: string;
  }>({});
  const [error, setError] = useState<string | null>(null);
  const rolesFieldsetRef = useRef<HTMLFieldSetElement | null>(null);

  const canApplyDraft = canApplyOverrideDraft(
    callerPermissions,
    overrideDraft.permission,
    overrideDraft.effect,
    isSelf,
  );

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

  const isDirty =
    displayName !== user.display_name ||
    !sameStringSet(selectedRoles, user.roles) ||
    !sameOverrides(overrides, user.permission_overrides) ||
    overrideDraft.hasPendingDraft;

  const saveDisabledReason =
    displayName.trim().length === 0
      ? 'Display name is required before saving.'
      : selectedRoles.length === 0
        ? 'User must retain at least one role.'
        : overrideDraft.hasPendingDraft
          ? 'Apply or clear the uncommitted permission override before saving.'
          : newlyGrantedHighRisk.length > 0 && !highRiskConfirmed
            ? 'Confirm granting new high-risk permissions before saving.'
            : undefined;
  const canSave = saveDisabledReason === undefined;

  const validateEditFields = useCallback(
    (effectiveOverrides: PermissionOverride[]): string | null => {
      const nextEffective = computeLocalEffectivePermissions(
        selectedRoles,
        effectiveOverrides,
        roles,
      );
      const nextNewlyGrantedHighRisk = [...nextEffective.entries()]
        .filter(
          ([perm, src]) =>
            src !== 'deny' && HIGH_RISK_PERMISSIONS.has(perm) && !user.permissions.includes(perm),
        )
        .map(([perm]) => perm);
      const nextFieldErrors: { displayName?: string; roles?: string; highRisk?: string } = {};
      if (!displayName.trim()) {
        nextFieldErrors.displayName = 'Display name is required.';
      }
      if (selectedRoles.length === 0) {
        nextFieldErrors.roles = 'User must retain at least one role.';
      }
      if (nextNewlyGrantedHighRisk.length > 0 && !highRiskConfirmed) {
        nextFieldErrors.highRisk = 'Confirm granting new high-risk permissions before saving.';
      }
      if (Object.keys(nextFieldErrors).length > 0) {
        setFieldErrors(nextFieldErrors);
        if (nextFieldErrors.displayName) {
          focusFieldById(`edit-display-${user.id}`);
          return nextFieldErrors.displayName;
        }
        if (nextFieldErrors.roles) {
          rolesFieldsetRef.current
            ?.querySelector<HTMLInputElement>('input[type="checkbox"]:not(:disabled)')
            ?.focus();
          return nextFieldErrors.roles;
        }
        focusFieldById(`edit-high-risk-confirm-${user.id}`);
        return nextFieldErrors.highRisk!;
      }
      setFieldErrors({});
      return null;
    },
    [displayName, selectedRoles, roles, user.permissions, user.id, highRiskConfirmed],
  );

  const persistUserAccess = useCallback(
    async (effectiveOverrides: PermissionOverride[]) => {
      setError(null);
      const validationError = validateEditFields(effectiveOverrides);
      if (validationError) {
        throw new Error(validationError);
      }
      await onSave({
        display_name: displayName.trim(),
        roles: selectedRoles,
        permission_overrides: effectiveOverrides,
      });
    },
    [validateEditFields, displayName, selectedRoles, onSave],
  );

  const discardChanges = useCallback(() => {
    setDisplayName(user.display_name);
    setSelectedRoles([...user.roles]);
    setOverrides(user.permission_overrides.map((ov) => ({ ...ov })));
    overrideDraft.clearDraft();
    setShowPendingOverridePrompt(false);
    setHighRiskConfirmed(false);
    setFieldErrors({});
    setError(null);
  }, [user.display_name, user.roles, user.permission_overrides, overrideDraft]);

  const saveRef = useRef(() => persistUserAccess(overrides));
  const discardRef = useRef(discardChanges);

  useEffect(() => {
    saveRef.current = () => persistUserAccess(overrides);
    discardRef.current = discardChanges;
  }, [persistUserAccess, overrides, discardChanges]);

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!isDirty) {
      onRegisterDirtyGuard(null);
      return;
    }
    onRegisterDirtyGuard({
      title: 'Unsaved user access changes',
      description: (
        <>
          You have unsaved access edits for <strong>{user.display_name}</strong> (@{user.username}).
          Save them, discard them, or stay on this user?
        </>
      ),
      saveLabel: 'Save & continue',
      canSave,
      saveDisabledReason,
      discard: () => discardRef.current(),
      save: () => saveRef.current(),
    });
    return () => onRegisterDirtyGuard(null);
  }, [
    isDirty,
    onRegisterDirtyGuard,
    user.display_name,
    user.username,
    canSave,
    saveDisabledReason,
  ]);

  const handleSubmit = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    if (overrideDraft.hasPendingDraft) {
      setShowPendingOverridePrompt(true);
      return;
    }
    setShowPendingOverridePrompt(false);
    if (validateEditFields(overrides)) {
      return;
    }
    try {
      await persistUserAccess(overrides);
    } catch (err) {
      setError(errorMessage(err, 'Could not save user changes.'));
    }
  };

  const handleApplyPendingOverrideAndSave = async () => {
    if (!canApplyDraft) return;
    const nextOverrides = [
      ...overrides.filter((ov) => ov.permission !== overrideDraft.permission),
      overrideDraft.buildOverride(),
    ];
    setOverrides(nextOverrides);
    overrideDraft.clearDraft();
    setShowPendingOverridePrompt(false);
    if (validateEditFields(nextOverrides)) {
      return;
    }
    try {
      await persistUserAccess(nextOverrides);
    } catch (err) {
      setError(errorMessage(err, 'Could not save user changes.'));
    }
  };

  const handleClearPendingOverride = () => {
    overrideDraft.clearDraft();
    setShowPendingOverridePrompt(false);
  };

  return (
    <form
      noValidate
      onSubmit={(e) => void handleSubmit(e)}
      aria-label={`Edit access for ${user.username}`}
      className="border-t border-slate-200 pt-4 space-y-4"
    >
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <FormField
          id={`edit-display-${user.id}`}
          label="Display name"
          error={fieldErrors.displayName}
        >
          {(controlProps) => (
            <TextInput
              {...controlProps}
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
        <fieldset
          ref={rolesFieldsetRef}
          aria-invalid={fieldErrors.roles ? true : undefined}
          aria-describedby={fieldErrors.roles ? `edit-roles-error-${user.id}` : undefined}
          className={`rounded-xl border bg-white px-3.5 pb-3 pt-2 ${
            fieldErrors.roles ? 'border-rose-600 ring-2 ring-rose-600/20' : 'border-slate-200'
          }`}
        >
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
                      onChange={() => {
                        setFieldErrors((prev) =>
                          prev.roles ? { ...prev, roles: undefined } : prev,
                        );
                        setSelectedRoles((prev) =>
                          prev.includes(r.name)
                            ? prev.filter((item) => item !== r.name)
                            : [...prev, r.name],
                        );
                      }}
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
          <FieldError id={`edit-roles-error-${user.id}`} error={fieldErrors.roles} />
        </fieldset>
      </div>

      <PermissionOverridesEditor
        overrides={overrides}
        permissions={permissions}
        callerPermissions={callerPermissions}
        isSelf={isSelf}
        defaultEffect="deny"
        draft={overrideDraft}
        onChange={setOverrides}
        onDraftApplied={() => setShowPendingOverridePrompt(false)}
        heading="Per-user permission overrides (deny overrides role & grant)"
        permissionAriaLabel="Edit override permission"
        effectAriaLabel="Edit override effect"
        reasonAriaLabel="Edit override reason"
        reasonPlaceholder="Reason…"
        actionLabel="Apply override"
        removeAriaLabel={(permission) => `Remove ${permission} override`}
      />

      {showPendingOverridePrompt && overrideDraft.hasPendingDraft && (
        <PendingOverridePrompt
          draft={overrideDraft}
          canApply={canApplyDraft}
          pending={pending}
          onApplyAndSave={() => void handleApplyPendingOverrideAndSave()}
          onClearDraft={handleClearPendingOverride}
        />
      )}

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
        onConfirmedChange={(next) => {
          setHighRiskConfirmed(next);
          if (next && fieldErrors.highRisk) {
            setFieldErrors((prev) => ({ ...prev, highRisk: undefined }));
          }
        }}
        checkboxId={`edit-high-risk-confirm-${user.id}`}
        error={fieldErrors.highRisk}
      />

      <InlineErrorAlert error={error} />

      <div className="flex flex-wrap items-center gap-2">
        <ActionButton
          type="submit"
          tone="primary"
          pending={pending}
          pendingLabel="Saving…"
          className="min-h-9 rounded-full px-4 py-1.5 text-xs font-semibold"
        >
          Save user access
        </ActionButton>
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
  pqcKeysError: unknown;
  pqcKeysLoading: boolean;
  pqcKeysFetching: boolean;
  onRetryPqcKeys: () => void;
  pending: boolean;
  onSubmit: (newPassword: string) => Promise<void>;
  onCancel: () => void;
}

function ResetPasswordPanel({
  user,
  pqcKeys,
  pqcKeysError,
  pqcKeysLoading,
  pqcKeysFetching,
  onRetryPqcKeys,
  pending,
  onSubmit,
  onCancel,
}: ResetPasswordPanelProps) {
  const [newPassword, setNewPassword] = useState('');
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef: RefObject<HTMLInputElement | null> = useRef(null);
  const webCryptoAvailable = isWebCryptoAvailable();

  useEffect(() => {
    inputRef.current?.focus();
  }, [user.id]);

  const handleSubmit = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    if (!webCryptoAvailable) return;
    if (newPassword.length < 8) {
      setPasswordError('Password must be at least 8 characters.');
      inputRef.current?.focus();
      return;
    }
    setPasswordError(null);
    try {
      await onSubmit(newPassword);
    } catch (err) {
      setError(errorMessage(err, 'Password reset failed.'));
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  };

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form
      noValidate
      onSubmit={(e) => void handleSubmit(e)}
      onKeyDown={handleKeyDown}
      aria-label={`Reset password for ${user.username}`}
      className="border-t border-slate-200 pt-3 flex flex-wrap items-end gap-3"
    >
      {!webCryptoAvailable ? (
        <div className="w-full">
          <SecureContextBanner ariaLabel="Post-quantum transport status" />
        </div>
      ) : pqcKeysError ? (
        <div className="w-full">
          <QueryErrorBanner
            error={pqcKeysError}
            title="Unable to load encryption key."
            fallback="Could not fetch the server ML-KEM-768 public key required to encrypt the password reset."
            onRetry={onRetryPqcKeys}
            isRetrying={pqcKeysFetching}
          />
        </div>
      ) : (
        pqcKeysLoading &&
        !pqcKeys && (
          <LoadingStatus as="p" className="w-full text-xs text-slate-600">
            Loading server encryption key…
          </LoadingStatus>
        )
      )}
      <FormField
        id={`reset-pw-${user.id}`}
        label={`New password for ${user.username} (encrypted · revokes sessions)`}
        error={passwordError}
        className="flex-1 min-w-[200px]"
      >
        {(controlProps) => (
          <TextInput
            ref={inputRef}
            {...controlProps}
            type="password"
            required
            minLength={8}
            autoComplete="new-password"
            value={newPassword}
            onChange={(e) => {
              setNewPassword(e.target.value);
              if (passwordError) setPasswordError(null);
            }}
            className="mt-1 w-full rounded-lg px-3 py-1.5 text-sm"
          />
        )}
      </FormField>
      <div className="flex items-center gap-2">
        <ActionButton
          type="submit"
          tone="primary"
          pending={pending}
          pendingLabel="Setting password…"
          disabled={!webCryptoAvailable || !pqcKeys}
          className="min-h-9 rounded-full px-4 py-1.5 text-xs font-semibold"
        >
          Set password
        </ActionButton>
        <OutlinedButton onClick={onCancel} className="min-h-9 rounded-full px-3 py-1.5 text-xs">
          Cancel
        </OutlinedButton>
      </div>
      {error && (
        <div className="w-full">
          <InlineErrorAlert error={error} />
        </div>
      )}
    </form>
  );
}
