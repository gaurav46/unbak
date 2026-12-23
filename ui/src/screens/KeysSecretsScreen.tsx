import { useCallback, useRef, useState, type SubmitEvent } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Info,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import { useDeleteKey, useKeyMetadata, useKeys, useRotateKey } from '../api/hooks';
import type { SecretRef } from '../api/types';
import { AsyncSection } from '../components/AsyncSection';
import { CreateSecretDialog, type SecretPurposeValue } from '../components/CreateSecretDialog';
import { EditSecretDialog, formatUsageChipLabel } from '../components/EditSecretDialog';
import { EmptyState } from '../components/EmptyState';
import {
  ActionButton,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  TextInput,
  focusFieldById,
} from '../components/FormControls';
import { LiveStatusRegion } from '../components/LiveStatusRegion';
import { ModalDialog } from '../components/ModalDialog';
import { PermissionNotice } from '../components/PermissionNotice';
import { ScrollableRegion } from '../components/ScrollableRegion';
import { useSession } from '../context/SessionContext';
import { formatTimestamp } from '../lib/format';
import { useCopyFeedback } from '../lib/useCopyFeedback';

function truncateSecretId(id: string): string {
  return id.length > 13 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

function purposeBadgeClass(purpose: string): string {
  switch (purpose) {
    case 'tokenization':
      return 'bg-indigo-50 text-indigo-800 border-indigo-200';
    case 'connection_credential':
      return 'bg-emerald-50 text-emerald-800 border-emerald-200';
    case 'webhook_signing':
      return 'bg-violet-50 text-violet-800 border-violet-200';
    case 'date_shift':
    case 'fake_seed':
      return 'bg-sky-50 text-sky-800 border-sky-200';
    default:
      return 'bg-slate-100 text-slate-700 border-slate-200';
  }
}

export function KeysSecretsScreen() {
  const { hasPermission } = useSession();
  const canReadKeys = hasPermission('keys:read');
  const canManageKeys = hasPermission('keys:manage');

  const keysQuery = useKeys(canReadKeys);
  const rotateKey = useRotateKey();
  const deleteKey = useDeleteKey();

  const [createOpen, setCreateOpen] = useState(false);
  const [createDefaultPurpose, setCreateDefaultPurpose] =
    useState<SecretPurposeValue>('tokenization');

  const [editingSecret, setEditingSecret] = useState<SecretRef | null>(null);
  const [deletingSecret, setDeletingSecret] = useState<SecretRef | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [rotatingSecret, setRotatingSecret] = useState<SecretRef | null>(null);
  const [rotateKekId, setRotateKekId] = useState('');
  const [rotateKekIdTouched, setRotateKekIdTouched] = useState(false);
  const [rotateReason, setRotateReason] = useState('');
  const [rotateFieldErrors, setRotateFieldErrors] = useState<{
    kekId?: string;
    reason?: string;
  }>({});
  const [rotateError, setRotateError] = useState<string | null>(null);
  const rotateKeyMetadata = useKeyMetadata(rotatingSecret !== null);
  const activeKekId = rotateKeyMetadata.data?.active_kek_id ?? '';
  const displayedRotateKekId = rotateKekIdTouched
    ? rotateKekId
    : activeKekId || rotatingSecret?.kek_id || '';
  const isSameKekRotation = Boolean(
    rotatingSecret && displayedRotateKekId.trim() === rotatingSecret.kek_id,
  );
  const showUseActiveKek = Boolean(activeKekId && displayedRotateKekId.trim() !== activeKekId);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [createdSecretBanner, setCreatedSecretBanner] = useState<Pick<
    SecretRef,
    'id' | 'name'
  > | null>(null);
  const keysHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const rotateKekInputRef = useRef<HTMLInputElement | null>(null);
  const deleteCancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const { copiedValue: copiedSecretId, copy: copySecretValue } = useCopyFeedback();

  const handleCopySecretId = useCallback(
    (secret: Pick<SecretRef, 'id' | 'name'>) => {
      void copySecretValue(secret.id);
      setCreatedSecretBanner(null);
      setStatusMessage(`Copied secret ID for "${secret.name}" (${secret.id}).`);
    },
    [copySecretValue],
  );

  const closeEditModal = useCallback(() => {
    setEditingSecret(null);
  }, []);

  const closeDeleteModal = useCallback(() => {
    setDeletingSecret(null);
    setDeleteError(null);
  }, []);

  const openDeleteModal = (secret: SecretRef) => {
    setDeletingSecret(secret);
    setDeleteError(null);
  };

  const handleDeleteConfirm = () => {
    if (!deletingSecret) return;
    setDeleteError(null);
    deleteKey.mutate(deletingSecret.id, {
      onSuccess: () => {
        setCreatedSecretBanner(null);
        setStatusMessage(`Deleted "${deletingSecret.name}".`);
        setDeletingSecret(null);
      },
      onError: (err) => setDeleteError(errorMessage(err)),
    });
  };

  const closeRotateModal = useCallback(() => {
    setRotatingSecret(null);
  }, []);

  const openRotateModal = (secret: SecretRef) => {
    setRotatingSecret(secret);
    setRotateKekId('');
    setRotateKekIdTouched(false);
    setRotateReason('');
    setRotateFieldErrors({});
    setRotateError(null);
  };

  const handleRotateSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!rotatingSecret) return;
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
          setStatusMessage(
            `Rotated "${updated.name}" to v${updated.version} under KEK ${updated.kek_id}.`,
          );
          setRotatingSecret(null);
        },
        onError: (err) => setRotateError(errorMessage(err)),
      },
    );
  };

  const secrets = [...(keysQuery.data ?? [])].sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="space-y-6">
      {!canReadKeys ? (
        <section
          aria-labelledby="keys-denied-heading"
          className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
        >
          <div className="flex items-start gap-3">
            <ShieldAlert className="h-5 w-5 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <h2 id="keys-denied-heading" className="text-base font-semibold text-slate-900">
                Key Metadata Access Restricted
              </h2>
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
            tone="success"
            testId="keys-status-region"
            className="mb-6"
            returnFocusRef={keysHeadingRef}
            action={
              createdSecretBanner
                ? {
                    label: 'Copy ID',
                    onClick: () => handleCopySecretId(createdSecretBanner),
                  }
                : undefined
            }
            onDismiss={() => {
              setStatusMessage(null);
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
                  <h2
                    id="keys-heading"
                    ref={keysHeadingRef}
                    tabIndex={-1}
                    className="text-base font-semibold text-slate-900 focus:outline-none focus-visible:outline-2 focus-visible:outline-solid"
                  >
                    Envelope-Encrypted Keys &amp; Secrets
                  </h2>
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
                  className="rounded-full px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0"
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
              loadingClassName="px-5 py-6"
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
              <ScrollableRegion ariaLabel="Keys and secrets table">
                <table className="min-w-full text-left text-xs">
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
                        KEK ID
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
                    {secrets.map((secret) => {
                      const usedBy = secret.used_by ?? [];
                      return (
                        <tr key={secret.id} className="hover:bg-slate-50/70">
                          <td className="px-3 py-3 font-mono font-semibold text-slate-900">
                            {secret.name}
                          </td>
                          <td className="px-3 py-3 whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              <code
                                className="font-mono text-[11px] text-slate-700"
                                title={secret.id}
                              >
                                {truncateSecretId(secret.id)}
                              </code>
                              <button
                                type="button"
                                onClick={() => handleCopySecretId(secret)}
                                aria-label={
                                  copiedSecretId === secret.id
                                    ? `Copied ID for secret ${secret.name}`
                                    : `Copy ID for secret ${secret.name}`
                                }
                                className="inline-flex items-center gap-1 rounded-md border border-outline bg-white px-1.5 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-teal-700"
                              >
                                {copiedSecretId === secret.id ? (
                                  <Check className="h-3 w-3 text-emerald-700" aria-hidden="true" />
                                ) : (
                                  <Copy className="h-3 w-3 text-slate-500" aria-hidden="true" />
                                )}
                                <span>{copiedSecretId === secret.id ? 'Copied' : 'Copy ID'}</span>
                              </button>
                            </div>
                          </td>
                          <td className="px-3 py-3 whitespace-nowrap">
                            <span
                              className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium ${purposeBadgeClass(secret.purpose)}`}
                            >
                              {secret.purpose}
                            </span>
                          </td>
                          <td className="px-3 py-3 font-mono text-slate-700 whitespace-nowrap">
                            {secret.kek_id}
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
                                  <span
                                    key={`${usage.resource_kind}:${usage.resource_id}`}
                                    className="inline-flex rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700 whitespace-nowrap"
                                  >
                                    {formatUsageChipLabel(usage)}
                                  </span>
                                ))}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center justify-end gap-1">
                              <OutlinedButton
                                disabled={!canManageKeys}
                                disabledReason="Editing keys and secrets requires the Admin role."
                                onClick={() => setEditingSecret(secret)}
                                aria-label={`Edit secret ${secret.name}`}
                                className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-semibold whitespace-nowrap"
                              >
                                <Pencil className="h-3 w-3" aria-hidden="true" />
                                Edit
                              </OutlinedButton>
                              <OutlinedButton
                                disabled={!canManageKeys}
                                disabledReason="Rotating keys requires the Admin role."
                                onClick={() => openRotateModal(secret)}
                                aria-label={`Rotate key ${secret.name}`}
                                className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-semibold whitespace-nowrap"
                              >
                                <RefreshCw className="h-3 w-3" aria-hidden="true" />
                                Rotate
                              </OutlinedButton>
                              <OutlinedButton
                                disabled={!canManageKeys}
                                disabledReason="Deleting keys and secrets requires the Admin role."
                                onClick={() => openDeleteModal(secret)}
                                aria-label={`Delete secret ${secret.name}`}
                                className="inline-flex items-center gap-1 rounded-full border-rose-200! px-2 py-1 text-[11px] font-semibold text-rose-700! hover:bg-rose-50! whitespace-nowrap"
                              >
                                <Trash2 className="h-3 w-3" aria-hidden="true" />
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
            </AsyncSection>
          </section>

          <CreateSecretDialog
            open={createOpen}
            defaultPurpose={createDefaultPurpose}
            title="Create Envelope-Encrypted Key or Secret"
            onClose={() => setCreateOpen(false)}
            onCreated={(created) => {
              setCreateOpen(false);
              setCreatedSecretBanner({ id: created.id, name: created.name });
              setStatusMessage(
                `Created "${created.name}" (${created.purpose}, v${created.version}) · Secret ID: ${created.id}`,
              );
            }}
          />

          <EditSecretDialog
            secret={editingSecret}
            onClose={closeEditModal}
            onUpdated={(updated, valueUpdated) => {
              setEditingSecret(null);
              setCreatedSecretBanner(null);
              setStatusMessage(
                valueUpdated
                  ? `Updated "${updated.name}" to v${updated.version} with a newly encrypted secret value.`
                  : `Updated "${updated.name}" metadata.`,
              );
            }}
          />

          <ModalDialog
            open={rotatingSecret !== null}
            onClose={closeRotateModal}
            labelledBy="rotate-key-dialog-title"
            initialFocusRef={rotateKekInputRef}
            preventClose={rotateKey.isPending}
          >
            {rotatingSecret && (
              <>
                <div className="border-b border-slate-200 px-5 py-3.5">
                  <h3 id="rotate-key-dialog-title" className="text-sm font-semibold text-slate-900">
                    Rotate Key: <span className="font-mono">{rotatingSecret.name}</span>
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Current version v{rotatingSecret.version} · Purpose: {rotatingSecret.purpose}
                  </p>
                </div>

                <form
                  noValidate
                  onSubmit={handleRotateSubmit}
                  aria-label="Confirm key rotation"
                  className="space-y-3.5 px-5 py-4"
                >
                  <div className="flex items-start gap-2.5 rounded-lg border border-indigo-200 bg-indigo-50 p-3 text-xs text-indigo-900">
                    <Info className="h-4 w-4 text-indigo-700 shrink-0 mt-0.5" aria-hidden="true" />
                    <div>
                      <p className="font-semibold">DEK Re-wrap Notice</p>
                      <p className="mt-0.5">
                        Rotating re-wraps the DEK under the target KEK and increments the key
                        version. The underlying key material and tokenization join continuity remain
                        unchanged, and this action records a signed{' '}
                        <code className="font-mono">key.rotate</code> audit log entry.
                      </p>
                    </div>
                  </div>

                  <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700">
                    {(rotatingSecret.used_by ?? []).length === 0 ? (
                      <p className="text-slate-600">
                        No connections or sinks currently reference this secret.
                      </p>
                    ) : (
                      <div className="space-y-1.5">
                        <p className="font-medium text-slate-800">
                          Dependent resources ({(rotatingSecret.used_by ?? []).length})
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {(rotatingSecret.used_by ?? []).map((usage) => (
                            <span
                              key={`${usage.resource_kind}:${usage.resource_id}`}
                              className="inline-flex rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-[11px] font-medium text-slate-700"
                            >
                              {formatUsageChipLabel(usage)}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <dl className="flex flex-wrap items-center gap-x-4 gap-y-1">
                        <div>
                          <dt className="text-[11px] text-slate-500">Current KEK</dt>
                          <dd className="font-mono font-medium text-slate-900 break-all">
                            {rotatingSecret.kek_id}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-[11px] text-slate-500">Server active KEK</dt>
                          <dd className="font-mono font-medium text-slate-900 break-all">
                            {activeKekId ||
                              (rotateKeyMetadata.isLoading ? 'Loading…' : 'Unavailable')}
                          </dd>
                        </div>
                      </dl>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {activeKekId && (
                          <span
                            className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${
                              rotatingSecret.kek_id === activeKekId
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                                : 'border-indigo-200 bg-indigo-50 text-indigo-800'
                            }`}
                          >
                            {rotatingSecret.kek_id === activeKekId
                              ? 'Already on active KEK'
                              : 'Active KEK available'}
                          </span>
                        )}
                        {showUseActiveKek && (
                          <OutlinedButton
                            tone="primary"
                            onClick={() => {
                              setRotateKekIdTouched(true);
                              setRotateKekId(activeKekId);
                              if (rotateFieldErrors.kekId) {
                                setRotateFieldErrors((prev) => ({ ...prev, kekId: undefined }));
                              }
                              rotateKekInputRef.current?.focus();
                            }}
                            className="rounded-full px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap"
                          >
                            Use active KEK
                          </OutlinedButton>
                        )}
                      </div>
                    </div>
                  </div>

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
                        <AlertTriangle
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
                      className="rounded-full px-3.5 py-1.5 text-xs font-medium hover:bg-slate-100"
                    >
                      Cancel
                    </OutlinedButton>
                    <ActionButton
                      type="submit"
                      tone="primary"
                      pending={rotateKey.isPending}
                      pendingLabel="Rotating…"
                      className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
                    >
                      Confirm Rotation
                    </ActionButton>
                  </div>
                </form>
              </>
            )}
          </ModalDialog>

          <ModalDialog
            open={deletingSecret !== null}
            onClose={closeDeleteModal}
            labelledBy="delete-secret-dialog-title"
            initialFocusRef={deleteCancelBtnRef}
            preventClose={deleteKey.isPending}
          >
            {deletingSecret && (
              <>
                <div className="border-b border-slate-200 px-5 py-3.5">
                  <h3
                    id="delete-secret-dialog-title"
                    className="text-sm font-semibold text-slate-900"
                  >
                    Delete Secret: <span className="font-mono">{deletingSecret.name}</span>
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Current version v{deletingSecret.version} · Purpose: {deletingSecret.purpose}
                  </p>
                </div>

                <div className="space-y-4 px-5 py-4">
                  {(deletingSecret.used_by ?? []).length > 0 ? (
                    <div className="flex items-start gap-2.5 rounded-lg border border-rose-300 bg-rose-50 p-3 text-xs text-rose-900">
                      <AlertTriangle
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
                        <ul className="list-disc pl-4 space-y-1 font-medium">
                          {(deletingSecret.used_by ?? []).map((usage) => (
                            <li key={`${usage.resource_kind}:${usage.resource_id}`}>
                              {formatUsageChipLabel(usage)}
                            </li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  ) : (
                    <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
                      <p className="font-semibold">Confirm permanent deletion</p>
                      <p className="mt-1">
                        This secret is not referenced by any connection, sink, alert channel, or
                        policy. Deleting it removes its envelope-encrypted material and records a
                        signed <code className="font-mono">key.delete</code> audit entry.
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
                      className="rounded-full px-3.5 py-1.5 text-xs font-medium hover:bg-slate-100"
                    >
                      {(deletingSecret.used_by ?? []).length > 0 ? 'Close' : 'Cancel'}
                    </OutlinedButton>
                    {(deletingSecret.used_by ?? []).length === 0 && (
                      <ActionButton
                        type="button"
                        tone="danger"
                        pending={deleteKey.isPending}
                        pendingLabel="Deleting…"
                        onClick={handleDeleteConfirm}
                        className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
                      >
                        Delete Secret
                      </ActionButton>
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
}
