import { describe, expect, it } from 'vitest';
import type { ComplianceReport, LineageEdge } from '../api/types';
import {
  formatComplianceReportCsv,
  formatComplianceReportJson,
  formatLineageCsv,
  formatLineageJson,
  sanitizeCsvCell,
  toCsv,
} from './export';

describe('CSV formula neutralization and RFC 4180 escaping', () => {
  it('prefixes cells starting with formula trigger characters', () => {
    expect(sanitizeCsvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(sanitizeCsvCell("+cmd|' /C calc'!A0")).toBe("'+cmd|' /C calc'!A0");
    expect(sanitizeCsvCell('-2+3')).toBe("'-2+3");
    expect(sanitizeCsvCell('@HYPERLINK("http://example.invalid")')).toBe(
      `"'@HYPERLINK(""http://example.invalid"")"`,
    );
    expect(sanitizeCsvCell('\t=1+1')).toBe("'\t=1+1");
    expect(sanitizeCsvCell('  =1+1')).toBe("'  =1+1");
    expect(sanitizeCsvCell(' \t+cmd')).toBe("' \t+cmd");
    expect(sanitizeCsvCell('\n=1+1')).toBe(`"'\n=1+1"`);
    expect(sanitizeCsvCell('\r-2+3')).toBe(`"'\r-2+3"`);
  });

  it('quotes cells containing commas, quotes, or newlines', () => {
    expect(sanitizeCsvCell('a,b')).toBe('"a,b"');
    expect(sanitizeCsvCell('say "hello"')).toBe('"say ""hello"""');
    expect(sanitizeCsvCell('line1\nline2')).toBe('"line1\nline2"');
    expect(sanitizeCsvCell('=1+1,2')).toBe(`"'=1+1,2"`);
    expect(sanitizeCsvCell(null)).toBe('');
    expect(sanitizeCsvCell(undefined)).toBe('');
  });

  it('formats multi-row CSV with CRLF line endings', () => {
    const csv = toCsv(
      ['col_a', 'col_b'],
      [
        ['safe', '=1+1'],
        ['hello, world', 42],
      ],
    );
    expect(csv).toBe('col_a,col_b\r\nsafe,\'=1+1\r\n"hello, world",42\r\n');
  });
});

describe('compliance report and lineage exports', () => {
  const sampleReport: ComplianceReport = {
    id: 'rep-1',
    run_id: 'run-1',
    snapshot_hash: 'snap-hash-123',
    policy_version_id: 'pv-1',
    approver_ids: ['approver-1', 'approver-2'],
    key_versions: { 'patient-hmac': 3 },
    column_summary: [
      {
        table: 'dbo.patients',
        column: '=ssn',
        classification: 'phi.direct',
        rule: 'tokenize',
      },
    ],
    row_rule_hits: { 'exclude-test-patients': 12 },
    leak_scan_passed: true,
    fuzzy_pages_measured: 4,
    rows_in: 1000,
    rows_out: 988,
    report_hash: 'abcdef1234567890',
    created_at: '2026-12-13T10:00:00Z',
  };

  const sampleLineage: LineageEdge[] = [
    {
      id: 'edge-1',
      run_id: 'run-1',
      policy_version_id: 'pv-1',
      source_table: 'dbo.patients',
      source_column: 'ssn',
      rule: 'tokenize',
      dest_table: 'lake.patients',
      dest_column: '+ssn_token',
      created_at: '2026-12-13T10:00:00Z',
    },
  ];

  it('formats ComplianceReport as CSV with neutralized cells and JSON', () => {
    const csv = formatComplianceReportCsv(sampleReport);
    expect(csv).toContain('report_id,run_id,policy_version_id');
    expect(csv).toContain('patient-hmac:v3');
    expect(csv).toContain('exclude-test-patients:12');
    expect(csv).toContain("dbo.patients,'=ssn,phi.direct,tokenize");

    const parsed = JSON.parse(formatComplianceReportJson(sampleReport)) as ComplianceReport;
    expect(parsed).toEqual(sampleReport);
  });

  it('formats LineageEdge list as CSV with neutralized cells and JSON', () => {
    const csv = formatLineageCsv(sampleLineage);
    expect(csv).toContain('id,run_id,policy_version_id,source_table,source_column');
    expect(csv).toContain("lake.patients,'+ssn_token");

    const parsed = JSON.parse(formatLineageJson(sampleLineage)) as LineageEdge[];
    expect(parsed).toEqual(sampleLineage);
  });
});
