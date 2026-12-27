import { Component, createRef, type ErrorInfo, type ReactNode, type RefObject } from 'react';
import { CircleExclamationPoint, RefreshCw } from 'lucide-react';
import { getFocusableElements, isElementFocusable } from '../lib/focusTrap';

const ERROR_ACTION_BUTTON_BASE =
  'inline-flex items-center justify-center gap-1.5 rounded-full min-h-9 px-4 py-2 text-xs leading-4 font-medium transition-colors focus-ring-visible';

const FOCUSABLE_HEADING_SELECTOR =
  'h1[tabindex], h2[tabindex], h3[tabindex], h4[tabindex], h5[tabindex], h6[tabindex]';

const RECOVERY_OBSERVER_TIMEOUT_MS = 10_000;

export interface ErrorBoundaryProps {
  children: ReactNode;
  /** Heading shown in the recovery panel. */
  title?: string;
  /** Plain-language explanation shown below the heading. */
  description?: string;
  /** Optional plain-language explanation shown when a lazy chunk fails to load. */
  chunkDescription?: string;
  /** Label for the primary recovery button. Defaults to `"Try again"`. */
  resetLabel?: string;
  /** Optional callback invoked when the user resets the boundary. */
  onReset?: () => void;
  /** Optional element to focus after recovery when connected and focusable. */
  recoveryFocusRef?: RefObject<HTMLElement | null>;
  /** Optional extra classes applied to the persistent focus-recovery wrapper. */
  className?: string;
  /** Render centered full-viewport fallback (used for the root boundary in `main.tsx`). */
  fullScreen?: boolean;
  /** Render a compact inline fallback for embedded panels and form sections. */
  inline?: boolean;
  /** Optional heading level override (defaults to `h1` when `fullScreen`, `h3` when `inline`, otherwise `h2`). */
  headingLevel?: 'h1' | 'h2' | 'h3' | 'h4';
  /** Optional reload page action for last-resort root failures. */
  showReload?: boolean;
}

interface ErrorBoundaryState {
  hasError: boolean;
  isChunkLoad: boolean;
}

export function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = `${error.name} ${error.message}`.toLowerCase();
  return (
    msg.includes('dynamically imported module') ||
    msg.includes('loading chunk') ||
    msg.includes('chunkloaderror') ||
    msg.includes('failed to fetch')
  );
}

function tryFocusElement(target: HTMLElement | null | undefined, boundary: HTMLElement): boolean {
  if (!target || !target.isConnected) return false;
  if (target.closest('[aria-hidden="true"]')) return false;
  if (!isElementFocusable(target, boundary)) return false;
  target.focus();
  return document.activeElement === target;
}

function tryFocusRecoveredDescendant(container: HTMLElement): boolean {
  const headings = container.querySelectorAll<HTMLElement>(FOCUSABLE_HEADING_SELECTOR);
  for (const heading of headings) {
    if (tryFocusElement(heading, container)) {
      return true;
    }
  }

  for (const control of getFocusableElements(container)) {
    if (tryFocusElement(control, container)) {
      return true;
    }
  }

  return false;
}

/**
 * Reusable React 19 error boundary with an accessible `role="alert"` recovery panel.
 *
 * Never renders raw stack traces or internal exception details. Styled with Material 3 semantic
 * tokens and outlined pill buttons so both light and dark themes meet WCAG 2.2 contrast
 * requirements without pulling `FormControls` into the initial entry chunk.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  private containerRef = createRef<HTMLDivElement>();
  private pendingFocusRecovery = false;
  private recoveryObserver: MutationObserver | null = null;
  private recoveryObserverTimeout: number | null = null;
  private observedContainer: HTMLDivElement | null = null;

  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, isChunkLoad: false };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { hasError: true, isChunkLoad: isChunkLoadError(error) };
  }

  override componentDidCatch(_error: Error, _errorInfo: ErrorInfo): void {
    // Error details are intentionally not surfaced in the UI to keep error banners value-free.
  }

  override componentDidUpdate(_prevProps: ErrorBoundaryProps, prevState: ErrorBoundaryState): void {
    if (!prevState.hasError && this.state.hasError) {
      this.pendingFocusRecovery = false;
      this.stopRecoveryObserver();
      return;
    }

    if (prevState.hasError && !this.state.hasError) {
      const shouldRecoverFocus = this.pendingFocusRecovery;
      this.pendingFocusRecovery = false;
      if (!shouldRecoverFocus) return;
      this.recoverFocusAfterReset();
    }
  }

  override componentWillUnmount(): void {
    this.pendingFocusRecovery = false;
    this.stopRecoveryObserver();
  }

  private handleContainerFocusOut = (): void => {
    this.stopRecoveryObserver();
  };

  private stopRecoveryObserver(): void {
    if (this.recoveryObserverTimeout !== null) {
      window.clearTimeout(this.recoveryObserverTimeout);
      this.recoveryObserverTimeout = null;
    }
    if (this.recoveryObserver) {
      this.recoveryObserver.disconnect();
      this.recoveryObserver = null;
    }
    if (this.observedContainer) {
      this.observedContainer.removeEventListener('focusout', this.handleContainerFocusOut);
      this.observedContainer = null;
    }
  }

  private tryFocusExplicitTarget(container: HTMLElement): boolean {
    const target = this.props.recoveryFocusRef?.current;
    if (!target || !target.isConnected) return false;
    const boundary = container.contains(target) ? container : document.documentElement;
    return tryFocusElement(target, boundary);
  }

  private recoverFocusAfterReset(): void {
    const container = this.containerRef.current;
    if (!container || !container.isConnected) return;

    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== container && container.contains(active)) {
      return;
    }

    if (this.tryFocusExplicitTarget(container)) {
      return;
    }

    // Anchor focus on the persistent boundary container immediately so activeElement never drops
    // to document.body while synchronous or Suspense-backed children mount (WCAG 2.2 SC 2.4.3).
    container.focus();

    if (document.activeElement === container && tryFocusRecoveredDescendant(container)) {
      return;
    }

    if (document.activeElement === container && typeof MutationObserver !== 'undefined') {
      this.startRecoveryObserver(container);
    }
  }

  private startRecoveryObserver(container: HTMLDivElement): void {
    this.stopRecoveryObserver();
    this.observedContainer = container;
    container.addEventListener('focusout', this.handleContainerFocusOut);

    const observer = new MutationObserver(() => {
      if (this.state.hasError || document.activeElement !== container) {
        this.stopRecoveryObserver();
        return;
      }

      if (this.tryFocusExplicitTarget(container) || tryFocusRecoveredDescendant(container)) {
        this.stopRecoveryObserver();
      }
    });

    observer.observe(container, { childList: true, subtree: true });
    this.recoveryObserver = observer;
    this.recoveryObserverTimeout = window.setTimeout(() => {
      this.stopRecoveryObserver();
    }, RECOVERY_OBSERVER_TIMEOUT_MS);
  }

  private handleReset = (): void => {
    const container = this.containerRef.current;
    const active = document.activeElement;
    this.pendingFocusRecovery = Boolean(
      container && active instanceof HTMLElement && container.contains(active),
    );
    this.props.onReset?.();
    this.setState({ hasError: false, isChunkLoad: false });
  };

  override render(): ReactNode {
    const wrapperClassName = this.props.className
      ? `min-w-0 focus-ring-visible ${this.props.className}`
      : 'min-w-0 focus-ring-visible';

    if (!this.state.hasError) {
      return (
        <div ref={this.containerRef} tabIndex={-1} className={wrapperClassName}>
          {this.props.children}
        </div>
      );
    }

    const {
      title = 'This screen ran into an unexpected problem.',
      description = 'Your session is still active. Try loading this view again or choose another screen from the navigation rail.',
      chunkDescription = 'This view could not be loaded after a brief network interruption. Your session is still active. Click Try again to reload this screen in place, or choose another screen from the navigation rail.',
      resetLabel = 'Try again',
      fullScreen = false,
      inline = false,
      headingLevel,
      showReload = false,
    } = this.props;

    const effectiveDescription = this.state.isChunkLoad ? chunkDescription : description;

    const reloadWarning = this.state.isChunkLoad
      ? 'Still not loading after a recent deployment? Reloading the console clears your active session and requires signing in again.'
      : 'Reloading the console clears your active session and requires signing in again.';

    const Heading = headingLevel ?? (fullScreen ? 'h1' : inline ? 'h3' : 'h2');

    const card = (
      <section
        role="alert"
        className={`w-full ${inline ? '' : 'max-w-xl'} rounded-xl border border-rose-200 bg-rose-50 ${inline ? 'p-4' : 'p-6'} text-rose-900`}
      >
        <div className="flex items-start gap-3.5">
          <CircleExclamationPoint
            className="mt-0.5 h-5 w-5 shrink-0 text-rose-600"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1 space-y-2">
            <Heading className={`${inline ? 'text-sm' : 'text-base'} font-semibold text-rose-900`}>
              {title}
            </Heading>
            <p className={`${inline ? 'text-xs' : 'text-sm'} text-rose-700 leading-relaxed`}>
              {effectiveDescription}
            </p>
            <div className="pt-2">
              <button
                type="button"
                onClick={this.handleReset}
                className={`${ERROR_ACTION_BUTTON_BASE} border border-rose-600 bg-white text-rose-700 hover:bg-rose-50`}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{resetLabel}</span>
              </button>
            </div>
          </div>
        </div>
        {(showReload || this.state.isChunkLoad) && (
          <div className="mt-5 flex flex-col gap-3 border-t border-rose-200 pt-4 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-xs leading-relaxed text-rose-700">{reloadWarning}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className={`${ERROR_ACTION_BUTTON_BASE} shrink-0 border border-outline bg-white text-slate-700 hover:bg-slate-50`}
            >
              Reload &amp; sign in again
            </button>
          </div>
        )}
      </section>
    );

    const fallback = fullScreen ? (
      <div className="min-h-screen bg-surface text-on-surface flex items-center justify-center p-6">
        {card}
      </div>
    ) : inline ? (
      <div className="py-1">{card}</div>
    ) : (
      <div className="min-h-[50vh] py-8 flex items-center justify-center">{card}</div>
    );

    return (
      <div ref={this.containerRef} tabIndex={-1} className={wrapperClassName}>
        {fallback}
      </div>
    );
  }
}
