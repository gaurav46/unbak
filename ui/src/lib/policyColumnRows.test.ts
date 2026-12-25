import { describe, expect, it } from 'vitest';
import type { ColumnPrivacyStatus, SimilarColumnGroup } from '../api/types';
import {
  buildSimilarityLookupMap,
  columnSimilarityKey,
  computeMockSimilarColumnGroups,
} from './columnSimilarity';
import { filterColumnRows, type ColumnRowView } from './policyColumnRows';

interface TestCrossRow extends ColumnRowView {
  tableKey: string;
}

describe('filterColumnRows with similarity group pivot', () => {
  const rows: TestCrossRow[] = [
    {
      tableKey: 'public.patients',
      name: 'email',
      catalogLabel: 'pii',
      rule: { column: 'email', action: 'keep', classification: 'pii' },
      tableIncluded: true,
      tablePreserved: false,
    },
    {
      tableKey: 'public.contacts',
      name: 'contact_mail',
      catalogLabel: 'pii',
      rule: undefined,
      tableIncluded: false,
      tablePreserved: false,
    },
    {
      tableKey: 'public.orders',
      name: 'customer_email',
      catalogLabel: 'pii',
      rule: { column: 'customer_email', action: 'redact', classification: 'pii' },
      tableIncluded: true,
      tablePreserved: false,
    },
    {
      tableKey: 'public.patients',
      name: 'dob',
      catalogLabel: 'phi.quasi',
      rule: { column: 'dob', action: 'date_shift', classification: 'phi.quasi' },
      tableIncluded: true,
      tablePreserved: false,
    },
  ];

  it('isolates anchor column and all group members when similarityMemberKeys is active', () => {
    const memberKeys = new Set([
      'public.patients.email',
      'public.contacts.contact_mail',
      'public.orders.customer_email',
    ]);

    const filtered = filterColumnRows(
      rows,
      '',
      '',
      'all',
      '',
      '',
      false,
      false,
      undefined,
      false,
      false,
      memberKeys,
    );

    expect(filtered.map((r) => `${r.tableKey}.${r.name}`)).toEqual([
      'public.patients.email',
      'public.contacts.contact_mail',
      'public.orders.customer_email',
    ]);
  });

  it('keeps existing substring filtering unchanged when similarityMemberKeys is null', () => {
    const filtered = filterColumnRows(
      rows,
      'email',
      '',
      'all',
      '',
      '',
      false,
      false,
      undefined,
      false,
      false,
      null,
    );
    expect(filtered.map((r) => `${r.tableKey}.${r.name}`)).toEqual([
      'public.patients.email',
      'public.orders.customer_email',
    ]);
  });
});

describe('filterColumnRows hasCommentOnly filter', () => {
  const rows: ColumnRowView[] = [
    {
      name: 'mrn',
      catalogLabel: 'phi.direct',
      rule: {
        column: 'mrn',
        action: 'tokenize',
        classification: 'phi.direct',
        comment: 'Shared patient key across encounters',
      },
    },
    {
      name: 'patient_id',
      catalogLabel: 'public',
      rule: {
        column: 'patient_id',
        action: 'keep',
        classification: 'public',
        comment: '   \n\t  ',
      },
    },
    {
      name: 'email',
      catalogLabel: 'pii',
      rule: {
        column: 'email',
        action: 'fake',
        classification: 'pii',
      },
    },
    {
      name: 'ssn',
      catalogLabel: 'phi.direct',
      rule: undefined,
    },
  ];

  it('returns only rows with non-empty trimmed comments when hasCommentOnly is true', () => {
    const filtered = filterColumnRows(
      rows,
      '',
      '',
      'all',
      '',
      '',
      false,
      false,
      undefined,
      false,
      true,
    );
    expect(filtered.map((r) => r.name)).toEqual(['mrn']);
  });

  it('returns all rows when hasCommentOnly is false', () => {
    const filtered = filterColumnRows(
      rows,
      '',
      '',
      'all',
      '',
      '',
      false,
      false,
      undefined,
      false,
      false,
    );
    expect(filtered.map((r) => r.name)).toEqual(['mrn', 'patient_id', 'email', 'ssn']);
  });
});

describe('buildSimilarityLookupMap & computeMockSimilarColumnGroups', () => {
  it('builds O(1) lookup entries excluding the anchor from similarColumns and ignoring single-table groups', () => {
    const groups: SimilarColumnGroup[] = [
      {
        group_id: 'sim-email',
        match_reason: 'Matched by token synonym, utf8 type, and pii detector',
        members: [
          {
            schema_name: 'public',
            table_name: 'contacts',
            table_ref: 'public.contacts',
            column_name: 'contact_mail',
            logical_type: 'Utf8',
            table_included: false,
            label: 'pii',
            current_action: null,
            detector: 'hipaa18.email',
            similarity_score: 0.95,
            match_reasons: ['token synonym', 'utf8 type'],
          },
          {
            schema_name: 'public',
            table_name: 'patients',
            table_ref: 'public.patients',
            column_name: 'email',
            logical_type: 'Utf8',
            table_included: true,
            label: 'pii',
            current_action: 'keep',
            detector: 'hipaa18.email',
            similarity_score: 0.95,
            match_reasons: ['token synonym', 'utf8 type'],
          },
        ],
      },
      {
        group_id: 'sim-single-table-ignored',
        match_reason: 'Matched by token synonym',
        members: [
          {
            schema_name: 'public',
            table_name: 'patients',
            table_ref: 'public.patients',
            column_name: 'home_phone',
            logical_type: 'Utf8',
            table_included: true,
            label: 'pii',
            current_action: 'keep',
            detector: null,
            similarity_score: 0.85,
            match_reasons: ['token synonym'],
          },
          {
            schema_name: 'public',
            table_name: 'patients',
            table_ref: 'public.patients',
            column_name: 'work_phone',
            logical_type: 'Utf8',
            table_included: true,
            label: 'pii',
            current_action: 'keep',
            detector: null,
            similarity_score: 0.85,
            match_reasons: ['token synonym'],
          },
        ],
      },
    ];

    const lookup = buildSimilarityLookupMap(groups);
    const patientsEmail = lookup.get(columnSimilarityKey('public.patients', 'email'));
    expect(patientsEmail).toBeDefined();
    expect(patientsEmail?.similarColumns.map((m) => `${m.table_ref}.${m.column_name}`)).toEqual([
      'public.contacts.contact_mail',
    ]);
    expect(patientsEmail?.tableCount).toBe(1);
    expect(patientsEmail?.memberRowKeys.has('public.patients.email')).toBe(true);
    expect(patientsEmail?.memberRowKeys.has('public.contacts.contact_mail')).toBe(true);

    expect(lookup.get(columnSimilarityKey('public.patients', 'home_phone'))).toBeUndefined();
  });

  it('groups synonym variants and avoids grouping unrelated generic IDs in mock computation', () => {
    const columns: ColumnPrivacyStatus[] = [
      {
        schema_name: 'public',
        table_name: 'patients',
        table_ref: 'public.patients',
        column_name: 'email',
        logical_type: 'Utf8',
        table_included: true,
        status: 'at_risk',
        label: 'pii',
        label_source: 'approved',
        current_action: 'keep',
        recommended_action: 'fake',
        detector: 'hipaa18.email',
        confidence_score: 0.95,
      },
      {
        schema_name: 'public',
        table_name: 'contacts',
        table_ref: 'public.contacts',
        column_name: 'contact_mail',
        logical_type: 'Utf8',
        table_included: true,
        status: 'at_risk',
        label: 'pii',
        label_source: 'approved',
        current_action: 'keep',
        recommended_action: 'fake',
        detector: 'hipaa18.email',
        confidence_score: 0.92,
      },
      {
        schema_name: 'public',
        table_name: 'patients',
        table_ref: 'public.patients',
        column_name: 'patient_id',
        logical_type: 'Int64',
        table_included: true,
        status: 'not_sensitive',
        label: null,
        label_source: 'none',
        current_action: 'keep',
        recommended_action: null,
        detector: null,
        confidence_score: null,
      },
      {
        schema_name: 'public',
        table_name: 'claims',
        table_ref: 'public.claims',
        column_name: 'claim_id',
        logical_type: 'Int64',
        table_included: true,
        status: 'not_sensitive',
        label: null,
        label_source: 'none',
        current_action: 'keep',
        recommended_action: null,
        detector: null,
        confidence_score: null,
      },
    ];

    const groups = computeMockSimilarColumnGroups(columns);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.members.map((m) => `${m.table_ref}.${m.column_name}`)).toEqual([
      'public.contacts.contact_mail',
      'public.patients.email',
    ]);
  });
});
