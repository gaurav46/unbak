import { describe, expect, it, vi } from 'vitest';
import type { PolicySubsettingConfig, PolicySubsetEstimateRequest } from '../api/types';
import {
  hashPolicySubsetEstimateRequest,
  projectPolicyDefinitionForSubsetEstimate,
} from './subsetEstimate';
import type { SubsetTableSummary } from './subsetGraph';

describe('subsetEstimate helpers', () => {
  it('projects tables and subsetting config to the minimal PolicyDefinition', () => {
    const tables: SubsetTableSummary[] = [
      { schema_name: 'dbo', table_name: 'Patients', mode: 'de_identify' },
      { schema_name: 'dbo', table_name: 'AuditLog', mode: 'truncate' },
      { schema_name: 'dbo', table_name: 'Encounters' },
    ];
    const subsetting: PolicySubsettingConfig = {
      targets: [
        {
          target_schema: 'dbo',
          target_table: 'Patients',
          sample_percent: 10,
          root_predicate: 'active = 1',
        },
      ],
      seed_ref: 'seed-1',
      lookup_mode: 'full',
    };

    const projected = projectPolicyDefinitionForSubsetEstimate(tables, subsetting);
    expect(projected).toEqual({
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          mode: 'de_identify',
          columns: [],
          rows: [],
        },
        {
          schema_name: 'dbo',
          table_name: 'AuditLog',
          mode: 'truncate',
          columns: [],
          rows: [],
        },
        {
          schema_name: 'dbo',
          table_name: 'Encounters',
          mode: 'de_identify',
          columns: [],
          rows: [],
        },
      ],
      subsetting,
    });
  });

  it('normalizes omitted subsetting config to null', () => {
    const tables: SubsetTableSummary[] = [{ schema_name: 'dbo', table_name: 'Patients' }];

    expect(projectPolicyDefinitionForSubsetEstimate(tables, undefined).subsetting).toBeNull();
    expect(projectPolicyDefinitionForSubsetEstimate(tables, null).subsetting).toBeNull();
  });

  it('includes policy-level virtual_foreign_keys when provided and omits when empty', () => {
    const tables: SubsetTableSummary[] = [
      { schema_name: 'dbo', table_name: 'Patients', mode: 'de_identify' },
      { schema_name: 'dbo', table_name: 'Encounters', mode: 'de_identify' },
    ];
    const policyVfks = [
      {
        name: 'vfk_encounters_patients',
        child_schema: 'dbo',
        child_table: 'Encounters',
        child_columns: ['patient_id'],
        parent_schema: 'dbo',
        parent_table: 'Patients',
        parent_columns: ['patient_id'],
      },
    ];

    const withVfks = projectPolicyDefinitionForSubsetEstimate(tables, null, policyVfks);
    expect(withVfks.virtual_foreign_keys).toEqual(policyVfks);

    const withEmpty = projectPolicyDefinitionForSubsetEstimate(tables, null, []);
    expect('virtual_foreign_keys' in withEmpty).toBe(false);
  });

  it('produces a deterministic 32-char hex hash without invoking JSON.stringify', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const reqA: PolicySubsetEstimateRequest = {
        snapshot_id: '00000000-0000-4000-8000-000000000002',
        definition: {
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              mode: 'de_identify',
              columns: [],
              rows: [],
            },
          ],
          subsetting: {
            targets: [
              {
                target_schema: 'dbo',
                target_table: 'Patients',
                sample_percent: 10,
                root_predicate: null,
              },
            ],
            seed_ref: 'seed-1',
            lookup_mode: 'full',
          },
        },
      };
      const reqAKeyOrder: PolicySubsetEstimateRequest = {
        definition: {
          subsetting: {
            lookup_mode: 'full',
            seed_ref: 'seed-1',
            targets: [
              {
                root_predicate: null,
                sample_percent: 10,
                target_table: 'Patients',
                target_schema: 'dbo',
              },
            ],
          },
          tables: [
            {
              rows: [],
              columns: [],
              mode: 'de_identify',
              table_name: 'Patients',
              schema_name: 'dbo',
            },
          ],
        },
        snapshot_id: '00000000-0000-4000-8000-000000000002',
      };
      const reqB: PolicySubsetEstimateRequest = {
        ...reqA,
        definition: {
          tables: reqA.definition!.tables,
          subsetting: {
            ...reqA.definition!.subsetting!,
            targets: [
              {
                target_schema: 'dbo',
                target_table: 'Patients',
                sample_percent: 25,
                root_predicate: null,
              },
            ],
          },
        },
      };

      const hashA1 = hashPolicySubsetEstimateRequest(reqA);
      const hashA2 = hashPolicySubsetEstimateRequest(reqAKeyOrder);
      const hashB = hashPolicySubsetEstimateRequest(reqB);

      expect(hashA1).toMatch(/^[0-9a-f]{32}$/);
      expect(hashA1).toBe(hashA2);
      expect(hashA1).not.toBe(hashB);
      expect(stringifySpy).not.toHaveBeenCalled();
    } finally {
      stringifySpy.mockRestore();
    }
  });
});
