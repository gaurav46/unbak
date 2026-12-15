import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Trash2 } from 'lucide-react';
import { OutlinedButton, TextInput } from './FormControls';

export interface DeleteResourceDialogProps {
  open: boolean;
  resourceLabel: string;
  resourceName: string;
  description?: ReactNode;
  deleting: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function DeleteResourceDialog({
  open,
  resourceLabel,
  resourceName,
  description,
  deleting,
  error,
  onCancel,
  onConfirm,
}: DeleteResourceDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const inputId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const deletingRef = useRef(deleting);
  const onCancelRef = useRef(onCancel);

  const [typedName, setTypedName] = useState('');

  useEffect(() => {
    deletingRef.current = deleting;
    onCancelRef.current = onCancel;
  }, [deleting, onCancel]);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !deletingRef.current) {
        event.preventDefault();
        onCancelRef.current();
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
      const prev = previousFocusRef.current;
      if (prev && prev.isConnected) {
        prev.focus();
      }
      previousFocusRef.current = null;
    };
  }, [open, resourceName]);

  if (!open) return null;

  const matchesName = typedName === resourceName;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-scrim/50 dark:bg-scrim/70 p-4"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !deleting) {
          onCancel();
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
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-rose-100 text-rose-700">
            <Trash2 className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="min-w-0 space-y-1">
            <h2 id={titleId} className="text-base font-semibold text-slate-900">
              Delete {resourceLabel}
            </h2>
            <p id={descriptionId} className="text-sm text-slate-600">
              {description ?? (
                <>
                  This will permanently remove{' '}
                  <strong className="font-mono text-slate-900">{resourceName}</strong>. Deletion is
                  blocked if snapshots, policies, pipelines, or active discovery jobs still
                  reference it.
                </>
              )}
            </p>
          </div>
        </div>

        <div>
          <label htmlFor={inputId} className="block text-xs font-medium text-slate-700">
            Type <span className="font-mono font-semibold text-slate-900">{resourceName}</span> to
            confirm
          </label>
          <TextInput
            ref={inputRef}
            id={inputId}
            type="text"
            value={typedName}
            onChange={(e) => setTypedName(e.target.value)}
            placeholder={resourceName}
            autoComplete="off"
            disabled={deleting}
            className="mt-1.5 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
          />
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-lg border border-rose-600 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            {error}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <OutlinedButton
            disabled={deleting}
            onClick={onCancel}
            className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
          >
            Cancel
          </OutlinedButton>
          <button
            type="button"
            disabled={!matchesName || deleting}
            onClick={onConfirm}
            className="inline-flex items-center gap-1.5 rounded-full bg-rose-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            {deleting ? 'Deleting…' : `Delete ${resourceLabel}`}
          </button>
        </div>
      </div>
    </div>
  );
}
