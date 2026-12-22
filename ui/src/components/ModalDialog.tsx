import { useEffect, useRef, type ReactNode, type RefObject } from 'react';

const FOCUSABLE_SELECTOR =
  'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), iframe, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])';

function isElementFocusable(el: HTMLElement, boundary: HTMLElement): boolean {
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
    return false;
  }
  if (el.hidden || el.closest('[hidden], [inert]')) {
    return false;
  }

  let current: HTMLElement | null = el;
  while (current && current !== boundary) {
    const style = window.getComputedStyle(current);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
    current = current.parentElement;
  }

  return true;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) =>
    isElementFocusable(el, container),
  );
}

export interface ModalDialogProps {
  open: boolean;
  onClose: () => void;
  labelledBy: string;
  describedBy?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** Optional fallback element to focus on close when the original trigger has unmounted. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  preventClose?: boolean;
  restoreFocusRef?: RefObject<boolean>;
  backdropClassName?: string;
  className?: string;
  children: ReactNode;
}

const DEFAULT_BACKDROP_CLASS =
  'fixed inset-0 z-50 flex items-center justify-center bg-scrim/50 dark:bg-scrim/70 p-4';

const DEFAULT_DIALOG_CLASS =
  'w-full max-w-md rounded-xl border border-slate-200 bg-white shadow-xl';

/**
 * Shared accessible modal dialog primitive with managed focus trap, Escape/backdrop dismissal,
 * and trigger focus restoration (WCAG 2.2 SC 2.4.3, SC 2.4.11, SC 2.1.2).
 */
export function ModalDialog({
  open,
  onClose,
  labelledBy,
  describedBy,
  initialFocusRef,
  returnFocusRef,
  preventClose = false,
  restoreFocusRef,
  backdropClassName = DEFAULT_BACKDROP_CLASS,
  className = DEFAULT_DIALOG_CLASS,
  children,
}: ModalDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const preventCloseRef = useRef(preventClose);
  const initialFocusRefRef = useRef(initialFocusRef);
  const returnFocusRefRef = useRef(returnFocusRef);
  const restoreFocusRefRef = useRef(restoreFocusRef);

  useEffect(() => {
    onCloseRef.current = onClose;
    preventCloseRef.current = preventClose;
    initialFocusRefRef.current = initialFocusRef;
    returnFocusRefRef.current = returnFocusRef;
    restoreFocusRefRef.current = restoreFocusRef;
  }, [onClose, preventClose, initialFocusRef, returnFocusRef, restoreFocusRef]);

  useEffect(() => {
    if (!open) return;

    const active = document.activeElement;
    previousFocusRef.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
    if (restoreFocusRefRef.current) {
      restoreFocusRefRef.current.current = true;
    }

    const dialog = dialogRef.current;
    if (dialog) {
      const requestedInitial = initialFocusRefRef.current?.current ?? null;
      if (requestedInitial && isElementFocusable(requestedInitial, dialog)) {
        requestedInitial.focus();
      } else {
        const focusable = getFocusableElements(dialog);
        (focusable[0] ?? dialog).focus();
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (!event.defaultPrevented && !preventCloseRef.current) {
          event.preventDefault();
          if (restoreFocusRefRef.current) {
            restoreFocusRefRef.current.current = true;
          }
          onCloseRef.current();
        }
        return;
      }

      if (event.key === 'Tab') {
        const currentDialog = dialogRef.current;
        if (!currentDialog) return;

        const focusable = getFocusableElements(currentDialog);
        if (focusable.length === 0) {
          event.preventDefault();
          currentDialog.focus();
          return;
        }

        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        const active = document.activeElement;
        const activeIndex = active instanceof HTMLElement ? focusable.indexOf(active) : -1;

        if (event.shiftKey) {
          if (activeIndex <= 0) {
            event.preventDefault();
            last.focus();
          }
        } else if (activeIndex === -1 || activeIndex === focusable.length - 1) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      const shouldRestore = restoreFocusRefRef.current ? restoreFocusRefRef.current.current : true;
      if (shouldRestore) {
        const prev = previousFocusRef.current;
        if (
          prev &&
          prev !== document.body &&
          prev.isConnected &&
          !('disabled' in prev && (prev as HTMLButtonElement).disabled)
        ) {
          prev.focus();
        } else {
          const fallback = returnFocusRefRef.current?.current ?? null;
          if (
            fallback &&
            fallback.isConnected &&
            !('disabled' in fallback && (fallback as HTMLButtonElement).disabled)
          ) {
            fallback.focus();
          }
        }
      }
      previousFocusRef.current = null;
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      className={backdropClassName}
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !preventClose) {
          if (restoreFocusRef) {
            restoreFocusRef.current = true;
          }
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        className={`${className} focus:outline-none`}
      >
        {children}
      </div>
    </div>
  );
}
