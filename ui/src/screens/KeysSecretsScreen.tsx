import { useCallback, useEffect, useMemo, useRef, useState, type SubmitEvent } from 'react';
import {
  ArrowUpRight,
  Check,
  Copy,
  Info,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ShieldExclamationPoint,
  Trash,
  TriangleExclamationPoint,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import { useDeleteKey, useKeyMetadata, useKeys, useRotateKey } from '../api/hooks';
import type { SecretRef, SecretStorageBackend, SecretUsageRef } from '../api/types';
import { AsyncSection } from '../components/AsyncSection';
import { CreateSecretDialog } from '../components/CreateSecretDialog';
import { DetailPopover } from '../components/DetailPopover';
import { EditSecretDialog } from '../components/EditSecretDialog';
import { EmptyState } from '../components/EmptyState';
import {
  ActionButton,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  Select,
  TextInput,
  focusFieldById,
  Heading,
} from '../components/FormControls';
import { KekMetadataStatus } from '../components/KekMetadataStatus';
import { LiveStatusRegion, type LiveStatusTone } from '../components/LiveStatusRegion';
import { ModalDialog } from '../components/ModalDialog';
import { PermissionNotice } from '../components/PermissionNotice';
import { PqcKeyManagementPanel } from '../components/PqcKeyManagementPanel';
import { ScrollableRegion } from '../components/ScrollableRegion';
import { Tabs, type TabItem } from '../components/Tabs';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import type { RegisterDirtyGuard, RequestNavigation } from '../lib/dirtyGuard';
import { formatTimestamp } from '../lib/format';
import {
  isModifiedClick,
  serializeRoute,
  type AppRoute,
  type KeysTab,
  type KeysUnusedParam,
} from '../lib/router';
import {
  ALL_SECRET_BACKENDS,
  CREATABLE_SECRET_PURPOSES,
  formatSecretBackendLabel,
  formatSecretPurposeLabel,
  formatSecretUpdatedStatusMessage,
  formatUsageChipLabel,
  getSecretBackendBadgeClass,
  getSecretDeleteWarningCopy,
  getSecretPurposeBadgeClass,
  isExternalStorageBackend,
  truncateExternalRef,
  type SecretPurposeValue,
} from '../lib/secretMetadata';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';

const KEYS_FILTER_ANNOUNCE_DEBOUNCE_MS = 300;

const KNOWN_SECRET_PURPOSES: readonly SecretPurposeValue[] = CREATABLE_SECRET_PURPOSES.map(
  (purpose) => purpose.value,
);

function usageTargetRoute(usage: SecretUsageRef): { route: AppRoute; screenLabel: string } | null {
  switch (usage.resource_kind) {
    case 'connection':
      return {
        route: { screen: 'connections', params: { connectionId: usage.resource_id } },
        screenLabel: 'Connections',
      };
    case 'sink':
      return {
        route: { screen: 'connections', params: { sinkId: usage.resource_id } },
        screenLabel: 'Connections & Sinks',
      };
    case 'policy':
      return {
        route: { screen: 'policies', params: { policyId: usage.resource_id } },
        screenLabel: 'Policy Editor',
      };
    case 'notification_channel':
    case 'smtp_settings':
      return {
        route: { screen: 'alerts', params: {} },
        screenLabel: 'Alerts & Webhooks',
      };
    case 'probe_job':
    default:
      return null;
  }
}

interface UsageChipProps {
  usage: SecretUsageRef;
  onNavigate?: (route: AppRoute) => boolean | void;
  onBeforeNavigate?: () => void;
}

function UsageChip({ usage, onNavigate, onBeforeNavigate }: UsageChipProps) {
  const label = formatUsageChipLabel(usage);
  const target = usageTargetRoute(usage);

  if (target && onNavigate) {
    return (
      <a
        href={serializeRoute(target.route)}
        aria-label={`Open ${label} in ${target.screenLabel}`}
        onClick={(event) => {
          if (isModifiedClick(event)) return;
          event.preventDefault();
          onBeforeNavigate?.();
          onNavigate(target.route);
        }}
        className="inline-flex items-center gap-1 rounded-full border border-indigo-300 bg-white px-2.5 py-0.5 text-[11px] font-medium text-indigo-800 hover:bg-indigo-50 focus:outline-hidden focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-indigo-700 whitespace-nowrap transition-colors"
      >
        <span>{label}</span>
        <ArrowUpRight className="h-3 w-3 shrink-0" aria-hidden="true" />
      </a>
    );
  }

  if (usage.resource_kind === 'probe_job') {
    return (
      <DetailPopover
        heading="Connection probe job"
        content="Transient connection test job — no dedicated screen"
        ariaLabel={`Details for ${label}`}
        triggerClassName="inline-flex items-center rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-200/70 whitespace-nowrap cursor-pointer"
      >
        {label}
      </DetailPopover>
    );
  }

  return (
    <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-700 whitespace-nowrap">
      {label}
    </span>
  );
}

interface KeysFilterParamsPatch {
  secretId?: string | null;
  purpose?: string | null;
  unused?: KeysUnusedParam | null;
}

type ActiveSecretModal =
  | { kind: 'edit'; secretId: string; fallbackName: string }
  | { kind: 'rotate'; secretId: string; fallbackName: string }
  | { kind: 'delete'; secretId: string; fallbackName: string };

export interface KeysSecretsScreenProps {
  selectedTab?: KeysTab | null;
  onSelectTab?: (tab: KeysTab) => void;
  selectedSecretId?: string | null;
  onSelectSecret?: (secretId: string | null) => void;
  selectedPurpose?: string | null;
  selectedUnused?: boolean;
  onUpdateFilterParams?: (params: KeysFilterParamsPatch) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
  onNavigate?: (route: AppRoute) => boolean | void;
}

function truncateSecretId(id: string): string {
  return id.length > 13 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

export function KeysSecretsScreen({
  selectedTab: routeTab = null,
  onSelectTab,
  selectedSecretId = null,
  onSelectSecret,
  selectedPurpose = null,
  selectedUnused = false,
  onUpdateFilterParams,
  onRegisterDirtyGuard,
  onRequestNavigation,
  onNavigate,
}: KeysSecretsScreenProps = {}) {
  const { hasPermission } = useSession();
  const announce = useLiveAnnounce();
  const canReadKeys = hasPermission('keys:read');
  const canManageKeys = hasPermission('keys:manage');
  const canViewPqcKeys = canReadKeys || canManageKeys || hasPermission('audit:read');

  const availableTabs = useMemo<TabItem<KeysTab>[]>(() => {
    const tabs: TabItem<KeysTab>[] = [];
    if (canReadKeys) {
      tabs.push({ id: 'secrets', label: 'Secrets & Tokenization' });
    }
    if (canViewPqcKeys) {
      tabs.push({ id: 'pqc', label: 'Post-Quantum Keys' });
    }
    return tabs;
  }, [canReadKeys, canViewPqcKeys]);

  const defaultTab: KeysTab = !canReadKeys && canViewPqcKeys ? 'pqc' : 'secrets';
  const [localTab, setLocalTab] = useState<KeysTab | null>(routeTab);
  const inferredTab: KeysTab | null = selectedSecretId ? 'secrets' : null;
  const requestedTab = onSelectTab ? (routeTab ?? inferredTab) : (localTab ?? inferredTab);
  const activeTab: KeysTab =
    requestedTab && availableTabs.some((t) => t.id === requestedTab) ? requestedTab : defaultTab;

  const handleSelectTab = (nextTab: KeysTab) => {
    if (nextTab === activeTab) return;
    const apply = () => {
      if (onSelectTab) {
        onSelectTab(nextTab);
      } else {
        setLocalTab(nextTab);
      }
    };
    if (onRequestNavigation) {
      onRequestNavigation(apply);
    } else {
      apply();
    }
  };

  const keysQuery = useKeys(canReadKeys);
  const rotateKey = useRotateKey();
  const deleteKey = useDeleteKey();

  const [searchQuery, setSearchQuery] = useState('');
  const [localPurposeFilter, setLocalPurposeFilter] = useState<string>(selectedPurpose ?? 'all');
  const [backendFilter, setBackendFilter] = useState<'all' | SecretStorageBackend>('all');
  const [localUnusedOnly, setLocalUnusedOnly] = useState<boolean>(selectedUnused);

  const purposeFilter = onUpdateFilterParams ? (selectedPurpose ?? 'all') : localPurposeFilter;
  const unusedOnly = onUpdateFilterParams ? selectedUnused : localUnusedOnly;

  const updatePurposeFilter = useCallback(
    (nextPurpose: string) => {
      if (onUpdateFilterParams) {
        onUpdateFilterParams({
          purpose: nextPurpose !== 'all' ? nextPurpose : null,
        });
      } else {
        setLocalPurposeFilter(nextPurpose);
      }
    },
    [onUpdateFilterParams],
  );

  const toggleUnusedOnly = useCallback(() => {
    const nextUnused = !unusedOnly;
    if (onUpdateFilterParams) {
      onUpdateFilterParams({
        unused: nextUnused ? 'true' : null,
      });
    } else {
      setLocalUnusedOnly(nextUnused);
    }
  }, [onUpdateFilterParams, unusedOnly]);

  const normalizedSearch = searchQuery.trim().toLowerCase();
  const hasActiveFilters =
    normalizedSearch.length > 0 || purposeFilter !== 'all' || backendFilter !== 'all' || unusedOnly;

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const armFilterClearFocus = useDismissFocusRestore({
    isVisible: hasActiveFilters,
    returnFocusRef: searchInputRef,
  });

  const handleClearFilters = useCallback(() => {
    armFilterClearFocus();
    setSearchQuery('');
    setBackendFilter('all');
    if (onUpdateFilterParams) {
      onUpdateFilterParams({
        purpose: null,
        unused: null,
      });
    } else {
      setLocalPurposeFilter('all');
      setLocalUnusedOnly(false);
    }
  }, [armFilterClearFocus, onUpdateFilterParams]);

  const handleClearSelectedSecret = useCallback(() => {
    onSelectSecret?.(null);
    searchInputRef.current?.focus();
  }, [onSelectSecret]);

  const keysData = keysQuery.data;
  const secrets = useMemo(
    () => [...(keysData ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    [keysData],
  );

  const [createOpen, setCreateOpen] = useState(false);
  const [createDefaultPurpose, setCreateDefaultPurpose] =
    useState<SecretPurposeValue>('tokenization');

  const [activeModal, setActiveModal] = useState<ActiveSecretModal | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [rotateKekId, setRotateKekId] = useState('');
  const [rotateKekIdTouched, setRotateKekIdTouched] = useState(false);
  const [rotateReason, setRotateReason] = useState('');
  const [rotateFieldErrors, setRotateFieldErrors] = useState<{
    kekId?: string;
    reason?: string;
  }>({});
  const [rotateError, setRotateError] = useState<string | null>(null);

  const activeModalSecret = useMemo(
    () => (activeModal ? (secrets.find((s) => s.id === activeModal.secretId) ?? null) : null),
    [activeModal, secrets],
  );
  const isEditModalOpen = activeModal?.kind === 'edit';
  const isRotateModalOpen = activeModal?.kind === 'rotate';
  const isDeleteModalOpen = activeModal?.kind === 'delete';
  const editingSecret = isEditModalOpen ? activeModalSecret : null;
  const rotatingSecret = isRotateModalOpen ? activeModalSecret : null;
  const deletingSecret = isDeleteModalOpen ? activeModalSecret : null;

  const rotateKeyMetadata = useKeyMetadata(isRotateModalOpen && rotatingSecret !== null);
  const activeKekId = rotateKeyMetadata.data?.active_kek_id ?? '';
  const displayedRotateKekId = rotateKekIdTouched
    ? rotateKekId
    : activeKekId || rotatingSecret?.kek_id || '';
  const isSameKekRotation = Boolean(
    rotatingSecret && displayedRotateKekId.trim() === rotatingSecret.kek_id,
  );
  const showUseActiveKek = Boolean(activeKekId && displayedRotateKekId.trim() !== activeKekId);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [statusTone, setStatusTone] = useState<LiveStatusTone>('success');
  const [createdSecretBanner, setCreatedSecretBanner] = useState<Pick<
    SecretRef,
    'id' | 'name'
  > | null>(null);
  const keysHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const tableScrollRef = useRef<HTMLDivElement | null>(null);
  const rotateKekInputRef = useRef<HTMLInputElement | null>(null);
  const deleteCancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const deleteRestoreTriggerFocusRef = useRef(true);
  const isMountedRef = useRef(true);
  const copyRequestIdRef = useRef(0);
  const deletingRef = useRef(false);
  const rotatingRef = useRef(false);
  const { copiedValue: copiedSecretId, copy: copySecretValue } = useCopyFeedback({
    allowExecCommandFallback: true,
  });
  const { copiedKey: copiedExternalRefSecretId, copy: copyExternalRefValue } =
    useCopyFeedback<string>({
      allowExecCommandFallback: true,
    });
  const tablePopoverResetKey = `${searchQuery}|${purposeFilter}|${backendFilter}|${String(unusedOnly)}`;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const handleCopySecretId = useCallback(
    async (secret: Pick<SecretRef, 'id' | 'name'>) => {
      const requestId = ++copyRequestIdRef.current;
      const copied = await copySecretValue(secret.id);
      if (!isMountedRef.current || copyRequestIdRef.current !== requestId) {
        return;
      }
      if (copied) {
        setCreatedSecretBanner(null);
        setStatusTone('success');
        setStatusMessage(`Copied secret ID for "${secret.name}" (${secret.id}).`);
        return;
      }
      setStatusTone('error');
      setStatusMessage(
        `Unable to copy secret ID for "${secret.name}" (${secret.id}). Copy it manually or try again.`,
      );
    },
    [copySecretValue],
  );

  const handleCopyExternalRef = useCallback(
    async (secret: Pick<SecretRef, 'id' | 'name' | 'external_ref'>) => {
      if (!secret.external_ref) return;
      const requestId = ++copyRequestIdRef.current;
      const copied = await copyExternalRefValue(secret.external_ref, secret.id);
      if (!isMountedRef.current || copyRequestIdRef.current !== requestId) {
        return;
      }
      if (copied) {
        setCreatedSecretBanner(null);
        setStatusTone('success');
        setStatusMessage(
          `Copied external reference for "${secret.name}" (${secret.external_ref}).`,
        );
        return;
      }
      setStatusTone('error');
      setStatusMessage(
        `Unable to copy external reference for "${secret.name}" (${secret.external_ref}). Copy it manually or try again.`,
      );
    },
    [copyExternalRefValue],
  );

  const closeEditModal = useCallback(() => {
    setActiveModal((prev) => (prev?.kind === 'edit' ? null : prev));
  }, []);

  const openEditModal = (secret: SecretRef) => {
    setActiveModal({ kind: 'edit', secretId: secret.id, fallbackName: secret.name });
  };

  const closeDeleteModal = useCallback(() => {
    setActiveModal((prev) => (prev?.kind === 'delete' ? null : prev));
    setDeleteError(null);
  }, []);

  const openDeleteModal = (secret: SecretRef) => {
    setActiveModal({ kind: 'delete', secretId: secret.id, fallbackName: secret.name });
    setDeleteError(null);
  };

  const handleDeleteConfirm = () => {
    if (!deletingSecret || deleteKey.isPending || deletingRef.current) return;
    const targetSecret = deletingSecret;
    deletingRef.current = true;
    setDeleteError(null);
    deleteKey.mutate(targetSecret.id, {
      onSuccess: () => {
        deleteRestoreTriggerFocusRef.current = false;
        setCreatedSecretBanner(null);
        if (targetSecret.id === selectedSecretId) {
          onSelectSecret?.(null);
        }
        setStatusTone('success');
        setStatusMessage(`Deleted "${targetSecret.name}".`);
        setActiveModal(null);
        keysHeadingRef.current?.focus();
      },
      onError: (err) => setDeleteError(errorMessage(err)),
      onSettled: () => {
        deletingRef.current = false;
      },
    });
  };

  const closeRotateModal = useCallback(() => {
    setActiveModal((prev) => (prev?.kind === 'rotate' ? null : prev));
  }, []);

  const openRotateModal = (secret: SecretRef) => {
    setActiveModal({ kind: 'rotate', secretId: secret.id, fallbackName: secret.name });
    setRotateKekId('');
    setRotateKekIdTouched(false);
    setRotateReason('');
    setRotateFieldErrors({});
    setRotateError(null);
  };

  const handleRotateSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!rotatingSecret || rotateKey.isPending || rotatingRef.current) return;
    const trimmedTargetKekId = displayedRotateKekId.trim();
    const nextFieldErrors: { kekId?: string; reason?: string } = {};
    if (!trimmedTargetKekId) {
      nextFieldErrors.kekId = 'New KEK ID is required.';
    }
    if (!rotateReason.trim()) {
      nextFieldErrors.reason = 'Rotation reason is required.';
    }
    if (nextFieldErrors.kekId || nextFieldErrors.reason) {
      setRotateFieldErrors(nextFieldErrors);
      setRotateError(null);
      focusFieldById(nextFieldErrors.kekId ? 'rotate-kek-id' : 'rotate-reason');
      return;
    }
    rotatingRef.current = true;
    setRotateFieldErrors({});
    setRotateError(null);
    rotateKey.mutate(
      {
        secretId: rotatingSecret.id,
        body: {
          kek_id: trimmedTargetKekId,
          reason: rotateReason.trim(),
        },
      },
      {
        onSuccess: (updated) => {
          setCreatedSecretBanner(null);
          setStatusTone('success');
          setStatusMessage(
            `Rotated "${updated.name}" to v${updated.version} under KEK ${updated.kek_id}.`,
          );
          setActiveModal(null);
        },
        onError: (err) => setRotateError(errorMessage(err)),
        onSettled: () => {
          rotatingRef.current = false;
        },
      },
    );
  };

  const purposeOptions = useMemo(() => {
    const seen = new Set<string>(KNOWN_SECRET_PURPOSES);
    const extras: string[] = [];
    for (const secret of secrets) {
      if (!seen.has(secret.purpose)) {
        seen.add(secret.purpose);
        extras.push(secret.purpose);
      }
    }
    if (purposeFilter !== 'all' && !seen.has(purposeFilter)) {
      seen.add(purposeFilter);
      extras.push(purposeFilter);
    }
    extras.sort((a, b) => formatSecretPurposeLabel(a).localeCompare(formatSecretPurposeLabel(b)));
    return [...KNOWN_SECRET_PURPOSES, ...extras];
  }, [secrets, purposeFilter]);

  const filteredSecrets = useMemo(
    () =>
      secrets.filter((secret) => {
        if (purposeFilter !== 'all' && secret.purpose !== purposeFilter) {
          return false;
        }
        if (unusedOnly && (secret.used_by ?? []).length > 0) {
          return false;
        }
        if (backendFilter !== 'all') {
          const secretBackend = secret.storage_backend ?? 'internal_envelope';
          if (secretBackend !== backendFilter) return false;
        }
        if (normalizedSearch.length > 0) {
          const matches =
            secret.name.toLowerCase().includes(normalizedSearch) ||
            secret.id.toLowerCase().includes(normalizedSearch) ||
            secret.kek_id.toLowerCase().includes(normalizedSearch) ||
            (secret.external_ref?.toLowerCase().includes(normalizedSearch) ?? false) ||
            formatSecretBackendLabel(secret.storage_backend)
              .toLowerCase()
              .includes(normalizedSearch) ||
            secret.purpose.toLowerCase().includes(normalizedSearch) ||
            formatSecretPurposeLabel(secret.purpose).toLowerCase().includes(normalizedSearch);
          if (!matches) return false;
        }
        return true;
      }),
    [secrets, purposeFilter, backendFilter, unusedOnly, normalizedSearch],
  );

  const hasFilteredRef = useRef(false);
  const prevFiltersRef = useRef({ searchQuery, purposeFilter, backendFilter, unusedOnly });

  useEffect(() => {
    const prev = prevFiltersRef.current;
    if (
      prev.searchQuery !== searchQuery ||
      prev.purposeFilter !== purposeFilter ||
      prev.backendFilter !== backendFilter ||
      prev.unusedOnly !== unusedOnly
    ) {
      hasFilteredRef.current = true;
      prevFiltersRef.current = { searchQuery, purposeFilter, backendFilter, unusedOnly };
    }
    if (!hasFilteredRef.current) return;
    const timer = window.setTimeout(() => {
      announce(
        `Showing ${filteredSecrets.length} of ${secrets.length} ${secrets.length === 1 ? 'secret' : 'secrets'}`,
      );
    }, KEYS_FILTER_ANNOUNCE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [
    announce,
    filteredSecrets.length,
    secrets.length,
    searchQuery,
    purposeFilter,
    backendFilter,
    unusedOnly,
  ]);

  const selectedSecret = useMemo(
    () => (selectedSecretId ? (secrets.find((s) => s.id === selectedSecretId) ?? null) : null),
    [secrets, selectedSecretId],
  );
  const isSelectedSecretHidden = Boolean(
    selectedSecret && !filteredSecrets.some((s) => s.id === selectedSecret.id),
  );

  const rowRefs = useRef<Map<string, HTMLTableRowElement>>(new Map());
  const lastScrolledSecretIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!selectedSecretId) {
      lastScrolledSecretIdRef.current = null;
      return;
    }
    if (activeTab !== 'secrets') return;
    if (lastScrolledSecretIdRef.current === selectedSecretId) return;
    const rowEl = rowRefs.current.get(selectedSecretId);
    if (rowEl) {
      lastScrolledSecretIdRef.current = selectedSecretId;
      if (typeof rowEl.scrollIntoView === 'function') {
        rowEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }, [activeTab, selectedSecretId, filteredSecrets]);

  const secretsPanel = (
    <div className="space-y-6">
      {!canReadKeys ? (
        <section
          aria-labelledby="keys-denied-heading"
          className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
        >
          <div className="flex items-start gap-3">
            <ShieldExclamationPoint
              className="h-5 w-5 text-amber-700 shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <div className="space-y-1">
              <Heading level="section" id="keys-denied-heading">
                Key Metadata Access Restricted
              </Heading>
              <p role="note" className="text-sm text-slate-600">
                Inspecting envelope-encrypted key metadata requires the{' '}
                <code className="font-mono text-xs">keys:read</code> permission (Approver or Admin
                role). Plaintext key material is never returned by the API.
              </p>
            </div>
          </div>
        </section>
      ) : (
        <div>
          {!canManageKeys && (
            <PermissionNotice title="Read-only key view" badge="View only" className="mb-6">
              Creating and rotating envelope-encrypted keys requires the Admin role.
            </PermissionNotice>
          )}

          <LiveStatusRegion
            message={statusMessage}
            tone={statusTone}
            testId="keys-status-region"
            className="mb-6"
            returnFocusRef={keysHeadingRef}
            action={
              createdSecretBanner
                ? {
                    label: 'Copy ID',
                    onClick: () => void handleCopySecretId(createdSecretBanner),
                  }
                : undefined
            }
            onDismiss={() => {
              setStatusMessage(null);
              setStatusTone('success');
              setCreatedSecretBanner(null);
            }}
          />

          <section
            aria-labelledby="keys-heading"
            className="rounded-xl border border-slate-200 bg-white shadow-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 sm:px-5 py-3.5 sm:py-4">
              <div className="flex items-center gap-2.5 min-w-0">
                <KeyRound className="h-5 w-5 text-indigo-600 shrink-0" aria-hidden="true" />
                <div className="min-w-0">
                  <Heading
                    level="section"
                    id="keys-heading"
                    ref={keysHeadingRef}
                    tabIndex={-1}
                    className="focus-ring-visible"
                  >
                    Envelope-Encrypted Keys &amp; Secrets
                  </Heading>
                  <p className="text-xs text-slate-500">
                    Metadata references only (ADR 0008). Secret plaintext is never returned or
                    logged.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <ActionButton
                  tone="primary"
                  disabled={!canManageKeys}
                  disabledReason="Creating keys and secrets requires the Admin role."
                  icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                  onClick={() => {
                    setCreateDefaultPurpose('tokenization');
                    setCreateOpen(true);
                  }}
                  className="whitespace-nowrap shrink-0"
                >
                  New Key / Secret
                </ActionButton>
              </div>
            </div>

            <AsyncSection
              isLoading={keysQuery.isLoading}
              error={keysQuery.error}
              isEmpty={secrets.length === 0}
              onRetry={() => void keysQuery.refetch()}
              isRetrying={keysQuery.isFetching}
              loadingLabel="Loading keys…"
              loadingVariant="table"
              loadingCount={5}
              loadingClassName="p-4 sm:p-5"
              errorTitle="Unable to load envelope-encrypted keys."
              errorClassName="p-5"
              empty={
                <EmptyState
                  icon={KeyRound}
                  surface="plain"
                  title="No envelope-encrypted keys or secrets registered yet."
                  description="Create a tokenization key or envelope-encrypted credential to get started. Plaintext key material is never returned or logged."
                  action={{
                    label: 'New Key / Secret',
                    disabled: !canManageKeys,
                    onClick: () => {
                      setCreateDefaultPurpose('tokenization');
                      setCreateOpen(true);
                    },
                  }}
                />
              }
            >
              <div
                role="search"
                aria-label="Filter keys and secrets"
                className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 sm:px-5 py-3"
              >
                <div className="flex flex-wrap items-center gap-2.5 flex-1 min-w-0">
                  <div className="relative w-full sm:w-72">
                    <Search
                      className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500"
                      aria-hidden="true"
                    />
                    <TextInput
                      ref={searchInputRef}
                      type="search"
                      aria-label="Search keys and secrets"
                      placeholder="Search by name, ID, KEK, or external ref…"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      className="w-full rounded-lg py-1.5 pl-9 pr-3 text-sm"
                    />
                  </div>
                  <Select
                    aria-label="Filter by purpose"
                    value={purposeFilter}
                    onChange={(e) => updatePurposeFilter(e.target.value)}
                    className="rounded-lg px-3 py-1.5 text-sm"
                  >
                    <option value="all">All purposes</option>
                    {purposeOptions.map((purpose) => (
                      <option key={purpose} value={purpose}>
                        {formatSecretPurposeLabel(purpose)}
                      </option>
                    ))}
                  </Select>
                  <Select
                    aria-label="Filter by backend"
                    value={backendFilter}
                    onChange={(e) =>
                      setBackendFilter(e.target.value as 'all' | SecretStorageBackend)
                    }
                    className="rounded-lg px-3 py-1.5 text-sm"
                  >
                    <option value="all">All backends</option>
                    {ALL_SECRET_BACKENDS.map((backend) => (
                      <option key={backend.value} value={backend.value}>
                        {backend.label}
                      </option>
                    ))}
                  </Select>
                  <button
                    type="button"
                    aria-pressed={unusedOnly}
                    onClick={toggleUnusedOnly}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-xs font-semibold transition-colors focus:outline-hidden focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-indigo-700 whitespace-nowrap ${
                      unusedOnly
                        ? 'border-indigo-700 bg-indigo-50 text-indigo-900'
                        : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    Unused only
                  </button>
                </div>

                <div className="flex items-center gap-3 shrink-0">
                  <span className="text-xs text-slate-600" data-testid="keys-filter-count">
                    Showing {filteredSecrets.length} of {secrets.length}{' '}
                    {secrets.length === 1 ? 'secret' : 'secrets'}
                  </span>
                  {hasActiveFilters && (
                    <button
                      type="button"
                      onClick={handleClearFilters}
                      className="text-xs font-semibold text-indigo-700 hover:text-indigo-900 hover:underline focus-ring-visible rounded-sm whitespace-nowrap cursor-pointer"
                    >
                      Clear filters
                    </button>
                  )}
                  {selectedSecretId && onSelectSecret && (
                    <button
                      type="button"
                      onClick={handleClearSelectedSecret}
                      className="text-xs font-semibold text-indigo-700 hover:text-indigo-900 hover:underline focus-ring-visible rounded-sm whitespace-nowrap cursor-pointer"
                    >
                      Clear selection
                    </button>
                  )}
                </div>
              </div>

              {isSelectedSecretHidden && selectedSecret && (
                <div className="mx-4 sm:mx-5 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50 px-3.5 py-2 text-xs text-indigo-900">
                  <div className="flex items-center gap-2 min-w-0">
                    <Info className="h-4 w-4 text-indigo-700 shrink-0" aria-hidden="true" />
                    <span>
                      Deep-linked secret{' '}
                      <strong className="font-mono">{selectedSecret.name}</strong> is hidden by
                      active filters.
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <OutlinedButton
                      tone="primary"
                      onClick={handleClearFilters}
                      size="sm"
                      className="whitespace-nowrap"
                    >
                      Show secret
                    </OutlinedButton>
                    {onSelectSecret && (
                      <OutlinedButton
                        tone="neutral"
                        onClick={handleClearSelectedSecret}
                        size="sm"
                        className="whitespace-nowrap"
                      >
                        Clear selection
                      </OutlinedButton>
                    )}
                  </div>
                </div>
              )}

              {filteredSecrets.length === 0 ? (
                <EmptyState
                  icon={KeyRound}
                  surface="plain"
                  title="No keys or secrets match the current filters."
                  description="Adjust your search query, purpose selection, or unused filter to see matching keys."
                  action={{
                    label: 'Clear filters',
                    onClick: handleClearFilters,
                  }}
                />
              ) : (
                <ScrollableRegion ref={tableScrollRef} ariaLabel="Keys and secrets table">
                  <table aria-label="Keys and secrets" className="min-w-full text-left text-xs">
                    <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-200">
                      <tr>
                        <th scope="col" className="px-3 py-2.5">
                          Name
                        </th>
                        <th scope="col" className="px-3 py-2.5">
                          Secret ID
                        </th>
                        <th scope="col" className="px-3 py-2.5">
                          Purpose
                        </th>
                        <th scope="col" className="px-3 py-2.5">
                          Backend
                        </th>
                        <th scope="col" className="px-3 py-2.5">
                          KEK / Ref
                        </th>
                        <th scope="col" className="px-3 py-2.5">
                          Algorithm
                        </th>
                        <th scope="col" className="px-3 py-2.5">
                          Version
                        </th>
                        <th scope="col" className="px-3 py-2.5">
                          Created
                        </th>
                        <th scope="col" className="px-3 py-2.5">
                          Last Rotated
                        </th>
                        <th scope="col" className="px-3 py-2.5">
                          Used By
                        </th>
                        <th scope="col" className="px-3 py-2.5 text-right">
                          Actions
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filteredSecrets.map((secret) => {
                        const usedBy = secret.used_by ?? [];
                        const isSelected = selectedSecretId === secret.id;
                        return (
                          <tr
                            key={secret.id}
                            ref={(el) => {
                              if (el) {
                                rowRefs.current.set(secret.id, el);
                              } else {
                                rowRefs.current.delete(secret.id);
                              }
                            }}
                            data-selected={isSelected ? 'true' : undefined}
                            className={
                              isSelected
                                ? 'border-l-4 border-l-indigo-600 bg-indigo-50/70 hover:bg-indigo-50'
                                : 'hover:bg-slate-50/70'
                            }
                          >
                            <td className="px-3 py-3 font-mono font-semibold text-slate-900">
                              {onSelectSecret ? (
                                <button
                                  type="button"
                                  aria-pressed={isSelected}
                                  onClick={() => onSelectSecret(isSelected ? null : secret.id)}
                                  className="text-left hover:text-indigo-700 focus-ring-visible rounded-sm transition-colors cursor-pointer"
                                >
                                  {secret.name}
                                </button>
                              ) : (
                                secret.name
                              )}
                            </td>
                            <td className="px-3 py-3 whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                <DetailPopover
                                  heading="Secret ID"
                                  content={secret.id}
                                  ariaLabel={`Secret ID for ${secret.name}`}
                                  contentMonospace
                                  scrollContainerRef={tableScrollRef}
                                  resetKey={tablePopoverResetKey}
                                  triggerClassName="inline-flex items-center rounded-xs font-mono text-[11px] text-slate-700 hover:text-slate-900 underline decoration-dotted decoration-slate-400 underline-offset-2 cursor-pointer"
                                >
                                  <code className="font-mono">{truncateSecretId(secret.id)}</code>
                                </DetailPopover>
                                <button
                                  type="button"
                                  onClick={() => void handleCopySecretId(secret)}
                                  aria-label={
                                    copiedSecretId === secret.id
                                      ? `Copied ID for secret ${secret.name}`
                                      : `Copy ID for secret ${secret.name}`
                                  }
                                  className="inline-flex items-center gap-1 rounded-md border border-outline bg-white px-1.5 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                                >
                                  {copiedSecretId === secret.id ? (
                                    <Check
                                      className="h-3 w-3 text-emerald-700"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <Copy className="h-3 w-3 text-slate-500" aria-hidden="true" />
                                  )}
                                  <span>{copiedSecretId === secret.id ? 'Copied' : 'Copy ID'}</span>
                                </button>
                              </div>
                            </td>
                            <td className="px-3 py-3 whitespace-nowrap">
                              <span
                                className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium ${getSecretPurposeBadgeClass(secret.purpose)}`}
                              >
                                {formatSecretPurposeLabel(secret.purpose)}
                              </span>
                            </td>
                            <td className="px-3 py-3 whitespace-nowrap">
                              <span
                                className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium ${getSecretBackendBadgeClass(secret.storage_backend)}`}
                              >
                                {formatSecretBackendLabel(secret.storage_backend)}
                              </span>
                            </td>
                            <td className="px-3 py-3 font-mono text-slate-700 whitespace-nowrap">
                              {isExternalStorageBackend(secret.storage_backend) &&
                              secret.external_ref ? (
                                <div className="inline-flex items-center gap-1.5">
                                  <DetailPopover
                                    heading="External reference"
                                    content={secret.external_ref}
                                    ariaLabel={`External reference for ${secret.name}`}
                                    contentMonospace
                                    scrollContainerRef={tableScrollRef}
                                    resetKey={tablePopoverResetKey}
                                    triggerClassName="inline-flex items-center rounded-xs font-mono text-[11px] text-slate-700 hover:text-slate-900 underline decoration-dotted decoration-slate-400 underline-offset-2 cursor-pointer"
                                  >
                                    <code className="font-mono">
                                      {truncateExternalRef(secret.external_ref)}
                                    </code>
                                  </DetailPopover>
                                  <button
                                    type="button"
                                    onClick={() => void handleCopyExternalRef(secret)}
                                    aria-label={
                                      copiedExternalRefSecretId === secret.id
                                        ? `Copied Ref for secret ${secret.name}`
                                        : `Copy Ref for secret ${secret.name}`
                                    }
                                    className="inline-flex items-center gap-1 rounded-md border border-outline bg-white px-1.5 py-0.5 font-sans text-[11px] font-medium text-slate-700 hover:bg-slate-50 focus-ring-visible"
                                  >
                                    {copiedExternalRefSecretId === secret.id ? (
                                      <Check
                                        className="h-3 w-3 text-emerald-700"
                                        aria-hidden="true"
                                      />
                                    ) : (
                                      <Copy className="h-3 w-3 text-slate-500" aria-hidden="true" />
                                    )}
                                    <span>
                                      {copiedExternalRefSecretId === secret.id
                                        ? 'Copied'
                                        : 'Copy Ref'}
                                    </span>
                                  </button>
                                </div>
                              ) : (
                                secret.kek_id || '—'
                              )}
                            </td>
                            <td className="px-3 py-3 font-mono text-slate-600 whitespace-nowrap">
                              {secret.algorithm}
                            </td>
                            <td className="px-3 py-3 font-mono font-semibold text-slate-800 whitespace-nowrap">
                              v{secret.version}
                            </td>
                            <td className="px-3 py-3 text-slate-600 whitespace-nowrap">
                              {formatTimestamp(secret.created_at)}
                            </td>
                            <td className="px-3 py-3 text-slate-600 whitespace-nowrap">
                              {secret.rotated_at ? formatTimestamp(secret.rotated_at) : '—'}
                            </td>
                            <td className="px-3 py-3">
                              {usedBy.length === 0 ? (
                                <span className="text-slate-400">Unused</span>
                              ) : (
                                <div className="flex flex-wrap gap-1">
                                  {usedBy.map((usage) => (
                                    <UsageChip
                                      key={`${usage.resource_kind}:${usage.resource_id}`}
                                      usage={usage}
                                      onNavigate={onNavigate}
                                    />
                                  ))}
                                </div>
                              )}
                            </td>
                            <td className="px-3 py-3 text-right whitespace-nowrap">
                              <div className="inline-flex items-center justify-end gap-1">
                                <OutlinedButton
                                  disabled={!canManageKeys}
                                  disabledReason="Editing keys and secrets requires the Admin role."
                                  onClick={() => openEditModal(secret)}
                                  aria-label={`Edit secret ${secret.name}`}
                                  size="sm"
                                  className="whitespace-nowrap"
                                >
                                  <Pencil className="h-3 w-3" aria-hidden="true" />
                                  Edit
                                </OutlinedButton>
                                <OutlinedButton
                                  disabled={
                                    !canManageKeys ||
                                    isExternalStorageBackend(secret.storage_backend)
                                  }
                                  disabledReason={
                                    !canManageKeys
                                      ? 'Rotating keys requires the Admin role.'
                                      : 'External secret references are rotated in the external secret store.'
                                  }
                                  onClick={() => openRotateModal(secret)}
                                  aria-label={`Rotate key ${secret.name}`}
                                  size="sm"
                                  className="whitespace-nowrap"
                                >
                                  <RefreshCw className="h-3 w-3" aria-hidden="true" />
                                  Rotate
                                </OutlinedButton>
                                <OutlinedButton
                                  disabled={!canManageKeys}
                                  disabledReason="Deleting keys and secrets requires the Admin role."
                                  onClick={() => openDeleteModal(secret)}
                                  aria-label={`Delete secret ${secret.name}`}
                                  size="sm"
                                  className="border-rose-200! text-rose-700! hover:bg-rose-50! whitespace-nowrap"
                                >
                                  <Trash className="h-3 w-3" aria-hidden="true" />
                                  Delete
                                </OutlinedButton>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </ScrollableRegion>
              )}
            </AsyncSection>
          </section>

          <CreateSecretDialog
            open={createOpen}
            defaultPurpose={createDefaultPurpose}
            title="Create Key or Secret"
            onClose={() => setCreateOpen(false)}
            onCreated={(created) => {
              setCreateOpen(false);
              setCreatedSecretBanner({ id: created.id, name: created.name });
              setStatusTone('success');
              setStatusMessage(
                `Created "${created.name}" (${formatSecretPurposeLabel(created.purpose)}, v${created.version}) · Secret ID: ${created.id}`,
              );
            }}
          />

          <EditSecretDialog
            open={isEditModalOpen}
            secret={editingSecret}
            fallbackName={isEditModalOpen ? activeModal.fallbackName : undefined}
            onClose={closeEditModal}
            onUpdated={(updated, valueUpdated) => {
              setActiveModal(null);
              setCreatedSecretBanner(null);
              setStatusTone('success');
              setStatusMessage(formatSecretUpdatedStatusMessage(updated, valueUpdated));
            }}
          />

          <ModalDialog
            open={isRotateModalOpen}
            onClose={closeRotateModal}
            labelledBy="rotate-key-dialog-title"
            initialFocusRef={rotatingSecret ? rotateKekInputRef : undefined}
            preventClose={rotateKey.isPending}
          >
            {isRotateModalOpen && (
              <>
                <div className="border-b border-slate-200 px-5 py-3.5">
                  <h3 id="rotate-key-dialog-title" className="text-sm font-semibold text-slate-900">
                    Rotate Key:{' '}
                    <span className="font-mono">
                      {rotatingSecret?.name ?? activeModal.fallbackName}
                    </span>
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {rotatingSecret
                      ? `Current version v${rotatingSecret.version} · Purpose: ${formatSecretPurposeLabel(rotatingSecret.purpose)}`
                      : 'Secret no longer available'}
                  </p>
                </div>

                {!rotatingSecret ? (
                  <div className="space-y-4 px-5 py-4">
                    <div
                      role="alert"
                      className="flex items-start gap-2.5 rounded-lg border border-rose-300 bg-rose-50 p-3 text-xs text-rose-900"
                    >
                      <TriangleExclamationPoint
                        className="mt-0.5 h-4 w-4 shrink-0 text-rose-700"
                        aria-hidden="true"
                      />
                      <div className="space-y-1">
                        <p className="font-semibold">This secret was removed</p>
                        <p>
                          <span className="font-mono">{activeModal.fallbackName}</span> is no longer
                          present on the server. Rotation is disabled—close this dialog to return to
                          the keys list.
                        </p>
                      </div>
                    </div>

                    <div className="flex justify-end gap-2 pt-1">
                      <OutlinedButton
                        onClick={closeRotateModal}
                        size="sm"
                        className="hover:bg-slate-100"
                      >
                        Close
                      </OutlinedButton>
                      <ActionButton type="button" tone="primary" disabled size="sm">
                        Confirm Rotation
                      </ActionButton>
                    </div>
                  </div>
                ) : (
                  <form
                    noValidate
                    onSubmit={handleRotateSubmit}
                    aria-label="Confirm key rotation"
                    className="space-y-3.5 px-5 py-4"
                  >
                    <div className="flex items-start gap-2.5 rounded-lg border border-indigo-200 bg-indigo-50 p-3 text-xs text-indigo-900">
                      <Info
                        className="mt-0.5 h-4 w-4 shrink-0 text-indigo-700"
                        aria-hidden="true"
                      />
                      <div>
                        <p className="font-semibold">DEK Re-wrap Notice</p>
                        <p className="mt-0.5">
                          Rotating re-wraps the DEK under the target KEK and increments the key
                          version. The underlying key material and tokenization join continuity
                          remain unchanged, and this action records a signed{' '}
                          <code className="font-mono">key.rotate</code> audit log entry.
                        </p>
                      </div>
                    </div>

                    <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700">
                      {(rotatingSecret.used_by ?? []).length === 0 ? (
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-slate-600">
                            No connections or sinks currently reference this secret.
                          </p>
                          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-slate-500">
                            <span
                              className="h-1.5 w-1.5 rounded-full bg-indigo-600"
                              aria-hidden="true"
                            />
                            Live synced
                          </span>
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <p className="font-medium text-slate-800">
                              Dependent resources ({(rotatingSecret.used_by ?? []).length})
                            </p>
                            <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-slate-500">
                              <span
                                className="h-1.5 w-1.5 rounded-full bg-indigo-600"
                                aria-hidden="true"
                              />
                              Live synced
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {(rotatingSecret.used_by ?? []).map((usage) => (
                              <UsageChip
                                key={`${usage.resource_kind}:${usage.resource_id}`}
                                usage={usage}
                                onNavigate={onNavigate}
                                onBeforeNavigate={closeRotateModal}
                              />
                            ))}
                          </div>
                        </div>
                      )}
                    </div>

                    <KekMetadataStatus
                      variant="rotate"
                      currentKekId={rotatingSecret.kek_id}
                      activeKekId={activeKekId}
                      isLoading={rotateKeyMetadata.isLoading}
                      isError={rotateKeyMetadata.isError}
                      isFetching={rotateKeyMetadata.isFetching}
                      error={rotateKeyMetadata.error}
                      showUseActiveKek={showUseActiveKek}
                      onRetry={() => void rotateKeyMetadata.refetch()}
                      onUseActiveKek={() => {
                        setRotateKekIdTouched(true);
                        setRotateKekId(activeKekId);
                        if (rotateFieldErrors.kekId) {
                          setRotateFieldErrors((prev) => ({ ...prev, kekId: undefined }));
                        }
                        rotateKekInputRef.current?.focus();
                      }}
                    />

                    <div>
                      <FormField
                        id="rotate-kek-id"
                        label="Target KEK ID"
                        error={rotateFieldErrors.kekId}
                        extraDescribedBy={isSameKekRotation ? 'rotate-kek-same-caution' : undefined}
                      >
                        {(controlProps) => (
                          <TextInput
                            ref={rotateKekInputRef}
                            {...controlProps}
                            type="text"
                            required
                            value={displayedRotateKekId}
                            onChange={(e) => {
                              setRotateKekIdTouched(true);
                              setRotateKekId(e.target.value);
                              if (rotateFieldErrors.kekId) {
                                setRotateFieldErrors((prev) => ({ ...prev, kekId: undefined }));
                              }
                            }}
                            placeholder={activeKekId || 'Server active KEK'}
                            className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                          />
                        )}
                      </FormField>
                      {isSameKekRotation && (
                        <p
                          id="rotate-kek-same-caution"
                          className="mt-1.5 flex items-start gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-900"
                        >
                          <TriangleExclamationPoint
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                            aria-hidden="true"
                          />
                          <span>
                            Target KEK matches the current KEK (
                            <span className="font-mono">{rotatingSecret.kek_id}</span>). Submitting
                            will increment the key version without changing the wrapping key.
                          </span>
                        </p>
                      )}
                    </div>

                    <FormField
                      id="rotate-reason"
                      label="Rotation Reason (audited)"
                      error={rotateFieldErrors.reason}
                    >
                      {(controlProps) => (
                        <TextInput
                          {...controlProps}
                          type="text"
                          required
                          value={rotateReason}
                          onChange={(e) => {
                            setRotateReason(e.target.value);
                            if (rotateFieldErrors.reason) {
                              setRotateFieldErrors((prev) => ({ ...prev, reason: undefined }));
                            }
                          }}
                          placeholder="e.g. Scheduled annual key rotation"
                          className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm"
                        />
                      )}
                    </FormField>

                    <FormErrorSummary error={rotateError} />

                    <div className="flex justify-end gap-2 pt-1">
                      <OutlinedButton
                        disabled={rotateKey.isPending}
                        onClick={closeRotateModal}
                        size="sm"
                        className="hover:bg-slate-100"
                      >
                        Cancel
                      </OutlinedButton>
                      <ActionButton
                        type="submit"
                        tone="primary"
                        pending={rotateKey.isPending}
                        pendingLabel="Rotating…"
                        size="sm"
                      >
                        Confirm Rotation
                      </ActionButton>
                    </div>
                  </form>
                )}
              </>
            )}
          </ModalDialog>

          <ModalDialog
            open={isDeleteModalOpen}
            onClose={closeDeleteModal}
            labelledBy="delete-secret-dialog-title"
            initialFocusRef={deleteCancelBtnRef}
            returnFocusRef={keysHeadingRef}
            restoreFocusRef={deleteRestoreTriggerFocusRef}
            preventClose={deleteKey.isPending}
          >
            {isDeleteModalOpen && (
              <>
                <div className="border-b border-slate-200 px-5 py-3.5">
                  <h3
                    id="delete-secret-dialog-title"
                    className="text-sm font-semibold text-slate-900"
                  >
                    Delete Secret:{' '}
                    <span className="font-mono">
                      {deletingSecret?.name ?? activeModal.fallbackName}
                    </span>
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {deletingSecret
                      ? `Current version v${deletingSecret.version} · Purpose: ${formatSecretPurposeLabel(deletingSecret.purpose)}`
                      : 'Secret no longer available'}
                  </p>
                </div>

                <div className="space-y-4 px-5 py-4">
                  {!deletingSecret ? (
                    <div
                      role="alert"
                      className="flex items-start gap-2.5 rounded-lg border border-rose-300 bg-rose-50 p-3 text-xs text-rose-900"
                    >
                      <TriangleExclamationPoint
                        className="mt-0.5 h-4 w-4 shrink-0 text-rose-700"
                        aria-hidden="true"
                      />
                      <div className="space-y-1">
                        <p className="font-semibold">This secret was removed</p>
                        <p>
                          <span className="font-mono">{activeModal.fallbackName}</span> is no longer
                          present on the server. Close this dialog to return to the keys list.
                        </p>
                      </div>
                    </div>
                  ) : (deletingSecret.used_by ?? []).length > 0 ? (
                    <div className="flex items-start gap-2.5 rounded-lg border border-rose-300 bg-rose-50 p-3 text-xs text-rose-900">
                      <TriangleExclamationPoint
                        className="h-4 w-4 text-rose-700 shrink-0 mt-0.5"
                        aria-hidden="true"
                      />
                      <div className="space-y-2">
                        <p className="font-semibold">
                          Cannot delete secret while referenced by active resources
                        </p>
                        <p>
                          Detach or reassign this secret on the following dependent resources before
                          deleting it:
                        </p>
                        <ul className="flex flex-wrap gap-1.5 pt-0.5">
                          {(deletingSecret.used_by ?? []).map((usage) => (
                            <li key={`${usage.resource_kind}:${usage.resource_id}`}>
                              <UsageChip
                                usage={usage}
                                onNavigate={onNavigate}
                                onBeforeNavigate={closeDeleteModal}
                              />
                            </li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  ) : (
                    <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
                      <p className="font-semibold">Confirm permanent deletion</p>
                      <p className="mt-1">
                        {getSecretDeleteWarningCopy(deletingSecret.storage_backend)}{' '}
                        <code className="font-mono">key.delete</code> audit entry.
                      </p>
                    </div>
                  )}

                  {deleteError && (
                    <div role="alert" className="text-xs text-rose-700">
                      {deleteError}
                    </div>
                  )}

                  <div className="flex justify-end gap-2 pt-1">
                    <OutlinedButton
                      ref={deleteCancelBtnRef}
                      disabled={deleteKey.isPending}
                      onClick={closeDeleteModal}
                      className="hover:bg-slate-100"
                    >
                      {!deletingSecret || (deletingSecret.used_by ?? []).length > 0
                        ? 'Close'
                        : 'Cancel'}
                    </OutlinedButton>
                    {!deletingSecret ? (
                      <ActionButton type="button" tone="danger" disabled size="sm">
                        Delete Secret
                      </ActionButton>
                    ) : (
                      (deletingSecret.used_by ?? []).length === 0 && (
                        <ActionButton
                          type="button"
                          tone="danger"
                          pending={deleteKey.isPending}
                          pendingLabel="Deleting…"
                          onClick={handleDeleteConfirm}
                          size="sm"
                        >
                          Delete Secret
                        </ActionButton>
                      )
                    )}
                  </div>
                </div>
              </>
            )}
          </ModalDialog>
        </div>
      )}
    </div>
  );

  if (availableTabs.length === 0) {
    return secretsPanel;
  }

  const showPqcOnlyNotice = !canReadKeys && canViewPqcKeys;

  return (
    <Tabs
      tabs={availableTabs}
      activeTab={activeTab}
      onTabChange={handleSelectTab}
      ariaLabel="Keys and secrets sections"
      className="space-y-4"
      tabListClassName={showPqcOnlyNotice ? 'flex flex-wrap items-center gap-2' : undefined}
      renderHeader={
        showPqcOnlyNotice
          ? (tabList) => (
              <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 pb-2">
                {tabList}
                <div
                  role="note"
                  className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-600"
                >
                  <Info className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                  <span>
                    Viewing Post-Quantum Keys only. Envelope-encrypted secrets require{' '}
                    <code className="rounded bg-slate-200/70 px-1 py-0.5 font-mono text-[11px] text-slate-800">
                      keys:read
                    </code>{' '}
                    permission.
                  </span>
                </div>
              </div>
            )
          : undefined
      }
      renderPanel={(tabId) => {
        if (tabId === 'pqc') {
          return <PqcKeyManagementPanel onRegisterDirtyGuard={onRegisterDirtyGuard} />;
        }
        return secretsPanel;
      }}
    />
  );
}
