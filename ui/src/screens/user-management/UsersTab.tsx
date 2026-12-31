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
import {
  ChevronUp,
  CircleExclamationPoint,
  EllipsisVertical,
  KeyRound,
  Mail,
  Pin,
  Search,
  TriangleExclamationPoint,
  UserPlus,
  Users,
} from 'lucide-react';
import { errorMessage } from '../../api/client';
import { useOidcStatus } from '../../api/publicAuthHooks';
import {
  useCreateUser,
  useCreateUserInvitation,
  useDeleteUser,
  useGroups,
  usePqcKeys,
  useResendUserInvitation,
  useResetUserPassword,
  useRevokeUserInvitation,
  useRevokeUserSessions,
  useRoles,
  useUpdateUser,
  useUserInvitations,
  useUsers,
} from '../../api/hooks';
import type {
  AuthSource,
  Permission,
  PermissionInfo,
  PermissionOverride,
  PqcEncryptedEnvelope,
  PqcPublicKeysResponse,
  RoleRecord,
  UserInvitation,
  UserProfile,
} from '../../api/types';
import { AsyncSection } from '../../components/AsyncSection';
import { DetailPopover } from '../../components/DetailPopover';
import { EmptyState } from '../../components/EmptyState';
import { SsoBadge, SsoIssuerNote } from '../../components/SsoIdentity';
import {
  ActionButton,
  Checkbox,
  CheckboxGroup,
  FormField,
  OutlinedButton,
  Select,
  SoftDisabledButton,
  TextInput,
  focusFieldById,
  focusFirstCheckbox,
} from '../../components/FormControls';
import { InlineDisclosure } from '../../components/InlineDisclosure';
import { LiveStatusRegion, LoadingStatus } from '../../components/LiveStatusRegion';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { SecureContextBanner } from '../../components/SecureContextBanner';
import { useLiveAnnounce } from '../../context/LiveAnnouncerContext';
import { formatRoleLabel } from '../../context/SessionContext';
import { useDismissFocusRestore } from '../../lib/useDismissFocusRestore';
import { useFilteredResultAnnouncement } from '../../lib/useFilteredResultAnnouncement';
import { sealChallengedPassword } from '../../lib/pqcChallenge';
import { useMenuButton } from '../../lib/useMenuButton';
import { isWebCryptoAvailable } from '../../lib/pqcCommon';
import {
  sameStringSet,
  type RegisterDirtyGuard,
  type RequestNavigation,
  type WorkspaceDirtyGuard,
} from '../../lib/dirtyGuard';
import { formatRowActionLabel, formatTimestamp } from '../../lib/format';
import { InviteUserForm, PendingInvitationsCard, type FreshInviteLink } from './InvitationsSection';
import { SignupSettingsCard } from './SignupSettingsCard';
import { validateEmailAddress, validateUsername } from './rbacValidation';
import {
  ConcurrentUpdateBanner,
  HighRiskConfirmationBanner,
  InlineErrorAlert,
  KpiCard,
  PendingOverridePrompt,
  PermissionOverridesEditor,
  groupPermissions,
  isDelegatedApproverRole,
  missingGrantablePermissions,
  type FeedbackMessage,
} from './shared';
import { SEPARATION_OF_DUTIES_NOTE, useUserAccessRbacState } from './useUserAccessRbacState';

interface UserBaseline {
  display_name: string;
  email: string;
  roles: string[];
  permission_overrides: PermissionOverride[];
}

function snapshotUser(user: UserProfile): UserBaseline {
  return {
    display_name: user.display_name,
    email: user.email ?? '',
    roles: [...user.roles],
    permission_overrides: user.permission_overrides.map((ov) => ({ ...ov })),
  };
}

function matchesUserFilters(
  user: UserProfile,
  search: string,
  statusFilter: 'all' | 'active' | 'inactive',
  roleFilter: string,
  authSourceFilter: 'all' | AuthSource,
  groupFilter: string,
): boolean {
  if (statusFilter === 'active' && !user.active) return false;
  if (statusFilter === 'inactive' && user.active) return false;
  if (roleFilter !== 'all' && !user.roles.includes(roleFilter)) return false;
  if (authSourceFilter !== 'all' && user.auth_source !== authSourceFilter) return false;
  if (groupFilter !== 'all' && !(user.groups ?? []).some((g) => g.id === groupFilter)) return false;
  const q = search.trim().toLowerCase();
  if (!q) return true;
  return (
    user.username.toLowerCase().includes(q) ||
    user.display_name.toLowerCase().includes(q) ||
    (user.email?.toLowerCase().includes(q) ?? false) ||
    user.roles.some((r) => r.toLowerCase().includes(q)) ||
    (user.groups ?? []).some(
      (g) => g.display_name.toLowerCase().includes(q) || g.slug.toLowerCase().includes(q),
    )
  );
}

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
  onSelectUser?: (userId: string | null) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
}

export function UsersTab({
  currentUserId,
  callerPermissions,
  permissions,
  selectedUserId = null,
  onSelectUser,
  onRegisterDirtyGuard,
  onRequestNavigation,
}: UsersTabProps) {
  const signupDirtyGuardRef = useRef<WorkspaceDirtyGuard | null>(null);
  const userEditDirtyGuardRef = useRef<WorkspaceDirtyGuard | null>(null);

  const syncDirtyGuard = useCallback(() => {
    if (!onRegisterDirtyGuard) return;
    const signupGuard = signupDirtyGuardRef.current;
    const userEditGuard = userEditDirtyGuardRef.current;
    if (signupGuard && userEditGuard) {
      const canSave = (signupGuard.canSave ?? true) && (userEditGuard.canSave ?? true);
      const reasons = [
        signupGuard.canSave === false ? signupGuard.saveDisabledReason : undefined,
        userEditGuard.canSave === false ? userEditGuard.saveDisabledReason : undefined,
      ].filter((reason): reason is string => Boolean(reason));
      onRegisterDirtyGuard({
        title: 'Unsaved Users & Access changes',
        description:
          'You have unsaved changes in both Self-service registration policy and User access edits. Save all changes, discard them, or stay on this page?',
        saveLabel: 'Save all & continue',
        discardLabel: 'Discard all changes',
        canSave,
        saveDisabledReason: reasons.length > 0 ? reasons.join(' ') : undefined,
        discard: () => {
          signupGuard.discard();
          userEditGuard.discard();
        },
        save: async () => {
          await signupGuard.save();
          await userEditGuard.save();
        },
      });
      return;
    }
    onRegisterDirtyGuard(userEditGuard ?? signupGuard ?? null);
  }, [onRegisterDirtyGuard]);

  const registerSignupDirtyGuard = useCallback(
    (guard: WorkspaceDirtyGuard | null) => {
      signupDirtyGuardRef.current = guard;
      syncDirtyGuard();
    },
    [syncDirtyGuard],
  );

  const registerUserEditDirtyGuard = useCallback(
    (guard: WorkspaceDirtyGuard | null) => {
      userEditDirtyGuardRef.current = guard;
      syncDirtyGuard();
    },
    [syncDirtyGuard],
  );

  useEffect(() => {
    return () => {
      signupDirtyGuardRef.current = null;
      userEditDirtyGuardRef.current = null;
      onRegisterDirtyGuard?.(null);
    };
  }, [onRegisterDirtyGuard]);

  const guardAction = (action: () => void) => {
    if (userEditDirtyGuardRef.current && onRequestNavigation) {
      if (signupDirtyGuardRef.current) {
        onRegisterDirtyGuard?.(userEditDirtyGuardRef.current);
        onRequestNavigation(
          () => {
            action();
            syncDirtyGuard();
          },
          {
            onCancel: () => {
              syncDirtyGuard();
            },
          },
        );
      } else {
        onRequestNavigation(action);
      }
    } else {
      action();
    }
  };
  const usersHeadingId = useId();
  const usersQuery = useUsers(true);
  const rolesQuery = useRoles(true);
  const groupsQuery = useGroups(true);
  const invitationsQuery = useUserInvitations(true);
  const oidcStatusQuery = useOidcStatus();
  const oidcStatus = oidcStatusQuery.data;
  const requireSsoAuth = Boolean(oidcStatus?.enabled && oidcStatus.require_sso_auth);
  const ssoProviderLabel = oidcStatus?.provider_label?.trim() || null;
  const createUser = useCreateUser();
  const createInvitation = useCreateUserInvitation();
  const resendInvitation = useResendUserInvitation();
  const revokeInvitation = useRevokeUserInvitation();
  const updateUser = useUpdateUser();
  const resetPassword = useResetUserPassword();
  const revokeSessions = useRevokeUserSessions();
  const deleteUser = useDeleteUser();

  const announce = useLiveAnnounce();
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [authSourceFilter, setAuthSourceFilter] = useState<'all' | AuthSource>('all');
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [isRetryingRoleFilter, setIsRetryingRoleFilter] = useState(false);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [showInviteForm, setShowInviteForm] = useState(false);
  const [freshLinksById, setFreshLinksById] = useState<Record<string, string>>({});
  const [latestFreshLink, setLatestFreshLink] = useState<FreshInviteLink | null>(null);
  const [resendingInviteIds, setResendingInviteIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [revokingInviteIds, setRevokingInviteIds] = useState<ReadonlySet<string>>(() => new Set());
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [isEditingDirty, setIsEditingDirty] = useState(false);
  const [lastEditingUser, setLastEditingUser] = useState<UserProfile | null>(null);
  const [selfDeletedUserId, setSelfDeletedUserId] = useState<string | null>(null);
  const [cleanDeletedAnnouncement, setCleanDeletedAnnouncement] = useState<string | null>(null);
  const [resetUserId, setResetUserId] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingUserAction | null>(null);
  const [feedback, setFeedback] = useState<FeedbackMessage | null>(null);
  const feedbackRef = useRef<HTMLDivElement | null>(null);
  const shouldFocusFeedbackRef = useRef(false);
  const moreTriggerRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const selectButtonRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const restoreMoreFocusUserIdRef = useRef<string | null>(null);
  const announcedPinnedRef = useRef(false);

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
  const invitations = useMemo(
    () => invitationsQuery.data?.invitations ?? [],
    [invitationsQuery.data?.invitations],
  );
  const smtpConfigured = invitationsQuery.data?.smtp_configured ?? false;
  const pendingInvitationsCount = useMemo(
    () => invitations.filter((inv) => inv.status === 'pending').length,
    [invitations],
  );

  const roleFilterExistsInCatalog =
    roleFilter === 'all' || roles.some((r) => r.name === roleFilter);
  if (
    rolesQuery.isSuccess &&
    !rolesQuery.error &&
    roleFilter !== 'all' &&
    !roleFilterExistsInCatalog
  ) {
    setRoleFilter('all');
  }
  const effectiveRoleFilter =
    rolesQuery.error || rolesQuery.isLoading || !roleFilterExistsInCatalog ? 'all' : roleFilter;

  const groups = useMemo(() => groupsQuery.data ?? [], [groupsQuery.data]);
  const groupFilterExistsInCatalog =
    groupFilter === 'all' || groups.some((g) => g.id === groupFilter);
  if (
    groupsQuery.isSuccess &&
    !groupsQuery.error &&
    groupFilter !== 'all' &&
    !groupFilterExistsInCatalog
  ) {
    setGroupFilter('all');
  }
  const effectiveGroupFilter =
    groupsQuery.error || groupsQuery.isLoading || !groupFilterExistsInCatalog ? 'all' : groupFilter;

  const filteredUsers = useMemo(
    () =>
      users.filter((u) =>
        matchesUserFilters(
          u,
          search,
          statusFilter,
          effectiveRoleFilter,
          authSourceFilter,
          effectiveGroupFilter,
        ),
      ),
    [users, search, statusFilter, effectiveRoleFilter, authSourceFilter, effectiveGroupFilter],
  );

  const liveEditingUser = editingUserId
    ? (users.find((u) => u.id === editingUserId) ?? null)
    : null;
  const isEditingUserDeletedByOtherAdmin = Boolean(
    usersQuery.isSuccess &&
    editingUserId &&
    !liveEditingUser &&
    isEditingDirty &&
    lastEditingUser &&
    lastEditingUser.id === editingUserId &&
    selfDeletedUserId !== editingUserId,
  );
  const editingUser = isEditingUserDeletedByOtherAdmin ? lastEditingUser : liveEditingUser;

  if (!isEditingUserDeletedByOtherAdmin && liveEditingUser && liveEditingUser !== lastEditingUser) {
    setLastEditingUser(liveEditingUser);
  }
  if (!editingUserId && lastEditingUser) {
    setLastEditingUser(null);
  }
  if (selfDeletedUserId && users.every((u) => u.id !== selfDeletedUserId)) {
    setSelfDeletedUserId(null);
  }
  if (
    usersQuery.isSuccess &&
    editingUserId &&
    !liveEditingUser &&
    !isEditingUserDeletedByOtherAdmin
  ) {
    if (
      selfDeletedUserId !== editingUserId &&
      lastEditingUser &&
      lastEditingUser.id === editingUserId
    ) {
      const msg = `${lastEditingUser.display_name} (@${lastEditingUser.username}) was deleted by another administrator.`;
      setFeedback({ kind: 'ok', text: msg });
      setCleanDeletedAnnouncement(msg);
    }
    setEditingUserId(null);
    setIsEditingDirty(false);
    setLastEditingUser(null);
  }

  const isEditingHiddenByFilter = Boolean(
    editingUser &&
    !isEditingUserDeletedByOtherAdmin &&
    !filteredUsers.some((u) => u.id === editingUser.id),
  );

  const displayedUsers = useMemo(() => {
    if ((isEditingHiddenByFilter || isEditingUserDeletedByOtherAdmin) && editingUser) {
      return [editingUser, ...filteredUsers];
    }
    return filteredUsers;
  }, [isEditingHiddenByFilter, isEditingUserDeletedByOtherAdmin, editingUser, filteredUsers]);

  const { notifyFilterChange } = useFilteredResultAnnouncement({
    filteredCount: filteredUsers.length,
    totalCount: users.length,
    isLoading: usersQuery.isLoading,
    isError: usersQuery.isError,
    formatMessage: ({ filteredCount, totalCount = users.length }) => {
      const baseMessage =
        filteredCount === 0
          ? 'No user accounts match the current filters.'
          : `Showing ${filteredCount} of ${totalCount} ${totalCount === 1 ? 'user' : 'users'}.`;
      if (isEditingHiddenByFilter && editingUser && !announcedPinnedRef.current) {
        announcedPinnedRef.current = true;
        return `${baseMessage} ${editingUser.display_name} pinned while editing because it is hidden by the current filter.`;
      }
      return baseMessage;
    },
  });

  useEffect(() => {
    if (cleanDeletedAnnouncement) {
      announce(cleanDeletedAnnouncement);
    }
  }, [cleanDeletedAnnouncement, announce]);

  useEffect(() => {
    if (isEditingHiddenByFilter && editingUser && !announcedPinnedRef.current) {
      announcedPinnedRef.current = true;
      announce(
        `${editingUser.display_name} pinned while editing because it is hidden by the current filter.`,
      );
    } else if (!isEditingHiddenByFilter) {
      announcedPinnedRef.current = false;
    }
  }, [isEditingHiddenByFilter, editingUser, announce]);

  const closeCleanEditorIfFilteredOut = (
    nextSearch: string,
    nextStatus: 'all' | 'active' | 'inactive',
    nextRole: string,
    nextAuthSource: 'all' | AuthSource,
    nextGroup: string,
  ) => {
    if (
      editingUser &&
      !isEditingDirty &&
      !matchesUserFilters(editingUser, nextSearch, nextStatus, nextRole, nextAuthSource, nextGroup)
    ) {
      setEditingUserId(null);
    }
  };

  const handleSearchChange = (nextSearch: string) => {
    closeCleanEditorIfFilteredOut(
      nextSearch,
      statusFilter,
      effectiveRoleFilter,
      authSourceFilter,
      effectiveGroupFilter,
    );
    setSearch(nextSearch);
    notifyFilterChange('debounced');
  };

  const handleStatusFilterChange = (nextStatus: 'all' | 'active' | 'inactive') => {
    closeCleanEditorIfFilteredOut(
      search,
      nextStatus,
      effectiveRoleFilter,
      authSourceFilter,
      effectiveGroupFilter,
    );
    setStatusFilter(nextStatus);
    notifyFilterChange('immediate');
  };

  const handleRoleFilterChange = (nextRole: string) => {
    closeCleanEditorIfFilteredOut(
      search,
      statusFilter,
      nextRole,
      authSourceFilter,
      effectiveGroupFilter,
    );
    setRoleFilter(nextRole);
    notifyFilterChange('immediate');
  };

  const handleAuthSourceFilterChange = (nextAuthSource: 'all' | AuthSource) => {
    closeCleanEditorIfFilteredOut(
      search,
      statusFilter,
      effectiveRoleFilter,
      nextAuthSource,
      effectiveGroupFilter,
    );
    setAuthSourceFilter(nextAuthSource);
    notifyFilterChange('immediate');
  };
  const handleGroupFilterChange = (nextGroup: string) => {
    closeCleanEditorIfFilteredOut(
      search,
      statusFilter,
      effectiveRoleFilter,
      authSourceFilter,
      nextGroup,
    );
    setGroupFilter(nextGroup);
    notifyFilterChange('immediate');
  };

  const hasActiveFilters = Boolean(
    search.trim() ||
    statusFilter !== 'all' ||
    effectiveRoleFilter !== 'all' ||
    authSourceFilter !== 'all' ||
    effectiveGroupFilter !== 'all',
  );
  const showRoleFilterErrorControls = Boolean(rolesQuery.error || isRetryingRoleFilter);
  const hasPausedRoleFilter = Boolean(showRoleFilterErrorControls && roleFilter !== 'all');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const roleFilterSelectRef = useRef<HTMLSelectElement | null>(null);
  const roleFilterStatusId = useId();
  const roleFilterDisabledReason = rolesQuery.error
    ? 'Role filter is unavailable while roles fail to load.'
    : rolesQuery.isLoading
      ? 'Loading roles…'
      : undefined;
  const armFilterResetFocus = useDismissFocusRestore({
    isVisible: hasActiveFilters,
    returnFocusRef: searchInputRef,
  });
  const armPausedRoleFilterFocus = useDismissFocusRestore({
    isVisible: hasPausedRoleFilter,
    returnFocusRef: searchInputRef,
  });
  const armRoleFilterRetryFocus = useDismissFocusRestore({
    isVisible: showRoleFilterErrorControls,
    returnFocusRef: roleFilterSelectRef,
    fallbackRef: searchInputRef,
  });
  const armDeletedUserDismissFocus = useDismissFocusRestore({
    isVisible: isEditingUserDeletedByOtherAdmin,
    returnFocusRef: searchInputRef,
  });

  const handleResetFilters = () => {
    armFilterResetFocus();
    setSearch('');
    setStatusFilter('all');
    setRoleFilter('all');
    setAuthSourceFilter('all');
    setGroupFilter('all');
    notifyFilterChange('immediate');
  };

  const handleClearPausedRoleFilter = () => {
    armPausedRoleFilterFocus();
    setRoleFilter('all');
    notifyFilterChange('immediate');
  };

  const handleRetryRoleFilter = () => {
    armRoleFilterRetryFocus();
    setIsRetryingRoleFilter(true);
    void rolesQuery.refetch().finally(() => {
      setIsRetryingRoleFilter(false);
    });
  };

  const dismissDeletedUser = () => {
    armDeletedUserDismissFocus();
    setEditingUserId(null);
    setIsEditingDirty(false);
    setLastEditingUser(null);
    registerUserEditDirtyGuard(null);
  };

  const activeCount = users.filter((u) => u.active).length;
  const totalSessions = users.reduce((sum, u) => sum + u.active_sessions, 0);

  const handleResendInvitation = async (inv: UserInvitation) => {
    if (requireSsoAuth) return;
    setFeedback(null);
    setResendingInviteIds((prev) => new Set(prev).add(inv.id));
    try {
      const res = await resendInvitation.mutateAsync(inv.id);
      setFreshLinksById((prev) => ({ ...prev, [res.invitation.id]: res.invite_path }));
      setLatestFreshLink({
        invitationId: res.invitation.id,
        email: res.invitation.email,
        displayName: res.invitation.display_name,
        deliveryStatus: res.invitation.delivery_status,
        deliveryError: res.invitation.delivery_error ?? null,
        invitePath: res.invite_path,
      });
      shouldFocusFeedbackRef.current = true;
      setFeedback({
        kind: 'ok',
        text:
          res.invitation.delivery_status === 'email_sent'
            ? `Resent invitation email to ${res.invitation.email}.`
            : `Generated a fresh one-time activation link for ${res.invitation.email}.`,
      });
    } catch (err) {
      setFeedback({ kind: 'err', text: errorMessage(err, 'Failed to resend invitation.') });
    } finally {
      setResendingInviteIds((prev) => {
        if (!prev.has(inv.id)) return prev;
        const next = new Set(prev);
        next.delete(inv.id);
        return next;
      });
    }
  };

  const handleRevokeInvitation = async (inv: UserInvitation) => {
    setFeedback(null);
    setRevokingInviteIds((prev) => new Set(prev).add(inv.id));
    try {
      await revokeInvitation.mutateAsync(inv.id);
      setFreshLinksById((prev) => {
        if (!(inv.id in prev)) return prev;
        const next = { ...prev };
        delete next[inv.id];
        return next;
      });
      setLatestFreshLink((prev) => (prev?.invitationId === inv.id ? null : prev));
      shouldFocusFeedbackRef.current = true;
      setFeedback({
        kind: 'ok',
        text: `Revoked invitation for ${inv.email}.`,
      });
    } catch (err) {
      setFeedback({ kind: 'err', text: errorMessage(err, 'Failed to revoke invitation.') });
    } finally {
      setRevokingInviteIds((prev) => {
        if (!prev.has(inv.id)) return prev;
        const next = new Set(prev);
        next.delete(inv.id);
        return next;
      });
    }
  };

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
    setSelfDeletedUserId(target.id);
    try {
      await deleteUser.mutateAsync(target.id);
      setPendingAction((prev) => (prev?.userId === target.id ? null : prev));
      if (editingUserId === target.id) {
        setEditingUserId(null);
        setIsEditingDirty(false);
        setLastEditingUser(null);
      }
      if (selectedUserId === target.id) {
        onSelectUser?.(null);
      }
      if (resetUserId === target.id) setResetUserId(null);
      shouldFocusFeedbackRef.current = true;
      setFeedback({ kind: 'ok', text: `Deleted user ${target.username}.` });
    } catch (err) {
      setSelfDeletedUserId(null);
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

  return (
    <AsyncSection
      isLoading={usersQuery.isLoading}
      error={usersQuery.error}
      onRetry={() => void usersQuery.refetch()}
      isRetrying={usersQuery.isFetching}
      loadingLabel="Loading user directory…"
      loadingVariant="table"
      loadingCount={5}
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
            label="Pending invites"
            value={
              invitationsQuery.isLoading || invitationsQuery.error
                ? '—'
                : String(pendingInvitationsCount)
            }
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

        {invitationsQuery.error && (
          <QueryErrorBanner
            error={invitationsQuery.error}
            title="Unable to load invitations."
            fallback="Could not load pending user invitations."
            onRetry={() => void invitationsQuery.refetch()}
            isRetrying={invitationsQuery.isFetching}
          />
        )}

        <InlineDisclosure open={showCreateForm} onOpenChange={setShowCreateForm}>
          {({ open, triggerProps, panelProps, toggle }) => (
            <InlineDisclosure
              open={showInviteForm && !requireSsoAuth}
              onOpenChange={(next) => setShowInviteForm(requireSsoAuth ? false : next)}
            >
              {({
                open: inviteOpen,
                triggerProps: inviteTriggerProps,
                panelProps: invitePanelProps,
                toggle: toggleInvite,
              }) => (
                <>
                  <div>
                    {/* Filter & Actions Bar */}
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
                      <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
                        <TextInput
                          ref={searchInputRef}
                          type="search"
                          aria-label="Search users"
                          placeholder="Search username, name, email, or role…"
                          value={search}
                          onChange={(e) => handleSearchChange(e.target.value)}
                          className="w-full sm:w-64 rounded-lg px-3 py-2 text-sm"
                        />
                        <Select
                          aria-label="Filter by status"
                          value={statusFilter}
                          onChange={(e) =>
                            handleStatusFilterChange(
                              e.target.value as 'all' | 'active' | 'inactive',
                            )
                          }
                          className="rounded-lg px-3 py-2 text-sm"
                        >
                          <option value="all">All statuses</option>
                          <option value="active">Active only</option>
                          <option value="inactive">Inactive only</option>
                        </Select>
                        <div className="flex flex-col gap-0.5">
                          <Select
                            ref={roleFilterSelectRef}
                            aria-label="Filter by role"
                            aria-describedby={
                              roleFilterDisabledReason ? roleFilterStatusId : undefined
                            }
                            value={effectiveRoleFilter}
                            disabled={Boolean(rolesQuery.error || rolesQuery.isLoading)}
                            onChange={(e) => handleRoleFilterChange(e.target.value)}
                            className="rounded-lg px-3 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            <option value="all">
                              {rolesQuery.error
                                ? 'Roles unavailable'
                                : rolesQuery.isLoading
                                  ? 'Loading roles…'
                                  : 'All roles'}
                            </option>
                            {!rolesQuery.error &&
                              !rolesQuery.isLoading &&
                              roles.map((r) => (
                                <option key={r.id} value={r.name}>
                                  {r.display_name}
                                </option>
                              ))}
                          </Select>
                          {roleFilterDisabledReason && (
                            <span
                              id={roleFilterStatusId}
                              className="text-[11px] leading-tight text-slate-600"
                            >
                              {roleFilterDisabledReason}
                            </span>
                          )}
                        </div>
                        <Select
                          aria-label="Filter by auth source"
                          value={authSourceFilter}
                          onChange={(e) =>
                            handleAuthSourceFilterChange(e.target.value as 'all' | AuthSource)
                          }
                          className="rounded-lg px-3 py-2 text-sm"
                        >
                          <option value="all">All auth sources</option>
                          <option value="local">Local</option>
                          <option value="oidc">SSO</option>
                        </Select>
                        <Select
                          aria-label="Filter by group"
                          value={effectiveGroupFilter}
                          disabled={Boolean(groupsQuery.error || groupsQuery.isLoading)}
                          onChange={(e) => handleGroupFilterChange(e.target.value)}
                          className="rounded-lg px-3 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          <option value="all">
                            {groupsQuery.error
                              ? 'Groups unavailable'
                              : groupsQuery.isLoading
                                ? 'Loading groups…'
                                : 'All groups'}
                          </option>
                          {!groupsQuery.error &&
                            !groupsQuery.isLoading &&
                            groups.map((g) => (
                              <option key={g.id} value={g.id}>
                                {g.display_name}
                              </option>
                            ))}
                        </Select>
                        {showRoleFilterErrorControls && (
                          <div
                            data-testid="role-filter-error-controls"
                            className="inline-flex flex-wrap items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs text-rose-900"
                          >
                            <CircleExclamationPoint
                              className="h-3.5 w-3.5 text-rose-700 shrink-0"
                              aria-hidden="true"
                            />
                            <span className="font-medium">
                              {hasPausedRoleFilter ? 'Role filter paused' : 'Roles unavailable'}
                            </span>
                            <div className="inline-flex items-center gap-1.5">
                              <ActionButton
                                tone="outlined-danger"
                                pending={rolesQuery.isFetching || isRetryingRoleFilter}
                                pendingLabel="Retrying…"
                                preserveFocusWhenPending
                                onClick={handleRetryRoleFilter}
                                size="sm"
                                className="bg-white!"
                              >
                                Retry
                              </ActionButton>
                              {hasPausedRoleFilter && (
                                <OutlinedButton
                                  tone="neutral"
                                  onClick={handleClearPausedRoleFilter}
                                  size="sm"
                                  className="bg-white!"
                                >
                                  Clear filter
                                </OutlinedButton>
                              )}
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <OutlinedButton
                          {...triggerProps}
                          onClick={() => {
                            setShowInviteForm(false);
                            toggle();
                            setFeedback(null);
                          }}
                          size="lg"
                        >
                          <UserPlus className="h-4 w-4" aria-hidden="true" />
                          <span>{open ? 'Close form' : 'Create manually'}</span>
                        </OutlinedButton>
                        <ActionButton
                          {...inviteTriggerProps}
                          type="button"
                          tone="primary"
                          disabled={requireSsoAuth}
                          disabledReason={
                            requireSsoAuth
                              ? 'Local user invitations are disabled because SSO authentication is required.'
                              : undefined
                          }
                          icon={<Mail className="h-4 w-4" aria-hidden="true" />}
                          onClick={() => {
                            if (requireSsoAuth) return;
                            setShowCreateForm(false);
                            toggleInvite();
                            setFeedback(null);
                          }}
                          size="lg"
                        >
                          {inviteOpen ? 'Close invite' : 'Invite user'}
                        </ActionButton>
                      </div>
                    </div>

                    <div
                      role="status"
                      aria-label={requireSsoAuth ? 'Single Sign-On required' : undefined}
                      className={
                        requireSsoAuth
                          ? 'mt-3 flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-950'
                          : 'sr-only'
                      }
                    >
                      {requireSsoAuth ? (
                        <>
                          <KeyRound
                            className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                            aria-hidden="true"
                          />
                          <p className="leading-relaxed">
                            <span className="font-semibold">Single Sign-On (SSO) is required.</span>{' '}
                            Local user invitations and invitation resends are disabled — users sign
                            in through{' '}
                            {ssoProviderLabel ? (
                              <span className="font-medium">{ssoProviderLabel}</span>
                            ) : (
                              'your identity provider'
                            )}
                            . You can still revoke legacy pending invitations below.
                          </p>
                        </>
                      ) : null}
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

                  {inviteOpen && !requireSsoAuth && (
                    <div {...invitePanelProps}>
                      <InviteUserForm
                        roles={roles}
                        rolesError={rolesQuery.error}
                        rolesLoading={rolesQuery.isLoading}
                        rolesFetching={rolesQuery.isFetching}
                        onRetryRoles={() => void rolesQuery.refetch()}
                        permissions={permissions}
                        callerPermissions={callerPermissions}
                        smtpConfigured={smtpConfigured}
                        requireSsoAuth={requireSsoAuth}
                        pending={createInvitation.isPending}
                        onSubmit={async (payload) => {
                          const res = await createInvitation.mutateAsync(payload);
                          setShowInviteForm(false);
                          setFreshLinksById((prev) => ({
                            ...prev,
                            [res.invitation.id]: res.invite_path,
                          }));
                          setLatestFreshLink({
                            invitationId: res.invitation.id,
                            email: res.invitation.email,
                            displayName: res.invitation.display_name,
                            deliveryStatus: res.invitation.delivery_status,
                            deliveryError: res.invitation.delivery_error ?? null,
                            invitePath: res.invite_path,
                          });
                          shouldFocusFeedbackRef.current = true;
                          setFeedback({
                            kind: 'ok',
                            text:
                              res.invitation.delivery_status === 'email_sent'
                                ? `Sent invitation email to ${res.invitation.email}.`
                                : `Created one-time activation link for ${res.invitation.email}.`,
                          });
                        }}
                        onCancel={() => setShowInviteForm(false)}
                      />
                    </div>
                  )}

                  {open && (
                    <div {...panelProps}>
                      <CreateUserForm
                        roles={roles}
                        rolesError={rolesQuery.error}
                        rolesLoading={rolesQuery.isLoading}
                        rolesFetching={rolesQuery.isFetching}
                        onRetryRoles={() => void rolesQuery.refetch()}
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
          )}
        </InlineDisclosure>

        <PendingInvitationsCard
          invitations={invitations}
          smtpConfigured={smtpConfigured}
          requireSsoAuth={requireSsoAuth}
          freshLinksById={freshLinksById}
          latestFreshLink={latestFreshLink}
          onDismissFreshLink={() => setLatestFreshLink(null)}
          resendingIds={resendingInviteIds}
          revokingIds={revokingInviteIds}
          onResend={handleResendInvitation}
          onRevoke={handleRevokeInvitation}
          fallbackFocusRef={feedbackRef}
        />

        <SignupSettingsCard
          roles={roles}
          rolesLoading={rolesQuery.isLoading}
          rolesError={rolesQuery.error}
          permissions={permissions}
          onRegisterDirtyGuard={registerSignupDirtyGuard}
        />

        {/* Users List */}
        <section className="space-y-3" aria-labelledby={usersHeadingId}>
          {displayedUsers.map((u) => {
            const isSelf = u.id === currentUserId;
            const isSelected = selectedUserId === u.id;
            const isEditing = editingUserId === u.id;
            const isDeletedCard = isEditing && isEditingUserDeletedByOtherAdmin;
            const isPinned = isEditingHiddenByFilter && isEditing;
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
                  if (!next && isDeletedCard) {
                    dismissDeletedUser();
                    return;
                  }
                  guardAction(() => {
                    setEditingUserId(next ? u.id : null);
                    setIsEditingDirty(false);
                    if (next) {
                      onSelectUser?.(u.id);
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
                    data-pinned={isPinned ? 'true' : undefined}
                    className={`rounded-xl bg-white transition-colors ${
                      isPinned
                        ? 'border-2 border-indigo-500/70'
                        : isSelected
                          ? 'border border-indigo-500 ring-2 ring-indigo-200 bg-indigo-50/30'
                          : 'border border-slate-200'
                    }`}
                  >
                    {isPinned && (
                      <div
                        data-testid="pinned-editing-user-banner"
                        className="rounded-t-[10px] bg-slate-50 px-4 py-2 flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 text-xs"
                      >
                        <div className="flex items-center gap-1.5 text-slate-600 font-medium">
                          <Pin
                            className="h-3.5 w-3.5 text-indigo-600 shrink-0"
                            aria-hidden="true"
                          />
                          <span>Pinned while editing — hidden by current filter</span>
                        </div>
                        <button
                          type="button"
                          onClick={handleResetFilters}
                          className="font-semibold text-indigo-700 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary rounded"
                        >
                          Clear filter
                        </button>
                      </div>
                    )}
                    <div className="p-4 space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-base font-semibold text-slate-900">
                              {onSelectUser ? (
                                <button
                                  ref={(el) => {
                                    selectButtonRefs.current.set(u.id, el);
                                  }}
                                  type="button"
                                  aria-pressed={isSelected}
                                  onClick={() => onSelectUser(isSelected ? null : u.id)}
                                  className="text-left hover:text-indigo-700 focus-ring-visible rounded-sm transition-colors cursor-pointer"
                                >
                                  {u.display_name}
                                </button>
                              ) : (
                                u.display_name
                              )}
                            </h3>
                            <span className="font-mono text-xs text-slate-600">@{u.username}</span>
                            {isSelected && onSelectUser && (
                              <button
                                type="button"
                                onClick={() => {
                                  onSelectUser(null);
                                  selectButtonRefs.current.get(u.id)?.focus();
                                }}
                                className="text-xs font-medium text-indigo-700 hover:text-indigo-900 hover:underline focus-ring-visible rounded-sm cursor-pointer"
                              >
                                Clear selection
                              </button>
                            )}
                            {u.email && (
                              <span className="text-xs text-slate-600 wrap-break-word">
                                {u.email}
                              </span>
                            )}
                            <span
                              className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                                u.active
                                  ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                                  : 'bg-slate-100 text-slate-600 border border-slate-200'
                              }`}
                            >
                              {u.active ? 'Active' : 'Inactive'}
                            </span>
                            {u.auth_source === 'oidc' && <SsoBadge />}
                            {u.provisioning_source === 'scim' && (
                              <span
                                data-testid="user-scim-badge"
                                className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-xs font-semibold text-sky-800"
                              >
                                SCIM
                                <span className="sr-only">
                                  {u.scim_external_id
                                    ? ` (Provisioned via SCIM 2.0, externalId: ${u.scim_external_id})`
                                    : ' (Provisioned via SCIM 2.0 directory sync)'}
                                </span>
                              </span>
                            )}
                            {isSelf && (
                              <span className="rounded-full bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-xs font-semibold text-indigo-800">
                                You
                              </span>
                            )}
                            {isEditing && isEditingDirty && (
                              <span
                                data-testid="user-unsaved-changes-badge"
                                className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-100 px-2.5 py-0.5 text-[11px] font-semibold text-amber-900"
                              >
                                <span
                                  className="h-1.5 w-1.5 rounded-full bg-amber-700"
                                  aria-hidden="true"
                                />
                                Unsaved changes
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
                            {(u.groups ?? []).map((g) => (
                              <span
                                key={g.id}
                                className="inline-flex items-center gap-1 rounded-lg border border-primary/25 bg-primary-container/25 px-2 py-0.5 text-xs font-medium text-on-primary-container"
                              >
                                <Users className="h-3 w-3 shrink-0" aria-hidden="true" />
                                <span>{g.display_name}</span>
                                {g.source === 'oidc' && (
                                  <span className="rounded bg-white/80 px-1 text-[10px] font-semibold uppercase text-slate-700">
                                    OIDC
                                  </span>
                                )}
                                <span className="sr-only">
                                  {g.source === 'oidc'
                                    ? ` (Inherited via OIDC-synced group "${g.display_name}")`
                                    : ` (Inherited via user group "${g.display_name}")`}
                                </span>
                              </span>
                            ))}
                            {u.permission_overrides.map((ov) => (
                              <DetailPopover
                                key={ov.permission}
                                heading={
                                  ov.effect === 'grant'
                                    ? `Granted: ${ov.permission}`
                                    : `Revoked: ${ov.permission}`
                                }
                                content={ov.reason || `${ov.effect} ${ov.permission}`}
                                ariaLabel={`Permission override details for ${ov.permission} on ${u.username}`}
                                triggerClassName={`rounded-lg px-2 py-0.5 font-mono text-[11px] font-medium border cursor-pointer ${
                                  ov.effect === 'grant'
                                    ? 'bg-emerald-50 text-emerald-800 border-emerald-600 hover:bg-emerald-100'
                                    : 'bg-rose-50 text-rose-800 border-rose-600 hover:bg-rose-100'
                                }`}
                              >
                                {ov.effect === 'grant' ? '+' : '−'}
                                {ov.permission}
                              </DetailPopover>
                            ))}
                          </div>

                          <div className="text-xs text-slate-500">
                            {u.permissions.length} effective permissions · {u.active_sessions}{' '}
                            active session(s) · Created {formatTimestamp(u.created_at)}
                          </div>
                          {u.auth_source === 'oidc' && (
                            <SsoIssuerNote issuer={u.sso_issuer} variant="card" />
                          )}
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
                            {(() => {
                              const editToggleLabel = isEditing ? 'Close editor' : 'Edit access';
                              return (
                                <OutlinedButton
                                  {...editDisclosure.triggerProps}
                                  aria-label={formatRowActionLabel(editToggleLabel, u.username)}
                                  tone={isEditing ? 'primary' : 'neutral'}
                                  onClick={editDisclosure.toggle}
                                  className={`${isEditing ? 'bg-indigo-50! text-indigo-900' : ''}`}
                                >
                                  {isEditing && (
                                    <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                                  )}
                                  {editToggleLabel}
                                </OutlinedButton>
                              );
                            })()}

                            {!isDeletedCard && (
                              <UserRowActionMenu
                                user={u}
                                isSelf={isSelf}
                                activatePending={updateUser.isPending}
                                triggerRef={(el) => {
                                  if (el) moreTriggerRefs.current.set(u.id, el);
                                  else moreTriggerRefs.current.delete(u.id);
                                }}
                                onResetPassword={() => {
                                  if (u.auth_source === 'oidc') return;
                                  guardAction(() => {
                                    setEditingUserId(null);
                                    setIsEditingDirty(false);
                                    setPendingAction(null);
                                    setResetUserId(u.id);
                                  });
                                }}
                                onRevokeSessions={() => {
                                  guardAction(() => {
                                    setEditingUserId(null);
                                    setIsEditingDirty(false);
                                    setResetUserId(null);
                                    setPendingAction({ userId: u.id, kind: 'revoke_sessions' });
                                  });
                                }}
                                onDeactivate={() => {
                                  guardAction(() => {
                                    setEditingUserId(null);
                                    setIsEditingDirty(false);
                                    setResetUserId(null);
                                    setPendingAction({ userId: u.id, kind: 'deactivate' });
                                  });
                                }}
                                onActivate={() => {
                                  guardAction(() => {
                                    setEditingUserId(null);
                                    setIsEditingDirty(false);
                                    setResetUserId(null);
                                    setPendingAction(null);
                                    void handleToggleActive(u);
                                  });
                                }}
                                onDelete={() => {
                                  guardAction(() => {
                                    setEditingUserId(null);
                                    setIsEditingDirty(false);
                                    setResetUserId(null);
                                    setPendingAction({ userId: u.id, kind: 'delete' });
                                  });
                                }}
                              />
                            )}
                          </div>
                        )}
                      </div>

                      {editDisclosure.open && (
                        <div {...editDisclosure.panelProps}>
                          <EditUserAccessPanel
                            user={u}
                            isSelf={isSelf}
                            roles={roles}
                            rolesError={rolesQuery.error}
                            rolesLoading={rolesQuery.isLoading}
                            rolesFetching={rolesQuery.isFetching}
                            onRetryRoles={() => void rolesQuery.refetch()}
                            deletedByOtherAdmin={isDeletedCard}
                            onDismissDeletedUser={dismissDeletedUser}
                            permissions={permissions}
                            callerPermissions={callerPermissions}
                            pending={updateUser.isPending}
                            onDirtyChange={setIsEditingDirty}
                            onSave={async (body) => {
                              const updated = await updateUser.mutateAsync({
                                userId: u.id,
                                body,
                              });
                              setEditingUserId(null);
                              setIsEditingDirty(false);
                              setFeedback({
                                kind: 'ok',
                                text: `Updated access for ${updated.username} (${updated.permissions.length} effective permissions).`,
                              });
                            }}
                            onCancel={() => {
                              if (isDeletedCard) {
                                dismissDeletedUser();
                                return;
                              }
                              guardAction(() => {
                                setEditingUserId(null);
                                setIsEditingDirty(false);
                              });
                            }}
                            onRegisterDirtyGuard={registerUserEditDirtyGuard}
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
                    </div>
                  </article>
                )}
              </InlineDisclosure>
            );
          })}
          {filteredUsers.length === 0 && (
            <EmptyState
              icon={hasActiveFilters ? Search : Users}
              title={
                hasActiveFilters
                  ? 'No user accounts match the current filters.'
                  : 'No user accounts registered yet.'
              }
              description={
                hasActiveFilters
                  ? 'Adjust your search term, status, role, or auth source filter, or reset filters to view all user accounts.'
                  : 'Create a local user account to grant console access.'
              }
              action={
                hasActiveFilters
                  ? {
                      label: 'Reset filters',
                      onClick: handleResetFilters,
                    }
                  : {
                      label: 'Create manually',
                      onClick: () => {
                        setShowCreateForm(true);
                        setFeedback(null);
                      },
                    }
              }
            />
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
  const {
    open,
    close,
    containerRef,
    setTriggerRef,
    menuRef,
    handleTriggerClick,
    handleTriggerKeyDown,
    handleMenuKeyDown,
  } = useMenuButton({ onTriggerRef: triggerRef });

  const isSso = user.auth_source === 'oidc';

  const runItem = (action: () => void) => {
    close();
    action();
  };

  return (
    <div ref={containerRef} className="relative">
      <OutlinedButton
        ref={setTriggerRef}
        aria-label={`More actions for ${user.username}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
        className={`${open ? 'bg-slate-100!' : ''}`}
      >
        <EllipsisVertical className="h-3.5 w-3.5" aria-hidden="true" />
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
          className="absolute right-0 top-full z-20 mt-1.5 w-60 rounded-xl border border-slate-200 bg-white py-1.5 shadow-lg"
        >
          <SoftDisabledButton
            type="button"
            role="menuitem"
            disabled={isSso}
            disabledReason={isSso ? 'Password is managed by your SSO identity provider' : undefined}
            onClick={() => runItem(onResetPassword)}
            className="w-full px-3.5 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-50 focus:bg-indigo-50/70 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary aria-disabled:hover:bg-transparent"
          >
            <span className="block">Reset password</span>
            {isSso && (
              <span className="mt-0.5 block text-[11px] font-normal text-slate-500">
                Managed by SSO identity provider
              </span>
            )}
          </SoftDisabledButton>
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
            <SoftDisabledButton
              type="button"
              role="menuitem"
              disabled={isSelf}
              disabledReason={
                isSelf ? 'Self-lockout protection prevents deactivating yourself' : undefined
              }
              onClick={() => runItem(onDeactivate)}
              className="w-full px-3.5 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-50 focus:bg-indigo-50/70 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary aria-disabled:hover:bg-transparent"
            >
              Deactivate
            </SoftDisabledButton>
          ) : (
            <SoftDisabledButton
              type="button"
              role="menuitem"
              disabled={isSelf}
              pending={activatePending}
              disabledReason={
                isSelf
                  ? 'Self-lockout protection prevents changing your own active state'
                  : undefined
              }
              onClick={() => runItem(onActivate)}
              className="w-full px-3.5 py-2 text-left text-xs font-medium text-slate-700 hover:bg-slate-50 focus:bg-indigo-50/70 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary aria-disabled:hover:bg-transparent"
            >
              Activate
            </SoftDisabledButton>
          )}
          <SoftDisabledButton
            type="button"
            role="menuitem"
            disabled={isSelf}
            disabledReason={
              isSelf ? 'Self-lockout protection prevents deleting yourself' : undefined
            }
            onClick={() => runItem(onDelete)}
            className="w-full px-3.5 py-2 text-left text-xs font-medium text-rose-700 hover:bg-rose-50 focus:bg-rose-50 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary aria-disabled:hover:bg-transparent"
          >
            Delete
          </SoftDisabledButton>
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
        >
          {current.confirmLabel}
        </ActionButton>
        <OutlinedButton ref={cancelRef} onClick={onCancel}>
          Cancel
        </OutlinedButton>
      </div>
    </div>
  );
}

interface CreateUserFormProps {
  roles: readonly RoleRecord[];
  rolesError: unknown;
  rolesLoading: boolean;
  rolesFetching: boolean;
  onRetryRoles: () => void;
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
    email?: string;
    pqc_encrypted_password: PqcEncryptedEnvelope;
    roles: string[];
    permission_overrides: PermissionOverride[];
  }) => Promise<void>;
  onCancel: () => void;
}

function CreateUserForm({
  roles,
  rolesError,
  rolesLoading,
  rolesFetching,
  onRetryRoles,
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
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{
    username?: string;
    displayName?: string;
    email?: string;
    password?: string;
    roles?: string;
    highRisk?: string;
  }>({});
  const [error, setError] = useState<string | null>(null);
  const [sealing, setSealing] = useState(false);
  const submittingRef = useRef(false);
  const rolesFieldsetRef = useRef<HTMLFieldSetElement | null>(null);
  const submitButtonRef = useRef<HTMLButtonElement | null>(null);
  const webCryptoAvailable = isWebCryptoAvailable();
  const rolesUnavailable = Boolean(rolesError || rolesLoading);
  const isPending = pending || sealing;

  const clearRoleError = useCallback(() => {
    setFieldErrors((prev) => (prev.roles ? { ...prev, roles: undefined } : prev));
  }, []);
  const clearHighRiskError = useCallback(() => {
    setFieldErrors((prev) => (prev.highRisk ? { ...prev, highRisk: undefined } : prev));
  }, []);

  const rbac = useUserAccessRbacState({
    initialRoles: ['viewer'],
    defaultOverrideEffect: 'grant',
    roles,
    callerPermissions,
    rolesUnavailable,
    onClearRoleError: clearRoleError,
    onClearHighRiskError: clearHighRiskError,
  });

  const submitCreateUser = async (effectiveOverrides: PermissionOverride[]) => {
    if (pending || submittingRef.current) return;
    setError(null);
    if (!webCryptoAvailable || rolesUnavailable) return;
    const nextGrantedHighRisk = rbac.evaluateHighRiskForOverrides(effectiveOverrides);
    const nextFieldErrors: {
      username?: string;
      displayName?: string;
      email?: string;
      password?: string;
      roles?: string;
      highRisk?: string;
    } = {};
    const usernameError = validateUsername(username);
    if (usernameError) {
      nextFieldErrors.username = usernameError;
    }
    if (!displayName.trim()) {
      nextFieldErrors.displayName = 'Display name is required.';
    }
    const emailError = validateEmailAddress(email, { required: false });
    if (emailError) {
      nextFieldErrors.email = emailError;
    }
    if (password.length < 8) {
      nextFieldErrors.password = 'Initial password must be at least 8 characters.';
    }
    if (rbac.selectedRoles.length === 0) {
      nextFieldErrors.roles = 'Select at least one role.';
    }
    if (nextGrantedHighRisk.length > 0 && !rbac.highRiskConfirmed) {
      nextFieldErrors.highRisk =
        'Confirm granting high-risk permissions before creating this user.';
    }
    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      if (nextFieldErrors.username) {
        focusFieldById('new-user-username');
      } else if (nextFieldErrors.displayName) {
        focusFieldById('new-user-display-name');
      } else if (nextFieldErrors.email) {
        focusFieldById('new-user-email');
      } else if (nextFieldErrors.password) {
        focusFieldById('new-user-password');
      } else if (nextFieldErrors.roles) {
        focusFirstCheckbox(rolesFieldsetRef.current);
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
    submittingRef.current = true;
    setSealing(true);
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
        email: email.trim() ? email.trim().toLowerCase() : undefined,
        pqc_encrypted_password: envelope,
        roles: rbac.selectedRoles,
        permission_overrides: effectiveOverrides,
      });
    } catch (err) {
      setError(errorMessage(err, 'Failed to create user.'));
    } finally {
      submittingRef.current = false;
      setSealing(false);
    }
  };

  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (pending || submittingRef.current) return;
    setError(null);
    rbac.guardSubmitWithPendingOverride(submitCreateUser);
  };

  return (
    <form
      noValidate
      onSubmit={handleSubmit}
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

      <LoadingStatus
        active={Boolean(webCryptoAvailable && !pqcKeysError && pqcKeysLoading && !pqcKeys)}
        as="p"
        className="text-xs text-slate-600"
      >
        Loading server encryption key…
      </LoadingStatus>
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
      ) : null}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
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
        <FormField id="new-user-email" label="Email (optional)" error={fieldErrors.email}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="email"
              placeholder="taylor.auditor@acme.io"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (fieldErrors.email) {
                  setFieldErrors((prev) => ({ ...prev, email: undefined }));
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

      <CheckboxGroup
        ref={rolesFieldsetRef}
        legend="Assign roles"
        legendClassName="px-1.5 text-xs font-medium text-slate-700"
        error={fieldErrors.roles}
        errorId="create-user-roles-error"
        className={`rounded-xl border bg-white px-3.5 pb-3 pt-2 ${
          fieldErrors.roles ? 'border-rose-600 ring-2 ring-rose-600/20' : 'border-slate-200'
        }`}
      >
        <LoadingStatus
          active={!rolesError && rolesLoading}
          as="p"
          className="pt-1 text-xs text-slate-600"
        >
          Loading roles…
        </LoadingStatus>
        {rolesError ? (
          <QueryErrorBanner
            error={rolesError}
            title="Roles could not be loaded."
            fallback="Retry loading roles to assign roles to this user."
            onRetry={onRetryRoles}
            isRetrying={rolesFetching}
            compact
            className="mt-1"
            testId="create-user-roles-error-banner"
          />
        ) : rolesLoading ? null : (
          (() => {
            const roleEntries = roles.map((r) => {
              const checked = rbac.selectedRoles.includes(r.name);
              const missing = missingGrantablePermissions(callerPermissions, r.permissions, false);
              const disabled = !checked && missing.length > 0;
              const delegated = isDelegatedApproverRole(r, callerPermissions, false);
              return { r, checked, missing, disabled, delegated };
            });
            const blockedRoles = roleEntries.filter((entry) => entry.disabled);
            const nonDelegableNoteId = 'create-user-non-delegable-roles-note';

            return (
              <>
                <div className="flex flex-wrap gap-2 pt-1">
                  {roleEntries.map(({ r, checked, disabled, delegated }) => (
                    <div key={r.id} className="inline-flex items-center gap-1.5">
                      <label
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
                          aria-describedby={disabled ? nonDelegableNoteId : undefined}
                          onChange={() => rbac.toggleRole(r.name)}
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
                  ))}
                </div>
                {blockedRoles.length > 0 && (
                  <p id={nonDelegableNoteId} className="mt-1.5 text-[11px] text-slate-600">
                    Cannot assign role(s) because your account lacks non-delegable permission(s):{' '}
                    {blockedRoles
                      .map(({ r, missing }) => `${r.display_name} [${missing.join(', ')}]`)
                      .join('; ')}
                    .
                  </p>
                )}
              </>
            );
          })()
        )}
      </CheckboxGroup>

      <PermissionOverridesEditor
        overrides={rbac.overrides}
        permissions={permissions}
        callerPermissions={callerPermissions}
        isSelf={false}
        defaultEffect="grant"
        draft={rbac.overrideDraft}
        onChange={rbac.setOverrides}
        onDraftApplied={rbac.dismissPendingOverridePrompt}
        heading="Optional per-user permission overrides (deny always overrides grant)"
        permissionAriaLabel="Override permission"
        effectAriaLabel="Override effect"
        reasonAriaLabel="Override reason"
        reasonPlaceholder="Audit justification…"
        actionLabel="Add override"
        removeAriaLabel={(permission) => `Remove override ${permission}`}
      />

      {rbac.showPendingOverridePrompt && rbac.overrideDraft.hasPendingDraft && (
        <PendingOverridePrompt
          draft={rbac.overrideDraft}
          canApply={rbac.canApplyDraft}
          pending={isPending}
          onApplyAndSave={() => void rbac.applyPendingOverrideAndSubmit(submitCreateUser)}
          onClearDraft={rbac.clearPendingOverride}
          restoreFocusTo={submitButtonRef}
        />
      )}

      <HighRiskConfirmationBanner
        permissions={rbac.grantedHighRisk}
        headingPrefix="High-risk permissions selected"
        confirmationLabel="I confirm granting these high-risk permissions (recorded in the signed audit log)."
        note={rbac.includesDelegatedApprover ? SEPARATION_OF_DUTIES_NOTE : undefined}
        confirmed={rbac.highRiskConfirmed}
        onConfirmedChange={rbac.setHighRiskConfirmed}
        checkboxId="create-user-high-risk-confirm"
        error={fieldErrors.highRisk}
      />

      <InlineErrorAlert error={error} />

      <div className="flex flex-wrap items-center gap-2">
        <ActionButton
          ref={submitButtonRef}
          type="submit"
          tone="primary"
          pending={isPending}
          pendingLabel="Creating user…"
          disabled={!webCryptoAvailable || rolesUnavailable}
          icon={<UserPlus className="h-4 w-4" aria-hidden="true" />}
          size="lg"
        >
          Create user
        </ActionButton>
        <OutlinedButton onClick={onCancel} size="lg">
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
  rolesError?: unknown;
  rolesLoading?: boolean;
  rolesFetching?: boolean;
  onRetryRoles: () => void;
  deletedByOtherAdmin?: boolean;
  onDismissDeletedUser?: () => void;
  permissions: readonly PermissionInfo[];
  callerPermissions: readonly Permission[];
  pending: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onSave: (body: {
    display_name: string;
    email?: string;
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
  rolesError,
  rolesLoading = false,
  rolesFetching = false,
  onRetryRoles,
  deletedByOtherAdmin = false,
  onDismissDeletedUser,
  permissions,
  callerPermissions,
  pending,
  onDirtyChange,
  onSave,
  onCancel,
  onRegisterDirtyGuard,
}: EditUserAccessPanelProps) {
  const [baseline, setBaseline] = useState<UserBaseline>(() => snapshotUser(user));
  const [displayName, setDisplayName] = useState(user.display_name);
  const [email, setEmail] = useState(user.email ?? '');
  const [fieldErrors, setFieldErrors] = useState<{
    displayName?: string;
    email?: string;
    roles?: string;
    highRisk?: string;
  }>({});
  const [error, setError] = useState<string | null>(null);
  const rolesFieldsetRef = useRef<HTMLFieldSetElement | null>(null);
  const displayNameInputRef = useRef<HTMLInputElement | null>(null);
  const submitButtonRef = useRef<HTMLButtonElement | null>(null);
  const announce = useLiveAnnounce();
  const announcedDeletedRef = useRef(false);
  const rolesUnavailable = Boolean(rolesError || rolesLoading);

  const clearRoleError = useCallback(() => {
    setFieldErrors((prev) => (prev.roles ? { ...prev, roles: undefined } : prev));
  }, []);
  const clearHighRiskError = useCallback(() => {
    setFieldErrors((prev) => (prev.highRisk ? { ...prev, highRisk: undefined } : prev));
  }, []);

  const rbac = useUserAccessRbacState({
    initialRoles: user.roles,
    initialOverrides: user.permission_overrides,
    defaultOverrideEffect: 'deny',
    roles,
    callerPermissions,
    isSelf,
    rolesUnavailable,
    existingPermissions: user.permissions,
    onClearRoleError: clearRoleError,
    onClearHighRiskError: clearHighRiskError,
  });

  const isDirty =
    displayName !== baseline.display_name ||
    email !== baseline.email ||
    !sameStringSet(rbac.selectedRoles, baseline.roles) ||
    !sameOverrides(rbac.overrides, baseline.permission_overrides) ||
    rbac.overrideDraft.hasPendingDraft;

  const serverDiffersFromBaseline =
    !deletedByOtherAdmin &&
    (user.display_name !== baseline.display_name ||
      (user.email ?? '') !== baseline.email ||
      !sameStringSet(user.roles, baseline.roles) ||
      !sameOverrides(user.permission_overrides, baseline.permission_overrides));

  if (!isDirty && serverDiffersFromBaseline) {
    setBaseline(snapshotUser(user));
    setDisplayName(user.display_name);
    setEmail(user.email ?? '');
    rbac.resetAccessState(user.roles, user.permission_overrides);
    setFieldErrors({});
  }

  const hasConflict = isDirty && serverDiffersFromBaseline;

  const grouped = useMemo(() => groupPermissions(permissions), [permissions]);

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
        `User deleted by another admin. ${user.display_name} was deleted while you were editing.`,
      );
    } else if (!deletedByOtherAdmin) {
      announcedDeletedRef.current = false;
    }
  }, [deletedByOtherAdmin, announce, user.display_name]);

  const { resetAccessState } = rbac;
  const reloadLatest = useCallback(() => {
    setBaseline(snapshotUser(user));
    setDisplayName(user.display_name);
    setEmail(user.email ?? '');
    resetAccessState(user.roles, user.permission_overrides);
    setFieldErrors({});
    setError(null);
  }, [user, resetAccessState]);

  const keepMyEdits = useCallback(() => {
    setBaseline(snapshotUser(user));
  }, [user]);

  const emailValidationError = validateEmailAddress(email, { required: false });
  const saveDisabledReason = deletedByOtherAdmin
    ? 'This user was deleted by another administrator and can no longer be saved.'
    : rolesError
      ? 'Roles failed to load. Retry loading roles before saving.'
      : rolesLoading
        ? 'Wait for roles to finish loading before saving.'
        : displayName.trim().length === 0
          ? 'Display name is required before saving.'
          : emailValidationError
            ? emailValidationError
            : rbac.selectedRoles.length === 0
              ? 'User must retain at least one role.'
              : rbac.overrideDraft.hasPendingDraft
                ? 'Apply or clear the uncommitted permission override before saving.'
                : rbac.grantedHighRisk.length > 0 && !rbac.highRiskConfirmed
                  ? 'Confirm granting new high-risk permissions before saving.'
                  : undefined;
  const canSave = saveDisabledReason === undefined;

  const { evaluateHighRiskForOverrides } = rbac;
  const validateEditFields = useCallback(
    (effectiveOverrides: PermissionOverride[]): string | null => {
      const nextNewlyGrantedHighRisk = evaluateHighRiskForOverrides(effectiveOverrides);
      const nextFieldErrors: {
        displayName?: string;
        email?: string;
        roles?: string;
        highRisk?: string;
      } = {};
      if (!displayName.trim()) {
        nextFieldErrors.displayName = 'Display name is required.';
      }
      const nextEmailError = validateEmailAddress(email, { required: false });
      if (nextEmailError) {
        nextFieldErrors.email = nextEmailError;
      }
      if (rbac.selectedRoles.length === 0) {
        nextFieldErrors.roles = 'User must retain at least one role.';
      }
      if (nextNewlyGrantedHighRisk.length > 0 && !rbac.highRiskConfirmed) {
        nextFieldErrors.highRisk = 'Confirm granting new high-risk permissions before saving.';
      }
      if (Object.keys(nextFieldErrors).length > 0) {
        setFieldErrors(nextFieldErrors);
        if (nextFieldErrors.displayName) {
          focusFieldById(`edit-display-${user.id}`);
          return nextFieldErrors.displayName;
        }
        if (nextFieldErrors.email) {
          focusFieldById(`edit-email-${user.id}`);
          return nextFieldErrors.email;
        }
        if (nextFieldErrors.roles) {
          focusFirstCheckbox(rolesFieldsetRef.current);
          return nextFieldErrors.roles;
        }
        focusFieldById(`edit-high-risk-confirm-${user.id}`);
        return nextFieldErrors.highRisk!;
      }
      setFieldErrors({});
      return null;
    },
    [
      displayName,
      email,
      rbac.selectedRoles,
      evaluateHighRiskForOverrides,
      user.id,
      rbac.highRiskConfirmed,
    ],
  );

  const persistUserAccess = useCallback(
    async (effectiveOverrides: PermissionOverride[]) => {
      if (deletedByOtherAdmin) {
        const msg = 'This user was deleted by another administrator and can no longer be saved.';
        setError(msg);
        throw new Error(msg);
      }
      if (rolesError) {
        const msg = 'Roles failed to load. Retry loading roles before saving.';
        setError(msg);
        throw new Error(msg);
      }
      if (rolesLoading) {
        const msg = 'Wait for roles to finish loading before saving.';
        setError(msg);
        throw new Error(msg);
      }
      setError(null);
      const validationError = validateEditFields(effectiveOverrides);
      if (validationError) {
        throw new Error(validationError);
      }
      await onSave({
        display_name: displayName.trim(),
        email: email.trim(),
        roles: rbac.selectedRoles,
        permission_overrides: effectiveOverrides,
      });
    },
    [
      deletedByOtherAdmin,
      rolesError,
      rolesLoading,
      validateEditFields,
      displayName,
      email,
      rbac.selectedRoles,
      onSave,
    ],
  );

  const discardChanges = useCallback(() => {
    reloadLatest();
  }, [reloadLatest]);

  const saveRef = useRef(() => persistUserAccess(rbac.overrides));
  const discardRef = useRef(discardChanges);

  useEffect(() => {
    saveRef.current = () => persistUserAccess(rbac.overrides);
    discardRef.current = discardChanges;
  }, [persistUserAccess, rbac.overrides, discardChanges]);

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!isDirty || deletedByOtherAdmin) {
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
    deletedByOtherAdmin,
    onRegisterDirtyGuard,
    user.display_name,
    user.username,
    canSave,
    saveDisabledReason,
  ]);

  const submitEdit = async (effectiveOverrides: PermissionOverride[]) => {
    if (validateEditFields(effectiveOverrides)) {
      return;
    }
    try {
      await persistUserAccess(effectiveOverrides);
    } catch (err) {
      setError(errorMessage(err, 'Could not save user changes.'));
    }
  };

  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    if (deletedByOtherAdmin || rolesUnavailable) {
      return;
    }
    rbac.guardSubmitWithPendingOverride(submitEdit);
  };

  return (
    <form
      noValidate
      onSubmit={handleSubmit}
      aria-label={`Edit access for ${user.username}`}
      className="border-t border-slate-200 pt-4 space-y-4"
    >
      {deletedByOtherAdmin && (
        <div
          role="region"
          aria-label="Deleted user notice"
          data-testid="user-deleted-banner"
          className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-950"
        >
          <div className="flex items-start sm:items-center gap-2.5 min-w-0 flex-1">
            <TriangleExclamationPoint
              className="h-4 w-4 text-amber-700 shrink-0 mt-0.5 sm:mt-0"
              aria-hidden="true"
            />
            <p className="leading-relaxed">
              <strong className="font-semibold">User deleted by another admin</strong> — Another
              administrator deleted &ldquo;{user.display_name}&rdquo; while you were editing. Your
              unsaved edits are preserved below for reference, but can no longer be saved to this
              user.
            </p>
          </div>
          {onDismissDeletedUser && (
            <OutlinedButton
              onClick={onDismissDeletedUser}
              size="sm"
              className="border-amber-400! bg-white! text-amber-950! hover:bg-amber-100!"
            >
              Return to users
            </OutlinedButton>
          )}
        </div>
      )}

      {user.provisioning_source === 'scim' && !deletedByOtherAdmin && (
        <div
          role="note"
          aria-label="SCIM managed user warning"
          data-testid="scim-overwrite-warning"
          className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 flex items-start gap-2.5 text-xs text-amber-950"
        >
          <TriangleExclamationPoint
            className="h-4 w-4 text-amber-700 shrink-0 mt-0.5"
            aria-hidden="true"
          />
          <p className="leading-relaxed">
            <strong className="font-semibold">Managed via SCIM 2.0</strong> — Profile details,
            active status, and group-mapped roles for this user are synchronized from your identity
            provider and may be overwritten on the next SCIM sync. Explicit per-user permission
            overrides are preserved across SCIM updates.
          </p>
        </div>
      )}

      {hasConflict && (
        <ConcurrentUpdateBanner
          testId="user-conflict-banner"
          message={`Another administrator updated ${user.display_name}'s access while you were editing.`}
          onReloadLatest={reloadLatest}
          onKeepEdits={keepMyEdits}
          disabled={pending}
          restoreFocusTo={displayNameInputRef}
        />
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="space-y-3">
          <FormField
            id={`edit-display-${user.id}`}
            label="Display name"
            hint={deletedByOtherAdmin ? 'Read-only — preserved for reference.' : undefined}
            error={fieldErrors.displayName}
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                ref={displayNameInputRef}
                type="text"
                required
                readOnly={deletedByOtherAdmin}
                value={displayName}
                onChange={(e) => {
                  if (deletedByOtherAdmin) return;
                  setDisplayName(e.target.value);
                  if (fieldErrors.displayName) {
                    setFieldErrors((prev) => ({ ...prev, displayName: undefined }));
                  }
                }}
                className={`mt-1 w-full rounded-lg px-3 py-1.5 text-sm ${
                  deletedByOtherAdmin ? 'bg-slate-100! text-slate-700 cursor-default' : ''
                }`}
              />
            )}
          </FormField>
          <FormField
            id={`edit-email-${user.id}`}
            label="Email (optional)"
            hint={deletedByOtherAdmin ? 'Read-only — preserved for reference.' : undefined}
            error={fieldErrors.email}
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="email"
                placeholder="name@company.com"
                readOnly={deletedByOtherAdmin}
                value={email}
                onChange={(e) => {
                  if (deletedByOtherAdmin) return;
                  setEmail(e.target.value);
                  if (fieldErrors.email) {
                    setFieldErrors((prev) => ({ ...prev, email: undefined }));
                  }
                }}
                className={`mt-1 w-full rounded-lg px-3 py-1.5 text-sm ${
                  deletedByOtherAdmin ? 'bg-slate-100! text-slate-700 cursor-default' : ''
                }`}
              />
            )}
          </FormField>
        </div>
        <CheckboxGroup
          ref={rolesFieldsetRef}
          legend="Assigned roles"
          legendClassName="px-1.5 text-xs font-medium text-slate-700"
          error={fieldErrors.roles}
          errorId={`edit-roles-error-${user.id}`}
          className={`rounded-xl border bg-white px-3.5 pb-3 pt-2 ${
            fieldErrors.roles ? 'border-rose-600 ring-2 ring-rose-600/20' : 'border-slate-200'
          }`}
        >
          <LoadingStatus
            active={!rolesError && rolesLoading}
            as="p"
            className="pt-1 text-xs text-slate-600"
          >
            Loading roles…
          </LoadingStatus>
          {rolesError ? (
            <QueryErrorBanner
              error={rolesError}
              title="Roles could not be loaded."
              fallback="Retry loading roles to edit role assignments."
              onRetry={onRetryRoles}
              isRetrying={rolesFetching}
              compact
              className="mt-1"
              testId="edit-user-roles-error-banner"
            />
          ) : rolesLoading ? null : (
            (() => {
              const roleEntries = roles.map((r) => {
                const checked = rbac.selectedRoles.includes(r.name);
                const missing = missingGrantablePermissions(
                  callerPermissions,
                  r.permissions,
                  isSelf,
                );
                const disabled = deletedByOtherAdmin || (!checked && missing.length > 0);
                const delegated = isDelegatedApproverRole(r, callerPermissions, isSelf);
                return { r, checked, missing, disabled, delegated };
              });
              const blockedRoles = roleEntries.filter((entry) => entry.disabled);
              const roleNoteId = `edit-user-non-delegable-roles-note-${user.id}`;

              return (
                <>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {roleEntries.map(({ r, checked, disabled, delegated }) => (
                      <div key={r.id} className="inline-flex items-center gap-1">
                        <label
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
                            aria-describedby={disabled ? roleNoteId : undefined}
                            onChange={() => rbac.toggleRole(r.name)}
                          />
                          <span>{r.display_name}</span>
                        </label>
                        {delegated && (
                          <span className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600">
                            Delegated
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                  {blockedRoles.length > 0 && (
                    <p id={roleNoteId} className="mt-1.5 text-[11px] text-slate-600">
                      {deletedByOtherAdmin
                        ? 'This user was deleted by another administrator.'
                        : isSelf
                          ? `Separation of duties prevents self-assigning role(s) with unheld permission(s): ${blockedRoles
                              .map(({ r, missing }) => `${r.display_name} [${missing.join(', ')}]`)
                              .join('; ')}.`
                          : `Cannot assign role(s) because your account lacks non-delegable permission(s): ${blockedRoles
                              .map(({ r, missing }) => `${r.display_name} [${missing.join(', ')}]`)
                              .join('; ')}.`}
                    </p>
                  )}
                </>
              );
            })()
          )}
          {user.auth_source === 'oidc' && (
            <p className="mt-2 text-[11px] text-slate-600">
              SSO-managed account: identity provider groups synchronize assigned roles on sign-in.
            </p>
          )}
          {isSelf && (
            <p className="mt-2 text-[11px] text-slate-600">
              Separation of duties: you cannot assign Approver or grant unheld permissions to your
              own account.
            </p>
          )}
        </CheckboxGroup>
      </div>

      <PermissionOverridesEditor
        overrides={rbac.overrides}
        permissions={permissions}
        callerPermissions={callerPermissions}
        isSelf={isSelf}
        disabled={deletedByOtherAdmin}
        defaultEffect="deny"
        draft={rbac.overrideDraft}
        onChange={rbac.setOverrides}
        onDraftApplied={rbac.dismissPendingOverridePrompt}
        heading="Per-user permission overrides (deny overrides role & grant)"
        permissionAriaLabel="Edit override permission"
        effectAriaLabel="Edit override effect"
        reasonAriaLabel="Edit override reason"
        reasonPlaceholder="Reason…"
        actionLabel="Apply override"
        removeAriaLabel={(permission) => `Remove ${permission} override`}
      />

      {!deletedByOtherAdmin &&
        rbac.showPendingOverridePrompt &&
        rbac.overrideDraft.hasPendingDraft && (
          <PendingOverridePrompt
            draft={rbac.overrideDraft}
            canApply={rbac.canApplyDraft}
            pending={pending}
            onApplyAndSave={() => void rbac.applyPendingOverrideAndSubmit(submitEdit)}
            onClearDraft={rbac.clearPendingOverride}
            restoreFocusTo={submitButtonRef}
          />
        )}

      {/* Live Effective Permissions Inspector */}
      <div
        data-testid="effective-permissions-preview"
        className="rounded-xl border border-slate-200 bg-white p-3 space-y-2"
      >
        <div className="text-xs font-semibold text-slate-700">
          {rolesUnavailable
            ? 'Effective permissions preview'
            : `Effective permissions preview (${[...rbac.effectiveMap.values()].filter((s) => s !== 'deny').length} granted)`}
        </div>
        {rolesUnavailable ? (
          <p data-testid="effective-permissions-unavailable" className="text-xs text-slate-600">
            {rolesError
              ? 'Effective permissions preview is unavailable until roles load.'
              : 'Loading roles to compute effective permissions preview…'}
          </p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
            {grouped.map(([category, items]) => (
              <div key={category} className="rounded-lg border border-slate-100 bg-slate-50/70 p-2">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 mb-1">
                  {category}
                </div>
                <ul className="space-y-1">
                  {items.map((item) => {
                    const source = rbac.effectiveMap.get(item.permission);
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
        )}
      </div>

      <HighRiskConfirmationBanner
        permissions={rbac.grantedHighRisk}
        headingPrefix="New high-risk permissions"
        confirmationLabel={`I confirm granting elevated high-risk permissions to ${user.username}.`}
        note={rbac.includesDelegatedApprover ? SEPARATION_OF_DUTIES_NOTE : undefined}
        confirmed={rbac.highRiskConfirmed}
        disabled={deletedByOtherAdmin}
        onConfirmedChange={rbac.setHighRiskConfirmed}
        checkboxId={`edit-high-risk-confirm-${user.id}`}
        error={fieldErrors.highRisk}
      />

      <InlineErrorAlert error={error} />

      <div className="flex flex-wrap items-center gap-2">
        <ActionButton
          ref={submitButtonRef}
          type="submit"
          tone="primary"
          disabled={deletedByOtherAdmin || rolesUnavailable}
          pending={pending}
          pendingLabel="Saving…"
        >
          Save user access
        </ActionButton>
        <OutlinedButton onClick={onCancel}>Cancel</OutlinedButton>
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
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const inputRef: RefObject<HTMLInputElement | null> = useRef(null);
  const webCryptoAvailable = isWebCryptoAvailable();
  const isPending = pending || submitting;

  useEffect(() => {
    inputRef.current?.focus();
  }, [user.id]);

  const handleSubmit = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (pending || submittingRef.current) return;
    setError(null);
    if (!webCryptoAvailable) return;
    if (newPassword.length < 8) {
      setPasswordError('Password must be at least 8 characters.');
      inputRef.current?.focus();
      return;
    }
    setPasswordError(null);
    submittingRef.current = true;
    setSubmitting(true);
    try {
      await onSubmit(newPassword);
    } catch (err) {
      setError(errorMessage(err, 'Password reset failed.'));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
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
      <LoadingStatus
        active={Boolean(webCryptoAvailable && !pqcKeysError && pqcKeysLoading && !pqcKeys)}
        as="p"
        className="w-full text-xs text-slate-600"
      >
        Loading server encryption key…
      </LoadingStatus>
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
      ) : null}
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
          pending={isPending}
          pendingLabel="Setting password…"
          disabled={!webCryptoAvailable || !pqcKeys}
        >
          Set password
        </ActionButton>
        <OutlinedButton onClick={onCancel}>Cancel</OutlinedButton>
      </div>
      {error && (
        <div className="w-full">
          <InlineErrorAlert error={error} />
        </div>
      )}
    </form>
  );
}
