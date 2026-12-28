import { useId, useRef, type RefObject } from 'react';
import { LoaderCircle } from 'lucide-react';
import { Heading, OutlinedButton } from './FormControls';
import { LoadingStatus } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';

export interface LazyModalLoadingFallbackProps {
  /** Dialog heading shown while the lazy modal or drawer chunk loads. Defaults to `'Opening drawer'`. */
  title?: string;
  /** Accessible status message announced inside the loading region. */
  loadingLabel: string;
  /** Element to return focus to when the loading modal closes. */
  returnFocusRef: RefObject<HTMLElement | null>;
  /** Callback invoked when the user cancels or dismisses the loading modal. */
  onClose: () => void;
  /** Optional `id` applied directly to the `role="dialog"` container (e.g. for `aria-controls`). */
  dialogId?: string;
}

export function LazyModalLoadingFallback({
  title = 'Opening drawer',
  loadingLabel,
  returnFocusRef,
  onClose,
  dialogId,
}: LazyModalLoadingFallbackProps) {
  const titleId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);

  return (
    <ModalDialog
      open={true}
      onClose={onClose}
      dialogId={dialogId}
      labelledBy={titleId}
      initialFocusRef={cancelButtonRef}
      returnFocusRef={returnFocusRef}
      className="w-full max-w-md p-6"
    >
      <div className="flex flex-col gap-4">
        <Heading level="dialog" id={titleId}>
          {title}
        </Heading>
        <LoadingStatus className="flex items-center gap-2.5 text-sm text-on-surface-variant">
          <LoaderCircle
            className="h-4 w-4 shrink-0 animate-spin text-indigo-600"
            aria-hidden="true"
          />
          <span>{loadingLabel}</span>
        </LoadingStatus>
        <div className="flex items-center justify-end pt-2">
          <OutlinedButton ref={cancelButtonRef} tone="neutral" onClick={onClose}>
            Cancel
          </OutlinedButton>
        </div>
      </div>
    </ModalDialog>
  );
}
