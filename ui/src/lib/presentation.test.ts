import { describe, expect, it } from 'vitest';
import type {
  ClassificationLabel,
  ColumnAction,
  LookupTableMode,
  OutOfSubsetTableMode,
  PlannedReadMode,
  PolicyEnvironment,
  PolicyVersionState,
  RunStatus,
  TableMode,
  TargetMode,
} from '../api/types';
import {
  formatActorName,
  formatClassificationLabel,
  formatColumnAction,
  formatDestinationKind,
  formatLookupTableMode,
  formatOutOfSubsetTableMode,
  formatPolicyEnvironment,
  formatPolicyVersionState,
  formatReadMode,
  formatRunStatus,
  formatTableMode,
  formatTargetMode,
} from './presentation';

describe('presentation helpers', () => {
  it.each<[ClassificationLabel, string]>([
    ['phi.direct', 'Direct PHI'],
    ['phi.quasi', 'Quasi-Identifier'],
    ['secret', 'Secret'],
    ['free_text_possible_phi', 'Possible PHI (Free Text)'],
    ['pii', 'PII'],
    ['confidential', 'Confidential'],
    ['public', 'Public'],
  ])('maps classification key %s to %s', (key, expected) => {
    expect(formatClassificationLabel(key)).toBe(expected);
  });

  it('handles missing, blank, and custom classification labels', () => {
    expect(formatClassificationLabel(null)).toBe('Unclassified');
    expect(formatClassificationLabel(undefined)).toBe('Unclassified');
    expect(formatClassificationLabel('   ')).toBe('Unclassified');
    expect(formatClassificationLabel('custom.label')).toBe('custom.label');
  });

  it.each<[ColumnAction, string]>([
    ['keep', 'Keep'],
    ['drop', 'Drop'],
    ['null', 'Null'],
    ['redact', 'Redact'],
    ['tokenize', 'Tokenize'],
    ['fake', 'Fake'],
    ['date_shift', 'Date Shift'],
    ['generalize', 'Generalize'],
    ['cast', 'Cast'],
  ])('maps column action %s to %s', (action, expected) => {
    expect(formatColumnAction(action)).toBe(expected);
  });

  it.each<[TableMode, string]>([
    ['de_identify', 'De-identify'],
    ['full_refresh_append', 'Full refresh append'],
    ['truncate', 'Truncate (0 rows)'],
    ['preserve_destination', 'Preserve destination'],
    ['incremental', 'Incremental'],
  ])('maps table mode %s to %s', (mode, expected) => {
    expect(formatTableMode(mode)).toBe(expected);
  });

  it('handles missing, blank, and unknown table modes', () => {
    expect(formatTableMode(null)).toBe('De-identify');
    expect(formatTableMode(undefined)).toBe('De-identify');
    expect(formatTableMode('   ')).toBe('De-identify');
    expect(formatTableMode('custom_mode')).toBe('custom_mode');
  });

  it.each<[LookupTableMode, string]>([
    ['full', 'Full copy'],
    ['referenced_only', 'Referenced rows only'],
  ])('maps lookup table mode %s to %s', (mode, expected) => {
    expect(formatLookupTableMode(mode)).toBe(expected);
  });

  it('handles missing, blank, and unknown lookup table modes', () => {
    expect(formatLookupTableMode(null)).toBe('Full copy');
    expect(formatLookupTableMode(undefined)).toBe('Full copy');
    expect(formatLookupTableMode('   ')).toBe('Full copy');
    expect(formatLookupTableMode('custom_lookup')).toBe('custom_lookup');
  });

  it.each<[OutOfSubsetTableMode, string]>([
    ['full', 'Full copy'],
    ['truncate', 'Truncate (0 rows)'],
  ])('maps out-of-subset table mode %s to %s', (mode, expected) => {
    expect(formatOutOfSubsetTableMode(mode)).toBe(expected);
  });

  it('handles missing, blank, and unknown out-of-subset table modes', () => {
    expect(formatOutOfSubsetTableMode(null)).toBe('Full copy');
    expect(formatOutOfSubsetTableMode(undefined)).toBe('Full copy');
    expect(formatOutOfSubsetTableMode('   ')).toBe('Full copy');
    expect(formatOutOfSubsetTableMode('custom_oos')).toBe('custom_oos');
  });

  it('resolves actor names with current-user, display-name, username, and deleted-user fallbacks', () => {
    expect(
      formatActorName({ id: 'u-1', displayName: 'Alex Chen', username: 'alex.steward' }, 'u-1'),
    ).toBe('you');
    expect(
      formatActorName({ id: 'u-1', displayName: 'Alex Chen', username: 'alex.steward' }, 'u-2'),
    ).toBe('Alex Chen');
    expect(formatActorName({ id: 'u-1', displayName: '  ', username: 'alex.steward' }, 'u-2')).toBe(
      'alex.steward',
    );
    expect(formatActorName({ id: '00000000-0000-4000-8001-000000000099' }, 'u-2')).toBe(
      'Former user',
    );
  });

  it.each<[RunStatus, string]>([
    ['planned', 'Planned'],
    ['running', 'Running'],
    ['committing', 'Committing'],
    ['post_job', 'Post-Job SQL'],
    ['committed', 'Committed'],
    ['failed', 'Failed'],
    ['aborted', 'Aborted'],
  ])('maps run status %s to %s', (status, expected) => {
    expect(formatRunStatus(status)).toBe(expected);
  });

  it('falls back cleanly for unknown or blank run statuses', () => {
    expect(formatRunStatus('queued_v2')).toBe('queued_v2');
    expect(formatRunStatus('   ')).toBe('—');
  });

  it.each<[PolicyVersionState, string]>([
    ['draft', 'Draft'],
    ['in_review', 'In Review'],
    ['approved', 'Approved'],
    ['rejected', 'Rejected'],
    ['retired', 'Retired'],
  ])('maps policy version state %s to %s', (state, expected) => {
    expect(formatPolicyVersionState(state)).toBe(expected);
  });

  it('falls back cleanly for unknown or blank policy version states', () => {
    expect(formatPolicyVersionState('archived_v2')).toBe('archived_v2');
    expect(formatPolicyVersionState('')).toBe('—');
  });

  it.each<[PolicyEnvironment, string]>([
    ['lower-env', 'Lower environment'],
    ['prod-analytics', 'Production analytics'],
  ])('maps policy environment %s to %s', (environment, expected) => {
    expect(formatPolicyEnvironment(environment)).toBe(expected);
  });

  it('falls back cleanly for unknown or blank policy environments', () => {
    expect(formatPolicyEnvironment('staging-eu')).toBe('staging-eu');
    expect(formatPolicyEnvironment(' ')).toBe('—');
  });

  it.each<[TargetMode, string]>([
    ['raw', 'Raw target'],
    ['lake', 'Lakehouse'],
  ])('maps target mode %s to %s', (mode, expected) => {
    expect(formatTargetMode(mode)).toBe(expected);
  });

  it('falls back cleanly for unknown or blank target modes', () => {
    expect(formatTargetMode('warehouse')).toBe('warehouse');
    expect(formatTargetMode('')).toBe('—');
  });

  it.each<[PlannedReadMode, string]>([
    ['streaming', 'Streaming'],
    ['selective', 'Selective'],
    ['columnstore', 'Columnstore'],
  ])('maps planned read mode %s to %s', (mode, expected) => {
    expect(formatReadMode(mode)).toBe(expected);
  });

  it('falls back cleanly for unknown or blank read modes', () => {
    expect(formatReadMode('hybrid_scan')).toBe('hybrid_scan');
    expect(formatReadMode('')).toBe('—');
  });

  it.each<[string, string]>([
    ['clickhouse', 'ClickHouse'],
    ['ClickHouse', 'ClickHouse'],
    ['iceberg', 'Apache Iceberg'],
    ['ICEBERG', 'Apache Iceberg'],
    ['snowflake', 'snowflake'],
    ['   ', '—'],
  ])('maps destination kind %s to %s', (kind, expected) => {
    expect(formatDestinationKind(kind)).toBe(expected);
  });
});
