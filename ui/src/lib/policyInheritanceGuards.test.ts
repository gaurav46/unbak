import { describe, expect, it } from 'vitest';
import type { PolicyColumnOrigin, PolicyRowRule } from '../api/types';
import {
  buildPolicyInheritanceOriginMap,
  canAddRowOverrideForColumn,
  findImportedParentLockConflicts,
  formatSkippedLockedColumnsPhrase,
  getInheritanceEditReadiness,
  getRowOverrideLockReason,
  getTableExcludeLockReason,
  getTableLockedColumns,
  getTableModeLockReason,
  inheritanceColumnKey,
  isColumnLockedByParent,
  isInheritanceEditBlocked,
  isPolicyColumnOriginLocked,
  isRowRuleLockedByParent,
  isTableLockedByParent,
  normalizeInheritanceTableKey,
  partitionBulkTargetsByParentLock,
} from './policyInheritanceGuards';

const SAMPLE_ORIGINS: readonly PolicyColumnOrigin[] = [
  {
    schema_name: 'dbo',
    table_name: 'Patients',
    column: 'ssn',
    origin: 'locked_by_parent',
    parent_rule: {
      column: 'ssn',
      action: 'redact',
      classification: 'phi.direct',
      locked_for_children: true,
    },
    introduced_in_parent_version: null,
  },
  {
    schema_name: 'dbo',
    table_name: 'Patients',
    column: 'email',
    origin: 'overridden',
    parent_rule: {
      column: 'email',
      action: 'redact',
      classification: 'phi.direct',
    },
    introduced_in_parent_version: null,
  },
  {
    schema_name: 'dbo',
    table_name: 'Patients',
    column: 'dob',
    origin: 'locked_by_parent',
    parent_rule: {
      column: 'dob',
      action: 'date_shift',
      classification: 'phi.direct',
      locked_for_children: true,
    },
    introduced_in_parent_version: null,
  },
  {
    schema_name: 'dbo',
    table_name: 'Visits',
    column: 'visit_id',
    origin: 'inherited',
    parent_rule: {
      column: 'visit_id',
      action: 'keep',
      classification: null,
    },
    introduced_in_parent_version: null,
  },
];

describe('policyInheritanceGuards', () => {
  it('normalizes keys and checks column locks case-insensitively', () => {
    const origins = buildPolicyInheritanceOriginMap(SAMPLE_ORIGINS);

    expect(normalizeInheritanceTableKey(' DBO.Patients ')).toBe('dbo.patients');
    expect(inheritanceColumnKey('DBO.Patients', 'SSN')).toBe('dbo.patients.ssn');
    expect(isPolicyColumnOriginLocked(SAMPLE_ORIGINS[0])).toBe(true);
    expect(isPolicyColumnOriginLocked(SAMPLE_ORIGINS[1])).toBe(false);
    expect(isPolicyColumnOriginLocked(undefined)).toBe(false);

    expect(isColumnLockedByParent(origins, 'dbo.Patients', 'ssn')).toBe(true);
    expect(isColumnLockedByParent(origins, 'DBO.PATIENTS', 'SSN')).toBe(true);
    expect(isColumnLockedByParent(origins, 'dbo.Patients', 'email')).toBe(false);
    expect(isColumnLockedByParent(origins, 'dbo.Visits', 'visit_id')).toBe(false);
    expect(isColumnLockedByParent(undefined, 'dbo.Patients', 'ssn')).toBe(false);

    // Mixed-case \0-keyed map (matching fkColumnKey entries from PolicyEditorScreen)
    const fkKeyedOrigins = new Map<string, PolicyColumnOrigin>([
      ['dbo.Patients\0SSN', { ...SAMPLE_ORIGINS[0]!, column: 'SSN' }],
      ['dbo.Patients\0Email', { ...SAMPLE_ORIGINS[1]!, column: 'Email' }],
    ]);
    expect(isColumnLockedByParent(fkKeyedOrigins, 'dbo.Patients', 'SSN')).toBe(true);
    expect(isColumnLockedByParent(fkKeyedOrigins, 'DBO.PATIENTS', 'ssn')).toBe(true);
    expect(isColumnLockedByParent(fkKeyedOrigins, 'dbo.patients', 'Ssn')).toBe(true);
    expect(isColumnLockedByParent(fkKeyedOrigins, 'DBO.PATIENTS', 'email')).toBe(false);
  });

  it('detects table-level locks and formats exclude and mode lock reasons', () => {
    const origins = buildPolicyInheritanceOriginMap(SAMPLE_ORIGINS);

    expect(getTableLockedColumns(origins, 'dbo.Patients')).toEqual(['dob', 'ssn']);
    expect(getTableLockedColumns(origins, 'dbo.Visits')).toEqual([]);
    expect(isTableLockedByParent(origins, 'dbo.Patients')).toBe(true);
    expect(isTableLockedByParent(origins, 'dbo.Visits')).toBe(false);

    expect(getTableExcludeLockReason(origins, 'dbo.Patients')).toBe(
      'Cannot exclude table dbo.Patients because columns `dob` and `ssn` are locked by the parent policy.',
    );
    expect(getTableModeLockReason(origins, 'dbo.Patients')).toBe(
      'Cannot change table mode on dbo.Patients because columns `dob` and `ssn` are locked by the parent policy.',
    );
    expect(getTableExcludeLockReason(origins, 'dbo.Visits')).toBeNull();
    expect(getTableModeLockReason(origins, 'dbo.Visits')).toBeNull();

    const singleLockOrigins = buildPolicyInheritanceOriginMap([SAMPLE_ORIGINS[0]!]);
    expect(getTableExcludeLockReason(singleLockOrigins, 'dbo.Patients')).toBe(
      'Cannot exclude table dbo.Patients because column `ssn` is locked by the parent policy.',
    );
    expect(getTableModeLockReason(singleLockOrigins, 'dbo.Patients')).toBe(
      'Cannot change table mode on dbo.Patients because column `ssn` is locked by the parent policy.',
    );
  });

  it('guards row override column targets and existing locked row rules', () => {
    const origins = buildPolicyInheritanceOriginMap(SAMPLE_ORIGINS);

    expect(canAddRowOverrideForColumn(origins, 'dbo.Patients', 'ssn')).toBe(false);
    expect(canAddRowOverrideForColumn(origins, 'dbo.Patients', 'email')).toBe(true);
    expect(getRowOverrideLockReason('dbo.Patients', 'ssn')).toBe(
      'Row override on dbo.Patients.ssn is forbidden because the column is locked by the parent policy.',
    );

    const lockedRowRule: PolicyRowRule = {
      when: "region = 'east'",
      column_overrides: { ssn: 'null' },
    };
    const unlockedRowRule: PolicyRowRule = {
      when: "region = 'east'",
      column_overrides: { email: 'null' },
    };
    const excludeRowRule: PolicyRowRule = {
      exclude_when: "status = 'test'",
      column_overrides: {},
    };

    expect(isRowRuleLockedByParent(origins, 'dbo.Patients', lockedRowRule)).toBe(true);
    expect(isRowRuleLockedByParent(origins, 'dbo.Patients', unlockedRowRule)).toBe(false);
    expect(isRowRuleLockedByParent(origins, 'dbo.Patients', excludeRowRule)).toBe(false);
  });

  it('partitions bulk targets into eligible and skippedLocked and formats skipped phrases', () => {
    const origins = buildPolicyInheritanceOriginMap(SAMPLE_ORIGINS);
    const targets = [
      { tableKey: 'dbo.Patients', column: 'ssn' },
      { tableKey: 'dbo.Patients', column: 'email' },
      { tableKey: 'dbo.Patients', column: 'dob' },
      { tableKey: 'dbo.Visits', column: 'visit_id' },
    ];

    const result = partitionBulkTargetsByParentLock(targets, (t) => t, origins);
    expect(result.eligible).toEqual([
      { tableKey: 'dbo.Patients', column: 'email' },
      { tableKey: 'dbo.Visits', column: 'visit_id' },
    ]);
    expect(result.skippedLocked).toEqual([
      { tableKey: 'dbo.Patients', column: 'ssn' },
      { tableKey: 'dbo.Patients', column: 'dob' },
    ]);

    expect(formatSkippedLockedColumnsPhrase(0)).toBe('');
    expect(formatSkippedLockedColumnsPhrase(1)).toBe('1 parent-locked column');
    expect(formatSkippedLockedColumnsPhrase(2)).toBe('2 parent-locked columns');
  });

  it('evaluates fail-closed inheritance edit readiness for linked child policies', () => {
    const standalone = getInheritanceEditReadiness({
      isLinkedChild: false,
      isLoading: true,
      isError: true,
      hasData: false,
    });
    expect(standalone).toEqual({ status: 'not_applicable' });
    expect(isInheritanceEditBlocked(standalone)).toBe(false);

    const loading = getInheritanceEditReadiness({
      isLinkedChild: true,
      isLoading: true,
      isError: false,
      hasData: false,
    });
    expect(loading.status).toBe('loading');
    expect(isInheritanceEditBlocked(loading)).toBe(true);

    const errored = getInheritanceEditReadiness({
      isLinkedChild: true,
      isLoading: false,
      isError: true,
      hasData: false,
    });
    expect(errored.status).toBe('error');
    expect(isInheritanceEditBlocked(errored)).toBe(true);

    const ready = getInheritanceEditReadiness({
      isLinkedChild: true,
      isLoading: false,
      isError: false,
      hasData: true,
    });
    expect(ready).toEqual({ status: 'ready' });
    expect(isInheritanceEditBlocked(ready)).toBe(false);
  });

  it('detects parent-lock conflicts in imported policy definitions', () => {
    const origins = buildPolicyInheritanceOriginMap([SAMPLE_ORIGINS[0]!, SAMPLE_ORIGINS[1]!]);
    const currentTables = [
      {
        schema_name: 'dbo',
        table_name: 'Patients',
        mode: 'de_identify' as const,
        columns: [
          {
            column: 'ssn',
            action: 'redact' as const,
            classification: 'phi.direct' as const,
            locked_for_children: true,
          },
          { column: 'email', action: 'fake' as const, classification: 'phi.direct' as const },
        ],
      },
    ];

    // Valid import modifying only unlocked column
    expect(
      findImportedParentLockConflicts(
        {
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              mode: 'de_identify',
              columns: [
                { column: 'ssn', action: 'redact', classification: 'phi.direct' },
                { column: 'email', action: 'tokenize', classification: 'phi.direct' },
              ],
            },
          ],
        },
        origins,
        currentTables,
      ),
    ).toEqual([]);

    // Missing locked table
    expect(findImportedParentLockConflicts({ tables: [] }, origins, currentTables)).toEqual([
      'Cannot exclude table dbo.Patients because column `ssn` is locked by the parent policy.',
    ]);

    // Changed table mode, modified locked column, and row override targeting locked column
    const conflicts = findImportedParentLockConflicts(
      {
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            mode: 'truncate',
            columns: [{ column: 'ssn', action: 'keep', classification: 'phi.direct' }],
            rows: [{ when: 'active = 1', column_overrides: { SSN: 'keep' } }],
          },
        ],
      },
      origins,
      currentTables,
    );
    expect(conflicts).toHaveLength(3);
    expect(conflicts[0]).toMatch(/cannot change table mode on dbo\.Patients/i);
    expect(conflicts[1]).toMatch(/dbo\.Patients\.ssn is locked by the parent policy/i);
    expect(conflicts[2]).toMatch(/row override on dbo\.Patients\.ssn is forbidden/i);
  });
});
