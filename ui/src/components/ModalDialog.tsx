import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ComponentPropsWithoutRef,
  type ReactNode,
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

const FULL_HEIGHT_CLASS_RE = /^!?(?:h-full|h-screen|h-dvh)$/;
const MAX_HEIGHT_CLASS_RE = /^!?max-h-\S+$/;
const OVERFLOW_CLASS_RE = /^!?overflow(?:-[xy])?-\S+$/;
const FLEX_CLASS_RE = /^!?flex$/;
const FLEX_COL_CLASS_RE = /^!?flex-col$/;
const ROUNDED_CLASS_RE = /^!?rounded(?:-\S+)?$/;
const BORDER_CLASS_RE = /^!?border(?:-[trblxyse])?(?:-\S+)?$/;
const BG_CLASS_RE = /^!?bg-\S+$/;
const SHADOW_CLASS_RE = /^!?shadow(?:-\S+)?$/;

function hasBaseClassToken(tokens: readonly string[], pattern: RegExp): boolean {
  return tokens.some((token) => pattern.test(token));
}

function joinClasses(...classes: readonly (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(' ');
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
  bodyAriaLabel,
  dialogId,
  dialogTestId,
  formProps,
  children,
}: ModalDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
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

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      const stackIdx = openDialogStack.lastIndexOf(dialogInstanceId);
      if (stackIdx !== -1) {
        openDialogStack.splice(stackIdx, 1);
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

  const classTokens = className.trim().split(/\s+/).filter(Boolean);
  const hasSlots = header !== undefined || footer !== undefined;
  const isFullHeight = hasBaseClassToken(classTokens, FULL_HEIGHT_CLASS_RE);
  const hasMaxHeight = hasBaseClassToken(classTokens, MAX_HEIGHT_CLASS_RE);
  const hasExplicitOverflow = hasBaseClassToken(classTokens, OVERFLOW_CLASS_RE);

  const resolvedDialogClassName = joinClasses(
    !isFullHeight && !hasBaseClassToken(classTokens, ROUNDED_CLASS_RE) && 'rounded-2xl',
    !isFullHeight && !hasBaseClassToken(classTokens, BORDER_CLASS_RE) && 'border border-outline',
    !isFullHeight && !hasBaseClassToken(classTokens, BG_CLASS_RE) && 'bg-white',
    !isFullHeight && !hasBaseClassToken(classTokens, SHADOW_CLASS_RE) && 'shadow-xl',
    className,
    !isFullHeight && !hasMaxHeight && 'max-h-[calc(100dvh-2rem)]',
    hasSlots && !hasBaseClassToken(classTokens, FLEX_CLASS_RE) && 'flex',
    hasSlots && !hasBaseClassToken(classTokens, FLEX_COL_CLASS_RE) && 'flex-col',
    hasSlots && !hasExplicitOverflow && 'overflow-hidden',
    !hasSlots && !isFullHeight && !hasExplicitOverflow && 'overflow-y-auto',
    'focus-ring-visible',
  );

  const bodyRegionProps = bodyAriaLabel
    ? { ariaLabel: bodyAriaLabel }
    : { ariaLabelledBy: labelledBy };

  const bodyNode = hasSlots ? (
    <ScrollableRegion
      ref={bodyScrollRef}
      axis="y"
      {...bodyRegionProps}
      className={joinClasses('flex-1 min-h-0', bodyClassName)}
    >
      {children}
    </ScrollableRegion>
  ) : (
    children
  );

  return (
    <div
      className={backdropClassName}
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
