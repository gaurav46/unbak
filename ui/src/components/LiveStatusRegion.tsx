import { useEffect, useRef, type ReactNode, type Ref, type RefObject } from 'react';
import { AlertCircle, CheckCircle2, Info } from 'lucide-react';

export type LiveStatusTone = 'success' | 'info' | 'error';

export interface LiveStatusAction {
  label: string;
  onClick: () => void;
}

export interface LiveStatusRegionProps {
  /** Current status or error message. Pass `null` or `""` when idle. */
  message: string | null;
  /** Visual and semantic tone. `'error'` uses `role="alert"`; others use `role="status"`. */
  tone?: LiveStatusTone;
  /** Optional inline next-step action button rendered beside Dismiss. */
  action?: LiveStatusAction;
  /** Optional callback to render a Dismiss button inside the inline banner. */
  onDismiss?: () => void;
  /** Accessible label for the Dismiss button. Defaults to `"Dismiss"`. */
  dismissLabel?: string;
  /** Optional element to focus after the dismiss button unmounts; falls back to `#main-content`. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Optional class applied only when a visible banner is rendered. */
  className?: string;
  /** Optional `data-testid` applied to the persistent `role="status"` container. */
  testId?: string;
  /** Optional `data-testid` applied to the `role="alert"` error banner. */
  alertTestId?: string;
  /** Optional ref forwarded to the persistent `role="status"` element for focus handoff. */
  statusRef?: Ref<HTMLDivElement>;
}

/**
 * Moves focus to `returnFocusRef.current` when connected and enabled, otherwise falls back to
 * `#main-content` (`tabIndex={-1}` in `AppShell`) so dismissing an element never drops focus to
 * `document.body` (WCAG 2.2 SC 2.4.3).
 */
export function restoreFocusOrFallback(returnFocusRef?: RefObject<HTMLElement | null>): void {
  const candidates: (HTMLElement | null | undefined)[] = [
    returnFocusRef?.current,
    document.getElementById('main-content'),
  ];
  for (const element of candidates) {
    if (!element || !element.isConnected) continue;
    if ('disabled' in element && (element as HTMLButtonElement).disabled) continue;
    element.focus();
    if (document.activeElement === element) return;
  }
}

const BANNER_STYLES: Record<
  LiveStatusTone,
  { container: string; icon: string; button: string; actionButton: string }
> = {
  success: {
    container: 'border-emerald-200 bg-emerald-50 text-emerald-900',
    icon: 'text-emerald-700',
    button: 'border-emerald-600 text-emerald-900 hover:bg-emerald-100',
    actionButton: 'border-emerald-600 bg-white text-emerald-900 hover:bg-emerald-100',
  },
  info: {
    container: 'border-indigo-200 bg-indigo-50 text-indigo-900',
    icon: 'text-indigo-700',
    button: 'border-primary text-indigo-900 hover:bg-indigo-100',
    actionButton: 'border-primary bg-white text-indigo-900 hover:bg-indigo-100',
  },
  error: {
    container: 'border-rose-200 bg-rose-50 text-rose-800',
    icon: 'text-rose-700',
    button: 'border-rose-600 text-rose-900 hover:bg-rose-100',
    actionButton: 'border-rose-600 bg-white text-rose-900 hover:bg-rose-100',
  },
};

function ToneIcon({ tone }: { tone: LiveStatusTone }) {
  const iconClass = `h-4 w-4 shrink-0 ${BANNER_STYLES[tone].icon}`;
  if (tone === 'error') {
    return <AlertCircle className={iconClass} aria-hidden="true" />;
  }
  if (tone === 'info') {
    return <Info className={iconClass} aria-hidden="true" />;
  }
  return <CheckCircle2 className={iconClass} aria-hidden="true" />;
}

/**
 * Shared inline live status region following WCAG 4.1.3 (ARIA22 / G199).
 *
 * Keeps a persistent `role="status"` (`aria-live="polite"`, `aria-atomic="true"`) container
 * mounted in the DOM before text is injected so NVDA, JAWS, and VoiceOver reliably announce
 * the first message. Error messages render in a separate `role="alert"` container.
 *
 * Intentionally separate from `RealtimeToastStack` so local form/review confirmations never
 * collide with concurrent WebSocket notifications.
 */
export function LiveStatusRegion({
  message,
  tone = 'success',
  action,
  onDismiss,
  dismissLabel = 'Dismiss',
  returnFocusRef,
  className,
  testId,
  alertTestId,
  statusRef,
}: LiveStatusRegionProps) {
  const text = message?.trim() ? message : null;
  const isVisible = text !== null;
  const isError = tone === 'error';
  const politeMessage = !isError ? text : null;
  const alertMessage = isError ? text : null;
  const styles = BANNER_STYLES[tone];

  const wasVisibleRef = useRef(isVisible);
  const pendingFocusRestoreRef = useRef(false);
  const returnFocusRefRef = useRef(returnFocusRef);

  useEffect(() => {
    returnFocusRefRef.current = returnFocusRef;
  }, [returnFocusRef]);

  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = isVisible;

    if (wasVisible && !isVisible) {
      const shouldRestore = pendingFocusRestoreRef.current;
      pendingFocusRestoreRef.current = false;
      const active = document.activeElement;
      const focusLostToBody = active === null || active === document.body;
      if (shouldRestore && focusLostToBody) {
        restoreFocusOrFallback(returnFocusRefRef.current);
      }
    }
  }, [isVisible]);

  useEffect(() => {
    return () => {
      if (pendingFocusRestoreRef.current) {
        pendingFocusRestoreRef.current = false;
        const active = document.activeElement;
        if (active === null || active === document.body) {
          restoreFocusOrFallback(returnFocusRefRef.current);
        }
      }
    };
  }, []);

  const handleDismiss = () => {
    pendingFocusRestoreRef.current = true;
    onDismiss?.();
  };

  return (
    <>
      <div
        className={
          politeMessage
            ? `w-full rounded-xl border px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-sm font-medium ${styles.container} ${className ?? ''}`
            : undefined
        }
      >
        <div className={politeMessage ? 'flex items-center gap-2.5 min-w-0' : undefined}>
          {politeMessage && <ToneIcon tone={tone} />}
          <div
            ref={statusRef}
            tabIndex={statusRef ? -1 : undefined}
            role="status"
            aria-live="polite"
            aria-atomic="true"
            data-testid={testId}
            className={politeMessage ? 'break-words' : undefined}
          >
            {politeMessage}
          </div>
        </div>
        {politeMessage && (action || onDismiss) && (
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {action && (
              <button
                type="button"
                onClick={action.onClick}
                className={`rounded-full border px-3 py-1 text-xs font-semibold transition-colors shrink-0 ${styles.actionButton}`}
              >
                {action.label}
              </button>
            )}
            {onDismiss && (
              <button
                type="button"
                onClick={handleDismiss}
                className={`rounded-md border px-2.5 py-1 text-xs font-semibold transition-colors shrink-0 ${styles.button}`}
              >
                {dismissLabel}
              </button>
            )}
          </div>
        )}
      </div>

      {alertMessage && (
        <div
          role="alert"
          data-testid={alertTestId}
          className={`w-full rounded-xl border px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-sm font-medium ${styles.container} ${className ?? ''}`}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <ToneIcon tone="error" />
            <span className="break-words">{alertMessage}</span>
          </div>
          {(action || onDismiss) && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {action && (
                <button
                  type="button"
                  onClick={action.onClick}
                  className={`rounded-full border px-3 py-1 text-xs font-semibold transition-colors shrink-0 ${styles.actionButton}`}
                >
                  {action.label}
                </button>
              )}
              {onDismiss && (
                <button
                  type="button"
                  onClick={handleDismiss}
                  className={`rounded-md border px-2.5 py-1 text-xs font-semibold transition-colors shrink-0 ${styles.button}`}
                >
                  {dismissLabel}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}

export interface LoadingStatusProps {
  children: ReactNode;
  className?: string;
  as?: 'div' | 'p';
}

/**
 * Shared accessible loading status message exposing `role="status"` (`aria-live="polite"`).
 */
export function LoadingStatus({ children, className, as = 'div' }: LoadingStatusProps) {
  if (as === 'p') {
    return (
      <p role="status" aria-live="polite" aria-atomic="true" className={className}>
        {children}
      </p>
    );
  }
  return (
    <div role="status" aria-live="polite" aria-atomic="true" className={className}>
      {children}
    </div>
  );
}
