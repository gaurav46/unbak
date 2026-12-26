import { Component, useId, useRef, type ErrorInfo, type ReactNode, type RefObject } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { isChunkLoadError } from './ErrorBoundary';
import { OutlinedButton } from './FormControls';
import { ModalDialog } from './ModalDialog';

export interface DialogErrorBoundaryProps {
  children: ReactNode;
  /** Heading shown in the recovery modal. */
  title?: string;
  /** Plain-language explanation shown for unexpected render errors. */
  description?: string;
  /** Plain-language explanation shown when a lazy dialog chunk fails to load. */
  chunkDescription?: string;
  /** Label for the retry action button. Defaults to `"Try again"`. */
  resetLabel?: string;
  /** Label for the dismiss action button. Defaults to `"Close"`. */
  dismissLabel?: string;
  /** Optional fallback element to focus on close when the original trigger has unmounted. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Optional callback invoked when the user clicks Try again (e.g. resetting a lazy loader). */
  onReset?: () => void;
  /** Callback invoked when the user dismisses the recovery modal. */
  onDismiss: () => void;
}

interface DialogErrorBoundaryState {
  hasError: boolean;
  isChunkLoad: boolean;
}

interface DialogErrorFallbackProps {
  title: string;
  description: string;
  resetLabel: string;
  dismissLabel: string;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onReset: () => void;
  onDismiss: () => void;
}

function DialogErrorFallback({
  title,
  description,
  resetLabel,
  dismissLabel,
  returnFocusRef,
  onReset,
  onDismiss,
}: DialogErrorFallbackProps) {
  const titleId = useId();
  const descriptionId = useId();
  const dismissButtonRef = useRef<HTMLButtonElement | null>(null);

  return (
    <ModalDialog
      open={true}
      onClose={onDismiss}
      labelledBy={titleId}
      describedBy={descriptionId}
      initialFocusRef={dismissButtonRef}
      returnFocusRef={returnFocusRef}
      className="w-full max-w-md rounded-2xl border border-outline bg-white p-6 shadow-xl"
    >
      <div role="alert" className="flex flex-col gap-4">
        <div className="flex items-center gap-3.5">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-rose-100 text-rose-600">
            <AlertCircle className="h-5 w-5" aria-hidden="true" />
          </span>
          <h2 id={titleId} className="text-base font-semibold text-on-surface">
            {title}
          </h2>
        </div>

        <p id={descriptionId} className="text-sm leading-relaxed text-on-surface-variant">
          {description}
        </p>

        <div className="flex flex-wrap items-center justify-end gap-3 pt-2">
          <OutlinedButton
            ref={dismissButtonRef}
            tone="neutral"
            onClick={onDismiss}
            className="rounded-full px-4 py-2 text-xs font-semibold transition-colors"
          >
            {dismissLabel}
          </OutlinedButton>
          <OutlinedButton
            tone="danger"
            onClick={onReset}
            className="inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-semibold transition-colors"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{resetLabel}</span>
          </OutlinedButton>
        </div>
      </div>
    </ModalDialog>
  );
}

/**
 * Reusable React 19 error boundary for lazy-loaded modal dialogs.
 *
 * Isolates chunk load and render failures inside a `ModalDialog` fallback with a `role="alert"`
 * recovery panel so the underlying screen, unsaved edits, and active session remain intact.
 */
export class DialogErrorBoundary extends Component<
  DialogErrorBoundaryProps,
  DialogErrorBoundaryState
> {
  constructor(props: DialogErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, isChunkLoad: false };
  }

  static getDerivedStateFromError(error: unknown): DialogErrorBoundaryState {
    return { hasError: true, isChunkLoad: isChunkLoadError(error) };
  }

  override componentDidCatch(_error: Error, _errorInfo: ErrorInfo): void {
    // Error details are intentionally not surfaced in the UI to keep recovery dialogs value-free.
  }

  private handleReset = (): void => {
    this.props.onReset?.();
    this.setState({ hasError: false, isChunkLoad: false });
  };

  private handleDismiss = (): void => {
    this.setState({ hasError: false, isChunkLoad: false });
    this.props.onDismiss();
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const {
      title = 'Unable to open dialog',
      description = 'Something went wrong while opening this dialog. Your current screen and session are still intact.',
      chunkDescription = 'This dialog could not be loaded after a brief network interruption. Your current screen and session are still intact.',
      resetLabel = 'Try again',
      dismissLabel = 'Close',
      returnFocusRef,
    } = this.props;

    const effectiveDescription = this.state.isChunkLoad ? chunkDescription : description;

    return (
      <DialogErrorFallback
        title={title}
        description={effectiveDescription}
        resetLabel={resetLabel}
        dismissLabel={dismissLabel}
        returnFocusRef={returnFocusRef}
        onReset={this.handleReset}
        onDismiss={this.handleDismiss}
      />
    );
  }
}
