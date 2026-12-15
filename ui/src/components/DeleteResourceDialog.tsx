import { useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Trash2 } from 'lucide-react';
import { ActionButton, OutlinedButton, TextInput } from './FormControls';
import { ModalDialog } from './ModalDialog';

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
  const inputRef = useRef<HTMLInputElement | null>(null);

  return (
    <ModalDialog
      open={open}
      onClose={onCancel}
      labelledBy={titleId}
      describedBy={descriptionId}
      initialFocusRef={inputRef}
      preventClose={deleting}
      className="w-full max-w-md rounded-xl border border-outline bg-white p-5 shadow-xl space-y-4"
    >
      <DeleteResourceDialogBody
        titleId={titleId}
        descriptionId={descriptionId}
        inputRef={inputRef}
        resourceLabel={resourceLabel}
        resourceName={resourceName}
        description={description}
        deleting={deleting}
        error={error}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />
    </ModalDialog>
  );
}

interface DeleteResourceDialogBodyProps {
  titleId: string;
  descriptionId: string;
  inputRef: RefObject<HTMLInputElement | null>;
  resourceLabel: string;
  resourceName: string;
  description?: ReactNode;
  deleting: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

function DeleteResourceDialogBody({
  titleId,
  descriptionId,
  inputRef,
  resourceLabel,
  resourceName,
  description,
  deleting,
  error,
  onCancel,
  onConfirm,
}: DeleteResourceDialogBodyProps) {
  const inputId = useId();
  const [typedName, setTypedName] = useState('');
  const matchesName = typedName === resourceName;

  return (
    <>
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
                blocked if snapshots, policies, pipelines, or active discovery jobs still reference
                it.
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
        <ActionButton
          tone="danger"
          pending={deleting}
          pendingLabel="Deleting…"
          disabled={!matchesName}
          icon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
          onClick={onConfirm}
          className="rounded-full px-3.5 py-1.5 text-xs font-semibold"
        >
          Delete {resourceLabel}
        </ActionButton>
      </div>
    </>
  );
}
