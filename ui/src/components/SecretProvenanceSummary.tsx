import type { SecretRef, SecretStorageBackend } from '../api/types';
import {
  formatSecretBackendLabel,
  getSecretBackendBadgeClass,
  isExternalStorageBackend,
  truncateExternalRef,
} from '../lib/secretMetadata';
import { DetailPopover } from './DetailPopover';

export function SecretBackendBadge({
  backend,
  className = '',
}: {
  backend: SecretStorageBackend | undefined | null;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${getSecretBackendBadgeClass(backend)} ${className}`.trim()}
    >
      {formatSecretBackendLabel(backend)}
    </span>
  );
}

export function SecretProvenanceSummary({
  secret,
  compact = false,
  className = '',
}: {
  secret:
    | (Pick<SecretRef, 'name' | 'external_ref'> & {
        storage_backend?: SecretStorageBackend | null;
      })
    | undefined;
  compact?: boolean;
  className?: string;
}) {
  if (!secret) return null;

  const isExternal = isExternalStorageBackend(secret.storage_backend);
  const backendLabel = formatSecretBackendLabel(secret.storage_backend);
  const externalRef = isExternal && secret.external_ref?.trim() ? secret.external_ref.trim() : null;

  return (
    <div
      data-testid="secret-provenance-summary"
      className={`mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-600 ${className}`.trim()}
    >
      <SecretBackendBadge backend={secret.storage_backend} />
      {externalRef && (
        <DetailPopover
          heading="External reference"
          content={externalRef}
          ariaLabel={`External reference for ${secret.name}`}
          contentMonospace
          triggerClassName="inline-flex max-w-full items-center rounded-xs font-mono text-[11px] text-slate-700 hover:text-slate-900 underline decoration-dotted decoration-slate-400 underline-offset-2 cursor-pointer"
        >
          <code className="font-mono">{truncateExternalRef(externalRef)}</code>
        </DetailPopover>
      )}
      {!compact && (
        <span className="text-slate-500">
          {isExternal
            ? `Unbak stores only a reference pointer; resolved from ${backendLabel} at runtime.`
            : 'Envelope-encrypted in Unbak under UNBAK_KEK_FILE.'}
        </span>
      )}
    </div>
  );
}
