import { useEffect, useId, useMemo, useRef, useState, type SubmitEvent } from 'react';
import { AlertTriangle, Eye, Info, Lock, X } from 'lucide-react';
import { previewPolicyColumns } from '../api/hooks';
import type {
  PolicyColumnRule,
  PolicyPreviewRequest,
  PolicyPreviewResponse,
  PolicyTableRule,
} from '../api/types';
import { FormField, OutlinedButton, TextInput, focusFieldById } from './FormControls';
import { InlineDisclosure } from './InlineDisclosure';
import { LoadingStatus } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';
import { QueryErrorBanner } from './QueryErrorBanner';
import { useSession } from '../context/SessionContext';

const PREVIEW_DEBOUNCE_MS = 250;

export interface ColumnPreviewDrawerProps {
  policyId: string;
  snapshotId: string | null;
  tableRule: PolicyTableRule;
  columnRule: PolicyColumnRule;
  onClose: () => void;
  /** Optional footer note overriding the default modal preview hint. */
  footerNote?: string;
}

interface PreviewFetchState {
  key: string | null;
  data: PolicyPreviewResponse | null;
  error: unknown;
}

export function ColumnPreviewDrawer({
  policyId,
  snapshotId,
  tableRule,
  columnRule,
  onClose,
  footerNote = 'Close preview to edit Action, Transform parameters, Classification, Key name, or Entity type, then reopen to inspect updated output.',
}: ColumnPreviewDrawerProps) {
  const titleId = useId();
  const unmaskHelpId = useId();
  const reasonInputId = useId();
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const { hasPermission } = useSession();
  const canUnmask = hasPermission('samples:unmask');

  const [showUnmaskForm, setShowUnmaskForm] = useState(false);
  const [reasonInput, setReasonInput] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [unmaskedReason, setUnmaskedReason] = useState<string | null>(null);

  const [retryToken, setRetryToken] = useState(0);
  const [fetchState, setFetchState] = useState<PreviewFetchState>({
    key: null,
    data: null,
    error: null,
  });

  const isUnmaskFormActive = showUnmaskForm && unmaskedReason === null;

  // Fallback Escape handler if the unmask disclosure is open while focus is elsewhere in the modal
  // (InlineDisclosure handles Escape + trigger focus restoration when focus is in the form/trigger).
  useEffect(() => {
    if (!isUnmaskFormActive) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setShowUnmaskForm(false);
      setReasonError(null);
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isUnmaskFormActive]);

  const effectiveUnmaskedReason = canUnmask ? unmaskedReason : null;

  const requestPayload: PolicyPreviewRequest = useMemo(
    () => ({
      table_rule: {
        schema_name: tableRule.schema_name,
        table_name: tableRule.table_name,
        entity_type: tableRule.entity_type ?? null,
        entity_key_column: tableRule.entity_key_column ?? null,
        columns: [columnRule],
        rows: tableRule.rows ?? [],
      },
      snapshot_id: snapshotId,
      column: columnRule.column,
      use_unmasked: canUnmask && effectiveUnmaskedReason !== null,
      reason: effectiveUnmaskedReason,
    }),
    [
      tableRule.schema_name,
      tableRule.table_name,
      tableRule.entity_type,
      tableRule.entity_key_column,
      tableRule.rows,
      columnRule,
      snapshotId,
      canUnmask,
      effectiveUnmaskedReason,
    ],
  );

  const requestKey = useMemo(
    () => JSON.stringify({ policyId, requestPayload, retryToken }),
    [policyId, requestPayload, retryToken],
  );

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void previewPolicyColumns(policyId, requestPayload, controller.signal)
        .then((response) => {
          if (controller.signal.aborted) return;
          setFetchState({ key: requestKey, data: response, error: null });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          setFetchState({
            key: requestKey,
            data: null,
            error: err,
          });
        });
    }, PREVIEW_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [policyId, requestPayload, requestKey]);

  const isLoading = fetchState.key !== requestKey;
  const preview = fetchState.data;
  const columnResult =
    preview?.columns.find((c) => c.column === columnRule.column) ?? preview?.columns[0] ?? null;

  const badgeClassification =
    columnRule.classification ?? columnResult?.classification ?? 'unclassified';

  const inputHeader =
    columnResult?.sample_source === 'catalog_unmasked'
      ? 'Unmasked Input'
      : columnResult?.sample_source === 'synthetic'
        ? 'Synthetic Input'
        : 'Masked Input';

  const handleUnmaskSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = reasonInput.trim();
    if (!trimmed) {
      setReasonError('Enter a business reason to audit unmasked preview access.');
      focusFieldById(reasonInputId);
      return;
    }
    setReasonError(null);
    setUnmaskedReason(trimmed);
    setShowUnmaskForm(false);
  };

  const handleReturnToMasked = () => {
    setUnmaskedReason(null);
    setReasonInput('');
    setReasonError(null);
  };

  return (
    <ModalDialog
      open
      onClose={onClose}
      labelledBy={titleId}
      initialFocusRef={closeButtonRef}
      preventClose={isUnmaskFormActive}
      backdropClassName="fixed inset-0 z-50 flex justify-end bg-slate-900/25"
      className="flex h-full w-full max-w-[400px] flex-col border-l border-slate-200 bg-white shadow-2xl"
    >
      <div data-testid="column-preview-drawer" className="flex min-h-0 flex-1 flex-col">
        {/* Drawer Header */}
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={titleId} className="text-sm font-semibold text-slate-900">
                Column Preview
              </h2>
              <span
                data-testid="column-preview-badge"
                className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-800"
              >
                {columnRule.action} · {badgeClassification}
              </span>
            </div>
            <p
              data-testid="column-preview-target"
              className="mt-1 truncate font-mono text-xs text-slate-500"
              title={`${tableRule.schema_name}.${tableRule.table_name}.${columnRule.column}`}
            >
              {tableRule.schema_name}.{tableRule.table_name}.{columnRule.column}
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            aria-label="Close Column Preview"
            onClick={onClose}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Drawer Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {isLoading && (
            <LoadingStatus
              data-testid="column-preview-loading"
              className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600"
            >
              <span
                className="inline-block h-2 w-2 animate-pulse rounded-full bg-indigo-600"
                aria-hidden="true"
              />
              Updating preview…
            </LoadingStatus>
          )}

          {Boolean(fetchState.error) && (
            <QueryErrorBanner
              error={fetchState.error}
              title="Unable to load column preview."
              fallback="Could not preview column output."
              onRetry={() => setRetryToken((n) => n + 1)}
              isRetrying={isLoading}
              testId="column-preview-error"
            />
          )}

          {columnResult && columnResult.warnings.length > 0 && (
            <section
              aria-label="Policy validation warnings"
              data-testid="column-preview-warnings"
              className="space-y-1.5 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900"
            >
              <div className="flex items-center gap-1.5 font-semibold text-amber-900">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden="true" />
                <span>Policy validation warnings</span>
              </div>
              <ul className="list-disc space-y-1 pl-4 leading-relaxed">
                {columnResult.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </section>
          )}

          {columnResult && (
            <div
              data-testid="column-preview-info"
              className={`flex items-start gap-2.5 rounded-lg border p-3 text-xs leading-relaxed ${
                columnResult.sample_source === 'catalog_unmasked'
                  ? 'border-amber-300 bg-amber-50 text-amber-900'
                  : 'border-indigo-200 bg-indigo-50/70 text-indigo-900'
              }`}
            >
              <Info
                className={`mt-0.5 h-4 w-4 shrink-0 ${
                  columnResult.sample_source === 'catalog_unmasked'
                    ? 'text-amber-700'
                    : 'text-indigo-700'
                }`}
                aria-hidden="true"
              />
              <span>
                {columnResult.sample_source === 'catalog_masked' && (
                  <>
                    Showing {columnResult.samples.length} masked catalog{' '}
                    {columnResult.samples.length === 1 ? 'sample' : 'samples'}
                    {columnResult.key_name ? (
                      <>
                        {' '}
                        with ephemeral preview key{' '}
                        <span className="font-mono font-semibold">{columnResult.key_name}</span>
                      </>
                    ) : null}
                    . Raw PHI is never exposed.
                  </>
                )}
                {columnResult.sample_source === 'synthetic' && (
                  <>
                    No cached samples for this column — showing {columnResult.samples.length}{' '}
                    synthetic{' '}
                    <span className="font-mono font-semibold">{columnResult.logical_type}</span>{' '}
                    inputs
                    {columnResult.key_name ? (
                      <>
                        {' '}
                        with ephemeral preview key{' '}
                        <span className="font-mono font-semibold">{columnResult.key_name}</span>
                      </>
                    ) : null}
                    .
                  </>
                )}
                {columnResult.sample_source === 'catalog_unmasked' && (
                  <>
                    Showing {columnResult.samples.length} audited unmasked catalog{' '}
                    {columnResult.samples.length === 1 ? 'sample' : 'samples'}
                    {columnResult.key_name ? (
                      <>
                        {' '}
                        with ephemeral preview key{' '}
                        <span className="font-mono font-semibold">{columnResult.key_name}</span>
                      </>
                    ) : null}
                    {preview?.audit_entry_id ? (
                      <>
                        {' '}
                        (audit{' '}
                        <span className="font-mono font-semibold">{preview.audit_entry_id}</span>
                        ).
                      </>
                    ) : (
                      '.'
                    )}
                  </>
                )}
              </span>
            </div>
          )}

          {columnResult?.dropped && (
            <div
              data-testid="column-preview-dropped"
              className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700"
            >
              Column will be omitted from the target output (<span className="font-mono">drop</span>
              ).
            </div>
          )}

          {columnResult && (
            <div
              className={`overflow-hidden rounded-lg border border-slate-200 transition-opacity ${
                isLoading ? 'opacity-60' : 'opacity-100'
              }`}
            >
              <table
                data-testid="column-preview-table"
                className="w-full border-collapse text-left font-mono text-xs"
              >
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                    <th scope="col" className="px-3 py-2.5">
                      {inputHeader}
                    </th>
                    <th scope="col" className="px-3 py-2.5">
                      Protected Output
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {columnResult.samples.map((pair, idx) => (
                    <tr key={idx} className="hover:bg-slate-50/60">
                      <td className="break-all px-3 py-2.5 text-slate-600">{pair.input}</td>
                      <td className="break-all px-3 py-2.5 font-medium text-indigo-800">
                        {pair.output === null ? (
                          <span className="inline-flex rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                            {columnResult.dropped ? 'DROPPED' : 'NULL'}
                          </span>
                        ) : (
                          pair.output
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {canUnmask && (
            <InlineDisclosure
              open={isUnmaskFormActive}
              onOpenChange={(nextOpen) => {
                setShowUnmaskForm(nextOpen);
                setReasonError(null);
              }}
              fallbackFocusRef={closeButtonRef}
            >
              {({ open: isUnmaskOpen, triggerProps, panelProps, toggle, close }) => (
                <section
                  aria-label="Audited unmasked preview"
                  className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/60 p-3 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-medium text-slate-800">
                      <Lock className="h-3.5 w-3.5 text-slate-600" aria-hidden="true" />
                      <span>Audited unmasked preview</span>
                    </div>
                    {unmaskedReason !== null ? (
                      <button
                        type="button"
                        onClick={handleReturnToMasked}
                        className="font-medium text-indigo-700 hover:underline"
                      >
                        Use masked samples
                      </button>
                    ) : (
                      <button
                        {...triggerProps}
                        type="button"
                        onClick={toggle}
                        className="inline-flex items-center gap-1 font-medium text-indigo-700 hover:underline"
                      >
                        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                        {isUnmaskOpen ? 'Cancel' : 'Preview unmasked'}
                      </button>
                    )}
                  </div>
                  <p id={unmaskHelpId} className="text-[11px] text-slate-600">
                    Requires a business reason and records a tamper-evident{' '}
                    <span className="font-mono">sample.preview_unmasked</span> audit entry.
                  </p>
                  {isUnmaskOpen && (
                    <div {...panelProps}>
                      <form noValidate onSubmit={handleUnmaskSubmit} className="space-y-2 pt-1">
                        <FormField
                          id={reasonInputId}
                          label="Business reason"
                          labelClassName="block text-xs font-medium text-slate-700"
                          error={reasonError}
                          extraDescribedBy={unmaskHelpId}
                        >
                          {(controlProps) => (
                            <TextInput
                              {...controlProps}
                              value={reasonInput}
                              onChange={(e) => {
                                setReasonInput(e.target.value);
                                setReasonError(null);
                              }}
                              placeholder="e.g. Approver verification of MRN tokenization format"
                              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
                            />
                          )}
                        </FormField>
                        <div className="flex items-center gap-2">
                          <button
                            type="submit"
                            className="rounded-full bg-indigo-600 px-3 py-1 text-xs font-semibold text-white hover:bg-indigo-700"
                          >
                            Run audited preview
                          </button>
                          <OutlinedButton
                            onClick={close}
                            className="rounded-full px-2.5 py-1 text-xs font-medium"
                          >
                            Cancel
                          </OutlinedButton>
                        </div>
                      </form>
                    </div>
                  )}
                </section>
              )}
            </InlineDisclosure>
          )}
        </div>

        {/* Drawer Footer */}
        <div className="border-t border-slate-200 bg-slate-50/70 px-5 py-3 text-[11px] text-slate-500">
          {footerNote}
        </div>
      </div>
    </ModalDialog>
  );
}
