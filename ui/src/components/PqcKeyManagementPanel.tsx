import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import { AlertTriangle, RefreshCw, ShieldCheck } from 'lucide-react';
import { errorMessage } from '../api/client';
import { usePqcKeys, useRotatePqcKeys } from '../api/hooks';
import type { PqcKeySummary } from '../api/types';
import {
  ActionButton,
  Checkbox,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  TextInput,
  focusFieldById,
} from './FormControls';
import { LiveStatusRegion, LoadingStatus } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';
import { QueryErrorBanner } from './QueryErrorBanner';
import { useSession } from '../context/SessionContext';
import type { RegisterDirtyGuard } from '../lib/dirtyGuard';
import { formatTimestamp } from '../lib/format';
import { shortFingerprint } from '../lib/pqcCommon';

export interface PqcKeyManagementPanelProps {
  onRegisterDirtyGuard?: RegisterDirtyGuard;
}

export function PqcKeyManagementPanel({ onRegisterDirtyGuard }: PqcKeyManagementPanelProps = {}) {
  const { hasPermission } = useSession();
  const canManageKeys = hasPermission('keys:manage');
  const canViewPqcKeys = hasPermission('keys:read') || canManageKeys || hasPermission('audit:read');

  const pqcKeysQuery = usePqcKeys({ enabled: canViewPqcKeys });
  const rotateKeys = useRotatePqcKeys();

  const [rotateReason, setRotateReason] = useState('');
  const [rotateReasonError, setRotateReasonError] = useState<string | null>(null);
  const [rotateKem, setRotateKem] = useState(true);
  const [rotateSigning, setRotateSigning] = useState(true);
  const [confirmRotateOpen, setConfirmRotateOpen] = useState(false);
  const [rotateModalError, setRotateModalError] = useState<string | null>(null);
  const [rotateFeedback, setRotateFeedback] = useState<{
    kind: 'ok' | 'err';
    text: string;
  } | null>(null);
  const cancelRotateModalRef = useRef<HTMLButtonElement | null>(null);

  const isDirty = canManageKeys && rotateReason.trim().length > 0;

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!isDirty) {
      onRegisterDirtyGuard(null);
      return;
    }
    onRegisterDirtyGuard({
      title: 'Unsaved PQC rotation form',
      description:
        'You have an unsubmitted post-quantum key rotation justification. Discard it before leaving?',
      discardLabel: 'Discard changes',
      canSave: false,
      saveDisabledReason: 'Submit and confirm the rotation form before rotating global PQC keys.',
      save: () => Promise.resolve(),
      discard: () => {
        setRotateReason('');
        setRotateReasonError(null);
        setRotateKem(true);
        setRotateSigning(true);
        setConfirmRotateOpen(false);
        setRotateModalError(null);
      },
    });
    return () => {
      onRegisterDirtyGuard(null);
    };
  }, [isDirty, onRegisterDirtyGuard]);

  const pqcKeys = pqcKeysQuery.data;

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
    try {
      const updated = await rotateKeys.mutateAsync({
        reason: rotateReason.trim(),
        rotate_kem: rotateKem,
        rotate_signing: rotateSigning,
      });
      setConfirmRotateOpen(false);
      setRotateReason('');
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

  return (
    <div className="space-y-4">
      {canViewPqcKeys && pqcKeys && !pqcKeysQuery.isLoading && !pqcKeysQuery.error && (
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

      {canViewPqcKeys &&
        (pqcKeysQuery.isLoading ? (
          <LoadingStatus as="p" className="text-sm text-slate-600">
            Loading post-quantum keys…
          </LoadingStatus>
        ) : (
          pqcKeysQuery.error && (
            <QueryErrorBanner
              error={pqcKeysQuery.error}
              title="Unable to load post-quantum keys."
              fallback="The server did not respond. Active post-quantum key details are unavailable."
              onRetry={() => void pqcKeysQuery.refetch()}
              isRetrying={pqcKeysQuery.isFetching}
              testId="pqc-keys-error-banner"
            />
          )
        ))}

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
              <h3 id="pqc-rotate-dialog-title" className="text-sm font-semibold text-slate-900">
                Confirm Global Post-Quantum Key Rotation
              </h3>
              <p id="pqc-rotate-dialog-description" className="mt-0.5 text-xs text-slate-500">
                Review the cryptographic keypairs affected before replacing active global keys.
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
                    Fresh NIST FIPS 203/204 keypairs take effect immediately for all new operations.
                    Retired ML-DSA-65 verifying keys remain archived so historical audit entries and
                    unexpired sessions verify cleanly.
                  </p>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="text-xs font-semibold text-slate-700">Selected keypairs</div>
                <ul className="space-y-1.5 text-xs text-slate-700">
                  {rotateKem && (
                    <li className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                      <span className="font-mono font-semibold text-slate-900">ML-KEM-768</span> —
                      Credential encapsulation
                      {pqcKeys && (
                        <span className="block font-mono text-[11px] text-slate-500 mt-0.5">
                          Current active key: {pqcKeys.credential_kem.key_id}
                        </span>
                      )}
                    </li>
                  )}
                  {rotateSigning && (
                    <li className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                      <span className="font-mono font-semibold text-slate-900">ML-DSA-65</span> —
                      Audit log &amp; bearer token signing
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
                <div className="text-xs font-semibold text-slate-700">Audit justification</div>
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
