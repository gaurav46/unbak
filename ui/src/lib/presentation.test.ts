import { describe, expect, it } from 'vitest';
import type {
  ClassificationLabel,
  ColumnAction,
  LookupTableMode,
  OutOfSubsetTableMode,
  TableMode,
} from '../api/types';
import {
  formatActorName,
  formatClassificationLabel,
  formatColumnAction,
  formatLookupTableMode,
  formatOutOfSubsetTableMode,
  formatTableMode,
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
    ['truncate', 'Truncate (0 rows)'],
    ['preserve_destination', 'Preserve destination'],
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
});
