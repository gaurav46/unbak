import { useId, type RefObject } from 'react';
import { Trash2 } from 'lucide-react';
import { ActionButton, OutlinedButton } from './FormControls';
import { ModalDialog } from './ModalDialog';

export interface RemoveSampleDatasetDialogProps {
  open: boolean;
  sampleConnectionNames: readonly string[];
  sampleSinkNames: readonly string[];
  sampleSnapshotCount: number;
  dependentPolicyNames: readonly string[];
  dependentPipelineNames: readonly string[];
  canCascadeDelete: boolean;
  missingCascadePermissionsLabel?: string | null;
  deleting: boolean;
  error: string | null;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onCancel: () => void;
  onConfirm: () => void;
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function buildDependentLead(policyCount: number, pipelineCount: number): string {
  const parts: string[] = [];
  if (policyCount > 0) {
    parts.push(pluralize(policyCount, 'policy', 'policies'));
  }
  if (pipelineCount > 0) {
    parts.push(pluralize(pipelineCount, 'pipeline', 'pipelines'));
  }
  const verb =
    parts.length === 1 && policyCount + pipelineCount === 1
      ? 'still references'
      : 'still reference';
  return `${parts.join(' and ')} ${verb} the sample dataset. Removing the sample dataset will also delete these sample-bound dependents.`;
}

export function RemoveSampleDatasetDialog({
  open,
  sampleConnectionNames,
  sampleSinkNames,
  sampleSnapshotCount,
  dependentPolicyNames,
  dependentPipelineNames,
  canCascadeDelete,
  missingCascadePermissionsLabel = null,
  deleting,
  error,
  returnFocusRef,
  onCancel,
  onConfirm,
}: RemoveSampleDatasetDialogProps) {
  const titleId = useId();
  const descriptionId = useId();

  const policyCount = dependentPolicyNames.length;
  const pipelineCount = dependentPipelineNames.length;
  const hasDependents = policyCount > 0 || pipelineCount > 0;

  const sampleResourceItems: string[] = [...sampleConnectionNames, ...sampleSinkNames];
  if (sampleSnapshotCount > 0) {
    sampleResourceItems.push(pluralize(sampleSnapshotCount, 'snapshot', 'snapshots'));
  }

  const dependentItems: string[] = [
    ...dependentPolicyNames.map((name) => `${name} (Policy)`),
    ...dependentPipelineNames.map((name) => `${name} (Pipeline)`),
  ];

  const cascadeBlockedByPermissions = hasDependents && !canCascadeDelete;

  return (
    <ModalDialog
      open={open}
      onClose={onCancel}
      labelledBy={titleId}
      describedBy={descriptionId}
      returnFocusRef={returnFocusRef}
      preventClose={deleting}
      dialogTestId="remove-sample-dataset-dialog"
      className="w-full max-w-lg rounded-xl border border-outline bg-white p-6 shadow-2xl"
    >
      <div className="flex items-start gap-3.5">
        <span
          aria-hidden="true"
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-rose-100 bg-rose-50 text-rose-600"
        >
          <Trash2 className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <h2 id={titleId} className="text-base font-semibold text-slate-900">
            {hasDependents ? 'Remove sample dataset and dependents' : 'Remove sample dataset'}
          </h2>
          <p id={descriptionId} className="mt-1 text-sm leading-relaxed text-slate-600">
            {hasDependents
              ? buildDependentLead(policyCount, pipelineCount)
              : 'Remove the synthetic sample dataset resources from this workspace.'}
          </p>
        </div>
      </div>

      <div
        data-testid="remove-sample-dataset-summary"
        className="mt-4 space-y-2 rounded-lg border border-outline bg-slate-50/70 p-3.5 text-xs text-slate-700"
      >
        <div>
          <span className="font-semibold text-slate-900">Sample resources: </span>
          <span>
            {sampleResourceItems.length > 0 ? sampleResourceItems.join(', ') : 'Sample dataset'}
          </span>
        </div>
        {hasDependents && (
          <div>
            <span className="font-semibold text-slate-900">
              Dependent policies &amp; pipelines:{' '}
            </span>
            <span>{dependentItems.join(', ')}</span>
          </div>
        )}
      </div>

      <p className="mt-3 text-xs text-slate-500">
        User-owned connections, sinks, policies, and pipelines will not be affected.
      </p>

      {cascadeBlockedByPermissions && (
        <div
          role="note"
          className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900"
        >
          {missingCascadePermissionsLabel ??
            'Removing dependent policies and pipelines requires policies:author and pipelines:manage permissions.'}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-rose-600 bg-rose-50 px-3 py-2 text-xs text-rose-800"
        >
          {error}
        </div>
      )}

      <div className="mt-6 flex flex-wrap items-center justify-end gap-3">
        <OutlinedButton
          disabled={deleting}
          onClick={onCancel}
          className="rounded-full px-4 py-2 text-sm font-medium"
        >
          Cancel
        </OutlinedButton>
        <ActionButton
          tone="danger"
          pending={deleting}
          pendingLabel="Removing…"
          disabled={cascadeBlockedByPermissions}
          icon={<Trash2 className="h-4 w-4" aria-hidden="true" />}
          onClick={onConfirm}
          className="rounded-full px-4 py-2 text-sm font-medium"
        >
          {hasDependents ? 'Remove Sample Data & Dependents' : 'Remove Sample Data'}
        </ActionButton>
      </div>
    </ModalDialog>
  );
}
