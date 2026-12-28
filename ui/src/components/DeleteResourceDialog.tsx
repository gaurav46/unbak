import { useId, useRef, useState, type ReactNode, type RefObject, type SubmitEvent } from 'react';
import { Trash } from 'lucide-react';
import { ActionButton, OutlinedButton, TextInput, Heading } from './FormControls';
import { ModalDialog } from './ModalDialog';

export interface DeleteResourceDialogProps {
  open: boolean;
  resourceLabel: string;
  resourceName: string;
  description?: ReactNode;
  impactNotice?: ReactNode;
  deleting: boolean;
  error: string | null;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onCancel: () => void;
  onConfirm: () => void;
}

export function DeleteResourceDialog({
  open,
  resourceLabel,
  resourceName,
  description,
  impactNotice,
  deleting,
  error,
  returnFocusRef,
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
      returnFocusRef={returnFocusRef}
      preventClose={deleting}
      className={`w-full ${impactNotice ? 'max-w-lg' : 'max-w-md'} p-5`}
    >
      <DeleteResourceDialogBody
        titleId={titleId}
        descriptionId={descriptionId}
        inputRef={inputRef}
        resourceLabel={resourceLabel}
        resourceName={resourceName}
        description={description}
        impactNotice={impactNotice}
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
  impactNotice?: ReactNode;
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
  impactNotice,
  deleting,
  error,
  onCancel,
  onConfirm,
}: DeleteResourceDialogBodyProps) {
  const inputId = useId();
  const [typedName, setTypedName] = useState('');
  const matchesName = typedName === resourceName;

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!matchesName || deleting) return;
    onConfirm();
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-rose-100 text-rose-700">
          <Trash className="h-4 w-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 space-y-1">
          <Heading level="dialog" id={titleId}>
            Delete {resourceLabel}
          </Heading>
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

      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className={impactNotice ? undefined : 'sr-only'}
      >
        {impactNotice}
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
        <OutlinedButton type="button" disabled={deleting} onClick={onCancel}>
          Cancel
        </OutlinedButton>
        <ActionButton
          type="submit"
          tone="danger"
          pending={deleting}
          pendingLabel="Deleting…"
          disabled={!matchesName}
          icon={<Trash className="h-3.5 w-3.5" aria-hidden="true" />}
        >
          Delete {resourceLabel}
        </ActionButton>
      </div>
    </form>
  );
}
