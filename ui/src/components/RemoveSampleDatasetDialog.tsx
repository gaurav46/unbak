import { useId, type RefObject } from 'react';
import { Loader2, Trash2 } from 'lucide-react';
import { ActionButton, OutlinedButton } from './FormControls';
import { ModalDialog } from './ModalDialog';

export interface SampleDependentPolicy {
  name: string;
  archived: boolean;
}

export interface RemoveSampleDatasetDialogProps {
  open: boolean;
  sampleConnectionNames: readonly string[];
  sampleSinkNames: readonly string[];
  sampleSnapshotCount: number;
  dependentPolicies: readonly SampleDependentPolicy[];
  dependentPipelineNames: readonly string[];
  dependentsLoading?: boolean;
  dependentsError?: string | null;
  onRetryDependents?: () => void;
  cascadeRecovery?: boolean;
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
  dependentPolicies,
  dependentPipelineNames,
  dependentsLoading = false,
  dependentsError = null,
  onRetryDependents,
  cascadeRecovery = false,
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

  const policyCount = dependentPolicies.length;
  const pipelineCount = dependentPipelineNames.length;
  const hasDependents = policyCount > 0 || pipelineCount > 0;
  const requiresCascade = hasDependents || cascadeRecovery;

  const sampleResourceItems: string[] = [...sampleConnectionNames, ...sampleSinkNames];
  if (sampleSnapshotCount > 0) {
    sampleResourceItems.push(pluralize(sampleSnapshotCount, 'snapshot', 'snapshots'));
  }

  const dependentItems: string[] = [
    ...dependentPolicies.map((policy) =>
      policy.archived ? `${policy.name} (Archived policy)` : `${policy.name} (Policy)`,
    ),
    ...dependentPipelineNames.map((name) => `${name} (Pipeline)`),
  ];

  const cascadeBlockedByPermissions = requiresCascade && !canCascadeDelete;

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
            {requiresCascade ? 'Remove sample dataset and dependents' : 'Remove sample dataset'}
          </h2>
          <p id={descriptionId} className="mt-1 text-sm leading-relaxed text-slate-600">
            {hasDependents
              ? buildDependentLead(policyCount, pipelineCount)
              : cascadeRecovery
                ? 'One or more policies or pipelines still reference the sample dataset. Removing the sample dataset will also delete these sample-bound dependents.'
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
        {dependentsLoading ? (
          <div className="flex items-center gap-1.5 text-slate-600" role="status">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
            <span>Checking dependent policies and pipelines…</span>
          </div>
        ) : (
          hasDependents && (
            <div>
              <span className="font-semibold text-slate-900">
                Dependent policies &amp; pipelines:{' '}
              </span>
              <span>{dependentItems.join(', ')}</span>
            </div>
          )
        )}
      </div>

      <p className="mt-3 text-xs text-slate-500">
        User-owned connections, sinks, policies, and pipelines will not be affected.
      </p>

      {!dependentsLoading && dependentsError && (
        <div
          role="note"
          className="mt-3 flex items-start justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900"
        >
          <div className="min-w-0">
            <p className="font-semibold">Could not check dependent policies or pipelines.</p>
            <p className="mt-0.5">{dependentsError}</p>
          </div>
          {onRetryDependents && (
            <OutlinedButton
              disabled={deleting}
              onClick={onRetryDependents}
              className="shrink-0 rounded-full px-3 py-1 text-xs font-medium"
            >
              Retry
            </OutlinedButton>
          )}
        </div>
      )}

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
          disabled={dependentsLoading || cascadeBlockedByPermissions}
          icon={<Trash2 className="h-4 w-4" aria-hidden="true" />}
          onClick={onConfirm}
          className="rounded-full px-4 py-2 text-sm font-medium"
        >
          {requiresCascade ? 'Remove Sample Data & Dependents' : 'Remove Sample Data'}
        </ActionButton>
      </div>
    </ModalDialog>
  );
}
