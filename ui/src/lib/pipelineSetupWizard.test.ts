import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CatalogTable, ClassificationSuggestion } from '../api/types';
import {
  applyWizardStateTransition,
  buildDenyByDefaultPolicyDefinition,
  clearAllWizardStates,
  clearWizardState,
  defaultWizardState,
  getEligibleCatalogTables,
  isTableEligibleForPolicyDraft,
  isValidPolicyDraftDefinition,
  loadWizardState,
  parseWizardStep,
  resolveInitialWizardState,
  saveWizardState,
  stepNumberToParam,
  suggestPipelineName,
  tableKey,
} from './pipelineSetupWizard';

describe('pipelineSetupWizard helpers', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.sessionStorage.clear();
  });

  it('parses valid step params and falls back cleanly for invalid values', () => {
    expect(parseWizardStep('1')).toBe(1);
    expect(parseWizardStep('4')).toBe(4);
    expect(parseWizardStep('5')).toBe(5);
    expect(parseWizardStep('0')).toBe(1);
    expect(parseWizardStep('6')).toBe(1);
    expect(parseWizardStep(undefined)).toBe(1);
    expect(stepNumberToParam(3)).toBe('3');
  });

  it('persists and reloads user- and workspace-scoped state in sessionStorage and lets URL params win', () => {
    const saved = {
      ...defaultWizardState(),
      activeStep: 3 as const,
      connectionId: 'conn-1',
      snapshotId: 'snap-1',
      sinkId: 'sink-1',
      policyId: 'pol-1',
      policyVersion: 2,
      pipelineName: 'clinical-sync',
    };
    saveWizardState('user-a', 'ws-a', saved);

    // Different user does not see user-a state
    expect(loadWizardState('user-b', 'ws-a')).toBeNull();

    // Different workspace for the same user does not see ws-a state
    expect(loadWizardState('user-a', 'ws-b')).toBeNull();

    // Same user and workspace hydrates from storage
    expect(loadWizardState('user-a', 'ws-a')).toEqual(saved);

    // URL parameters override persisted fields while preserving non-overridden ones
    const resolved = resolveInitialWizardState('user-a', 'ws-a', {
      step: '4',
      policyId: 'pol-override',
      version: '5',
    });
    expect(resolved.activeStep).toBe(4);
    expect(resolved.connectionId).toBe('conn-1');
    expect(resolved.sinkId).toBe('sink-1');
    expect(resolved.policyId).toBe('pol-override');
    expect(resolved.policyVersion).toBe(5);

    // Overriding policyId without version clears stale policyVersion
    const policyOverrideOnly = resolveInitialWizardState('user-a', 'ws-a', {
      policyId: 'pol-other',
    });
    expect(policyOverrideOnly.policyId).toBe('pol-other');
    expect(policyOverrideOnly.policyVersion).toBeNull();
    expect(policyOverrideOnly.connectionId).toBe('conn-1');
    expect(policyOverrideOnly.snapshotId).toBe('snap-1');

    // Overriding connectionId clears stale dependent snapshotId, policyId, policyVersion, and pipelineName
    const connectionOverride = resolveInitialWizardState('user-a', 'ws-a', {
      connectionId: 'conn-2',
    });
    expect(connectionOverride.connectionId).toBe('conn-2');
    expect(connectionOverride.snapshotId).toBeNull();
    expect(connectionOverride.sinkId).toBe('sink-1');
    expect(connectionOverride.policyId).toBeNull();
    expect(connectionOverride.policyVersion).toBeNull();
    expect(connectionOverride.pipelineName).toBe('');

    // Overriding sinkId clears stale policyId, policyVersion, and pipelineName while keeping connection/snapshot
    const sinkOverride = resolveInitialWizardState('user-a', 'ws-a', {
      sinkId: 'sink-2',
    });
    expect(sinkOverride.connectionId).toBe('conn-1');
    expect(sinkOverride.snapshotId).toBe('snap-1');
    expect(sinkOverride.sinkId).toBe('sink-2');
    expect(sinkOverride.policyId).toBeNull();
    expect(sinkOverride.policyVersion).toBeNull();
    expect(sinkOverride.pipelineName).toBe('');

    // Clearing one workspace does not affect another workspace
    const savedB = { ...defaultWizardState(), activeStep: 2 as const, connectionId: 'conn-b' };
    saveWizardState('user-a', 'ws-b', savedB);
    clearWizardState('user-a', 'ws-a');
    expect(loadWizardState('user-a', 'ws-a')).toBeNull();
    expect(loadWizardState('user-a', 'ws-b')).toEqual(savedB);
  });

  it('normalizes blank/null workspaceId to default, ignores legacy v1 keys, and clears all workspaces for a user', () => {
    const defaultDraft = { ...defaultWizardState(), activeStep: 2 as const, connectionId: 'c-def' };
    const wsADraft = { ...defaultWizardState(), activeStep: 3 as const, connectionId: 'c-a' };
    const wsBDraft = { ...defaultWizardState(), activeStep: 4 as const, connectionId: 'c-b' };
    const otherUserDraft = {
      ...defaultWizardState(),
      activeStep: 5 as const,
      connectionId: 'c-u2',
    };

    // Legacy v1 unscoped entry must not leak into any workspace
    window.sessionStorage.setItem(
      'unbak.pipelineSetupWizard.v1:user-a',
      JSON.stringify({ ...defaultWizardState(), activeStep: 4, connectionId: 'legacy-conn' }),
    );
    expect(loadWizardState('user-a', 'ws-a')).toBeNull();
    expect(loadWizardState('user-a', null)).toBeNull();
    expect(resolveInitialWizardState('user-a', 'ws-a', {})).toEqual(defaultWizardState());

    // Blank / null / undefined workspaceId all map to the 'default' scope
    saveWizardState('user-a', null, defaultDraft);
    expect(loadWizardState('user-a', undefined)).toEqual(defaultDraft);
    expect(loadWizardState('user-a', '   ')).toEqual(defaultDraft);
    expect(loadWizardState('user-a', 'default')).toEqual(defaultDraft);

    // Distinct workspaces stay isolated
    saveWizardState('user-a', 'ws-a', wsADraft);
    saveWizardState('user-a', 'ws-b', wsBDraft);
    saveWizardState('user-b', 'ws-a', otherUserDraft);
    expect(loadWizardState('user-a', 'ws-a')).toEqual(wsADraft);
    expect(loadWizardState('user-a', 'ws-b')).toEqual(wsBDraft);

    // clearAllWizardStates(userId) clears all workspaces + legacy v1 key for user-a only
    clearAllWizardStates('user-a');
    expect(loadWizardState('user-a', null)).toBeNull();
    expect(loadWizardState('user-a', 'ws-a')).toBeNull();
    expect(loadWizardState('user-a', 'ws-b')).toBeNull();
    expect(window.sessionStorage.getItem('unbak.pipelineSetupWizard.v1:user-a')).toBeNull();
    expect(loadWizardState('user-b', 'ws-a')).toEqual(otherUserDraft);

    // clearAllWizardStates(null) is a safe no-op
    clearAllWizardStates(null);
    expect(loadWizardState('user-b', 'ws-a')).toEqual(otherUserDraft);

    // clearAllWizardStates() without args clears remaining entries
    clearAllWizardStates();
    expect(loadWizardState('user-b', 'ws-a')).toBeNull();
  });

  it('ignores corrupted JSON in sessionStorage without throwing', () => {
    window.sessionStorage.setItem('unbak.pipelineSetupWizard.v2:user-a:ws-a', '{not-json');
    expect(loadWizardState('user-a', 'ws-a')).toBeNull();
  });

  it('enforces endpoint-scoped invalidation in applyWizardStateTransition while preserving no-op re-selections', () => {
    const base = {
      ...defaultWizardState(),
      activeStep: 5 as const,
      connectionId: 'conn-1',
      snapshotId: 'snap-1',
      sinkId: 'sink-1',
      policyId: 'pol-1',
      policyVersion: 3,
      pipelineName: 'clinical-custom-name',
    };

    // Changing connectionId clears snapshotId, policyId, policyVersion, and pipelineName while keeping sinkId
    expect(applyWizardStateTransition(base, { connectionId: 'conn-2' })).toEqual({
      ...base,
      connectionId: 'conn-2',
      snapshotId: null,
      policyId: null,
      policyVersion: null,
      pipelineName: '',
    });

    // Changing sinkId clears policyId, policyVersion, and pipelineName while keeping connectionId and snapshotId
    expect(applyWizardStateTransition(base, { sinkId: 'sink-2' })).toEqual({
      ...base,
      sinkId: 'sink-2',
      policyId: null,
      policyVersion: null,
      pipelineName: '',
    });

    // Re-selecting the same connectionId leaves snapshotId, policyId, policyVersion, and pipelineName intact
    expect(applyWizardStateTransition(base, { connectionId: 'conn-1' })).toEqual(base);

    // Re-selecting the same sinkId leaves policyId, policyVersion, and pipelineName intact
    expect(applyWizardStateTransition(base, { sinkId: 'sink-1' })).toEqual(base);

    // Switching policyId without an explicit policyVersion clears policyVersion only
    expect(applyWizardStateTransition(base, { policyId: 'pol-2' })).toEqual({
      ...base,
      policyId: 'pol-2',
      policyVersion: null,
    });

    // Consistent deep-link overrides with explicit connectionId, sinkId, policyId, and version are preserved
    saveWizardState('user-a', 'ws-a', base);
    const consistentDeepLink = resolveInitialWizardState('user-a', 'ws-a', {
      step: '5',
      connectionId: 'conn-2',
      snapshotId: 'snap-2',
      sinkId: 'sink-2',
      policyId: 'pol-2',
      version: '4',
    });
    expect(consistentDeepLink).toEqual({
      activeStep: 5,
      connectionId: 'conn-2',
      snapshotId: 'snap-2',
      sinkId: 'sink-2',
      policyId: 'pol-2',
      policyVersion: 4,
      pipelineName: '',
    });
  });

  it('suggests sanitized pipeline names from source and sink names', () => {
    expect(suggestPipelineName('Clinical Backups S3', 'Analytics ClickHouse')).toBe(
      'clinical-backups-s3-to-analytics-clickhouse',
    );
    expect(suggestPipelineName('Clinical', null)).toBe('clinical-pipeline');
    expect(suggestPipelineName(null, null)).toBe('guided-pipeline');
  });

  it('builds a deny-by-default policy definition with lower-env safe column actions', () => {
    const makeColumn = (
      ordinal: number,
      name: string,
      logicalType: string,
      unsupportedReason?: string,
    ) => ({
      id: `col-${ordinal}`,
      ordinal,
      name,
      logical_type: logicalType,
      native_type: logicalType,
      nullable: ordinal !== 1,
      is_primary_key: ordinal === 1,
      ...(unsupportedReason ? { unsupported_reason: unsupportedReason } : {}),
    });

    const tables: CatalogTable[] = [
      {
        id: 'tbl-patients',
        schema_name: 'dbo',
        table_name: 'patients',
        estimated_rows: 1000,
        primary_key: ['patient_id'],
        foreign_keys: [],
        columns: [
          makeColumn(1, 'patient_id', 'uuid'),
          makeColumn(2, 'ssn', 'varchar'),
          makeColumn(3, 'api_token', 'varchar'),
          makeColumn(4, 'clinical_notes', 'text'),
          makeColumn(5, 'zip_code', 'varchar'),
          makeColumn(6, 'raw_blob', 'varbinary', 'Binary column unsupported'),
        ],
      },
      {
        id: 'tbl-audit',
        schema_name: 'dbo',
        table_name: 'unselected_audit',
        estimated_rows: 500,
        primary_key: ['id'],
        foreign_keys: [],
        columns: [makeColumn(1, 'id', 'int')],
      },
    ];

    const makeSuggestion = (
      id: string,
      columnId: string,
      columnName: string,
      label: ClassificationSuggestion['suggested_label'],
      status: ClassificationSuggestion['status'],
    ): ClassificationSuggestion => ({
      id,
      snapshot_id: 'snap-1',
      column_id: columnId,
      table_ref: 'dbo.patients',
      column_name: columnName,
      suggested_label: label,
      score: 0.95,
      detector: 'heuristic',
      evidence_hash: `hash-${id}`,
      masked_samples: [],
      recommended_action: 'tokenize',
      status,
    });

    const classifications: ClassificationSuggestion[] = [
      makeSuggestion('c1', 'col-2', 'ssn', 'phi.direct', 'accepted'),
      makeSuggestion('c2', 'col-3', 'api_token', 'secret', 'pending'),
      // Lower-severity phi.direct arriving after secret must NOT downgrade secret (drop) to tokenize
      makeSuggestion('c2b', 'col-3', 'api_token', 'phi.direct', 'pending'),
      makeSuggestion('c3', 'col-4', 'clinical_notes', 'free_text_possible_phi', 'pending'),
      // Lower-severity phi.direct arriving after free_text_possible_phi must NOT downgrade drop to tokenize
      makeSuggestion('c3b', 'col-4', 'clinical_notes', 'phi.direct', 'pending'),
      makeSuggestion('c4', 'col-5', 'zip_code', 'phi.quasi', 'pending'),
      makeSuggestion('c5', 'col-1', 'patient_id', 'phi.direct', 'rejected'),
    ];

    const def = buildDenyByDefaultPolicyDefinition({
      tables,
      selectedTableKeys: new Set([tableKey('dbo', 'patients')]),
      classifications,
      environment: 'lower-env',
    });

    // Only selected table is included (deny-by-default)
    expect(def.tables).toHaveLength(1);
    const patients = def.tables[0]!;
    expect(patients.schema_name).toBe('dbo');
    expect(patients.table_name).toBe('patients');
    expect(patients.mode).toBe('de_identify');

    // Unsupported column omitted; rejected suggestion ignored; sensitive columns protected
    const actionByCol = Object.fromEntries(patients.columns.map((c) => [c.column, c.action]));
    expect(actionByCol).toEqual({
      patient_id: 'keep',
      ssn: 'tokenize',
      api_token: 'drop',
      clinical_notes: 'drop',
      zip_code: 'redact',
    });
  });

  it('filters eligible catalog tables, omits all-unsupported tables from built definitions, and validates draft definitions', () => {
    const supportedTable: CatalogTable = {
      id: 'tbl-supported',
      schema_name: 'dbo',
      table_name: 'patients',
      estimated_rows: 100,
      primary_key: ['id'],
      foreign_keys: [],
      columns: [
        {
          id: 'c-1',
          ordinal: 1,
          name: 'id',
          logical_type: 'int',
          native_type: 'int',
          nullable: false,
          is_primary_key: true,
        },
        {
          id: 'c-2',
          ordinal: 2,
          name: 'blob_payload',
          logical_type: 'varbinary',
          native_type: 'varbinary(max)',
          nullable: true,
          is_primary_key: false,
          unsupported_reason: 'Binary column unsupported',
        },
      ],
    };
    const allUnsupportedTable: CatalogTable = {
      id: 'tbl-unsupported',
      schema_name: 'dbo',
      table_name: 'raw_blobs',
      estimated_rows: 50,
      primary_key: [],
      foreign_keys: [],
      columns: [
        {
          id: 'c-3',
          ordinal: 1,
          name: 'payload',
          logical_type: 'varbinary',
          native_type: 'varbinary(max)',
          nullable: false,
          is_primary_key: false,
          unsupported_reason: 'Binary column unsupported',
        },
      ],
    };
    const zeroColumnTable: CatalogTable = {
      id: 'tbl-empty',
      schema_name: 'dbo',
      table_name: 'empty_cols',
      estimated_rows: 0,
      primary_key: [],
      foreign_keys: [],
      columns: [],
    };

    expect(isTableEligibleForPolicyDraft(supportedTable)).toBe(true);
    expect(isTableEligibleForPolicyDraft(allUnsupportedTable)).toBe(false);
    expect(isTableEligibleForPolicyDraft(zeroColumnTable)).toBe(false);

    const eligible = getEligibleCatalogTables([
      supportedTable,
      allUnsupportedTable,
      zeroColumnTable,
    ]);
    expect(eligible.map((t) => tableKey(t.schema_name, t.table_name))).toEqual(['dbo.patients']);

    // Selecting only an all-unsupported table emits zero tables (never columns: [])
    const unsupportedOnlyDef = buildDenyByDefaultPolicyDefinition({
      tables: [supportedTable, allUnsupportedTable],
      selectedTableKeys: new Set([tableKey('dbo', 'raw_blobs')]),
      classifications: [],
      environment: 'lower-env',
    });
    expect(unsupportedOnlyDef.tables).toEqual([]);
    expect(isValidPolicyDraftDefinition(unsupportedOnlyDef)).toBe(false);

    // Selecting both omits the unsupported table and keeps only supported columns on the eligible table
    const mixedDef = buildDenyByDefaultPolicyDefinition({
      tables: [supportedTable, allUnsupportedTable],
      selectedTableKeys: new Set([tableKey('dbo', 'patients'), tableKey('dbo', 'raw_blobs')]),
      classifications: [],
      environment: 'lower-env',
    });
    expect(mixedDef.tables).toHaveLength(1);
    expect(mixedDef.tables[0]).toMatchObject({
      schema_name: 'dbo',
      table_name: 'patients',
      columns: [{ column: 'id', action: 'keep' }],
    });
    expect(isValidPolicyDraftDefinition(mixedDef)).toBe(true);

    // Empty table list or table with empty columns fails validation
    expect(isValidPolicyDraftDefinition({ tables: [] })).toBe(false);
    expect(
      isValidPolicyDraftDefinition({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'broken',
            mode: 'de_identify',
            columns: [],
          },
        ],
      }),
    ).toBe(false);
  });
});
