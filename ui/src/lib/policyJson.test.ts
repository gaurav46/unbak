import { describe, expect, it } from 'vitest';
import type { PolicyDefinition, PolicyExport } from '../api/types';
import { formatPolicyExportJson, parsePolicyImportJson, policyExportFilename } from './policyJson';

const SAMPLE_DEFINITION: PolicyDefinition = {
  tables: [
    {
      schema_name: 'dbo',
      table_name: 'Patients',
      entity_type: 'patient',
      entity_key_column: 'patient_id',
      columns: [
        {
          column: 'patient_id',
          classification: 'public',
          action: 'tokenize',
          key_name: 'patient-token-key',
        },
        {
          column: 'dob',
          classification: 'phi.quasi',
          action: 'date_shift',
          entity_type: 'patient',
        },
      ],
      rows: [
        {
          exclude_when: "status = 'archived'",
          column_overrides: {},
        },
        {
          when: "region = 'restricted'",
          column_overrides: { dob: 'null' },
        },
      ],
    },
  ],
};

const SAMPLE_EXPORT: PolicyExport = {
  export_version: '1',
  policy: {
    id: '00000000-0000-4000-8008-000000000001',
    name: 'Lower-Env Clinical De-ID',
    description: 'Tokenized clinical subset',
    connection_id: '00000000-0000-4000-8002-000000000001',
    sink_id: '00000000-0000-4000-8003-000000000001',
    environment: 'lower-env',
    target_mode: 'raw',
    created_by: '00000000-0000-4000-8001-000000000002',
    created_at: '2026-12-01T00:00:00Z',
    latest_version: 3,
    latest_version_state: 'in_review',
  },
  version: {
    id: '00000000-0000-4000-8009-000000000003',
    policy_id: '00000000-0000-4000-8008-000000000001',
    version: 3,
    state: 'in_review',
    author_id: '00000000-0000-4000-8001-000000000002',
    definition: SAMPLE_DEFINITION,
    definition_hash: 'abc123',
    created_at: '2026-12-02T00:00:00Z',
    submitted_at: '2026-12-02T01:00:00Z',
    finalized_at: null,
  },
  approvals: [],
};

describe('policyExportFilename', () => {
  it('slugifies policy names and appends version and optional draft suffix', () => {
    expect(policyExportFilename('Lower-Env Clinical De-ID', 3)).toBe(
      'lower-env-clinical-de-id-v3.json',
    );
    expect(policyExportFilename('Lower-Env Clinical De-ID', 3, true)).toBe(
      'lower-env-clinical-de-id-v3-draft.json',
    );
    expect(policyExportFilename('   !!!   ', 1)).toBe('policy-v1.json');
  });
});

describe('formatPolicyExportJson', () => {
  it('serializes a clean PolicyExport bundle with trailing newline', () => {
    const json = formatPolicyExportJson(SAMPLE_EXPORT);
    expect(json.endsWith('\n')).toBe(true);
    expect(JSON.parse(json)).toEqual(SAMPLE_EXPORT);
  });

  it('merges a dirty draft override into version.definition without mutating the source export', () => {
    const dirtyDraft: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Encounters',
          columns: [{ column: 'encounter_id', classification: 'public', action: 'keep' }],
          rows: [],
        },
      ],
    };

    const json = formatPolicyExportJson(SAMPLE_EXPORT, dirtyDraft);
    const parsed = JSON.parse(json) as PolicyExport;
    expect(parsed.version.definition).toEqual(dirtyDraft);
    expect(parsed.policy).toEqual(SAMPLE_EXPORT.policy);
    expect(SAMPLE_EXPORT.version.definition).toEqual(SAMPLE_DEFINITION);
  });
});

describe('parsePolicyImportJson', () => {
  it('parses a valid PolicyExport bundle and round-trips formatPolicyExportJson output', () => {
    const exportedJson = formatPolicyExportJson(SAMPLE_EXPORT);
    const result = parsePolicyImportJson(exportedJson);
    expect(result).toEqual({
      ok: true,
      definition: SAMPLE_DEFINITION,
    });
  });

  it('parses a standalone PolicyDefinition object and defaults omitted rows/overrides', () => {
    const result = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Claims',
            columns: [{ column: 'claim_id', action: 'tokenize', classification: 'pii' }],
          },
        ],
      }),
    );

    expect(result).toEqual({
      ok: true,
      definition: {
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Claims',
            columns: [{ column: 'claim_id', action: 'tokenize', classification: 'pii' }],
            rows: [],
          },
        ],
      },
    });
  });

  it('rejects empty input, malformed JSON, and non-object roots', () => {
    expect(parsePolicyImportJson('   ')).toEqual({
      ok: false,
      error: 'Policy JSON file is empty.',
    });

    const malformed = parsePolicyImportJson('{ not valid json');
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.error).toMatch(/invalid json file/i);
    }

    expect(parsePolicyImportJson('[]')).toEqual({
      ok: false,
      error: 'Policy JSON must be an object (PolicyExport bundle or PolicyDefinition).',
    });
  });

  it('rejects unrecognized objects, missing definitions, empty tables, and duplicate tables', () => {
    const unrecognized = parsePolicyImportJson(JSON.stringify({ foo: 'bar' }));
    expect(unrecognized.ok).toBe(false);
    if (!unrecognized.ok) {
      expect(unrecognized.error).toMatch(/PolicyExport bundle|PolicyDefinition/i);
    }

    const missingDef = parsePolicyImportJson(JSON.stringify({ version: {} }));
    expect(missingDef.ok).toBe(false);
    if (!missingDef.ok) {
      expect(missingDef.error).toMatch(/version\.definition/i);
    }

    const emptyTables = parsePolicyImportJson(JSON.stringify({ tables: [] }));
    expect(emptyTables.ok).toBe(false);
    if (!emptyTables.ok) {
      expect(emptyTables.error).toMatch(/at least one table/i);
    }

    const dupTables = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          { schema_name: 'dbo', table_name: 'Patients', columns: [] },
          { schema_name: 'dbo', table_name: 'Patients', columns: [] },
        ],
      }),
    );
    expect(dupTables.ok).toBe(false);
    if (!dupTables.ok) {
      expect(dupTables.error).toMatch(/duplicate table "dbo\.Patients"/i);
    }
  });

  it('validates table names, column names, actions, classification labels, and row overrides', () => {
    const blankTable = parsePolicyImportJson(
      JSON.stringify({ tables: [{ schema_name: 'dbo', table_name: '  ', columns: [] }] }),
    );
    expect(blankTable.ok).toBe(false);
    if (!blankTable.ok) {
      expect(blankTable.error).toMatch(/schema_name and table_name/i);
    }

    const badAction = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [{ column: 'ssn', action: 'encrypt_magic' }],
          },
        ],
      }),
    );
    expect(badAction.ok).toBe(false);
    if (!badAction.ok) {
      expect(badAction.error).toMatch(/invalid column action "encrypt_magic"/i);
    }

    const badLabel = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [{ column: 'ssn', action: 'redact', classification: 'top_secret' }],
          },
        ],
      }),
    );
    expect(badLabel.ok).toBe(false);
    if (!badLabel.ok) {
      expect(badLabel.error).toMatch(/invalid classification label "top_secret"/i);
    }

    const dupCol = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [
              { column: 'ssn', action: 'redact' },
              { column: 'ssn', action: 'null' },
            ],
          },
        ],
      }),
    );
    expect(dupCol.ok).toBe(false);
    if (!dupCol.ok) {
      expect(dupCol.error).toMatch(/duplicate column "ssn"/i);
    }

    const dropRowOverride = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [{ column: 'ssn', action: 'redact' }],
            rows: [{ when: "region = 'eu'", column_overrides: { ssn: 'drop' } }],
          },
        ],
      }),
    );
    expect(dropRowOverride.ok).toBe(false);
    if (!dropRowOverride.ok) {
      expect(dropRowOverride.error).toMatch(/cannot use "drop"/i);
    }

    const badRowOverride = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [{ column: 'ssn', action: 'redact' }],
            rows: [{ when: "region = 'eu'", column_overrides: { ssn: 'bogus' } }],
          },
        ],
      }),
    );
    expect(badRowOverride.ok).toBe(false);
    if (!badRowOverride.ok) {
      expect(badRowOverride.error).toMatch(/invalid row override action "bogus"/i);
    }
  });

  it('rejects oversized policy JSON payloads above 1 MiB', () => {
    const oversized = `{"tables":[{"schema_name":"dbo","table_name":"Big","columns":[{"column":"${'a'.repeat(1_048_576)}","action":"keep"}]}]}`;
    const result = parsePolicyImportJson(oversized);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/maximum size limit/i);
    }
  });

  it('rejects __proto__, constructor, and prototype keys anywhere in imported JSON', () => {
    const protoRoot = parsePolicyImportJson(
      '{"__proto__":{"polluted":true},"tables":[{"schema_name":"dbo","table_name":"Patients","columns":[]}]}',
    );
    expect(protoRoot.ok).toBe(false);
    if (!protoRoot.ok) {
      expect(protoRoot.error).toMatch(/unsafe key "__proto__"/i);
    }

    const constructorKey = parsePolicyImportJson(
      '{"tables":[{"schema_name":"dbo","table_name":"Patients","columns":[],"rows":[{"column_overrides":{"constructor":"redact"}}]}]}',
    );
    expect(constructorKey.ok).toBe(false);
    if (!constructorKey.ok) {
      expect(constructorKey.error).toMatch(/unsafe key "constructor"/i);
    }

    const prototypeKey = parsePolicyImportJson(
      '{"tables":[{"schema_name":"dbo","table_name":"Patients","columns":[],"rows":[{"column_overrides":{"prototype":"redact"}}]}]}',
    );
    expect(prototypeKey.ok).toBe(false);
    if (!prototypeKey.ok) {
      expect(prototypeKey.error).toMatch(/unsafe key "prototype"/i);
    }

    const paddedProtoOverride = parsePolicyImportJson(
      '{"tables":[{"schema_name":"dbo","table_name":"Patients","columns":[],"rows":[{"column_overrides":{" __proto__ ":"redact"}}]}]}',
    );
    expect(paddedProtoOverride.ok).toBe(false);
    if (!paddedProtoOverride.ok) {
      expect(paddedProtoOverride.error).toMatch(/unsafe key "__proto__"/i);
    }

    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it('preserves valid virtual_foreign_keys on import and rejects malformed entries', () => {
    const valid = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          { schema_name: 'dbo', table_name: 'customers', columns: [] },
          { schema_name: 'dbo', table_name: 'orders', columns: [] },
        ],
        subsetting: {
          target_schema: 'dbo',
          target_table: 'customers',
          sample_percent: 10,
          seed_ref: 'seed-1',
          lookup_mode: 'referenced_only',
          cycle_break_edges: [],
          virtual_foreign_keys: [
            {
              name: 'vfk_orders_customers',
              child_schema: 'dbo',
              child_table: 'orders',
              child_columns: ['tenant_id', 'customer_id'],
              parent_schema: 'dbo',
              parent_table: 'customers',
              parent_columns: ['tenant_id', 'id'],
            },
          ],
        },
      }),
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.definition.subsetting?.targets).toEqual([
        {
          target_schema: 'dbo',
          target_table: 'customers',
          sample_percent: 10,
        },
      ]);
      expect(valid.definition.subsetting?.virtual_foreign_keys).toEqual([
        {
          name: 'vfk_orders_customers',
          child_schema: 'dbo',
          child_table: 'orders',
          child_columns: ['tenant_id', 'customer_id'],
          parent_schema: 'dbo',
          parent_table: 'customers',
          parent_columns: ['tenant_id', 'id'],
        },
      ]);
    }

    const multiTarget = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          { schema_name: 'dbo', table_name: 'customers', columns: [] },
          { schema_name: 'dbo', table_name: 'orders', columns: [] },
        ],
        subsetting: {
          targets: [
            { target_schema: 'dbo', target_table: 'customers', sample_percent: 10 },
            {
              target_schema: 'dbo',
              target_table: 'orders',
              sample_percent: 50,
              root_predicate: 'total_cents >= 5000',
            },
          ],
          seed_ref: 'seed-multi',
          lookup_mode: 'full',
        },
      }),
    );
    expect(multiTarget.ok).toBe(true);
    if (multiTarget.ok) {
      expect(multiTarget.definition.subsetting?.targets).toHaveLength(2);
      expect(multiTarget.definition.subsetting?.out_of_subset_mode).toBe('full');
    }

    const withOutOfSubsetTruncate = parsePolicyImportJson(
      JSON.stringify({
        tables: [{ schema_name: 'dbo', table_name: 'customers', columns: [] }],
        subsetting: {
          targets: [{ target_schema: 'dbo', target_table: 'customers', sample_percent: 10 }],
          seed_ref: 'seed-oos',
          lookup_mode: 'full',
          out_of_subset_mode: 'truncate',
        },
      }),
    );
    expect(withOutOfSubsetTruncate.ok).toBe(true);
    if (withOutOfSubsetTruncate.ok) {
      expect(withOutOfSubsetTruncate.definition.subsetting?.out_of_subset_mode).toBe('truncate');
    }

    const badOutOfSubset = parsePolicyImportJson(
      JSON.stringify({
        tables: [{ schema_name: 'dbo', table_name: 'customers', columns: [] }],
        subsetting: {
          targets: [{ target_schema: 'dbo', target_table: 'customers', sample_percent: 10 }],
          seed_ref: 'seed-bad-oos',
          out_of_subset_mode: 'drop',
        },
      }),
    );
    expect(badOutOfSubset.ok).toBe(false);
    if (!badOutOfSubset.ok) {
      expect(badOutOfSubset.error).toContain('out_of_subset_mode');
    }

    for (const validPct of [0.01, 0.25, 0.5, 33.33, 100]) {
      const decimalValid = parsePolicyImportJson(
        JSON.stringify({
          tables: [{ schema_name: 'dbo', table_name: 'customers', columns: [] }],
          subsetting: {
            targets: [
              { target_schema: 'dbo', target_table: 'customers', sample_percent: validPct },
            ],
            seed_ref: 'seed-decimal',
          },
        }),
      );
      expect(decimalValid.ok).toBe(true);
      if (decimalValid.ok) {
        expect(decimalValid.definition.subsetting?.targets[0]?.sample_percent).toBe(validPct);
      }
    }

    for (const invalidPct of [0, 0.009, -1, 100.1]) {
      const decimalInvalid = parsePolicyImportJson(
        JSON.stringify({
          tables: [{ schema_name: 'dbo', table_name: 'customers', columns: [] }],
          subsetting: {
            targets: [
              { target_schema: 'dbo', target_table: 'customers', sample_percent: invalidPct },
            ],
            seed_ref: 'seed-decimal-invalid',
          },
        }),
      );
      expect(decimalInvalid.ok).toBe(false);
    }

    const dupTargets = parsePolicyImportJson(
      JSON.stringify({
        tables: [{ schema_name: 'dbo', table_name: 'customers', columns: [] }],
        subsetting: {
          targets: [
            { target_schema: 'dbo', target_table: 'customers', sample_percent: 10 },
            { target_schema: 'dbo', target_table: 'customers', sample_percent: 25 },
          ],
          seed_ref: 'seed-dup',
        },
      }),
    );
    expect(dupTargets.ok).toBe(false);

    const mixedLegacy = parsePolicyImportJson(
      JSON.stringify({
        tables: [{ schema_name: 'dbo', table_name: 'customers', columns: [] }],
        subsetting: {
          targets: [{ target_schema: 'dbo', target_table: 'customers', sample_percent: 10 }],
          target_schema: 'dbo',
          target_table: 'customers',
          sample_percent: 10,
          seed_ref: 'seed-mixed',
        },
      }),
    );
    expect(mixedLegacy.ok).toBe(false);

    const mismatched = parsePolicyImportJson(
      JSON.stringify({
        tables: [{ schema_name: 'dbo', table_name: 'customers', columns: [] }],
        subsetting: {
          target_schema: 'dbo',
          target_table: 'customers',
          sample_percent: 10,
          seed_ref: 'seed-1',
          virtual_foreign_keys: [
            {
              name: 'vfk_bad',
              child_schema: 'dbo',
              child_table: 'orders',
              child_columns: ['a', 'b'],
              parent_schema: 'dbo',
              parent_table: 'customers',
              parent_columns: ['id'],
            },
          ],
        },
      }),
    );
    expect(mismatched.ok).toBe(false);

    const dup = parsePolicyImportJson(
      JSON.stringify({
        tables: [{ schema_name: 'dbo', table_name: 'customers', columns: [] }],
        subsetting: {
          target_schema: 'dbo',
          target_table: 'customers',
          sample_percent: 10,
          seed_ref: 'seed-1',
          virtual_foreign_keys: [
            {
              name: 'vfk_dup',
              child_schema: 'dbo',
              child_table: 'orders',
              child_columns: ['customer_id'],
              parent_schema: 'dbo',
              parent_table: 'customers',
              parent_columns: ['id'],
            },
            {
              name: 'vfk_dup',
              child_schema: 'dbo',
              child_table: 'orders',
              child_columns: ['customer_id'],
              parent_schema: 'dbo',
              parent_table: 'customers',
              parent_columns: ['id'],
            },
          ],
        },
      }),
    );
    expect(dup.ok).toBe(false);
  });

  it('validates parameterized RowColumnOverrideSpec entries on JSON import', () => {
    const validMixed = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [
              { column: 'mrn', action: 'tokenize' },
              { column: 'payload', action: 'keep' },
              { column: 'zip_code', action: 'keep' },
            ],
            rows: [
              {
                when: "region = 'EU'",
                column_overrides: {
                  zip_code: 'null',
                  mrn: {
                    action: 'redact',
                    transform_params: { mask_char: '#', keep_last: 4 },
                  },
                  payload: {
                    action: 'json_mask',
                    transform_params: {
                      path_rules: [{ path: '$.patient.ssn', action: 'redact' }],
                      on_parse_error: 'null',
                    },
                  },
                },
              },
            ],
          },
        ],
      }),
    );
    expect(validMixed.ok).toBe(true);
    if (validMixed.ok) {
      expect(validMixed.definition.tables[0]?.rows?.[0]?.column_overrides).toEqual({
        zip_code: 'null',
        mrn: {
          action: 'redact',
          transform_params: { mask_char: '#', keep_last: 4 },
        },
        payload: {
          action: 'json_mask',
          transform_params: {
            path_rules: [{ path: '$.patient.ssn', action: 'redact' }],
            on_parse_error: 'null',
          },
        },
      });
    }

    const unknownField = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [{ column: 'mrn', action: 'tokenize' }],
            rows: [
              {
                when: "region = 'EU'",
                column_overrides: {
                  mrn: { action: 'redact', extra_field: true },
                },
              },
            ],
          },
        ],
      }),
    );
    expect(unknownField.ok).toBe(false);
    if (!unknownField.ok) {
      expect(unknownField.error).toMatch(/unknown row override field "extra_field"/i);
    }

    const dropStructured = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [{ column: 'mrn', action: 'tokenize' }],
            rows: [
              {
                when: "region = 'EU'",
                column_overrides: {
                  mrn: { action: 'drop' },
                },
              },
            ],
          },
        ],
      }),
    );
    expect(dropStructured.ok).toBe(false);
    if (!dropStructured.ok) {
      expect(dropStructured.error).toMatch(/cannot use "drop"/i);
    }

    const bareJsonMask = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [{ column: 'payload', action: 'keep' }],
            rows: [
              {
                when: "region = 'EU'",
                column_overrides: {
                  payload: 'json_mask',
                },
              },
            ],
          },
        ],
      }),
    );
    expect(bareJsonMask.ok).toBe(false);
    if (!bareJsonMask.ok) {
      expect(bareJsonMask.error).toMatch(/path_rules/i);
    }
  });

  it('accepts preserve_destination table mode and rejects unknown modes with an updated error message', () => {
    const valid = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'billing_archive',
            mode: 'preserve_destination',
            columns: [{ column: 'invoice_id', action: 'keep' }],
          },
        ],
      }),
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.definition.tables[0]?.mode).toBe('preserve_destination');
    }

    const invalid = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'billing_archive',
            mode: 'skip_all',
            columns: [{ column: 'invoice_id', action: 'keep' }],
          },
        ],
      }),
    );
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error).toBe(
        'Invalid mode for table dbo.billing_archive: expected "de_identify", "truncate", "preserve_destination", or "incremental".',
      );
    }
  });

  it('accepts incremental table mode with valid config and rejects missing or malformed incremental config', () => {
    const valid = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Claims',
            mode: 'incremental',
            incremental: {
              watermark_column: 'updated_at',
              write_strategy: 'upsert',
              lookback_seconds: 300,
            },
            columns: [{ column: 'claim_id', action: 'keep' }],
          },
        ],
      }),
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.definition.tables[0]?.mode).toBe('incremental');
      expect(valid.definition.tables[0]?.incremental).toEqual({
        watermark_column: 'updated_at',
        write_strategy: 'upsert',
        lookback_seconds: 300,
      });
    }

    const missingConfig = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Claims',
            mode: 'incremental',
            columns: [{ column: 'claim_id', action: 'keep' }],
          },
        ],
      }),
    );
    expect(missingConfig.ok).toBe(false);
    if (!missingConfig.ok) {
      expect(missingConfig.error).toContain('requires an incremental configuration');
    }

    const badStrategy = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Claims',
            mode: 'incremental',
            incremental: {
              watermark_column: 'updated_at',
              write_strategy: 'replace',
            },
            columns: [{ column: 'claim_id', action: 'keep' }],
          },
        ],
      }),
    );
    expect(badStrategy.ok).toBe(false);
    if (!badStrategy.ok) {
      expect(badStrategy.error).toContain('write_strategy');
    }
  });

  it('accepts valid column comments, trims whitespace-only notes, and rejects invalid or oversized comments', () => {
    const valid = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [
              {
                column: 'mrn',
                action: 'tokenize',
                classification: 'phi.direct',
                comment: '  Shared patient key for cohort joins  ',
              },
              {
                column: 'patient_id',
                action: 'keep',
                classification: 'public',
                comment: '   \n\t  ',
              },
            ],
          },
        ],
      }),
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.definition.tables[0]?.columns[0]?.comment).toBe(
        'Shared patient key for cohort joins',
      );
      expect('comment' in (valid.definition.tables[0]?.columns[1] ?? {})).toBe(false);
    }

    const badType = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [{ column: 'mrn', action: 'tokenize', comment: 42 }],
          },
        ],
      }),
    );
    expect(badType.ok).toBe(false);
    if (!badType.ok) {
      expect(badType.error).toMatch(/invalid comment for dbo\.Patients\.mrn/i);
    }

    const tooLong = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [{ column: 'mrn', action: 'tokenize', comment: 'x'.repeat(501) }],
          },
        ],
      }),
    );
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) {
      expect(tooLong.error).toMatch(/at most 500 characters/i);
    }
  });

  it('validates categorical Differential Privacy parameters on JSON import', () => {
    const valid = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [
              {
                column: 'diagnosis_category',
                action: 'categorical',
                classification: 'phi.direct',
                transform_params: {
                  differential_privacy: true,
                  dp_epsilon: 1.0,
                  dp_min_category_count: 15,
                },
              },
            ],
          },
        ],
      }),
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.definition.tables[0]?.columns[0]?.transform_params).toEqual({
        differential_privacy: true,
        dp_epsilon: 1.0,
        dp_min_category_count: 15,
      });
    }

    const rejectedCases = [
      { differential_privacy: false, dp_epsilon: 1.0 },
      { dp_min_category_count: 15 },
      { differential_privacy: true, dp_epsilon: 0.05 },
      { differential_privacy: true, dp_epsilon: 10.5 },
      { differential_privacy: true, dp_min_category_count: 1 },
      { differential_privacy: true, dp_min_category_count: 10001 },
    ];
    for (const badParams of rejectedCases) {
      const res = parsePolicyImportJson(
        JSON.stringify({
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              columns: [
                {
                  column: 'diagnosis_category',
                  action: 'categorical',
                  transform_params: badParams,
                },
              ],
            },
          ],
        }),
      );
      expect(res.ok).toBe(false);
    }
  });

  it('parses and validates geo transform_params on import', () => {
    const valid = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [
              {
                column: 'home_lat',
                action: 'geo',
                classification: 'phi.direct',
                transform_params: {
                  role: 'latitude',
                  geo_group: 'patient_home',
                  grid_size_km: 4.9,
                  min_cell_count: 15,
                  consistent: true,
                  preserve_nulls: true,
                },
              },
              {
                column: 'home_lon',
                action: 'geo',
                classification: 'phi.direct',
                transform_params: {
                  role: 'longitude',
                  geo_group: 'patient_home',
                  grid_size_km: 4.9,
                  min_cell_count: 15,
                  consistent: true,
                  preserve_nulls: true,
                },
              },
            ],
          },
        ],
      }),
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.definition.tables[0]?.columns[0]?.transform_params).toEqual({
        role: 'latitude',
        geo_group: 'patient_home',
        grid_size_km: 4.9,
        min_cell_count: 15,
        consistent: true,
        preserve_nulls: true,
      });
      expect(valid.definition.tables[0]?.columns[1]?.transform_params).toEqual({
        role: 'longitude',
        geo_group: 'patient_home',
        grid_size_km: 4.9,
        min_cell_count: 15,
        consistent: true,
        preserve_nulls: true,
      });
    }

    const rejectedCases = [
      { role: 'altitude', geo_group: 'patient_home' },
      { role: 'latitude', geo_group: '   ' },
      { role: 'latitude', geo_group: 'bad group!' },
      { role: 'latitude', geo_group: 'patient_home', grid_size_km: 0 },
      { role: 'latitude', geo_group: 'patient_home', grid_size_km: 1001 },
      { role: 'latitude', geo_group: 'patient_home', min_cell_count: 0 },
      { role: 'latitude', geo_group: 'patient_home', min_cell_count: 100_001 },
      { role: 'latitude', geo_group: 'patient_home', min_cell_count: 15.5 },
    ];
    for (const badParams of rejectedCases) {
      const res = parsePolicyImportJson(
        JSON.stringify({
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              columns: [
                {
                  column: 'home_lat',
                  action: 'geo',
                  transform_params: badParams,
                },
              ],
            },
          ],
        }),
      );
      expect(res.ok).toBe(false);
    }
  });

  it('parses fake unique_email with email_domain and rejects invalid email_domain combinations', () => {
    const valid = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [
              {
                column: 'email',
                action: 'fake',
                classification: 'phi.direct',
                transform_params: {
                  kind: 'unique_email',
                  email_domain: '  QA.Example.Test  ',
                },
              },
            ],
          },
        ],
      }),
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.definition.tables[0]?.columns[0]?.transform_params).toEqual({
        kind: 'unique_email',
        email_domain: 'qa.example.test',
      });
    }

    const rejected = [
      { kind: 'unique_email', email_domain: 'bad domain' },
      { kind: 'unique_email', email_domain: 'user@example.com' },
      { kind: 'full_name', email_domain: 'qa.example.test' },
      { email_domain: 'qa.example.test' },
    ];
    for (const badParams of rejected) {
      const res = parsePolicyImportJson(
        JSON.stringify({
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              columns: [
                {
                  column: 'email',
                  action: 'fake',
                  transform_params: badParams,
                },
              ],
            },
          ],
        }),
      );
      expect(res.ok).toBe(false);
    }
  });
});
