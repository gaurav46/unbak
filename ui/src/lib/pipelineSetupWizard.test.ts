import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CatalogTable, ClassificationSuggestion } from '../api/types';
import {
  buildDenyByDefaultPolicyDefinition,
  clearWizardState,
  defaultWizardState,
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

  it('persists and reloads user-scoped state in sessionStorage and lets URL params win', () => {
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
    saveWizardState('user-a', saved);

    // Different user does not see user-a state
    expect(loadWizardState('user-b')).toBeNull();

    // Same user hydrates from storage
    expect(loadWizardState('user-a')).toEqual(saved);

    // URL parameters override persisted fields while preserving non-overridden ones
    const resolved = resolveInitialWizardState('user-a', {
      step: '4',
      policyId: 'pol-override',
      version: '5',
    });
    expect(resolved.activeStep).toBe(4);
    expect(resolved.connectionId).toBe('conn-1');
    expect(resolved.sinkId).toBe('sink-1');
    expect(resolved.policyId).toBe('pol-override');
    expect(resolved.policyVersion).toBe(5);

    clearWizardState('user-a');
    expect(loadWizardState('user-a')).toBeNull();
  });

  it('ignores corrupted JSON in sessionStorage without throwing', () => {
    window.sessionStorage.setItem('unbak.pipelineSetupWizard.v1:user-a', '{not-json');
    expect(loadWizardState('user-a')).toBeNull();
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
      makeSuggestion('c3', 'col-4', 'clinical_notes', 'free_text_possible_phi', 'pending'),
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
});
