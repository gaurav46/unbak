import { describe, expect, it, vi } from 'vitest';
import type { PolicyDefinition, PolicyPrivacySummaryRequest } from '../api/types';
import {
  formatPrivacySummaryVersionLabel,
  hashPolicyPrivacySummaryRequest,
  projectPolicyDefinitionForPrivacySummary,
} from './privacySummary';

describe('privacySummary helpers', () => {
  it('normalizes version labels for saved versions, drafts, and brand-new unversioned policies', () => {
    expect(formatPrivacySummaryVersionLabel(3, false)).toBe('v3');
    expect(formatPrivacySummaryVersionLabel(3, true)).toBe('v3-draft');
    expect(formatPrivacySummaryVersionLabel(0, true)).toBe('draft');
    expect(formatPrivacySummaryVersionLabel(0, false)).toBe('unversioned');
  });

  it('projects PolicyDefinition to only privacy-relevant fields', () => {
    const fullDef: PolicyDefinition = {
      subsetting: {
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
      },
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          mode: 'de_identify',
          entity_type: 'patient',
          entity_key_column: 'patient_id',
          rows: [{ exclude_when: 'is_test = 1' }],
          columns: [
            {
              column: 'mrn',
              action: 'tokenize',
              classification: 'phi.direct',
              entity_type: 'patient',
              key_name: 'patient-key',
              preset_id: '00000000-0000-4000-8000-000000000001',
              transform_params: { kind: 'mrn' },
            },
            {
              column: 'id',
              action: 'keep',
            },
          ],
        },
      ],
    };

    const projected = projectPolicyDefinitionForPrivacySummary(fullDef);
    expect(projected).toEqual({
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          columns: [
            {
              column: 'mrn',
              action: 'tokenize',
              classification: 'phi.direct',
            },
            {
              column: 'id',
              action: 'keep',
              classification: null,
            },
          ],
        },
      ],
    });
    expect('subsetting' in projected).toBe(false);
    expect('rows' in projected.tables[0]!).toBe(false);
    expect('entity_type' in projected.tables[0]!).toBe(false);
    expect('key_name' in projected.tables[0]!.columns[0]!).toBe(false);
    expect('transform_params' in projected.tables[0]!.columns[0]!).toBe(false);
    expect('preset_id' in projected.tables[0]!.columns[0]!).toBe(false);
  });

  it('produces a deterministic 32-char hex hash without invoking JSON.stringify', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const reqA: PolicyPrivacySummaryRequest = {
        snapshot_id: '00000000-0000-4000-8000-000000000002',
        definition: {
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              columns: [{ column: 'email', action: 'keep', classification: 'pii' }],
            },
          ],
        },
      };
      const reqAKeyOrder: PolicyPrivacySummaryRequest = {
        definition: {
          tables: [
            {
              table_name: 'Patients',
              schema_name: 'dbo',
              columns: [{ classification: 'pii', action: 'keep', column: 'email' }],
            },
          ],
        },
        snapshot_id: '00000000-0000-4000-8000-000000000002',
      };
      const reqB: PolicyPrivacySummaryRequest = {
        ...reqA,
        definition: {
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              columns: [{ column: 'email', action: 'fake', classification: 'pii' }],
            },
          ],
        },
      };

      const hashA1 = hashPolicyPrivacySummaryRequest(reqA);
      const hashA2 = hashPolicyPrivacySummaryRequest(reqAKeyOrder);
      const hashB = hashPolicyPrivacySummaryRequest(reqB);

      expect(hashA1).toMatch(/^[0-9a-f]{32}$/);
      expect(hashA1).toBe(hashA2);
      expect(hashA1).not.toBe(hashB);
      expect(stringifySpy).not.toHaveBeenCalled();
    } finally {
      stringifySpy.mockRestore();
    }
  });
});
