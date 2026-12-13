import { useEffect, useId, useRef } from 'react';
import { AlertTriangle, Save } from 'lucide-react';
import { OutlinedButton } from './FormControls';

export interface UnsavedChangesDialogProps {
  open: boolean;
  policyName: string;
  nextVersion: number;
  saving: boolean;
  saveError: string | null;
  onStay: () => void;
  onDiscard: () => void;
  onSaveAndContinue: () => void;
}

export function UnsavedChangesDialog({
  open,
  policyName,
  nextVersion,
  saving,
  saveError,
  onStay,
  onDiscard,
  onSaveAndContinue,
}: UnsavedChangesDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const stayButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    stayButtonRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) {
        event.preventDefault();
        onStay();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, saving, onStay]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) {
          onStay();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className="w-full max-w-md rounded-2xl border border-outline bg-white p-5 shadow-xl space-y-4"
      >
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-900">
            <AlertTriangle className="h-5 w-5" aria-hidden="true" />
          </span>
          <div className="min-w-0 space-y-1">
            <h2 id={titleId} className="text-base font-semibold text-slate-900">
              Unsaved policy changes
            </h2>
            <p id={descriptionId} className="text-sm text-slate-600">
              You have unsaved draft edits on <strong>{policyName}</strong>. Save them as draft v
              {nextVersion}, discard them, or stay on this policy?
            </p>
          </div>
        </div>

        {saveError && (
          <div
            role="alert"
            className="rounded-lg border border-rose-600 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            {saveError}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <OutlinedButton
            ref={stayButtonRef}
            disabled={saving}
            onClick={onStay}
            className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
          >
            Stay
          </OutlinedButton>
          <OutlinedButton
            tone="danger"
            disabled={saving}
            onClick={onDiscard}
            className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
          >
            Discard changes
          </OutlinedButton>
          <button
            type="button"
            disabled={saving}
            onClick={onSaveAndContinue}
            className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" aria-hidden="true" />
            {saving ? 'Saving…' : `Save as v${nextVersion} & continue`}
          </button>
        </div>
      </div>
    </div>
  );
}
