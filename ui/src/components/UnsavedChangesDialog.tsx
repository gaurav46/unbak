import { useId, useRef, type ReactNode } from 'react';
import { Save, TriangleExclamationPoint } from 'lucide-react';
import { ActionButton, OutlinedButton, Heading } from './FormControls';
import { ModalDialog } from './ModalDialog';

export interface UnsavedChangesDialogProps {
  open: boolean;
  title: string;
  description: ReactNode;
  discardLabel?: string;
  saveLabel?: string;
  canSave?: boolean;
  saveDisabledReason?: string;
  saving: boolean;
  saveError: string | null;
  onStay: () => void;
  onDiscard: () => void;
  onSaveAndContinue: () => void;
}

export function UnsavedChangesDialog({
  open,
  title,
  description,
  discardLabel = 'Discard changes',
  saveLabel = 'Save & continue',
  canSave = true,
  saveDisabledReason,
  saving,
  saveError,
  onStay,
  onDiscard,
  onSaveAndContinue,
}: UnsavedChangesDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const stayButtonRef = useRef<HTMLButtonElement | null>(null);
  const shouldRestoreFocusRef = useRef(true);

  const handleStay = () => {
    shouldRestoreFocusRef.current = true;
    onStay();
  };

  const handleDiscard = () => {
    shouldRestoreFocusRef.current = false;
    onDiscard();
  };

  const handleSaveAndContinue = () => {
    if (!canSave || saving) return;
    shouldRestoreFocusRef.current = false;
    onSaveAndContinue();
  };

  return (
    <ModalDialog
      open={open}
      onClose={handleStay}
      labelledBy={titleId}
      describedBy={descriptionId}
      initialFocusRef={stayButtonRef}
      preventClose={saving}
      restoreFocusRef={shouldRestoreFocusRef}
      className="w-full max-w-md p-5 space-y-4"
    >
      <div className="flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-900">
          <TriangleExclamationPoint className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0 space-y-1">
          <Heading level="dialog" id={titleId}>
            {title}
          </Heading>
          <div id={descriptionId} className="text-sm text-slate-600">
            {description}
          </div>
        </div>
      </div>

      {!canSave && saveDisabledReason && (
        <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
          {saveDisabledReason}
        </p>
      )}

      {saveError && (
        <div
          role="alert"
          className="rounded-lg border border-rose-600 bg-rose-50 px-3 py-2 text-xs text-rose-800"
        >
          {saveError}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        <OutlinedButton ref={stayButtonRef} disabled={saving} onClick={handleStay}>
          Stay
        </OutlinedButton>
        <OutlinedButton tone="danger" disabled={saving} onClick={handleDiscard}>
          {discardLabel}
        </OutlinedButton>
        <ActionButton
          tone="primary"
          disabled={!canSave}
          disabledReason={saveDisabledReason}
          pending={saving}
          pendingLabel="Saving…"
          icon={<Save className="h-3.5 w-3.5" aria-hidden="true" />}
          onClick={handleSaveAndContinue}
        >
          {saveLabel}
        </ActionButton>
      </div>
    </ModalDialog>
  );
}
