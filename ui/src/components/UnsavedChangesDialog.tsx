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

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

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
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const stayButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const shouldRestoreFocusRef = useRef(true);
  const savingRef = useRef(saving);
  const onStayRef = useRef(onStay);

  useEffect(() => {
    savingRef.current = saving;
    onStayRef.current = onStay;
  }, [saving, onStay]);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    shouldRestoreFocusRef.current = true;
    stayButtonRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !savingRef.current) {
        event.preventDefault();
        shouldRestoreFocusRef.current = true;
        onStayRef.current();
        return;
      }

      if (event.key === 'Tab') {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusable = Array.from(
          dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter(
          (el) => !el.hasAttribute('disabled') && el.getAttribute('aria-disabled') !== 'true',
        );

        if (focusable.length === 0) {
          event.preventDefault();
          dialog.focus();
          return;
        }

        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        const active = document.activeElement;

        if (event.shiftKey) {
          if (active === first || !dialog.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialog.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      if (shouldRestoreFocusRef.current) {
        const prev = previousFocusRef.current;
        if (prev && prev.isConnected) {
          prev.focus();
        }
      }
      previousFocusRef.current = null;
    };
  }, [open]);

  if (!open) return null;

  const handleStay = () => {
    shouldRestoreFocusRef.current = true;
    onStay();
  };

  const handleDiscard = () => {
    shouldRestoreFocusRef.current = false;
    onDiscard();
  };

  const handleSaveAndContinue = () => {
    shouldRestoreFocusRef.current = false;
    onSaveAndContinue();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) {
          handleStay();
        }
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className="w-full max-w-md rounded-2xl border border-outline bg-white p-5 shadow-xl space-y-4 focus:outline-none"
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
            onClick={handleStay}
            className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
          >
            Stay
          </OutlinedButton>
          <OutlinedButton
            tone="danger"
            disabled={saving}
            onClick={handleDiscard}
            className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
          >
            Discard changes
          </OutlinedButton>
          <button
            type="button"
            disabled={saving}
            onClick={handleSaveAndContinue}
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
