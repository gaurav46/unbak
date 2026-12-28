import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { SoftDisabledButton } from './FormControls';

export interface InlineConfirmActionProps {
  /** Controlled confirmation state. When omitted, the component manages its own open state. */
  confirming?: boolean;
  /** Controlled state setter paired with `confirming`. */
  onConfirmingChange?: (confirming: boolean) => void;
  /** Label of the initial trigger button (e.g. "Delete" or "Delete role"). */
  triggerLabel: string;
  /** Optional accessible label forwarded to `aria-label` on the trigger button. */
  triggerAriaLabel?: string;
  /** Optional icon rendered before `triggerLabel`. */
  triggerIcon?: ReactNode;
  /** Tooltip / reason shown on the trigger button (e.g. self-lockout or in-use role notice). */
  triggerTitle?: string;
  /** Disables the initial trigger button (e.g. self-lockout or in-use role protection). */
  triggerDisabled?: boolean;
  /** Plain-language explanation surfaced via `aria-describedby` and focus/hover tooltip when `triggerDisabled` is true. */
  triggerDisabledReason?: string;
  /** Label of the destructive confirm button. Defaults to "Confirm delete". */
  confirmLabel?: string;
  /** Optional accessible label forwarded to `aria-label` on the confirm button. */
  confirmAriaLabel?: string;
  /** Optional label shown on the confirm button while pending/submitting. */
  confirmPendingLabel?: string;
  /** Optional accessible label forwarded to `aria-label` on the confirm button while pending/submitting. */
  confirmPendingAriaLabel?: string;
  /** Label of the cancel button. Defaults to "Cancel". */
  cancelLabel?: string;
  /** Accessible group label for the inline confirmation controls. */
  confirmGroupLabel?: string;
  /** Optional contextual warning or impact summary rendered inside the confirmation strip. */
  confirmSummary?: ReactNode;
  /** Optional guard invoked before opening confirmation; return false to block opening. */
  onBeforeOpen?: () => boolean;
  /** Disables the confirm button while the deletion mutation is pending. */
  pending?: boolean;
  /** Invoked when the user confirms the destructive action. */
  onConfirm: () => void | Promise<void>;
  /**
   * Element to focus if confirming removes the row/trigger from the DOM (e.g. a `role="status"`
   * feedback banner or section heading with `tabIndex={-1}`).
   */
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  triggerClassName?: string;
  confirmClassName?: string;
  cancelClassName?: string;
  confirmGroupClassName?: string;
  confirmActionsClassName?: string;
}

/**
 * In-place destructive confirmation control (WCAG 2.4.3):
 * - Activating the trigger swaps in `Confirm delete` and `Cancel` and focuses `Cancel` as the safe
 *   default.
 * - Pressing `Cancel` or `Escape` restores focus to the trigger button.
 * - Confirming moves focus to `fallbackFocusRef` when the row unmounts instead of dropping focus
 *   to `<body>`.
 */
export function InlineConfirmAction({
  confirming: controlledConfirming,
  onConfirmingChange,
  triggerLabel,
  triggerAriaLabel,
  triggerIcon,
  triggerTitle,
  triggerDisabled = false,
  triggerDisabledReason,
  confirmLabel = 'Confirm delete',
  confirmAriaLabel,
  confirmPendingLabel,
  confirmPendingAriaLabel,
  cancelLabel = 'Cancel',
  confirmGroupLabel,
  confirmSummary,
  onBeforeOpen,
  pending = false,
  onConfirm,
  fallbackFocusRef,
  triggerClassName = 'inline-flex min-h-9 items-center gap-1 rounded-full border border-rose-600 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-40',
  confirmClassName = 'min-h-9 rounded-full bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50',
  cancelClassName = 'min-h-9 rounded-full border border-outline px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50',
  confirmGroupClassName = 'inline-flex items-center gap-1.5',
  confirmActionsClassName = 'inline-flex items-center gap-1.5 shrink-0',
}: InlineConfirmActionProps) {
  const [uncontrolledConfirming, setUncontrolledConfirming] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isControlled = controlledConfirming !== undefined;
  const confirming = isControlled ? controlledConfirming : uncontrolledConfirming;

  const setConfirming = useCallback(
    (next: boolean) => {
      if (!isControlled) {
        setUncontrolledConfirming(next);
      }
      onConfirmingChange?.(next);
    },
    [isControlled, onConfirmingChange],
  );

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const groupRef = useRef<HTMLDivElement | null>(null);
  const wasConfirmingRef = useRef(confirming);
  const dismissedByEscapeRef = useRef(false);
  const confirmedRef = useRef(false);
  const isSubmittingRef = useRef(false);
  const isMountedRef = useRef(true);

  const focusFallback = useCallback(() => {
    const target = fallbackFocusRef?.current;
    if (target && target.isConnected) {
      target.focus();
      return true;
    }
    return false;
  }, [fallbackFocusRef]);

  const focusFallbackRef = useRef(focusFallback);
  useEffect(() => {
    focusFallbackRef.current = focusFallback;
  }, [focusFallback]);

  useEffect(() => {
    const wasConfirming = wasConfirmingRef.current;
    wasConfirmingRef.current = confirming;

    if (!wasConfirming && confirming) {
      dismissedByEscapeRef.current = false;
      confirmedRef.current = false;
      cancelRef.current?.focus();
      return;
    }

    if (wasConfirming && !confirming) {
      const dismissedByEscape = dismissedByEscapeRef.current;
      const wasConfirmed = confirmedRef.current;
      dismissedByEscapeRef.current = false;
      confirmedRef.current = false;

      if (wasConfirmed) {
        if (!focusFallback()) {
          // If the row is still mounted (e.g. parent kept it), avoid dropping focus to body.
          if (document.activeElement === null || document.activeElement === document.body) {
            triggerRef.current?.focus();
          }
        }
        return;
      }

      const active = document.activeElement;
      const focusLostToBody = active === null || active === document.body;
      const focusInsideGroup =
        active !== null && groupRef.current !== null && groupRef.current.contains(active);

      if (dismissedByEscape || focusLostToBody || focusInsideGroup) {
        if (
          triggerRef.current &&
          triggerRef.current.isConnected &&
          !triggerRef.current.disabled &&
          triggerRef.current.getAttribute('aria-disabled') !== 'true'
        ) {
          triggerRef.current.focus();
        } else {
          focusFallback();
        }
      }
    }
  }, [confirming, focusFallback]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (confirmedRef.current) {
        confirmedRef.current = false;
        if (!focusFallbackRef.current()) {
          // Allow a newly rendered feedback banner in the same commit to mount before focusing.
          queueMicrotask(() => {
            focusFallbackRef.current();
          });
        }
      }
    };
  }, []);

  const handleGroupKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault();
      event.stopPropagation();
      if (pending || isSubmittingRef.current) {
        return;
      }
      dismissedByEscapeRef.current = true;
      confirmedRef.current = false;
      setConfirming(false);
    }
  };

  const handleConfirmClick = () => {
    if (pending || isSubmittingRef.current) {
      return;
    }
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    confirmedRef.current = true;
    void Promise.resolve()
      .then(() => onConfirm())
      .then(
        () => {
          isSubmittingRef.current = false;
          if (!isMountedRef.current) {
            if (confirmedRef.current) {
              confirmedRef.current = false;
              focusFallbackRef.current();
            }
            return;
          }
          setIsSubmitting(false);
          if (!isControlled) {
            setConfirming(false);
          }
        },
        () => {
          isSubmittingRef.current = false;
          confirmedRef.current = false;
          if (isMountedRef.current) {
            setIsSubmitting(false);
          }
        },
      );
  };

  if (!confirming) {
    return (
      <SoftDisabledButton
        ref={triggerRef}
        type="button"
        disabled={triggerDisabled}
        disabledReason={triggerDisabledReason}
        title={triggerTitle}
        aria-label={triggerAriaLabel}
        onClick={() => {
          if (onBeforeOpen && !onBeforeOpen()) {
            return;
          }
          setConfirming(true);
        }}
        className={triggerClassName}
      >
        {triggerIcon}
        {triggerLabel}
      </SoftDisabledButton>
    );
  }

  const isBusy = pending || isSubmitting;
  const resolvedConfirmAriaLabel =
    isBusy && confirmPendingLabel && !confirmPendingAriaLabel ? undefined : confirmAriaLabel;
  const actionButtons = (
    <>
      <SoftDisabledButton
        type="button"
        pending={isBusy}
        aria-label={resolvedConfirmAriaLabel}
        pendingAriaLabel={confirmPendingAriaLabel}
        onClick={handleConfirmClick}
        className={confirmClassName}
      >
        {isBusy && confirmPendingLabel ? confirmPendingLabel : confirmLabel}
      </SoftDisabledButton>
      <button
        ref={cancelRef}
        type="button"
        disabled={isBusy}
        onClick={() => {
          if (pending || isSubmittingRef.current) {
            return;
          }
          confirmedRef.current = false;
          setConfirming(false);
        }}
        className={cancelClassName}
      >
        {cancelLabel}
      </button>
    </>
  );

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={groupRef}
      role="group"
      aria-label={confirmGroupLabel ?? `Confirm ${triggerLabel.toLowerCase()}`}
      onKeyDown={handleGroupKeyDown}
      className={confirmGroupClassName}
    >
      {confirmSummary ? (
        <>
          {confirmSummary}
          <div className={confirmActionsClassName}>{actionButtons}</div>
        </>
      ) : (
        actionButtons
      )}
    </div>
  );
}
