import type { RefObject } from 'react';
import {
  CircleCheck,
  Download,
  Lightbulb,
  LoaderCircle,
  ShieldExclamationPoint,
} from 'lucide-react';
import type { PolicyPrivacySummaryResponse } from '../api/types';
import { ActionButton, OutlinedButton } from './FormControls';
import { LoadingStatus } from './LiveStatusRegion';
import { QueryErrorBanner } from './QueryErrorBanner';

export interface PrivacyHubSummaryStripProps {
  summary: PolicyPrivacySummaryResponse | undefined;
  isLoading: boolean;
  isFetching: boolean;
  isSyncingCoverage: boolean;
  error: unknown;
  onRetry: () => void;
  atRiskOnly: boolean;
  onToggleAtRiskOnly: () => void;
  onOpenRecommendations: () => void;
  recommendationsButtonRef?: RefObject<HTMLButtonElement | null>;
  onExportCsv: () => void;
  onExportJson: () => void;
  canAuthor: boolean;
}

export function PrivacyHubSummaryStrip({
  summary,
  isLoading,
  isFetching,
  isSyncingCoverage,
  error,
  onRetry,
  atRiskOnly,
  onToggleAtRiskOnly,
  onOpenRecommendations,
  recommendationsButtonRef,
  onExportCsv,
  onExportJson,
  canAuthor,
}: PrivacyHubSummaryStripProps) {
  const isInitialLoading = !error && isLoading && !summary;

  if (error) {
    return (
      <>
        <LoadingStatus active={false} className="text-xs text-slate-600">
          Computing protection coverage…
        </LoadingStatus>
        <QueryErrorBanner
          error={error}
          title="Unable to load Privacy Hub protection coverage."
          fallback="Could not compute protection coverage for this policy."
          onRetry={onRetry}
          isRetrying={isFetching}
          testId="privacy-hub-error"
        />
      </>
    );
  }

  if (!isInitialLoading && !summary) {
    return (
      <LoadingStatus active={false} className="text-xs text-slate-600">
        Computing protection coverage…
      </LoadingStatus>
    );
  }

  const atRiskPct = summary ? Math.round(summary.at_risk_pct) : 0;
  const protectedPct = summary ? Math.round(summary.protected_pct) : 0;
  const notSensitivePct = summary ? Math.round(summary.not_sensitive_pct) : 0;
  const hasRecommendations = Boolean(summary && summary.total_recommendations > 0);
  const isSyncing = isSyncingCoverage || isLoading || isFetching;
  const syncingDisabledReason = 'Waiting for coverage to finish updating';
  const exportDisabled = isSyncing || !summary || summary.total_columns === 0;
  const exportDisabledReason = isSyncing
    ? syncingDisabledReason
    : !summary || summary.total_columns === 0
      ? 'No catalog columns available to export'
      : undefined;

  return (
    <section
      aria-label="Protection Coverage"
      aria-busy={isInitialLoading || isSyncing}
      data-testid="privacy-hub-strip"
      className={
        isInitialLoading
          ? 'rounded-xl border border-slate-200 bg-white p-4 shadow-xs'
          : 'rounded-xl border border-slate-200 bg-white p-4 shadow-xs space-y-3'
      }
    >
      <LoadingStatus active={isInitialLoading} className="text-xs text-slate-600">
        Computing protection coverage…
      </LoadingStatus>
      {summary && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <div className="flex items-center gap-2.5">
                <h3 className="text-sm font-semibold text-slate-900">Protection Coverage</h3>
                <span
                  aria-live="polite"
                  aria-atomic="true"
                  data-testid="privacy-hub-sync-status"
                  className={
                    isSyncing
                      ? 'inline-flex items-center gap-1.5 rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-800'
                      : 'sr-only'
                  }
                >
                  {isSyncing && (
                    <>
                      <LoaderCircle className="h-3 w-3 animate-spin shrink-0" aria-hidden="true" />
                      <span>Updating coverage…</span>
                    </>
                  )}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-4 text-xs font-medium tabular-nums">
                <button
                  type="button"
                  onClick={onToggleAtRiskOnly}
                  aria-pressed={atRiskOnly}
                  data-testid="privacy-hub-at-risk-metric"
                  className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-rose-700 hover:bg-rose-50 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
                >
                  <span
                    className="h-2.5 w-2.5 rounded-full bg-rose-600 shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    {summary.at_risk_columns} At-Risk ({atRiskPct}%)
                  </span>
                </button>
                <div
                  data-testid="privacy-hub-protected-metric"
                  className="inline-flex items-center gap-1.5 text-emerald-800"
                >
                  <span
                    className="h-2.5 w-2.5 rounded-full bg-emerald-700 shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    {summary.protected_columns} Protected ({protectedPct}%)
                  </span>
                </div>
                <div
                  data-testid="privacy-hub-not-sensitive-metric"
                  className="inline-flex items-center gap-1.5 text-slate-600"
                >
                  <span
                    className="h-2.5 w-2.5 rounded-full bg-slate-400 shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    {summary.not_sensitive_columns} Not Sensitive ({notSensitivePct}%)
                  </span>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                aria-pressed={atRiskOnly}
                data-testid="privacy-hub-at-risk-filter"
                onClick={onToggleAtRiskOnly}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition-colors ${
                  atRiskOnly
                    ? 'border-rose-700 bg-rose-50 text-rose-800'
                    : 'border-outline bg-slate-50 text-slate-700 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <span className="h-2 w-2 rounded-full bg-rose-600 shrink-0" aria-hidden="true" />
                <span>At-Risk Only</span>
              </button>
              <OutlinedButton
                onClick={onExportCsv}
                disabled={exportDisabled}
                disabledReason={exportDisabledReason}
                aria-label="Export CSV privacy report"
                data-testid="privacy-hub-export-csv"
                size="sm"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                Export CSV
              </OutlinedButton>
              <OutlinedButton
                onClick={onExportJson}
                disabled={exportDisabled}
                disabledReason={exportDisabledReason}
                aria-label="Export JSON privacy report"
                data-testid="privacy-hub-export-json"
                size="sm"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                Export JSON
              </OutlinedButton>
            </div>
          </div>

          {/* Segmented horizontal progress bar */}
          <div
            role="img"
            aria-label={`Protection coverage: ${atRiskPct}% at-risk, ${protectedPct}% protected, ${notSensitivePct}% not sensitive`}
            className={`flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-slate-100 transition-opacity ${
              isSyncing ? 'opacity-55' : ''
            }`}
          >
            {summary.at_risk_columns > 0 && (
              <div className="h-full bg-rose-600" style={{ width: `${summary.at_risk_pct}%` }} />
            )}
            {summary.protected_columns > 0 && (
              <div
                className="h-full bg-emerald-700"
                style={{ width: `${summary.protected_pct}%` }}
              />
            )}
            {summary.not_sensitive_columns > 0 && (
              <div
                className="h-full bg-slate-300"
                style={{ width: `${summary.not_sensitive_pct}%` }}
              />
            )}
          </div>

          {/* Sensitivity Recommendations Callout */}
          {hasRecommendations ? (
            <div
              data-testid="privacy-hub-recommendations-banner"
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-600/70 bg-amber-50/80 px-3.5 py-2.5"
            >
              <div className="flex items-center gap-2 text-xs font-medium text-amber-950">
                <Lightbulb className="h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
                <span className="tabular-nums">
                  {summary.total_recommendations} sensitive{' '}
                  {summary.total_recommendations === 1 ? 'column has' : 'columns have'} recommended
                  rules
                </span>
              </div>
              <ActionButton
                ref={recommendationsButtonRef}
                onClick={onOpenRecommendations}
                disabled={isSyncing}
                disabledReason={isSyncing ? syncingDisabledReason : undefined}
                data-testid="privacy-hub-review-apply-btn"
                className="shrink-0"
              >
                {canAuthor ? 'Review & Apply' : 'Review Recommendations'}
              </ActionButton>
            </div>
          ) : summary.total_columns > 0 ? (
            <div
              data-testid="privacy-hub-all-protected"
              className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3.5 py-2 text-xs font-medium text-emerald-900"
            >
              <CircleCheck className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
              <span>All sensitive columns in included tables are protected.</span>
            </div>
          ) : (
            <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs text-slate-600">
              <ShieldExclamationPoint
                className="h-4 w-4 shrink-0 text-slate-500"
                aria-hidden="true"
              />
              <span>
                No catalog columns discovered yet for this policy&apos;s source connection.
              </span>
            </div>
          )}
        </>
      )}
    </section>
  );
}
