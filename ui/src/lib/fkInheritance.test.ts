import { describe, expect, it } from 'vitest';
import type { CatalogTable, PolicyDefinition } from '../api/types';
import {
  buildCatalogKeyRoleMap,
  buildFkInheritanceMap,
  fkColumnKey,
  resolvePolicyFkInheritance,
  summarizeFkInheritance,
} from './fkInheritance';

const catalogTables: CatalogTable[] = [
  {
    id: 'tbl-patients',
    schema_name: 'dbo',
    table_name: 'patients',
    primary_key: ['patient_id'],
    columns: [
      {
        id: 'col-p-id',
        name: 'patient_id',
        ordinal: 0,
        native_type: 'bigint',
        logical_type: 'Int64',
        nullable: false,
        is_primary_key: true,
      },
    ],
    foreign_keys: [],
  },
  {
    id: 'tbl-encounters',
    schema_name: 'dbo',
    table_name: 'encounters',
    primary_key: ['encounter_id'],
    columns: [
      {
        id: 'col-e-id',
        name: 'encounter_id',
        ordinal: 0,
        native_type: 'bigint',
        logical_type: 'Int64',
        nullable: false,
        is_primary_key: true,
      },
      {
        id: 'col-e-pid',
        name: 'patient_id',
        ordinal: 1,
        native_type: 'bigint',
        logical_type: 'Int64',
        nullable: false,
        is_primary_key: false,
      },
      {
        id: 'col-e-bpid',
        name: 'billing_patient_id',
        ordinal: 2,
        native_type: 'bigint',
        logical_type: 'Int64',
        nullable: true,
        is_primary_key: false,
      },
    ],
    foreign_keys: [
      {
        constraint_name: 'fk_encounters_patient',
        columns: ['patient_id'],
        referenced_schema: 'dbo',
        referenced_table: 'patients',
        referenced_columns: ['patient_id'],
      },
    ],
  },
  {
    id: 'tbl-claims',
    schema_name: 'dbo',
    table_name: 'claims',
    primary_key: ['claim_id'],
    columns: [
      {
        id: 'col-c-id',
        name: 'claim_id',
        ordinal: 0,
        native_type: 'bigint',
        logical_type: 'Int64',
        nullable: false,
        is_primary_key: true,
      },
      {
        id: 'col-c-eid',
        name: 'encounter_id',
        ordinal: 1,
        native_type: 'bigint',
        logical_type: 'Int64',
        nullable: false,
        is_primary_key: false,
      },
      {
        id: 'col-c-pid',
        name: 'patient_id',
        ordinal: 2,
        native_type: 'bigint',
        logical_type: 'Int64',
        nullable: false,
        is_primary_key: false,
      },
    ],
    foreign_keys: [
      {
        constraint_name: 'fk_claims_encounter_patient',
        columns: ['patient_id'],
        referenced_schema: 'dbo',
        referenced_table: 'encounters',
        referenced_columns: ['patient_id'],
      },
    ],
  },
];

describe('fkInheritance helpers', () => {
  it('propagates deterministic PK generators across multi-hop physical and policy-level virtual FKs', () => {
    const def: PolicyDefinition = {
      virtual_foreign_keys: [
        {
          name: 'vfk_encounters_billing_patient',
          child_schema: 'dbo',
          child_table: 'encounters',
          child_columns: ['billing_patient_id'],
          parent_schema: 'dbo',
          parent_table: 'patients',
          parent_columns: ['patient_id'],
        },
      ],
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'patients',
          mode: 'de_identify',
          columns: [
            {
              column: 'patient_id',
              action: 'tokenize',
              classification: 'phi.direct',
              key_name: 'patient-key',
            },
          ],
        },
        {
          schema_name: 'dbo',
          table_name: 'encounters',
          mode: 'de_identify',
          columns: [
            { column: 'encounter_id', action: 'keep' },
            { column: 'patient_id', action: 'keep' },
            { column: 'billing_patient_id', action: 'null', fk_override: true },
          ],
        },
        {
          schema_name: 'dbo',
          table_name: 'claims',
          mode: 'de_identify',
          columns: [
            { column: 'claim_id', action: 'keep' },
            { column: 'patient_id', action: 'keep' },
          ],
        },
      ],
    };

    const map = resolvePolicyFkInheritance(def, catalogTables);
    const encPid = map.get(fkColumnKey('dbo.encounters', 'patient_id'));
    expect(encPid).toMatchObject({
      status: 'inherited',
      source_table_ref: 'dbo.patients',
      source_column: 'patient_id',
      inherited_action: 'tokenize',
      inherited_key_name: 'patient-key',
      is_virtual: false,
      constraint_name: 'fk_encounters_patient',
    });

    // Multi-hop propagation: patients.patient_id -> encounters.patient_id -> claims.patient_id
    const claimsPid = map.get(fkColumnKey('dbo.claims', 'patient_id'));
    expect(claimsPid).toMatchObject({
      status: 'inherited',
      source_table_ref: 'dbo.patients',
      source_column: 'patient_id',
      inherited_action: 'tokenize',
      inherited_key_name: 'patient-key',
    });

    // Policy-level virtual FK with fk_override=true -> overridden
    const billingPid = map.get(fkColumnKey('dbo.encounters', 'billing_patient_id'));
    expect(billingPid).toMatchObject({
      status: 'overridden',
      source_table_ref: 'dbo.patients',
      source_column: 'patient_id',
      is_virtual: true,
      constraint_name: 'vfk_encounters_billing_patient',
    });

    const stats = summarizeFkInheritance(map, 1);
    expect(stats).toEqual({
      inheritedCount: 2,
      overriddenCount: 1,
      conflictCount: 0,
      totalFkCount: 3,
      virtualFkCount: 1,
    });

    const roles = buildCatalogKeyRoleMap(catalogTables, def);
    expect(roles.get(fkColumnKey('dbo.patients', 'patient_id'))?.isPrimaryKey).toBe(true);
    expect(roles.get(fkColumnKey('dbo.encounters', 'patient_id'))?.isPhysicalFk).toBe(true);
    expect(roles.get(fkColumnKey('dbo.encounters', 'billing_patient_id'))?.isVirtualFk).toBe(true);
  });

  it('flags unflagged conflicting child rules as conflict and skips truncate/drop targets', () => {
    const def: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'patients',
          mode: 'de_identify',
          columns: [{ column: 'patient_id', action: 'tokenize', key_name: 'patient-key' }],
        },
        {
          schema_name: 'dbo',
          table_name: 'encounters',
          mode: 'de_identify',
          columns: [{ column: 'patient_id', action: 'null' }],
        },
        {
          schema_name: 'dbo',
          table_name: 'claims',
          mode: 'truncate',
          columns: [{ column: 'patient_id', action: 'keep' }],
        },
      ],
    };

    const map = resolvePolicyFkInheritance(def, catalogTables);
    expect(map.get(fkColumnKey('dbo.encounters', 'patient_id'))?.status).toBe('conflict');
    expect(map.get(fkColumnKey('dbo.claims', 'patient_id'))).toBeUndefined();
  });

  it('guards partial privacy summaries omitting columns and requires key_name for character_scramble propagation', () => {
    expect(buildFkInheritanceMap({} as never).size).toBe(0);

    const def: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'patients',
          mode: 'de_identify',
          columns: [
            {
              column: 'patient_id',
              action: 'character_scramble',
              transform_params: { consistent: true },
            },
          ],
        },
        {
          schema_name: 'dbo',
          table_name: 'encounters',
          mode: 'de_identify',
          columns: [{ column: 'patient_id', action: 'keep' }],
        },
      ],
    };
    const map = resolvePolicyFkInheritance(def, catalogTables);
    expect(map.get(fkColumnKey('dbo.encounters', 'patient_id'))).toBeUndefined();
  });
});
