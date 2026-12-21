import { useId, useMemo, useRef } from 'react';
import { GitCompare, Send, X } from 'lucide-react';
import { usePolicyVersion, usePolicyVersions } from '../api/hooks';
import type { Policy, PolicyVersion } from '../api/types';
import { diffPolicyDefinitions } from '../lib/policyDiff';
import { ActionButton, OutlinedButton } from './FormControls';
import { LoadingStatus } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';
import { PolicyDiffTable } from './PolicyDiffTable';
import { QueryErrorBanner } from './QueryErrorBanner';

export interface PreSubmitDiffDialogProps {
  open: boolean;
  policy: Policy;
  candidate: PolicyVersion;
  submitting: boolean;
  submitError: string | null;
  onClose: () => void;
  onConfirmSubmit: () => void;
}

export function PreSubmitDiffDialog({
  open,
  policy,
  candidate,
  submitting,
  submitError,
  onClose,
  onConfirmSubmit,
}: PreSubmitDiffDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  // Backward compatibility: if the server omitted `latest_approved_version`, look up versions
  // to locate the last approved version before falling back to `candidate.version - 1`.
  const needsVersionsFallback =
    open && policy.latest_approved_version === undefined && candidate.version > 1;
  const versionsQuery = usePolicyVersions(needsVersionsFallback ? policy.id : null);

  const baselineInfo = useMemo<{ version: number | null; isApproved: boolean }>(() => {
    const serverApproved = policy.latest_approved_version;
    if (serverApproved != null && serverApproved > 0 && serverApproved < candidate.version) {
      return { version: serverApproved, isApproved: true };
    }
    if (needsVersionsFallback && versionsQuery.data) {
      const approved = versionsQuery.data.find(
        (v) => v.state === 'approved' && v.version < candidate.version,
      );
      if (approved) {
        return { version: approved.version, isApproved: true };
      }
    }
    if (candidate.version > 1) {
      return { version: candidate.version - 1, isApproved: false };
    }
    return { version: null, isApproved: false };
  }, [
    policy.latest_approved_version,
    candidate.version,
    needsVersionsFallback,
    versionsQuery.data,
  ]);

  const fallbackVersionObj = useMemo(
    () =>
      baselineInfo.version !== null
        ? versionsQuery.data?.find((v) => v.version === baselineInfo.version)
        : undefined,
    [baselineInfo.version, versionsQuery.data],
  );

  const shouldFetchBaselineExport =
    open &&
    baselineInfo.version !== null &&
    !fallbackVersionObj &&
    (!needsVersionsFallback || !versionsQuery.isLoading);

  const baselineExportQuery = usePolicyVersion(
    policy.id,
    shouldFetchBaselineExport ? baselineInfo.version : null,
  );

  const baselineDefinition =
    fallbackVersionObj?.definition ?? baselineExportQuery.data?.version.definition;

  const isLoadingBaseline =
    (needsVersionsFallback && versionsQuery.isLoading) ||
    (shouldFetchBaselineExport && baselineExportQuery.isLoading);

  const baselineError =
    (needsVersionsFallback ? versionsQuery.error : null) ??
    (shouldFetchBaselineExport ? baselineExportQuery.error : null);

  const diffEntries = useMemo(
    () =>
      isLoadingBaseline || baselineError
        ? []
        : diffPolicyDefinitions(baselineDefinition, candidate.definition),
    [isLoadingBaseline, baselineError, baselineDefinition, candidate.definition],
  );

  const counts = useMemo(() => {
    let added = 0;
    let changed = 0;
    let removed = 0;
    for (const entry of diffEntries) {
      if (entry.changeType === 'added') added += 1;
      else if (entry.changeType === 'changed') changed += 1;
      else removed += 1;
    }
    return { added, changed, removed };
  }, [diffEntries]);

  const subtitle =
    baselineInfo.version !== null
      ? `Comparing v${candidate.version} against v${baselineInfo.version} (${
          baselineInfo.isApproved ? 'Last approved' : 'Prior version'
        })`
      : `Initial version — comparing v${candidate.version} against an empty policy`;

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      labelledBy={titleId}
      describedBy={descriptionId}
      initialFocusRef={cancelBtnRef}
      preventClose={submitting}
      className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-xl border border-slate-200 bg-white shadow-xl"
    >
      <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
        <div className="min-w-0">
          <h2
            id={titleId}
            className="flex items-center gap-2 text-base font-semibold text-slate-900"
          >
            <GitCompare className="h-4 w-4 text-primary shrink-0" aria-hidden="true" />
            Review changes before submitting v{candidate.version}
          </h2>
          <p id={descriptionId} className="mt-0.5 text-xs text-slate-600">
            {policy.name} · {subtitle}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          disabled={submitting}
          aria-label="Close pre-submit diff dialog"
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:opacity-50"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
        {isLoadingBaseline ? (
          <LoadingStatus as="p" className="text-xs text-slate-600">
            Loading baseline version for comparison…
          </LoadingStatus>
        ) : baselineError ? (
          <QueryErrorBanner
            error={baselineError}
            title="Unable to load baseline version for diff preview."
            onRetry={() => {
              if (needsVersionsFallback) void versionsQuery.refetch();
              if (shouldFetchBaselineExport) void baselineExportQuery.refetch();
            }}
            isRetrying={versionsQuery.isFetching || baselineExportQuery.isFetching}
          />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold text-slate-700">
                {diffEntries.length} {diffEntries.length === 1 ? 'change' : 'changes'}
              </span>
              {counts.added > 0 && (
                <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
                  +{counts.added} added
                </span>
              )}
              {counts.changed > 0 && (
                <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
                  ~{counts.changed} changed
                </span>
              )}
              {counts.removed > 0 && (
                <span className="rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-800">
                  -{counts.removed} removed
                </span>
              )}
            </div>

            <PolicyDiffTable
              entries={diffEntries}
              ariaLabel={
                baselineInfo.version !== null
                  ? `Pre-submit diff v${baselineInfo.version} to v${candidate.version}`
                  : `Pre-submit diff for initial version v${candidate.version}`
              }
              beforeLabel={baselineInfo.version !== null ? `v${baselineInfo.version}` : 'Before'}
              afterLabel={`v${candidate.version}`}
              emptyMessage={
                baselineInfo.version !== null
                  ? `No rule changes compared to v${baselineInfo.version}.`
                  : 'This version contains no table or column rules.'
              }
              testId="pre-submit-diff-table"
            />
          </>
        )}

        {submitError && (
          <div
            role="alert"
            className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            {submitError}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-slate-200 bg-slate-50/60 px-5 py-3.5">
        <OutlinedButton
          ref={cancelBtnRef}
          disabled={submitting}
          onClick={onClose}
          className="rounded-full px-4 py-2 text-xs font-semibold"
        >
          Cancel
        </OutlinedButton>
        <ActionButton
          disabled={submitting}
          pending={submitting}
          pendingLabel="Submitting…"
          onClick={onConfirmSubmit}
          icon={<Send className="h-3.5 w-3.5" aria-hidden="true" />}
          className="rounded-full px-4 py-2 text-xs font-semibold"
        >
          Confirm &amp; Submit v{candidate.version}
        </ActionButton>
      </div>
    </ModalDialog>
  );
}
