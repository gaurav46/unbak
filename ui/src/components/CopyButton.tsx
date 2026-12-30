import { useState, type ComponentPropsWithRef } from 'react';
import { Check, CircleExclamationPoint, Copy } from 'lucide-react';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { ActionButton, OutlinedButton } from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';

export type CopyButtonVariant = 'outlined' | 'primary';
export type CopyButtonSize = 'sm' | 'md' | 'lg';

export interface CopyButtonProps extends Omit<
  ComponentPropsWithRef<'button'>,
  'type' | 'children' | 'onClick' | 'aria-label' | 'onError'
> {
  /** Text written to the clipboard when activated. */
  value: string;
  /**
   * Required human-readable description of the value being copied (e.g. `"Client ID"`,
   * `"Client Secret"`, `"curl command"`). Drives distinct accessible names (`Copy <itemLabel>`,
   * `Copied <itemLabel>`, `Failed to copy <itemLabel>`) per WCAG 2.2 SC 2.4.6 (G131).
   */
  itemLabel: string;
  /** Visible button text while idle. Defaults to `"Copy"`. */
  label?: string;
  /** Visible button text after a successful copy. Defaults to `"Copied"`. */
  copiedLabel?: string;
  /** Visible button text after a failed copy. Defaults to `"Copy failed"`. */
  failedLabel?: string;
  /** Button primitive variant: `'outlined'` (`OutlinedButton`) or `'primary'` (`ActionButton`). Defaults to `'outlined'`. */
  variant?: CopyButtonVariant;
  /** Button size token forwarded to `OutlinedButton` / `ActionButton`. Defaults to `'sm'`. */
  size?: CopyButtonSize;
  /** Whether to render leading copy/status icons. Defaults to `true`. */
  showIcon?: boolean;
  /** Milliseconds before feedback resets to idle. Defaults to `1800`. */
  resetMs?: number;
  /** Enables `document.execCommand('copy')` fallback on non-HTTPS origins. Defaults to `true`. */
  allowExecCommandFallback?: boolean;
  /** Resets `'failed'` status back to `'idle'` after `resetMs`. Defaults to `true`. */
  resetStatusOnTimeout?: boolean;
  /** Announces copy success politely via `LiveAnnouncerProvider` (`role="status"`). Defaults to `true`. */
  announceSuccess?: boolean;
  /** Announces copy failure politely via `LiveAnnouncerProvider` when `showErrorAlert` is `false`. Defaults to `true`. */
  announceError?: boolean;
  /**
   * When `true`, mounts a `LiveStatusRegion` (`tone="error"`, `role="alert"`) beside the button
   * to report clipboard failures assertively (WCAG 2.2 SC 4.1.3 / ARIA19). Defaults to `false`.
   */
  showErrorAlert?: boolean;
  /** Optional custom failure message used for the error alert and polite fallback. */
  errorMessage?: string;
  /** Optional callback invoked after a successful clipboard write. */
  onSuccess?: (value: string) => void;
  /** Optional callback invoked after a failed clipboard write. */
  onError?: (error: unknown) => void;
}

/**
 * Shared clipboard copy button built on `useCopyFeedback`, `useLiveAnnounce`, and
 * `OutlinedButton` / `ActionButton`.
 *
 * Enforces an explicit `itemLabel` so every copy control exposes a distinct accessible name
 * (`Copy <itemLabel>`, `Copied <itemLabel>`, or `Failed to copy <itemLabel>`), announces
 * success politely through `LiveAnnouncerProvider` (WCAG 2.2 SC 4.1.3 / ARIA22), and reports
 * clipboard errors via an optional `LiveStatusRegion` (`role="alert"`, ARIA19) or polite fallback.
 */
export function CopyButton({
  value,
  itemLabel,
  label = 'Copy',
  copiedLabel = 'Copied',
  failedLabel = 'Copy failed',
  variant = 'outlined',
  size = 'sm',
  showIcon = true,
  resetMs = 1800,
  allowExecCommandFallback = true,
  resetStatusOnTimeout = true,
  announceSuccess = true,
  announceError = true,
  showErrorAlert = false,
  errorMessage,
  onSuccess,
  onError,
  className,
  ...props
}: CopyButtonProps) {
  const announce = useLiveAnnounce();
  const [alertError, setAlertError] = useState<string | null>(null);

  const idleAriaLabel = `Copy ${itemLabel}`;
  const copiedAriaLabel = `Copied ${itemLabel}`;
  const failedAriaLabel = `Failed to copy ${itemLabel}`;
  const resolvedErrorMessage = errorMessage ?? `${failedAriaLabel}. Copy it manually.`;

  const { status, copy } = useCopyFeedback({
    resetMs,
    allowExecCommandFallback,
    resetStatusOnTimeout,
    onSuccess: (copiedValue) => {
      setAlertError(null);
      if (announceSuccess) {
        announce(copiedAriaLabel);
      }
      onSuccess?.(copiedValue);
    },
    onError: (err) => {
      if (showErrorAlert) {
        setAlertError(resolvedErrorMessage);
      } else if (announceError) {
        announce(errorMessage ?? failedAriaLabel);
      }
      onError?.(err);
    },
  });

  const isCopied = status === 'copied';
  const isFailed = status === 'failed';
  const activeAriaLabel = isCopied ? copiedAriaLabel : isFailed ? failedAriaLabel : idleAriaLabel;
  const activeVisibleLabel = isCopied ? copiedLabel : isFailed ? failedLabel : label;

  const iconNode = showIcon ? (
    isCopied ? (
      <Check
        className={`h-3.5 w-3.5 shrink-0 ${variant === 'outlined' ? 'text-emerald-700' : ''}`}
        aria-hidden="true"
      />
    ) : isFailed ? (
      <CircleExclamationPoint
        className={`h-3.5 w-3.5 shrink-0 ${variant === 'outlined' ? 'text-rose-700' : ''}`}
        aria-hidden="true"
      />
    ) : (
      <Copy className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    )
  ) : null;

  const buttonNode =
    variant === 'primary' ? (
      <ActionButton
        {...props}
        type="button"
        tone={isFailed ? 'danger' : 'primary'}
        size={size}
        icon={iconNode}
        aria-label={activeAriaLabel}
        onClick={() => void copy(value)}
        className={className}
      >
        {activeVisibleLabel}
      </ActionButton>
    ) : (
      <OutlinedButton
        {...props}
        type="button"
        tone={isFailed ? 'danger' : 'neutral'}
        size={size}
        aria-label={activeAriaLabel}
        onClick={() => void copy(value)}
        className={className}
      >
        {iconNode}
        <span>{activeVisibleLabel}</span>
      </OutlinedButton>
    );

  if (!showErrorAlert) {
    return buttonNode;
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      {buttonNode}
      <LiveStatusRegion
        message={isFailed ? alertError : null}
        tone="error"
        variant="compact"
        onDismiss={() => setAlertError(null)}
      />
    </span>
  );
}
