import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { getFocusableElements, isElementFocusable, trapTabFocus } from '../lib/focusTrap';
import { ScrollableRegion } from './ScrollableRegion';

export interface ModalFocusContextValue {
  /** Moves focus to `initialFocusRef`, the first enabled interactive control, or the dialog container. */
  restoreModalFocus: () => boolean;
}

const ModalFocusContext = createContext<ModalFocusContextValue | null>(null);

/** Returns the enclosing `ModalDialog` focus context, or `null` when rendered outside a modal. */
export function useModalFocusContext(): ModalFocusContextValue | null {
  return useContext(ModalFocusContext);
}

const openDialogStack: symbol[] = [];

interface SavedScrollLockStyles {
  htmlOverflow: string;
  bodyOverflow: string;
  bodyPaddingRight: string;
}

let savedScrollLockStyles: SavedScrollLockStyles | null = null;

function lockDocumentScroll(): void {
  if (
    savedScrollLockStyles !== null ||
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    !document.body
  ) {
    return;
  }

  const html = document.documentElement;
  const { body } = document;
  const scrollbarWidth = Math.max(0, window.innerWidth - html.clientWidth);

  savedScrollLockStyles = {
    htmlOverflow: html.style.overflow,
    bodyOverflow: body.style.overflow,
    bodyPaddingRight: body.style.paddingRight,
  };

  html.style.overflow = 'hidden';
  body.style.overflow = 'hidden';

  if (scrollbarWidth > 0) {
    body.style.paddingRight = savedScrollLockStyles.bodyPaddingRight
      ? `calc(${savedScrollLockStyles.bodyPaddingRight} + ${scrollbarWidth}px)`
      : `calc(env(safe-area-inset-right, 0px) + ${scrollbarWidth}px)`;
  }
}

function unlockDocumentScroll(): void {
  if (savedScrollLockStyles === null || typeof document === 'undefined' || !document.body) {
    return;
  }

  document.documentElement.style.overflow = savedScrollLockStyles.htmlOverflow;
  document.body.style.overflow = savedScrollLockStyles.bodyOverflow;
  document.body.style.paddingRight = savedScrollLockStyles.bodyPaddingRight;
  savedScrollLockStyles = null;
}

/** Returns true when at least one blocking `ModalDialog` is currently open. */
export function hasOpenModalDialog(): boolean {
  return openDialogStack.length > 0;
}

function isTopmostDialog(id: symbol): boolean {
  return openDialogStack.length > 0 && openDialogStack.at(-1) === id;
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
  /** Optional callback invoked when Escape or a backdrop click is blocked by `preventClose`. */
  onPreventedClose?: () => void;
  restoreFocusRef?: RefObject<boolean>;
  backdropClassName?: string;
  className?: string;
  /** Optional pinned header slot rendered above the scrollable body. */
  header?: ReactNode;
  /** Optional pinned footer slot rendered below the scrollable body. */
  footer?: ReactNode;
  /** Optional classes applied to the scrollable body container when `header` or `footer` is set. */
  bodyClassName?: string;
  /** Optional ref forwarded to the slotted `ScrollableRegion` body container. */
  bodyRef?: Ref<HTMLDivElement>;
  /**
   * Optional accessible name for the slotted scrollable body region when `labelledBy` is too broad.
   * Defaults to `aria-labelledby={labelledBy}`.
   */
  bodyAriaLabel?: string;
  /** Optional `id` applied directly to the `role="dialog"` container (e.g. for `aria-controls`). */
  dialogId?: string;
  /** Optional `data-testid` applied directly to the `role="dialog"` container. */
  dialogTestId?: string;
  /**
   * Optional `<form>` props wrapping the scrollable body and pinned footer so submit buttons in
   * `footer` and Enter-key submission inside inputs work natively.
   */
  formProps?: ComponentPropsWithoutRef<'form'>;
  children: ReactNode;
}

const DEFAULT_BACKDROP_CLASS =
  'fixed inset-0 z-50 flex items-center justify-center bg-scrim/50 dark:bg-scrim/70 p-4';

export const MODAL_DIALOG_SURFACE_CLASS = 'rounded-2xl border border-outline bg-white shadow-xl';

const DEFAULT_DIALOG_CLASS = `flex max-h-[calc(100dvh-2rem)] w-full max-w-md flex-col ${MODAL_DIALOG_SURFACE_CLASS}`;

const FULL_HEIGHT_CLASS_RE = /\b(?:h-full|h-screen|h-dvh)\b/;
const MAX_HEIGHT_CLASS_RE = /\bmax-h-\S+/;
const OVERFLOW_CLASS_RE = /\boverflow(?:-[xy])?-\S+/;
const OVERSCROLL_CLASS_RE = /\boverscroll(?:-[xy])?-\S+/;
const FLEX_CLASS_RE = /\bflex\b/;
const FLEX_COL_CLASS_RE = /\bflex-col\b/;
const ROUNDED_CLASS_RE = /\brounded(?:-\S+)?\b/;
const BORDER_CLASS_RE = /\bborder(?:-[trblxyse])?(?:-\S+)?\b/;
const BG_CLASS_RE = /\bbg-\S+/;
const SHADOW_CLASS_RE = /\bshadow(?:-\S+)?\b/;

function joinClasses(...classes: readonly (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(' ');
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (typeof ref === 'function') {
    ref(value);
  } else if (ref) {
    ref.current = value;
  }
}

/**
 * Shared accessible modal dialog primitive with managed focus trap, Escape/backdrop dismissal,
 * trigger focus restoration, and keyboard-focusable slotted scroll bodies (WCAG 2.2 SC 2.1.1,
 * SC 2.1.2, SC 2.4.3, SC 2.4.7, SC 2.4.11, ARIA11).
 */
export function ModalDialog({
  open,
  onClose,
  labelledBy,
  describedBy,
  initialFocusRef,
  returnFocusRef,
  preventClose = false,
  onPreventedClose,
  restoreFocusRef,
  backdropClassName = DEFAULT_BACKDROP_CLASS,
  className = DEFAULT_DIALOG_CLASS,
  header,
  footer,
  bodyClassName,
  bodyRef,
  bodyAriaLabel,
  dialogId,
  dialogTestId,
  formProps,
  children,
}: ModalDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
  const setBodyScrollRef = useCallback(
    (node: HTMLDivElement | null) => {
      bodyScrollRef.current = node;
      assignRef(bodyRef, node);
    },
    [bodyRef],
  );
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const dialogIdRef = useRef<symbol | null>(null);
  const onCloseRef = useRef(onClose);
  const preventCloseRef = useRef(preventClose);
  const onPreventedCloseRef = useRef(onPreventedClose);
  const initialFocusRefRef = useRef(initialFocusRef);
  const returnFocusRefRef = useRef(returnFocusRef);
  const restoreFocusRefRef = useRef(restoreFocusRef);

  useEffect(() => {
    onCloseRef.current = onClose;
    preventCloseRef.current = preventClose;
    onPreventedCloseRef.current = onPreventedClose;
    initialFocusRefRef.current = initialFocusRef;
    returnFocusRefRef.current = returnFocusRef;
    restoreFocusRefRef.current = restoreFocusRef;
  }, [onClose, preventClose, onPreventedClose, initialFocusRef, returnFocusRef, restoreFocusRef]);

  const restoreModalFocus = useCallback((): boolean => {
    const dialog = dialogRef.current;
    if (!dialog || !dialog.isConnected) return false;

    const requestedInitial = initialFocusRefRef.current?.current ?? null;
    if (
      requestedInitial &&
      dialog.contains(requestedInitial) &&
      isElementFocusable(requestedInitial, dialog)
    ) {
      requestedInitial.focus();
      if (document.activeElement === requestedInitial) return true;
    }

    const focusable = getFocusableElements(dialog);
    const bodyScrollEl = bodyScrollRef.current;
    const firstInteractive =
      bodyScrollEl !== null ? focusable.find((el) => el !== bodyScrollEl) : focusable[0];
    const target = firstInteractive ?? focusable[0] ?? dialog;
    target.focus();
    return document.activeElement === target;
  }, []);

  const modalFocusContextValue = useMemo<ModalFocusContextValue>(
    () => ({ restoreModalFocus }),
    [restoreModalFocus],
  );

  useEffect(() => {
    if (!open) return;

    const dialogInstanceId = Symbol('ModalDialog');
    dialogIdRef.current = dialogInstanceId;
    openDialogStack.push(dialogInstanceId);
    if (openDialogStack.length === 1) {
      lockDocumentScroll();
    }

    const active = document.activeElement;
    previousFocusRef.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
    if (restoreFocusRefRef.current) {
      restoreFocusRefRef.current.current = true;
    }

    restoreModalFocus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostDialog(dialogInstanceId)) {
        return;
      }

      if (event.key === 'Escape') {
        if (!event.defaultPrevented) {
          if (!preventCloseRef.current) {
            event.preventDefault();
            if (restoreFocusRefRef.current) {
              restoreFocusRefRef.current.current = true;
            }
            onCloseRef.current();
          } else if (onPreventedCloseRef.current) {
            event.preventDefault();
            onPreventedCloseRef.current();
          }
        }
        return;
      }

      if (event.key === 'Tab') {
        const currentDialog = dialogRef.current;
        if (!currentDialog) return;
        trapTabFocus(event, currentDialog);
      }
    };

    let isClosing = false;
    let recoveryHandle: number | null = null;
    const dialog = dialogRef.current;
    let observer: MutationObserver | null = null;
    const cancelRecovery = () => {
      if (recoveryHandle === null) return;
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(recoveryHandle);
      } else {
        clearTimeout(recoveryHandle);
      }
      recoveryHandle = null;
    };
    const isFocusLostOutsideDialog = (): boolean => {
      if (!dialog) return false;
      const activeEl = document.activeElement;
      return activeEl === null || activeEl === document.body || !dialog.contains(activeEl);
    };
    const isActiveElementUnfocusable = (): boolean => {
      if (!dialog) return false;
      const activeEl = document.activeElement;
      if (!(activeEl instanceof HTMLElement) || !dialog.contains(activeEl)) {
        return false;
      }
      return (
        activeEl.hasAttribute('disabled') ||
        activeEl.closest('[inert]') !== null ||
        activeEl.matches(':disabled')
      );
    };
    const needsFocusRecovery = (): boolean =>
      isFocusLostOutsideDialog() || isActiveElementUnfocusable();

    if (dialog && typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver((mutations) => {
        if (isClosing || !dialog.isConnected || !isTopmostDialog(dialogInstanceId)) {
          return;
        }
        const hasRecoveryMutation = mutations.some(
          (mutation) => mutation.removedNodes.length > 0 || mutation.type === 'attributes',
        );
        if (!hasRecoveryMutation || !needsFocusRecovery() || recoveryHandle !== null) return;

        // Defer recovery by one frame so child passive effects (e.g. `useDismissFocusRestore`
        // with a specific `returnFocusRef`) run first; only recover if focus is still lost.
        const runRecovery = () => {
          recoveryHandle = null;
          if (isClosing || !dialog.isConnected || !isTopmostDialog(dialogInstanceId)) {
            return;
          }
          if (needsFocusRecovery()) {
            restoreModalFocus();
          }
        };
        recoveryHandle =
          typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame(runRecovery)
            : window.setTimeout(runRecovery, 0);
      });
      observer.observe(dialog, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled', 'aria-disabled', 'inert'],
      });
    }

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      isClosing = true;
      cancelRecovery();
      observer?.disconnect();
      document.removeEventListener('keydown', handleKeyDown);
      const stackIdx = openDialogStack.lastIndexOf(dialogInstanceId);
      if (stackIdx !== -1) {
        openDialogStack.splice(stackIdx, 1);
      }
      if (openDialogStack.length === 0) {
        unlockDocumentScroll();
      }
      if (dialogIdRef.current === dialogInstanceId) {
        dialogIdRef.current = null;
      }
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
  }, [open, restoreModalFocus]);

  if (!open) return null;

  const hasSlots = header !== undefined || footer !== undefined;
  const isFullHeight = FULL_HEIGHT_CLASS_RE.test(className);
  const hasMaxHeight = MAX_HEIGHT_CLASS_RE.test(className);
  const hasExplicitOverflow = OVERFLOW_CLASS_RE.test(className);

  const resolvedDialogClassName = joinClasses(
    !isFullHeight && !ROUNDED_CLASS_RE.test(className) && 'rounded-2xl',
    !isFullHeight && !BORDER_CLASS_RE.test(className) && 'border border-outline',
    !isFullHeight && !BG_CLASS_RE.test(className) && 'bg-white',
    !isFullHeight && !SHADOW_CLASS_RE.test(className) && 'shadow-xl',
    className,
    !isFullHeight && !hasMaxHeight && 'max-h-[calc(100dvh-2rem)]',
    hasSlots && !FLEX_CLASS_RE.test(className) && 'flex',
    hasSlots && !FLEX_COL_CLASS_RE.test(className) && 'flex-col',
    hasSlots && !hasExplicitOverflow && 'overflow-hidden',
    !hasSlots && !isFullHeight && !hasExplicitOverflow && 'overflow-y-auto',
    !hasSlots && !OVERSCROLL_CLASS_RE.test(className) && 'overscroll-contain',
    'focus-ring-visible',
  );

  const resolvedBackdropClassName = joinClasses(
    backdropClassName,
    !OVERSCROLL_CLASS_RE.test(backdropClassName) && 'overscroll-contain',
  );

  const bodyRegionProps = bodyAriaLabel
    ? { ariaLabel: bodyAriaLabel }
    : { ariaLabelledBy: labelledBy };

  const bodyNode = hasSlots ? (
    <ScrollableRegion
      ref={setBodyScrollRef}
      axis="y"
      {...bodyRegionProps}
      className={joinClasses(
        'flex-1 min-h-0',
        !OVERSCROLL_CLASS_RE.test(bodyClassName ?? '') && 'overscroll-contain',
        bodyClassName,
      )}
    >
      {children}
    </ScrollableRegion>
  ) : (
    children
  );

  return (
    <div
      className={resolvedBackdropClassName}
      role="presentation"
      onMouseDown={(e) => {
        if (
          e.target === e.currentTarget &&
          dialogIdRef.current !== null &&
          isTopmostDialog(dialogIdRef.current)
        ) {
          if (!preventClose) {
            if (restoreFocusRef) {
              restoreFocusRef.current = true;
            }
            onClose();
          } else {
            onPreventedClose?.();
          }
        }
      }}
    >
      <div
        ref={dialogRef}
        id={dialogId}
        data-testid={dialogTestId}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        className={resolvedDialogClassName}
      >
        <ModalFocusContext.Provider value={modalFocusContextValue}>
          {hasSlots ? (
            <>
              {header !== undefined && <div className="shrink-0">{header}</div>}
              {formProps ? (
                <form
                  {...formProps}
                  className={joinClasses('flex min-h-0 flex-1 flex-col', formProps.className)}
                >
                  {bodyNode}
                  {footer !== undefined && <div className="shrink-0">{footer}</div>}
                </form>
              ) : (
                <>
                  {bodyNode}
                  {footer !== undefined && <div className="shrink-0">{footer}</div>}
                </>
              )}
            </>
          ) : formProps ? (
            <form {...formProps}>{children}</form>
          ) : (
            children
          )}
        </ModalFocusContext.Provider>
      </div>
    </div>
  );
}
