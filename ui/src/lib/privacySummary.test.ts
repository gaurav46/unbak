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

  it('projects PolicyDefinition to privacy- and FK-propagation-relevant fields', () => {
    const fullDef: PolicyDefinition = {
      virtual_foreign_keys: [
        {
          name: 'vfk_claims_patient',
          child_schema: 'dbo',
          child_table: 'Claims',
          child_columns: ['patient_id'],
          parent_schema: 'dbo',
          parent_table: 'Patients',
          parent_columns: ['id'],
        },
      ],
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
              fk_override: true,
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
      virtual_foreign_keys: fullDef.virtual_foreign_keys,
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          mode: 'de_identify',
          columns: [
            {
              column: 'mrn',
              action: 'tokenize',
              classification: 'phi.direct',
              key_name: 'patient-key',
              transform_params: { kind: 'mrn' },
              fk_override: true,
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
    expect('preset_id' in projected.tables[0]!.columns[0]!).toBe(false);
  });

  it('defaults omitted table.mode to de_identify and changes request hash when mode toggles', () => {
    const baseDef: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'AuditLogs',
          columns: [{ column: 'actor_email', action: 'keep', classification: 'pii' }],
        },
      ],
    };

    const projectedDefault = projectPolicyDefinitionForPrivacySummary(baseDef);
    expect(projectedDefault.tables[0]?.mode).toBe('de_identify');

    const projectedTruncate = projectPolicyDefinitionForPrivacySummary({
      tables: [{ ...baseDef.tables[0]!, mode: 'truncate' }],
    });
    expect(projectedTruncate.tables[0]?.mode).toBe('truncate');

    const projectedPreserve = projectPolicyDefinitionForPrivacySummary({
      tables: [{ ...baseDef.tables[0]!, mode: 'preserve_destination' }],
    });
    expect(projectedPreserve.tables[0]?.mode).toBe('preserve_destination');

    const snapshotId = '00000000-0000-4000-8000-000000000002';
    const hashDeIdentify = hashPolicyPrivacySummaryRequest({
      snapshot_id: snapshotId,
      definition: projectedDefault,
    });
    const hashTruncate = hashPolicyPrivacySummaryRequest({
      snapshot_id: snapshotId,
      definition: projectedTruncate,
    });
    const hashPreserve = hashPolicyPrivacySummaryRequest({
      snapshot_id: snapshotId,
      definition: projectedPreserve,
    });

    expect(hashDeIdentify).not.toBe(hashTruncate);
    expect(hashDeIdentify).not.toBe(hashPreserve);
    expect(hashTruncate).not.toBe(hashPreserve);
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
