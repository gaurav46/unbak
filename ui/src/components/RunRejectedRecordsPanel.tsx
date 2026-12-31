import { useMemo, useState } from 'react';
import { Check, Copy, TriangleExclamationPoint } from 'lucide-react';
import type { DeadLetterArtifact, Run } from '../api/types';
import { EmptyState } from './EmptyState';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ScrollableRegion } from './ScrollableRegion';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { formatBytes, formatNumber } from '../lib/format';

interface RejectedPartitionRow {
  key: string;
  table: string;
  partitionId: string;
  reasonCategory: string;
  rowsRejected: number;
  artifact: DeadLetterArtifact | null;
}

function artifactFilename(uri: string): string {
  const trimmed = uri.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function resolveDestinationPrefix(
  run: Run,
  artifacts: readonly DeadLetterArtifact[],
): string | null {
  const policyPrefix = run.dead_letter_policy?.uri_prefix?.trim();
  if (policyPrefix) {
    return policyPrefix.endsWith('/') ? policyPrefix : `${policyPrefix}/`;
  }
  const firstUri = artifacts[0]?.uri;
  if (!firstUri) return null;
  const idx = firstUri.lastIndexOf('/');
  return idx > 0 ? firstUri.slice(0, idx + 1) : firstUri;
}

function resolveEncryptionBadge(run: Run, artifacts: readonly DeadLetterArtifact[]): string | null {
  const keyId =
    run.dead_letter_policy?.encryption_key_id ??
    artifacts.find((a) => Boolean(a.key_id))?.key_id ??
    null;
  if (!keyId) return null;
  const keyVersion =
    run.dead_letter_policy?.encryption_key_version ??
    artifacts.find((a) => a.key_version !== null && a.key_version !== undefined)?.key_version ??
    null;
  return keyVersion !== null && keyVersion !== undefined
    ? `Encrypted: ${keyId} v${keyVersion}`
    : `Encrypted: ${keyId}`;
}

function copyDestinationLabel(uri: string): string {
  const lower = uri.trim().toLowerCase();
  if (lower.startsWith('s3://')) return 'Copy S3 URI';
  if (lower.startsWith('gs://')) return 'Copy GCS URI';
  if (lower.startsWith('az://') || lower.startsWith('abfs://') || lower.startsWith('abfss://')) {
    return 'Copy Azure URI';
  }
  return 'Copy URI';
}

export interface RunRejectedRecordsPanelProps {
  run: Run;
  onConfigureDeadLetterPolicy?: () => void;
}

export function RunRejectedRecordsPanel({
  run,
  onConfigureDeadLetterPolicy,
}: RunRejectedRecordsPanelProps) {
  const [liveMessage, setLiveMessage] = useState('');
  const { copiedValue, copy } = useCopyFeedback();

  const { rows, allArtifacts, totalRejected, maxPartitionRejected } = useMemo(() => {
    const builtRows: RejectedPartitionRow[] = [];
    const collectedArtifacts: DeadLetterArtifact[] = [];
    let maxInPartition = 0;

    for (const part of run.partitions) {
      const partRejected = part.rows_rejected ?? 0;
      const partArtifacts = part.dead_letter_artifacts ?? [];
      if (partRejected <= 0 && partArtifacts.length === 0) continue;

      maxInPartition = Math.max(maxInPartition, partRejected);
      collectedArtifacts.push(...partArtifacts);

      const table = `${part.table_schema}.${part.table_name}`;
      const reasonEntries = Object.entries(part.rejection_reasons ?? {});
      const reasonSummary =
        reasonEntries.length > 0
          ? reasonEntries
              .map(([reason, count]) =>
                reasonEntries.length > 1 ? `${reason} (${formatNumber(count)})` : reason,
              )
              .join(' · ')
          : 'Data validation error';

      if (partArtifacts.length === 0) {
        builtRows.push({
          key: `${part.id}-no-artifact`,
          table,
          partitionId: part.partition_id,
          reasonCategory: reasonSummary,
          rowsRejected: partRejected,
          artifact: null,
        });
      } else {
        partArtifacts.forEach((artifact, idx) => {
          builtRows.push({
            key: `${part.id}-${artifact.uri}-${idx}`,
            table,
            partitionId: part.partition_id,
            reasonCategory: reasonSummary,
            rowsRejected: partArtifacts.length === 1 ? partRejected : artifact.row_count,
            artifact,
          });
        });
      }
    }

    const total = run.rows_rejected ?? builtRows.reduce((sum, r) => sum + r.rowsRejected, 0);
    return {
      rows: builtRows,
      allArtifacts: collectedArtifacts,
      totalRejected: total,
      maxPartitionRejected: maxInPartition,
    };
  }, [run.partitions, run.rows_rejected]);

  const destinationPrefix = resolveDestinationPrefix(run, allArtifacts);
  const encryptionBadge = resolveEncryptionBadge(run, allArtifacts);
  const maxPerPartitionLimit = run.dead_letter_policy?.max_rejected_rows_per_partition ?? null;
  const thresholdExceeded =
    maxPerPartitionLimit !== null && maxPartitionRejected > maxPerPartitionLimit;
  const policyMode = run.dead_letter_policy?.mode ?? 'fail_partition';

  const handleCopyUri = (uri: string, label: string) => {
    void copy(uri);
    setLiveMessage(`Copied ${label} to clipboard.`);
  };

  if (totalRejected === 0 && rows.length === 0) {
    const isQuarantineEnabled = policyMode === 'quarantine_continue';
    return (
      <EmptyState
        compact
        icon={<TriangleExclamationPoint className="h-4 w-4" />}
        iconTone={isQuarantineEnabled ? 'primary' : 'warning'}
        title="No rejected records"
        description={
          isQuarantineEnabled
            ? 'All rows in this run passed validation and transform checks with zero quarantined records.'
            : 'Dead-letter quarantine is off for this run. Rows that fail validation stop the partition instead of being quarantined.'
        }
        action={
          !isQuarantineEnabled && onConfigureDeadLetterPolicy
            ? {
                label: 'Configure dead-letter policy',
                onClick: onConfigureDeadLetterPolicy,
                variant: 'outlined',
              }
            : undefined
        }
      />
    );
  }

  return (
    <div className="space-y-3" data-testid="run-rejected-records-panel">
      <LiveStatusRegion message={liveMessage} />
      <div
        className={`flex flex-wrap items-center justify-between gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs ${
          thresholdExceeded
            ? 'border-rose-300 bg-rose-50 text-rose-900'
            : 'border-amber-300 bg-amber-50 text-amber-900'
        }`}
      >
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="font-semibold">Dead-letter destination</span>
          {destinationPrefix ? (
            <code className="rounded border border-amber-300 bg-white px-2 py-0.5 font-mono text-[11px] text-slate-800 break-all">
              {destinationPrefix}
            </code>
          ) : (
            <span className="text-amber-800">Not configured</span>
          )}
          {encryptionBadge && (
            <span className="inline-flex items-center rounded-full border border-amber-300 bg-amber-100 px-2.5 py-0.5 text-[11px] font-medium text-amber-900">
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
            <button
              type="button"
              onClick={() => handleCopyUri(destinationPrefix, 'dead-letter destination URI')}
              className="inline-flex items-center gap-1.5 rounded-md border border-amber-600 bg-white px-2.5 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100 transition-colors cursor-pointer"
            >
              {copiedValue === destinationPrefix ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  {copyDestinationLabel(destinationPrefix)}
                </>
              )}
            </button>
          )}
        </div>
      </div>

      <ScrollableRegion
        ariaLabel="Rejected records by partition"
        className="rounded-lg border border-slate-200 bg-white"
      >
        <table className="w-full text-left text-xs">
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
              return (
                <tr key={row.key} className="align-middle hover:bg-slate-50/70">
                  <td className="px-3.5 py-2.5 font-mono font-medium text-slate-900">
                    {row.table}
                  </td>
                  <td className="px-3.5 py-2.5 font-mono text-slate-700">{row.partitionId}</td>
                  <td className="px-3.5 py-2.5 text-slate-700">{row.reasonCategory}</td>
                  <td className="px-3.5 py-2.5 font-semibold tabular-nums text-amber-800">
                    {formatNumber(row.rowsRejected)}
                  </td>
                  <td className="px-3.5 py-2.5 font-mono text-slate-700">
                    {artifact ? (
                      <>
                        {artifactFilename(artifact.uri)}{' '}
                        <span className="text-slate-500">({formatBytes(artifact.byte_size)})</span>
                      </>
                    ) : (
                      <span className="text-slate-400">—</span>
                    )}
                  </td>
                  <td className="px-3.5 py-2.5 text-right">
                    {artifact ? (
                      <button
                        type="button"
                        onClick={() => handleCopyUri(artifact.uri, `artifact URI ${artifact.uri}`)}
                        className="inline-flex items-center gap-1 rounded-md border border-outline bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
                      >
                        {copiedValue === artifact.uri ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-700" aria-hidden="true" />
                            Copied
                          </>
                        ) : (
                          'Copy URI'
                        )}
                      </button>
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
    </div>
  );
}
