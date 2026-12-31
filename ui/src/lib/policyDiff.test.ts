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
  it('reports every table, column, and entity binding of a first version as added', () => {
    const diff = diffPolicyDefinitions(undefined, base);
    expect(diff.map((d) => [d.changeType, d.target])).toEqual([
      ['added', 'table'],
      ['added', 'column patient_id'],
      ['added', 'column zip_code'],
      ['added', 'entity binding'],
    ]);
    expect(diff[3]).toEqual({
      changeType: 'added',
      table: 'dbo.Patients',
      target: 'entity binding',
      before: null,
      after: 'patient via patient_id',
    });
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

  it('reports subsetting changes when virtual_foreign_keys or targets are added or modified', () => {
    const v1: PolicyDefinition = {
      ...base,
      subsetting: {
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'Patients',
            sample_percent: 10,
          },
        ],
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
        targets: [
          ...v1.subsetting!.targets,
          {
            target_schema: 'dbo',
            target_table: 'Encounters',
            sample_percent: 25,
            root_predicate: "status = 'open'",
          },
        ],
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
    expect(diff[0]?.after).toContain('dbo.Patients @ 10%');
    expect(diff[0]?.after).toContain("dbo.Encounters @ 25% where status = 'open'");
    expect(diff[0]?.after).toContain('virtual_fks=[vfk_encounters_patients:');

    const v3: PolicyDefinition = {
      ...base,
      subsetting: {
        ...v1.subsetting!,
        lookup_mode: 'referenced_only',
        out_of_subset_mode: 'truncate',
      },
    };
    const oosDiff = diffPolicyDefinitions(v1, v3);
    expect(oosDiff).toHaveLength(1);
    expect(oosDiff[0]?.before).toContain('Upstream lookup: Full copy');
    expect(oosDiff[0]?.after).toContain('Upstream lookup: Referenced rows only');
    expect(oosDiff[0]?.before).toContain('Out-of-subset: Full copy');
    expect(oosDiff[0]?.after).toContain('Out-of-subset: Truncate (0 rows)');
    expect(oosDiff[0]?.after).not.toContain('lookup=');
    expect(oosDiff[0]?.after).not.toContain('out_of_subset=');
  });

  it('reports a changed subsetting diff entry when swapping one cycle_break_edge for another of the same length', () => {
    const withEdgeA: PolicyDefinition = {
      ...base,
      subsetting: {
        targets: [{ target_schema: 'public', target_table: 'patients', sample_percent: 10 }],
        seed_ref: 'seed-1',
        lookup_mode: 'referenced_only',
        out_of_subset_mode: 'truncate',
        cycle_break_edges: [
          {
            from_schema: 'public',
            from_table: 'encounters',
            constraint_name: 'fk_encounters_patient',
          },
        ],
        virtual_foreign_keys: [],
      },
    };
    const withEdgeB: PolicyDefinition = {
      ...base,
      subsetting: {
        ...withEdgeA.subsetting!,
        cycle_break_edges: [
          {
            from_schema: 'public',
            from_table: 'claims',
            constraint_name: 'fk_claims_encounter',
          },
        ],
      },
    };

    const diff = diffPolicyDefinitions(withEdgeA, withEdgeB);
    expect(diff).toHaveLength(1);
    expect(diff[0]).toMatchObject({
      changeType: 'changed',
      table: '(policy)',
      target: 'subsetting',
    });
    expect(diff[0]?.before).toContain('Cycle-break edges: public.encounters:fk_encounters_patient');
    expect(diff[0]?.after).toContain('Cycle-break edges: public.claims:fk_claims_encounter');
    expect(diff[0]?.before).toContain('Upstream lookup: Referenced rows only');
    expect(diff[0]?.after).toContain('Out-of-subset: Truncate (0 rows)');
  });

  it('produces zero diff entries when identical cycle_break_edges are only reordered', () => {
    const edgeA = {
      from_schema: 'public',
      from_table: 'encounters',
      constraint_name: 'fk_encounters_patient',
    };
    const edgeB = {
      from_schema: 'public',
      from_table: 'claims',
      constraint_name: 'fk_claims_encounter',
    };
    const firstOrder: PolicyDefinition = {
      ...base,
      subsetting: {
        targets: [{ target_schema: 'public', target_table: 'patients', sample_percent: 10 }],
        seed_ref: 'seed-1',
        lookup_mode: 'full',
        out_of_subset_mode: 'full',
        cycle_break_edges: [edgeA, edgeB],
        virtual_foreign_keys: [],
      },
    };
    const reversedOrder: PolicyDefinition = {
      ...base,
      subsetting: {
        ...firstOrder.subsetting!,
        cycle_break_edges: [edgeB, edgeA],
      },
    };

    expect(diffPolicyDefinitions(firstOrder, reversedOrder)).toEqual([]);
  });

  it('emits structured per-path diff entries for every nested path rule parameter and key edit', () => {
    const makeJsonPolicy = (
      pathRules: NonNullable<
        NonNullable<
          PolicyDefinition['tables'][number]['columns'][number]['transform_params']
        >['path_rules']
      >,
    ): PolicyDefinition => ({
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'ClinicalNotes',
          columns: [
            {
              column: 'payload',
              action: 'json_mask',
              classification: 'phi.direct',
              transform_params: {
                path_rules: pathRules,
                on_parse_error: 'null',
              },
            },
          ],
          rows: [],
        },
      ],
    });

    const v1 = makeJsonPolicy([
      {
        path: '$.patient.ssn',
        action: 'redact',
        transform_params: { mask_char: '*', keep_last: 2 },
      },
      {
        path: '$.patient.id',
        action: 'tokenize',
        key_name: 'key-v1',
        transform_params: { format_preserving: false },
      },
      {
        path: '$.patient.name',
        action: 'fake',
        transform_params: { kind: 'first_name' },
      },
      {
        path: '$.patient.dob',
        action: 'date_shift',
        transform_params: { max_days: 90, generalize_over_89: false },
      },
      {
        path: '$.patient.zip',
        action: 'generalize',
        transform_params: { mode: 'zip3_safe_harbor' },
      },
      {
        path: '$.patient.age',
        action: 'cast',
        transform_params: { target_type: 'int32' },
      },
      {
        path: '$.patient.removed',
        action: 'null',
      },
    ]);

    const v2 = makeJsonPolicy([
      {
        path: '$.patient.ssn',
        action: 'redact',
        transform_params: { mask_char: '#', keep_last: 4 },
      },
      {
        path: '$.patient.id',
        action: 'tokenize',
        key_name: 'key-v2',
        transform_params: { format_preserving: true },
      },
      {
        path: '$.patient.name',
        action: 'fake',
        transform_params: { kind: 'full_name' },
      },
      {
        path: '$.patient.dob',
        action: 'date_shift',
        transform_params: { max_days: 180, generalize_over_89: true },
      },
      {
        path: '$.patient.zip',
        action: 'generalize',
        transform_params: { mode: { bucket: 10 } },
      },
      {
        path: '$.patient.age',
        action: 'cast',
        transform_params: { target_type: { decimal: { precision: 10, scale: 2 } } },
      },
      {
        path: '$.patient.added',
        action: 'redact',
        transform_params: { keep_last: 4 },
      },
    ]);

    const diff = diffPolicyDefinitions(v1, v2);
    expect(diff).toEqual([
      {
        changeType: 'removed',
        table: 'dbo.ClinicalNotes',
        target: 'column payload · path $.patient.removed',
        before: 'null',
        after: null,
      },
      {
        changeType: 'changed',
        table: 'dbo.ClinicalNotes',
        target: 'column payload · path $.patient.ssn',
        before: 'redact(mask_char=*, keep_last=2)',
        after: 'redact(mask_char=#, keep_last=4)',
      },
      {
        changeType: 'changed',
        table: 'dbo.ClinicalNotes',
        target: 'column payload · path $.patient.id',
        before: 'tokenize(key=key-v1, fpe=false)',
        after: 'tokenize(key=key-v2, fpe=true)',
      },
      {
        changeType: 'changed',
        table: 'dbo.ClinicalNotes',
        target: 'column payload · path $.patient.name',
        before: 'fake(kind=first_name)',
        after: 'fake(kind=full_name)',
      },
      {
        changeType: 'changed',
        table: 'dbo.ClinicalNotes',
        target: 'column payload · path $.patient.dob',
        before: 'date_shift(max_days=90, over_89=false)',
        after: 'date_shift(max_days=180, over_89=true)',
      },
      {
        changeType: 'changed',
        table: 'dbo.ClinicalNotes',
        target: 'column payload · path $.patient.zip',
        before: 'generalize(mode=ZIP3 Safe Harbor)',
        after: 'generalize(mode=Bucket(10))',
      },
      {
        changeType: 'changed',
        table: 'dbo.ClinicalNotes',
        target: 'column payload · path $.patient.age',
        before: 'cast(target_type=int32)',
        after: 'cast(target_type=decimal(10,2))',
      },
      {
        changeType: 'added',
        table: 'dbo.ClinicalNotes',
        target: 'column payload · path $.patient.added',
        before: null,
        after: 'redact(keep_last=4)',
      },
    ]);

    // Pure reordering of identical path rules still produces a non-empty diff.
    const reordered = makeJsonPolicy([
      { path: '$.patient.id', action: 'tokenize', key_name: 'key-v1' },
      { path: '$.patient.ssn', action: 'redact', transform_params: { keep_last: 4 } },
    ]);
    const originalOrder = makeJsonPolicy([
      { path: '$.patient.ssn', action: 'redact', transform_params: { keep_last: 4 } },
      { path: '$.patient.id', action: 'tokenize', key_name: 'key-v1' },
    ]);
    expect(diffPolicyDefinitions(originalOrder, reordered)).toEqual([
      {
        changeType: 'changed',
        table: 'dbo.ClinicalNotes',
        target: 'column payload · path order',
        before: '$.patient.ssn → $.patient.id',
        after: '$.patient.id → $.patient.ssn',
      },
    ]);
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

  it('emits added table mode rows for newly added truncate and preserve_destination tables, but not de_identify', () => {
    const next: PolicyDefinition = {
      tables: [
        ...base.tables,
        {
          schema_name: 'dbo',
          table_name: 'AuditLogs',
          mode: 'truncate',
          columns: [{ column: 'id', action: 'keep', classification: 'public' }],
        },
        {
          schema_name: 'dbo',
          table_name: 'ReferenceCodes',
          mode: 'preserve_destination',
          columns: [{ column: 'code', action: 'keep', classification: 'public' }],
        },
        {
          schema_name: 'dbo',
          table_name: 'Encounters',
          mode: 'de_identify',
          columns: [{ column: 'encounter_id', action: 'tokenize', classification: 'public' }],
        },
        {
          schema_name: 'dbo',
          table_name: 'Notes',
          columns: [{ column: 'note_id', action: 'keep', classification: 'public' }],
        },
      ],
    };

    const diff = diffPolicyDefinitions(base, next);
    const modeEntries = diff.filter((d) => d.target === 'table mode');
    expect(modeEntries).toEqual([
      {
        changeType: 'added',
        table: 'dbo.AuditLogs',
        target: 'table mode',
        before: null,
        after: 'Truncate (0 rows)',
      },
      {
        changeType: 'added',
        table: 'dbo.ReferenceCodes',
        target: 'table mode',
        before: null,
        after: 'Preserve destination',
      },
    ]);
  });

  it('formats before and after values with formatTableMode when an existing table changes mode', () => {
    const truncated: PolicyDefinition = {
      tables: [{ ...base.tables[0]!, mode: 'truncate' }],
    };
    expect(diffPolicyDefinitions(base, truncated)).toEqual([
      {
        changeType: 'changed',
        table: 'dbo.Patients',
        target: 'table mode',
        before: 'De-identify',
        after: 'Truncate (0 rows)',
      },
    ]);

    const preserved: PolicyDefinition = {
      tables: [{ ...base.tables[0]!, mode: 'preserve_destination' }],
    };
    expect(diffPolicyDefinitions(truncated, preserved)).toEqual([
      {
        changeType: 'changed',
        table: 'dbo.Patients',
        target: 'table mode',
        before: 'Truncate (0 rows)',
        after: 'Preserve destination',
      },
    ]);

    const fullRefreshAppend: PolicyDefinition = {
      tables: [{ ...base.tables[0]!, mode: 'full_refresh_append' }],
    };
    expect(diffPolicyDefinitions(base, fullRefreshAppend)).toEqual([
      {
        changeType: 'changed',
        table: 'dbo.Patients',
        target: 'table mode',
        before: 'De-identify',
        after: 'Full refresh append',
      },
    ]);

    const incrementalV1: PolicyDefinition = {
      tables: [
        {
          ...base.tables[0]!,
          mode: 'incremental',
          incremental: {
            watermark_column: 'updated_at',
            write_strategy: 'upsert',
            lookback_seconds: 300,
          },
        },
      ],
    };
    expect(diffPolicyDefinitions(base, incrementalV1)).toEqual([
      {
        changeType: 'changed',
        table: 'dbo.Patients',
        target: 'table mode',
        before: 'De-identify',
        after: 'Incremental',
      },
      {
        changeType: 'added',
        table: 'dbo.Patients',
        target: 'incremental config',
        before: null,
        after: 'watermark=updated_at · strategy=Upsert by primary key · lookback=300s',
      },
    ]);

    const incrementalV2: PolicyDefinition = {
      tables: [
        {
          ...base.tables[0]!,
          mode: 'incremental',
          incremental: {
            watermark_column: 'updated_at',
            write_strategy: 'append_only',
            lookback_seconds: 60,
          },
        },
      ],
    };
    expect(diffPolicyDefinitions(incrementalV1, incrementalV2)).toEqual([
      {
        changeType: 'changed',
        table: 'dbo.Patients',
        target: 'incremental config',
        before: 'watermark=updated_at · strategy=Upsert by primary key · lookback=300s',
        after: 'watermark=updated_at · strategy=Append only · lookback=60s',
      },
    ]);
  });

  it('emits added entity binding rows for newly added tables with entity_type or entity_key_column', () => {
    const next: PolicyDefinition = {
      tables: [
        ...base.tables,
        {
          schema_name: 'dbo',
          table_name: 'Claims',
          entity_type: 'member',
          entity_key_column: 'member_id',
          columns: [{ column: 'member_id', action: 'tokenize', classification: 'public' }],
        },
        {
          schema_name: 'dbo',
          table_name: 'TypeOnly',
          entity_type: 'provider',
          columns: [{ column: 'id', action: 'keep', classification: 'public' }],
        },
        {
          schema_name: 'dbo',
          table_name: 'KeyOnly',
          entity_key_column: 'account_id',
          columns: [{ column: 'account_id', action: 'tokenize', classification: 'public' }],
        },
        {
          schema_name: 'dbo',
          table_name: 'Unbound',
          columns: [{ column: 'id', action: 'keep', classification: 'public' }],
        },
      ],
    };

    const diff = diffPolicyDefinitions(base, next);
    const bindingEntries = diff.filter((d) => d.target === 'entity binding');
    expect(bindingEntries).toEqual([
      {
        changeType: 'added',
        table: 'dbo.Claims',
        target: 'entity binding',
        before: null,
        after: 'member via member_id',
      },
      {
        changeType: 'added',
        table: 'dbo.TypeOnly',
        target: 'entity binding',
        before: null,
        after: 'provider via ?',
      },
      {
        changeType: 'added',
        table: 'dbo.KeyOnly',
        target: 'entity binding',
        before: null,
        after: '? via account_id',
      },
    ]);
  });

  it('surfaces column comment additions, edits, and removals while ignoring whitespace-only notes', () => {
    const base: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          columns: [
            {
              column: 'mrn',
              action: 'tokenize',
              classification: 'phi.direct',
              key_name: 'patient-key',
            },
            {
              column: 'patient_id',
              action: 'keep',
              classification: 'public',
            },
          ],
        },
      ],
    };

    const withComment: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          columns: [
            {
              column: 'mrn',
              action: 'tokenize',
              classification: 'phi.direct',
              key_name: 'patient-key',
              comment: 'Tokenized with shared patient key',
            },
            {
              column: 'patient_id',
              action: 'keep',
              classification: 'public',
              comment: '   ',
            },
          ],
        },
      ],
    };

    const addedDiff = diffPolicyDefinitions(base, withComment);
    expect(addedDiff).toHaveLength(1);
    expect(addedDiff[0]).toMatchObject({
      changeType: 'changed',
      table: 'dbo.Patients',
      target: 'column mrn',
    });
    expect(addedDiff[0]?.after).toContain('comment="Tokenized with shared patient key"');

    const clearedDiff = diffPolicyDefinitions(withComment, base);
    expect(clearedDiff).toHaveLength(1);
    expect(clearedDiff[0]?.before).toContain('comment="Tokenized with shared patient key"');
    expect(clearedDiff[0]?.after).not.toContain('comment=');
  });

  it('surfaces fk_override toggles on columns and policy-level virtual_foreign_keys changes', () => {
    const beforeDef: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Encounters',
          columns: [
            {
              column: 'patient_id',
              action: 'keep',
              classification: 'phi.direct',
            },
          ],
        },
      ],
    };

    const afterDef: PolicyDefinition = {
      virtual_foreign_keys: [
        {
          name: 'vfk_encounters_patient',
          child_schema: 'dbo',
          child_table: 'Encounters',
          child_columns: ['patient_id'],
          parent_schema: 'dbo',
          parent_table: 'Patients',
          parent_columns: ['patient_id'],
        },
      ],
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Encounters',
          columns: [
            {
              column: 'patient_id',
              action: 'null',
              classification: 'phi.direct',
              fk_override: true,
            },
          ],
        },
      ],
    };

    const diff = diffPolicyDefinitions(beforeDef, afterDef);
    expect(diff).toEqual(
      expect.arrayContaining([
        {
          changeType: 'added',
          table: '(policy)',
          target: 'virtual foreign keys',
          before: null,
          after: 'vfk_encounters_patient:dbo.Encounters(patient_id)->dbo.Patients(patient_id)',
        },
      ]),
    );
    const colDiff = diff.find((d) => d.target === 'column patient_id');
    expect(colDiff?.changeType).toBe('changed');
    expect(colDiff?.after).toContain('fk_override=true');
  });

  it('records output_name additions, edits, removals, and ignores whitespace or source-matching aliases', () => {
    const makeDef = (outputName?: string | null): PolicyDefinition => ({
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          columns: [
            {
              column: 'PatID',
              output_name: outputName,
              action: 'tokenize',
              classification: 'phi.direct',
              key_name: 'pat_hmac',
            },
          ],
          rows: [],
        },
      ],
    });

    // Adding an alias records a changed column entry with output_name.
    const added = diffPolicyDefinitions(makeDef(undefined), makeDef('patient_id'));
    expect(added).toHaveLength(1);
    expect(added[0]?.changeType).toBe('changed');
    expect(added[0]?.before).not.toContain('output_name=');
    expect(added[0]?.after).toContain('output_name=patient_id');

    // Renaming an alias records both before and after.
    const changed = diffPolicyDefinitions(makeDef('patient_id'), makeDef('pat_key'));
    expect(changed).toHaveLength(1);
    expect(changed[0]?.before).toContain('output_name=patient_id');
    expect(changed[0]?.after).toContain('output_name=pat_key');

    // Removing an alias records removal.
    const removed = diffPolicyDefinitions(makeDef('patient_id'), makeDef(null));
    expect(removed).toHaveLength(1);
    expect(removed[0]?.before).toContain('output_name=patient_id');
    expect(removed[0]?.after).not.toContain('output_name=');

    // Whitespace-only or source-identical alias produces no diff against unset.
    expect(diffPolicyDefinitions(makeDef(undefined), makeDef('   '))).toEqual([]);
    expect(diffPolicyDefinitions(makeDef(undefined), makeDef('PatID'))).toEqual([]);
  });

  it('emits structured diff entries for csv_mask parser options, index rules, index order, and default rule', () => {
    const makeCsvPolicy = (
      params: NonNullable<
        PolicyDefinition['tables'][number]['columns'][number]['transform_params']
      >,
    ): PolicyDefinition => ({
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Exports',
          columns: [
            {
              column: 'csv_line',
              action: 'csv_mask',
              classification: 'phi.direct',
              transform_params: params,
            },
          ],
          rows: [],
        },
      ],
    });

    const v1 = makeCsvPolicy({
      delimiter: ',',
      quote_char: '"',
      preserve_quotes: true,
      index_rules: [
        { index: 0, action: 'redact', transform_params: { mask_char: '*', keep_last: 2 } },
        {
          index: 1,
          action: 'tokenize',
          key_name: 'csv-k1',
          transform_params: { format_preserving: false },
        },
        { index: 2, action: 'null' },
      ],
      default_rule: { action: 'keep' },
      on_parse_error: 'null',
    });

    // Identical csv_mask policy produces no diff entries.
    expect(diffPolicyDefinitions(v1, v1)).toEqual([]);

    // Editing parser options, per-index rules, and default rule emits granular rows.
    const v2 = makeCsvPolicy({
      delimiter: '|',
      quote_char: "'",
      preserve_quotes: false,
      index_rules: [
        { index: 0, action: 'redact', transform_params: { mask_char: '#', keep_last: 0 } },
        {
          index: 1,
          action: 'tokenize',
          key_name: 'csv-k2',
          transform_params: { format_preserving: true },
        },
        {
          index: 3,
          action: 'find_and_replace',
          transform_params: { find: 'foo', replace: '', use_regex: false },
        },
      ],
      default_rule: { action: 'redact', transform_params: { mask_char: 'X', keep_last: 0 } },
      on_parse_error: 'fail_run',
    });

    expect(diffPolicyDefinitions(v1, v2)).toEqual([
      {
        changeType: 'changed',
        table: 'dbo.Exports',
        target: 'column csv_line',
        before:
          'CSV Mask · Direct PHI · delimiter="," · quote_char="\\"" · preserve_quotes=true · on_parse_error=null',
        after:
          'CSV Mask · Direct PHI · delimiter="|" · quote_char="\'" · preserve_quotes=false · on_parse_error=fail_run',
      },
      {
        changeType: 'removed',
        table: 'dbo.Exports',
        target: 'column csv_line · index 2',
        before: 'null',
        after: null,
      },
      {
        changeType: 'changed',
        table: 'dbo.Exports',
        target: 'column csv_line · index 0',
        before: 'redact(mask_char=*, keep_last=2)',
        after: 'redact(mask_char=#, keep_last=0)',
      },
      {
        changeType: 'changed',
        table: 'dbo.Exports',
        target: 'column csv_line · index 1',
        before: 'tokenize(key=csv-k1, fpe=false)',
        after: 'tokenize(key=csv-k2, fpe=true)',
      },
      {
        changeType: 'added',
        table: 'dbo.Exports',
        target: 'column csv_line · index 3',
        before: null,
        after: 'find_and_replace(find="foo", replace="", use_regex=false)',
      },
      {
        changeType: 'changed',
        table: 'dbo.Exports',
        target: 'column csv_line · default rule',
        before: 'keep',
        after: 'redact(mask_char=X, keep_last=0)',
      },
    ]);

    // Pure index reordering emits a single `index order` entry.
    const orderA = makeCsvPolicy({
      delimiter: ',',
      index_rules: [
        { index: 0, action: 'redact', transform_params: { keep_last: 4 } },
        { index: 2, action: 'tokenize', key_name: 'csv-k1' },
      ],
    });
    const orderB = makeCsvPolicy({
      delimiter: ',',
      index_rules: [
        { index: 2, action: 'tokenize', key_name: 'csv-k1' },
        { index: 0, action: 'redact', transform_params: { keep_last: 4 } },
      ],
    });
    expect(diffPolicyDefinitions(orderA, orderB)).toEqual([
      {
        changeType: 'changed',
        table: 'dbo.Exports',
        target: 'column csv_line · index order',
        before: '0 → 2',
        after: '2 → 0',
      },
    ]);

    // Adding and removing default_rule emits added/removed default rule entries.
    const withDefault = makeCsvPolicy({
      delimiter: ',',
      index_rules: [{ index: 0, action: 'null' }],
      default_rule: { action: 'null' },
    });
    const withoutDefault = makeCsvPolicy({
      delimiter: ',',
      index_rules: [{ index: 0, action: 'null' }],
    });
    expect(diffPolicyDefinitions(withoutDefault, withDefault)).toEqual([
      {
        changeType: 'added',
        table: 'dbo.Exports',
        target: 'column csv_line · default rule',
        before: null,
        after: 'null',
      },
    ]);
    expect(diffPolicyDefinitions(withDefault, withoutDefault)).toEqual([
      {
        changeType: 'removed',
        table: 'dbo.Exports',
        target: 'column csv_line · default rule',
        before: 'null',
        after: null,
      },
    ]);
  });

  it('surfaces find_and_replace column and row-override edits including empty replace and use_regex toggles', () => {
    const v1: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Notes',
          columns: [
            {
              column: 'body',
              action: 'find_and_replace',
              classification: 'phi.direct',
              transform_params: {
                find: 'Acme Corp',
                replace: '[REDACTED]',
                use_regex: false,
              },
            },
          ],
          rows: [
            {
              when: "kind = 'note'",
              column_overrides: {
                body: {
                  action: 'find_and_replace',
                  transform_params: { find: 'foo', replace: 'bar', use_regex: false },
                },
              },
            },
          ],
        },
      ],
    };

    const v2: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Notes',
          columns: [
            {
              column: 'body',
              action: 'find_and_replace',
              classification: 'phi.direct',
              transform_params: {
                find: 'Acme\\s+Corp',
                replace: '',
                use_regex: true,
              },
            },
          ],
          rows: [
            {
              when: "kind = 'note'",
              column_overrides: {
                body: {
                  action: 'find_and_replace',
                  transform_params: { find: 'foo', replace: '', use_regex: true },
                },
              },
            },
          ],
        },
      ],
    };

    expect(diffPolicyDefinitions(v1, v2)).toEqual([
      {
        changeType: 'changed',
        table: 'dbo.Notes',
        target: 'column body',
        before:
          'Find and Replace · Direct PHI · find="Acme Corp" · replace="[REDACTED]" · use_regex=false',
        after:
          'Find and Replace · Direct PHI · find="Acme\\\\s+Corp" · replace="" · use_regex=true',
      },
      {
        changeType: 'removed',
        table: 'dbo.Notes',
        target: 'row rule',
        before:
          'when kind = \'note\': body → find_and_replace (find="foo", replace="bar", use_regex=false)',
        after: null,
      },
      {
        changeType: 'added',
        table: 'dbo.Notes',
        target: 'row rule',
        before: null,
        after:
          'when kind = \'note\': body → find_and_replace (find="foo", replace="", use_regex=true)',
      },
    ]);
  });

  it('reports locked_for_children toggles on regular, semi-structured, and CSV columns', () => {
    const beforeDef: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          columns: [
            {
              column: 'ssn',
              action: 'redact',
              classification: 'phi.direct',
              locked_for_children: false,
            },
            {
              column: 'payload',
              action: 'json_mask',
              classification: 'phi.direct',
              locked_for_children: false,
              transform_params: {
                path_rules: [{ path: '$.ssn', action: 'redact' }],
              },
            },
            {
              column: 'raw_csv',
              action: 'csv_mask',
              classification: 'phi.direct',
              locked_for_children: true,
              transform_params: {
                index_rules: [{ index: 0, action: 'redact' }],
              },
            },
          ],
          rows: [],
        },
      ],
    };

    const afterDef: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          columns: [
            {
              column: 'ssn',
              action: 'redact',
              classification: 'phi.direct',
              locked_for_children: true,
            },
            {
              column: 'payload',
              action: 'json_mask',
              classification: 'phi.direct',
              locked_for_children: true,
              transform_params: {
                path_rules: [{ path: '$.ssn', action: 'redact' }],
              },
            },
            {
              column: 'raw_csv',
              action: 'csv_mask',
              classification: 'phi.direct',
              locked_for_children: false,
              transform_params: {
                index_rules: [{ index: 0, action: 'redact' }],
              },
            },
          ],
          rows: [],
        },
      ],
    };

    expect(diffPolicyDefinitions(beforeDef, afterDef)).toEqual([
      {
        changeType: 'changed',
        table: 'dbo.Patients',
        target: 'column ssn',
        before: 'Redact · Direct PHI',
        after: 'Redact · Direct PHI · locked_for_children=true',
      },
      {
        changeType: 'changed',
        table: 'dbo.Patients',
        target: 'column payload',
        before: 'JSON Mask · Direct PHI',
        after: 'JSON Mask · Direct PHI · locked_for_children=true',
      },
      {
        changeType: 'changed',
        table: 'dbo.Patients',
        target: 'column raw_csv',
        before: 'CSV Mask · Direct PHI · locked_for_children=true',
        after: 'CSV Mask · Direct PHI',
      },
    ]);
  });
});
