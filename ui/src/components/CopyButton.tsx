import { useCallback, useState, type Ref } from 'react';
import { Check, Copy } from 'lucide-react';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { ActionButton, OutlinedButton } from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';

export type CopyButtonVariant = 'outlined' | 'primary';

export interface CopyButtonProps {
  /** Text value written to the clipboard when activated. */
  value: string;
  /**
   * Explicit human-readable name of the copied value (e.g. `"Client ID"`, `"SCIM base URL"`).
   * Required so every instance exposes a distinct accessible name (`Copy <itemLabel>`,
   * `Copied <itemLabel>`, or `Failed to copy <itemLabel>`) per WCAG 2.2 SC 2.4.6.
   */
  itemLabel: string;
  /** Visual button primitive variant: `'outlined'` (`OutlinedButton`) or `'primary'` (`ActionButton`). Defaults to `'outlined'`. */
  variant?: CopyButtonVariant;
  /** Standard Material 3 button size token (`'sm'`, `'md'`, `'lg'`). Defaults to `'sm'`. */
  size?: 'sm' | 'md' | 'lg';
  /** Visible idle label. Defaults to `'Copy'`. */
  label?: string;
  /** Visible copied confirmation label. Defaults to `'Copied'`. */
  copiedLabel?: string;
  /** Visible failure label. Defaults to `'Failed'`. */
  failedLabel?: string;
  /** Render leading Copy / Check icons alongside the label. Defaults to `false`. */
  showIcon?: boolean;
  /** Milliseconds before copied/failed state resets to idle. Defaults to `1800`. */
  resetMs?: number;
  /** Fall back to `document.execCommand('copy')` when the Clipboard API is unavailable. Defaults to `true`. */
  allowExecCommandFallback?: boolean;
  /**
   * How clipboard errors are announced when `onCopyError` is not handled by a parent region:
   * - `'announce'` (default): announces via `useLiveAnnounce` (`role="status"`).
   * - `'alert'`: mounts a visually hidden `LiveStatusRegion` (`role="alert"`).
   */
  errorRegion?: 'announce' | 'alert';
  /** Optional callback invoked after a successful copy with the announced message. */
  onCopySuccess?: (message: string) => void;
  /** Optional callback invoked when copying fails with the user-facing error message. */
  onCopyError?: (message: string) => void;
  /** Optional layout utility classes forwarded to the underlying button primitive. */
  className?: string;
  /** Optional `data-testid` applied to the button element. */
  testId?: string;
  /** Disables the copy button when true. */
  disabled?: boolean;
  /** Optional ref forwarded to the underlying button element. */
  ref?: Ref<HTMLButtonElement>;
}

/**
 * Shared accessible clipboard copy button built on `useCopyFeedback`, `useLiveAnnounce`,
 * and `OutlinedButton` / `ActionButton`.
 *
 * Enforces an explicit `itemLabel` for distinct accessible names (WCAG 2.2 SC 2.4.6),
 * announces copy success via `LiveAnnouncerProvider` (`role="status"`, WCAG 2.2 SC 4.1.3),
 * and reports clipboard failures through an optional `LiveStatusRegion` (`role="alert"`)
 * or polite fallback without moving focus.
 */
export function CopyButton({
  value,
  itemLabel,
  variant = 'outlined',
  size = 'sm',
  label = 'Copy',
  copiedLabel = 'Copied',
  failedLabel = 'Failed',
  showIcon = false,
  resetMs = 1800,
  allowExecCommandFallback = true,
  errorRegion = 'announce',
  onCopySuccess,
  onCopyError,
  className,
  testId,
  disabled,
  ref,
}: CopyButtonProps) {
  const announce = useLiveAnnounce();
  const [alertError, setAlertError] = useState<string | null>(null);

  const handleSuccess = useCallback(() => {
    const message = `Copied ${itemLabel} to clipboard.`;
    setAlertError(null);
    announce(message);
    onCopySuccess?.(message);
  }, [announce, itemLabel, onCopySuccess]);

  const handleError = useCallback(() => {
    const message = `Failed to copy ${itemLabel}. Copy it manually or try again.`;
    if (errorRegion === 'alert') {
      setAlertError(message);
    } else if (!onCopyError) {
      announce(message);
    }
    onCopyError?.(message);
  }, [announce, errorRegion, itemLabel, onCopyError]);

  const { status, copy } = useCopyFeedback({
    resetMs,
    allowExecCommandFallback,
    resetStatusOnTimeout: true,
    onSuccess: handleSuccess,
    onError: handleError,
  });

  const isCopied = status === 'copied';
  const isFailed = status === 'failed';

  const accessibleName = isCopied
    ? `Copied ${itemLabel}`
    : isFailed
      ? `Failed to copy ${itemLabel}`
      : `Copy ${itemLabel}`;

  const visibleLabel = isCopied ? copiedLabel : isFailed ? failedLabel : label;

  const iconNode = showIcon ? (
    isCopied ? (
      <Check
        className={
          variant === 'primary' ? 'h-3.5 w-3.5 shrink-0' : 'h-3.5 w-3.5 shrink-0 text-emerald-700'
        }
        aria-hidden="true"
      />
    ) : (
      <Copy className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    )
  ) : null;

  const handleClick = () => {
    void copy(value);
  };

  return (
    <>
      {variant === 'primary' ? (
        <ActionButton
          ref={ref}
          type="button"
          tone="primary"
          size={size}
          icon={iconNode}
          aria-label={accessibleName}
          data-testid={testId}
          disabled={disabled}
          onClick={handleClick}
          className={className}
        >
          {visibleLabel}
        </ActionButton>
      ) : (
        <OutlinedButton
          ref={ref}
          type="button"
          size={size}
          aria-label={accessibleName}
          data-testid={testId}
          disabled={disabled}
          onClick={handleClick}
          className={className}
        >
          {iconNode}
          <span>{visibleLabel}</span>
        </OutlinedButton>
      )}
      {errorRegion === 'alert' && (
        <LiveStatusRegion message={alertError} tone="error" variant="inline" className="sr-only" />
      )}
    </>
  );
}
