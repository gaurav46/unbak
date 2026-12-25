import { useId, useRef, type RefObject } from 'react';
import { AlertTriangle, Loader2, Trash2 } from 'lucide-react';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { ActionButton, OutlinedButton } from './FormControls';
import { ModalDialog } from './ModalDialog';

export interface DependentPolicySummary {
  readonly id: string;
  readonly name: string;
  readonly archived: boolean;
}

export interface RemoveSampleDatasetDialogProps {
  open: boolean;
  sampleConnectionNames: readonly string[];
  sampleSinkNames: readonly string[];
  sampleSnapshotCount: number;
  dependentPolicies: readonly DependentPolicySummary[];
  dependentPipelineNames: readonly string[];
  loadingDependents?: boolean;
  dependentsError?: string | null;
  onRetryDependents?: () => void;
  canCascadeDelete: boolean;
  missingCascadePermissionsLabel?: string | null;
  deleting: boolean;
  error: string | null;
  conflictRequiresCascade?: boolean;
  onRetryWithCascade?: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onCancel: () => void;
  onConfirm: () => void;
}

type DependentEntry =
  | { readonly key: string; readonly kind: 'policy'; readonly name: string }
  | { readonly key: string; readonly kind: 'archived-policy'; readonly name: string }
  | { readonly key: string; readonly kind: 'pipeline'; readonly name: string };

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
  loadingDependents = false,
  dependentsError = null,
  onRetryDependents,
  canCascadeDelete,
  missingCascadePermissionsLabel = null,
  deleting,
  error,
  conflictRequiresCascade = false,
  onRetryWithCascade,
  returnFocusRef,
  onCancel,
  onConfirm,
}: RemoveSampleDatasetDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);

  const policyCount = dependentPolicies.length;
  const pipelineCount = dependentPipelineNames.length;
  const hasDependents = !loadingDependents && (policyCount > 0 || pipelineCount > 0);
  const showCascadeTitle = hasDependents || conflictRequiresCascade;
  const showDependentsError = Boolean(
    !loadingDependents && dependentsError && !conflictRequiresCascade,
  );

  const armDependentsErrorFocusRestore = useDismissFocusRestore({
    isVisible: showDependentsError,
    returnFocusRef: cancelButtonRef,
    fallbackRef: headingRef,
    fallbackToMainContent: false,
  });

  const armConflictFocusRestore = useDismissFocusRestore({
    isVisible: conflictRequiresCascade,
    returnFocusRef: cancelButtonRef,
    fallbackRef: headingRef,
    fallbackToMainContent: false,
  });

  const sampleResourceItems: string[] = [...sampleConnectionNames, ...sampleSinkNames];
  if (sampleSnapshotCount > 0) {
    sampleResourceItems.push(pluralize(sampleSnapshotCount, 'snapshot', 'snapshots'));
  }

  const dependentEntries: DependentEntry[] = [
    ...dependentPolicies.map<DependentEntry>((policy) => ({
      key: `policy:${policy.id}`,
      kind: policy.archived ? 'archived-policy' : 'policy',
      name: policy.name,
    })),
    ...dependentPipelineNames.map<DependentEntry>((name, index) => ({
      key: `pipeline:${index}:${name}`,
      kind: 'pipeline',
      name,
    })),
  ];

  const cascadeBlockedByPermissions =
    !loadingDependents && !canCascadeDelete && (hasDependents || conflictRequiresCascade);
  const cascadePermissionMessage =
    missingCascadePermissionsLabel ??
    'Removing dependent policies and pipelines requires policies:author and pipelines:manage permissions.';
  const confirmDisabledReason = loadingDependents
    ? 'Checking dependent policies and pipelines'
    : cascadeBlockedByPermissions
      ? cascadePermissionMessage
      : undefined;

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
          <h2
            ref={headingRef}
            id={titleId}
            tabIndex={-1}
            className="text-base font-semibold text-slate-900"
          >
            {showCascadeTitle ? 'Remove sample dataset and dependents' : 'Remove sample dataset'}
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
        {loadingDependents ? (
          <div
            role="status"
            aria-live="polite"
            data-testid="remove-sample-dataset-loading"
            className="flex items-center gap-2 border-t border-slate-200/80 pt-2 text-slate-600"
          >
            <Loader2
              className="h-3.5 w-3.5 animate-spin shrink-0 text-slate-500"
              aria-hidden="true"
            />
            <span>Checking dependent policies and pipelines…</span>
          </div>
        ) : (
          hasDependents && (
            <div className="border-t border-slate-200/80 pt-2">
              <span className="font-semibold text-slate-900">
                Dependent policies &amp; pipelines:{' '}
              </span>
              <span className="inline-flex flex-wrap items-center gap-y-1">
                {dependentEntries.map((entry, idx) => (
                  <span key={entry.key} className="inline-flex items-center">
                    {entry.kind === 'archived-policy' ? (
                      <span className="inline-flex items-center gap-1.5">
                        <span>{entry.name}</span>
                        <span className="rounded-full bg-slate-200/80 px-2 py-0.5 text-[11px] font-semibold text-slate-700">
                          Archived Policy
                        </span>
                      </span>
                    ) : (
                      <span>
                        {entry.name} ({entry.kind === 'policy' ? 'Policy' : 'Pipeline'})
                      </span>
                    )}
                    {idx < dependentEntries.length - 1 ? ',\u00A0' : null}
                  </span>
                ))}
              </span>
            </div>
          )
        )}
      </div>

      <p className="mt-3 text-xs text-slate-500">
        User-owned connections, sinks, policies, and pipelines will not be affected.
      </p>

      {showDependentsError && (
        <div
          role="alert"
          data-testid="remove-sample-dependents-error"
          className="mt-3 flex items-start justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900"
        >
          <div className="min-w-0">
            <p className="font-semibold">Could not check dependent policies or pipelines.</p>
            <p className="mt-0.5">{dependentsError}</p>
          </div>
          {onRetryDependents && (
            <OutlinedButton
              disabled={deleting}
              onClick={() => {
                armDependentsErrorFocusRestore();
                onRetryDependents();
              }}
              className="shrink-0 rounded-full px-3 py-1 text-xs font-medium"
            >
              Retry
            </OutlinedButton>
          )}
        </div>
      )}

      {conflictRequiresCascade && (
        <div
          role="alert"
          data-testid="remove-sample-cascade-conflict"
          className="mt-3 flex items-start gap-2.5 rounded-lg border border-rose-300 bg-rose-50 p-3 text-xs text-rose-900"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" aria-hidden="true" />
          <div className="min-w-0 flex-1 space-y-2">
            <div>
              <p className="font-semibold text-rose-950">
                Dependent resources changed before removal
              </p>
              <p className="mt-0.5 leading-relaxed text-rose-800">
                {canCascadeDelete
                  ? 'One or more active or archived policies or pipelines still reference this sample dataset. Retry with cascade removal to delete sample resources and their dependents together.'
                  : 'One or more active or archived policies or pipelines still reference this sample dataset and must be removed with cascade deletion.'}
              </p>
            </div>
            {canCascadeDelete && onRetryWithCascade && (
              <ActionButton
                tone="outlined-danger"
                pending={deleting}
                pendingLabel="Removing…"
                onClick={() => {
                  armConflictFocusRestore();
                  onRetryWithCascade();
                }}
                className="rounded-full bg-white px-3.5 py-1.5 text-xs font-semibold"
              >
                Retry with Cascade Removal
              </ActionButton>
            )}
          </div>
        </div>
      )}

      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="remove-sample-permission-status"
        className={
          cascadeBlockedByPermissions
            ? 'mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900'
            : undefined
        }
      >
        {cascadeBlockedByPermissions ? cascadePermissionMessage : null}
      </div>

      {!conflictRequiresCascade && error && (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-rose-600 bg-rose-50 px-3 py-2 text-xs text-rose-800"
        >
          {error}
        </div>
      )}

      <div className="mt-6 flex flex-wrap items-center justify-end gap-3">
        <OutlinedButton
          ref={cancelButtonRef}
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
          disabled={loadingDependents || cascadeBlockedByPermissions}
          disabledReason={confirmDisabledReason}
          icon={<Trash2 className="h-4 w-4" aria-hidden="true" />}
          onClick={onConfirm}
          className="rounded-full px-4 py-2 text-sm font-medium"
        >
          {showCascadeTitle ? 'Remove Sample Data & Dependents' : 'Remove Sample Data'}
        </ActionButton>
      </div>
    </ModalDialog>
  );
}
