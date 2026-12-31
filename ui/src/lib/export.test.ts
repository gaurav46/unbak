import { describe, expect, it } from 'vitest';
import type {
  ComplianceReport,
  LineageEdge,
  PolicyPrivacySummaryResponse,
  RunPrivacyReport,
} from '../api/types';
import {
  formatComplianceReportCsv,
  formatComplianceReportJson,
  formatLineageCsv,
  formatLineageJson,
  formatPrivacyReportCsv,
  formatPrivacyReportJson,
  formatRunPrivacyReportCsv,
  formatRunPrivacyReportJson,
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
    rows_rejected: 12,
    rejection_reasons: { 'Transform: invalid date format': 12 },
    dead_letter_artifacts: [
      {
        uri: 's3://clinical-dlq-prod/unbak/run-1/part-02-dlq.parquet.enc',
        row_count: 12,
        byte_size: 4096,
        key_id: 'dlq-kek',
        key_version: 3,
      },
    ],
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
    expect(csv).toContain('rows_rejected,rejection_reasons,dead_letter_artifacts');
    expect(csv).toContain('Transform: invalid date format:12');
    expect(csv).toContain('s3://clinical-dlq-prod/unbak/run-1/part-02-dlq.parquet.enc');
    expect(csv).toContain('dlq-kek v3');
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

  it('formats pre-run Privacy Hub report as CSV with formula neutralization and JSON', () => {
    const summary: PolicyPrivacySummaryResponse = {
      policy_id: 'pol-1',
      snapshot_id: 'snap-1',
      environment: 'lower-env',
      total_columns: 3,
      at_risk_columns: 1,
      protected_columns: 1,
      not_sensitive_columns: 1,
      at_risk_pct: 33.3,
      protected_pct: 33.3,
      not_sensitive_pct: 33.3,
      total_recommendations: 1,
      similar_column_groups: [],
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          table_ref: 'dbo.Patients',
          included: true,
          total_columns: 3,
          at_risk_columns: 1,
          protected_columns: 1,
          not_sensitive_columns: 1,
          at_risk_column_names: ['=ssn'],
        },
      ],
      columns: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          table_ref: 'dbo.Patients',
          column_name: '=ssn',
          logical_type: 'utf8',
          table_included: true,
          status: 'at_risk',
          label: 'phi.direct',
          label_source: 'approved',
          current_action: 'keep',
          recommended_action: 'tokenize',
          detector: 'hipaa-18.ssn',
          confidence_score: 0.99,
        },
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          table_ref: 'dbo.Patients',
          column_name: 'mrn',
          logical_type: 'utf8',
          table_included: true,
          status: 'protected',
          label: 'phi.direct',
          label_source: 'approved',
          current_action: 'tokenize',
          recommended_action: null,
          detector: null,
          confidence_score: null,
        },
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          table_ref: 'dbo.Patients',
          column_name: 'patient_id',
          logical_type: 'int64',
          table_included: true,
          status: 'not_sensitive',
          label: 'public',
          label_source: 'approved',
          current_action: 'keep',
          recommended_action: null,
          detector: null,
          confidence_score: null,
        },
      ],
      recommendation_groups: [
        {
          label: 'phi.direct',
          v1_action: 'tokenize_or_fake',
          recommended_action: 'tokenize',
          column_count: 1,
          items: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              column_name: '=ssn',
              logical_type: 'utf8',
              label: 'phi.direct',
              label_source: 'approved',
              current_action: 'keep',
              v1_action: 'tokenize_or_fake',
              recommended_action: 'tokenize',
              detector: 'hipaa-18.ssn',
              confidence_score: 0.99,
              rationale: '=HYPERLINK("http://example.invalid") rationale',
            },
          ],
        },
      ],
    };

    const metadata = {
      policyName: '+Clinical Policy',
      versionLabel: 'v3-draft',
      isDraft: true,
    };

    const csv = formatPrivacyReportCsv(summary, metadata);
    expect(csv).toContain(
      'policy_id,policy_name,policy_version,is_draft,snapshot_id,environment,total_columns,at_risk_columns,protected_columns,not_sensitive_columns',
    );
    expect(csv).toContain("pol-1,'+Clinical Policy,v3-draft,true,snap-1,lower-env,3,1,1,1");
    expect(csv).toContain(
      `dbo,Patients,dbo.Patients,'=ssn,utf8,true,at_risk,phi.direct,approved,keep,tokenize,hipaa-18.ssn,0.99,"'=HYPERLINK(""http://example.invalid"") rationale"`,
    );
    expect(csv).toContain(
      'dbo,Patients,dbo.Patients,mrn,utf8,true,protected,phi.direct,approved,tokenize',
    );
    expect(csv).toContain(
      'dbo,Patients,dbo.Patients,patient_id,int64,true,not_sensitive,public,approved,keep',
    );

    const parsed = JSON.parse(formatPrivacyReportJson(summary, metadata)) as {
      policy_id: string;
      policy_name: string;
      policy_version: string;
      is_draft: boolean;
      columns: PolicyPrivacySummaryResponse['columns'];
    };
    expect(parsed.policy_id).toBe('pol-1');
    expect(parsed.policy_name).toBe('+Clinical Policy');
    expect(parsed.policy_version).toBe('v3-draft');
    expect(parsed.is_draft).toBe(true);
    expect(parsed.columns).toEqual(summary.columns);
  });

  it('exports policy_comment in Privacy Hub CSV (sanitized against formula injection) and JSON', () => {
    const summary: PolicyPrivacySummaryResponse = {
      policy_id: 'pol-2',
      snapshot_id: 'snap-2',
      environment: 'lower-env',
      total_columns: 2,
      at_risk_columns: 0,
      protected_columns: 1,
      not_sensitive_columns: 1,
      at_risk_pct: 0,
      protected_pct: 50,
      not_sensitive_pct: 50,
      total_recommendations: 0,
      tables: [],
      similar_column_groups: [],
      columns: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          table_ref: 'dbo.Patients',
          column_name: 'mrn',
          logical_type: 'utf8',
          table_included: true,
          status: 'protected',
          label: 'phi.direct',
          label_source: 'approved',
          current_action: 'tokenize',
          recommended_action: null,
          detector: null,
          confidence_score: null,
          policy_comment: '=CMD("calc") deterministic join rationale',
        },
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          table_ref: 'dbo.Patients',
          column_name: 'patient_id',
          logical_type: 'int64',
          table_included: true,
          status: 'not_sensitive',
          label: 'public',
          label_source: 'approved',
          current_action: 'keep',
          recommended_action: null,
          detector: null,
          confidence_score: null,
          policy_comment: '   ',
        },
      ],
      recommendation_groups: [],
    };

    const metadata = {
      policyName: 'Clinical Policy',
      versionLabel: 'v4',
      isDraft: false,
    };

    const csv = formatPrivacyReportCsv(summary, metadata);
    expect(csv.split('\r\n')[0]).toMatch(/,rationale,policy_comment$/);
    expect(csv).toContain(`"'=CMD(""calc"") deterministic join rationale"`);

    const parsed = JSON.parse(formatPrivacyReportJson(summary, metadata)) as {
      columns: PolicyPrivacySummaryResponse['columns'];
    };
    expect(parsed.columns[0]?.policy_comment).toBe('=CMD("calc") deterministic join rationale');
    expect(parsed.columns[1]?.policy_comment).toBeNull();
  });
});

describe('per-run immutable privacy report exports', () => {
  const sampleRunPrivacyReport: RunPrivacyReport = {
    id: '11111111-1111-4111-8111-111111111111',
    run_id: '8f4c12a9-1111-4111-8111-111111111111',
    policy_id: '22222222-2222-4222-8222-222222222222',
    policy_version_id: '33333333-3333-4333-8333-333333333333',
    policy_version: 14,
    environment: 'prod-analytics',
    snapshot_hash: 'sha256:snap-001',
    total_columns: 3,
    at_risk_columns: 1,
    protected_columns: 2,
    not_sensitive_columns: 0,
    rank_counts: {
      rank_1: 1,
      rank_2: 0,
      rank_3: 1,
      rank_4: 0,
      rank_5: 0,
      rank_6: 1,
    },
    columns: [
      {
        table: 'dbo.patients',
        column: '=ssn',
        classification: 'phi.direct',
        privacy_status: 'protected',
        action: 'drop',
        privacy_rank: 1,
        rationale: 'Column removed from output',
      },
      {
        table: 'dbo.patients',
        column: 'member_id',
        classification: 'phi.direct',
        privacy_status: 'protected',
        action: 'tokenize',
        privacy_rank: 3,
        rationale: 'Deterministic keyed tokenization',
      },
      {
        table: 'dbo.patients',
        column: 'postal_code',
        classification: 'phi.quasi',
        privacy_status: 'at_risk',
        action: 'keep',
        privacy_rank: 6,
        rationale: 'Sensitive column passed through unchanged',
      },
    ],
    report_hash: '9c41e8b20000000000000000000000000000000000000000000000000000abcd',
    created_at: '2026-12-30T18:00:00Z',
  };

  it('preserves exact RFC 4180 CSV column order and full JSON structure for full exports', () => {
    const csv = formatRunPrivacyReportCsv(sampleRunPrivacyReport);
    const lines = csv.trimEnd().split('\r\n');
    expect(lines[0]).toBe(
      'table,column,classification,privacy_status,action,privacy_rank,rationale,report_hash,policy_version,run_id',
    );
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain("dbo.patients,'=ssn,phi.direct,protected,drop,1");
    expect(lines[3]).toContain(
      `dbo.patients,postal_code,phi.quasi,at_risk,keep,6,Sensitive column passed through unchanged,${sampleRunPrivacyReport.report_hash},14,${sampleRunPrivacyReport.run_id}`,
    );

    const parsed = JSON.parse(formatRunPrivacyReportJson(sampleRunPrivacyReport)) as Record<
      string,
      unknown
    >;
    expect(parsed).toEqual(sampleRunPrivacyReport);
    expect(parsed).not.toHaveProperty('filtered');
    expect(parsed).not.toHaveProperty('exported_columns');
  });

  it('exports filtered CSV and JSON subsets while preserving full snapshot report_hash and total_columns', () => {
    const atRiskOnly = sampleRunPrivacyReport.columns.filter(
      (col) => col.privacy_status === 'at_risk',
    );

    const csv = formatRunPrivacyReportCsv(sampleRunPrivacyReport, {
      columns: atRiskOnly,
      filtered: true,
    });
    const lines = csv.trimEnd().split('\r\n');
    expect(lines[0]).toBe(
      'table,column,classification,privacy_status,action,privacy_rank,rationale,report_hash,policy_version,run_id',
    );
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(
      `dbo.patients,postal_code,phi.quasi,at_risk,keep,6,Sensitive column passed through unchanged,${sampleRunPrivacyReport.report_hash},14,${sampleRunPrivacyReport.run_id}`,
    );
    expect(csv).not.toContain('member_id');

    const parsed = JSON.parse(
      formatRunPrivacyReportJson(sampleRunPrivacyReport, {
        columns: atRiskOnly,
        filtered: true,
        filters: { status: 'at_risk' },
      }),
    ) as RunPrivacyReport & {
      filtered: boolean;
      exported_columns: number;
      filters?: { status?: string };
    };

    expect(parsed.report_hash).toBe(sampleRunPrivacyReport.report_hash);
    expect(parsed.total_columns).toBe(3);
    expect(parsed.filtered).toBe(true);
    expect(parsed.exported_columns).toBe(1);
    expect(parsed.filters).toEqual({ status: 'at_risk' });
    expect(parsed.columns).toEqual(atRiskOnly);
  });
});
