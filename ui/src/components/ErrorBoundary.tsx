import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { OutlinedButton } from './FormControls';

export interface ErrorBoundaryProps {
  children: ReactNode;
  /** Heading shown in the recovery panel. */
  title?: string;
  /** Plain-language explanation shown below the heading. */
  description?: string;
  /** Label for the primary recovery button. Defaults to `"Try again"`. */
  resetLabel?: string;
  /** Optional callback invoked when the user resets the boundary. */
  onReset?: () => void;
  /** Render centered full-viewport fallback (used for the root boundary in `main.tsx`). */
  fullScreen?: boolean;
  /** Optional reload page action for last-resort root failures. */
  showReload?: boolean;
}

interface ErrorBoundaryState {
  hasError: boolean;
  isChunkLoad: boolean;
}

function isChunkLoadError(error: unknown): boolean {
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
 * tokens and `OutlinedButton` so both light and dark themes meet WCAG 2.2 contrast requirements.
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
    this.setState({ hasError: false, isChunkLoad: false });
    this.props.onReset?.();
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const {
      title = 'This screen ran into an unexpected problem.',
      description = 'Your session is still active. Try loading this view again or choose another screen from the navigation rail.',
      resetLabel = 'Try again',
      fullScreen = false,
      showReload = false,
    } = this.props;

    const effectiveDescription = this.state.isChunkLoad
      ? 'A console view could not be loaded. This can happen after a brief network interruption or an updated deployment. Your session is still active.'
      : description;

    const Heading = fullScreen ? 'h1' : 'h2';

    const card = (
      <div
        role="alert"
        className="w-full max-w-xl rounded-xl border border-rose-200 bg-rose-50 p-6 text-rose-900"
      >
        <div className="flex items-start gap-3">
          <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-rose-600" aria-hidden="true" />
          <div className="min-w-0 flex-1 space-y-2">
            <Heading className="text-base font-semibold text-rose-900">{title}</Heading>
            <p className="text-sm text-rose-700 leading-relaxed">{effectiveDescription}</p>
            <div className="flex flex-wrap items-center gap-2.5 pt-2">
              <OutlinedButton
                tone="danger"
                onClick={this.handleReset}
                className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{resetLabel}</span>
              </OutlinedButton>
              {(showReload || this.state.isChunkLoad) && (
                <OutlinedButton
                  tone="neutral"
                  onClick={() => window.location.reload()}
                  className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors"
                >
                  Reload console
                </OutlinedButton>
              )}
            </div>
          </div>
        </div>
      </div>
    );

    if (fullScreen) {
      return (
        <div className="min-h-screen bg-surface text-on-surface flex items-center justify-center p-6">
          {card}
        </div>
      );
    }

    return <div className="py-8 flex items-center justify-center">{card}</div>;
  }
}
