import { useCallback, useRef, useState, type SubmitEvent } from 'react';
import { AlertTriangle, Check, Copy, KeyRound, Plus, RefreshCw, ShieldAlert } from 'lucide-react';
import { errorMessage } from '../api/client';
import { useKeys, useRotateKey } from '../api/hooks';
import type { SecretRef } from '../api/types';
import { AsyncSection } from '../components/AsyncSection';
import { CreateSecretDialog, type SecretPurposeValue } from '../components/CreateSecretDialog';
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

  const [createOpen, setCreateOpen] = useState(false);
  const [createDefaultPurpose, setCreateDefaultPurpose] =
    useState<SecretPurposeValue>('tokenization');

  const [rotatingSecret, setRotatingSecret] = useState<SecretRef | null>(null);
  const [rotateKekId, setRotateKekId] = useState('');
  const [rotateReason, setRotateReason] = useState('');
  const [rotateFieldErrors, setRotateFieldErrors] = useState<{
    kekId?: string;
    reason?: string;
  }>({});
  const [rotateError, setRotateError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [createdSecretBanner, setCreatedSecretBanner] = useState<Pick<
    SecretRef,
    'id' | 'name'
  > | null>(null);
  const keysHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const rotateKekInputRef = useRef<HTMLInputElement | null>(null);
  const { copiedValue: copiedSecretId, copy: copySecretValue } = useCopyFeedback();

  const handleCopySecretId = useCallback(
    (secret: Pick<SecretRef, 'id' | 'name'>) => {
      copySecretValue(secret.id);
      setCreatedSecretBanner(null);
      setStatusMessage(`Copied secret ID for "${secret.name}" (${secret.id}).`);
    },
    [copySecretValue],
  );

  const closeRotateModal = useCallback(() => {
    setRotatingSecret(null);
  }, []);

  const openRotateModal = (secret: SecretRef) => {
    setRotatingSecret(secret);
    setRotateKekId(secret.kek_id);
    setRotateReason('');
    setRotateFieldErrors({});
    setRotateError(null);
  };

  const handleRotateSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!rotatingSecret) return;
    const nextFieldErrors: { kekId?: string; reason?: string } = {};
    if (!rotateKekId.trim()) {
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
          kek_id: rotateKekId.trim(),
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
                      <th scope="col" className="px-3 py-2.5 text-right">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {secrets.map((secret) => (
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
                              aria-label={`Copy secret ID for ${secret.name}`}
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
                        <td className="px-3 py-3 text-right whitespace-nowrap">
                          <OutlinedButton
                            disabled={!canManageKeys}
                            disabledReason="Rotating keys requires the Admin role."
                            onClick={() => openRotateModal(secret)}
                            aria-label={`Rotate key ${secret.name}`}
                            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap"
                          >
                            <RefreshCw className="h-3 w-3" aria-hidden="true" />
                            Rotate
                          </OutlinedButton>
                        </td>
                      </tr>
                    ))}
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
                  <div className="flex items-start gap-2.5 rounded-lg border border-amber-600 bg-amber-50 p-3 text-xs text-amber-900">
                    <AlertTriangle
                      className="h-4 w-4 text-amber-700 shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                    <div>
                      <p className="font-semibold">
                        {rotatingSecret.purpose === 'tokenization'
                          ? 'Warning: Rotating a tokenization key breaks join continuity'
                          : 'Key Rotation Notice'}
                      </p>
                      <p className="mt-0.5">
                        {rotatingSecret.purpose === 'tokenization'
                          ? 'Rotating a tokenization key breaks join continuity with earlier loads (ADR 0008). Existing tokenized values in lower environments will no longer join with newly loaded rows.'
                          : 'Rotating increments the key version and re-wraps the DEK under the specified KEK ID. This action is recorded in the signed audit log.'}
                      </p>
                    </div>
                  </div>

                  <FormField
                    id="rotate-kek-id"
                    label="Target KEK ID"
                    error={rotateFieldErrors.kekId}
                  >
                    {(controlProps) => (
                      <TextInput
                        ref={rotateKekInputRef}
                        {...controlProps}
                        type="text"
                        required
                        value={rotateKekId}
                        onChange={(e) => {
                          setRotateKekId(e.target.value);
                          if (rotateFieldErrors.kekId) {
                            setRotateFieldErrors((prev) => ({ ...prev, kekId: undefined }));
                          }
                        }}
                        placeholder="kek-primary-2027"
                        className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                      />
                    )}
                  </FormField>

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
                      className="rounded-full bg-amber-700! hover:bg-amber-800! px-3.5 py-1.5 text-xs font-semibold"
                    >
                      Confirm Rotation
                    </ActionButton>
                  </div>
                </form>
              </>
            )}
          </ModalDialog>
        </div>
      )}
    </div>
  );
}
