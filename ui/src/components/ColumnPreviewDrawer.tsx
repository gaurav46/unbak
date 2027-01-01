import { useEffect, useId, useRef, useState, type SubmitEvent } from 'react';
import { Eye, Info, Lock, TriangleExclamationPoint, X } from 'lucide-react';
import type { PolicyColumnRule, PolicyTableRule } from '../api/types';
import {
  ActionButton,
  FormField,
  OutlinedButton,
  TextInput,
  focusFieldById,
  Heading,
} from './FormControls';
import { InlineDisclosure } from './InlineDisclosure';
import { LoadingStatus } from './LiveStatusRegion';
import { SlideOverDrawer } from './SlideOverDrawer';
import { QueryErrorBanner } from './QueryErrorBanner';
import { useColumnPreview } from './useColumnPreview';
import { useSession } from '../context/SessionContext';
import { normalizeTableWhereFilter } from '../lib/previewTableRule';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';

export interface ColumnPreviewDrawerProps {
  policyId: string;
  snapshotId: string | null;
  tableRule: PolicyTableRule;
  columnRule: PolicyColumnRule;
  onClose: () => void;
  /** Optional footer note overriding the default modal preview hint. */
  footerNote?: string;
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
  const unmaskTriggerRef = useRef<HTMLButtonElement | null>(null);
  const { hasPermission } = useSession();
  const canUnmask = hasPermission('samples:unmask');

  const [showUnmaskForm, setShowUnmaskForm] = useState(false);
  const [reasonInput, setReasonInput] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [unmaskedReason, setUnmaskedReason] = useState<string | null>(null);

  const armReturnToMaskedFocusRestore = useDismissFocusRestore({
    isVisible: unmaskedReason !== null,
    returnFocusRef: unmaskTriggerRef,
    fallbackRef: closeButtonRef,
    fallbackToMainContent: false,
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

  const { preview, columnResult, error, isLoading, retry } = useColumnPreview({
    policyId,
    snapshotId,
    tableRule,
    columnRule,
    useUnmasked: canUnmask && effectiveUnmaskedReason !== null,
    reason: effectiveUnmaskedReason,
  });

  const badgeClassification =
    columnRule.classification ?? columnResult?.classification ?? 'unclassified';
  const activeWhereFilter = normalizeTableWhereFilter(tableRule.where_filter);
  const excludedRowCount = preview ? preview.rows.filter((row) => row.excluded).length : null;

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
    armReturnToMaskedFocusRestore();
    setUnmaskedReason(null);
    setReasonInput('');
    setReasonError(null);
  };

  return (
    <SlideOverDrawer
      open
      onClose={onClose}
      labelledBy={titleId}
      initialFocusRef={closeButtonRef}
      preventClose={isUnmaskFormActive}
      dialogTestId="column-preview-drawer"
      widthClassName="max-w-[400px]"
      header={
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Heading level="drawer" id={titleId}>
                Column Preview
              </Heading>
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
      }
      bodyClassName="space-y-4 p-5"
      footer={
        <div className="border-t border-slate-200 bg-slate-50/70 px-5 py-3 text-[11px] text-slate-500">
          {footerNote}
        </div>
      }
    >
      <LoadingStatus
        active={isLoading}
        testId="column-preview-loading"
        className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600"
      >
        <span
          className="inline-block h-2 w-2 animate-pulse rounded-full bg-indigo-600"
          aria-hidden="true"
        />
        Updating preview…
      </LoadingStatus>

      {Boolean(error) && (
        <QueryErrorBanner
          error={error}
          title="Unable to load column preview."
          fallback="Could not preview column output."
          onRetry={retry}
          isRetrying={isLoading}
          testId="column-preview-error"
        />
      )}

      <div role="status" aria-live="polite" aria-atomic="true" className="empty:m-0">
        {columnResult && columnResult.warnings.length > 0 && (
          <section
            aria-label="Policy validation warnings"
            data-testid="column-preview-warnings"
            className="space-y-1.5 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900"
          >
            <div className="flex items-center gap-1.5 font-semibold text-amber-900">
              <TriangleExclamationPoint
                className="h-3.5 w-3.5 shrink-0 text-amber-700"
                aria-hidden="true"
              />
              <span>Policy validation warnings</span>
            </div>
            <ul className="list-disc space-y-1 pl-4 leading-relaxed">
              {columnResult.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </section>
        )}
      </div>

      <div role="status" aria-live="polite" aria-atomic="true" className="empty:m-0">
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
                      <span className="font-mono font-semibold">{preview.audit_entry_id}</span>).
                    </>
                  ) : (
                    '.'
                  )}
                </>
              )}
            </span>
          </div>
        )}
      </div>

      <div role="status" aria-live="polite" aria-atomic="true" className="empty:m-0">
        {columnResult?.dropped && (
          <div
            data-testid="column-preview-dropped"
            className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700"
          >
            Column will be omitted from the target output (<span className="font-mono">drop</span>
            ).
          </div>
        )}
      </div>

      {activeWhereFilter && (
        <div
          data-testid="column-preview-where-filter"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="font-medium text-slate-600">Table WHERE filter:</span>
            <code className="break-all rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[11px] text-slate-900">
              {activeWhereFilter}
            </code>
          </div>
          {excludedRowCount !== null && (
            <span
              data-testid="column-preview-excluded-count"
              className={`whitespace-nowrap rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                excludedRowCount > 0
                  ? 'border-rose-200 bg-rose-50 text-rose-800'
                  : 'border-slate-200 bg-white text-slate-600'
              }`}
            >
              {excludedRowCount} {excludedRowCount === 1 ? 'row' : 'rows'} excluded
            </span>
          )}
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
            aria-label={`Column preview for ${tableRule.schema_name}.${tableRule.table_name}.${columnRule.column}`}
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
              {columnResult.samples.map((pair, idx) => {
                const isExcluded = preview?.rows[idx]?.excluded === true;
                return (
                  <tr
                    key={idx}
                    data-testid={`column-preview-row-${idx}`}
                    className={
                      isExcluded
                        ? 'bg-rose-50/40 text-slate-400 line-through'
                        : 'hover:bg-slate-50/60'
                    }
                  >
                    <td
                      className={`break-all px-3 py-2.5 ${
                        isExcluded ? 'text-slate-400' : 'text-slate-600'
                      }`}
                    >
                      <div className="flex items-start gap-1.5">
                        {isExcluded && (
                          <span className="mt-0.5 inline-block shrink-0 rounded bg-rose-100 px-1 py-0.25 text-[9px] font-semibold uppercase text-rose-700 no-underline">
                            excl
                          </span>
                        )}
                        <span>{pair.input}</span>
                      </div>
                    </td>
                    <td
                      className={`break-all px-3 py-2.5 font-medium ${
                        isExcluded ? 'text-slate-400' : 'text-indigo-800'
                      }`}
                    >
                      {pair.output === null ? (
                        <span className="inline-flex rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                          {columnResult.dropped ? 'DROPPED' : 'NULL'}
                        </span>
                      ) : (
                        pair.output
                      )}
                    </td>
                  </tr>
                );
              })}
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
                    ref={(node) => {
                      triggerProps.ref.current = node;
                      unmaskTriggerRef.current = node;
                    }}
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
                      <ActionButton type="submit" tone="primary" size="sm">
                        Run audited preview
                      </ActionButton>
                      <OutlinedButton onClick={close} size="sm">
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
    </SlideOverDrawer>
  );
}
