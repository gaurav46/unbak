import type { ComplianceReport, LineageEdge } from '../api/types';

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
    return `"${neutralized.replace(/"/g, '""')}"`;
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
