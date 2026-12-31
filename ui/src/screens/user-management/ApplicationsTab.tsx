import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type SubmitEvent,
} from 'react';
import {
  CircleCheck,
  Info,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  Search,
  ShieldExclamationPoint,
  TriangleExclamationPoint,
  X,
} from 'lucide-react';
import { API_BASE, errorMessage } from '../../api/client';
import {
  useCreateOAuthApplication,
  useOAuthApplications,
  useRevokeOAuthApplication,
  useRotateOAuthApplicationSecret,
  useUpdateOAuthApplication,
} from '../../api/hooks';
import type {
  OAuthApplicationSummary,
  Permission,
  PermissionInfo,
  UpdateOAuthApplicationRequest,
} from '../../api/types';
import { DetailPopover } from '../../components/DetailPopover';
import { EmptyState } from '../../components/EmptyState';
import {
  ActionButton,
  Checkbox,
  CopyButton,
  CheckboxGroup,
  focusFirstCheckbox,
  FormField,
  OutlinedButton,
  Select,
  TextInput,
} from '../../components/FormControls';
import { LiveStatusRegion, LoadingStatus } from '../../components/LiveStatusRegion';
import { ModalDialog } from '../../components/ModalDialog';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { ScrollableRegion } from '../../components/ScrollableRegion';
import type { RegisterDirtyGuard } from '../../lib/dirtyGuard';
import {
  formatFutureExpiry,
  formatRelativeTime,
  formatRowActionLabel,
  formatTimestamp,
} from '../../lib/format';
import { useCopyFeedback } from '../../lib/useCopyFeedback';
import { useFilteredResultAnnouncement } from '../../lib/useFilteredResultAnnouncement';
import { useDismissFocusRestore } from '../../lib/useDismissFocusRestore';
import { groupPermissions, InlineErrorAlert, type FeedbackMessage } from './shared';

const FORBIDDEN_OAUTH_SCOPES = new Set<Permission>([
  'users:manage',
  'roles:manage',
  'samples:unmask',
  'worker:execute',
]);
const MIN_TTL_MINUTES = 5;
const MAX_TTL_MINUTES = 60;
const DEFAULT_TTL_MINUTES = 15;
const OVERLAP_PRESETS = [0, 15, 30, 60] as const;

interface RevealedCredentials {
  mode: 'created' | 'rotated';
  name: string;
  clientId: string;
  clientSecret: string;
  tokenTtlMinutes: number;
  previousSecretExpiresAt: string | null;
}

export interface ApplicationsTabProps {
  callerPermissions: readonly Permission[];
  permissions: readonly PermissionInfo[];
  permissionsLoading?: boolean;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
}

function areScopeSetsEqual(a: readonly Permission[], b: readonly Permission[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const scope of setA) {
    if (!setB.has(scope)) return false;
  }
  return true;
}

function buildTokenEndpointUrl(): string {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://console.unbak.internal';
  return `${origin}${API_BASE}/auth/oauth/token`;
}

function buildCurlCommand(clientId: string, clientSecret: string): string {
  const endpoint = buildTokenEndpointUrl();
  return `curl -X POST ${endpoint} -H "Content-Type: application/x-www-form-urlencoded" -d "grant_type=client_credentials&client_id=${clientId}&client_secret=${clientSecret}"`;
}

export function ApplicationsTab({
  callerPermissions,
  permissions,
  permissionsLoading = false,
  onRegisterDirtyGuard,
}: ApplicationsTabProps) {
  const appsQuery = useOAuthApplications(true);
  const createApp = useCreateOAuthApplication();
  const updateApp = useUpdateOAuthApplication();
  const rotateSecret = useRotateOAuthApplicationSecret();
  const revokeApp = useRevokeOAuthApplication();

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'revoked'>('all');
  const [revealed, setRevealed] = useState<RevealedCredentials | null>(null);
  const [hasCopiedSecret, setHasCopiedSecret] = useState(false);
  const [confirmingDismiss, setConfirmingDismiss] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FeedbackMessage | null>(null);

  // Create / Edit modal state
  const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null);
  const [editingApp, setEditingApp] = useState<OAuthApplicationSummary | null>(null);
  const [formName, setFormName] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formScopes, setFormScopes] = useState<Permission[]>([]);
  const [formTtl, setFormTtl] = useState<string>(String(DEFAULT_TTL_MINUTES));
  const [fieldErrors, setFieldErrors] = useState<{
    name?: string;
    ttl?: string;
    scopes?: string;
  }>({});
  const [formError, setFormError] = useState<string | null>(null);

  // Rotate secret modal state
  const [rotatingApp, setRotatingApp] = useState<OAuthApplicationSummary | null>(null);
  const [overlapMinutes, setOverlapMinutes] = useState<number>(15);
  const [rotateError, setRotateError] = useState<string | null>(null);

  // Revoke confirmation modal state
  const [revokingApp, setRevokingApp] = useState<OAuthApplicationSummary | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const createButtonRef = useRef<HTMLButtonElement>(null);
  const dismissBannerButtonRef = useRef<HTMLButtonElement>(null);
  const cancelDismissButtonRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const tableScrollRef = useRef<HTMLDivElement | null>(null);
  const ttlInputRef = useRef<HTMLInputElement>(null);
  const scopesGroupRef = useRef<HTMLFieldSetElement>(null);
  const rotateOverlapSelectRef = useRef<HTMLSelectElement>(null);
  const revokeCancelButtonRef = useRef<HTMLButtonElement>(null);
  const revokeRestoreFocusRef = useRef(true);
  const editorTitleId = useId();
  const rotateTitleId = useId();
  const revokeTitleId = useId();
  const searchInputId = useId();
  const tablePopoverResetKey = `${search}|${statusFilter}`;
  const scopesErrorId = useId();
  const scopesNoticeId = useId();

  const armBannerDismissFocus = useDismissFocusRestore({
    isVisible: Boolean(revealed),
    returnFocusRef: createButtonRef,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (confirmingDismiss) {
      cancelDismissButtonRef.current?.focus();
    }
  }, [confirmingDismiss]);

  const clearRevealed = () => {
    setCopyError(null);
    setHasCopiedSecret(false);
    setConfirmingDismiss(false);
    setRevealed(null);
  };

  const { copy: copyForGuard } = useCopyFeedback({ allowExecCommandFallback: true });

  const copySecretForGuard = async (): Promise<void> => {
    if (!revealed) return;
    const ok = await copyForGuard(revealed.clientSecret);
    if (!ok) {
      throw new Error(
        'Clipboard unavailable. Stay on this page to select and copy the client secret manually.',
      );
    }
    if (!mountedRef.current) return;
    setCopyError(null);
    setHasCopiedSecret(true);
    setConfirmingDismiss(false);
  };

  const clearRevealedRef = useRef(clearRevealed);
  const copySecretForGuardRef = useRef(copySecretForGuard);
  useEffect(() => {
    clearRevealedRef.current = clearRevealed;
    copySecretForGuardRef.current = copySecretForGuard;
  });

  const hasUncopiedSecret = revealed !== null && !hasCopiedSecret;

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!hasUncopiedSecret || !revealed) {
      onRegisterDirtyGuard(null);
      return;
    }
    onRegisterDirtyGuard({
      title: 'Uncopied OAuth2 client secret',
      description: (
        <>
          You have not copied the client secret for <strong>{revealed.name}</strong> yet. Once you
          leave this view, the secret will not be shown again.
        </>
      ),
      discardLabel: 'Leave without copying',
      saveLabel: 'Copy secret & continue',
      canSave: true,
      discard: () => clearRevealedRef.current(),
      save: () => copySecretForGuardRef.current(),
    });
    return () => onRegisterDirtyGuard(null);
  }, [hasUncopiedSecret, onRegisterDirtyGuard, revealed]);

  const handleDismissBanner = () => {
    if (hasCopiedSecret) {
      armBannerDismissFocus();
      clearRevealed();
      return;
    }
    setConfirmingDismiss(true);
  };

  const handleCancelDismiss = () => {
    setConfirmingDismiss(false);
    window.requestAnimationFrame(() => {
      if (mountedRef.current) {
        dismissBannerButtonRef.current?.focus();
      }
    });
  };

  const handleConfirmDismiss = () => {
    armBannerDismissFocus();
    clearRevealed();
  };

  const handleDismissGroupKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault();
      event.stopPropagation();
      handleCancelDismiss();
    }
  };

  const isEditorPending = createApp.isPending || updateApp.isPending;

  const callerPermSet = useMemo(() => new Set<Permission>(callerPermissions), [callerPermissions]);
  const hasPermissionCatalog = permissions.length > 0;

  const delegablePermissions = useMemo(
    () =>
      permissions.filter(
        (p) => !FORBIDDEN_OAUTH_SCOPES.has(p.permission) && callerPermSet.has(p.permission),
      ),
    [permissions, callerPermSet],
  );

  const delegablePermSet = useMemo(
    () => new Set<Permission>(delegablePermissions.map((p) => p.permission)),
    [delegablePermissions],
  );

  const groupedDelegablePermissions = useMemo(
    () => groupPermissions(delegablePermissions),
    [delegablePermissions],
  );

  const nonDelegableFormScopes = useMemo(() => {
    if (editorMode !== 'edit') return [];
    return formScopes.filter((scope) => !delegablePermSet.has(scope));
  }, [editorMode, formScopes, delegablePermSet]);

  const hasNonDelegableFormScopes = nonDelegableFormScopes.length > 0;
  const isScopeEditingLocked =
    editorMode === 'edit' && (hasNonDelegableFormScopes || !hasPermissionCatalog);
  const isCreateBlocked = editorMode === 'create' && delegablePermissions.length === 0;

  const apps = useMemo(() => appsQuery.data ?? [], [appsQuery.data]);

  const filteredApps = useMemo(() => {
    const q = search.trim().toLowerCase();
    return apps.filter((app) => {
      if (statusFilter !== 'all' && app.status !== statusFilter) return false;
      if (!q) return true;
      return (
        app.name.toLowerCase().includes(q) ||
        app.client_id.toLowerCase().includes(q) ||
        (app.description ?? '').toLowerCase().includes(q) ||
        app.scopes.some((s) => s.toLowerCase().includes(q))
      );
    });
  }, [apps, search, statusFilter]);

  const { notifyFilterChange } = useFilteredResultAnnouncement({
    filteredCount: filteredApps.length,
    totalCount: apps.length,
    singularLabel: 'application',
    pluralLabel: 'applications',
    emptyMessage: 'No OAuth2 applications match the current filters.',
    isLoading: appsQuery.isLoading,
    isError: appsQuery.isError,
  });

  const closeEditorModal = () => {
    if (isEditorPending) return;
    setEditorMode(null);
    setEditingApp(null);
    setFieldErrors({});
    setFormError(null);
  };

  const closeRotateModal = () => {
    if (rotateSecret.isPending) return;
    setRotatingApp(null);
    setRotateError(null);
  };

  const closeRevokeModal = () => {
    if (revokeApp.isPending) return;
    setRevokingApp(null);
    setRevokeError(null);
  };

  const openCreateModal = () => {
    setEditorMode('create');
    setEditingApp(null);
    setFormName('');
    setFormDescription('');
    setFormScopes([]);
    setFormTtl(String(DEFAULT_TTL_MINUTES));
    setFieldErrors({});
    setFormError(null);
  };

  const openEditModal = (app: OAuthApplicationSummary) => {
    setEditorMode('edit');
    setEditingApp(app);
    setFormName(app.name);
    setFormDescription(app.description ?? '');
    setFormScopes([...app.scopes]);
    setFormTtl(String(app.token_ttl_minutes));
    setFieldErrors({});
    setFormError(null);
  };

  const toggleScope = (perm: Permission) => {
    if (isScopeEditingLocked) return;
    setFieldErrors((prev) => (prev.scopes ? { ...prev, scopes: undefined } : prev));
    setFormScopes((prev) =>
      prev.includes(perm) ? prev.filter((item) => item !== perm) : [...prev, perm],
    );
  };

  const handleSubmitEditor = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isEditorPending || isCreateBlocked) return;
    setFormError(null);

    const nextFieldErrors: { name?: string; ttl?: string; scopes?: string } = {};
    const trimmedName = formName.trim();
    if (!trimmedName) {
      nextFieldErrors.name = 'Application name is required.';
    } else if (trimmedName.length > 80) {
      nextFieldErrors.name = 'Application name must be at most 80 characters.';
    }

    const trimmedTtl = formTtl.trim();
    const parsedTtl = /^\d+$/.test(trimmedTtl) ? Number.parseInt(trimmedTtl, 10) : Number.NaN;
    if (Number.isNaN(parsedTtl) || parsedTtl < MIN_TTL_MINUTES || parsedTtl > MAX_TTL_MINUTES) {
      nextFieldErrors.ttl = `Token TTL must be between ${MIN_TTL_MINUTES} and ${MAX_TTL_MINUTES} minutes.`;
    }

    if (formScopes.length === 0) {
      nextFieldErrors.scopes = 'Select at least one permission scope.';
    }

    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      if (nextFieldErrors.name) {
        nameInputRef.current?.focus();
      } else if (nextFieldErrors.ttl) {
        ttlInputRef.current?.focus();
      } else if (nextFieldErrors.scopes) {
        focusFirstCheckbox(scopesGroupRef.current);
      }
      return;
    }

    setFieldErrors({});

    try {
      if (editorMode === 'create') {
        const res = await createApp.mutateAsync({
          name: trimmedName,
          description: formDescription.trim(),
          scopes: formScopes,
          token_ttl_minutes: parsedTtl,
        });
        setCopyError(null);
        setHasCopiedSecret(false);
        setConfirmingDismiss(false);
        setRevealed({
          mode: 'created',
          name: res.application.name,
          clientId: res.application.client_id,
          clientSecret: res.client_secret,
          tokenTtlMinutes: res.application.token_ttl_minutes,
          previousSecretExpiresAt: null,
        });
        setFeedback({
          kind: 'ok',
          text: `Created OAuth2 application ${res.application.name}.`,
        });
      } else if (editorMode === 'edit' && editingApp) {
        const scopesChanged = !areScopeSetsEqual(formScopes, editingApp.scopes);
        const body: UpdateOAuthApplicationRequest = {
          name: trimmedName,
          description: formDescription.trim(),
          token_ttl_minutes: parsedTtl,
          ...(scopesChanged ? { scopes: formScopes } : {}),
        };
        const updated = await updateApp.mutateAsync({
          id: editingApp.id,
          body,
        });
        setFeedback({
          kind: 'ok',
          text: `Updated OAuth2 application ${updated.name}.`,
        });
      }
      setEditorMode(null);
      setEditingApp(null);
      setFieldErrors({});
    } catch (err) {
      setFormError(errorMessage(err, 'Could not save OAuth2 application.'));
    }
  };

  const handleConfirmRotate = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!rotatingApp || rotateSecret.isPending) return;
    setRotateError(null);
    try {
      const res = await rotateSecret.mutateAsync({
        id: rotatingApp.id,
        body: { overlap_minutes: overlapMinutes },
      });
      setCopyError(null);
      setHasCopiedSecret(false);
      setConfirmingDismiss(false);
      setRevealed({
        mode: 'rotated',
        name: res.application.name,
        clientId: res.application.client_id,
        clientSecret: res.client_secret,
        tokenTtlMinutes: res.application.token_ttl_minutes,
        previousSecretExpiresAt: res.previous_secret_expires_at ?? null,
      });
      setFeedback({
        kind: 'ok',
        text:
          overlapMinutes > 0
            ? `Rotated secret for ${res.application.name} with a ${overlapMinutes}-minute overlap window.`
            : `Rotated secret for ${res.application.name}. Previous secret invalidated immediately.`,
      });
      setRotatingApp(null);
    } catch (err) {
      setRotateError(errorMessage(err, 'Could not rotate client secret.'));
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokingApp || revokeApp.isPending) return;
    setRevokeError(null);
    try {
      const res = await revokeApp.mutateAsync(revokingApp.id);
      revokeRestoreFocusRef.current = false;
      if (revealed && revealed.clientId === res.client_id) {
        clearRevealed();
      }
      setFeedback({
        kind: 'ok',
        text: `Revoked OAuth2 application ${res.name}. All active tokens were invalidated.`,
      });
      setRevokingApp(null);
      createButtonRef.current?.focus();
    } catch (err) {
      setRevokeError(errorMessage(err, 'Could not revoke OAuth2 application.'));
    }
  };

  const curlCommand = revealed ? buildCurlCommand(revealed.clientId, revealed.clientSecret) : '';

  return (
    <div className="space-y-4">
      <LiveStatusRegion
        message={feedback?.text ?? null}
        tone={feedback?.kind === 'err' ? 'error' : 'success'}
        onDismiss={() => setFeedback(null)}
        returnFocusRef={createButtonRef}
      />

      {/* Toolbar */}
      <section
        aria-label="OAuth2 applications toolbar"
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm"
      >
        <div className="flex min-w-0 w-full flex-wrap items-center gap-2.5 sm:min-w-[260px] sm:flex-1">
          <div className="relative w-full sm:w-72">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <TextInput
              id={searchInputId}
              type="search"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                notifyFilterChange('debounced');
              }}
              placeholder="Search application name or client ID…"
              aria-label="Search application name or client ID"
              className="w-full py-1.5 pr-3 pl-8 text-xs"
            />
          </div>
          <Select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as 'all' | 'active' | 'revoked');
              notifyFilterChange('immediate');
            }}
            className="w-auto py-1.5 text-xs"
          >
            <option value="all">All statuses</option>
            <option value="active">Active</option>
            <option value="revoked">Revoked</option>
          </Select>
        </div>

        <ActionButton
          ref={createButtonRef}
          type="button"
          size="sm"
          onClick={openCreateModal}
          className="shrink-0"
        >
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Create Application</span>
          </span>
        </ActionButton>
      </section>

      {/* One-Time Credential Reveal Banner */}
      {revealed && (
        <section
          aria-label="One-time client secret reveal"
          className="space-y-3.5 rounded-xl border border-emerald-200 bg-emerald-50/90 p-4 shadow-sm"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2 text-emerald-900">
              <CircleCheck className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
              <h2 className="text-xs font-semibold sm:text-sm">
                {revealed.mode === 'created' ? 'Application created: ' : 'Secret rotated: '}
                <span className="font-mono">{revealed.name}</span> · Copy client secret now, it will
                not be shown again
              </h2>
            </div>
            <button
              ref={dismissBannerButtonRef}
              type="button"
              aria-label="Dismiss credential banner"
              onClick={handleDismissBanner}
              className="rounded px-1.5 py-0.5 text-emerald-700 transition-colors hover:bg-emerald-100 hover:text-emerald-900"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          {confirmingDismiss && (
            // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
            <div
              role="group"
              aria-label="Confirm dismissing uncopied secret"
              onKeyDown={handleDismissGroupKeyDown}
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2.5 text-xs text-amber-950"
            >
              <div className="flex min-w-0 items-center gap-2">
                <TriangleExclamationPoint
                  className="h-4 w-4 shrink-0 text-amber-700"
                  aria-hidden="true"
                />
                <p className="font-medium">
                  You have not copied this secret yet. Once dismissed, it cannot be recovered.
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <OutlinedButton
                  ref={cancelDismissButtonRef}
                  type="button"
                  size="sm"
                  onClick={handleCancelDismiss}
                >
                  Cancel
                </OutlinedButton>
                <button
                  type="button"
                  onClick={handleConfirmDismiss}
                  className="rounded-full bg-amber-800 px-3 py-1 text-xs font-semibold text-white transition-colors hover:bg-amber-900"
                >
                  Dismiss anyway
                </button>
              </div>
            </div>
          )}

          <LiveStatusRegion
            message={copyError}
            tone="error"
            variant="compact"
            onDismiss={() => setCopyError(null)}
            alertTestId="oauth-credential-copy-alert"
          />

          {revealed.previousSecretExpiresAt && (
            <p className="text-xs text-emerald-900">
              Previous secret remains valid during the rotation overlap window until{' '}
              <span className="font-mono font-medium">
                {formatTimestamp(revealed.previousSecretExpiresAt)}
              </span>
              .
            </p>
          )}

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="flex items-start justify-between gap-2 rounded-lg border border-emerald-200 bg-white px-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="text-[11px] font-medium text-slate-500">Client ID</div>
                <code className="block font-mono text-xs break-all select-all text-slate-900">
                  {revealed.clientId}
                </code>
              </div>
              <CopyButton
                value={revealed.clientId}
                itemLabel="Client ID"
                onCopySuccess={() => {
                  setCopyError(null);
                }}
                onCopyError={(message) => setCopyError(message)}
                className="shrink-0"
              />
            </div>

            <div className="flex items-start justify-between gap-2 rounded-lg border border-emerald-200 bg-white px-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="text-[11px] font-medium text-slate-500">Client Secret</div>
                <code className="block font-mono text-xs break-all select-all text-slate-900">
                  {revealed.clientSecret}
                </code>
              </div>
              <CopyButton
                value={revealed.clientSecret}
                itemLabel="Client Secret"
                onCopySuccess={() => {
                  setCopyError(null);
                  setHasCopiedSecret(true);
                  setConfirmingDismiss(false);
                }}
                onCopyError={(message) => setCopyError(message)}
                className="shrink-0"
              />
            </div>
          </div>

          <div className="flex items-start justify-between gap-3 rounded-lg border border-emerald-200 bg-white px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="mb-1 text-[11px] font-medium text-slate-500">
                Exchange for a {revealed.tokenTtlMinutes}-minute bearer token
              </div>
              <ScrollableRegion axis="x" ariaLabel="OAuth2 token exchange curl command">
                <pre className="font-mono text-[11px] break-all whitespace-pre-wrap text-slate-800">
                  {curlCommand}
                </pre>
              </ScrollableRegion>
            </div>
            <CopyButton
              value={curlCommand}
              itemLabel="curl command"
              onCopySuccess={() => {
                setCopyError(null);
                setHasCopiedSecret(true);
                setConfirmingDismiss(false);
              }}
              onCopyError={(message) => setCopyError(message)}
              className="mt-1 shrink-0"
            />
          </div>
        </section>
      )}

      {/* Query states */}
      <LoadingStatus active={appsQuery.isLoading} as="p" className="text-xs text-slate-600">
        Loading workspace OAuth2 applications…
      </LoadingStatus>
      {appsQuery.error && (
        <QueryErrorBanner
          error={appsQuery.error}
          title="Unable to load OAuth2 applications."
          fallback="Could not retrieve workspace OAuth2 applications."
          onRetry={() => void appsQuery.refetch()}
          isRetrying={appsQuery.isFetching}
        />
      )}

      {/* Inventory Table Card */}
      {!appsQuery.isLoading && (appsQuery.data !== undefined || !appsQuery.error) && (
        <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
          <div className="border-b border-slate-200 px-5 py-4">
            <h2 className="text-sm font-semibold text-slate-900">Workspace OAuth2 Applications</h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Independent machine principals that survive user offboarding · 15 min default token
              TTL
            </p>
          </div>

          {filteredApps.length === 0 ? (
            <div className="p-6">
              <EmptyState
                icon={KeyRound}
                title={
                  apps.length === 0
                    ? 'No OAuth2 applications yet'
                    : 'No applications match your filters'
                }
                description={
                  apps.length === 0
                    ? 'Create a workspace-owned OAuth2 application for CI/CD runners, orchestrators, or service integrations.'
                    : 'Try adjusting your search query or status filter.'
                }
              />
            </div>
          ) : (
            <ScrollableRegion
              ref={tableScrollRef}
              axis="x"
              ariaLabel="Workspace OAuth2 applications table"
            >
              <table
                aria-label="Workspace OAuth2 applications"
                className="w-full border-collapse text-left"
              >
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
                    <th scope="col" className="py-3 pr-3 pl-5">
                      Application
                    </th>
                    <th scope="col" className="px-3 py-3">
                      Client ID
                    </th>
                    <th scope="col" className="px-3 py-3">
                      Scopes
                    </th>
                    <th scope="col" className="px-3 py-3 whitespace-nowrap">
                      Token TTL
                    </th>
                    <th scope="col" className="px-3 py-3 whitespace-nowrap">
                      Last Used
                    </th>
                    <th scope="col" className="px-3 py-3">
                      Status
                    </th>
                    <th scope="col" className="py-3 pr-5 pl-3 text-right">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 text-xs">
                  {filteredApps.map((app) => {
                    const isRevoked = app.status === 'revoked';
                    return (
                      <tr key={app.id} className="transition-colors hover:bg-slate-50/70">
                        <td className="py-3.5 pr-3 pl-5 whitespace-nowrap">
                          <div className="font-semibold text-slate-900">{app.name}</div>
                          {app.description && (
                            <DetailPopover
                              heading="Description"
                              content={app.description}
                              ariaLabel={`Full description for ${app.name}`}
                              scrollContainerRef={tableScrollRef}
                              resetKey={tablePopoverResetKey}
                              triggerClassName="block max-w-[200px] truncate text-left text-[11px] text-slate-500 hover:text-slate-800 underline decoration-dotted decoration-slate-400 underline-offset-2 cursor-pointer"
                            >
                              {app.description}
                            </DetailPopover>
                          )}
                        </td>
                        <td className="px-3 py-3.5 font-mono whitespace-nowrap text-slate-700">
                          {app.client_id}
                        </td>
                        <td className="max-w-[210px] px-3 py-3.5 text-slate-600">
                          <span className="font-mono text-[11px]">{app.scopes.join(', ')}</span>
                        </td>
                        <td className="px-3 py-3.5 whitespace-nowrap text-slate-700">
                          {app.token_ttl_minutes} min
                        </td>
                        <td className="px-3 py-3.5 whitespace-nowrap text-slate-600">
                          {app.last_used_at ? (
                            <DetailPopover
                              heading="Last used"
                              content={formatTimestamp(app.last_used_at)}
                              ariaLabel={`Exact last used timestamp for ${app.name}`}
                              scrollContainerRef={tableScrollRef}
                              resetKey={tablePopoverResetKey}
                              triggerClassName="inline-flex items-center rounded-xs text-slate-600 hover:text-slate-900 underline decoration-dotted decoration-slate-400 underline-offset-2 cursor-pointer"
                            >
                              {formatRelativeTime(app.last_used_at)}
                            </DetailPopover>
                          ) : (
                            'Never'
                          )}
                        </td>
                        <td className="px-3 py-3.5 whitespace-nowrap">
                          {isRevoked ? (
                            <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-600">
                              Revoked
                            </span>
                          ) : (
                            <div className="flex flex-col items-start gap-1">
                              <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700">
                                Active
                              </span>
                              {app.previous_secret_expires_at && (
                                <DetailPopover
                                  heading="Previous secret expires"
                                  content={formatTimestamp(app.previous_secret_expires_at)}
                                  ariaLabel={`Exact previous secret expiry timestamp for ${app.name}`}
                                  scrollContainerRef={tableScrollRef}
                                  resetKey={tablePopoverResetKey}
                                  triggerClassName="inline-flex items-center rounded-xs text-[10px] font-medium text-amber-800 hover:text-amber-950 underline decoration-dotted decoration-amber-600 underline-offset-2 cursor-pointer"
                                >
                                  {formatFutureExpiry(app.previous_secret_expires_at)}
                                </DetailPopover>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="py-3.5 pr-5 pl-3 text-right whitespace-nowrap">
                          {isRevoked ? (
                            <span className="text-xs font-medium text-slate-400">Revoked</span>
                          ) : (
                            <div className="inline-flex items-center gap-1.5">
                              <OutlinedButton
                                type="button"
                                size="sm"
                                onClick={() => openEditModal(app)}
                                aria-label={formatRowActionLabel('Edit', app.name)}
                              >
                                Edit
                              </OutlinedButton>
                              <OutlinedButton
                                type="button"
                                size="sm"
                                onClick={() => {
                                  setRotatingApp(app);
                                  setOverlapMinutes(15);
                                  setRotateError(null);
                                }}
                                aria-label={formatRowActionLabel('Rotate secret', app.name)}
                              >
                                Rotate secret
                              </OutlinedButton>
                              <button
                                type="button"
                                onClick={() => {
                                  setRevokingApp(app);
                                  setRevokeError(null);
                                }}
                                aria-label={formatRowActionLabel('Revoke', app.name)}
                                className="rounded-full border border-rose-600 bg-white px-3 py-1 text-xs font-medium text-rose-700 transition-colors hover:bg-rose-50"
                              >
                                Revoke
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </ScrollableRegion>
          )}
        </section>
      )}

      {/* Create / Edit Modal */}
      <ModalDialog
        open={editorMode !== null}
        onClose={closeEditorModal}
        labelledBy={editorTitleId}
        initialFocusRef={nameInputRef}
        preventClose={isEditorPending}
        className="w-full max-w-xl rounded-xl border border-slate-200 bg-white shadow-xl"
        header={
          <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
            <div>
              <h3 id={editorTitleId} className="text-base font-semibold text-slate-900">
                {editorMode === 'create'
                  ? 'Create OAuth2 Application'
                  : `Edit ${editingApp?.name ?? 'Application'}`}
              </h3>
              <p className="mt-0.5 text-xs text-slate-500">
                Machine principals are deny-by-default and cannot hold{' '}
                <code className="font-mono">users:manage</code>,{' '}
                <code className="font-mono">roles:manage</code>, or{' '}
                <code className="font-mono">samples:unmask</code>.
              </p>
            </div>
            <button
              type="button"
              aria-label="Close application form"
              disabled={isEditorPending}
              onClick={closeEditorModal}
              className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        }
        formProps={{
          noValidate: true,
          onSubmit: (e) => void handleSubmitEditor(e),
        }}
        bodyClassName="space-y-4 px-5 py-4"
        footer={
          <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-3.5">
            <OutlinedButton type="button" disabled={isEditorPending} onClick={closeEditorModal}>
              Cancel
            </OutlinedButton>
            <ActionButton
              type="submit"
              disabled={isCreateBlocked}
              disabledReason={
                isCreateBlocked
                  ? permissionsLoading
                    ? 'Permission catalog is still loading.'
                    : !hasPermissionCatalog
                      ? 'Permission catalog is unavailable.'
                      : 'You hold no delegable permissions to grant to an OAuth2 application.'
                  : undefined
              }
              pending={isEditorPending}
              pendingAriaLabel={
                editorMode === 'create'
                  ? 'Creating OAuth2 application…'
                  : 'Saving OAuth2 application…'
              }
            >
              {editorMode === 'create' ? 'Create Application' : 'Save Changes'}
            </ActionButton>
          </div>
        }
      >
        {formError && <InlineErrorAlert error={formError} />}

        <FormField label="Application name" id="oauth-app-name" error={fieldErrors.name}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              ref={nameInputRef}
              value={formName}
              onChange={(e) => {
                setFormName(e.target.value);
                if (fieldErrors.name) {
                  setFieldErrors((prev) => ({ ...prev, name: undefined }));
                }
              }}
              placeholder="e.g. github-actions-deploy"
              maxLength={80}
              required
            />
          )}
        </FormField>

        <FormField
          label="Description"
          id="oauth-app-description"
          hint="Optional note explaining which service or CI job uses this application."
        >
          {(controlProps) => (
            <TextInput
              {...controlProps}
              value={formDescription}
              onChange={(e) => setFormDescription(e.target.value)}
              placeholder="Automated deployment workflow"
              maxLength={240}
            />
          )}
        </FormField>

        <FormField
          label="Access token TTL (minutes)"
          id="oauth-app-ttl"
          hint={`Short-lived ML-DSA-65 bearer tokens minted by ${API_BASE}/auth/oauth/token (5–60 minutes).`}
          error={fieldErrors.ttl}
        >
          {(controlProps) => (
            <TextInput
              {...controlProps}
              ref={ttlInputRef}
              type="number"
              min={MIN_TTL_MINUTES}
              max={MAX_TTL_MINUTES}
              value={formTtl}
              onChange={(e) => {
                setFormTtl(e.target.value);
                if (fieldErrors.ttl) {
                  setFieldErrors((prev) => ({ ...prev, ttl: undefined }));
                }
              }}
              className="w-32"
              required
            />
          )}
        </FormField>

        <CheckboxGroup
          ref={scopesGroupRef}
          legend={`Permission scopes (${formScopes.length} selected)`}
          legendClassName="px-1 text-xs font-semibold text-slate-800"
          error={fieldErrors.scopes}
          errorId={scopesErrorId}
          aria-describedby={
            isCreateBlocked || hasNonDelegableFormScopes || !hasPermissionCatalog
              ? scopesNoticeId
              : undefined
          }
          className={`space-y-3 rounded-lg border p-3 ${
            fieldErrors.scopes ? 'border-rose-600' : 'border-slate-200'
          }`}
        >
          {isCreateBlocked ? (
            <div
              id={scopesNoticeId}
              role="note"
              className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-950"
            >
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
              {permissionsLoading ? (
                <div className="space-y-1">
                  <p className="font-semibold">Loading permission catalog…</p>
                  <p>
                    Available permission scopes will appear once the permission catalog finishes
                    loading.
                  </p>
                </div>
              ) : !hasPermissionCatalog ? (
                <div className="space-y-1">
                  <p className="font-semibold">Permission catalog unavailable</p>
                  <p>
                    No permission catalog entries are loaded. Reload the permission catalog before
                    creating an OAuth2 application.
                  </p>
                </div>
              ) : (
                <div className="space-y-1">
                  <p className="font-semibold">No delegable permissions available</p>
                  <p>
                    You hold no delegable permissions to grant to an OAuth2 application.{' '}
                    <code className="font-mono">users:manage</code>,{' '}
                    <code className="font-mono">roles:manage</code>, and{' '}
                    <code className="font-mono">samples:unmask</code> cannot be delegated to OAuth2
                    applications.
                  </p>
                </div>
              )}
            </div>
          ) : (
            <>
              {(hasNonDelegableFormScopes || !hasPermissionCatalog) && (
                <div className="space-y-2">
                  {hasNonDelegableFormScopes && (
                    <div className="space-y-1.5 rounded-md border border-slate-200 bg-slate-50 px-3 py-2">
                      <div className="text-[11px] font-semibold tracking-wider text-slate-600 uppercase">
                        {hasPermissionCatalog
                          ? 'Scopes outside your permissions (read-only)'
                          : 'Assigned scopes (read-only)'}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {nonDelegableFormScopes.map((scope) => (
                          <span
                            key={scope}
                            className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 font-mono text-[11px] font-medium text-amber-950"
                          >
                            <Lock className="h-3 w-3 shrink-0 text-amber-700" aria-hidden="true" />
                            <span>{scope}</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  <div
                    id={scopesNoticeId}
                    role="note"
                    className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950"
                  >
                    <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
                    <p>
                      {permissionsLoading
                        ? 'Loading permission catalog… Existing scopes are preserved while you edit name, description, and access token TTL.'
                        : !hasPermissionCatalog
                          ? 'The permission catalog is currently empty. Existing scopes are preserved while you edit name, description, and access token TTL.'
                          : 'Scope edits are locked because this application includes permissions you do not hold. Updating scopes requires holding every scope on the application, while name, description, and access token TTL can still be updated.'}
                    </p>
                  </div>
                </div>
              )}
              {groupedDelegablePermissions.length > 0 && (
                <ScrollableRegion
                  axis="y"
                  ariaLabel="Permission scopes"
                  className="max-h-56 space-y-3 pr-1"
                >
                  {groupedDelegablePermissions.map(([groupName, groupPerms]) => (
                    <div key={groupName} className="space-y-1.5">
                      <div className="text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
                        {groupName}
                      </div>
                      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                        {groupPerms.map((info) => {
                          const checkboxId = `oauth-scope-${info.permission.replace(/[^a-z0-9]/gi, '-')}`;
                          return (
                            <div
                              key={info.permission}
                              className={`flex items-start gap-2 rounded-md border border-slate-200 px-2.5 py-1.5 text-xs ${
                                isScopeEditingLocked
                                  ? 'bg-slate-50/70 opacity-75'
                                  : 'hover:bg-slate-50'
                              }`}
                            >
                              <Checkbox
                                id={checkboxId}
                                checked={formScopes.includes(info.permission)}
                                disabled={isScopeEditingLocked}
                                onChange={() => toggleScope(info.permission)}
                              />
                              <label
                                htmlFor={checkboxId}
                                className={`min-w-0 flex-1 ${
                                  isScopeEditingLocked ? 'cursor-not-allowed' : 'cursor-pointer'
                                }`}
                              >
                                <span className="block font-mono text-[11px] font-medium text-slate-900">
                                  {info.permission}
                                </span>
                                <span className="block text-[11px] text-slate-500">
                                  {info.description}
                                </span>
                              </label>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </ScrollableRegion>
              )}
            </>
          )}
        </CheckboxGroup>
      </ModalDialog>

      {/* Rotate Secret Modal */}
      <ModalDialog
        open={rotatingApp !== null}
        onClose={closeRotateModal}
        labelledBy={rotateTitleId}
        initialFocusRef={rotateOverlapSelectRef}
        preventClose={rotateSecret.isPending}
        className="w-full max-w-md rounded-xl border border-slate-200 bg-white shadow-xl"
        header={
          <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
            <div className="flex items-center gap-2">
              <RefreshCw className="h-4 w-4 text-slate-700" aria-hidden="true" />
              <h3 id={rotateTitleId} className="text-base font-semibold text-slate-900">
                Rotate client secret
              </h3>
            </div>
            <button
              type="button"
              aria-label="Close rotate secret dialog"
              disabled={rotateSecret.isPending}
              onClick={closeRotateModal}
              className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        }
        formProps={{
          onSubmit: (e) => void handleConfirmRotate(e),
        }}
        bodyClassName="space-y-4 px-5 py-4"
        footer={
          <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-3.5">
            <OutlinedButton
              type="button"
              disabled={rotateSecret.isPending}
              onClick={closeRotateModal}
            >
              Cancel
            </OutlinedButton>
            <ActionButton
              type="submit"
              pending={rotateSecret.isPending}
              pendingAriaLabel="Rotating client secret…"
            >
              Rotate secret
            </ActionButton>
          </div>
        }
      >
        {rotateError && <InlineErrorAlert error={rotateError} />}

        <p className="text-xs text-slate-600">
          Generate a new client secret for{' '}
          <span className="font-mono font-semibold text-slate-900">{rotatingApp?.name}</span>.
          Choose an overlap window for zero-downtime secret rollouts, or select{' '}
          <span className="font-semibold">0 minutes</span> to invalidate the current secret
          immediately.
        </p>

        <FormField label="Overlap window" id="oauth-rotate-overlap">
          {(controlProps) => (
            <Select
              {...controlProps}
              ref={rotateOverlapSelectRef}
              value={String(overlapMinutes)}
              onChange={(e) => setOverlapMinutes(Number.parseInt(e.target.value, 10))}
            >
              {OVERLAP_PRESETS.map((mins) => (
                <option key={mins} value={String(mins)}>
                  {mins === 0 ? '0 minutes (invalidate immediately)' : `${mins} minutes`}
                </option>
              ))}
            </Select>
          )}
        </FormField>
      </ModalDialog>

      {/* Revoke Confirmation Modal */}
      <ModalDialog
        open={revokingApp !== null}
        onClose={closeRevokeModal}
        labelledBy={revokeTitleId}
        initialFocusRef={revokeCancelButtonRef}
        returnFocusRef={createButtonRef}
        restoreFocusRef={revokeRestoreFocusRef}
        preventClose={revokeApp.isPending}
        className="w-full max-w-md rounded-xl border border-rose-200 bg-white shadow-xl"
        header={
          <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
            <div className="flex items-center gap-2 text-rose-800">
              <ShieldExclamationPoint className="h-4 w-4 shrink-0" aria-hidden="true" />
              <h3 id={revokeTitleId} className="text-base font-semibold">
                Revoke OAuth2 application
              </h3>
            </div>
            <button
              type="button"
              aria-label="Close revoke dialog"
              disabled={revokeApp.isPending}
              onClick={closeRevokeModal}
              className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        }
        bodyClassName="space-y-4 px-5 py-4"
        footer={
          <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-3.5">
            <OutlinedButton
              ref={revokeCancelButtonRef}
              type="button"
              disabled={revokeApp.isPending}
              onClick={closeRevokeModal}
            >
              Cancel
            </OutlinedButton>
            <ActionButton
              type="button"
              onClick={() => void handleConfirmRevoke()}
              pending={revokeApp.isPending}
              pendingAriaLabel="Revoking OAuth2 application…"
              className="bg-rose-700 text-white hover:bg-rose-800"
            >
              Revoke application
            </ActionButton>
          </div>
        }
      >
        {revokeError && <InlineErrorAlert error={revokeError} />}
        <p className="text-xs text-slate-600">
          Revoking{' '}
          <span className="font-mono font-semibold text-slate-900">{revokingApp?.name}</span> (
          <span className="font-mono">{revokingApp?.client_id}</span>) will immediately invalidate
          its client credentials and revoke all active bearer tokens minted by this application.
          This action cannot be undone.
        </p>
      </ModalDialog>
    </div>
  );
}
