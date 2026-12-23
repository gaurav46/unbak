import { describe, expect, it } from 'vitest';
import type { PolicyDefinition } from '../api/types';
import { diffPolicyDefinitions } from './policyDiff';

const base: PolicyDefinition = {
  tables: [
    {
      schema_name: 'dbo',
      table_name: 'Patients',
      entity_type: 'patient',
      entity_key_column: 'patient_id',
      columns: [
        { column: 'patient_id', action: 'tokenize', classification: 'public' },
        { column: 'zip_code', action: 'generalize', classification: 'phi.quasi' },
      ],
      rows: [],
    },
  ],
};

describe('diffPolicyDefinitions', () => {
  it('reports every table and column of a first version as added', () => {
    const diff = diffPolicyDefinitions(undefined, base);
    expect(diff.map((d) => [d.changeType, d.target])).toEqual([
      ['added', 'table'],
      ['added', 'column patient_id'],
      ['added', 'column zip_code'],
    ]);
  });

  it('reports column, binding, row-rule and table changes', () => {
    const next: PolicyDefinition = {
      tables: [
        {
          ...base.tables[0]!,
          entity_key_column: 'mrn',
          columns: [
            { column: 'zip_code', action: 'null', classification: 'phi.quasi' },
            { column: 'mrn', action: 'tokenize', classification: 'phi.direct' },
          ],
          rows: [{ exclude_when: "status = 'test'", column_overrides: {} }],
        },
        { schema_name: 'dbo', table_name: 'Visits', columns: [{ column: 'id', action: 'keep' }] },
      ],
    };
    const diffEntries = diffPolicyDefinitions(base, next);
    const diff = diffEntries.map((d) => `${d.changeType} ${d.table} ${d.target}`);
    expect(diff).toEqual([
      'removed dbo.Patients column patient_id',
      'changed dbo.Patients column zip_code',
      'added dbo.Patients column mrn',
      'changed dbo.Patients entity binding',
      'added dbo.Patients row rule',
      'added dbo.Visits table',
      'added dbo.Visits column id',
    ]);
    expect(diffEntries[1]).toMatchObject({
      target: 'column zip_code',
      before: 'Generalize · Quasi-Identifier',
      after: 'Null · Quasi-Identifier',
    });
    expect(diffEntries[2]).toMatchObject({
      target: 'column mrn',
      after: 'Tokenize · Direct PHI',
    });
    expect(diffEntries[6]).toMatchObject({
      target: 'column id',
      after: 'Keep · Unclassified',
    });
  });

  it('reports removed tables and nothing for identical definitions', () => {
    expect(diffPolicyDefinitions(base, base)).toEqual([]);
    expect(diffPolicyDefinitions(base, { tables: [] })[0]).toMatchObject({
      changeType: 'removed',
      target: 'table',
    });
  });

  it('reports removed row rules and sorts multi-column conditional overrides', () => {
    const withRowRules: PolicyDefinition = {
      tables: [
        {
          ...base.tables[0]!,
          rows: [
            {
              when: "region = 'east'",
              column_overrides: { zip_code: 'null', patient_id: 'redact' },
            },
          ],
        },
      ],
    };
    const removed = diffPolicyDefinitions(withRowRules, base);
    expect(removed).toEqual([
      {
        changeType: 'removed',
        table: 'dbo.Patients',
        target: 'row rule',
        before: "when region = 'east': patient_id → redact, zip_code → null",
        after: null,
      },
    ]);
  });

  it('reports subsetting changes when virtual_foreign_keys are added or modified', () => {
    const v1: PolicyDefinition = {
      ...base,
      subsetting: {
        target_schema: 'dbo',
        target_table: 'Patients',
        sample_percent: 10,
        seed_ref: 'seed-1',
        lookup_mode: 'full',
        cycle_break_edges: [],
        virtual_foreign_keys: [],
      },
    };
    const v2: PolicyDefinition = {
      ...base,
      subsetting: {
        ...v1.subsetting!,
        virtual_foreign_keys: [
          {
            name: 'vfk_encounters_patients',
            child_schema: 'dbo',
            child_table: 'Encounters',
            child_columns: ['patient_id'],
            parent_schema: 'dbo',
            parent_table: 'Patients',
            parent_columns: ['patient_id'],
          },
        ],
      },
    };
    const diff = diffPolicyDefinitions(v1, v2);
    expect(diff).toHaveLength(1);
    expect(diff[0]).toMatchObject({
      changeType: 'changed',
      table: '(policy)',
      target: 'subsetting',
    });
    expect(diff[0]?.after).toContain('virtual_fks=[vfk_encounters_patients:');
  });

  it('describes parameterized row overrides with keys and transform parameters in diffs', () => {
    const withParamOverride: PolicyDefinition = {
      tables: [
        {
          ...base.tables[0]!,
          rows: [
            {
              when: "region = 'EU'",
              column_overrides: {
                patient_id: {
                  action: 'tokenize',
                  key_name: 'eu-key',
                  transform_params: { format_preserving: true },
                },
                zip_code: {
                  action: 'redact',
                  transform_params: { mask_char: '#', keep_last: 2 },
                },
              },
            },
          ],
        },
      ],
    };
    const diff = diffPolicyDefinitions(base, withParamOverride);
    expect(diff).toEqual([
      {
        changeType: 'added',
        table: 'dbo.Patients',
        target: 'row rule',
        before: null,
        after:
          "when region = 'EU': patient_id → tokenize (key=eu-key, fpe=true), zip_code → redact (mask_char=#, keep_last=2)",
      },
    ]);
  });
});
