import { useEffect, useRef, useState, type ReactNode } from 'react';
import { errorMessage } from '../api/client';
import { useValidateExternalSecretRef } from '../api/hooks';
import type { SecretStorageBackend, ValidateExternalSecretRefResponse } from '../api/types';
import { getSecretBackendMetadata } from '../lib/secretMetadata';
import {
  FormErrorSummary,
  FormField,
  OutlinedButton,
  TextInput,
  focusFieldById,
} from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';

export interface ExternalSecretRefFieldProps {
  id: string;
  backend: SecretStorageBackend;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  onClearError?: () => void;
  disabled?: boolean;
  hint?: ReactNode;
}

/**
 * Shared external secret reference input and non-blocking `Test Reference` verifier
 * backed by `POST /api/keys/validate-external-ref`.
 *
 * Uses a monotonic sequence counter so edits or unmount/dialog close discard stale
 * validation responses, and never blocks form submission when validation is skipped
 * or returns a warning/error.
 */
export function ExternalSecretRefField({
  id,
  backend,
  value,
  onChange,
  error,
  onClearError,
  disabled = false,
  hint,
}: ExternalSecretRefFieldProps) {
  const validateExternalRef = useValidateExternalSecretRef();
  const backendMeta = getSecretBackendMetadata(backend);
  const [validationResult, setValidationResult] =
    useState<ValidateExternalSecretRefResponse | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [pendingSeq, setPendingSeq] = useState<number | null>(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      requestSeqRef.current += 1;
    };
  }, []);

  const isTesting = pendingSeq !== null;

  const handleInputChange = (nextValue: string) => {
    requestSeqRef.current += 1;
    setPendingSeq(null);
    setValidationResult(null);
    setValidationError(null);
    setLocalError(null);
    onChange(nextValue);
  };

  const handleTestReference = async () => {
    if (disabled || isTesting) return;
    const trimmedRef = value.trim();
    if (!trimmedRef) {
      setLocalError('Enter an external secret reference to test.');
      setValidationResult(null);
      setValidationError(null);
      focusFieldById(id);
      return;
    }

    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setPendingSeq(seq);
    setLocalError(null);
    setValidationError(null);
    setValidationResult(null);
    onClearError?.();

    try {
      const res = await validateExternalRef.mutateAsync({
        storage_backend: backend,
        external_ref: trimmedRef,
      });
      if (requestSeqRef.current !== seq) return;
      setValidationResult(res);
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setValidationError(errorMessage(err));
    } finally {
      if (requestSeqRef.current === seq) {
        setPendingSeq(null);
      }
    }
  };

  return (
    <div className="space-y-3">
      <FormField
        id={id}
        label="External Secret Reference"
        hint={hint ?? backendMeta.refHelper}
        error={error ?? localError ?? undefined}
      >
        {(controlProps) => (
          <div className="mt-1 flex flex-wrap items-center gap-2 sm:flex-nowrap">
            <TextInput
              {...controlProps}
              type="text"
              required
              spellCheck={false}
              disabled={disabled}
              value={value}
              onChange={(e) => handleInputChange(e.target.value)}
              placeholder={backendMeta.refPlaceholder}
              className="w-full min-w-0 rounded-md px-2.5 py-1.5 text-xs font-mono"
            />
            <OutlinedButton
              type="button"
              size="sm"
              disabled={disabled}
              pending={isTesting}
              onClick={() => void handleTestReference()}
              className="shrink-0 whitespace-nowrap"
            >
              {isTesting ? 'Testing…' : 'Test Reference'}
            </OutlinedButton>
          </div>
        )}
      </FormField>

      <LiveStatusRegion
        message={
          validationResult
            ? [validationResult.message, validationResult.hint].filter(Boolean).join(' ')
            : null
        }
        tone={validationResult?.valid ? 'success' : 'warning'}
        variant="compact"
        bannerTestId="external-ref-validation-banner"
        className="w-full"
      />

      {validationError && <FormErrorSummary error={validationError} />}
    </div>
  );
}
