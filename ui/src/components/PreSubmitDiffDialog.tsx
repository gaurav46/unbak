import { useId, useMemo, useRef } from 'react';
import {
  CircleCheck,
  CircleExclamationPoint,
  GitCompare,
  LoaderCircle,
  Send,
  X,
} from 'lucide-react';
import { usePolicyVersion } from '../api/hooks';
import type { Policy, PolicyVersion } from '../api/types';
import { diffPolicyDefinitions } from '../lib/policyDiff';
import { ActionButton, FormErrorSummary, Heading, OutlinedButton } from './FormControls';
import { LiveStatusRegion, LoadingStatus } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';
import { NoApproverCallout } from './NoApproverCallout';
import { PolicyDiffTable } from './PolicyDiffTable';
import { QueryErrorBanner } from './QueryErrorBanner';

export interface PreSubmitDiffDialogProps {
  open: boolean;
  policy: Policy;
  candidate: PolicyVersion;
  submitting: boolean;
  submitError: string | null;
  hasApprover?: boolean;
  canManageUsers?: boolean;
  onOpenUsers?: () => void;
  onClose: () => void;
  onConfirmSubmit: () => void;
}

const BASELINE_LOADING_REASON = 'Wait for the baseline diff to finish loading before submitting.';
const BASELINE_ERROR_REASON = 'Retry loading the baseline diff before submitting.';

export function PreSubmitDiffDialog({
  open,
  policy,
  candidate,
  submitting,
  submitError,
  hasApprover,
  canManageUsers = false,
  onOpenUsers,
  onClose,
  onConfirmSubmit,
}: PreSubmitDiffDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  const baselineInfo = useMemo<{ version: number | null; isApproved: boolean }>(() => {
    const serverApproved = policy.latest_approved_version;
    if (serverApproved != null && serverApproved > 0 && serverApproved < candidate.version) {
      return { version: serverApproved, isApproved: true };
    }
    if (candidate.version > 1) {
      return { version: candidate.version - 1, isApproved: false };
    }
    return { version: null, isApproved: false };
  }, [policy.latest_approved_version, candidate.version]);

  const shouldFetchBaselineExport = open && baselineInfo.version !== null;

  const baselineExportQuery = usePolicyVersion(
    policy.id,
    shouldFetchBaselineExport ? baselineInfo.version : null,
  );

  const baselineDefinition = shouldFetchBaselineExport
    ? baselineExportQuery.data?.version.definition
    : undefined;

  const isLoadingBaseline = shouldFetchBaselineExport && baselineExportQuery.isLoading;

  const isFetchingBaseline = shouldFetchBaselineExport && baselineExportQuery.isFetching;

  const baselineError = shouldFetchBaselineExport ? baselineExportQuery.error : null;

  const isBaselineBlocked = isLoadingBaseline || isFetchingBaseline || Boolean(baselineError);

  const isBaselineUnavailable =
    shouldFetchBaselineExport && (baselineDefinition === undefined || Boolean(baselineError));

  const showBaselineLoading =
    isLoadingBaseline || (isFetchingBaseline && baselineDefinition === undefined);

  const diffEntries = useMemo(
    () =>
      isBaselineUnavailable ? [] : diffPolicyDefinitions(baselineDefinition, candidate.definition),
    [isBaselineUnavailable, baselineDefinition, candidate.definition],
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

  const submitDisabledReason =
    isLoadingBaseline || isFetchingBaseline
      ? BASELINE_LOADING_REASON
      : baselineError
        ? BASELINE_ERROR_REASON
        : undefined;

  const footerStatus =
    baselineInfo.version === null
      ? null
      : isLoadingBaseline || isFetchingBaseline
        ? {
            tone: 'info' as const,
            message: BASELINE_LOADING_REASON,
            icon: (
              <LoaderCircle
                className="h-3.5 w-3.5 shrink-0 animate-spin text-slate-600"
                aria-hidden="true"
              />
            ),
            className: 'text-xs text-slate-600',
          }
        : baselineError
          ? {
              tone: 'warning' as const,
              message: BASELINE_ERROR_REASON,
              icon: (
                <CircleExclamationPoint
                  className="h-3.5 w-3.5 shrink-0 text-rose-700"
                  aria-hidden="true"
                />
              ),
              className: 'text-xs font-medium text-rose-700',
            }
          : {
              tone: 'success' as const,
              message: `Baseline v${baselineInfo.version} diff verified`,
              icon: (
                <CircleCheck className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
              ),
              className: 'text-xs text-slate-600',
            };

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      labelledBy={titleId}
      describedBy={descriptionId}
      initialFocusRef={cancelBtnRef}
      preventClose={submitting}
      className="w-full max-w-4xl rounded-xl border border-slate-200 bg-white shadow-xl"
      header={
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="min-w-0">
            <Heading level="dialog" id={titleId} className="flex items-center gap-2">
              <GitCompare className="h-4 w-4 text-primary shrink-0" aria-hidden="true" />
              Review changes before submitting v{candidate.version}
            </Heading>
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
      }
      bodyClassName="space-y-3 px-5 py-4"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50/60 px-5 py-3.5">
          {footerStatus && (
            <LiveStatusRegion
              variant="inline"
              tone={footerStatus.tone}
              message={footerStatus.message}
              icon={footerStatus.icon}
              className={footerStatus.className}
              testId="pre-submit-footer-status"
            />
          )}
          <div className="ml-auto flex items-center gap-2.5">
            <OutlinedButton ref={cancelBtnRef} disabled={submitting} onClick={onClose}>
              Cancel
            </OutlinedButton>
            <ActionButton
              disabled={isBaselineBlocked}
              disabledReason={submitDisabledReason}
              pending={submitting}
              pendingLabel="Submitting…"
              onClick={onConfirmSubmit}
              icon={<Send className="h-3.5 w-3.5" aria-hidden="true" />}
            >
              Confirm &amp; Submit v{candidate.version}
            </ActionButton>
          </div>
        </div>
      }
    >
      {hasApprover === false && (
        <NoApproverCallout
          context="pre-submit"
          canManageUsers={canManageUsers}
          onOpenUsers={
            onOpenUsers
              ? () => {
                  onClose();
                  onOpenUsers();
                }
              : undefined
          }
          testId="pre-submit-no-approver-callout"
        />
      )}
      <LoadingStatus active={showBaselineLoading} as="p" className="text-xs text-slate-600">
        Loading baseline version for comparison…
      </LoadingStatus>
      {showBaselineLoading ? null : baselineError ? (
        <QueryErrorBanner
          error={baselineError}
          title="Unable to load baseline version for diff preview."
          onRetry={() => {
            void baselineExportQuery.refetch();
          }}
          isRetrying={baselineExportQuery.isFetching}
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
            key={`${candidate.id}:${baselineInfo.version ?? 'initial'}`}
            entries={diffEntries}
            ariaLabel={
              baselineInfo.version !== null
                ? `Pre-submit diff v${baselineInfo.version} to v${candidate.version}`
                : `Pre-submit diff for initial version v${candidate.version}`
            }
            keyPrefix={`${candidate.id}:${baselineInfo.version ?? 'initial'}`}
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

      <div
        role={submitError ? 'alert' : undefined}
        aria-live="assertive"
        aria-atomic="true"
        data-testid="pre-submit-error-region"
        className={submitError ? undefined : 'sr-only'}
      >
        <FormErrorSummary error={submitError} omitAlertRole />
      </div>
    </ModalDialog>
  );
}
