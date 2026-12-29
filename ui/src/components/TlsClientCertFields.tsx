import { useState } from 'react';
import { CircleCheck, Lock } from 'lucide-react';
import {
  hasPemCertificateBlock,
  hasTlsPrivateKeyBlock,
  splitCombinedTlsPem,
} from '../lib/pemValidation';
import { FieldError, TextArea } from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';

export interface TlsClientCertValue {
  clientCertificate: string;
  clientKey: string;
}

export function createEmptyTlsClientCert(): TlsClientCertValue {
  return {
    clientCertificate: '',
    clientKey: '',
  };
}

type TlsClientCertErrorField = 'clientCertificate' | 'clientKey';

interface TlsClientCertValidationResult {
  payload: string | null;
  error: string | null;
  errorField?: TlsClientCertErrorField;
}

/**
 * Validates and serializes mTLS client certificate + private key fields before browser ML-KEM-768
 * sealing.
 *
 * Matches `TlsClientAuthMaterial::from_secret_bytes` in `crates/unbak-worker/src/probes.rs`:
 * requires at least one `CERTIFICATE` PEM block and one `PRIVATE KEY`, `RSA PRIVATE KEY`, or
 * `EC PRIVATE KEY` PEM block, serialized as JSON `{"client_certificate", "client_key"}`.
 */
export function validateAndSerializeTlsClientCert(
  value: TlsClientCertValue,
  options: { required: boolean },
): TlsClientCertValidationResult {
  const hasCert = value.clientCertificate.trim().length > 0;
  const hasKey = value.clientKey.trim().length > 0;

  if (!hasCert && !hasKey) {
    if (options.required) {
      return {
        payload: null,
        error:
          'Enter a valid multi-line PEM client certificate including -----BEGIN CERTIFICATE----- and -----END CERTIFICATE----- lines.',
        errorField: 'clientCertificate',
      };
    }
    return { payload: null, error: null };
  }

  if (!hasCert && hasKey) {
    return {
      payload: null,
      error:
        'Enter a PEM client certificate (-----BEGIN CERTIFICATE-----) alongside the private key.',
      errorField: 'clientCertificate',
    };
  }

  if (!hasPemCertificateBlock(value.clientCertificate)) {
    return {
      payload: null,
      error:
        'Enter a valid multi-line PEM client certificate including -----BEGIN CERTIFICATE----- and -----END CERTIFICATE----- lines.',
      errorField: 'clientCertificate',
    };
  }

  if (hasTlsPrivateKeyBlock(value.clientCertificate)) {
    return {
      payload: null,
      error:
        'Client Certificate should contain only PEM certificate blocks. Move the private key block into Client Private Key.',
      errorField: 'clientCertificate',
    };
  }

  if (!hasKey) {
    return {
      payload: null,
      error:
        'Enter a PEM private key (PRIVATE KEY, RSA PRIVATE KEY, or EC PRIVATE KEY) alongside the client certificate.',
      errorField: 'clientKey',
    };
  }

  if (!hasTlsPrivateKeyBlock(value.clientKey)) {
    return {
      payload: null,
      error:
        'Enter a valid multi-line PEM private key (PRIVATE KEY, RSA PRIVATE KEY, or EC PRIVATE KEY).',
      errorField: 'clientKey',
    };
  }

  return {
    payload: JSON.stringify({
      client_certificate: value.clientCertificate,
      client_key: value.clientKey,
    }),
    error: null,
  };
}

interface TlsClientCertFieldsProps {
  idPrefix: string;
  variant: 'create' | 'edit';
  value: TlsClientCertValue;
  onChange: (next: TlsClientCertValue) => void;
  certificateError?: string | null;
  privateKeyError?: string | null;
  disabled?: boolean;
}

export function TlsClientCertFields({
  idPrefix,
  variant,
  value,
  onChange,
  certificateError,
  privateKeyError,
  disabled = false,
}: TlsClientCertFieldsProps) {
  const [bundleSplitNotice, setBundleSplitNotice] = useState(false);
  const isEdit = variant === 'edit';
  const certId = `${idPrefix}-certificate`;
  const certErrorId = `${certId}-error`;
  const keyId = `${idPrefix}-private-key`;
  const keyErrorId = `${keyId}-error`;
  const helperId = `${idPrefix}-helper`;

  const certDetected =
    hasPemCertificateBlock(value.clientCertificate) &&
    !hasTlsPrivateKeyBlock(value.clientCertificate);
  const keyDetected = hasTlsPrivateKeyBlock(value.clientKey);

  const handleCertificateChange = (nextCert: string) => {
    if (value.clientKey.trim().length === 0) {
      const split = splitCombinedTlsPem(nextCert);
      if (split) {
        setBundleSplitNotice(true);
        onChange({
          clientCertificate: split.certificatePem,
          clientKey: split.privateKeyPem,
        });
        return;
      }
    }
    if (bundleSplitNotice) {
      setBundleSplitNotice(false);
    }
    onChange({ ...value, clientCertificate: nextCert });
  };

  const handlePrivateKeyChange = (nextKey: string) => {
    if (value.clientCertificate.trim().length === 0) {
      const split = splitCombinedTlsPem(nextKey);
      if (split) {
        setBundleSplitNotice(true);
        onChange({
          clientCertificate: split.certificatePem,
          clientKey: split.privateKeyPem,
        });
        return;
      }
    }
    if (bundleSplitNotice) {
      setBundleSplitNotice(false);
    }
    onChange({ ...value, clientKey: nextKey });
  };

  const certDescribedBy = [helperId, certificateError ? certErrorId : null]
    .filter(Boolean)
    .join(' ');
  const keyDescribedBy = [helperId, privateKeyError ? keyErrorId : null].filter(Boolean).join(' ');

  return (
    <div className="space-y-3.5">
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={certId} className="block text-xs font-medium text-slate-700">
            Client Certificate (PEM)
          </label>
          {certDetected && (
            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
              <CircleCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>Certificate block detected</span>
            </span>
          )}
        </div>
        <TextArea
          id={certId}
          rows={4}
          required={!isEdit}
          disabled={disabled}
          spellCheck={false}
          invalid={Boolean(certificateError)}
          aria-describedby={certDescribedBy}
          value={value.clientCertificate}
          onChange={(e) => handleCertificateChange(e.target.value)}
          placeholder={'-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----'}
          className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs font-mono"
        />
        <FieldError id={certErrorId} error={certificateError} />
      </div>

      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={keyId} className="block text-xs font-medium text-slate-700">
            Client Private Key (PEM)
          </label>
          {keyDetected && (
            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
              <CircleCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>Private key block detected</span>
            </span>
          )}
        </div>
        <TextArea
          id={keyId}
          rows={4}
          required={!isEdit}
          disabled={disabled}
          spellCheck={false}
          invalid={Boolean(privateKeyError)}
          aria-describedby={keyDescribedBy}
          value={value.clientKey}
          onChange={(e) => handlePrivateKeyChange(e.target.value)}
          placeholder={'-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----'}
          className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs font-mono"
        />
        <FieldError id={keyErrorId} error={privateKeyError} />
      </div>

      <LiveStatusRegion
        tone="info"
        icon={null}
        message={
          bundleSplitNotice
            ? 'Combined PEM bundle detected and split into Client Certificate and Client Private Key.'
            : null
        }
        className="rounded-md px-2.5 py-1.5 text-[11px] font-medium text-indigo-800"
      />

      <p id={helperId} className="flex items-start gap-1.5 text-[11px] text-slate-500">
        <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
        <span>
          {isEdit
            ? 'Leave both fields blank to keep the current mTLS keypair. Sealed in browser with ML-KEM-768 before upload.'
            : 'Sealed in browser with ML-KEM-768 before upload with line breaks preserved. Plaintext is never shown again.'}
        </span>
      </p>
    </div>
  );
}
