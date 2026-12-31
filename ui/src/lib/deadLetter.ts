import type { DeadLetterArtifact, Run } from '../api/types';
import { formatNumber } from './format';

const SLUG_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const ACRONYM_MAP: Record<string, string> = {
  utf8: 'UTF-8',
  json: 'JSON',
  sql: 'SQL',
  csv: 'CSV',
  pii: 'PII',
  phi: 'PHI',
  mrn: 'MRN',
  ssn: 'SSN',
  id: 'ID',
  uri: 'URI',
  url: 'URL',
  uuid: 'UUID',
  kms: 'KMS',
  kek: 'KEK',
};

function formatSlugPhrase(slug: string): string {
  const tokens = slug
    .trim()
    .split(/[_-]+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return slug;

  return tokens
    .map((token, index) => {
      const lower = token.toLowerCase();
      const acronym = Object.hasOwn(ACRONYM_MAP, lower) ? ACRONYM_MAP[lower] : undefined;
      if (acronym) return acronym;
      if (index === 0) {
        return lower.charAt(0).toUpperCase() + lower.slice(1);
      }
      return lower;
    })
    .join(' ');
}

/**
 * Formats a structured backend rejection reason slug (`<stage>:<code_slug>`) into a
 * human-readable label (e.g. `transform:invalid_date` -> `Transform: Invalid date`).
 *
 * Non-colon strings (such as already human-readable labels like `Decimal overflow`)
 * and malformed colon strings are returned trimmed as-is.
 */
export function formatRejectionReason(rawReason: string): string {
  const trimmed = rawReason.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0 || colonIdx === trimmed.length - 1) {
    return trimmed;
  }

  const stage = trimmed.slice(0, colonIdx);
  const code = trimmed.slice(colonIdx + 1);
  if (!SLUG_SEGMENT_RE.test(stage) || !SLUG_SEGMENT_RE.test(code)) {
    return trimmed;
  }

  return `${formatSlugPhrase(stage)}: ${formatSlugPhrase(code)}`;
}

export interface FormattedRejectionReasonSummary {
  label: string;
  rawTitle: string | undefined;
}

/**
 * Formats a map of rejection reason counts into a single human-readable summary string
 * along with an optional raw-slug tooltip when any entry was transformed from a slug.
 */
export function formatRejectionReasonSummary(
  reasons: Record<string, number> | null | undefined,
): FormattedRejectionReasonSummary {
  const entries = Object.entries(reasons ?? {});
  if (entries.length === 0) {
    return { label: 'Data validation error', rawTitle: undefined };
  }

  let hasFormattedDiff = false;
  const formattedParts: string[] = [];
  const rawParts: string[] = [];

  for (const [rawReason, count] of entries) {
    const trimmedRaw = rawReason.trim();
    const formatted = formatRejectionReason(rawReason);
    if (formatted !== trimmedRaw) {
      hasFormattedDiff = true;
    }
    if (entries.length > 1) {
      const formattedCount = formatNumber(count);
      formattedParts.push(`${formatted} (${formattedCount})`);
      rawParts.push(`${trimmedRaw} (${formattedCount})`);
    } else {
      formattedParts.push(formatted);
      rawParts.push(trimmedRaw);
    }
  }

  return {
    label: formattedParts.join(' · '),
    rawTitle: hasFormattedDiff ? rawParts.join(' · ') : undefined,
  };
}

export function artifactFilename(uri: string): string {
  const trimmed = uri.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

export function resolveDestinationPrefix(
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

export function resolveEncryptionBadge(
  run: Run,
  artifacts: readonly DeadLetterArtifact[],
): string | null {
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

export function copyDestinationLabel(uri: string): string {
  const lower = uri.trim().toLowerCase();
  if (lower.startsWith('s3://')) return 'Copy S3 URI';
  if (lower.startsWith('gs://')) return 'Copy GCS URI';
  if (lower.startsWith('az://') || lower.startsWith('abfs://') || lower.startsWith('abfss://')) {
    return 'Copy Azure URI';
  }
  return 'Copy URI';
}

interface RejectedPartitionRow {
  key: string;
  table: string;
  partitionId: string;
  reasonCategory: string;
  reasonRawTitle: string | undefined;
  rowsRejected: number;
  artifact: DeadLetterArtifact | null;
}

interface DeadLetterSummary {
  rows: RejectedPartitionRow[];
  allArtifacts: DeadLetterArtifact[];
  totalRejected: number;
  maxPartitionRejected: number;
}

/**
 * Derives per-partition dead-letter table rows and aggregate rejection counts from a `Run`.
 *
 * When a partition has `rows_rejected === 0` (or absent) but reports one or more dead-letter
 * artifacts with positive `row_count`, the effective partition count falls back to the artifact
 * row counts so neither the table nor `maxPartitionRejected` silently displays zero.
 */
export function deriveDeadLetterSummary(run: Run): DeadLetterSummary {
  const builtRows: RejectedPartitionRow[] = [];
  const collectedArtifacts: DeadLetterArtifact[] = [];
  let maxInPartition = 0;

  for (const part of run.partitions) {
    const partRejected = part.rows_rejected ?? 0;
    const partArtifacts = part.dead_letter_artifacts ?? [];
    if (partRejected <= 0 && partArtifacts.length === 0) continue;

    const artifactRowSum = partArtifacts.reduce((sum, artifact) => sum + artifact.row_count, 0);
    const effectivePartRejected = partRejected > 0 ? partRejected : artifactRowSum;

    maxInPartition = Math.max(maxInPartition, effectivePartRejected);
    collectedArtifacts.push(...partArtifacts);

    const table = `${part.table_schema}.${part.table_name}`;
    const reasonSummary = formatRejectionReasonSummary(part.rejection_reasons);

    if (partArtifacts.length === 0) {
      builtRows.push({
        key: `${part.id}-no-artifact`,
        table,
        partitionId: part.partition_id,
        reasonCategory: reasonSummary.label,
        reasonRawTitle: reasonSummary.rawTitle,
        rowsRejected: partRejected,
        artifact: null,
      });
    } else {
      partArtifacts.forEach((artifact, idx) => {
        builtRows.push({
          key: `${part.id}-${artifact.uri}-${idx}`,
          table,
          partitionId: part.partition_id,
          reasonCategory: reasonSummary.label,
          reasonRawTitle: reasonSummary.rawTitle,
          rowsRejected:
            partArtifacts.length === 1
              ? partRejected > 0
                ? partRejected
                : artifact.row_count
              : artifact.row_count,
          artifact,
        });
      });
    }
  }

  const derivedTotal = builtRows.reduce((sum, r) => sum + r.rowsRejected, 0);
  const runRejected = run.rows_rejected ?? 0;
  const total = runRejected > 0 ? runRejected : derivedTotal;

  return {
    rows: builtRows,
    allArtifacts: collectedArtifacts,
    totalRejected: total,
    maxPartitionRejected: maxInPartition,
  };
}
