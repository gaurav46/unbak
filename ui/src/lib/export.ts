import type {
  ComplianceReport,
  LineageEdge,
  PolicyPrivacySummaryResponse,
  PrivacyStatus,
  RunPrivacyReport,
  RunPrivacyReportColumn,
} from '../api/types';

export type CsvCellValue = string | number | boolean | null | undefined;

/**
 * Neutralize spreadsheet formula injection (`=`, `+`, `-`, `@`, tab, CR, LF, or leading whitespace
 * before `=`, `+`, `-`, `@`) by prefixing with a single quote, then apply RFC 4180 quoting when a
 * cell contains commas, quotes, or newlines.
 */
export function sanitizeCsvCell(value: CsvCellValue): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const neutralized =
    /^[=+\-@\t\r\n]/.test(raw) || /^[=+\-@]/.test(raw.trimStart()) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(neutralized)) {
    return `"${neutralized.replaceAll('"', '""')}"`;
  }
  return neutralized;
}

export function toCsv(
  headers: readonly string[],
  rows: readonly (readonly CsvCellValue[])[],
): string {
  const lines = [headers.map((h) => sanitizeCsvCell(h)).join(',')];
  for (const row of rows) {
    lines.push(row.map((cell) => sanitizeCsvCell(cell)).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * Format a committed run's `ComplianceReport` as a self-contained CSV containing report-level
 * integrity metadata, key versions, row-rule hits, and every column's classification & rule.
 */
export function formatComplianceReportCsv(report: ComplianceReport): string {
  const keyVersions = Object.entries(report.key_versions)
    .map(([k, v]) => `${k}:v${v}`)
    .join('; ');
  const rowRuleHits = Object.entries(report.row_rule_hits)
    .map(([rule, hits]) => `${rule}:${hits}`)
    .join('; ');
  const rejectionReasons = Object.entries(report.rejection_reasons ?? {})
    .map(([reason, count]) => `${reason}:${count}`)
    .join('; ');
  const deadLetterArtifacts = (report.dead_letter_artifacts ?? [])
    .map((artifact) =>
      artifact.key_id
        ? `${artifact.uri} (${artifact.row_count} rows, ${artifact.key_id}${
            artifact.key_version !== null && artifact.key_version !== undefined
              ? ` v${artifact.key_version}`
              : ''
          })`
        : `${artifact.uri} (${artifact.row_count} rows)`,
    )
    .join('; ');
  const approverIds = report.approver_ids.join('; ');

  const headers = [
    'report_id',
    'run_id',
    'policy_version_id',
    'snapshot_hash',
    'report_hash',
    'created_at',
    'leak_scan_passed',
    'fuzzy_pages_measured',
    'rows_in',
    'rows_out',
    'rows_rejected',
    'rejection_reasons',
    'dead_letter_artifacts',
    'approver_ids',
    'key_versions',
    'row_rule_hits',
    'table',
    'column',
    'classification',
    'rule',
  ] as const;

  const baseCells = [
    report.id,
    report.run_id,
    report.policy_version_id,
    report.snapshot_hash,
    report.report_hash,
    report.created_at,
    report.leak_scan_passed,
    report.fuzzy_pages_measured,
    report.rows_in,
    report.rows_out,
    report.rows_rejected ?? 0,
    rejectionReasons,
    deadLetterArtifacts,
    approverIds,
    keyVersions,
    rowRuleHits,
  ];

  const rows =
    report.column_summary.length > 0
      ? report.column_summary.map((col) => [
          ...baseCells,
          col.table,
          col.column,
          col.classification,
          col.rule,
        ])
      : [[...baseCells, '', '', '', '']];

  return toCsv(headers, rows);
}

export function formatComplianceReportJson(report: ComplianceReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export interface RunPrivacyReportExportFilters {
  status?: PrivacyStatus;
  rank?: 1 | 2 | 3 | 4 | 5 | 6;
  search?: string;
}

export interface RunPrivacyReportExportOptions {
  /** Optional subset of columns to export (e.g. currently filtered rows). Defaults to `report.columns`. */
  columns?: readonly RunPrivacyReportColumn[];
  /** Marks the export as filtered when true. */
  filtered?: boolean;
  /** Optional active filter metadata included in filtered JSON exports. */
  filters?: RunPrivacyReportExportFilters;
}

/**
 * Format an immutable per-run `RunPrivacyReport` as RFC 4180 CSV matching the backend
 * `GET /api/runs/{id}/privacy-report?format=csv` columns.
 *
 * When `options.columns` is provided, only those rows are serialized while preserving the
 * exact column order and full snapshot `report_hash`.
 */
export function formatRunPrivacyReportCsv(
  report: RunPrivacyReport,
  options?: RunPrivacyReportExportOptions,
): string {
  const headers = [
    'table',
    'column',
    'classification',
    'privacy_status',
    'action',
    'privacy_rank',
    'rationale',
    'report_hash',
    'policy_version',
    'run_id',
  ];
  const columns = options?.columns ?? report.columns;
  const rows = columns.map((col) => [
    col.table,
    col.column,
    col.classification,
    col.privacy_status,
    col.action,
    col.privacy_rank,
    col.rationale,
    report.report_hash,
    report.policy_version,
    report.run_id,
  ]);
  return toCsv(headers, rows);
}

/**
 * Format an immutable per-run `RunPrivacyReport` as pretty-printed JSON.
 *
 * Full exports preserve the exact `RunPrivacyReport` payload. Filtered exports preserve
 * the immutable snapshot `report_hash` and `total_columns` while adding `filtered: true`,
 * `exported_columns`, and any supplied active `filters`.
 */
export function formatRunPrivacyReportJson(
  report: RunPrivacyReport,
  options?: RunPrivacyReportExportOptions,
): string {
  const isFiltered = options?.filtered ?? options?.columns !== undefined;
  if (!isFiltered) {
    return `${JSON.stringify(report, null, 2)}\n`;
  }

  const columns = options?.columns ?? report.columns;
  const hasFilters = Boolean(options?.filters && Object.keys(options.filters).length > 0);
  const payload = {
    ...report,
    columns: [...columns],
    filtered: true as const,
    exported_columns: columns.length,
    ...(hasFilters ? { filters: options?.filters } : {}),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function formatLineageCsv(edges: readonly LineageEdge[]): string {
  const headers = [
    'id',
    'run_id',
    'policy_version_id',
    'source_table',
    'source_column',
    'rule',
    'dest_table',
    'dest_column',
    'created_at',
  ] as const;

  const rows = edges.map((edge) => [
    edge.id,
    edge.run_id,
    edge.policy_version_id,
    edge.source_table,
    edge.source_column,
    edge.rule,
    edge.dest_table,
    edge.dest_column,
    edge.created_at,
  ]);

  return toCsv(headers, rows);
}

export function formatLineageJson(edges: readonly LineageEdge[]): string {
  return `${JSON.stringify(edges, null, 2)}\n`;
}

export interface PrivacyReportMetadata {
  policyName: string;
  versionLabel: string;
  isDraft: boolean;
}

/**
 * Format a pre-run Privacy Hub `PolicyPrivacySummaryResponse` as a self-contained CSV containing
 * policy metadata, coverage totals, and one row per evaluated catalog column.
 *
 * Every cell passes through `sanitizeCsvCell` via `toCsv` to neutralize spreadsheet formulas.
 */
export function formatPrivacyReportCsv(
  summary: PolicyPrivacySummaryResponse,
  metadata: PrivacyReportMetadata,
): string {
  const rationaleByColumn = new Map<string, string>();
  for (const group of summary.recommendation_groups) {
    for (const item of group.items) {
      rationaleByColumn.set(`${item.table_ref}.${item.column_name}`, item.rationale);
    }
  }

  const headers = [
    'policy_id',
    'policy_name',
    'policy_version',
    'is_draft',
    'snapshot_id',
    'environment',
    'total_columns',
    'at_risk_columns',
    'protected_columns',
    'not_sensitive_columns',
    'schema_name',
    'table_name',
    'table_ref',
    'column_name',
    'logical_type',
    'table_included',
    'privacy_status',
    'label',
    'label_source',
    'current_action',
    'recommended_action',
    'detector',
    'confidence_score',
    'rationale',
    'policy_comment',
  ] as const;

  const baseCells: readonly CsvCellValue[] = [
    summary.policy_id,
    metadata.policyName,
    metadata.versionLabel,
    metadata.isDraft,
    summary.snapshot_id ?? '',
    summary.environment,
    summary.total_columns,
    summary.at_risk_columns,
    summary.protected_columns,
    summary.not_sensitive_columns,
  ];

  const rows =
    summary.columns.length > 0
      ? summary.columns.map((col) => [
          ...baseCells,
          col.schema_name,
          col.table_name,
          col.table_ref,
          col.column_name,
          col.logical_type,
          col.table_included,
          col.status,
          col.label ?? '',
          col.label_source,
          col.current_action ?? '',
          col.recommended_action ?? '',
          col.detector ?? '',
          col.confidence_score ?? '',
          rationaleByColumn.get(`${col.table_ref}.${col.column_name}`) ?? '',
          col.policy_comment?.trim() ?? '',
        ])
      : [[...baseCells, '', '', '', '', '', '', '', '', '', '', '', '', '', '', '']];

  return toCsv(headers, rows);
}

/**
 * Format a pre-run Privacy Hub `PolicyPrivacySummaryResponse` with policy metadata as pretty JSON.
 */
export function formatPrivacyReportJson(
  summary: PolicyPrivacySummaryResponse,
  metadata: PrivacyReportMetadata,
): string {
  const columns = summary.columns.map((col) =>
    'policy_comment' in col
      ? {
          ...col,
          policy_comment: col.policy_comment?.trim() || null,
        }
      : col,
  );
  return `${JSON.stringify(
    {
      policy_id: summary.policy_id,
      policy_name: metadata.policyName,
      policy_version: metadata.versionLabel,
      is_draft: metadata.isDraft,
      snapshot_id: summary.snapshot_id,
      environment: summary.environment,
      total_columns: summary.total_columns,
      at_risk_columns: summary.at_risk_columns,
      protected_columns: summary.protected_columns,
      not_sensitive_columns: summary.not_sensitive_columns,
      at_risk_pct: summary.at_risk_pct,
      protected_pct: summary.protected_pct,
      not_sensitive_pct: summary.not_sensitive_pct,
      total_recommendations: summary.total_recommendations,
      tables: summary.tables,
      columns,
      recommendation_groups: summary.recommendation_groups,
    },
    null,
    2,
  )}\n`;
}

export function triggerBlobDownload(content: BlobPart, filename: string, mimeType: string): void {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}
