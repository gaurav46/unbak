import { CircleExclamationPoint, RefreshCw } from 'lucide-react';
import { errorMessage } from '../api/client';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { OutlinedButton } from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';
import { useModalFocusContext } from './ModalDialog';

interface KekMetadataStatusBaseProps {
  id?: string;
  activeKekId: string;
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  error: unknown;
  onRetry: () => void;
}

interface RotateKekMetadataStatusProps extends KekMetadataStatusBaseProps {
  variant: 'rotate';
  currentKekId: string;
  showUseActiveKek: boolean;
  onUseActiveKek: () => void;
}

interface CreateKekMetadataStatusProps extends KekMetadataStatusBaseProps {
  variant: 'create';
}

type KekMetadataStatusProps = RotateKekMetadataStatusProps | CreateKekMetadataStatusProps;

function KekErrorAlert({
  descriptionId,
  error,
  isFetching,
  onRetry,
  guidance,
}: {
  descriptionId?: string;
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
  guidance: string;
}) {
  const modalFocus = useModalFocusContext();
  const armFocusRestore = useDismissFocusRestore({
    onFallbackFocus: modalFocus?.restoreModalFocus,
    fallbackToMainContent: modalFocus === null,
    restoreOnUnmount: true,
  });

  const handleRetryClick = () => {
    if (isFetching) return;
    armFocusRestore();
    onRetry();
  };

  const detail = error ? errorMessage(error) : null;
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <CircleExclamationPoint
          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-700"
          aria-hidden="true"
        />
        <p id={descriptionId} className="min-w-0 leading-relaxed">
          Could not load server active KEK metadata
          {detail ? ` (${detail})` : ''}. {guidance}
        </p>
      </div>
      <OutlinedButton
        type="button"
        pending={isFetching}
        onClick={handleRetryClick}
        size="sm"
        className="shrink-0 bg-white text-slate-800 hover:bg-slate-50"
      >
        <RefreshCw className={`h-3 w-3 ${isFetching ? 'animate-spin' : ''}`} aria-hidden="true" />
        <span>{isFetching ? 'Retrying…' : 'Retry'}</span>
      </OutlinedButton>
    </div>
  );
}

/**
 * Shared inline status display for `useKeyMetadata` in Rotate Key and Create Secret dialogs.
 * Renders explicit loading, ready, and error states with a Retry action while never blocking
 * manual KEK ID entry, keeping a persistent `LiveStatusRegion` mounted across state transitions.
 */
export function KekMetadataStatus(props: KekMetadataStatusProps) {
  const { id, activeKekId, isLoading, isError, isFetching, error, onRetry } = props;

  if (props.variant === 'create') {
    const createStatusMessage = isError
      ? null
      : isLoading
        ? 'Loading server active KEK… Leave blank to use the server active KEK.'
        : activeKekId
          ? `Server active KEK: ${activeKekId}. Leave blank to use the active KEK.`
          : 'Leave blank to use the server active KEK.';

    return (
      <>
        <LiveStatusRegion
          id={!isError ? id : undefined}
          message={createStatusMessage}
          tone="info"
          variant="inline"
          fallbackToMainContent={false}
          className="mt-1 text-[11px] text-slate-500"
        />
        {isError && (
          <div className="mt-2">
            <KekErrorAlert
              descriptionId={id}
              error={error}
              isFetching={isFetching}
              onRetry={onRetry}
              guidance="Retry, enter a KEK ID manually, or leave blank to use the server active KEK."
            />
          </div>
        )}
      </>
    );
  }

  const { currentKekId, showUseActiveKek, onUseActiveKek } = props;
  const rotateStatusMessage = isError
    ? null
    : isLoading
      ? 'Loading server active KEK…'
      : activeKekId
        ? currentKekId === activeKekId
          ? `Server active KEK loaded: ${activeKekId}. Secret is already using the latest KEK.`
          : `Server active KEK loaded: ${activeKekId}. Ready to rotate.`
        : 'Server active KEK metadata unavailable.';

  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs">
      <LiveStatusRegion
        id={!isError ? id : undefined}
        message={rotateStatusMessage}
        tone="info"
        variant="inline"
        fallbackToMainContent={false}
        className="sr-only"
      />
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <dl className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <div>
              <dt className="text-[11px] text-slate-500">Current KEK</dt>
              <dd className="break-all font-mono font-medium text-slate-900">{currentKekId}</dd>
            </div>
            <div>
              <dt className="text-[11px] text-slate-500">Server active KEK</dt>
              {isError ? (
                <dd className="font-medium text-rose-700">Load failed</dd>
              ) : isLoading ? (
                <dd className="font-mono font-medium text-slate-600">Loading…</dd>
              ) : (
                <dd className="break-all font-mono font-medium text-slate-900">
                  {activeKekId || 'Unavailable'}
                </dd>
              )}
            </div>
          </dl>

          {!isError && !isLoading && (
            <div className="flex flex-wrap items-center gap-1.5">
              {activeKekId && (
                <span
                  className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${
                    currentKekId === activeKekId
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                      : 'border-indigo-200 bg-indigo-50 text-indigo-800'
                  }`}
                >
                  {currentKekId === activeKekId ? 'Already on active KEK' : 'Active KEK available'}
                </span>
              )}
              {showUseActiveKek && (
                <OutlinedButton
                  tone="primary"
                  onClick={onUseActiveKek}
                  size="sm"
                  className="whitespace-nowrap"
                >
                  Use active KEK
                </OutlinedButton>
              )}
            </div>
          )}
        </div>

        {isError && (
          <KekErrorAlert
            descriptionId={id}
            error={error}
            isFetching={isFetching}
            onRetry={onRetry}
            guidance="Retry or enter a target KEK ID manually."
          />
        )}
      </div>
    </div>
  );
}
