import { useMemo, useState } from 'react';
import { TriangleExclamationPoint } from 'lucide-react';
import type { Run } from '../api/types';
import { DetailPopover } from './DetailPopover';
import { EmptyState } from './EmptyState';
import { CopyButton } from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ScrollableRegion } from './ScrollableRegion';
import {
  artifactFilename,
  copyDestinationLabel,
  deriveDeadLetterSummary,
  formatRejectionReasonSummary,
  resolveDestinationPrefix,
  resolveEncryptionBadge,
} from '../lib/deadLetter';
import { formatBytes, formatNumber, formatRowActionLabel } from '../lib/format';

const BANNER_TONE_CLASSES = {
  amber: {
    container: 'border-amber-300 bg-amber-50 text-amber-900',
    code: 'border-amber-300 bg-white text-slate-800',
    fallbackLabel: 'text-amber-800',
    encryptionBadge: 'border-amber-300 bg-amber-100 text-amber-900',
    copySurface: 'amber' as const,
  },
  rose: {
    container: 'border-rose-300 bg-rose-50 text-rose-900',
    code: 'border-rose-300 bg-white text-slate-800',
    fallbackLabel: 'text-rose-800',
    encryptionBadge: 'border-rose-300 bg-rose-100 text-rose-900',
    copySurface: 'rose' as const,
  },
} as const;

export interface RunRejectedRecordsPanelProps {
  run: Run;
}

export function RunRejectedRecordsPanel({ run }: RunRejectedRecordsPanelProps) {
  const [copyFeedback, setCopyFeedback] = useState<{
    tone: 'success' | 'error';
    message: string;
  } | null>(null);

  const { rows, allArtifacts, totalRejected, maxPartitionRejected } = useMemo(
    () => deriveDeadLetterSummary(run),
    [run],
  );

  const destinationPrefix = resolveDestinationPrefix(run, allArtifacts);
  const encryptionBadge = resolveEncryptionBadge(run, allArtifacts);
  const maxPerPartitionLimit = run.dead_letter_policy?.max_rejected_rows_per_partition ?? null;
  const thresholdExceeded =
    maxPerPartitionLimit !== null && maxPartitionRejected > maxPerPartitionLimit;
  const policyMode = run.dead_letter_policy?.mode ?? 'fail_partition';
  const bannerTone = thresholdExceeded ? BANNER_TONE_CLASSES.rose : BANNER_TONE_CLASSES.amber;

  const runReasonSummary = useMemo(() => {
    const entries = Object.entries(run.rejection_reasons ?? {});
    return entries.length > 0 ? formatRejectionReasonSummary(run.rejection_reasons) : null;
  }, [run.rejection_reasons]);

  if (totalRejected === 0 && rows.length === 0) {
    return (
      <EmptyState
        compact
        icon={<TriangleExclamationPoint className="h-4 w-4" />}
        title="No rejected records"
        description={
          policyMode === 'quarantine_continue'
            ? 'All rows in this run passed validation and transform checks with zero quarantined records.'
            : 'Dead-letter quarantine is disabled (fail_partition mode). No rejected records were captured for this run.'
        }
      />
    );
  }

  return (
    <div className="space-y-3" data-testid="run-rejected-records-panel">
      <LiveStatusRegion
        message={copyFeedback?.message ?? null}
        tone={copyFeedback?.tone ?? 'success'}
        onDismiss={() => setCopyFeedback(null)}
      />
      <div
        data-testid="run-rejected-records-banner"
        className={`flex flex-wrap items-center justify-between gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs ${bannerTone.container}`}
      >
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="font-semibold">Dead-letter destination</span>
          {thresholdExceeded && (
            <span className="inline-flex items-center gap-1 rounded-full border border-rose-400 bg-rose-100 px-2.5 py-0.5 text-[11px] font-semibold text-rose-900">
              <TriangleExclamationPoint
                className="h-3 w-3 shrink-0 text-rose-700"
                aria-hidden="true"
              />
              Threshold exceeded
            </span>
          )}
          {destinationPrefix ? (
            <code
              className={`rounded border px-2 py-0.5 font-mono text-[11px] break-all ${bannerTone.code}`}
            >
              {destinationPrefix}
            </code>
          ) : (
            <span className={bannerTone.fallbackLabel}>Not configured</span>
          )}
          {encryptionBadge && (
            <span
              className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${bannerTone.encryptionBadge}`}
            >
              {encryptionBadge}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <span className="font-medium tabular-nums">
            {maxPerPartitionLimit !== null
              ? `Max partition: ${formatNumber(maxPartitionRejected)} / ${formatNumber(maxPerPartitionLimit)} limit${
                  totalRejected !== maxPartitionRejected
                    ? ` (${formatNumber(totalRejected)} total)`
                    : ''
                }`
              : `Total rejected: ${formatNumber(totalRejected)}`}
          </span>
          {destinationPrefix && (
            <CopyButton
              value={destinationPrefix}
              itemLabel="dead-letter destination URI"
              label={copyDestinationLabel(destinationPrefix)}
              ariaLabel={copyDestinationLabel(destinationPrefix)}
              surface={bannerTone.copySurface}
              onCopySuccess={(message) => setCopyFeedback({ tone: 'success', message })}
              onCopyError={(message) => setCopyFeedback({ tone: 'error', message })}
            />
          )}
        </div>
      </div>

      {rows.length > 0 ? (
        <ScrollableRegion
          ariaLabel="Rejected records by partition"
          className="rounded-lg border border-slate-200 bg-white"
        >
          <table aria-label="Rejected records by partition" className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
              <tr>
                <th scope="col" className="px-3.5 py-2.5">
                  Table
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Partition
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Reason Category
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Rows Rejected
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Artifact File
                </th>
                <th scope="col" className="px-3.5 py-2.5 text-right">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((row) => {
                const { artifact } = row;
                const artifactSubject = artifact
                  ? `${row.table} ${row.partitionId} (${artifactFilename(artifact.uri)})`
                  : '';
                return (
                  <tr key={row.key} className="align-middle hover:bg-slate-50/70">
                    <td className="px-3.5 py-2.5 font-mono font-medium text-slate-900">
                      {row.table}
                    </td>
                    <td className="px-3.5 py-2.5 font-mono text-slate-700">{row.partitionId}</td>
                    <td className="px-3.5 py-2.5 text-slate-700">
                      {row.reasonRawTitle ? (
                        <DetailPopover
                          heading="Raw rejection reason"
                          content={row.reasonRawTitle}
                          ariaLabel={`Raw rejection reason for ${row.table} ${row.partitionId}`}
                          contentMonospace
                          resetKey={run.id}
                          triggerClassName="inline-flex min-h-6 items-center rounded-xs text-left text-slate-700 hover:text-slate-900 underline decoration-dotted decoration-slate-400 underline-offset-2 cursor-pointer"
                        >
                          {row.reasonCategory}
                        </DetailPopover>
                      ) : (
                        row.reasonCategory
                      )}
                    </td>
                    <td className="px-3.5 py-2.5 font-semibold tabular-nums text-amber-800">
                      {formatNumber(row.rowsRejected)}
                    </td>
                    <td className="px-3.5 py-2.5 font-mono text-slate-700">
                      {artifact ? (
                        <>
                          {artifactFilename(artifact.uri)}{' '}
                          <span className="text-slate-500">
                            ({formatBytes(artifact.byte_size)})
                          </span>
                        </>
                      ) : (
                        <span className="text-slate-400">—</span>
                      )}
                    </td>
                    <td className="px-3.5 py-2.5 text-right">
                      {artifact ? (
                        <CopyButton
                          value={artifact.uri}
                          itemLabel={`artifact URI for ${artifactSubject}`}
                          label="Copy URI"
                          ariaLabel={formatRowActionLabel('Copy URI', artifactSubject)}
                          copiedAriaLabel={formatRowActionLabel('Copied', artifactSubject)}
                          failedAriaLabel={formatRowActionLabel('Copy failed', artifactSubject)}
                          surface="white"
                          onCopySuccess={(message) => setCopyFeedback({ tone: 'success', message })}
                          onCopyError={(message) => setCopyFeedback({ tone: 'error', message })}
                        />
                      ) : (
                        <span className="text-slate-400">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </ScrollableRegion>
      ) : (
        <div
          className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700 space-y-1.5"
          data-testid="run-rejected-records-fallback"
        >
          <p className="font-medium text-slate-900">
            {formatNumber(totalRejected)} rejected{' '}
            {totalRejected === 1 ? 'record was' : 'records were'} recorded at the run level, with no
            per-partition artifact details available.
          </p>
          {runReasonSummary && (
            <p className="text-slate-600">
              Reasons:{' '}
              {runReasonSummary.rawTitle ? (
                <DetailPopover
                  heading="Raw rejection reason"
                  content={runReasonSummary.rawTitle}
                  ariaLabel="Raw rejection reason details"
                  contentMonospace
                  resetKey={run.id}
                  triggerClassName="inline-flex min-h-6 items-center rounded-xs text-left text-slate-600 hover:text-slate-900 underline decoration-dotted decoration-slate-400 underline-offset-2 cursor-pointer"
                >
                  {runReasonSummary.label}
                </DetailPopover>
              ) : (
                runReasonSummary.label
              )}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
