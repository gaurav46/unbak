import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type {
  CatalogTable,
  ColumnAction,
  PolicyDefinition,
  TableMode,
  TransformParams,
} from '../api/types';
import {
  buildCatalogKeyRoleMap,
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

  it('terminates in linear time on unbroken cycles and self-referential foreign keys', () => {
    const cycleCatalog: CatalogTable[] = [
      {
        id: 'tbl-a',
        schema_name: 'dbo',
        table_name: 'cycle_a',
        primary_key: ['id'],
        columns: [
          {
            id: 'col-a-id',
            name: 'id',
            ordinal: 0,
            native_type: 'bigint',
            logical_type: 'Int64',
            nullable: false,
            is_primary_key: true,
          },
        ],
        foreign_keys: [
          {
            constraint_name: 'fk_a_c',
            columns: ['id'],
            referenced_schema: 'dbo',
            referenced_table: 'cycle_c',
            referenced_columns: ['id'],
          },
          {
            constraint_name: 'fk_a_self',
            columns: ['id'],
            referenced_schema: 'dbo',
            referenced_table: 'cycle_a',
            referenced_columns: ['id'],
          },
        ],
      },
      {
        id: 'tbl-b',
        schema_name: 'dbo',
        table_name: 'cycle_b',
        primary_key: ['id'],
        columns: [
          {
            id: 'col-b-id',
            name: 'id',
            ordinal: 0,
            native_type: 'bigint',
            logical_type: 'Int64',
            nullable: false,
            is_primary_key: true,
          },
        ],
        foreign_keys: [
          {
            constraint_name: 'fk_b_a',
            columns: ['id'],
            referenced_schema: 'dbo',
            referenced_table: 'cycle_a',
            referenced_columns: ['id'],
          },
        ],
      },
      {
        id: 'tbl-c',
        schema_name: 'dbo',
        table_name: 'cycle_c',
        primary_key: ['id'],
        columns: [
          {
            id: 'col-c-id',
            name: 'id',
            ordinal: 0,
            native_type: 'bigint',
            logical_type: 'Int64',
            nullable: false,
            is_primary_key: true,
          },
        ],
        foreign_keys: [
          {
            constraint_name: 'fk_c_b',
            columns: ['id'],
            referenced_schema: 'dbo',
            referenced_table: 'cycle_b',
            referenced_columns: ['id'],
          },
        ],
      },
    ];

    const def: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'cycle_a',
          mode: 'de_identify',
          columns: [{ column: 'id', action: 'tokenize', key_name: 'cycle_key' }],
        },
        {
          schema_name: 'dbo',
          table_name: 'cycle_b',
          mode: 'de_identify',
          columns: [{ column: 'id', action: 'keep' }],
        },
        {
          schema_name: 'dbo',
          table_name: 'cycle_c',
          mode: 'de_identify',
          columns: [{ column: 'id', action: 'keep' }],
        },
      ],
    };

    const map = resolvePolicyFkInheritance(def, cycleCatalog);
    for (const tableRef of ['dbo.cycle_a', 'dbo.cycle_b', 'dbo.cycle_c']) {
      expect(map.get(fkColumnKey(tableRef, 'id'))).toMatchObject({
        status: 'inherited',
        source_table_ref: 'dbo.cycle_a',
        source_column: 'id',
        inherited_action: 'tokenize',
        inherited_key_name: 'cycle_key',
      });
    }
  });

  it('detects diamond conflicts with deterministic first-parent attribution', () => {
    const diamondCatalog: CatalogTable[] = [
      {
        id: 'tbl-p1',
        schema_name: 'dbo',
        table_name: 'alpha_parent',
        primary_key: ['id'],
        columns: [
          {
            id: 'col-p1',
            name: 'id',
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
        id: 'tbl-p2',
        schema_name: 'dbo',
        table_name: 'beta_parent',
        primary_key: ['id'],
        columns: [
          {
            id: 'col-p2',
            name: 'id',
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
        id: 'tbl-child',
        schema_name: 'dbo',
        table_name: 'child',
        primary_key: ['id'],
        columns: [
          {
            id: 'col-c',
            name: 'shared_id',
            ordinal: 0,
            native_type: 'bigint',
            logical_type: 'Int64',
            nullable: false,
            is_primary_key: false,
          },
        ],
        foreign_keys: [
          {
            constraint_name: 'fk_p1',
            columns: ['shared_id'],
            referenced_schema: 'dbo',
            referenced_table: 'alpha_parent',
            referenced_columns: ['id'],
          },
          {
            constraint_name: 'fk_p2',
            columns: ['shared_id'],
            referenced_schema: 'dbo',
            referenced_table: 'beta_parent',
            referenced_columns: ['id'],
          },
        ],
      },
    ];

    // Supply beta_parent before alpha_parent in tables to verify deterministic sorted seeding.
    const def: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'beta_parent',
          mode: 'de_identify',
          columns: [{ column: 'id', action: 'tokenize', key_name: 'key_beta' }],
        },
        {
          schema_name: 'dbo',
          table_name: 'alpha_parent',
          mode: 'de_identify',
          columns: [{ column: 'id', action: 'tokenize', key_name: 'key_alpha' }],
        },
        {
          schema_name: 'dbo',
          table_name: 'child',
          mode: 'de_identify',
          columns: [{ column: 'shared_id', action: 'keep' }],
        },
      ],
    };

    const map = resolvePolicyFkInheritance(def, diamondCatalog);
    const outcome = map.get(fkColumnKey('dbo.child', 'shared_id'));
    expect(outcome).toMatchObject({
      status: 'conflict',
      source_table_ref: 'dbo.alpha_parent',
      source_column: 'id',
      inherited_action: 'tokenize',
      inherited_key_name: 'key_alpha',
    });
    expect(outcome?.conflict_reason).toContain('dbo.alpha_parent.id');
    expect(outcome?.conflict_reason).toContain('dbo.beta_parent.id');
  });

  it('compares transform parameters structurally without calling JSON.stringify', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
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
                key_name: 'scramble-key',
                transform_params: { consistent: true, preserve_case: true },
              },
            ],
          },
          {
            schema_name: 'dbo',
            table_name: 'encounters',
            mode: 'de_identify',
            columns: [
              {
                column: 'patient_id',
                action: 'character_scramble',
                key_name: 'scramble-key',
                // Reversed property order relative to parent should still match.
                transform_params: { preserve_case: true, consistent: true },
              },
            ],
          },
          {
            schema_name: 'dbo',
            table_name: 'claims',
            mode: 'de_identify',
            columns: [
              {
                column: 'patient_id',
                action: 'character_scramble',
                key_name: 'scramble-key',
                // Different preserve_case must conflict.
                transform_params: { consistent: true, preserve_case: false },
              },
            ],
          },
        ],
      };

      const map = resolvePolicyFkInheritance(def, catalogTables);
      expect(stringifySpy).not.toHaveBeenCalled();
      expect(map.get(fkColumnKey('dbo.encounters', 'patient_id'))).toMatchObject({
        status: 'inherited',
        source_table_ref: 'dbo.patients',
        source_column: 'patient_id',
        inherited_action: 'character_scramble',
        inherited_key_name: 'scramble-key',
      });
      expect(map.get(fkColumnKey('dbo.claims', 'patient_id'))?.status).toBe('conflict');
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it('propagates character_substitution across FKs and detects preserve_case conflicts', () => {
    const def: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'patients',
          mode: 'de_identify',
          columns: [
            {
              column: 'patient_id',
              action: 'character_substitution',
              key_name: 'customer-id-key',
              transform_params: { preserve_case: true },
            },
          ],
        },
        {
          schema_name: 'dbo',
          table_name: 'encounters',
          mode: 'de_identify',
          columns: [
            {
              column: 'patient_id',
              action: 'keep',
            },
          ],
        },
        {
          schema_name: 'dbo',
          table_name: 'claims',
          mode: 'de_identify',
          columns: [
            {
              column: 'patient_id',
              action: 'character_substitution',
              key_name: 'customer-id-key',
              transform_params: { preserve_case: false },
            },
          ],
        },
      ],
    };

    const map = resolvePolicyFkInheritance(def, catalogTables);
    expect(map.get(fkColumnKey('dbo.encounters', 'patient_id'))).toMatchObject({
      status: 'inherited',
      source_table_ref: 'dbo.patients',
      source_column: 'patient_id',
      inherited_action: 'character_substitution',
      inherited_key_name: 'customer-id-key',
    });
    expect(map.get(fkColumnKey('dbo.claims', 'patient_id'))?.status).toBe('conflict');
  });

  it('scales linearly on a 300-table reverse-ordered foreign-key chain', () => {
    const depth = 300;
    const chainCatalog: CatalogTable[] = [];
    const policyTables: PolicyDefinition['tables'] = [];

    for (let i = 0; i < depth; i += 1) {
      const name = `chain_${String(i).padStart(3, '0')}`;
      policyTables.push({
        schema_name: 'dbo',
        table_name: name,
        mode: 'de_identify',
        columns: [
          i === 0
            ? {
                column: 'id',
                action: 'tokenize',
                key_name: 'root_key',
                transform_params: { format_preserving: true },
              }
            : { column: 'id', action: 'keep' },
        ],
      });
    }

    // Emit catalog tables in reverse order so edges appear worst-case reversed.
    for (let i = depth - 1; i >= 0; i -= 1) {
      const name = `chain_${String(i).padStart(3, '0')}`;
      const parentName = `chain_${String(i - 1).padStart(3, '0')}`;
      chainCatalog.push({
        id: `tbl-${i}`,
        schema_name: 'dbo',
        table_name: name,
        primary_key: ['id'],
        columns: [
          {
            id: `col-${i}`,
            name: 'id',
            ordinal: 0,
            native_type: 'bigint',
            logical_type: 'Int64',
            nullable: false,
            is_primary_key: true,
          },
        ],
        foreign_keys:
          i === 0
            ? []
            : [
                {
                  constraint_name: `fk_${name}`,
                  columns: ['id'],
                  referenced_schema: 'dbo',
                  referenced_table: parentName,
                  referenced_columns: ['id'],
                },
              ],
      });
    }

    const startMs = performance.now();
    const map = resolvePolicyFkInheritance({ tables: policyTables }, chainCatalog);
    const elapsedMs = performance.now() - startMs;

    expect(map.size).toBe(depth - 1);
    const tail = map.get(fkColumnKey(`dbo.chain_${String(depth - 1).padStart(3, '0')}`, 'id'));
    expect(tail).toMatchObject({
      status: 'inherited',
      source_table_ref: 'dbo.chain_000',
      source_column: 'id',
      inherited_action: 'tokenize',
      inherited_key_name: 'root_key',
    });
    // Linear worklist propagation over 300 tables finishes in a few milliseconds.
    expect(elapsedMs).toBeLessThan(250);
  });

  it('matches Rust propagate_fk_diagnostics across the shared parity fixture', () => {
    interface FixtureColumn {
      name: string;
      action: ColumnAction;
      key_name?: string;
      transform_params?: TransformParams;
      fk_override?: boolean;
    }
    interface FixtureTable {
      schema: string;
      table: string;
      mode: TableMode;
      columns: FixtureColumn[];
    }
    interface FixturePhysicalFk {
      child_schema: string;
      child_table: string;
      constraint_name: string;
      columns: string[];
      parent_schema: string;
      parent_table: string;
      parent_columns: string[];
    }
    interface FixtureVirtualFk {
      name: string;
      child_schema: string;
      child_table: string;
      child_columns: string[];
      parent_schema: string;
      parent_table: string;
      parent_columns: string[];
    }
    interface FixtureCycleBreakEdge {
      from_schema: string;
      from_table: string;
      constraint_name: string;
    }
    interface ExpectedOutcome {
      status: 'inherited' | 'overridden' | 'conflict';
      source_table_ref: string;
      source_column: string;
      constraint_name: string;
      is_virtual: boolean;
      action: ColumnAction;
      key_name: string | null;
      format_preserving?: boolean;
      preserve_case?: boolean;
    }
    interface ParityScenario {
      name: string;
      tables: FixtureTable[];
      physical_fks: FixturePhysicalFk[];
      virtual_fks: FixtureVirtualFk[];
      cycle_break_edges: FixtureCycleBreakEdge[];
      expected: Record<string, ExpectedOutcome>;
    }
    interface ParityFixtureFile {
      scenarios: ParityScenario[];
    }

    const here = dirname(fileURLToPath(import.meta.url));
    const fixturePath = resolve(here, '../../../testdata/fk_propagation_parity.json');
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as ParityFixtureFile;

    for (const scenario of fixture.scenarios) {
      const fksByChild = new Map<string, CatalogTable['foreign_keys']>();
      for (const fk of scenario.physical_fks) {
        const childRef = `${fk.child_schema}.${fk.child_table}`;
        const list = fksByChild.get(childRef) ?? [];
        list.push({
          constraint_name: fk.constraint_name,
          columns: fk.columns,
          referenced_schema: fk.parent_schema,
          referenced_table: fk.parent_table,
          referenced_columns: fk.parent_columns,
        });
        fksByChild.set(childRef, list);
      }

      const scenarioCatalog: CatalogTable[] = scenario.tables.map((t, tIdx) => {
        const ref = `${t.schema}.${t.table}`;
        return {
          id: `tbl-${scenario.name}-${tIdx}`,
          schema_name: t.schema,
          table_name: t.table,
          primary_key: [],
          columns: t.columns.map((c, cIdx) => ({
            id: `col-${tIdx}-${cIdx}`,
            name: c.name,
            ordinal: cIdx,
            native_type: 'varchar(64)',
            logical_type: 'Utf8',
            nullable: false,
            is_primary_key: false,
          })),
          foreign_keys: fksByChild.get(ref) ?? [],
        };
      });

      const def: PolicyDefinition = {
        tables: scenario.tables.map((t) => ({
          schema_name: t.schema,
          table_name: t.table,
          mode: t.mode,
          columns: t.columns.map((c) => ({
            column: c.name,
            action: c.action,
            key_name: c.key_name ?? null,
            transform_params: c.transform_params ?? null,
            fk_override: c.fk_override ?? false,
          })),
        })),
        virtual_foreign_keys: scenario.virtual_fks,
        subsetting:
          scenario.cycle_break_edges.length > 0
            ? {
                seed_ref: 'parity',
                targets: [],
                cycle_break_edges: scenario.cycle_break_edges,
              }
            : null,
      };

      const actualMap = resolvePolicyFkInheritance(def, scenarioCatalog);
      const expectedEntries = Object.entries(scenario.expected);
      expect(actualMap.size, `outcome count in scenario ${scenario.name}`).toBe(
        expectedEntries.length,
      );

      for (const [key, expected] of expectedEntries) {
        const actual = actualMap.get(key);
        expect(actual, `missing outcome ${key} in ${scenario.name}`).toBeDefined();
        expect(actual?.status, `status for ${key} in ${scenario.name}`).toBe(expected.status);
        expect(actual?.source_table_ref, `source_table_ref for ${key} in ${scenario.name}`).toBe(
          expected.source_table_ref,
        );
        expect(actual?.source_column, `source_column for ${key} in ${scenario.name}`).toBe(
          expected.source_column,
        );
        expect(actual?.constraint_name, `constraint_name for ${key} in ${scenario.name}`).toBe(
          expected.constraint_name,
        );
        expect(actual?.is_virtual, `is_virtual for ${key} in ${scenario.name}`).toBe(
          expected.is_virtual,
        );
        expect(actual?.inherited_action, `action for ${key} in ${scenario.name}`).toBe(
          expected.action,
        );
        expect(actual?.inherited_key_name ?? null, `key_name for ${key} in ${scenario.name}`).toBe(
          expected.key_name,
        );
        if (expected.action === 'tokenize') {
          expect(
            actual?.inherited_transform_params?.format_preserving === true,
            `format_preserving for ${key} in ${scenario.name}`,
          ).toBe(expected.format_preserving);
        } else if (expected.action === 'character_scramble') {
          expect(
            actual?.inherited_transform_params?.preserve_case !== false,
            `preserve_case for ${key} in ${scenario.name}`,
          ).toBe(expected.preserve_case);
        }
      }
    }
  });
});
