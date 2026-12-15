import {
  memo,
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Lock,
  RefreshCw,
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
} from '../api/hooks';
import type { AuditEntry, PqcKeySummary, UserProfile } from '../api/types';
import { Checkbox, OutlinedButton, Select, TextInput } from '../components/FormControls';
import { LiveStatusRegion, LoadingStatus } from '../components/LiveStatusRegion';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { formatRoleLabel, useCurrentUser, useSession } from '../context/SessionContext';
import { triggerBlobDownload } from '../lib/export';
import { formatTimestamp } from '../lib/format';
import { shortFingerprint } from '../lib/pqcCommon';
import { verifyAuditEntriesInWorker, type ClientAuditVerifyResult } from '../lib/pqcVerifyClient';

const AUDIT_PAGE_SIZE = 100;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const AUDIT_ACTION_OPTIONS: readonly string[] = [
  'audit.export',
  'auth.login',
  'auth.logout',
  'auth.password_changed',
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
  'discovery.complete',
  'discovery.enqueue',
  'discovery.fail',
  'key.create',
  'key.rotate',
  'pipeline.create',
  'pipeline.delete',
  'pipeline.schedule.skipped',
  'pipeline.schedule.update',
  'pipeline.update',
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
  'sample.preview_unmasked',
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
  'api_token',
  'audit_log',
  'classification',
  'classification_rule_pack',
  'column',
  'connection',
  'discovery_job',
  'doc',
  'glossary',
  'pipeline',
  'policy',
  'policy_version',
  'pqc_key',
  'role',
  'run',
  'sample',
  'schema_change',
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

export function SecurityAuditScreen() {
  const currentUser = useCurrentUser();
  const { hasPermission } = useSession();

  const canManageKeys = hasPermission('keys:manage');
  const canReadAudit = hasPermission('audit:read');
  const canReadUsers = hasPermission('users:manage');
  const canReadRoles = canReadUsers || hasPermission('roles:manage');

  const pqcKeysQuery = usePqcKeys();
  const rotateKeys = useRotatePqcKeys();
  const rolesQuery = useRoles(canReadRoles);
  const usersQuery = useUsers(canReadUsers);
  const [auditOffset, setAuditOffset] = useState(0);
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [resourceFilter, setResourceFilter] = useState('');
  const [actorIdFilter, setActorIdFilter] = useState('');
  const [actorRoleFilter, setActorRoleFilter] = useState('');
  const [resourceIdFilter, setResourceIdFilter] = useState('');
  const [selectedEntry, setSelectedEntry] = useState<AuditEntry | null>(null);
  const lastSelectedTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportTruncatedNotice, setExportTruncatedNotice] = useState<string | null>(null);
  const [exportingFormat, setExportingFormat] = useState<'csv' | 'json' | null>(null);

  const dateRangeInvalid = Boolean(startDate && endDate && startDate > endDate);
  const trimmedActorId = actorIdFilter.trim();
  const actorIdInvalid = Boolean(trimmedActorId && !UUID_PATTERN.test(trimmedActorId));
  const activeFilters = useMemo(
    () => ({
      actor_id: !actorIdInvalid && trimmedActorId ? trimmedActorId : undefined,
      action: actionFilter.trim() || undefined,
      resource_kind: resourceFilter || undefined,
      resource_id: resourceIdFilter.trim() || undefined,
      actor_role: actorRoleFilter || undefined,
      from: startDate ? `${startDate}T00:00:00Z` : undefined,
      to: endDate ? `${endDate}T23:59:59.999Z` : undefined,
    }),
    [
      actorIdInvalid,
      trimmedActorId,
      actionFilter,
      resourceFilter,
      resourceIdFilter,
      actorRoleFilter,
      startDate,
      endDate,
    ],
  );
  const hasActiveFilters = Boolean(
    startDate ||
    endDate ||
    actionFilter.trim() ||
    resourceFilter ||
    trimmedActorId ||
    actorRoleFilter ||
    resourceIdFilter.trim(),
  );

  const auditQuery = useAuditLog(canReadAudit && !dateRangeInvalid && !actorIdInvalid, {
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
    setClientVerifyResult(null);
    setClientVerifyError(null);
  };

  const resetAuditFilters = () => {
    abortClientVerify();
    setStartDate('');
    setEndDate('');
    setActionFilter('');
    setResourceFilter('');
    setActorIdFilter('');
    setActorRoleFilter('');
    setResourceIdFilter('');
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

  const handleFilterByActor = useCallback((actorId: string) => {
    abortClientVerify();
    setActorIdFilter(actorId);
    setAuditOffset(0);
    setClientVerifyResult(null);
    setClientVerifyError(null);
    setExportError(null);
    setExportTruncatedNotice(null);
  }, []);

  const handleFilterByResource = useCallback((resourceKind: string, resourceId: string) => {
    abortClientVerify();
    setResourceFilter(resourceKind);
    setResourceIdFilter(resourceId);
    setAuditOffset(0);
    setClientVerifyResult(null);
    setClientVerifyError(null);
    setExportError(null);
    setExportTruncatedNotice(null);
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
    }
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

      {!canManageKeys && !canReadAudit ? (
        <section className="rounded-2xl border border-slate-200 bg-white p-6 space-y-4">
          <div className="flex items-start gap-3">
            <Lock className="h-5 w-5 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Security &amp; audit permissions required
              </h2>
              <p className="mt-1 text-sm text-slate-600">
                Inspecting audit logs or rotating post-quantum keys requires{' '}
                <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">
                  audit:read
                </code>{' '}
                or{' '}
                <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">
                  keys:manage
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
        <>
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
                Generates fresh NIST FIPS 203/204 keypairs immediately. Historical ML-DSA-65
                verifying keys remain archived for continuous audit verification.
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
              </div>

              <div>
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
                        id="audit-filter-action"
                        type="search"
                        list="audit-action-options"
                        placeholder="All actions or prefix, e.g. policy."
                        value={actionFilter}
                        onChange={(e) => updateFilter(setActionFilter)(e.target.value)}
                        className="h-9 w-full rounded-lg px-2.5 py-1 text-xs"
                      />
                      <datalist id="audit-action-options">
                        {AUDIT_ACTION_OPTIONS.map((act) => (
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
                        id="audit-filter-resource"
                        value={resourceFilter}
                        onChange={(e) => updateFilter(setResourceFilter)(e.target.value)}
                        className="h-9 w-full rounded-lg px-2.5 py-1 text-xs"
                      >
                        <option value="">All resources</option>
                        {AUDIT_RESOURCE_OPTIONS.map((res) => (
                          <option key={res} value={res}>
                            {res}
                          </option>
                        ))}
                      </Select>
                    </div>
                  </div>

                  {/* Row 2: Actor, Actor role, Resource ID, Reset filters */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
                    <div>
                      <label
                        htmlFor="audit-filter-actor"
                        className="block text-[11px] font-medium text-slate-600 mb-1"
                      >
                        Actor
                      </label>
                      {canReadUsers ? (
                        <Select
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
                            id="audit-filter-actor"
                            type="text"
                            placeholder="Actor UUID"
                            value={actorIdFilter}
                            onChange={(e) => updateFilter(setActorIdFilter)(e.target.value)}
                            aria-invalid={actorIdInvalid || undefined}
                            aria-describedby={
                              actorIdInvalid ? 'audit-filter-actor-error' : undefined
                            }
                            className={`h-9 w-full rounded-lg px-2.5 py-1 text-xs font-mono ${
                              actorIdInvalid ? 'border-rose-600' : ''
                            }`}
                          />
                          {actorIdInvalid && (
                            <p
                              id="audit-filter-actor-error"
                              role="alert"
                              className="mt-1 text-[11px] text-rose-700"
                            >
                              Enter a valid actor UUID (8-4-4-4-12 hex format).
                            </p>
                          )}
                        </>
                      )}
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
                    <div>
                      <label
                        htmlFor="audit-filter-resource-id"
                        className="block text-[11px] font-medium text-slate-600 mb-1"
                      >
                        Resource ID
                      </label>
                      <TextInput
                        id="audit-filter-resource-id"
                        type="text"
                        placeholder="Exact resource ID or UUID"
                        value={resourceIdFilter}
                        onChange={(e) => updateFilter(setResourceIdFilter)(e.target.value)}
                        className="h-9 w-full rounded-lg px-2.5 py-1 text-xs font-mono"
                      />
                    </div>
                    <div className="flex justify-end pb-1.5">
                      <button
                        type="button"
                        onClick={resetAuditFilters}
                        disabled={!hasActiveFilters && auditOffset === 0}
                        className="text-xs font-medium text-slate-600 hover:text-indigo-700 hover:underline disabled:opacity-50"
                      >
                        Reset filters
                      </button>
                    </div>
                  </div>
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

                {isScopedClientVerify && !dateRangeInvalid && !actorIdInvalid && (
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

              <div
                className={
                  selectedEntry ? 'grid grid-cols-1 lg:grid-cols-12 gap-5 items-start' : undefined
                }
              >
                <div className={selectedEntry ? 'lg:col-span-7 space-y-4' : 'space-y-4'}>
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
                        selectedEntryId={selectedEntry?.id ?? null}
                        usersById={usersById}
                        onSelectEntry={handleSelectEntry}
                      />

                      {isPartialPage && (
                        <nav
                          aria-label="Audit log pagination"
                          className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-3 text-xs text-slate-600"
                        >
                          <span>
                            Page <strong>{currentPage}</strong> of <strong>{totalPages}</strong> ·
                            Showing {rangeStart}–{rangeEnd} of {totalEntries} entries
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
                </div>

                {selectedEntry && (
                  <div className="lg:col-span-5 lg:sticky lg:top-4">
                    <AuditEventDetailDrawer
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
          )}
        </>
      )}
    </div>
  );
}

const AuditEntriesList = memo(function AuditEntriesList({
  entries,
  verifiedBySeq,
  selectedEntryId,
  usersById,
  onSelectEntry,
}: {
  entries: readonly AuditEntry[];
  verifiedBySeq: ReadonlyMap<number, boolean> | undefined;
  selectedEntryId: string | null;
  usersById: ReadonlyMap<string, Pick<UserProfile, 'id' | 'username' | 'display_name' | 'roles'>>;
  onSelectEntry: (entry: AuditEntry, trigger: HTMLButtonElement) => void;
}) {
  return (
    <div className="space-y-2">
      {entries.map((entry) => (
        <AuditEntryRow
          key={entry.id}
          entry={entry}
          verifiedLocally={verifiedBySeq?.get(entry.seq)}
          isSelected={selectedEntryId === entry.id}
          actorUsername={entry.actor_id ? (usersById.get(entry.actor_id)?.username ?? null) : null}
          onSelect={onSelectEntry}
        />
      ))}
    </div>
  );
});

const AuditEntryRow = memo(function AuditEntryRow({
  entry,
  verifiedLocally,
  isSelected,
  actorUsername,
  onSelect,
}: {
  entry: AuditEntry;
  verifiedLocally: boolean | undefined;
  isSelected: boolean;
  actorUsername: string | null;
  onSelect: (entry: AuditEntry, trigger: HTMLButtonElement) => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={isSelected}
      onClick={(e) => onSelect(entry, e.currentTarget)}
      style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 64px' }}
      className={`w-full text-left rounded-xl border p-3 flex flex-wrap items-center justify-between gap-2 text-xs transition-colors ${
        isSelected
          ? 'border-emerald-600 bg-emerald-50/40 ring-1 ring-emerald-500/20'
          : 'border-slate-200 bg-slate-50/60 hover:border-slate-300 hover:bg-slate-50'
      }`}
    >
      <div className="min-w-0 space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono font-semibold text-slate-500">#{entry.seq}</span>
          <span className="font-mono font-semibold text-slate-900">{entry.action}</span>
          {actorUsername && <span className="font-medium text-slate-700">{actorUsername}</span>}
          <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[11px] text-slate-700">
            {formatRoleLabel(entry.actor_role)}
          </span>
          <span className="text-slate-500">
            {entry.resource_kind} ·{' '}
            <span className="font-mono">
              {entry.resource_id.length > 12
                ? `${entry.resource_id.slice(0, 12)}…`
                : entry.resource_id}
            </span>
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
    </button>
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
  const drawerRef = useRef<HTMLElement>(null);
  const [copiedField, setCopiedField] = useState<'json' | 'actor_id' | 'resource_id' | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  // Move focus into the drawer on open or entry switch for keyboard/screen-reader accessibility.
  useEffect(() => {
    drawerRef.current?.focus();
  }, [entry.id]);

  // Dismiss drawer on Escape; ignore already-handled events.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const copyText = async (field: 'json' | 'actor_id' | 'resource_id', value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedField(null);
        copyTimerRef.current = null;
      }, 2000);
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  };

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
      className="rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden focus:outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-indigo-600"
    >
      {/* Drawer Header */}
      <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-slate-200 bg-slate-50/70">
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
      <div className="p-4 space-y-4 text-xs">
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
            <pre
              data-testid="audit-event-metadata-json"
              className="bg-slate-50 border border-slate-200 rounded-lg p-3 font-mono text-[11px] text-slate-800 overflow-x-auto leading-relaxed"
            >
              {formattedMetadata}
            </pre>
          ) : (
            <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
              No event metadata recorded.
            </p>
          )}
        </div>
      </div>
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
