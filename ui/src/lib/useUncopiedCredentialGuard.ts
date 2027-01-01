import { useEffect, useRef, type ReactNode } from 'react';
import type { RegisterDirtyGuard } from './dirtyGuard';
import { useCopyFeedback } from './useCopyFeedback';

export interface UseUncopiedCredentialGuardOptions {
  /** Dirty-navigation guard registrar passed down by the workspace shell. */
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  /** Whether a revealed credential is currently visible and has not yet been copied. */
  hasUncopiedCredential: boolean;
  /** Plaintext secret to copy when the operator chooses the copy-and-continue guard action. */
  secretValue: string | null | undefined;
  /** Dialog heading shown in the dirty-navigation confirmation dialog. */
  title: string;
  /** Dialog body copy describing the uncopied credential. */
  description: ReactNode;
  /** Primary action label that copies the credential and continues navigation. */
  saveLabel: string;
  /** Secondary destructive action label that discards the credential and continues. Defaults to "Leave without copying". */
  discardLabel?: string;
  /** Error message thrown when clipboard copying fails so the guard dialog can surface recovery guidance. */
  clipboardUnavailableMessage: string;
  /** Invoked when the operator chooses to leave without copying the credential. */
  onDiscard: () => void;
  /** Invoked after the guard successfully copies the credential while the component is still mounted. */
  onCopySuccess?: () => void;
  /**
   * Whether clipboard writes may fall back to `document.execCommand('copy')` on non-HTTPS origins.
   * Defaults to `true`.
   */
  allowExecCommandFallback?: boolean;
}

const DEFAULT_DISCARD_LABEL = 'Leave without copying';

/**
 * Registers a `WorkspaceDirtyGuard` whenever a one-time revealed credential has not yet been
 * copied, delegating the copy-and-continue action to `useCopyFeedback` with mounted-ref protection
 * and ref-synced callbacks.
 */
export function useUncopiedCredentialGuard({
  onRegisterDirtyGuard,
  hasUncopiedCredential,
  secretValue,
  title,
  description,
  saveLabel,
  discardLabel = DEFAULT_DISCARD_LABEL,
  clipboardUnavailableMessage,
  onDiscard,
  onCopySuccess,
  allowExecCommandFallback = true,
}: UseUncopiedCredentialGuardOptions): void {
  const { copy } = useCopyFeedback({ allowExecCommandFallback });
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const copyRef = useRef(copy);
  const secretValueRef = useRef(secretValue);
  const clipboardUnavailableMessageRef = useRef(clipboardUnavailableMessage);
  const onDiscardRef = useRef(onDiscard);
  const onCopySuccessRef = useRef(onCopySuccess);

  useEffect(() => {
    copyRef.current = copy;
    secretValueRef.current = secretValue;
    clipboardUnavailableMessageRef.current = clipboardUnavailableMessage;
    onDiscardRef.current = onDiscard;
    onCopySuccessRef.current = onCopySuccess;
  });

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!hasUncopiedCredential || !secretValue) {
      onRegisterDirtyGuard(null);
      return;
    }

    onRegisterDirtyGuard({
      title,
      description,
      discardLabel,
      saveLabel,
      canSave: true,
      discard: () => onDiscardRef.current(),
      save: async () => {
        const currentSecret = secretValueRef.current;
        if (!currentSecret) return;
        const copied = await copyRef.current(currentSecret);
        if (!mountedRef.current) return;
        if (!copied) {
          throw new Error(clipboardUnavailableMessageRef.current);
        }
        onCopySuccessRef.current?.();
      },
    });

    return () => onRegisterDirtyGuard(null);
  }, [
    description,
    discardLabel,
    hasUncopiedCredential,
    onRegisterDirtyGuard,
    saveLabel,
    secretValue,
    title,
  ]);
}
