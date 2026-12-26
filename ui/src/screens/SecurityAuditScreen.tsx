import {
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type SubmitEvent,
} from 'react';
import { useWindowVirtualizer } from '@tanstack/react-virtual';
import {
  AlertCircle,
  AlertTriangle,
  Bell,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  Download,
  Lock,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  X,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useAuditLog,
  useExportAuditLog,
  usePqcKeys,
  useRoles,
  useRotatePqcKeys,
  useUsers,
  useVerifyAuditLog,
  type AuditSortOrder,
} from '../api/hooks';
import type { AuditEntry, PqcKeySummary, UserProfile } from '../api/types';
import { AsyncSection } from '../components/AsyncSection';
import { EmptyState } from '../components/EmptyState';
import {
  ActionButton,
  Checkbox,
  FieldError,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  Select,
  TextInput,
  focusFieldById,
} from '../components/FormControls';
import { LiveStatusRegion, LoadingStatus } from '../components/LiveStatusRegion';
import { ModalDialog } from '../components/ModalDialog';
import { NotificationChannelsPanel } from '../components/NotificationChannelsPanel';
import { restoreFocusOrFallback, useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { ScrollableRegion } from '../components/ScrollableRegion';
import { SystemStatusPanel } from '../components/SystemStatusPanel';
import { Tabs, type TabItem } from '../components/Tabs';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { formatRoleLabel, useCurrentUser, useSession } from '../context/SessionContext';
import type { RegisterDirtyGuard, RequestNavigation } from '../lib/dirtyGuard';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { triggerBlobDownload } from '../lib/export';
import { formatTimestamp } from '../lib/format';
import { shortFingerprint } from '../lib/pqcCommon';
import { verifyAuditEntriesInWorker, type ClientAuditVerifyResult } from '../lib/pqcVerifyClient';
import type { AppRoute, SecurityTab } from '../lib/router';
import { useDebouncedValue } from '../lib/useDebouncedValue';

const AUDIT_PAGE_SIZE = 100;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formatActorLabel(actorId: string, username: string | null): string {
  if (username) return username;
  if (UUID_PATTERN.test(actorId)) {
    return `${actorId.slice(0, 8)}…${actorId.slice(-4)}`;
  }
  return actorId;
}

const AUDIT_ACTION_OPTIONS: readonly string[] = [
  'audit.export',
  'auth.login',
  'auth.logout',
  'auth.password_changed',
  'auth.password_reset.confirm',
  'auth.password_reset.request',
  'auth.session_revoked',
  'auth.sessions_revoked_other',
  'auth.token.create',
  'auth.token.revoke',
  'catalog.doc.upsert',
  'classification.review',
  'classification_rule_pack.create',
  'classification_rule_pack.delete',
  'classification_rule_pack.update',
  'connection.create',
  'connection.delete',
  'connection.update',
  'discovery.cancel',
  'discovery.complete',
  'discovery.enqueue',
  'discovery.fail',
  'key.create',
  'key.delete',
  'key.rotate',
  'key.update',
  'notification.channel.create',
  'notification.channel.delete',
  'notification.channel.update',
  'notification.delivery.retry',
  'notification.smtp.clear',
  'notification.smtp.update',
  'onboarding.sample_dataset.delete',
  'onboarding.sample_dataset.seed',
  'pipeline.clear',
  'pipeline.clone',
  'pipeline.create',
  'pipeline.delete',
  'pipeline.export',
  'pipeline.import',
  'pipeline.post_job_script.create',
  'pipeline.post_job_script.delete',
  'pipeline.post_job_script.update',
  'pipeline.schedule.auto_disabled',
  'pipeline.schedule.bulk_update',
  'pipeline.schedule.deferred',
  'pipeline.schedule.skipped',
  'pipeline.schedule.update',
  'pipeline.update',
  'pipeline_tag.create',
  'pipeline_tag.delete',
  'pipeline_tag.update',
  'policy.archive',
  'policy.clone',
  'policy.create',
  'policy.restore',
  'policy.update',
  'policy.version.approve',
  'policy.version.draft',
  'policy.version.reject',
  'policy.version.submit',
  'pqc.keys.rotate',
  'probe.complete',
  'probe.fail',
  'role.create',
  'role.delete',
  'role.update',
  'run.abort',
  'run.commit',
  'run.commit_rejected',
  'run.post_job_script.executed',
  'run.post_job_start',
  'run.retry_failed',
  'run.start',
  'sample.preview_unmasked',
  'sample.unmask',
  'schema_change.acknowledge',
  'schema_change.apply_to_draft',
  'schema_change.resolve',
  'sink.create',
  'sink.delete',
  'sink.update',
  'transform_preset.create',
  'transform_preset.delete',
  'transform_preset.import',
  'transform_preset.propagate',
  'transform_preset.update',
  'user.create',
  'user.delete',
  'user.invitation.create',
  'user.invitation.redeem',
  'user.invitation.resend',
  'user.invitation.revoke',
  'user.password_reset',
  'user.sessions_revoke',
  'user.update',
];

const AUDIT_RESOURCE_OPTIONS: readonly string[] = [
  'api_token',
  'audit_log',
  'classification',
  'classification_rule_pack',
  'column',
  'connection',
  'discovery_job',
  'doc',
  'glossary',
  'notification_channel',
  'notification_delivery',
  'pipeline',
  'pipeline_tag',
  'policy',
  'policy_version',
  'pqc_key',
  'probe_job',
  'role',
  'run',
  'sample',
  'sample_dataset',
  'schema_change',
  'secret',
  'session',
  'sink',
  'smtp_settings',
  'system',
  'table',
  'transform_preset',
  'user',
  'user_invitation',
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

const JUSTIFICATION_KEYS = ['reason', 'comment', 'justification'] as const;

function extractJustification(metadata: unknown): string | null {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    return null;
  }
  const record = metadata as Record<string, unknown>;
  for (const key of JUSTIFICATION_KEYS) {
    const val = record[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

function measureDocumentOffsetTop(node: HTMLElement): number {
  let top = node.offsetTop;
  let parent = node.offsetParent;
  while (parent instanceof HTMLElement) {
    top += parent.offsetTop;
    parent = parent.offsetParent;
  }
  return top;
}

interface ServerChainStatusDisplay {
  readonly label: string;
  readonly className?: string;
}

function getServerChainStatus(params: {
  readonly filtersInvalid: boolean;
  readonly error: unknown;
  readonly isLoading: boolean;
  readonly data: { readonly chain_valid: boolean; readonly pqc_verified: boolean } | undefined;
}): ServerChainStatusDisplay {
  if (params.filtersInvalid) {
    return { label: 'Paused (invalid filters)', className: 'text-amber-700' };
  }
  if (params.error) {
    return { label: 'Unavailable (failed to load)', className: 'text-rose-700' };
  }
  if (params.isLoading) {
    return { label: 'Checking…' };
  }
  if (params.data) {
    return params.data.chain_valid && params.data.pqc_verified
      ? { label: 'Intact & PQC-signed' }
      : { label: 'Integrity check failed', className: 'text-rose-700' };
  }
  return { label: 'Unavailable', className: 'text-slate-600' };
}

export interface SecurityAuditScreenProps {
  selectedTab?: SecurityTab | null;
  onSelectTab?: (tab: SecurityTab) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
  onNavigate?: (route: AppRoute) => boolean | void;
}

export function SecurityAuditScreen({
  selectedTab: routeTab = null,
  onSelectTab,
  onRegisterDirtyGuard,
  onRequestNavigation,
  onNavigate,
}: SecurityAuditScreenProps = {}) {
  const currentUser = useCurrentUser();
  const { hasPermission } = useSession();

  const canManageKeys = hasPermission('keys:manage');
  const canReadAudit = hasPermission('audit:read');
  const canViewPqcPosture = canReadAudit || canManageKeys;
  const canManageNotifications = hasPermission('notifications:manage');
  const hasSecurityPermissions = canManageKeys || canReadAudit || canManageNotifications;
  const canReadUsers = hasPermission('users:manage');
  const canReadRoles = canReadUsers || hasPermission('roles:manage');

  const availableTabs = useMemo<TabItem<SecurityTab>[]>(() => {
    const tabs: TabItem<SecurityTab>[] = [];
    if (canReadAudit) tabs.push({ id: 'audit', label: 'Audit Log' });
    if (canReadAudit || canManageKeys) tabs.push({ id: 'pqc', label: 'PQC Key Management' });
    if (canManageNotifications) {
      tabs.push({
        id: 'notifications',
        label: 'Alert Channels & Webhooks',
        icon: <Bell className="h-3.5 w-3.5" aria-hidden="true" />,
      });
    }
    tabs.push({
      id: 'system',
      label: 'System Status',
      icon: <Server className="h-3.5 w-3.5" aria-hidden="true" />,
    });
    return tabs;
  }, [canReadAudit, canManageKeys, canManageNotifications]);

  const [localTab, setLocalTab] = useState<SecurityTab | null>(routeTab);
  const requestedTab = onSelectTab ? (routeTab ?? localTab) : localTab;
  const activeTab: SecurityTab =
    requestedTab && availableTabs.some((t) => t.id === requestedTab)
      ? requestedTab
      : availableTabs[0]!.id;
  const isAuditTabActive = activeTab === 'audit';
  const restrictedRequestedTab: Exclude<SecurityTab, 'system'> | null =
    !hasSecurityPermissions && routeTab !== null && routeTab !== 'system' ? routeTab : null;

  const handleSelectTab = (nextTab: SecurityTab) => {
    if (nextTab === activeTab) return;
    const apply = () => {
      setLocalTab(nextTab);
      onSelectTab?.(nextTab);
    };
    if (onRequestNavigation) {
      onRequestNavigation(apply);
    } else {
      apply();
    }
  };

  const pqcKeysQuery = usePqcKeys({ enabled: canViewPqcPosture });
  const rotateKeys = useRotatePqcKeys();
  const rolesQuery = useRoles(isAuditTabActive && canReadRoles);
  const usersQuery = useUsers(isAuditTabActive && canReadUsers);
  const [auditOffset, setAuditOffset] = useState(0);
  const [sortOrder, setSortOrder] = useState<AuditSortOrder>('desc');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [resourceFilter, setResourceFilter] = useState('');
  const [actorRoleFilter, setActorRoleFilter] = useState('');
  const [actorIdFilter, setActorIdFilter] = useState('');
  const [resourceIdFilter, setResourceIdFilter] = useState('');
  const [selectedEntry, setSelectedEntry] = useState<AuditEntry | null>(null);
  const lastSelectedTriggerRef = useRef<HTMLButtonElement | null>(null);
  const auditBannersContainerRef = useRef<HTMLDivElement | null>(null);
  const auditHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const actionFilterRef = useRef<HTMLInputElement | null>(null);
  const actorFilterRef = useRef<HTMLElement | null>(null);
  const resourceFilterRef = useRef<HTMLSelectElement | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportTruncatedNotice, setExportTruncatedNotice] = useState<string | null>(null);
  const [exportingFormat, setExportingFormat] = useState<'csv' | 'json' | null>(null);
  const [retryingDirectory, setRetryingDirectory] = useState<{ users: boolean; roles: boolean }>({
    users: false,
    roles: false,
  });

  const dateRangeInvalid = Boolean(startDate && endDate && startDate > endDate);
  const trimmedActorId = actorIdFilter.trim();
  const actorIdInvalid = Boolean(trimmedActorId && !UUID_PATTERN.test(trimmedActorId));
  const trimmedActionFilter = actionFilter.trim();
  const trimmedResourceIdFilter = resourceIdFilter.trim();
  const debouncedActionFilter = useDebouncedValue(trimmedActionFilter, {
    flushImmediately: trimmedActionFilter === '',
  });
  const debouncedResourceIdFilter = useDebouncedValue(trimmedResourceIdFilter, {
    flushImmediately: trimmedResourceIdFilter === '',
  });
  const activeFilters = useMemo(
    () => ({
      actor_id: !actorIdInvalid && trimmedActorId ? trimmedActorId : undefined,
      action: trimmedActionFilter || undefined,
      resource_kind: resourceFilter || undefined,
      resource_id: trimmedResourceIdFilter || undefined,
      actor_role: actorRoleFilter || undefined,
      from: startDate ? `${startDate}T00:00:00Z` : undefined,
      to: endDate ? `${endDate}T23:59:59.999Z` : undefined,
    }),
    [
      actorIdInvalid,
      trimmedActorId,
      trimmedActionFilter,
      resourceFilter,
      trimmedResourceIdFilter,
      actorRoleFilter,
      startDate,
      endDate,
    ],
  );
  const queryFilters = useMemo(
    () => ({
      ...activeFilters,
      action: debouncedActionFilter || undefined,
      resource_id: debouncedResourceIdFilter || undefined,
    }),
    [activeFilters, debouncedActionFilter, debouncedResourceIdFilter],
  );
  const hasActiveFilters = Boolean(
    startDate ||
    endDate ||
    trimmedActionFilter ||
    resourceFilter ||
    actorRoleFilter ||
    trimmedActorId ||
    trimmedResourceIdFilter,
  );

  const auditQuery = useAuditLog(
    isAuditTabActive && canReadAudit && !dateRangeInvalid && !actorIdInvalid,
    {
      limit: AUDIT_PAGE_SIZE,
      offset: auditOffset,
      order: sortOrder,
      ...queryFilters,
    },
  );
  const exportAudit = useExportAuditLog();
  const serverVerify = useVerifyAuditLog();

  const [rotateReason, setRotateReason] = useState('');
  const [rotateReasonError, setRotateReasonError] = useState<string | null>(null);
  const [rotateKem, setRotateKem] = useState(true);
  const [rotateSigning, setRotateSigning] = useState(true);
  const [confirmRotateOpen, setConfirmRotateOpen] = useState(false);
  const [rotateModalError, setRotateModalError] = useState<string | null>(null);
  const [rotateFeedback, setRotateFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const cancelRotateModalRef = useRef<HTMLButtonElement | null>(null);
  const [clientVerifyResult, setClientVerifyResult] = useState<ClientAuditVerifyResult | null>(
    null,
  );
  const [clientVerifyError, setClientVerifyError] = useState<string | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const verifyAbortRef = useRef<AbortController | null>(null);

  const pqcKeys = pqcKeysQuery.data;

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
    setSelectedEntry(null);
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
    setActorIdFilter('');
    setResourceIdFilter('');
    setSortOrder('desc');
    setAuditOffset(0);
    setSelectedEntry(null);
    setClientVerifyResult(null);
    setClientVerifyError(null);
    setExportError(null);
    setExportTruncatedNotice(null);
    restoreFocusOrFallback(actionFilterRef);
  };

  const updateFilter = (setter: (value: string) => void) => (value: string) => {
    abortClientVerify();
    setter(value);
    setAuditOffset(0);
    setSelectedEntry(null);
    setClientVerifyResult(null);
    setClientVerifyError(null);
    setExportError(null);
    setExportTruncatedNotice(null);
  };

  const handleSortOrderChange = (nextOrder: AuditSortOrder) => {
    abortClientVerify();
    setSortOrder(nextOrder);
    setAuditOffset(0);
    setSelectedEntry(null);
    setClientVerifyResult(null);
    setClientVerifyError(null);
  };

  const handleFilterByActor = useCallback((actorId: string) => {
    abortClientVerify();
    setActorIdFilter(actorId);
    setAuditOffset(0);
    setSelectedEntry(null);
    setClientVerifyResult(null);
    setClientVerifyError(null);
    setExportError(null);
    setExportTruncatedNotice(null);
    restoreFocusOrFallback(actorFilterRef);
  }, []);

  const handleFilterByResource = useCallback((resourceKind: string, resourceId: string) => {
    abortClientVerify();
    setResourceFilter(resourceKind.trim());
    setResourceIdFilter(resourceId);
    setAuditOffset(0);
    setSelectedEntry(null);
    setClientVerifyResult(null);
    setClientVerifyError(null);
    setExportError(null);
    setExportTruncatedNotice(null);
    restoreFocusOrFallback(resourceFilterRef);
  }, []);

  const handleSelectEntry = useCallback((entry: AuditEntry, trigger: HTMLButtonElement) => {
    lastSelectedTriggerRef.current = trigger;
    setSelectedEntry(entry);
  }, []);

  const handleCloseDetailDrawer = useCallback(() => {
    setSelectedEntry(null);
    const trigger = lastSelectedTriggerRef.current;
    if (trigger?.isConnected) {
      trigger.focus();
      return;
    }
    restoreFocusOrFallback(auditHeadingRef);
  }, []);

  const handleExportAudit = async (format: 'csv' | 'json') => {
    if (dateRangeInvalid) {
      setExportError('Start date must be on or before end date.');
      return;
    }
    if (actorIdInvalid) {
      setExportError('Actor ID must be a valid UUID.');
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

  const handleRotate = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!rotateKem && !rotateSigning) {
      return;
    }
    if (!rotateReason.trim()) {
      setRotateReasonError('Rotation justification is required.');
      focusFieldById('pqc-rotate-reason');
      return;
    }
    setRotateReasonError(null);
    setRotateFeedback(null);
    setRotateModalError(null);
    setConfirmRotateOpen(true);
  };

  const closeRotateModal = () => {
    if (rotateKeys.isPending) return;
    setConfirmRotateOpen(false);
    setRotateModalError(null);
  };

  const handleConfirmRotate = async () => {
    if (rotateKeys.isPending) return;
    setRotateFeedback(null);
    setRotateModalError(null);
    abortClientVerify();
    try {
      const updated = await rotateKeys.mutateAsync({
        reason: rotateReason.trim(),
        rotate_kem: rotateKem,
        rotate_signing: rotateSigning,
      });
      setConfirmRotateOpen(false);
      setRotateReason('');
      abortClientVerify();
      setClientVerifyResult(null);
      setClientVerifyError(null);
      setRotateFeedback({
        kind: 'ok',
        text: `Rotated PQC keys cleanly. Active keys: ${updated.credential_kem.key_id}, ${updated.audit_signing.key_id}, ${updated.token_signing.key_id}.`,
      });
    } catch (err) {
      const msg = errorMessage(err, 'Failed to rotate PQC keys.');
      setRotateModalError(msg);
      setRotateFeedback({
        kind: 'err',
        text: msg,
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
        verifyAbortRef.current = null;
        setClientVerifyResult(null);
        setClientVerifyError(
          errorMessage(err, 'Client-side ML-DSA-65 signature verification failed.'),
        );
        setIsVerifying(false);
      }
    } finally {
      if (verifyAbortRef.current === controller) {
        verifyAbortRef.current = null;
        startTransition(() => {
          setIsVerifying(false);
        });
      }
    }
  };

  const entries: readonly AuditEntry[] = useMemo(
    () => auditQuery.data?.entries ?? [],
    [auditQuery.data?.entries],
  );
  const usersById = useMemo(() => {
    const map = new Map<string, Pick<UserProfile, 'id' | 'username' | 'display_name' | 'roles'>>();
    map.set(currentUser.id, currentUser);
    for (const user of usersQuery.data ?? []) {
      map.set(user.id, user);
    }
    return map;
  }, [currentUser, usersQuery.data]);
  const actorSelectOptions = useMemo(() => {
    const list = [...(usersQuery.data ?? [])].sort((a, b) => a.username.localeCompare(b.username));
    return list;
  }, [usersQuery.data]);
  const hasUnknownSelectedActor =
    canReadUsers &&
    Boolean(trimmedActorId) &&
    !actorSelectOptions.some((user) => user.id === trimmedActorId);
  const usersDirectoryError =
    canReadUsers && (Boolean(usersQuery.error) || retryingDirectory.users);
  const rolesDirectoryError =
    canReadRoles && (Boolean(rolesQuery.error) || retryingDirectory.roles);
  const directoryFilterErrorMessage =
    usersDirectoryError && rolesDirectoryError
      ? 'Unable to load user directory and custom roles for actor filters.'
      : usersDirectoryError
        ? 'Unable to load user directory for actor filters.'
        : rolesDirectoryError
          ? 'Unable to load custom roles for actor role filters.'
          : null;
  const isRetryingDirectoryFilters =
    retryingDirectory.users ||
    retryingDirectory.roles ||
    (usersDirectoryError && usersQuery.isFetching) ||
    (rolesDirectoryError && rolesQuery.isFetching);
  const armDirectoryErrorFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(directoryFilterErrorMessage),
    returnFocusRef: actorFilterRef,
  });
  const handleRetryDirectoryFilters = () => {
    if (isRetryingDirectoryFilters) return;
    armDirectoryErrorFocusRestore();
    if (usersDirectoryError) {
      setRetryingDirectory((prev) => ({ ...prev, users: true }));
      void usersQuery.refetch().finally(() => {
        setRetryingDirectory((prev) => ({ ...prev, users: false }));
      });
    }
    if (rolesDirectoryError) {
      setRetryingDirectory((prev) => ({ ...prev, roles: true }));
      void rolesQuery.refetch().finally(() => {
        setRetryingDirectory((prev) => ({ ...prev, roles: false }));
      });
    }
  };
  const serverChainStatus = getServerChainStatus({
    filtersInvalid: dateRangeInvalid || actorIdInvalid,
    error: auditQuery.error,
    isLoading: auditQuery.isLoading,
    data: auditQuery.data,
  });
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
  const actionOptions = useMemo(() => {
    const seen = new Set<string>(AUDIT_ACTION_OPTIONS);
    for (const entry of entries) {
      const action = entry.action.trim();
      if (action) seen.add(action);
    }
    return Array.from(seen).sort((a, b) => a.localeCompare(b));
  }, [entries]);
  const resourceOptions = useMemo(() => {
    const seen = new Set<string>(AUDIT_RESOURCE_OPTIONS);
    for (const entry of entries) {
      const resourceKind = entry.resource_kind.trim();
      if (resourceKind) seen.add(resourceKind);
    }
    const activeResource = resourceFilter.trim();
    if (activeResource) seen.add(activeResource);
    return Array.from(seen).sort((a, b) => a.localeCompare(b));
  }, [entries, resourceFilter]);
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
    <div className="space-y-4">
      {/* Compact Post-Quantum Security Posture Strip */}
      {canViewPqcPosture && pqcKeys && !pqcKeysQuery.isLoading && !pqcKeysQuery.error && (
        <section
          aria-label="Post-quantum security posture"
          className="rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-2.5 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-emerald-100 border border-emerald-200 text-emerald-800">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            </div>
            <span className="text-xs font-semibold text-emerald-900">
              End-to-End NIST Post-Quantum Cryptography Active
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-emerald-900">
            <span className="rounded-full bg-white border border-emerald-200 px-2.5 py-0.5 font-medium">
              KEM: {pqcKeys.credential_kem.key_id}
            </span>
            <span className="rounded-full bg-white border border-emerald-200 px-2.5 py-0.5 font-medium">
              DSA: {pqcKeys.audit_signing.key_id}
            </span>
          </div>
        </section>
      )}

      {/* Key-load status sits at screen level, not inside the key-card section, so it stays
          visible wherever the key cards and the client-side verify button are laid out. */}
      {canViewPqcPosture &&
        (pqcKeysQuery.isLoading ? (
          <LoadingStatus as="p" className="text-sm text-slate-600">
            Loading post-quantum keys…
          </LoadingStatus>
        ) : (
          pqcKeysQuery.error && (
            <QueryErrorBanner
              error={pqcKeysQuery.error}
              title="Unable to load post-quantum keys."
              fallback="The server did not respond. Active key details and client-side verification are unavailable."
              onRetry={() => void pqcKeysQuery.refetch()}
              isRetrying={pqcKeysQuery.isFetching}
              testId="pqc-keys-error-banner"
            />
          )
        ))}

      {restrictedRequestedTab && (
        <div
          role="status"
          data-testid="security-restricted-tab-notice"
          className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs text-amber-950"
        >
          <Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
          <p>
            <span className="font-semibold">Security &amp; audit permissions required:</span>{' '}
            {restrictedRequestedTab === 'audit'
              ? 'Audit Log'
              : restrictedRequestedTab === 'pqc'
                ? 'PQC Key Management'
                : 'Alert Channels & Webhooks'}{' '}
            requires <code className="font-mono font-semibold">audit:read</code>,{' '}
            <code className="font-mono font-semibold">keys:manage</code>, or{' '}
            <code className="font-mono font-semibold">notifications:manage</code>. Showing System
            Status instead.
          </p>
        </div>
      )}

      <Tabs
        tabs={availableTabs}
        activeTab={activeTab}
        onTabChange={handleSelectTab}
        ariaLabel="Security and audit sections"
        className="space-y-4"
        tabListClassName={!hasSecurityPermissions ? 'flex flex-wrap items-center gap-2' : undefined}
        renderHeader={
          !hasSecurityPermissions
            ? (tabList) => (
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-2">
                  {tabList}
                  <p data-testid="security-tabs-permission-note" className="text-xs text-slate-600">
                    Audit Log, PQC Keys, and Alert Channels require security permissions.
                  </p>
                </div>
              )
            : undefined
        }
        renderPanel={(tabId) => {
          if (tabId === 'system') {
            return <SystemStatusPanel onNavigate={onNavigate} />;
          }
          if (tabId === 'notifications') {
            return (
              <NotificationChannelsPanel
                onRegisterDirtyGuard={onRegisterDirtyGuard}
                onRequestNavigation={onRequestNavigation}
              />
            );
          }
          if (tabId === 'pqc') {
            return (
              <div className="space-y-4">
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
                      Retained as public verifying keys so historical audit entries and unexpired
                      sessions signed before rotation verify cleanly.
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
                  <>
                    <form
                      noValidate
                      onSubmit={handleRotate}
                      aria-label="Rotate post-quantum keys"
                      className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3"
                    >
                      <div className="flex items-center gap-2">
                        <RefreshCw className="h-4 w-4 text-indigo-600" aria-hidden="true" />
                        <h2 className="text-base font-semibold text-slate-900">
                          Rotate Post-Quantum Keys
                        </h2>
                      </div>
                      <p className="text-xs text-slate-600">
                        Generates fresh NIST FIPS 203/204 keypairs immediately. Historical ML-DSA-65
                        verifying keys remain archived for continuous audit verification.
                      </p>

                      <div className="flex flex-wrap items-center gap-4 text-xs text-slate-700">
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <Checkbox
                            checked={rotateKem}
                            onChange={(e) => setRotateKem(e.target.checked)}
                          />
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

                      <div>
                        <div className="flex flex-wrap items-end gap-3">
                          <FormField
                            id="pqc-rotate-reason"
                            label="Rotation justification (recorded in audit log)"
                            error={rotateReasonError}
                            className="flex-1 min-w-[220px]"
                          >
                            {(controlProps) => (
                              <TextInput
                                {...controlProps}
                                type="text"
                                required
                                placeholder="Quarterly scheduled PQC key rotation"
                                value={rotateReason}
                                onChange={(e) => {
                                  setRotateReason(e.target.value);
                                  if (rotateReasonError) setRotateReasonError(null);
                                }}
                                className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
                              />
                            )}
                          </FormField>
                          <ActionButton
                            type="submit"
                            tone="primary"
                            pending={rotateKeys.isPending}
                            pendingLabel="Rotating…"
                            disabled={!rotateKem && !rotateSigning}
                            icon={<RefreshCw className="h-4 w-4" aria-hidden="true" />}
                            className="min-h-10 rounded-full px-4 py-2 text-sm font-semibold"
                          >
                            Rotate PQC keys
                          </ActionButton>
                        </div>

                        <LiveStatusRegion
                          message={rotateFeedback?.text ?? null}
                          tone={rotateFeedback?.kind === 'err' ? 'error' : 'success'}
                          onDismiss={() => setRotateFeedback(null)}
                          testId="pqc-rotate-status"
                          alertTestId="pqc-rotate-alert"
                          className="mt-3"
                        />
                      </div>
                    </form>

                    <ModalDialog
                      open={confirmRotateOpen}
                      onClose={closeRotateModal}
                      labelledBy="pqc-rotate-dialog-title"
                      describedBy="pqc-rotate-dialog-description"
                      initialFocusRef={cancelRotateModalRef}
                      preventClose={rotateKeys.isPending}
                    >
                      <div className="border-b border-slate-200 px-5 py-3.5">
                        <h3
                          id="pqc-rotate-dialog-title"
                          className="text-sm font-semibold text-slate-900"
                        >
                          Confirm Global Post-Quantum Key Rotation
                        </h3>
                        <p
                          id="pqc-rotate-dialog-description"
                          className="mt-0.5 text-xs text-slate-500"
                        >
                          Review the cryptographic keypairs affected before replacing active global
                          keys.
                        </p>
                      </div>

                      <div className="space-y-3.5 px-5 py-4">
                        <div className="flex items-start gap-2.5 rounded-lg border border-amber-600 bg-amber-50 p-3 text-xs text-amber-900">
                          <AlertTriangle
                            className="h-4 w-4 text-amber-700 shrink-0 mt-0.5"
                            aria-hidden="true"
                          />
                          <div>
                            <p className="font-semibold">Global cryptographic keypair rotation</p>
                            <p className="mt-0.5">
                              Fresh NIST FIPS 203/204 keypairs take effect immediately for all new
                              operations. Retired ML-DSA-65 verifying keys remain archived so
                              historical audit entries and unexpired sessions verify cleanly.
                            </p>
                          </div>
                        </div>

                        <div className="space-y-1.5">
                          <div className="text-xs font-semibold text-slate-700">
                            Selected keypairs
                          </div>
                          <ul className="space-y-1.5 text-xs text-slate-700">
                            {rotateKem && (
                              <li className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                                <span className="font-mono font-semibold text-slate-900">
                                  ML-KEM-768
                                </span>{' '}
                                — Credential encapsulation
                                {pqcKeys && (
                                  <span className="block font-mono text-[11px] text-slate-500 mt-0.5">
                                    Current active key: {pqcKeys.credential_kem.key_id}
                                  </span>
                                )}
                              </li>
                            )}
                            {rotateSigning && (
                              <li className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                                <span className="font-mono font-semibold text-slate-900">
                                  ML-DSA-65
                                </span>{' '}
                                — Audit log &amp; bearer token signing
                                {pqcKeys && (
                                  <span className="block font-mono text-[11px] text-slate-500 mt-0.5">
                                    Current active keys: {pqcKeys.audit_signing.key_id},{' '}
                                    {pqcKeys.token_signing.key_id}
                                  </span>
                                )}
                              </li>
                            )}
                          </ul>
                        </div>

                        <div className="space-y-1">
                          <div className="text-xs font-semibold text-slate-700">
                            Audit justification
                          </div>
                          <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-800 wrap-break-word">
                            {rotateReason.trim()}
                          </p>
                        </div>

                        <FormErrorSummary error={rotateModalError} />

                        <div className="flex justify-end gap-2 pt-1">
                          <OutlinedButton
                            ref={cancelRotateModalRef}
                            aria-disabled={rotateKeys.isPending || undefined}
                            onClick={closeRotateModal}
                            className="rounded-full px-3.5 py-1.5 text-xs font-medium hover:bg-slate-100"
                          >
                            Cancel
                          </OutlinedButton>
                          <button
                            type="button"
                            aria-disabled={rotateKeys.isPending || undefined}
                            aria-busy={rotateKeys.isPending || undefined}
                            onClick={() => void handleConfirmRotate()}
                            className="rounded-full bg-amber-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-800 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                          >
                            {rotateKeys.isPending ? 'Rotating…' : 'Confirm PQC Rotation'}
                          </button>
                        </div>
                      </div>
                    </ModalDialog>
                  </>
                )}
              </div>
            );
          }

          if (!canReadAudit) {
            return null;
          }

          return (
            <section
              aria-label="Post-quantum signed audit log"
              className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2
                    ref={auditHeadingRef}
                    tabIndex={-1}
                    className="text-base font-semibold text-slate-900 focus-ring-visible"
                  >
                    Tamper-Evident Audit Log (SHA-256 Chain + ML-DSA-65)
                  </h2>
                  <p className="text-xs text-slate-500">
                    {isPartialPage
                      ? `Showing ${rangeStart}–${rangeEnd} of ${totalEntries} ${hasActiveFilters ? 'matching ' : ''}entries`
                      : hasActiveFilters
                        ? `${totalEntries} matching ${totalEntries === 1 ? 'entry' : 'entries'}`
                        : `${totalEntries} entries`}{' '}
                    · Server chain status:{' '}
                    <strong className={serverChainStatus.className}>
                      {serverChainStatus.label}
                    </strong>
                  </p>
                </div>

                <div className="flex flex-col items-end">
                  <div className="flex flex-wrap items-center gap-2">
                    <ActionButton
                      type="button"
                      tone="primary"
                      disabled={!pqcKeys || entries.length === 0}
                      pending={isVerifying}
                      pendingLabel="Verifying…"
                      aria-describedby={
                        !pqcKeys && pqcKeysQuery.error ? 'client-verify-disabled-reason' : undefined
                      }
                      onClick={() => void handleClientVerify()}
                      icon={<CheckCircle2 className="h-4 w-4" aria-hidden="true" />}
                      className="min-h-10 rounded-full bg-emerald-600! hover:bg-emerald-700! px-4 py-2 text-xs font-semibold"
                    >
                      Verify ML-DSA-65 Signatures (Client-Side)
                    </ActionButton>
                    <OutlinedButton
                      disabled={serverVerify.isPending}
                      onClick={() => serverVerify.mutate()}
                      className="min-h-10 rounded-full px-3.5 py-2 text-xs font-semibold"
                    >
                      {serverVerify.isPending ? 'Verifying…' : 'Server verify'}
                    </OutlinedButton>
                    <OutlinedButton
                      disabled={exportingFormat !== null || dateRangeInvalid || actorIdInvalid}
                      onClick={() => void handleExportAudit('csv')}
                      className="inline-flex min-h-10 items-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-semibold"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      {exportingFormat === 'csv' ? 'Exporting…' : 'Export CSV'}
                    </OutlinedButton>
                    <OutlinedButton
                      disabled={exportingFormat !== null || dateRangeInvalid || actorIdInvalid}
                      onClick={() => void handleExportAudit('json')}
                      className="inline-flex min-h-10 items-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-semibold"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      {exportingFormat === 'json' ? 'Exporting…' : 'Export JSON'}
                    </OutlinedButton>
                  </div>
                  {!pqcKeys && pqcKeysQuery.error && (
                    <p id="client-verify-disabled-reason" className="mt-1.5 text-xs text-rose-700">
                      Client-side verification requires active post-quantum keys.
                    </p>
                  )}
                </div>
              </div>

              <div ref={auditBannersContainerRef}>
                {/* Inline Audit Filter Bar */}
                <div
                  role="search"
                  aria-label="Filter audit log"
                  className="rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 space-y-3"
                >
                  {/* Row 1: Start date, End date, Action, Resource */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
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
                        invalid={dateRangeInvalid}
                        aria-describedby={
                          dateRangeInvalid ? 'audit-filter-date-range-error' : undefined
                        }
                        onChange={(e) => updateFilter(setStartDate)(e.target.value)}
                        className="h-9 w-full rounded-lg px-2.5 py-1 text-xs"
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
                        invalid={dateRangeInvalid}
                        aria-describedby={
                          dateRangeInvalid ? 'audit-filter-date-range-error' : undefined
                        }
                        onChange={(e) => updateFilter(setEndDate)(e.target.value)}
                        className="h-9 w-full rounded-lg px-2.5 py-1 text-xs"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="audit-filter-action"
                        className="block text-[11px] font-medium text-slate-600 mb-1"
                      >
                        Action
                      </label>
                      <TextInput
                        ref={actionFilterRef}
                        id="audit-filter-action"
                        type="search"
                        list="audit-action-options"
                        placeholder="All actions or prefix, e.g. policy."
                        value={actionFilter}
                        onChange={(e) => updateFilter(setActionFilter)(e.target.value)}
                        className="h-9 w-full rounded-lg px-2.5 py-1 text-xs"
                      />
                      <datalist id="audit-action-options">
                        {actionOptions.map((act) => (
                          <option key={act} value={act} />
                        ))}
                      </datalist>
                    </div>
                    <div>
                      <label
                        htmlFor="audit-filter-resource"
                        className="block text-[11px] font-medium text-slate-600 mb-1"
                      >
                        Resource
                      </label>
                      <Select
                        ref={resourceFilterRef}
                        id="audit-filter-resource"
                        value={resourceFilter}
                        onChange={(e) => updateFilter(setResourceFilter)(e.target.value)}
                        className="h-9 w-full rounded-lg px-2.5 py-1 text-xs"
                      >
                        <option value="">All resources</option>
                        {resourceOptions.map((res) => (
                          <option key={res} value={res}>
                            {res}
                          </option>
                        ))}
                      </Select>
                    </div>
                  </div>

                  {/* Row 2: Actor, Actor role, Resource ID, Sort order, Reset filters */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 items-end">
                    <div className="lg:col-span-3">
                      <label
                        htmlFor="audit-filter-actor"
                        className="block text-[11px] font-medium text-slate-600 mb-1"
                      >
                        Actor
                      </label>
                      {canReadUsers && !usersDirectoryError ? (
                        <Select
                          ref={(el) => {
                            actorFilterRef.current = el;
                          }}
                          id="audit-filter-actor"
                          value={actorIdFilter}
                          onChange={(e) => updateFilter(setActorIdFilter)(e.target.value)}
                          className="h-9 w-full rounded-lg px-2.5 py-1 text-xs"
                        >
                          <option value="">All actors</option>
                          {hasUnknownSelectedActor && (
                            <option value={trimmedActorId}>{trimmedActorId}</option>
                          )}
                          {actorSelectOptions.map((user) => (
                            <option key={user.id} value={user.id}>
                              {user.username} ({user.id})
                            </option>
                          ))}
                        </Select>
                      ) : (
                        <>
                          <TextInput
                            ref={(el) => {
                              actorFilterRef.current = el;
                            }}
                            id="audit-filter-actor"
                            type="text"
                            placeholder="Actor UUID"
                            value={actorIdFilter}
                            onChange={(e) => updateFilter(setActorIdFilter)(e.target.value)}
                            invalid={actorIdInvalid}
                            aria-describedby={
                              [
                                actorIdInvalid ? 'audit-filter-actor-error' : undefined,
                                usersDirectoryError ? 'audit-directory-filter-error' : undefined,
                              ]
                                .filter(Boolean)
                                .join(' ') || undefined
                            }
                            className="h-9 w-full rounded-lg px-2.5 py-1 text-xs font-mono"
                          />
                          <FieldError
                            id="audit-filter-actor-error"
                            error={
                              actorIdInvalid
                                ? 'Enter a valid actor UUID (8-4-4-4-12 hex format).'
                                : null
                            }
                          />
                        </>
                      )}
                    </div>
                    <div className="lg:col-span-3">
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
                        className="h-9 w-full rounded-lg px-2.5 py-1 text-xs"
                      >
                        <option value="">All roles</option>
                        {actorRoleOptions.map((role) => (
                          <option key={role} value={role}>
                            {formatRoleLabel(role)}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <div className="lg:col-span-3">
                      <label
                        htmlFor="audit-filter-resource-id"
                        className="block text-[11px] font-medium text-slate-600 mb-1"
                      >
                        Resource ID
                      </label>
                      <TextInput
                        id="audit-filter-resource-id"
                        type="text"
                        placeholder="Exact resource ID"
                        value={resourceIdFilter}
                        onChange={(e) => updateFilter(setResourceIdFilter)(e.target.value)}
                        className="h-9 w-full rounded-lg px-2.5 py-1 text-xs font-mono"
                      />
                    </div>
                    <div className="lg:col-span-2">
                      <label
                        htmlFor="audit-filter-sort-order"
                        className="block text-[11px] font-medium text-slate-600 mb-1"
                      >
                        Sort order
                      </label>
                      <Select
                        id="audit-filter-sort-order"
                        value={sortOrder}
                        onChange={(e) => handleSortOrderChange(e.target.value as AuditSortOrder)}
                        className="h-9 w-full rounded-lg px-2.5 py-1 text-xs"
                      >
                        <option value="desc">Newest first</option>
                        <option value="asc">Oldest first</option>
                      </Select>
                    </div>
                    <div className="lg:col-span-1 flex justify-end pb-1.5">
                      <button
                        type="button"
                        onClick={resetAuditFilters}
                        disabled={!hasActiveFilters && auditOffset === 0 && sortOrder === 'desc'}
                        className="text-xs font-medium text-slate-600 hover:text-indigo-700 hover:underline disabled:opacity-50 whitespace-nowrap"
                      >
                        Reset filters
                      </button>
                    </div>
                  </div>

                  {directoryFilterErrorMessage && (
                    <div
                      id="audit-directory-filter-error"
                      role="alert"
                      data-testid="audit-directory-filter-error"
                      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2"
                    >
                      <div className="flex items-center gap-2 text-xs text-rose-800 min-w-0">
                        <AlertCircle
                          className="h-4 w-4 shrink-0 text-rose-600"
                          aria-hidden="true"
                        />
                        <span>{directoryFilterErrorMessage}</span>
                      </div>
                      <OutlinedButton
                        tone="danger"
                        aria-disabled={isRetryingDirectoryFilters || undefined}
                        aria-busy={isRetryingDirectoryFilters || undefined}
                        onClick={handleRetryDirectoryFilters}
                        className="rounded-md px-2.5 py-1 text-xs font-medium shrink-0 transition-colors"
                      >
                        {isRetryingDirectoryFilters ? 'Retrying…' : 'Retry'}
                      </OutlinedButton>
                    </div>
                  )}
                </div>

                <FieldError
                  id="audit-filter-date-range-error"
                  error={dateRangeInvalid ? 'Start date must be on or before end date.' : null}
                  className="mt-3"
                />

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
                          . Client-side ML-DSA-65 verification covers only the visible filtered
                          entries; use <strong>Server verify</strong> to check the full audit chain.
                        </>
                      ) : (
                        <>
                          Viewing page <strong>{currentPage}</strong> of{' '}
                          <strong>{totalPages}</strong> (entries {rangeStart}–{rangeEnd} of{' '}
                          {totalEntries}). Client-side verification checks only the currently loaded
                          page; use <strong>Server verify</strong> to verify the complete audit
                          chain.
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
                  onDismiss={() => {
                    setClientVerifyResult(null);
                    setClientVerifyError(null);
                  }}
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
                  onDismiss={() => {
                    serverVerify.reset();
                  }}
                  testId="server-verify-status"
                  alertTestId="server-verify-alert"
                  className="mt-4"
                />
              </div>

              <div
                className={
                  selectedEntry ? 'grid grid-cols-1 lg:grid-cols-12 gap-4 items-start' : ''
                }
              >
                <div className={selectedEntry ? 'lg:col-span-7 min-w-0' : ''}>
                  <AsyncSection
                    isLoading={auditQuery.isLoading}
                    error={auditQuery.error}
                    isEmpty={!dateRangeInvalid && !actorIdInvalid && entries.length === 0}
                    onRetry={() => void auditQuery.refetch()}
                    isRetrying={auditQuery.isFetching}
                    loadingLabel="Loading audit log…"
                    loadingVariant="table"
                    loadingCount={6}
                    errorTitle="Unable to load audit log."
                    errorFallback="Could not load audit log."
                    empty={
                      hasActiveFilters ? (
                        <EmptyState
                          icon={Search}
                          title="No audit entries match the current filters"
                          description="Adjust the date range, action, resource, actor, or role filters, or reset filters to view all signed audit events."
                          action={{
                            label: 'Reset filters',
                            onClick: resetAuditFilters,
                          }}
                        />
                      ) : (
                        <EmptyState
                          icon={ShieldCheck}
                          title="No audit entries recorded yet"
                          description="Signed governance, authentication, and key rotation events will appear here."
                          action={
                            auditOffset > 0
                              ? {
                                  label: 'Return to first page',
                                  onClick: () => {
                                    goToAuditOffset(0);
                                    restoreFocusOrFallback(actionFilterRef);
                                  },
                                }
                              : undefined
                          }
                        />
                      )
                    }
                  >
                    {!dateRangeInvalid && !actorIdInvalid && (
                      <div className="space-y-3">
                        <AuditEntriesList
                          entries={entries}
                          usersById={usersById}
                          verifiedBySeq={clientVerifyResult?.bySeq}
                          selectedEntryId={selectedEntry?.id ?? null}
                          onSelectEntry={handleSelectEntry}
                          bannersContainerRef={auditBannersContainerRef}
                          layoutSyncKey={[
                            dateRangeInvalid,
                            actorIdInvalid,
                            usersDirectoryError,
                            rolesDirectoryError,
                            Boolean(exportError),
                            Boolean(exportTruncatedNotice),
                            isScopedClientVerify,
                            Boolean(clientVerifyError),
                            Boolean(clientVerifyResult),
                            Boolean(serverVerify.error),
                            Boolean(serverVerify.data),
                            Boolean(selectedEntry),
                            entries.length,
                          ].join('|')}
                        />

                        {isPartialPage && (
                          <nav
                            aria-label="Audit log pagination"
                            className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-3 text-xs text-slate-600"
                          >
                            <span>
                              Page <strong>{currentPage}</strong> of <strong>{totalPages}</strong> ·
                              Showing {sortOrder === 'desc' ? 'newest' : 'oldest'} {rangeStart}–
                              {rangeEnd} of {totalEntries} entries
                            </span>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <OutlinedButton
                                disabled={effectiveOffset === 0}
                                onClick={() => goToAuditOffset(0)}
                                className="min-h-9 rounded-full px-3 py-1 font-semibold"
                              >
                                {sortOrder === 'desc' ? 'Newest' : 'Oldest'}
                              </OutlinedButton>
                              <OutlinedButton
                                disabled={effectiveOffset === 0}
                                onClick={() => goToAuditOffset(effectiveOffset - effectiveLimit)}
                                className="min-h-9 rounded-full px-3 py-1 font-semibold"
                              >
                                {sortOrder === 'desc' ? 'Newer' : 'Previous'}
                              </OutlinedButton>
                              <OutlinedButton
                                disabled={!hasMore}
                                onClick={() => goToAuditOffset(effectiveOffset + effectiveLimit)}
                                className="min-h-9 rounded-full px-3 py-1 font-semibold"
                              >
                                {sortOrder === 'desc' ? 'Older' : 'Next'}
                              </OutlinedButton>
                              <OutlinedButton
                                disabled={!hasMore}
                                onClick={() => goToAuditOffset(lastPageOffset)}
                                className="min-h-9 rounded-full px-3 py-1 font-semibold"
                              >
                                {sortOrder === 'desc' ? 'Oldest' : 'Newest'}
                              </OutlinedButton>
                            </div>
                          </nav>
                        )}
                      </div>
                    )}
                  </AsyncSection>
                </div>

                {selectedEntry && (
                  <div
                    data-testid="audit-detail-drawer-sticky-wrapper"
                    className="lg:col-span-5 lg:sticky lg:top-[calc(var(--app-header-offset,5rem)+1rem)]"
                  >
                    <AuditEventDetailDrawer
                      key={selectedEntry.id}
                      entry={selectedEntry}
                      actorUsername={
                        selectedEntry.actor_id
                          ? (usersById.get(selectedEntry.actor_id)?.username ?? null)
                          : null
                      }
                      onClose={handleCloseDetailDrawer}
                      onFilterByActor={handleFilterByActor}
                      onFilterByResource={handleFilterByResource}
                    />
                  </div>
                )}
              </div>
            </section>
          );
        }}
      />
    </div>
  );
}

const AUDIT_VIRTUALIZE_THRESHOLD = 40;

const AuditEntriesList = memo(function AuditEntriesList({
  entries,
  usersById,
  verifiedBySeq,
  selectedEntryId,
  onSelectEntry,
  bannersContainerRef,
  layoutSyncKey,
}: {
  entries: readonly AuditEntry[];
  usersById: ReadonlyMap<string, Pick<UserProfile, 'id' | 'username' | 'display_name' | 'roles'>>;
  verifiedBySeq: ReadonlyMap<number, boolean> | undefined;
  selectedEntryId: string | null;
  onSelectEntry: (entry: AuditEntry, trigger: HTMLButtonElement) => void;
  bannersContainerRef: RefObject<HTMLDivElement | null>;
  layoutSyncKey: string;
}) {
  if (entries.length > AUDIT_VIRTUALIZE_THRESHOLD) {
    return (
      <VirtualizedAuditEntriesList
        entries={entries}
        usersById={usersById}
        verifiedBySeq={verifiedBySeq}
        selectedEntryId={selectedEntryId}
        onSelectEntry={onSelectEntry}
        bannersContainerRef={bannersContainerRef}
        layoutSyncKey={layoutSyncKey}
      />
    );
  }

  return (
    <div className="space-y-2">
      {entries.map((entry) => (
        <AuditEntryRow
          key={entry.id}
          entry={entry}
          actorUsername={entry.actor_id ? (usersById.get(entry.actor_id)?.username ?? null) : null}
          verifiedLocally={verifiedBySeq?.get(entry.seq)}
          selected={selectedEntryId === entry.id}
          onSelect={onSelectEntry}
        />
      ))}
    </div>
  );
});

const VirtualizedAuditEntriesList = memo(function VirtualizedAuditEntriesList({
  entries,
  usersById,
  verifiedBySeq,
  selectedEntryId,
  onSelectEntry,
  bannersContainerRef,
  layoutSyncKey,
}: {
  entries: readonly AuditEntry[];
  usersById: ReadonlyMap<string, Pick<UserProfile, 'id' | 'username' | 'display_name' | 'roles'>>;
  verifiedBySeq: ReadonlyMap<number, boolean> | undefined;
  selectedEntryId: string | null;
  onSelectEntry: (entry: AuditEntry, trigger: HTMLButtonElement) => void;
  bannersContainerRef: RefObject<HTMLDivElement | null>;
  layoutSyncKey: string;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastWidthRef = useRef<number | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);

  const virtualizer = useWindowVirtualizer({
    count: entries.length,
    estimateSize: () => 56,
    overscan: 6,
    gap: 8,
    scrollMargin,
  });

  const hasSelectedEntry = selectedEntryId !== null;
  const previousHasSelectedEntryRef = useRef(hasSelectedEntry);

  const syncListGeometry = useCallback(
    (forceMeasure = false) => {
      const node = listRef.current;
      if (!node) return;

      const nextMargin = measureDocumentOffsetTop(node);
      setScrollMargin((prev) => (prev === nextMargin ? prev : nextMargin));

      const nextWidth = node.getBoundingClientRect().width || node.offsetWidth;
      const widthChanged = lastWidthRef.current !== null && lastWidthRef.current !== nextWidth;
      lastWidthRef.current = nextWidth;

      if (forceMeasure || widthChanged) {
        virtualizer.measure();
      }
    },
    [virtualizer],
  );

  useLayoutEffect(() => {
    const selectionLayoutToggled = previousHasSelectedEntryRef.current !== hasSelectedEntry;
    previousHasSelectedEntryRef.current = hasSelectedEntry;
    syncListGeometry(selectionLayoutToggled);
  }, [hasSelectedEntry, layoutSyncKey, syncListGeometry]);

  useLayoutEffect(() => {
    const node = listRef.current;
    if (!node) return;

    const handleResize = () => {
      syncListGeometry(true);
    };

    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            syncListGeometry(false);
          })
        : null;

    observer?.observe(node);
    const bannersNode = bannersContainerRef.current;
    if (bannersNode) {
      observer?.observe(bannersNode);
    }

    window.addEventListener('resize', handleResize);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', handleResize);
    };
  }, [bannersContainerRef, syncListGeometry]);

  const virtualItems = virtualizer.getVirtualItems();

  return (
    <div
      ref={listRef}
      data-testid="virtualized-audit-entries-list"
      data-scroll-margin={scrollMargin}
      style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative' }}
    >
      {virtualItems.map((virtualRow) => {
        const entry = entries[virtualRow.index]!;
        return (
          <div
            key={entry.id}
            data-index={virtualRow.index}
            ref={virtualizer.measureElement}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              transform: `translateY(${virtualRow.start - virtualizer.options.scrollMargin}px)`,
            }}
          >
            <AuditEntryRow
              entry={entry}
              actorUsername={
                entry.actor_id ? (usersById.get(entry.actor_id)?.username ?? null) : null
              }
              verifiedLocally={verifiedBySeq?.get(entry.seq)}
              selected={selectedEntryId === entry.id}
              onSelect={onSelectEntry}
            />
          </div>
        );
      })}
    </div>
  );
});

const AuditEntryRow = memo(function AuditEntryRow({
  entry,
  actorUsername,
  verifiedLocally,
  selected,
  onSelect,
}: {
  entry: AuditEntry;
  actorUsername: string | null;
  verifiedLocally: boolean | undefined;
  selected: boolean;
  onSelect: (entry: AuditEntry, trigger: HTMLButtonElement) => void;
}) {
  const justification = useMemo(() => extractJustification(entry.metadata), [entry.metadata]);

  return (
    <article
      style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 52px' }}
      className={`rounded-xl border overflow-hidden transition-colors ${
        selected
          ? 'border-indigo-500 bg-indigo-50/40 ring-1 ring-indigo-200'
          : 'border-slate-200 bg-white hover:border-slate-300'
      }`}
    >
      <button
        type="button"
        aria-pressed={selected}
        onClick={(e) => onSelect(entry, e.currentTarget)}
        className={`group w-full px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-left transition-colors focus:outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-indigo-600 ${
          selected ? '' : 'hover:bg-slate-50/60'
        }`}
      >
        <div className="flex flex-wrap items-center gap-2 min-w-[min(100%,14rem)] flex-1">
          <span
            className={`font-mono text-[11px] font-semibold ${
              selected ? 'text-indigo-700' : 'text-slate-500'
            }`}
          >
            #{entry.seq}
          </span>
          <span
            className={`font-mono font-semibold max-w-full break-all sm:break-normal ${
              selected ? 'text-indigo-900' : 'text-slate-900'
            }`}
          >
            {entry.action}
          </span>
          <span className="rounded-full bg-slate-100 border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-700">
            {formatRoleLabel(entry.actor_role)}
          </span>
          {entry.actor_id && (
            <span className="inline-flex items-center gap-1 text-slate-600 min-w-0">
              <span aria-hidden="true" className="text-slate-500">
                ·
              </span>
              <span>actor:</span>
              <span
                className="font-mono text-slate-800 truncate max-w-[180px]"
                title={entry.actor_id}
              >
                {formatActorLabel(entry.actor_id, actorUsername)}
              </span>
            </span>
          )}
          {justification && (
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <span aria-hidden="true" className="text-slate-500">
                ·
              </span>
              <span className="text-slate-600 truncate max-w-[360px]" title={justification}>
                {justification}
              </span>
            </span>
          )}
        </div>

        <div className="shrink-0 flex items-center gap-2.5">
          {verifiedLocally === true ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-900">
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              ML-DSA-65 valid
            </span>
          ) : verifiedLocally === false ? (
            <span className="rounded-full bg-rose-100 px-2.5 py-0.5 text-[11px] font-semibold text-rose-900">
              Signature invalid
            </span>
          ) : (
            <span className="rounded-full bg-slate-100 border border-slate-200 px-2.5 py-0.5 text-[11px] font-medium text-slate-700">
              {entry.pqc_algorithm ?? 'SHA-256 only'}
            </span>
          )}
          <ChevronRight
            className={`h-4 w-4 transition-transform ${
              selected
                ? 'text-indigo-600 translate-x-0.5'
                : 'text-slate-400 group-hover:text-slate-600'
            }`}
            aria-hidden="true"
          />
        </div>
      </button>
    </article>
  );
});

function AuditEventDetailDrawer({
  entry,
  actorUsername,
  onClose,
  onFilterByActor,
  onFilterByResource,
}: {
  entry: AuditEntry;
  actorUsername: string | null;
  onClose: () => void;
  onFilterByActor: (actorId: string) => void;
  onFilterByResource: (resourceKind: string, resourceId: string) => void;
}) {
  const announce = useLiveAnnounce();
  const drawerRef = useRef<HTMLElement>(null);
  const [copyError, setCopyError] = useState<string | null>(null);

  const formatFieldLabel = (field: 'json' | 'actor_id' | 'resource_id' | undefined) =>
    field === 'json' ? 'Audit event JSON' : field === 'actor_id' ? 'Actor ID' : 'Resource ID';

  const { copiedKey: copiedField, copy: copyField } = useCopyFeedback<
    'json' | 'actor_id' | 'resource_id'
  >({
    resetMs: 2000,
    onSuccess: (_value, field) => {
      setCopyError(null);
      announce(`${formatFieldLabel(field)} copied to clipboard.`);
    },
    onError: (_error, field) => {
      const failureMsg = `Clipboard unavailable. Select and copy the ${formatFieldLabel(field).toLowerCase()} manually from the details below.`;
      setCopyError(failureMsg);
      announce(failureMsg);
    },
  });

  useEffect(() => {
    drawerRef.current?.focus();
  }, [entry.id]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const copyText = (field: 'json' | 'actor_id' | 'resource_id', value: string) =>
    copyField(value, field);

  const hasMetadata =
    entry.metadata !== null &&
    entry.metadata !== undefined &&
    typeof entry.metadata === 'object' &&
    Object.keys(entry.metadata).length > 0;
  const formattedMetadata = useMemo(
    () => (hasMetadata ? JSON.stringify(entry.metadata, null, 2) : null),
    [entry.metadata, hasMetadata],
  );
  const fullEntryJson = useMemo(() => JSON.stringify(entry, null, 2), [entry]);

  return (
    <aside
      ref={drawerRef}
      tabIndex={-1}
      aria-labelledby="audit-detail-drawer-title"
      data-testid="audit-event-detail-drawer"
      className="flex flex-col lg:max-h-[calc(100dvh-var(--app-header-offset,5rem)-2rem)] rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden focus-ring-visible"
    >
      {/* Drawer Header */}
      <div className="shrink-0 sticky top-0 z-10 flex items-center justify-between gap-2 px-4 py-3 border-b border-slate-200 bg-slate-50/70">
        <h3 id="audit-detail-drawer-title" className="text-sm font-bold text-slate-900">
          Audit Event Details
        </h3>
        <div className="flex items-center gap-2">
          <OutlinedButton
            onClick={() => void copyText('json', fullEntryJson)}
            className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium"
          >
            {copiedField === 'json' ? (
              <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5 text-slate-600" aria-hidden="true" />
            )}
            {copiedField === 'json' ? 'Copied JSON' : 'Copy JSON'}
          </OutlinedButton>
          <button
            type="button"
            aria-label="Close audit event details"
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900 transition-colors"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Drawer Body */}
      <ScrollableRegion
        axis="y"
        ariaLabel="Audit event details body"
        className="min-h-0 flex-1 p-4 space-y-4 text-xs"
      >
        {copyError && (
          <div
            role="alert"
            className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950 flex items-start gap-2"
          >
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-700" aria-hidden="true" />
            <span>{copyError}</span>
          </div>
        )}
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono font-bold text-slate-900">
              #{entry.seq} · {entry.action}
            </span>
            <span className="text-[11px] text-slate-500">{formatTimestamp(entry.occurred_at)}</span>
          </div>

          <dl className="space-y-2">
            <div className="flex items-start justify-between gap-3">
              <dt className="text-slate-500 shrink-0">Actor</dt>
              <dd className="text-right font-medium text-slate-900 min-w-0">
                {entry.actor_id ? (
                  <>
                    {actorUsername && <div>{actorUsername}</div>}
                    <div className="inline-flex items-center justify-end gap-1 font-mono text-[11px] text-slate-600 break-all">
                      <span>{entry.actor_id}</span>
                      <button
                        type="button"
                        aria-label="Copy actor ID"
                        onClick={() => void copyText('actor_id', entry.actor_id!)}
                        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                      >
                        {copiedField === 'actor_id' ? (
                          <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  </>
                ) : (
                  <span className="text-slate-600">System (no actor UUID)</span>
                )}
              </dd>
            </div>

            <div className="flex items-center justify-between gap-3">
              <dt className="text-slate-500 shrink-0">Actor role</dt>
              <dd className="font-medium text-slate-900">{formatRoleLabel(entry.actor_role)}</dd>
            </div>

            <div className="flex items-center justify-between gap-3">
              <dt className="text-slate-500 shrink-0">Resource kind</dt>
              <dd className="font-mono text-[11px] text-slate-800">{entry.resource_kind}</dd>
            </div>

            <div className="flex items-start justify-between gap-3">
              <dt className="text-slate-500 shrink-0">Resource ID</dt>
              <dd className="inline-flex items-center justify-end gap-1 font-mono text-[11px] font-medium text-slate-900 break-all text-right min-w-0">
                <span>{entry.resource_id}</span>
                <button
                  type="button"
                  aria-label="Copy resource ID"
                  onClick={() => void copyText('resource_id', entry.resource_id)}
                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                >
                  {copiedField === 'resource_id' ? (
                    <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                </button>
              </dd>
            </div>

            <div className="flex items-start justify-between gap-3">
              <dt className="text-slate-500 shrink-0">Event ID</dt>
              <dd className="font-mono text-[11px] text-slate-600 break-all text-right">
                {entry.id}
              </dd>
            </div>
          </dl>

          {/* Quick Filter Actions */}
          <div className="flex flex-wrap items-center gap-3 pt-1">
            {entry.actor_id && (
              <button
                type="button"
                onClick={() => onFilterByActor(entry.actor_id!)}
                className="text-xs font-medium text-emerald-800 hover:text-emerald-950 hover:underline"
              >
                Filter by actor
              </button>
            )}
            {entry.actor_id && (
              <span aria-hidden="true" className="text-slate-300">
                ·
              </span>
            )}
            <button
              type="button"
              onClick={() => onFilterByResource(entry.resource_kind, entry.resource_id)}
              className="text-xs font-medium text-emerald-800 hover:text-emerald-950 hover:underline"
            >
              Filter by resource
            </button>
          </div>
        </div>

        {/* Cryptographic Verification Block */}
        <div className="border-t border-slate-200 pt-3.5 space-y-2">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Cryptographic Verification
          </h4>
          <div>
            <span className="block text-[11px] text-slate-500">SHA-256 entry hash</span>
            <code className="block mt-0.5 font-mono text-[11px] text-slate-800 break-all bg-slate-50 border border-slate-200 rounded px-2 py-1">
              {entry.entry_hash}
            </code>
          </div>
          <div>
            <span className="block text-[11px] text-slate-500">Previous chain hash</span>
            <code className="block mt-0.5 font-mono text-[11px] text-slate-700 break-all bg-slate-50 border border-slate-200 rounded px-2 py-1">
              {entry.prev_hash}
            </code>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-slate-500">Signing key</span>
            <span className="font-mono text-[11px] font-medium text-emerald-800">
              {entry.pqc_key_id ?? 'Unsigned'} ({entry.pqc_algorithm ?? 'SHA-256 only'})
            </span>
          </div>
        </div>

        {/* Event Metadata JSON Block */}
        <div className="border-t border-slate-200 pt-3.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-2">
            Event Metadata
          </h4>
          {formattedMetadata ? (
            <ScrollableRegion
              axis="x"
              ariaLabel="Audit event metadata JSON"
              className="bg-slate-50 border border-slate-200 rounded-lg p-3"
            >
              <pre
                data-testid="audit-event-metadata-json"
                className="font-mono text-[11px] text-slate-800 leading-relaxed"
              >
                {formattedMetadata}
              </pre>
            </ScrollableRegion>
          ) : (
            <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
              No event metadata recorded.
            </p>
          )}
        </div>
      </ScrollableRegion>
    </aside>
  );
}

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
