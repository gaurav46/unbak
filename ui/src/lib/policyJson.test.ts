import { describe, expect, it } from 'vitest';
import type { PolicyColumnRule, PolicyDefinition, PolicyExport } from '../api/types';
import {
  ALLOWED_TRANSFORM_PARAM_KEYS,
  formatPolicyExportJson,
  parsePolicyImportJson,
  policyExportFilename,
} from './policyJson';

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

    const fullRefreshAppend = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'public',
            table_name: 'audit_snapshots',
            mode: 'full_refresh_append',
            columns: [{ column: 'snapshot_id', action: 'keep' }],
          },
        ],
      }),
    );
    expect(fullRefreshAppend.ok).toBe(true);
    if (fullRefreshAppend.ok) {
      expect(fullRefreshAppend.definition.tables[0]?.mode).toBe('full_refresh_append');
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
        'Invalid mode for table dbo.billing_archive: expected "de_identify", "full_refresh_append", "truncate", "preserve_destination", or "incremental".',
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

  it('round-trips array_map rules and rejects nested or out-of-scope element actions', () => {
    const valid = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'public',
            table_name: 'patient_profiles',
            columns: [
              {
                column: 'contact_tags',
                action: 'array_map',
                transform_params: {
                  element_rule: {
                    action: 'character_scramble',
                    key_name: 'patient-token-key',
                    transform_params: {
                      preserve_case: true,
                      consistent: true,
                    },
                  },
                  preserve_null_elements: true,
                  on_element_error: 'null',
                },
              },
            ],
          },
        ],
      }),
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.definition.tables[0]?.columns[0]?.action).toBe('array_map');
      expect(valid.definition.tables[0]?.columns[0]?.transform_params).toEqual({
        element_rule: {
          action: 'character_scramble',
          key_name: 'patient-token-key',
          transform_params: {
            preserve_case: true,
            consistent: true,
          },
        },
        preserve_null_elements: true,
        on_element_error: 'null',
      });
    }

    const nested = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'public',
            table_name: 'patient_profiles',
            columns: [
              {
                column: 'contact_tags',
                action: 'array_map',
                transform_params: {
                  element_rule: {
                    action: 'array_map',
                    transform_params: {
                      element_rule: { action: 'redact' },
                    },
                  },
                },
              },
            ],
          },
        ],
      }),
    );
    expect(nested.ok).toBe(false);

    const outOfScope = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'public',
            table_name: 'patient_profiles',
            columns: [
              {
                column: 'contact_tags',
                action: 'array_map',
                transform_params: {
                  element_rule: { action: 'geo' },
                },
              },
            ],
          },
        ],
      }),
    );
    expect(outOfScope.ok).toBe(false);
  });

  it('preserves geo transform_params on export/import round-trip and rejects invalid geo values', () => {
    const geoDefinition: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Locations',
          columns: [
            {
              column: 'home_lat',
              action: 'geo',
              classification: 'phi.quasi',
              key_name: 'geo-key',
              transform_params: {
                role: 'latitude',
                geo_group: 'home_coords',
                grid_size_km: 5,
                min_cell_count: 15,
                consistent: true,
                preserve_nulls: true,
              },
            },
            {
              column: 'home_lon',
              action: 'geo',
              classification: 'phi.quasi',
              key_name: 'geo-key',
              transform_params: {
                role: 'longitude',
                geo_group: 'home_coords',
                grid_size_km: 5,
                min_cell_count: 15,
                consistent: true,
                preserve_nulls: true,
              },
            },
          ],
          rows: [],
        },
      ],
    };

    const exportedJson = formatPolicyExportJson(SAMPLE_EXPORT, geoDefinition);
    const roundTripped = parsePolicyImportJson(exportedJson);
    expect(roundTripped).toEqual({
      ok: true,
      definition: geoDefinition,
    });

    const trimmedGroup = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Locations',
            columns: [
              {
                column: 'home_lat',
                action: 'geo',
                transform_params: {
                  role: 'latitude',
                  geo_group: '  home_coords  ',
                  grid_size_km: 0.01,
                  min_cell_count: 1,
                },
              },
            ],
          },
        ],
      }),
    );
    expect(trimmedGroup.ok).toBe(true);
    if (trimmedGroup.ok) {
      expect(trimmedGroup.definition.tables[0]?.columns[0]?.transform_params).toEqual({
        role: 'latitude',
        geo_group: 'home_coords',
        grid_size_km: 0.01,
        min_cell_count: 1,
      });
    }

    const rejectedCases: Array<{ params: Record<string, unknown>; expectedError: RegExp }> = [
      {
        params: { role: 'altitude', geo_group: 'home_coords' },
        expectedError: /invalid transform_params\.role/i,
      },
      {
        params: { role: 123, geo_group: 'home_coords' },
        expectedError: /invalid transform_params\.role/i,
      },
      {
        params: { role: 'latitude', geo_group: 42 },
        expectedError: /invalid transform_params\.geo_group.*expected a string/i,
      },
      {
        params: { role: 'latitude', geo_group: '   ' },
        expectedError: /invalid transform_params\.geo_group/i,
      },
      {
        params: { role: 'latitude', geo_group: 'bad group!' },
        expectedError: /invalid transform_params\.geo_group/i,
      },
      {
        params: { role: 'latitude', geo_group: 'g'.repeat(65) },
        expectedError: /invalid transform_params\.geo_group/i,
      },
      {
        params: { role: 'latitude', geo_group: 'home_coords', grid_size_km: 0.005 },
        expectedError: /invalid transform_params\.grid_size_km/i,
      },
      {
        params: { role: 'latitude', geo_group: 'home_coords', grid_size_km: 1001 },
        expectedError: /invalid transform_params\.grid_size_km/i,
      },
      {
        params: { role: 'latitude', geo_group: 'home_coords', grid_size_km: '5' },
        expectedError: /invalid transform_params\.grid_size_km/i,
      },
      {
        params: { role: 'latitude', geo_group: 'home_coords', min_cell_count: 0 },
        expectedError: /invalid transform_params\.min_cell_count/i,
      },
      {
        params: { role: 'latitude', geo_group: 'home_coords', min_cell_count: 100_001 },
        expectedError: /invalid transform_params\.min_cell_count/i,
      },
      {
        params: { role: 'latitude', geo_group: 'home_coords', min_cell_count: 15.5 },
        expectedError: /invalid transform_params\.min_cell_count/i,
      },
    ];

    for (const { params, expectedError } of rejectedCases) {
      const res = parsePolicyImportJson(
        JSON.stringify({
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Locations',
              columns: [{ column: 'home_lat', action: 'geo', transform_params: params }],
            },
          ],
        }),
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toMatch(expectedError);
      }
    }
  });

  it('validates and preserves output_name and fk_override on import', () => {
    const valid = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Encounters',
            columns: [
              {
                column: 'patient_id',
                action: 'tokenize',
                output_name: '  pat_token_id  ',
                fk_override: true,
              },
              {
                column: 'encounter_id',
                action: 'keep',
                output_name: 'encounter_id',
                fk_override: false,
              },
              {
                column: 'legacy_code',
                action: 'drop',
                output_name: 'pat_token_id',
              },
              {
                column: 'reused_name',
                action: 'keep',
                output_name: 'legacy_code',
              },
            ],
          },
        ],
      }),
    );

    expect(valid.ok).toBe(true);
    if (valid.ok) {
      const cols = valid.definition.tables[0]?.columns ?? [];
      expect(cols[0]?.output_name).toBe('pat_token_id');
      expect(cols[0]?.fk_override).toBe(true);
      expect('output_name' in (cols[1] ?? {})).toBe(false);
      expect(cols[1]?.fk_override).toBe(false);
      expect('output_name' in (cols[2] ?? {})).toBe(false);
      expect(cols[3]?.output_name).toBe('legacy_code');
    }

    const rejectedColumns: Array<{ columns: unknown[]; expectedError: RegExp }> = [
      {
        columns: [{ column: 'patient_id', action: 'keep', output_name: 123 }],
        expectedError: /invalid output_name for dbo\.Encounters\.patient_id.*string or null/i,
      },
      {
        columns: [{ column: 'patient_id', action: 'keep', output_name: '   ' }],
        expectedError: /invalid output_name for dbo\.Encounters\.patient_id.*must not be blank/i,
      },
      {
        columns: [{ column: 'patient_id', action: 'keep', output_name: '1bad_ident' }],
        expectedError: /invalid output_name "1bad_ident".*valid identifier/i,
      },
      {
        columns: [{ column: 'patient_id', action: 'keep', output_name: 'bad-ident' }],
        expectedError: /invalid output_name "bad-ident".*valid identifier/i,
      },
      {
        columns: [{ column: 'patient_id', action: 'keep', output_name: 'a'.repeat(129) }],
        expectedError: /valid identifier/i,
      },
      {
        columns: [{ column: 'patient_id', action: 'keep', output_name: '_UNBAK_run_id' }],
        expectedError: /reserved "_unbak_" metadata column prefix/i,
      },
      {
        columns: [
          { column: 'patient_id', action: 'keep', output_name: 'shared_alias' },
          { column: 'member_id', action: 'keep', output_name: 'SHARED_ALIAS' },
        ],
        expectedError: /duplicate output column name "SHARED_ALIAS" in table dbo\.Encounters/i,
      },
      {
        columns: [
          { column: 'patient_id', action: 'keep' },
          { column: 'member_id', action: 'keep', output_name: 'PATIENT_ID' },
        ],
        expectedError: /duplicate output column name "PATIENT_ID" in table dbo\.Encounters/i,
      },
      {
        columns: [{ column: 'patient_id', action: 'keep', fk_override: 'true' }],
        expectedError: /invalid fk_override for dbo\.Encounters\.patient_id.*expected a boolean/i,
      },
      {
        columns: [{ column: 'patient_id', action: 'keep', fk_override: null }],
        expectedError: /invalid fk_override for dbo\.Encounters\.patient_id.*expected a boolean/i,
      },
    ];

    for (const { columns, expectedError } of rejectedColumns) {
      const res = parsePolicyImportJson(
        JSON.stringify({
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Encounters',
              columns,
            },
          ],
        }),
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toMatch(expectedError);
      }
    }
  });

  it('round-trips every ALLOWED_TRANSFORM_PARAM_KEYS key and every PolicyColumnRule field without dropping any', () => {
    const ALL_POLICY_COLUMN_RULE_FIELDS: Record<keyof Required<PolicyColumnRule>, true> = {
      column: true,
      action: true,
      classification: true,
      entity_type: true,
      key_name: true,
      transform_params: true,
      preset_id: true,
      comment: true,
      output_name: true,
      fk_override: true,
      locked_for_children: true,
    };

    const fullDefinition: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'ExhaustiveRoundTrip',
          columns: [
            {
              column: 'redact_col',
              action: 'redact',
              classification: 'phi.direct',
              entity_type: 'patient',
              key_name: 'primary-key',
              preset_id: '00000000-0000-4000-8000-000000000001',
              comment: 'Redacted column with alias and fk_override',
              output_name: 'redacted_alias',
              fk_override: true,
              locked_for_children: true,
              transform_params: {
                mask_char: '#',
                keep_last: 4,
                format_preserving: true,
              },
            },
            {
              column: 'fake_email_col',
              action: 'fake',
              classification: 'phi.direct',
              transform_params: {
                kind: 'unique_email',
                link_group: 'contact_group',
                email_domain: 'qa.example.test',
              },
            },
            {
              column: 'geo_lat_col',
              action: 'geo',
              classification: 'phi.quasi',
              transform_params: {
                role: 'latitude',
                geo_group: 'clinic_geo',
                grid_size_km: 4.9,
                min_cell_count: 15,
              },
            },
            {
              column: 'date_shift_col',
              action: 'date_shift',
              classification: 'phi.quasi',
              transform_params: {
                max_days: 90,
                generalize_over_89: true,
              },
            },
            {
              column: 'generalize_col',
              action: 'generalize',
              classification: 'phi.quasi',
              transform_params: {
                mode: { bucket: 10 },
              },
            },
            {
              column: 'cast_col',
              action: 'cast',
              classification: 'public',
              transform_params: {
                target_type: { decimal: { precision: 10, scale: 2 } },
              },
            },
            {
              column: 'json_mask_col',
              action: 'json_mask',
              classification: 'pii',
              transform_params: {
                path_rules: [{ path: '$.ssn', action: 'redact' }],
                on_parse_error: 'redact',
              },
            },
            {
              column: 'scramble_col',
              action: 'character_scramble',
              classification: 'pii',
              transform_params: {
                preserve_case: true,
                consistent: true,
                consistent_with: 'redact_col',
              },
            },
            {
              column: 'regex_mask_col',
              action: 'regex_mask',
              classification: 'pii',
              transform_params: {
                regex_rules: [{ pattern: '(\\d{4})', groups: [{ action: 'redact' }] }],
                replace_all: true,
                on_no_match: 'keep',
              },
            },
            {
              column: 'find_replace_col',
              action: 'find_and_replace',
              classification: 'pii',
              transform_params: {
                find: 'secret',
                replace: 'masked',
                use_regex: false,
              },
            },
            {
              column: 'noise_col',
              action: 'noise',
              classification: 'phi.quasi',
              transform_params: {
                noise_mode: 'additive',
                scale: 2.5,
                min: 0,
                max: 100,
              },
            },
            {
              column: 'random_ts_col',
              action: 'random_timestamp',
              classification: 'phi.quasi',
              transform_params: {
                start_timestamp: '2020-01-01T00:00:00Z',
                end_timestamp: '2025-12-31T23:59:59Z',
              },
            },
            {
              column: 'constant_col',
              action: 'constant',
              classification: 'public',
              transform_params: {
                value: 'REDACTED',
                preserve_nulls: true,
              },
            },
            {
              column: 'custom_cat_col',
              action: 'custom_categorical',
              classification: 'public',
              transform_params: {
                values: [{ value: 'A', weight: 1 }],
              },
            },
            {
              column: 'cat_dp_col',
              action: 'categorical',
              classification: 'phi.direct',
              transform_params: {
                max_categories: 50,
                partition_by: ['region'],
                max_partitions: 100,
                differential_privacy: true,
                dp_epsilon: 1.0,
                dp_min_category_count: 15,
              },
            },
            {
              column: 'seq_int_col',
              action: 'sequential_integer',
              classification: 'public',
              transform_params: {
                start: 1000,
                step: 5,
              },
            },
            {
              column: 'template_col',
              action: 'template',
              classification: 'public',
              transform_params: {
                template: '{{redact_col}}-suffix',
                on_null_reference: 'propagate_null',
              },
            },
            {
              column: 'continuous_col',
              action: 'continuous',
              classification: 'phi.quasi',
              transform_params: {
                differential_privacy: true,
                epsilon: 1.5,
                min_partition_size: 20,
              },
            },
            {
              column: 'algebraic_col',
              action: 'algebraic',
              classification: 'public',
              transform_params: {
                expression: 'noise_col * 2',
                algebraic_on_null: 'propagate_null',
                on_divide_by_zero: 'null',
              },
            },
            {
              column: 'cross_table_sum_col',
              action: 'cross_table_sum',
              classification: 'public',
              transform_params: {
                child_table: 'dbo.Claims',
                child_column: 'amount',
                child_key_columns: ['patient_id'],
                parent_key_columns: ['redact_col'],
                foreign_key_name: 'fk_claims_patient',
                on_empty_group: 'zero',
              },
            },
            {
              column: 'csv_mask_col',
              action: 'csv_mask',
              classification: 'pii',
              transform_params: {
                delimiter: ',',
                quote_char: '"',
                preserve_quotes: true,
                index_rules: [{ index: 0, action: 'redact' }],
                default_rule: { action: 'keep' },
              },
            },
            {
              column: 'event_ts_col',
              action: 'event_timestamps',
              classification: 'phi.quasi',
              transform_params: {
                sequence_group: 'visit_timeline',
                sequence_order: 1,
              },
            },
            {
              column: 'rand_bool_col',
              action: 'random_boolean',
              classification: 'public',
              transform_params: {
                percent_true: 75,
              },
            },
            {
              column: 'array_map_col',
              action: 'array_map',
              classification: 'pii',
              transform_params: {
                element_rule: { action: 'redact' },
                preserve_null_elements: true,
                on_element_error: 'null',
              },
            },
            {
              column: 'integer_key_col',
              action: 'integer_key',
              classification: 'phi.direct',
              key_name: 'patient-pk-key-v1',
              transform_params: {
                min_int: 1000,
                max_int: 999999,
              },
            },
          ],
          rows: [],
        },
      ],
    };

    const exercisedParamKeys = new Set<string>();
    const exercisedRuleFields = new Set<string>();
    for (const col of fullDefinition.tables[0]!.columns) {
      for (const field of Object.keys(col)) {
        exercisedRuleFields.add(field);
      }
      if (col.transform_params) {
        for (const key of Object.keys(col.transform_params)) {
          exercisedParamKeys.add(key);
        }
      }
    }

    expect(Array.from(exercisedParamKeys).sort()).toEqual(
      Array.from(ALLOWED_TRANSFORM_PARAM_KEYS).sort(),
    );
    expect(Array.from(exercisedRuleFields).sort()).toEqual(
      Object.keys(ALL_POLICY_COLUMN_RULE_FIELDS).sort(),
    );

    const exportedJson = formatPolicyExportJson(SAMPLE_EXPORT, fullDefinition);
    const imported = parsePolicyImportJson(exportedJson);
    expect(imported).toEqual({
      ok: true,
      definition: fullDefinition,
    });
  });

  it('rejects nested integer_key inside semi-structured and regex composite rules while permitting top-level and array_map integer_key', () => {
    const buildPolicy = (
      action: PolicyDefinition['tables'][number]['columns'][number]['action'],
      transformParams: PolicyDefinition['tables'][number]['columns'][number]['transform_params'],
    ): string =>
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [
              {
                column: 'payload',
                action,
                classification: 'phi.direct',
                transform_params: transformParams,
              },
            ],
            rows: [],
          },
        ],
      });

    for (const semiAction of ['json_mask', 'xml_mask', 'html_mask'] as const) {
      const res = parsePolicyImportJson(
        buildPolicy(semiAction, {
          path_rules: [
            { path: semiAction === 'json_mask' ? '$.id' : '/root/id', action: 'integer_key' },
          ],
        }),
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain('integer_key');
        expect(res.error).toContain('not supported inside composite transforms');
      }
    }

    const csvIndexRes = parsePolicyImportJson(
      buildPolicy('csv_mask', {
        index_rules: [{ index: 0, action: 'integer_key' }],
      }),
    );
    expect(csvIndexRes.ok).toBe(false);
    if (!csvIndexRes.ok) {
      expect(csvIndexRes.error).toContain('integer_key');
      expect(csvIndexRes.error).toContain('not supported inside composite transforms');
    }

    const csvDefaultRes = parsePolicyImportJson(
      buildPolicy('csv_mask', {
        default_rule: { action: 'integer_key' },
      }),
    );
    expect(csvDefaultRes.ok).toBe(false);
    if (!csvDefaultRes.ok) {
      expect(csvDefaultRes.error).toContain('integer_key');
      expect(csvDefaultRes.error).toContain('not supported inside composite transforms');
    }

    const regexRes = parsePolicyImportJson(
      buildPolicy('regex_mask', {
        regex_rules: [{ pattern: '(\\d+)', groups: [{ action: 'integer_key' }] }],
      }),
    );
    expect(regexRes.ok).toBe(false);
    if (!regexRes.ok) {
      expect(regexRes.error).toContain('integer_key');
      expect(regexRes.error).toContain('not supported inside composite transforms');
    }

    // Top-level integer_key and array_map.element_rule with integer_key remain valid.
    const arrayMapRes = parsePolicyImportJson(
      buildPolicy('array_map', {
        element_rule: { action: 'integer_key', transform_params: { min_int: 1, max_int: 9999 } },
        preserve_null_elements: true,
        on_element_error: 'null',
      }),
    );
    expect(arrayMapRes.ok).toBe(true);
  });

  it('parses and retains top-level virtual_foreign_keys alongside legacy subsetting.virtual_foreign_keys and rejects duplicates across both', () => {
    const baseTables = [
      {
        schema_name: 'dbo',
        table_name: 'patients',
        columns: [{ column: 'id', action: 'tokenize' }],
        rows: [],
      },
      {
        schema_name: 'dbo',
        table_name: 'encounters',
        columns: [{ column: 'patient_id', action: 'tokenize' }],
        rows: [],
      },
      {
        schema_name: 'dbo',
        table_name: 'claims',
        columns: [{ column: 'patient_id', action: 'tokenize' }],
        rows: [],
      },
    ];

    const topLevelOnly = parsePolicyImportJson(
      JSON.stringify({
        tables: baseTables,
        virtual_foreign_keys: [
          {
            name: '  vfk_encounters_patient  ',
            child_schema: ' dbo ',
            child_table: ' encounters ',
            child_columns: [' patient_id '],
            parent_schema: ' dbo ',
            parent_table: ' patients ',
            parent_columns: [' id '],
          },
        ],
      }),
    );
    expect(topLevelOnly.ok).toBe(true);
    if (topLevelOnly.ok) {
      expect(topLevelOnly.definition.virtual_foreign_keys).toEqual([
        {
          name: 'vfk_encounters_patient',
          child_schema: 'dbo',
          child_table: 'encounters',
          child_columns: ['patient_id'],
          parent_schema: 'dbo',
          parent_table: 'patients',
          parent_columns: ['id'],
        },
      ]);
      expect(topLevelOnly.definition.subsetting).toBeUndefined();
    }

    const combined = parsePolicyImportJson(
      JSON.stringify({
        tables: baseTables,
        virtual_foreign_keys: [
          {
            name: 'vfk_encounters_patient',
            child_schema: 'dbo',
            child_table: 'encounters',
            child_columns: ['patient_id'],
            parent_schema: 'dbo',
            parent_table: 'patients',
            parent_columns: ['id'],
          },
        ],
        subsetting: {
          targets: [{ target_schema: 'dbo', target_table: 'patients', sample_percent: 10 }],
          seed_ref: 'seed-1',
          virtual_foreign_keys: [
            {
              name: 'vfk_claims_patient',
              child_schema: 'dbo',
              child_table: 'claims',
              child_columns: ['patient_id'],
              parent_schema: 'dbo',
              parent_table: 'patients',
              parent_columns: ['id'],
            },
          ],
        },
      }),
    );
    expect(combined.ok).toBe(true);
    if (combined.ok) {
      expect(combined.definition.virtual_foreign_keys).toHaveLength(1);
      expect(combined.definition.subsetting?.virtual_foreign_keys).toHaveLength(1);
    }

    const crossArrayDup = parsePolicyImportJson(
      JSON.stringify({
        tables: baseTables,
        virtual_foreign_keys: [
          {
            name: 'vfk_shared_name',
            child_schema: 'dbo',
            child_table: 'encounters',
            child_columns: ['patient_id'],
            parent_schema: 'dbo',
            parent_table: 'patients',
            parent_columns: ['id'],
          },
        ],
        subsetting: {
          targets: [{ target_schema: 'dbo', target_table: 'patients', sample_percent: 10 }],
          seed_ref: 'seed-1',
          virtual_foreign_keys: [
            {
              name: 'vfk_shared_name',
              child_schema: 'dbo',
              child_table: 'claims',
              child_columns: ['patient_id'],
              parent_schema: 'dbo',
              parent_table: 'patients',
              parent_columns: ['id'],
            },
          ],
        },
      }),
    );
    expect(crossArrayDup.ok).toBe(false);
    if (!crossArrayDup.ok) {
      expect(crossArrayDup.error).toContain('duplicate virtual foreign key name "vfk_shared_name"');
    }

    const malformedTopLevel = parsePolicyImportJson(
      JSON.stringify({
        tables: baseTables,
        virtual_foreign_keys: 'not-an-array',
      }),
    );
    expect(malformedTopLevel.ok).toBe(false);
    if (!malformedTopLevel.ok) {
      expect(malformedTopLevel.error).toContain('virtual_foreign_keys must be an array');
    }
  });

  it('validates action, key_name, and nested transform_params across all leaf rule branches', () => {
    const buildPolicy = (action: string, transformParams: Record<string, unknown>) =>
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Records',
            columns: [
              {
                column: 'payload',
                action,
                classification: 'phi.direct',
                transform_params: transformParams,
              },
            ],
            rows: [],
          },
        ],
      });

    const cases: Array<{
      name: string;
      action: string;
      contextSuffix: string;
      expectedActionError: string;
      wrapLeaf: (leaf: Record<string, unknown>) => Record<string, unknown>;
      extractLeaf: (params: Record<string, unknown>) => Record<string, unknown> | undefined;
      baseFields?: Record<string, unknown>;
    }> = [
      {
        name: 'path_rules',
        action: 'json_mask',
        contextSuffix: '.path_rules[0]',
        expectedActionError: 'expected a supported composite leaf action.',
        wrapLeaf: (leaf) => ({ path_rules: [{ path: '$.ssn', ...leaf }] }),
        extractLeaf: (params) => (params.path_rules as Array<Record<string, unknown>>)?.[0],
        baseFields: { path: '$.ssn' },
      },
      {
        name: 'element_rule',
        action: 'array_map',
        contextSuffix: '.element_rule',
        expectedActionError: 'expected a supported single-pass element action.',
        wrapLeaf: (leaf) => ({ element_rule: leaf }),
        extractLeaf: (params) => params.element_rule as Record<string, unknown> | undefined,
      },
      {
        name: 'index_rules',
        action: 'csv_mask',
        contextSuffix: '.index_rules[0]',
        expectedActionError: 'expected a supported composite leaf action.',
        wrapLeaf: (leaf) => ({ index_rules: [{ index: 0, ...leaf }] }),
        extractLeaf: (params) => (params.index_rules as Array<Record<string, unknown>>)?.[0],
        baseFields: { index: 0 },
      },
      {
        name: 'default_rule',
        action: 'csv_mask',
        contextSuffix: '.default_rule',
        expectedActionError: 'expected a supported composite leaf action.',
        wrapLeaf: (leaf) => ({ default_rule: leaf }),
        extractLeaf: (params) => params.default_rule as Record<string, unknown> | undefined,
      },
      {
        name: 'regex_rules.groups',
        action: 'regex_mask',
        contextSuffix: '.regex_rules[0].groups[0]',
        expectedActionError: 'expected a supported composite leaf action.',
        wrapLeaf: (leaf) => ({ regex_rules: [{ pattern: '(\\d+)', groups: [leaf] }] }),
        extractLeaf: (params) =>
          (params.regex_rules as Array<{ groups: Array<Record<string, unknown>> }>)?.[0]
            ?.groups?.[0],
      },
    ];

    for (const tc of cases) {
      const invalidActionRes = parsePolicyImportJson(
        buildPolicy(tc.action, tc.wrapLeaf({ action: 'geo' })),
      );
      expect(invalidActionRes.ok, `${tc.name} should reject unsupported action`).toBe(false);
      if (!invalidActionRes.ok) {
        expect(invalidActionRes.error).toContain(`${tc.contextSuffix}.action "geo"`);
        expect(invalidActionRes.error).toContain(tc.expectedActionError);
      }

      const invalidKeyNameRes = parsePolicyImportJson(
        buildPolicy(tc.action, tc.wrapLeaf({ action: 'tokenize', key_name: 42 })),
      );
      expect(invalidKeyNameRes.ok, `${tc.name} should reject non-string key_name`).toBe(false);
      if (!invalidKeyNameRes.ok) {
        expect(invalidKeyNameRes.error).toContain(
          `${tc.contextSuffix}.key_name: expected a string or null.`,
        );
      }

      const invalidNestedParamsRes = parsePolicyImportJson(
        buildPolicy(
          tc.action,
          tc.wrapLeaf({ action: 'redact', transform_params: { keep_last: -1 } }),
        ),
      );
      expect(
        invalidNestedParamsRes.ok,
        `${tc.name} should propagate invalid nested transform_params`,
      ).toBe(false);
      if (!invalidNestedParamsRes.ok) {
        expect(invalidNestedParamsRes.error).toContain('keep_last');
        expect(invalidNestedParamsRes.error).toContain(tc.contextSuffix);
      }

      const validWithNestedRes = parsePolicyImportJson(
        buildPolicy(
          tc.action,
          tc.wrapLeaf({
            action: 'tokenize',
            key_name: 'leaf-key',
            transform_params: { format_preserving: true },
          }),
        ),
      );
      expect(validWithNestedRes.ok, `${tc.name} should accept valid leaf rule`).toBe(true);
      if (validWithNestedRes.ok) {
        const parsedParams = validWithNestedRes.definition.tables[0]?.columns[0]
          ?.transform_params as Record<string, unknown>;
        expect(tc.extractLeaf(parsedParams)).toEqual({
          ...(tc.baseFields ?? {}),
          action: 'tokenize',
          key_name: 'leaf-key',
          transform_params: { format_preserving: true },
        });
      }

      const validNullOptionalsRes = parsePolicyImportJson(
        buildPolicy(
          tc.action,
          tc.wrapLeaf({
            action: 'redact',
            key_name: null,
            transform_params: null,
          }),
        ),
      );
      expect(validNullOptionalsRes.ok, `${tc.name} should omit null optional fields`).toBe(true);
      if (validNullOptionalsRes.ok) {
        const parsedParams = validNullOptionalsRes.definition.tables[0]?.columns[0]
          ?.transform_params as Record<string, unknown>;
        expect(tc.extractLeaf(parsedParams)).toEqual({
          ...(tc.baseFields ?? {}),
          action: 'redact',
        });
      }
    }

    // Preserve existing behavior: index_rules and default_rule do not reject unknown keys.
    const csvExtraKeysRes = parsePolicyImportJson(
      buildPolicy('csv_mask', {
        index_rules: [{ index: 0, action: 'redact', extra_note: 'ignored' }],
        default_rule: { action: 'keep', extra_note: 'ignored' },
      }),
    );
    expect(csvExtraKeysRes.ok).toBe(true);
  });
});
