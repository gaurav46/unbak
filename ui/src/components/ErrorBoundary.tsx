import { Component, type ErrorInfo, type ReactNode } from 'react';
import { CircleExclamationPoint, RefreshCw } from 'lucide-react';

const ERROR_ACTION_BUTTON_BASE =
  'inline-flex items-center justify-center gap-1.5 rounded-full min-h-9 px-4 py-2 text-xs leading-4 font-medium transition-colors focus-ring-visible';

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

/**
 * Reusable React 19 error boundary with an accessible `role="alert"` recovery panel.
 *
 * Never renders raw stack traces or internal exception details. Styled with Material 3 semantic
 * tokens and outlined pill buttons so both light and dark themes meet WCAG 2.2 contrast
 * requirements without pulling `FormControls` into the initial entry chunk.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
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

  private handleReset = (): void => {
    this.props.onReset?.();
    this.setState({ hasError: false, isChunkLoad: false });
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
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

    if (fullScreen) {
      return (
        <div className="min-h-screen bg-surface text-on-surface flex items-center justify-center p-6">
          {card}
        </div>
      );
    }

    if (inline) {
      return <div className="py-1">{card}</div>;
    }

    return <div className="min-h-[50vh] py-8 flex items-center justify-center">{card}</div>;
  }
}
