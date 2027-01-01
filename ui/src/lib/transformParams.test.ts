import { describe, expect, it } from 'vitest';
import type {
  ColumnAction,
  JsonColumnSchema,
  PolicyColumnRule,
  PolicyDefinition,
  PolicyExport,
  TransformParams,
  TransformPresetRecord,
} from '../api/types';
import { validateTransformParams } from '../mocks/data';
import { diffPolicyDefinitions } from './policyDiff';
import { formatPolicyExportJson, parsePolicyImportJson, POLICY_COLUMN_ACTIONS } from './policyJson';
import {
  actionRequiresKeyName,
  actionSupportsConsistentWith,
  actionSupportsKeyName,
  allowedLowerEnvLeafActions,
  allowedRegexGroupActions,
  applyPresetTransformParams,
  applyRuleActionChange,
  ARRAY_MAP_ELEMENT_ACTIONS,
  collectCompositeLeafValidationIssues,
  compileRustRegexForJs,
  COMPOSITE_LEAF_ACTIONS,
  defaultCustomCategories,
  defaultPathRuleForAction,
  defaultPathRulesForAction,
  defaultRegexCaptureGroup,
  defaultRegexRules,
  FAKE_KINDS,
  formatColumnActionLabel,
  formatCsvRuleActionForDiff,
  formatFakeKind,
  formatRowOverrideSummary,
  formatTransformParamsForDiff,
  getCompositeLeafValidationError,
  getConsistentWithFromParams,
  getFindAndReplaceValidationError,
  getIntegerKeyValidationError,
  getIntegerKeyNativeRange,
  inspectRegexPattern,
  isCompositeLeafActionSupported,
  isEmailFakeKind,
  isLowerEnvLeafActionBlocked,
  isRegexGroupActionBlockedInLowerEnv,
  LEAF_COLUMN_ACTIONS,
  MAX_CSV_FIELD_INDEX,
  MAX_CSV_INDEX_RULES,
  MAX_CUSTOM_CATEGORIES,
  MAX_KEY_NAME_BYTES,
  MAX_REDACT_KEEP_LAST,
  pickPriorityDiscoveredJsonPath,
  sanitizeTransformParamsForAction,
  seedTransformParamsForAction,
  stripConsistentWithFromParams,
  summarizeColumnParams,
  validateCompositeLeafRule,
  validateCsvDelimiter,
  validateCsvMaskParams,
  validateCsvQuoteChar,
  validateEmailDomain,
  validateFindAndReplaceParams,
  validateIntegerKeyBounds,
  validateLinkGroupName,
  validateRustRegexPattern,
  validateTableLinkGroupConflicts,
} from './transformParams';

const SAMPLE_PRESET: TransformPresetRecord = {
  id: '00000000-0000-0000-0000-000000000301',
  name: 'HIPAA Safe Harbor DOB Shift',
  description: 'Entity-consistent ±90 day date shift.',
  action: 'date_shift',
  key_name: null,
  transform_params: { max_days: 90, generalize_over_89: true },
  built_in: true,
  created_by: null,
  updated_by: null,
  created_at: '1970-01-01T00:00:00Z',
  updated_at: '1970-01-01T00:00:00Z',
};

describe('transformParams helpers', () => {
  it('summarizes column rules across all parameterized actions and presets', () => {
    const presetsById = new Map([[SAMPLE_PRESET.id, SAMPLE_PRESET]]);

    expect(
      summarizeColumnParams(
        {
          column: 'date_of_birth',
          action: 'date_shift',
          preset_id: SAMPLE_PRESET.id,
          transform_params: { max_days: 90, generalize_over_89: true },
        },
        presetsById,
      ),
    ).toBe('±90d · Age > 89');

    expect(
      summarizeColumnParams(
        {
          column: 'date_of_birth',
          action: 'date_shift',
          transform_params: { max_days: 60, generalize_over_89: true },
        },
        presetsById,
      ),
    ).toBe('±60d · Age > 89');

    expect(
      summarizeColumnParams({
        column: 'ssn',
        action: 'redact',
        transform_params: { mask_char: '#', keep_last: 4 },
      }),
    ).toBe("Mask '#' · Last 4");

    expect(
      summarizeColumnParams({
        column: 'mrn',
        action: 'tokenize',
        key_name: 'patient-token-key',
        transform_params: { format_preserving: true },
      }),
    ).toBe('patient-token-key · FPE');

    expect(
      summarizeColumnParams({
        column: 'zip_code',
        action: 'generalize',
        transform_params: { mode: { bucket: 5 } },
      }),
    ).toBe('Bucket(5)');

    expect(
      summarizeColumnParams({
        column: 'amount',
        action: 'cast',
        transform_params: { target_type: { decimal: { precision: 18, scale: 2 } } },
      }),
    ).toBe('Cast · decimal(18,2)');

    expect(
      summarizeColumnParams({
        column: 'email',
        action: 'fake',
        transform_params: { kind: 'email', link_group: 'patient_identity' },
      }),
    ).toBe('Email · patient_identity');

    expect(
      summarizeColumnParams({
        column: 'first_name',
        action: 'fake',
        transform_params: { link_group: 'patient_identity' },
      }),
    ).toBe('Auto · patient_identity');
  });

  it('formats every ColumnAction to a human-readable label without underscores', () => {
    expect(formatColumnActionLabel('fake')).toBe('Fake');
    expect(formatColumnActionLabel('date_shift')).toBe('Date shift');
    expect(formatColumnActionLabel('custom_categorical')).toBe('Custom categorical');
    expect(formatColumnActionLabel('character_scramble')).toBe('Character scramble');
    expect(formatColumnActionLabel('json_mask')).toBe('JSON mask');
    expect(formatColumnActionLabel('xml_mask')).toBe('XML mask');
    expect(formatColumnActionLabel('regex_mask')).toBe('Regex mask');
    expect(formatColumnActionLabel('find_and_replace')).toBe('Find and Replace');

    expect(
      sanitizeTransformParamsForAction('find_and_replace', {
        find: 'prod.example.test',
        replace: 'staging.example.test',
        use_regex: false,
        scale: 5,
      }),
    ).toEqual({
      find: 'prod.example.test',
      replace: 'staging.example.test',
      use_regex: false,
    });
    expect(seedTransformParamsForAction('find_and_replace', null)).toEqual({
      find: '',
      replace: '',
      use_regex: false,
    });
    expect(
      summarizeColumnParams({
        column: 'webhook_url',
        action: 'find_and_replace',
        transform_params: {
          find: 'prod.example.test',
          replace: 'staging.example.test',
          use_regex: false,
        },
      }),
    ).toBe('"prod.example.test" → "staging.example.test" · literal');

    for (const action of POLICY_COLUMN_ACTIONS) {
      const label = formatColumnActionLabel(action);
      expect(label.length).toBeGreaterThan(0);
      expect(label).not.toContain('_');
    }
  });

  it('validates and sanitizes fake link_group names', () => {
    expect(validateLinkGroupName('patient_identity')).toBeNull();
    expect(validateLinkGroupName('contact-01')).toBeNull();
    expect(validateLinkGroupName('bad group!')).toMatch(
      /ascii letters, numbers, underscores, and hyphens/i,
    );
    expect(validateLinkGroupName('a'.repeat(65))).toMatch(/at most 64/i);

    expect(
      sanitizeTransformParamsForAction('fake', {
        kind: 'email',
        link_group: '  patient_identity  ',
      }),
    ).toEqual({ kind: 'email', link_group: 'patient_identity' });

    expect(
      sanitizeTransformParamsForAction('tokenize', {
        format_preserving: true,
        link_group: 'patient_identity',
      }),
    ).toEqual({ format_preserving: true });

    expect(
      formatTransformParamsForDiff({ kind: 'full_name', link_group: 'patient_identity' }),
    ).toEqual(['kind=full_name', 'link_group=patient_identity']);
  });

  it('validateTableLinkGroupConflicts returns no conflicts for valid separate fake and continuous groups', () => {
    const columns: PolicyColumnRule[] = [
      {
        column: 'first_name',
        action: 'fake',
        transform_params: { kind: 'first_name', link_group: 'patient_identity' },
      },
      {
        column: 'email',
        action: 'fake',
        transform_params: { kind: 'email', link_group: ' patient_identity ' },
      },
      {
        column: 'salary',
        action: 'continuous',
        key_name: 'comp_key',
        transform_params: {
          link_group: 'comp_pair',
          partition_by: ['dept', ' region '],
          differential_privacy: true,
          epsilon: 1.5,
          min_partition_size: 25,
          consistent: true,
          consistent_with: 'employee_id',
        },
      },
      {
        column: 'bonus',
        action: 'continuous',
        key_name: ' comp_key ',
        transform_params: {
          link_group: ' comp_pair ',
          partition_by: ['dept', 'region', ''],
          differential_privacy: true,
          epsilon: 1.5,
          min_partition_size: 25,
          consistent: true,
          consistent_with: ' employee_id ',
        },
      },
      {
        column: 'notes',
        action: 'redact',
        transform_params: { link_group: 'comp_pair' },
      },
    ];

    const result = validateTableLinkGroupConflicts(columns);
    expect(result.crossActionCollisions).toEqual([]);
    expect(result.continuousMismatches).toEqual([]);
    expect(result.byLinkGroup).toEqual({});
  });

  it('validateTableLinkGroupConflicts detects cross-action fake/continuous collisions', () => {
    const columns: PolicyColumnRule[] = [
      {
        column: 'first_name',
        action: 'fake',
        transform_params: { kind: 'first_name', link_group: 'shared_group' },
      },
      {
        column: 'salary',
        action: 'continuous',
        transform_params: { link_group: 'shared_group' },
      },
    ];

    const result = validateTableLinkGroupConflicts(columns);
    expect(result.crossActionCollisions).toHaveLength(1);
    expect(result.crossActionCollisions[0]).toEqual({
      linkGroup: 'shared_group',
      fakeColumns: ['first_name'],
      continuousColumns: ['salary'],
      message:
        'Link group "shared_group" cannot mix fake (first_name) and continuous (salary) columns.',
    });
    expect(result.byLinkGroup.shared_group?.crossActionCollision).toEqual(
      result.crossActionCollisions[0],
    );
  });

  it('validateTableLinkGroupConflicts detects all continuous parameter mismatches across linked columns', () => {
    const columns: PolicyColumnRule[] = [
      {
        column: 'salary',
        action: 'continuous',
        key_name: 'key_a',
        transform_params: {
          link_group: 'comp_pair',
          partition_by: ['dept', 'region'],
          differential_privacy: true,
          epsilon: 1.0,
          min_partition_size: 25,
          consistent: true,
          consistent_with: 'emp_id',
        },
      },
      {
        column: 'bonus',
        action: 'continuous',
        key_name: 'key_b',
        transform_params: {
          link_group: 'comp_pair',
          partition_by: ['region', 'dept'],
          differential_privacy: false,
          epsilon: 2.0,
          min_partition_size: 50,
          consistent: false,
          consistent_with: 'person_id',
        },
      },
    ];

    const result = validateTableLinkGroupConflicts(columns);
    expect(result.crossActionCollisions).toEqual([]);
    expect(result.continuousMismatches).toEqual([
      {
        linkGroup: 'comp_pair',
        column: 'salary',
        otherColumn: 'bonus',
        mismatchedFields: [
          'partition_by',
          'differential_privacy',
          'epsilon',
          'min_partition_size',
          'consistent',
          'key_name',
          'consistent_with',
        ],
      },
    ]);
  });

  it('validateTableLinkGroupConflicts compares all continuous pairs in 3-column groups', () => {
    const columns: PolicyColumnRule[] = [
      {
        column: 'salary',
        action: 'continuous',
        transform_params: { link_group: 'comp_trio', partition_by: ['dept'] },
      },
      {
        column: 'bonus',
        action: 'continuous',
        transform_params: { link_group: 'comp_trio', partition_by: ['dept'] },
      },
      {
        column: 'equity',
        action: 'continuous',
        transform_params: { link_group: 'comp_trio', partition_by: ['region'] },
      },
    ];

    const result = validateTableLinkGroupConflicts(columns);
    expect(result.continuousMismatches).toEqual([
      {
        linkGroup: 'comp_trio',
        column: 'salary',
        otherColumn: 'equity',
        mismatchedFields: ['partition_by'],
      },
      {
        linkGroup: 'comp_trio',
        column: 'bonus',
        otherColumn: 'equity',
        mismatchedFields: ['partition_by'],
      },
    ]);
  });

  it('sanitizes transform params when switching actions', () => {
    expect(
      sanitizeTransformParamsForAction('redact', {
        mask_char: '*',
        keep_last: 4,
        max_days: 90,
      }),
    ).toEqual({ mask_char: '*', keep_last: 4 });

    expect(sanitizeTransformParamsForAction('keep', { max_days: 90 })).toBeNull();
  });

  it('applies action changes by sanitizing transform_params, clearing preset_id, and resolving key_name', () => {
    const redactWithPreset: PolicyColumnRule = {
      column: 'ssn',
      action: 'redact',
      classification: 'phi.direct',
      key_name: null,
      preset_id: SAMPLE_PRESET.id,
      transform_params: { mask_char: '#', keep_last: 4 },
    };

    for (const nextAction of ['tokenize', 'fake', 'date_shift', 'null', 'keep'] as const) {
      const patch = applyRuleActionChange(redactWithPreset, nextAction);
      expect(patch.action).toBe(nextAction);
      expect(patch.transform_params).toBeNull();
      expect(patch.preset_id).toBeNull();
      expect(patch.key_name).toBeNull();
    }

    const keyedTokenize: PolicyColumnRule = {
      column: 'mrn',
      action: 'tokenize',
      classification: 'phi.direct',
      key_name: 'patient-token-key',
      preset_id: SAMPLE_PRESET.id,
      transform_params: { format_preserving: true },
    };

    // Preserves key_name across key-supporting actions and strips incompatible params.
    expect(applyRuleActionChange(keyedTokenize, 'fake')).toEqual({
      action: 'fake',
      key_name: 'patient-token-key',
      transform_params: null,
      preset_id: null,
    });
    expect(applyRuleActionChange(keyedTokenize, 'date_shift')).toEqual({
      action: 'date_shift',
      key_name: 'patient-token-key',
      transform_params: null,
      preset_id: null,
    });

    // Applies explicit keyName override (trimmed) and clears keyName when explicitly null/blank.
    expect(
      applyRuleActionChange(keyedTokenize, 'date_shift', { keyName: '  shared-date-key  ' }),
    ).toEqual({
      action: 'date_shift',
      key_name: 'shared-date-key',
      transform_params: null,
      preset_id: null,
    });
    expect(applyRuleActionChange(keyedTokenize, 'fake', { keyName: null })).toEqual({
      action: 'fake',
      key_name: null,
      transform_params: null,
      preset_id: null,
    });

    // Drops key_name when transitioning to non-keyed actions even if an override is provided.
    expect(applyRuleActionChange(keyedTokenize, 'null', { keyName: 'ignored-key' })).toEqual({
      action: 'null',
      key_name: null,
      transform_params: null,
      preset_id: null,
    });

    // Retains compatible params when re-selecting the same action while still clearing preset_id.
    expect(applyRuleActionChange(redactWithPreset, 'redact')).toEqual({
      action: 'redact',
      key_name: null,
      transform_params: { mask_char: '#', keep_last: 4 },
      preset_id: null,
    });
  });

  it('formats transform params deterministically for policy diffs', () => {
    expect(formatTransformParamsForDiff({ max_days: 90, generalize_over_89: true })).toEqual([
      'max_days=90',
      'over_89=true',
    ]);
    expect(formatTransformParamsForDiff({ mode: { bucket: 10 } })).toEqual(['mode=Bucket(10)']);
    expect(formatTransformParamsForDiff(null)).toEqual([]);
  });

  it('sanitizes, summarizes, and diffs json_mask and xml_mask path_rules and on_parse_error', () => {
    const sanitized = sanitizeTransformParamsForAction('json_mask', {
      mask_char: '*',
      path_rules: [
        {
          path: '$.patient.ssn',
          action: 'redact',
          transform_params: { mask_char: '*', keep_last: 4, max_days: 90 },
        },
        {
          path: '$.patient.nested',
          action: 'json_mask',
        },
      ],
      on_parse_error: 'fail_run',
    });
    expect(sanitized).toEqual({
      path_rules: [
        {
          path: '$.patient.ssn',
          action: 'redact',
          transform_params: { mask_char: '*', keep_last: 4 },
        },
        {
          path: '$.patient.nested',
          action: 'null',
        },
      ],
      on_parse_error: 'fail_run',
    });

    expect(
      summarizeColumnParams({
        column: 'payload',
        action: 'json_mask',
        transform_params: sanitized,
      }),
    ).toBe('2 paths · fallback: fail_run');

    expect(formatTransformParamsForDiff(sanitized)).toEqual([
      'paths=[$.patient.ssn:redact(mask_char=*, keep_last=4), $.patient.nested:null]',
      'on_parse_error=fail_run',
    ]);
  });

  it('recursively serializes path_rules key_name and nested transform_params for all leaf actions', () => {
    const formatted = formatTransformParamsForDiff({
      path_rules: [
        {
          path: '$.patient.id',
          action: 'tokenize',
          key_name: 'legacy-patient-key',
          transform_params: { format_preserving: true },
        },
        {
          path: '$.patient.name',
          action: 'fake',
          key_name: 'fake-seed-key',
          transform_params: { kind: 'full_name' },
        },
        {
          path: '$.patient.dob',
          action: 'date_shift',
          key_name: 'dob-key',
          transform_params: { max_days: 90, generalize_over_89: true },
        },
        {
          path: '$.patient.age',
          action: 'generalize',
          transform_params: { mode: { bucket: 5 } },
        },
        {
          path: '$.patient.score',
          action: 'cast',
          transform_params: { target_type: 'int32' },
        },
        {
          path: '$.patient.balance',
          action: 'cast',
          transform_params: { target_type: { decimal: { precision: 12, scale: 2 } } },
        },
        {
          path: '$.patient.digest',
          action: 'cast',
          transform_params: { target_type: { fixed_size_binary: 16 } },
        },
      ],
    });

    expect(formatted).toEqual([
      'paths=[$.patient.id:tokenize(key=legacy-patient-key, fpe=true), $.patient.name:fake(key=fake-seed-key, kind=full_name), $.patient.dob:date_shift(key=dob-key, max_days=90, over_89=true), $.patient.age:generalize(mode=Bucket(5)), $.patient.score:cast(target_type=int32), $.patient.balance:cast(target_type=decimal(12,2)), $.patient.digest:cast(target_type=fixed_size_binary(16))]',
    ]);
  });
});

describe('policyJson and policyDiff with transform_params', () => {
  it('round-trips transform_params and preset_id through export/import JSON', () => {
    const def: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          entity_type: 'patient',
          entity_key_column: 'patient_id',
          columns: [
            {
              column: 'date_of_birth',
              action: 'date_shift',
              classification: 'phi.quasi',
              key_name: 'patient-date-key',
              preset_id: SAMPLE_PRESET.id,
              transform_params: { max_days: 90, generalize_over_89: true },
            },
            {
              column: 'zip_code',
              action: 'generalize',
              classification: 'phi.quasi',
              transform_params: { mode: { bucket: 10 } },
            },
          ],
          rows: [],
        },
      ],
    };

    const bundle: PolicyExport = {
      export_version: '1',
      policy: {
        id: '00000000-0000-0000-0000-000000000001',
        name: 'Clinical De-ID',
        environment: 'lower-env',
        target_mode: 'lake',
        connection_id: '00000000-0000-0000-0000-000000000002',
        sink_id: '00000000-0000-0000-0000-000000000003',
        description: '',
        latest_version: 1,
        latest_version_state: 'draft',
        archived_at: null,
        archived_by: null,
        created_by: '00000000-0000-0000-0000-000000000099',
        created_at: '2026-01-01T00:00:00Z',
      },
      version: {
        id: '00000000-0000-0000-0000-000000000010',
        policy_id: '00000000-0000-0000-0000-000000000001',
        version: 1,
        definition: def,
        definition_hash: 'sha256:test',
        state: 'draft',
        author_id: '00000000-0000-0000-0000-000000000099',
        created_at: '2026-01-01T00:00:00Z',
        submitted_at: null,
        finalized_at: null,
      },
      approvals: [],
    };

    const json = formatPolicyExportJson(bundle);

    const parsed = parsePolicyImportJson(json);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const dob = parsed.definition.tables[0]?.columns[0];
      expect(dob?.preset_id).toBe(SAMPLE_PRESET.id);
      expect(dob?.transform_params).toEqual({ max_days: 90, generalize_over_89: true });
      const zip = parsed.definition.tables[0]?.columns[1];
      expect(zip?.transform_params).toEqual({ mode: { bucket: 10 } });
    }
  });

  it('rejects unknown keys inside transform_params on import', () => {
    const raw = JSON.stringify({
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          columns: [
            {
              column: 'ssn',
              action: 'redact',
              classification: 'phi.direct',
              transform_params: { bogus_param: 123 },
            },
          ],
          rows: [],
        },
      ],
    });
    const parsed = parsePolicyImportJson(raw);
    expect(parsed.ok).toBe(false);
  });

  it('diffs parameter-level changes on the same column', () => {
    const baseCol: PolicyColumnRule = {
      column: 'date_of_birth',
      action: 'date_shift',
      classification: 'phi.quasi',
      transform_params: { max_days: 90, generalize_over_89: true },
    };
    const nextCol: PolicyColumnRule = {
      ...baseCol,
      transform_params: { max_days: 30, generalize_over_89: false },
    };
    const baseDef: PolicyDefinition = {
      tables: [{ schema_name: 'dbo', table_name: 'Patients', columns: [baseCol], rows: [] }],
    };
    const nextDef: PolicyDefinition = {
      tables: [{ schema_name: 'dbo', table_name: 'Patients', columns: [nextCol], rows: [] }],
    };

    const entries = diffPolicyDefinitions(baseDef, nextDef);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.changeType).toBe('changed');
    expect(entries[0]?.before).toContain('max_days=90');
    expect(entries[0]?.after).toContain('max_days=30');
  });

  it('supports character_scramble key visibility, sanitization, summarization, and diffs', () => {
    expect(actionSupportsKeyName('character_scramble')).toBe(false);
    expect(actionSupportsKeyName('character_scramble', { consistent: false })).toBe(false);
    expect(actionSupportsKeyName('character_scramble', { consistent: true })).toBe(true);

    expect(
      sanitizeTransformParamsForAction('character_scramble', {
        preserve_case: false,
        consistent: true,
        max_days: 90,
      }),
    ).toEqual({ preserve_case: false, consistent: true });

    expect(
      summarizeColumnParams({
        column: 'order_ref',
        action: 'character_scramble',
        key_name: 'patient-token-key',
        transform_params: { preserve_case: true, consistent: true },
      }),
    ).toBe('patient-token-key · Consistent · Preserve case');

    expect(
      summarizeColumnParams({
        column: 'order_ref',
        action: 'character_scramble',
        transform_params: { preserve_case: false, consistent: false },
      }),
    ).toBe('Random · Ignore case');

    expect(formatTransformParamsForDiff({ preserve_case: false, consistent: true })).toEqual([
      'preserve_case=false',
      'consistent=true',
    ]);
  });

  it('supports character_substitution key visibility, sanitization, and summarization', () => {
    expect(formatColumnActionLabel('character_substitution')).toBe('Character substitution');
    expect(actionSupportsKeyName('character_substitution')).toBe(true);
    expect(actionSupportsKeyName('character_substitution', { preserve_case: false })).toBe(true);

    expect(
      sanitizeTransformParamsForAction('character_substitution', {
        preserve_case: false,
        consistent: true,
        max_days: 90,
      }),
    ).toEqual({ preserve_case: false });

    expect(
      summarizeColumnParams({
        column: 'account_code',
        action: 'character_substitution',
        key_name: 'customer-id-key',
        transform_params: { preserve_case: true },
      }),
    ).toBe('customer-id-key · Preserve case');

    expect(
      summarizeColumnParams({
        column: 'account_code',
        action: 'character_substitution',
        key_name: 'customer-id-key',
        transform_params: { preserve_case: false },
      }),
    ).toBe('customer-id-key · Ignore case');
  });

  it('inspects linear-time regex patterns and sanitizes/summarizes regex_mask rules', () => {
    expect(inspectRegexPattern('^ProductId:([0-9]{3})-BuyerId:([0-9]{3})$')).toEqual({
      valid: true,
      captureGroupCount: 2,
      topLevelCaptureIndices: [1, 2],
    });
    expect(inspectRegexPattern('(?:prefix)-([A-Z]{2})')).toEqual({
      valid: true,
      captureGroupCount: 1,
      topLevelCaptureIndices: [1],
    });
    expect(inspectRegexPattern('(?:prefix-([0-9]{3}))')).toEqual({
      valid: true,
      captureGroupCount: 1,
      topLevelCaptureIndices: [1],
    });
    expect(inspectRegexPattern('(?i:prefix-([0-9]{3}))')).toEqual({
      valid: true,
      captureGroupCount: 1,
      topLevelCaptureIndices: [1],
    });
    expect(inspectRegexPattern('(?i)(?:tok-)?([0-9]{4}([A-Z]{2}))')).toEqual({
      valid: true,
      captureGroupCount: 1,
      topLevelCaptureIndices: [1],
    });
    expect(inspectRegexPattern('((a)(b))(c)')).toEqual({
      valid: true,
      captureGroupCount: 2,
      topLevelCaptureIndices: [1, 4],
    });
    expect(inspectRegexPattern('[(]([0-9]+)[]a]')).toEqual({
      valid: true,
      captureGroupCount: 1,
      topLevelCaptureIndices: [1],
    });
    expect(inspectRegexPattern('(?=abc)([0-9]+)')).toMatchObject({ valid: false });
    expect(inspectRegexPattern('(?<=abc)([0-9]+)')).toMatchObject({ valid: false });
    expect(inspectRegexPattern('([0-9]+)-\\1')).toMatchObject({ valid: false });
    expect(inspectRegexPattern('(?<id>[0-9]+)')).toMatchObject({ valid: false });
    expect(inspectRegexPattern('(?P<id>[0-9]+)')).toMatchObject({ valid: false });
    expect(inspectRegexPattern('no-capture-groups')).toMatchObject({ valid: false });

    const compiled = compileRustRegexForJs('(?i)(?:tok-)?([0-9]{4}([A-Z]{2}))', 'gd');
    expect(compiled).not.toBeNull();
    const match = compiled!.exec('TOK-4821AB-prod');
    expect(match?.[1]).toBe('4821AB');
    expect(match?.indices?.[1]).toEqual([4, 10]);

    const scoped = compileRustRegexForJs('(?i:tok-)([0-9]{4})', 'd');
    expect(scoped?.exec('TOK-4821')?.[1]).toBe('4821');

    const sanitized = sanitizeTransformParamsForAction('regex_mask', {
      mask_char: '*',
      regex_rules: [
        {
          pattern: '^ID-([0-9]{4})-([A-Z]{2})-([0-9]+)-([a-z]+)-([0-9]+)-([0-9]+)-([0-9]+)$',
          groups: [
            {
              action: 'character_scramble',
              key_name: 'ignored-because-random',
              transform_params: { preserve_case: true, consistent: false, max_days: 30 },
            },
            {
              action: 'tokenize',
              key_name: '  tok-key  ',
              transform_params: { format_preserving: true, mask_char: '#' },
            },
            {
              action: 'tokenize',
              key_name: '   ',
            },
            {
              action: 'json_mask',
              key_name: 'dropped-key',
              transform_params: { on_parse_error: 'redact' },
            },
            {
              action: 'xml_mask',
              key_name: 'dropped-key',
              transform_params: { on_parse_error: 'null' },
            },
            {
              action: 'regex_mask',
              key_name: 'dropped-key',
              transform_params: { replace_all: true },
            },
            {
              action: 'categorical',
              key_name: 'dropped-key',
              transform_params: { consistent: true, max_categories: 10 },
            },
          ],
        },
      ],
      replace_all: false,
      on_no_match: 'redact',
    });
    expect(sanitized).toEqual({
      regex_rules: [
        {
          pattern: '^ID-([0-9]{4})-([A-Z]{2})-([0-9]+)-([a-z]+)-([0-9]+)-([0-9]+)-([0-9]+)$',
          groups: [
            {
              action: 'character_scramble',
              transform_params: { preserve_case: true, consistent: false },
            },
            {
              action: 'tokenize',
              key_name: 'tok-key',
              transform_params: { format_preserving: true },
            },
            {
              action: 'tokenize',
            },
            { action: 'null' },
            { action: 'null' },
            { action: 'null' },
            { action: 'null' },
          ],
        },
      ],
      replace_all: false,
      on_no_match: 'redact',
    });

    const summary = summarizeColumnParams({
      column: 'order_reference',
      action: 'regex_mask',
      transform_params: {
        regex_rules: defaultRegexRules(),
        replace_all: true,
        on_no_match: 'null',
      },
    });
    expect(summary).toContain('1 rule');
    expect(summary).toContain('fallback: null');

    const json = JSON.stringify({
      tables: [
        {
          schema_name: 'sales',
          table_name: 'orders',
          columns: [
            {
              column: 'order_reference',
              action: 'regex_mask',
              classification: 'phi.direct',
              transform_params: {
                regex_rules: defaultRegexRules(),
                replace_all: true,
                on_no_match: 'null',
              },
            },
          ],
          rows: [],
        },
      ],
    });
    const parsed = parsePolicyImportJson(json);
    expect(parsed.ok).toBe(true);
  });

  it('enforces lower-env regex capture-group guardrails and compliant defaults by classification', () => {
    const lowerSecret = { environment: 'lower-env' as const, classification: 'secret' as const };
    for (const blocked of ['keep', 'cast', 'redact', 'generalize', 'noise'] as const) {
      expect(isRegexGroupActionBlockedInLowerEnv(blocked, lowerSecret)).toBe(true);
      expect(allowedRegexGroupActions(lowerSecret)).not.toContain(blocked);
    }
    for (const allowed of [
      'drop',
      'null',
      'tokenize',
      'fake',
      'date_shift',
      'character_scramble',
    ] as const) {
      expect(isRegexGroupActionBlockedInLowerEnv(allowed, lowerSecret)).toBe(false);
      expect(allowedRegexGroupActions(lowerSecret)).toContain(allowed);
    }

    const secretDefaultGroup = defaultRegexCaptureGroup(lowerSecret);
    expect(secretDefaultGroup.action).toBe('character_scramble');
    const secretDefaultRules = defaultRegexRules(lowerSecret);
    expect(secretDefaultRules[0]?.groups.every((g) => g.action !== 'redact')).toBe(true);

    const secretPatch = applyRuleActionChange(
      { key_name: null, transform_params: null, classification: 'secret' },
      'regex_mask',
      lowerSecret,
    );
    expect(
      secretPatch.transform_params?.regex_rules?.[0]?.groups.every((g) => g.action !== 'redact'),
    ).toBe(true);

    for (const phiLabel of ['phi.direct', 'free_text_possible_phi'] as const) {
      const ctx = { environment: 'lower-env' as const, classification: phiLabel };
      for (const blocked of ['keep', 'cast', 'generalize', 'noise'] as const) {
        expect(isRegexGroupActionBlockedInLowerEnv(blocked, ctx)).toBe(true);
        expect(allowedRegexGroupActions(ctx)).not.toContain(blocked);
      }
      expect(isRegexGroupActionBlockedInLowerEnv('redact', ctx)).toBe(false);
      expect(defaultRegexCaptureGroup(ctx)).toEqual({
        action: 'redact',
        transform_params: { mask_char: '*', keep_last: 0 },
      });
    }

    const prodSecret = {
      environment: 'prod-analytics' as const,
      classification: 'secret' as const,
    };
    expect(isRegexGroupActionBlockedInLowerEnv('redact', prodSecret)).toBe(false);
    expect(isRegexGroupActionBlockedInLowerEnv('keep', prodSecret)).toBe(false);
    expect(isRegexGroupActionBlockedInLowerEnv('noise', prodSecret)).toBe(false);
  });

  it('supports noise and constant actions across key gating, sanitization, summaries, diffs, and JSON import', () => {
    expect(actionSupportsKeyName('noise', { consistent: false })).toBe(false);
    expect(actionSupportsKeyName('noise', { consistent: true })).toBe(true);
    expect(actionSupportsKeyName('constant', { value: 'ACTIVE' })).toBe(false);

    expect(
      sanitizeTransformParamsForAction('noise', {
        noise_mode: 'multiplicative',
        scale: 0.05,
        min: 0,
        max: 50000,
        consistent: true,
        preserve_nulls: true,
        mask_char: '*',
        value: 'ignored',
      }),
    ).toEqual({
      noise_mode: 'multiplicative',
      scale: 0.05,
      min: 0,
      max: 50000,
      consistent: true,
      preserve_nulls: true,
    });

    expect(
      sanitizeTransformParamsForAction('constant', {
        value: 'ACTIVE',
        preserve_nulls: false,
        scale: 10,
      }),
    ).toEqual({
      value: 'ACTIVE',
      preserve_nulls: false,
    });

    expect(
      summarizeColumnParams({
        column: 'billing_amount',
        action: 'noise',
        key_name: 'finance-noise-key',
        transform_params: {
          noise_mode: 'multiplicative',
          scale: 0.05,
          min: 0,
          max: 50000,
          consistent: true,
          preserve_nulls: true,
        },
      }),
    ).toBe('±5% · [0, 50000]');

    expect(
      summarizeColumnParams({
        column: 'status_code',
        action: 'constant',
        transform_params: {
          value: 'ACTIVE',
          preserve_nulls: true,
        },
      }),
    ).toBe('"ACTIVE" · keep nulls');

    const switchedNoise = applyRuleActionChange(
      { key_name: 'k1', transform_params: { mask_char: '*' } },
      'noise',
    );
    expect(switchedNoise.action).toBe('noise');
    expect(switchedNoise.key_name).toBeNull();
    expect(switchedNoise.transform_params?.scale).toBeGreaterThan(0);

    const diffParts = formatTransformParamsForDiff({
      noise_mode: 'multiplicative',
      scale: 0.05,
      min: 0,
      max: 50000,
      consistent: true,
      preserve_nulls: true,
    });
    expect(diffParts).toEqual([
      'consistent=true',
      'noise_mode=multiplicative',
      'scale=0.05',
      'min=0',
      'max=50000',
      'preserve_nulls=true',
    ]);

    const rawJson = JSON.stringify({
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Encounters',
          columns: [
            {
              column: 'billing_amount',
              action: 'noise',
              classification: 'phi.direct',
              key_name: 'finance-noise-key',
              transform_params: {
                noise_mode: 'multiplicative',
                scale: 0.05,
                min: 0,
                max: 50000,
                consistent: true,
                preserve_nulls: true,
              },
            },
            {
              column: 'status_code',
              action: 'constant',
              classification: 'public',
              transform_params: {
                value: 'ACTIVE',
                preserve_nulls: true,
              },
            },
          ],
          rows: [],
        },
      ],
    });
    expect(parsePolicyImportJson(rawJson).ok).toBe(true);

    // Rejects invalid zero scale on import.
    const badScaleJson = JSON.stringify({
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Encounters',
          columns: [
            {
              column: 'billing_amount',
              action: 'noise',
              classification: 'phi.direct',
              transform_params: { scale: 0 },
            },
          ],
          rows: [],
        },
      ],
    });
    expect(parsePolicyImportJson(badScaleJson).ok).toBe(false);
  });

  it('supports categorical, custom_categorical, and all 22 fake kinds', () => {
    expect(FAKE_KINDS).toHaveLength(22);
    expect(FAKE_KINDS).toContain('ssn');
    expect(FAKE_KINDS).toContain('credit_card');
    expect(FAKE_KINDS).toContain('ip_address');
    expect(FAKE_KINDS).toContain('url');
    expect(FAKE_KINDS).toContain('hostname');
    expect(FAKE_KINDS).toContain('mac_address');
    expect(FAKE_KINDS).toContain('uuid');
    expect(FAKE_KINDS).toContain('state');
    expect(FAKE_KINDS).toContain('zip');
    expect(FAKE_KINDS).toContain('country');
    expect(FAKE_KINDS).toContain('iban');
    expect(FAKE_KINDS).toContain('sin');
    expect(formatFakeKind('ssn')).toBe('SSN');
    expect(formatFakeKind('ip_address')).toBe('IP address');
    expect(formatFakeKind('url')).toBe('URL');
    expect(formatFakeKind('hostname')).toBe('Hostname');
    expect(formatFakeKind('mac_address')).toBe('MAC address');
    expect(formatFakeKind('iban')).toBe('IBAN');
    expect(formatFakeKind('sin')).toBe('SIN');
    expect(isEmailFakeKind('iban')).toBe(false);
    expect(isEmailFakeKind('sin')).toBe(false);

    expect(actionSupportsKeyName('categorical')).toBe(false);
    expect(actionSupportsKeyName('categorical', { consistent: true })).toBe(true);
    expect(actionSupportsKeyName('custom_categorical')).toBe(false);
    expect(actionSupportsKeyName('custom_categorical', { consistent: true })).toBe(true);

    const switched = applyRuleActionChange(
      { key_name: 'k-cat', transform_params: null },
      'custom_categorical',
    );
    expect(switched.action).toBe('custom_categorical');
    expect(switched.key_name).toBeNull();
    expect(switched.transform_params?.values).toHaveLength(3);

    expect(
      summarizeColumnParams({
        column: 'plan_tier',
        action: 'custom_categorical',
        key_name: 'k-cat',
        transform_params: {
          values: [
            { value: 'Gold', weight: 60 },
            { value: 'Silver', weight: 40 },
          ],
          consistent: true,
        },
      }),
    ).toBe('2 values · k-cat · Consistent');

    expect(
      summarizeColumnParams({
        column: 'region',
        action: 'categorical',
        transform_params: { max_categories: 500 },
      }),
    ).toBe('Observed · max 500');

    expect(
      formatTransformParamsForDiff({
        values: [{ value: 'Gold', weight: 60 }, { value: 'Silver' }],
        consistent: true,
      }),
    ).toEqual(['consistent=true', 'values=[Gold:60, Silver]']);

    const catJson = JSON.stringify({
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          columns: [
            {
              column: 'plan_tier',
              action: 'custom_categorical',
              classification: 'phi.quasi',
              key_name: 'k-cat',
              transform_params: {
                values: [
                  { value: 'Gold', weight: 60 },
                  { value: 'Silver', weight: 40 },
                ],
                consistent: true,
              },
            },
            {
              column: 'region',
              action: 'categorical',
              classification: 'phi.quasi',
              transform_params: { max_categories: 250 },
            },
          ],
          rows: [],
        },
      ],
    });
    expect(parsePolicyImportJson(catJson).ok).toBe(true);
  });

  it('enforces lower-env semi-structured leaf guardrails and compliant path rule defaults', () => {
    const lowerSecret = { environment: 'lower-env' as const, classification: 'secret' as const };
    for (const blocked of [
      'keep',
      'cast',
      'redact',
      'generalize',
      'noise',
      'categorical',
      'event_timestamps',
    ] as const) {
      expect(isLowerEnvLeafActionBlocked(blocked, lowerSecret)).toBe(true);
      expect(allowedLowerEnvLeafActions(lowerSecret)).not.toContain(blocked);
    }
    for (const allowed of [
      'drop',
      'null',
      'tokenize',
      'fake',
      'date_shift',
      'character_scramble',
    ] as const) {
      expect(isLowerEnvLeafActionBlocked(allowed, lowerSecret)).toBe(false);
      expect(allowedLowerEnvLeafActions(lowerSecret)).toContain(allowed);
    }

    // Lower-env secret columns seed character_scramble with preserve_case: true.
    expect(defaultPathRuleForAction('json_mask', '$.api.token', lowerSecret)).toEqual({
      path: '$.api.token',
      action: 'character_scramble',
      transform_params: { preserve_case: true },
    });
    expect(defaultPathRulesForAction('json_mask', lowerSecret)).toEqual([
      {
        path: '$.patient.ssn',
        action: 'character_scramble',
        transform_params: { preserve_case: true },
      },
    ]);
    expect(defaultPathRulesForAction('xml_mask', lowerSecret)).toEqual([
      {
        path: '/record/patient/ssn',
        action: 'character_scramble',
        transform_params: { preserve_case: true },
      },
    ]);

    for (const semiAction of ['json_mask', 'xml_mask'] as const) {
      const secretPatch = applyRuleActionChange(
        { key_name: null, transform_params: null, classification: 'secret' },
        semiAction,
        lowerSecret,
      );
      expect(secretPatch.transform_params?.path_rules?.[0]).toMatchObject({
        action: 'character_scramble',
        transform_params: { preserve_case: true },
      });
    }

    // Lower-env phi.direct and free_text_possible_phi block keep/cast/generalize/noise but allow redact (keep_last: 4).
    for (const phiLabel of ['phi.direct', 'free_text_possible_phi'] as const) {
      const ctx = { environment: 'lower-env' as const, classification: phiLabel };
      for (const blocked of [
        'keep',
        'cast',
        'generalize',
        'noise',
        'categorical',
        'event_timestamps',
      ] as const) {
        expect(isLowerEnvLeafActionBlocked(blocked, ctx)).toBe(true);
        expect(allowedLowerEnvLeafActions(ctx)).not.toContain(blocked);
      }
      expect(isLowerEnvLeafActionBlocked('redact', ctx)).toBe(false);
      expect(defaultPathRulesForAction('json_mask', ctx)).toEqual([
        {
          path: '$.patient.ssn',
          action: 'redact',
          transform_params: { mask_char: '*', keep_last: 4 },
        },
      ]);
      const phiPatch = applyRuleActionChange(
        { key_name: null, transform_params: null, classification: phiLabel },
        'json_mask',
        ctx,
      );
      expect(phiPatch.transform_params?.path_rules?.[0]).toEqual({
        path: '$.patient.ssn',
        action: 'redact',
        transform_params: { mask_char: '*', keep_last: 4 },
      });
    }

    // Lower-env public, prod-analytics secret, and omitted context allow all actions and default to redact.
    for (const ctx of [
      { environment: 'lower-env' as const, classification: 'public' as const },
      { environment: 'prod-analytics' as const, classification: 'secret' as const },
      undefined,
    ]) {
      expect(isLowerEnvLeafActionBlocked('keep', ctx)).toBe(false);
      expect(isLowerEnvLeafActionBlocked('redact', ctx)).toBe(false);
      expect(isLowerEnvLeafActionBlocked('noise', ctx)).toBe(false);
      expect(defaultPathRulesForAction('json_mask', ctx)).toEqual([
        {
          path: '$.patient.ssn',
          action: 'redact',
          transform_params: { mask_char: '*', keep_last: 4 },
        },
      ]);
    }
  });

  it('seeds server-valid default transform_params across all parameterized actions', () => {
    expect(seedTransformParamsForAction('custom_categorical', null)).toEqual({
      values: defaultCustomCategories(),
    });
    expect(seedTransformParamsForAction('custom_categorical', { consistent: true })).toEqual({
      values: defaultCustomCategories(),
      consistent: true,
    });
    expect(
      seedTransformParamsForAction('custom_categorical', {
        values: [{ value: 'VIP', weight: 5 }],
      }),
    ).toEqual({
      values: [{ value: 'VIP', weight: 5 }],
    });
    expect(seedTransformParamsForAction('noise', null)).toEqual({
      noise_mode: 'additive',
      scale: 1,
      preserve_nulls: true,
    });
    expect(seedTransformParamsForAction('constant', null)).toEqual({
      value: '',
      preserve_nulls: true,
    });
    expect(seedTransformParamsForAction('json_mask', null)).toEqual({
      path_rules: defaultPathRulesForAction('json_mask'),
      on_parse_error: 'null',
    });
    expect(seedTransformParamsForAction('xml_mask', null)).toEqual({
      path_rules: defaultPathRulesForAction('xml_mask'),
      on_parse_error: 'null',
    });
    expect(seedTransformParamsForAction('regex_mask', null)).toEqual({
      regex_rules: defaultRegexRules(),
      replace_all: true,
      on_no_match: 'null',
    });
    expect(seedTransformParamsForAction('redact', { scale: 5 })).toBeNull();
  });

  it('validates custom_categorical in mock validateTransformParams when params or entries are missing/invalid', () => {
    expect(
      validateTransformParams('custom_categorical', 'lower-env', 'public', null, 'col'),
    ).toMatch(/transform_params\.values/i);
    expect(
      validateTransformParams('custom_categorical', 'lower-env', 'public', undefined, 'col'),
    ).toMatch(/transform_params\.values/i);
    expect(
      validateTransformParams('custom_categorical', 'lower-env', 'public', { values: [] }, 'col'),
    ).toMatch(/at least one category value/i);
    expect(
      validateTransformParams(
        'custom_categorical',
        'lower-env',
        'public',
        { values: [{ value: '', weight: 1 }] },
        'col',
      ),
    ).toMatch(/must be non-empty/i);
    expect(
      validateTransformParams(
        'custom_categorical',
        'lower-env',
        'public',
        { values: [{ value: 'Gold', weight: 0 }] },
        'col',
      ),
    ).toMatch(/weight must be >= 1/i);
    expect(
      validateTransformParams(
        'custom_categorical',
        'lower-env',
        'public',
        seedTransformParamsForAction('custom_categorical', null),
        'col',
      ),
    ).toBeNull();
  });

  it('sanitizes, summarizes, diffs, and parses consistent_with across supported actions', () => {
    expect(
      sanitizeTransformParamsForAction('noise', {
        noise_mode: 'multiplicative',
        scale: 0.05,
        consistent: true,
        consistent_with: '  account_id  ',
      }),
    ).toEqual({
      noise_mode: 'multiplicative',
      scale: 0.05,
      consistent: true,
      consistent_with: 'account_id',
    });

    // Strips consistent_with when consistent is false on toggleable actions.
    expect(
      sanitizeTransformParamsForAction('character_scramble', {
        preserve_case: true,
        consistent: false,
        consistent_with: 'account_id',
      }),
    ).toEqual({
      preserve_case: true,
      consistent: false,
    });

    // Preserves consistent_with on date_shift and fake, trims whitespace, and keeps consistent unset.
    expect(
      sanitizeTransformParamsForAction('date_shift', {
        max_days: 90,
        consistent: true,
        consistent_with: '  account_id  ',
      }),
    ).toEqual({
      max_days: 90,
      consistent_with: 'account_id',
    });
    expect(
      sanitizeTransformParamsForAction('fake', {
        kind: 'email',
        consistent: false,
        consistent_with: '  patient_id  ',
      }),
    ).toEqual({
      kind: 'email',
      consistent_with: 'patient_id',
    });
    expect(
      sanitizeTransformParamsForAction('fake', {
        kind: 'email',
        consistent_with: '   ',
      }),
    ).toEqual({
      kind: 'email',
    });

    // Trims consistent_with when consistent is true and strips it when false or omitted on categorical/custom_categorical.
    expect(
      sanitizeTransformParamsForAction('categorical', {
        consistent: true,
        consistent_with: '  member_id  ',
        max_categories: 25,
      }),
    ).toEqual({
      consistent: true,
      consistent_with: 'member_id',
      max_categories: 25,
    });
    expect(
      sanitizeTransformParamsForAction('categorical', {
        consistent: false,
        consistent_with: 'member_id',
        max_categories: 25,
      }),
    ).toEqual({
      consistent: false,
      max_categories: 25,
    });
    expect(
      sanitizeTransformParamsForAction('categorical', {
        consistent_with: 'member_id',
      }),
    ).toBeNull();
    expect(
      sanitizeTransformParamsForAction('custom_categorical', {
        values: [{ value: 'Gold', weight: 2 }],
        consistent: true,
        consistent_with: '  household_id  ',
      }),
    ).toEqual({
      values: [{ value: 'Gold', weight: 2 }],
      consistent: true,
      consistent_with: 'household_id',
    });
    expect(
      sanitizeTransformParamsForAction('custom_categorical', {
        values: [{ value: 'Gold', weight: 2 }],
        consistent: false,
        consistent_with: 'household_id',
      }),
    ).toEqual({
      values: [{ value: 'Gold', weight: 2 }],
      consistent: false,
    });
    expect(
      sanitizeTransformParamsForAction('custom_categorical', {
        values: [{ value: 'Gold', weight: 2 }],
        consistent: true,
        consistent_with: '   ',
      }),
    ).toEqual({
      values: [{ value: 'Gold', weight: 2 }],
      consistent: true,
    });

    // Parameter summary includes `keyed by <column>`.
    expect(
      summarizeColumnParams({
        column: 'billing_amount',
        action: 'noise',
        key_name: 'finance-noise-key',
        transform_params: {
          noise_mode: 'multiplicative',
          scale: 0.05,
          min: 0,
          max: 50000,
          consistent: true,
          consistent_with: 'account_id',
        },
      }),
    ).toBe('±5% · [0, 50000] · keyed by account_id');

    expect(
      summarizeColumnParams({
        column: 'plan_tier',
        action: 'custom_categorical',
        transform_params: {
          values: [
            { value: 'Gold', weight: 60 },
            { value: 'Silver', weight: 30 },
            { value: 'Bronze', weight: 10 },
          ],
          consistent: true,
          consistent_with: 'account_id',
        },
      }),
    ).toBe('3 values · Consistent · keyed by account_id');

    expect(
      formatTransformParamsForDiff({
        consistent: true,
        consistent_with: 'account_id',
      }),
    ).toEqual(['consistent=true', 'consistent_with=account_id']);

    // Policy JSON import accepts valid consistent_with and rejects blank values.
    const validImport = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Invoices',
            columns: [
              {
                column: 'billing_amount',
                action: 'noise',
                classification: 'phi.direct',
                key_name: 'finance-noise-key',
                transform_params: {
                  noise_mode: 'multiplicative',
                  scale: 0.05,
                  consistent: true,
                  consistent_with: 'account_id',
                },
              },
            ],
            rows: [],
          },
        ],
      }),
    );
    expect(validImport.ok).toBe(true);

    const blankImport = parsePolicyImportJson(
      JSON.stringify({
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Invoices',
            columns: [
              {
                column: 'billing_amount',
                action: 'noise',
                classification: 'phi.direct',
                transform_params: {
                  noise_mode: 'multiplicative',
                  scale: 0.05,
                  consistent: true,
                  consistent_with: '   ',
                },
              },
            ],
            rows: [],
          },
        ],
      }),
    );
    expect(blankImport.ok).toBe(false);
  });

  it('strips legacy consistent_with from presets and preserves compatible target bindings', () => {
    expect(actionSupportsConsistentWith('date_shift', null)).toBe(true);
    expect(actionSupportsConsistentWith('fake', { kind: 'full_name' })).toBe(true);
    expect(actionSupportsConsistentWith('noise', { consistent: true })).toBe(true);
    expect(actionSupportsConsistentWith('noise', { consistent: false })).toBe(false);
    expect(actionSupportsConsistentWith('redact', null)).toBe(false);

    expect(getConsistentWithFromParams({ max_days: 60, consistent_with: '  account_id  ' })).toBe(
      'account_id',
    );
    expect(getConsistentWithFromParams({ max_days: 60 })).toBeNull();

    expect(stripConsistentWithFromParams({ max_days: 60, consistent_with: 'account_id' })).toEqual({
      max_days: 60,
    });
    expect(stripConsistentWithFromParams({ consistent_with: 'account_id' })).toBeNull();

    // Never copies legacy consistent_with from preset onto a target without one.
    expect(
      applyPresetTransformParams(
        'date_shift',
        { max_days: 60, consistent_with: 'account_id' },
        null,
      ),
    ).toEqual({ max_days: 60 });

    // Preserves target column's existing consistent_with when new action supports it.
    expect(
      applyPresetTransformParams(
        'date_shift',
        { max_days: 60, consistent_with: 'account_id' },
        { max_days: 30, consistent_with: 'member_id' },
      ),
    ).toEqual({ max_days: 60, consistent_with: 'member_id' });

    // Preserves target consistent_with on toggleable action only when consistent === true.
    expect(
      applyPresetTransformParams(
        'noise',
        { noise_mode: 'additive', scale: 5, consistent: true },
        { max_days: 30, consistent_with: 'member_id' },
      ),
    ).toEqual({ noise_mode: 'additive', scale: 5, consistent: true, consistent_with: 'member_id' });

    expect(
      applyPresetTransformParams(
        'noise',
        { noise_mode: 'additive', scale: 5, consistent: false },
        { max_days: 30, consistent_with: 'member_id' },
      ),
    ).toEqual({ noise_mode: 'additive', scale: 5, consistent: false });

    // Drops target consistent_with when switching to an unsupported action.
    expect(
      applyPresetTransformParams(
        'redact',
        { mask_char: '*', keep_last: 4 },
        { max_days: 30, consistent_with: 'member_id' },
      ),
    ).toEqual({ mask_char: '*', keep_last: 4 });
  });

  it('validates Rust regex patterns with inline flags, Unicode property escapes, and linear-time restrictions', () => {
    // Accepts Rust inline flags, scoped flag groups, and Rust named capture groups.
    expect(validateRustRegexPattern('(?i)(?:^|_)(?:member_mrn|chart_id)(?:$|_)')).toBeNull();
    expect(validateRustRegexPattern('(?-i)MRN_[0-9]+')).toBeNull();
    expect(validateRustRegexPattern('(?im)^patient_id$')).toBeNull();
    expect(validateRustRegexPattern('(?i:mrn|chart)_(?-i:ID)')).toBeNull();
    expect(validateRustRegexPattern('(?P<id>member_mrn|chart_id)')).toBeNull();

    // Accepts Unicode property escapes inside and outside character classes.
    expect(validateRustRegexPattern('\\p{L}+_id')).toBeNull();
    expect(validateRustRegexPattern('[\\p{L}_]+\\P{ASCII}?')).toBeNull();
    expect(validateRustRegexPattern('(?i)\\p{Letter}+_mrn')).toBeNull();

    // Rejects invalid Unicode property names when /u is active.
    expect(validateRustRegexPattern('\\p{DefinitelyNotAUnicodeProperty}')).toMatch(
      /invalid regular expression/i,
    );

    // Rejects lookaheads and lookbehinds outside character classes, but allows them inside [...].
    expect(validateRustRegexPattern('(?=mrn)mrn_id')).toMatch(/lookahead/i);
    expect(validateRustRegexPattern('(?!test_)mrn_id')).toMatch(/lookahead/i);
    expect(validateRustRegexPattern('(?<=patient_)id')).toMatch(/lookbehind/i);
    expect(validateRustRegexPattern('(?<!tmp_)id')).toMatch(/lookbehind/i);
    expect(validateRustRegexPattern('[(?=a)]+')).toBeNull();

    // Rejects numbered and named backreferences outside character classes, but allows escaped \\1 or [\1].
    expect(validateRustRegexPattern('(mrn)_\\1')).toMatch(/backreference/i);
    expect(validateRustRegexPattern('(?<id>mrn)_\\k<id>')).toMatch(/backreference/i);
    expect(validateRustRegexPattern('\\\\1_literal')).toBeNull();
    expect(validateRustRegexPattern('[\\1]+')).toBeNull();

    // Returns plain-language syntax errors for malformed patterns.
    expect(validateRustRegexPattern('(?:^|_)(member_mrn')).toMatch(/missing closing parenthesis/i);
    expect(validateRustRegexPattern('[[broken')).toMatch(/unclosed bracket/i);
    expect(validateRustRegexPattern('member_mrn)')).toMatch(/unmatched closing parenthesis/i);
  });

  it('handles nested brackets, leading ]/^], escaped brackets, and trailing backslashes consistently across regex helpers', () => {
    // Leading `]` and `^]` inside character classes do not prematurely close the class.
    expect(validateRustRegexPattern('[]?=]+')).toBeNull();
    expect(validateRustRegexPattern('[^](?=a)]+')).toBeNull();
    expect(inspectRegexPattern('[^](a)]([0-9]+)')).toEqual({
      valid: true,
      captureGroupCount: 1,
      topLevelCaptureIndices: [1],
    });
    expect(compileRustRegexForJs('[^](?i)]a')).toBeNull();
    expect(compileRustRegexForJs('[^]a](?i)b')?.flags).toBe('i');
    expect(compileRustRegexForJs('[]a](?i)b')?.flags).toBe('i');

    // Nested brackets keep inner tokens inside the character class until all depths close.
    expect(validateRustRegexPattern('[[(?=a)]]+')).toBeNull();
    expect(inspectRegexPattern('[[(a)]]([0-9]+)')).toEqual({
      valid: true,
      captureGroupCount: 1,
      topLevelCaptureIndices: [1],
    });
    expect(compileRustRegexForJs('[[(?i)]]abc')?.flags).toBe('');

    // Escaped brackets inside character classes stay literal and do not alter nesting depth.
    expect(validateRustRegexPattern('[\\]](?=a)')).toMatch(/lookahead/i);
    expect(validateRustRegexPattern('[\\[](?=a)')).toMatch(/lookahead/i);
    expect(inspectRegexPattern('[\\]]([0-9]+)')).toEqual({
      valid: true,
      captureGroupCount: 1,
      topLevelCaptureIndices: [1],
    });
    expect(inspectRegexPattern('[\\[]([0-9]+)')).toEqual({
      valid: true,
      captureGroupCount: 1,
      topLevelCaptureIndices: [1],
    });
    expect(compileRustRegexForJs('[\\]](?i)abc')?.flags).toBe('i');

    // Trailing backslashes do not skip out of bounds and still surface syntax errors.
    expect(validateRustRegexPattern('member_mrn\\')).toMatch(/invalid regular expression/i);
    expect(validateRustRegexPattern('[abc\\')).toMatch(/invalid regular expression/i);
    expect(inspectRegexPattern('([0-9]+)\\')).toMatchObject({ valid: false });
    expect(inspectRegexPattern('([0-9]+)[abc\\')).toMatchObject({ valid: false });
    expect(compileRustRegexForJs('abc\\')).toBeNull();
    expect(compileRustRegexForJs('[abc\\')).toBeNull();
  });

  it('supports sequential_integer and random_number labels, seeding, sanitization, summary, and validation', () => {
    expect(LEAF_COLUMN_ACTIONS).toContain('sequential_integer');
    expect(LEAF_COLUMN_ACTIONS).toContain('random_number');
    expect(formatColumnActionLabel('sequential_integer')).toBe('Sequential integer');
    expect(formatColumnActionLabel('random_number')).toBe('Random number');

    expect(actionSupportsKeyName('sequential_integer')).toBe(false);
    expect(actionSupportsKeyName('random_number')).toBe(false);
    expect(actionSupportsKeyName('random_number', { consistent: true })).toBe(true);

    expect(seedTransformParamsForAction('sequential_integer', null)).toEqual({
      start: 0,
      step: 1,
      preserve_nulls: true,
    });
    expect(seedTransformParamsForAction('random_number', null)).toEqual({
      min: 0,
      max: 100,
      preserve_nulls: true,
    });

    expect(
      sanitizeTransformParamsForAction('sequential_integer', {
        start: 1000,
        step: 5,
        preserve_nulls: false,
        min: 0,
      }),
    ).toEqual({
      start: 1000,
      step: 5,
      preserve_nulls: false,
    });

    expect(
      sanitizeTransformParamsForAction('random_number', {
        min: 0,
        max: 100,
        consistent: true,
        consistent_with: '  patient_mrn  ',
        preserve_nulls: true,
        start: 10,
      }),
    ).toEqual({
      min: 0,
      max: 100,
      consistent: true,
      consistent_with: 'patient_mrn',
      preserve_nulls: true,
    });

    expect(
      summarizeColumnParams({
        column: 'encounter_id',
        action: 'sequential_integer',
        transform_params: { start: 1000, step: 1, preserve_nulls: true },
      }),
    ).toBe('start: 1000, step: 1');

    expect(
      summarizeColumnParams({
        column: 'risk_score',
        action: 'random_number',
        key_name: 'prod-phi-hmac-v2',
        transform_params: {
          min: 0,
          max: 100,
          consistent: true,
          consistent_with: 'patient_mrn',
          preserve_nulls: true,
        },
      }),
    ).toBe('0..100, keyed · prod-phi-hmac-v2 · keyed by patient_mrn');

    expect(
      validateTransformParams(
        'sequential_integer',
        'lower-env',
        'phi.direct',
        { start: 0, step: 0 },
        'encounter_id',
      ),
    ).toMatch(/step must be an integer >= 1/i);
    expect(
      validateTransformParams(
        'sequential_integer',
        'lower-env',
        'phi.direct',
        { start: 1000, step: 1, preserve_nulls: true },
        'encounter_id',
      ),
    ).toBeNull();

    expect(
      validateTransformParams(
        'random_number',
        'lower-env',
        'phi.direct',
        { min: 100, max: 100 },
        'risk_score',
      ),
    ).toMatch(/strictly less than max/i);
    expect(
      validateTransformParams(
        'random_number',
        'lower-env',
        'secret',
        { min: 0, max: 100, consistent: true, preserve_nulls: true },
        'risk_score',
      ),
    ).toBeNull();
  });

  it('sanitizes, strips for presets, and preserves active column partition_by for categorical', () => {
    expect(
      sanitizeTransformParamsForAction('categorical', {
        max_categories: 256,
        partition_by: [' department ', 'age_band', 'department', '  '],
        max_partitions: 512,
      }),
    ).toEqual({
      max_categories: 256,
      partition_by: ['department', 'age_band'],
      max_partitions: 512,
    });

    // Presets strip table-scoped partition_by while keeping max_categories and max_partitions.
    expect(
      stripConsistentWithFromParams({
        max_categories: 256,
        partition_by: ['department', 'age_band'],
        max_partitions: 512,
      }),
    ).toEqual({
      max_categories: 256,
      max_partitions: 512,
    });

    // Applying a categorical preset preserves the active column's partition_by binding.
    expect(
      applyPresetTransformParams(
        'categorical',
        { max_categories: 128, max_partitions: 1024, partition_by: ['legacy_col'] },
        { partition_by: ['department'] },
      ),
    ).toEqual({
      max_categories: 128,
      max_partitions: 1024,
      partition_by: ['department'],
    });
  });

  it('sanitizes DP categorical params and seeds DP defaults on lower-env PHI columns', () => {
    expect(
      sanitizeTransformParamsForAction('categorical', {
        differential_privacy: true,
        dp_epsilon: 1.5,
        dp_min_category_count: 20,
      }),
    ).toEqual({
      differential_privacy: true,
      dp_epsilon: 1.5,
      dp_min_category_count: 20,
    });

    // When differential_privacy is false/omitted, dp_epsilon and dp_min_category_count are stripped.
    expect(
      sanitizeTransformParamsForAction('categorical', {
        differential_privacy: false,
        dp_epsilon: 1.5,
        dp_min_category_count: 20,
      }),
    ).toBeNull();

    // Selecting categorical on phi.direct in lower-env seeds lower-env-safe DP defaults.
    expect(
      seedTransformParamsForAction('categorical', null, {
        environment: 'lower-env',
        classification: 'phi.direct',
      }),
    ).toEqual({
      differential_privacy: true,
      dp_epsilon: 1.0,
      dp_min_category_count: 15,
    });
  });

  it('seeds template params with an empty expression instead of silently substituting REDACTED', () => {
    expect(seedTransformParamsForAction('template', null)).toEqual({
      template: '',
      preserve_nulls: true,
      on_null_reference: 'empty',
    });

    expect(
      seedTransformParamsForAction('template', {
        template: '',
        preserve_nulls: false,
        on_null_reference: 'propagate_null',
      }),
    ).toEqual({
      template: '',
      preserve_nulls: false,
      on_null_reference: 'propagate_null',
    });

    expect(
      seedTransformParamsForAction('template', {
        template: '{{ first_name | downcase }}@internal.test',
        preserve_nulls: true,
        on_null_reference: 'empty',
      }),
    ).toEqual({
      template: '{{ first_name | downcase }}@internal.test',
      preserve_nulls: true,
      on_null_reference: 'empty',
    });
  });

  it('deep-clones params in stripConsistentWithFromParams without mutating the input or nested arrays', () => {
    const input: TransformParams = {
      consistent_with: 'account_id',
      partition_by: ['department', 'region'],
      path_rules: [
        {
          path: '$.patient.dob',
          action: 'date_shift',
          transform_params: {
            max_days: 30,
            consistent_with: 'member_id',
          },
        },
        {
          path: '$.patient.only_binding',
          action: 'date_shift',
          transform_params: {
            consistent_with: 'member_id',
          },
        },
      ],
      regex_rules: [
        {
          pattern: '^ID-([0-9]+)$',
          groups: [
            {
              action: 'date_shift',
              transform_params: {
                max_days: 14,
                consistent_with: 'encounter_id',
              },
            },
          ],
        },
      ],
    };
    const snapshot = structuredClone(input);

    const stripped = stripConsistentWithFromParams(input);

    expect(stripped).toEqual({
      path_rules: [
        {
          path: '$.patient.dob',
          action: 'date_shift',
          transform_params: {
            max_days: 30,
          },
        },
        {
          path: '$.patient.only_binding',
          action: 'date_shift',
        },
      ],
      regex_rules: [
        {
          pattern: '^ID-([0-9]+)$',
          groups: [
            {
              action: 'date_shift',
              transform_params: {
                max_days: 14,
              },
            },
          ],
        },
      ],
    });
    expect(input).toEqual(snapshot);
    expect(stripped).not.toBe(input);
    expect(stripped?.path_rules).not.toBe(input.path_rules);
    expect(stripped?.path_rules?.[0]).not.toBe(input.path_rules?.[0]);
    expect(stripped?.regex_rules).not.toBe(input.regex_rules);
    expect(stripped?.regex_rules?.[0]?.groups).not.toBe(input.regex_rules?.[0]?.groups);

    // Mutating the returned nested arrays/objects must not affect the original input.
    stripped?.path_rules?.push({
      path: '$.extra',
      action: 'redact',
    });
    if (stripped?.regex_rules?.[0]?.groups[0]?.transform_params) {
      stripped.regex_rules[0].groups[0].transform_params.max_days = 999;
    }
    expect(input).toEqual(snapshot);
  });

  describe('validateFindAndReplaceParams and mock parity', () => {
    it('requires non-empty find while allowing empty replace for text deletion', () => {
      const emptyLiteral = validateFindAndReplaceParams({
        find: '',
        replace: '',
        use_regex: false,
      });
      expect(emptyLiteral.valid).toBe(false);
      expect(emptyLiteral.findError).toMatch(/find text is required/i);
      expect(emptyLiteral.replaceError).toBeNull();

      const emptyRegex = validateFindAndReplaceParams({
        find: '',
        replace: '',
        use_regex: true,
      });
      expect(emptyRegex.valid).toBe(false);
      expect(emptyRegex.findError).toMatch(/regular expression pattern is required/i);
      expect(emptyRegex.replaceError).toBeNull();

      const deleteMatch = validateFindAndReplaceParams({
        find: 'prod.example.test',
        replace: '',
        use_regex: false,
      });
      expect(deleteMatch).toEqual({ findError: null, replaceError: null, valid: true });
    });

    it('accepts Rust inline flags and named captures while rejecting lookarounds and backreferences', () => {
      expect(
        validateFindAndReplaceParams({
          find: '(?i)prod\\.(?P<env>[a-z]+)\\.example',
          replace: 'staging.example',
          use_regex: true,
        }),
      ).toEqual({ findError: null, replaceError: null, valid: true });

      const lookahead = validateFindAndReplaceParams({
        find: '(?=prod)prod\\.example',
        replace: 'staging.example',
        use_regex: true,
      });
      expect(lookahead.valid).toBe(false);
      expect(lookahead.findError).toMatch(/lookahead/i);

      const lookbehind = validateFindAndReplaceParams({
        find: '(?<=https://)prod\\.example',
        replace: 'staging.example',
        use_regex: true,
      });
      expect(lookbehind.valid).toBe(false);
      expect(lookbehind.findError).toMatch(/lookbehind/i);

      const numericBackref = validateFindAndReplaceParams({
        find: '(prod)\\1',
        replace: 'staging',
        use_regex: true,
      });
      expect(numericBackref.valid).toBe(false);
      expect(numericBackref.findError).toMatch(/backreferences/i);

      const namedBackref = validateFindAndReplaceParams({
        find: '(?P<word>prod)\\k<word>',
        replace: 'staging',
        use_regex: true,
      });
      expect(namedBackref.valid).toBe(false);
      expect(namedBackref.findError).toMatch(/backreferences/i);
    });

    it('enforces UTF-8 byte limits for literal find (4096), regex find (1024), and replace (4096)', () => {
      // 'é' is 2 UTF-8 bytes (1 UTF-16 code unit): 2048 * 2 = 4096 bytes.
      const literalAtLimit = 'é'.repeat(2048);
      const literalOverLimit = `${literalAtLimit}a`;
      expect(
        validateFindAndReplaceParams({
          find: literalAtLimit,
          replace: literalAtLimit,
          use_regex: false,
        }),
      ).toEqual({ findError: null, replaceError: null, valid: true });

      const literalTooLong = validateFindAndReplaceParams({
        find: literalOverLimit,
        replace: literalOverLimit,
        use_regex: false,
      });
      expect(literalTooLong.valid).toBe(false);
      expect(literalTooLong.findError).toMatch(/4096 bytes/i);
      expect(literalTooLong.replaceError).toMatch(/4096 bytes/i);

      // 'é' * 512 = 1024 UTF-8 bytes (exact regex limit); +1 ASCII char = 1025 bytes.
      const regexAtLimit = 'é'.repeat(512);
      const regexOverLimit = `${regexAtLimit}a`;
      expect(
        validateFindAndReplaceParams({
          find: regexAtLimit,
          replace: '',
          use_regex: true,
        }),
      ).toEqual({ findError: null, replaceError: null, valid: true });

      const regexTooLong = validateFindAndReplaceParams({
        find: regexOverLimit,
        replace: '',
        use_regex: true,
      });
      expect(regexTooLong.valid).toBe(false);
      expect(regexTooLong.findError).toMatch(/1024 bytes/i);
    });

    it('detects invalid top-level and nested find_and_replace sub-rules via getFindAndReplaceValidationError', () => {
      expect(
        getFindAndReplaceValidationError('find_and_replace', {
          find: '',
          replace: '',
          use_regex: false,
        }),
      ).toMatch(/find text is required/i);

      expect(
        getFindAndReplaceValidationError('json_mask', {
          path_rules: [
            {
              path: '$.host',
              action: 'find_and_replace',
              transform_params: { find: '(?=bad)', replace: 'x', use_regex: true },
            },
          ],
          on_parse_error: 'null',
        }),
      ).toMatch(/lookahead/i);

      expect(
        getFindAndReplaceValidationError('html_mask', {
          path_rules: [
            {
              path: '//span/@data-host',
              action: 'find_and_replace',
              transform_params: { find: '(?=bad)', replace: 'x', use_regex: true },
            },
          ],
          on_parse_error: 'null',
        }),
      ).toMatch(/lookahead/i);

      expect(
        getFindAndReplaceValidationError('csv_mask', {
          index_rules: [
            {
              index: 0,
              action: 'find_and_replace',
              transform_params: { find: '', replace: 'x', use_regex: false },
            },
          ],
          on_parse_error: 'null',
        }),
      ).toMatch(/find text is required/i);

      expect(
        getFindAndReplaceValidationError('csv_mask', {
          index_rules: [],
          default_rule: {
            action: 'find_and_replace',
            transform_params: { find: 'a', replace: 'x'.repeat(4097), use_regex: false },
          },
          on_parse_error: 'null',
        }),
      ).toMatch(/4096 bytes/i);

      expect(
        getFindAndReplaceValidationError('regex_mask', {
          regex_rules: [
            {
              pattern: 'host=([a-z]+)',
              groups: [
                {
                  action: 'find_and_replace',
                  transform_params: { find: 'a', replace: 'x'.repeat(4097), use_regex: false },
                },
              ],
            },
          ],
          replace_all: true,
          on_no_match: 'null',
        }),
      ).toMatch(/4096 bytes/i);

      expect(
        getFindAndReplaceValidationError('find_and_replace', {
          find: '(?i)prod',
          replace: 'staging',
          use_regex: true,
        }),
      ).toBeNull();
    });

    it('keeps mock validateTransformParams aligned with Rust regex and 4096-byte limits', () => {
      expect(
        validateTransformParams(
          'find_and_replace',
          'prod-analytics',
          'public',
          { find: '(?i)prod', replace: 'staging', use_regex: true },
          'dbo.hosts.url',
        ),
      ).toBeNull();

      expect(
        validateTransformParams(
          'find_and_replace',
          'prod-analytics',
          'public',
          { find: '(?=prod)prod', replace: 'staging', use_regex: true },
          'dbo.hosts.url',
        ),
      ).toMatch(/lookahead/i);

      expect(
        validateTransformParams(
          'find_and_replace',
          'prod-analytics',
          'public',
          { find: 'é'.repeat(2049), replace: 'x', use_regex: false },
          'dbo.hosts.url',
        ),
      ).toMatch(/literal `find` exceeds maximum of 4096 bytes/i);

      expect(
        validateTransformParams(
          'find_and_replace',
          'prod-analytics',
          'public',
          { find: 'prod', replace: 'é'.repeat(2049), use_regex: false },
          'dbo.hosts.url',
        ),
      ).toMatch(/`replace` exceeds maximum of 4096 bytes/i);
    });
  });

  it('seeds, sanitizes, and summarizes csv_mask and html_mask transform params', () => {
    const htmlSeed = seedTransformParamsForAction('html_mask', null, {
      environment: 'lower-env',
      classification: 'phi.direct',
    });
    expect(htmlSeed?.path_rules?.length).toBeGreaterThan(0);
    expect(htmlSeed?.path_rules?.[0]?.path.startsWith('/')).toBe(true);
    expect(htmlSeed?.on_parse_error).toBe('null');
    expect(
      summarizeColumnParams({
        column: 'clinical_note_html',
        action: 'html_mask',
        transform_params: htmlSeed,
      }),
    ).toContain('1 path');

    const csvSeed = seedTransformParamsForAction('csv_mask', null, {
      environment: 'lower-env',
      classification: 'phi.direct',
    });
    expect(csvSeed?.delimiter).toBe(',');
    expect(csvSeed?.quote_char).toBe('"');
    expect(csvSeed?.index_rules?.length).toBeGreaterThan(0);
    expect(csvSeed?.on_parse_error).toBe('null');
    expect(
      summarizeColumnParams({
        column: 'billing_csv',
        action: 'csv_mask',
        transform_params: csvSeed,
      }),
    ).toContain('1 field');

    const sanitizedCsv = sanitizeTransformParamsForAction('csv_mask', {
      delimiter: '|',
      quote_char: '"',
      preserve_quotes: true,
      index_rules: [
        {
          index: 1,
          action: 'redact',
          transform_params: { mask_char: '*', keep_last: 4, max_days: 90 },
        },
      ],
      default_rule: {
        action: 'tokenize',
        key_name: 'k1',
      },
      on_parse_error: 'redact',
      max_days: 30,
    });
    expect(sanitizedCsv).toEqual({
      delimiter: '|',
      quote_char: '"',
      preserve_quotes: true,
      index_rules: [
        {
          index: 1,
          action: 'redact',
          transform_params: { mask_char: '*', keep_last: 4 },
        },
      ],
      default_rule: {
        action: 'tokenize',
        key_name: 'k1',
      },
      on_parse_error: 'redact',
    });

    const sanitizedTsvUnquoted = sanitizeTransformParamsForAction('csv_mask', {
      delimiter: '\t',
      quote_char: '',
      preserve_quotes: true,
      index_rules: [
        { index: 0, action: 'redact', transform_params: { mask_char: '*', keep_last: 4 } },
      ],
      on_parse_error: 'null',
    });
    expect(sanitizedTsvUnquoted?.delimiter).toBe('\t');
    expect(sanitizedTsvUnquoted?.quote_char).toBe('');
    expect(
      summarizeColumnParams({
        column: 'billing_tsv',
        action: 'csv_mask',
        transform_params: sanitizedTsvUnquoted,
      }),
    ).toContain('delim TAB');
  });

  it('summarizes, sanitizes, formats, and validates event_timestamps rules', () => {
    expect(formatColumnActionLabel('event_timestamps')).toBe('Event Timestamps');
    expect(actionSupportsKeyName('event_timestamps', { consistent: true })).toBe(true);
    expect(actionSupportsKeyName('event_timestamps', { consistent: false })).toBe(false);
    expect(actionSupportsConsistentWith('event_timestamps', { consistent: true })).toBe(true);
    expect(actionSupportsConsistentWith('event_timestamps', { consistent: false })).toBe(false);

    expect(
      summarizeColumnParams({
        column: 'triage_at',
        action: 'event_timestamps',
        transform_params: {
          sequence_group: 'encounter_flow',
          sequence_order: 2,
          partition_by: ['department'],
          consistent: true,
        },
      }),
    ).toBe('encounter_flow · Stage 2 · by department');

    const diffParts = formatTransformParamsForDiff({
      sequence_group: 'encounter_flow',
      sequence_order: 2,
      partition_by: ['department'],
      max_partitions: 1000,
      consistent: true,
      preserve_nulls: false,
    });
    expect(diffParts).toContain('sequence_group=encounter_flow');
    expect(diffParts).toContain('sequence_order=2');

    const sanitized = sanitizeTransformParamsForAction('event_timestamps', {
      sequence_group: 'encounter_flow',
      sequence_order: 2,
      partition_by: ['department', ''],
      max_partitions: 500,
      consistent: true,
      consistent_with: 'patient_id',
      preserve_nulls: true,
      max_days: 90,
    });
    expect(sanitized).toEqual({
      sequence_group: 'encounter_flow',
      sequence_order: 2,
      partition_by: ['department'],
      max_partitions: 500,
      consistent: true,
      consistent_with: 'patient_id',
      preserve_nulls: true,
    });

    // Mock validator accepts valid event_timestamps and rejects unpaired sequence_group
    expect(
      validateTransformParams(
        'event_timestamps',
        'lower-env',
        'phi.quasi',
        { sequence_group: 'encounter_flow', sequence_order: 2, partition_by: ['department'] },
        'dbo.Encounters.triage_at',
      ),
    ).toBeNull();
    expect(
      validateTransformParams(
        'event_timestamps',
        'lower-env',
        'phi.quasi',
        { sequence_group: 'encounter_flow' },
        'dbo.Encounters.triage_at',
      ),
    ).toMatch(/requires both `sequence_group` and `sequence_order`/);
  });

  it('formats csv_mask, find_and_replace, and continuous DP params in formatTransformParamsForDiff including falsy literals', () => {
    expect(
      formatCsvRuleActionForDiff({
        index: 0,
        action: 'tokenize',
        key_name: '  csv-key  ',
        transform_params: { format_preserving: true },
      }),
    ).toBe('tokenize(key=csv-key, fpe=true)');

    expect(
      formatCsvRuleActionForDiff({
        action: 'find_and_replace',
        transform_params: { find: '  foo, bar  ', replace: '', use_regex: false },
      }),
    ).toBe('find_and_replace(find="  foo, bar  ", replace="", use_regex=false)');

    expect(formatCsvRuleActionForDiff({ action: 'null' })).toBe('null');

    expect(
      formatTransformParamsForDiff({
        delimiter: '\t',
        quote_char: '"',
        preserve_quotes: false,
        index_rules: [
          {
            index: 0,
            action: 'redact',
            transform_params: { mask_char: '*', keep_last: 0 },
          },
          {
            index: 2,
            action: 'find_and_replace',
            transform_params: { find: 'secret', replace: '', use_regex: false },
          },
        ],
        default_rule: {
          action: 'tokenize',
          key_name: 'fallback-key',
          transform_params: { format_preserving: false },
        },
        on_parse_error: 'null',
      }),
    ).toEqual([
      'delimiter="\\t"',
      'quote_char="\\""',
      'preserve_quotes=false',
      'index_rules=[0:redact(mask_char=*, keep_last=0), 2:find_and_replace(find="secret", replace="", use_regex=false)]',
      'default_rule=tokenize(key=fallback-key, fpe=false)',
      'on_parse_error=null',
    ]);

    expect(
      formatTransformParamsForDiff({
        find: 'SSN:\\d+',
        replace: '',
        use_regex: true,
        preserve_nulls: false,
      }),
    ).toEqual(['find="SSN:\\\\d+"', 'replace=""', 'use_regex=true', 'preserve_nulls=false']);

    expect(
      formatTransformParamsForDiff({
        differential_privacy: true,
        epsilon: 1.5,
        min_partition_size: 25,
      }),
    ).toEqual(['differential_privacy=true', 'epsilon=1.5', 'min_partition_size=25']);

    expect(
      formatRowOverrideSummary({
        action: 'find_and_replace',
        transform_params: { find: 'old', replace: '', use_regex: false },
      }),
    ).toBe('find_and_replace (find="old", replace="", use_regex=false)');

    expect(
      formatRowOverrideSummary({
        action: 'csv_mask',
        transform_params: {
          delimiter: '|',
          preserve_quotes: false,
          index_rules: [{ index: 0, action: 'null' }],
          default_rule: { action: 'keep' },
        },
      }),
    ).toBe(
      'csv_mask (delimiter="|", preserve_quotes=false, index_rules=[0:null], default_rule=keep)',
    );
  });

  it('detects and strips consistent_with and partition_by recursively inside csv_mask index_rules and default_rule without mutating input', () => {
    expect(
      getConsistentWithFromParams({
        delimiter: ',',
        index_rules: [
          { index: 0, action: 'redact', transform_params: { keep_last: 4 } },
          {
            index: 1,
            action: 'date_shift',
            transform_params: { max_days: 30, consistent_with: '  patient_id  ' },
          },
        ],
      }),
    ).toBe('patient_id');

    expect(
      getConsistentWithFromParams({
        delimiter: ',',
        index_rules: [{ index: 0, action: 'null' }],
        default_rule: {
          action: 'fake',
          transform_params: { kind: 'full_name', consistent_with: 'member_id' },
        },
      }),
    ).toBe('member_id');

    expect(
      getConsistentWithFromParams({
        delimiter: ',',
        index_rules: [{ index: 0, action: 'redact', transform_params: { keep_last: 2 } }],
        default_rule: { action: 'null' },
      }),
    ).toBeNull();

    const csvInput: TransformParams = {
      delimiter: ';',
      quote_char: "'",
      preserve_quotes: false,
      index_rules: [
        {
          index: 0,
          action: 'date_shift',
          transform_params: { max_days: 45, consistent_with: 'patient_id' },
        },
        {
          index: 1,
          action: 'date_shift',
          transform_params: { consistent_with: 'account_id' },
        },
        {
          index: 2,
          action: 'categorical',
          transform_params: { max_categories: 64, partition_by: ['department', 'region'] },
        },
      ],
      default_rule: {
        action: 'categorical',
        transform_params: { partition_by: ['site_id'] },
      },
    };
    const snapshot = structuredClone(csvInput);

    const stripped = stripConsistentWithFromParams(csvInput);

    expect(stripped).toEqual({
      delimiter: ';',
      quote_char: "'",
      preserve_quotes: false,
      index_rules: [
        {
          index: 0,
          action: 'date_shift',
          transform_params: { max_days: 45 },
        },
        {
          index: 1,
          action: 'date_shift',
        },
        {
          index: 2,
          action: 'categorical',
          transform_params: { max_categories: 64 },
        },
      ],
      default_rule: {
        action: 'categorical',
      },
    });
    expect(csvInput).toEqual(snapshot);
    expect(getConsistentWithFromParams(stripped)).toBeNull();
  });

  it('supports geo transform params across label, key support, summary, diff, sanitization, and mock validation', () => {
    expect(formatColumnActionLabel('geo')).toBe('Geo');
    expect(actionSupportsKeyName('geo', { consistent: false })).toBe(false);
    expect(actionSupportsKeyName('geo', { consistent: true })).toBe(true);
    expect(actionSupportsConsistentWith('geo', { consistent: true })).toBe(true);

    expect(
      summarizeColumnParams({
        column: 'home_lat',
        action: 'geo',
        transform_params: {
          role: 'latitude',
          geo_group: 'patient_home',
          grid_size_km: 10,
          min_cell_count: 15,
          consistent: true,
          consistent_with: 'patient_id',
        },
      }),
    ).toBe('Lat (patient_home) · 10 km · min 15 · keyed by patient_id');

    const diffParts = formatTransformParamsForDiff({
      role: 'longitude',
      geo_group: 'patient_home',
      grid_size_km: 10,
      min_cell_count: 15,
      consistent: true,
      preserve_nulls: true,
    });
    expect(diffParts).toContain('role=longitude');
    expect(diffParts).toContain('geo_group=patient_home');
    expect(diffParts).toContain('grid_size_km=10');
    expect(diffParts).toContain('min_cell_count=15');

    const sanitized = sanitizeTransformParamsForAction('geo', {
      role: 'latitude',
      geo_group: 'patient_home',
      grid_size_km: 10,
      min_cell_count: 15,
      consistent: true,
      consistent_with: 'patient_id',
      preserve_nulls: true,
      max_days: 90,
    });
    expect(sanitized).toEqual({
      role: 'latitude',
      geo_group: 'patient_home',
      grid_size_km: 10,
      min_cell_count: 15,
      consistent: true,
      consistent_with: 'patient_id',
      preserve_nulls: true,
    });

    // Mock validator accepts valid geo and rejects missing geo_group or lower-env min_cell_count < 15 on phi.direct
    expect(
      validateTransformParams(
        'geo',
        'lower-env',
        'phi.direct',
        { role: 'latitude', geo_group: 'patient_home', grid_size_km: 10, min_cell_count: 15 },
        'dbo.Patients.home_lat',
      ),
    ).toBeNull();
    expect(
      validateTransformParams(
        'geo',
        'lower-env',
        'phi.direct',
        { role: 'latitude', geo_group: 'patient_home', grid_size_km: 10, min_cell_count: 10 },
        'dbo.Patients.home_lat',
      ),
    ).toMatch(/min_cell_count >= 15/);
    expect(
      validateTransformParams(
        'geo',
        'lower-env',
        'pii',
        { role: 'latitude', geo_group: '', grid_size_km: 10, min_cell_count: 5 },
        'dbo.Patients.home_lat',
      ),
    ).toMatch(/geo_group/);
  });

  it('validates csv_mask delimiters, quote characters, index bounds, duplicates, and rule coverage', () => {
    // Delimiter checks: single non-control char or tab.
    expect(validateCsvDelimiter(',')).toBeNull();
    expect(validateCsvDelimiter('\t')).toBeNull();
    expect(validateCsvDelimiter('|')).toBeNull();
    expect(validateCsvDelimiter('')).toMatch(/single non-control character \(or tab\)/i);
    expect(validateCsvDelimiter('||')).toMatch(/single non-control character \(or tab\)/i);
    expect(validateCsvDelimiter('\n')).toMatch(/single non-control character \(or tab\)/i);
    expect(validateCsvDelimiter('\r')).toMatch(/single non-control character \(or tab\)/i);
    expect(validateCsvDelimiter('\u0000')).toMatch(/single non-control character \(or tab\)/i);
    expect(validateCsvDelimiter('\u001f')).toMatch(/single non-control character \(or tab\)/i);

    // Quote checks: empty string disables quoting; otherwise single non-control char != delimiter.
    expect(validateCsvQuoteChar('', ',')).toBeNull();
    expect(validateCsvQuoteChar('"', ',')).toBeNull();
    expect(validateCsvQuoteChar("'", '\t')).toBeNull();
    expect(validateCsvQuoteChar('""', ',')).toMatch(/single non-control character/i);
    expect(validateCsvQuoteChar('\t', ',')).toMatch(/single non-control character/i);
    expect(validateCsvQuoteChar('\r', ',')).toMatch(/single non-control character/i);
    expect(validateCsvQuoteChar('\n', ',')).toMatch(/single non-control character/i);
    expect(validateCsvQuoteChar('\u0000', ',')).toMatch(/single non-control character/i);
    expect(validateCsvQuoteChar(',', ',')).toMatch(/differ from delimiter/i);
    expect(validateCsvQuoteChar('^', '^')).toMatch(/differ from delimiter/i);

    // Valid defaults with one index rule.
    expect(
      validateCsvMaskParams({
        index_rules: [{ index: 0, action: 'redact', transform_params: { keep_last: 4 } }],
      }),
    ).toEqual({
      delimiterError: null,
      quoteError: null,
      rulesError: null,
      indexErrors: {},
      firstInvalidIndexPos: null,
      firstError: null,
      valid: true,
    });

    // Valid tab delimiter + disabled quote ("") + default_rule only.
    expect(
      validateCsvMaskParams({
        delimiter: '\t',
        quote_char: '',
        index_rules: [],
        default_rule: { action: 'null' },
      }),
    ).toMatchObject({ valid: true, firstError: null });

    // Empty rules without default_rule fails.
    const emptyRules = validateCsvMaskParams({
      delimiter: ',',
      quote_char: '"',
      index_rules: [],
    });
    expect(emptyRules.valid).toBe(false);
    expect(emptyRules.rulesError).toMatch(/at least one field index rule/i);
    expect(emptyRules.firstError).toBe(emptyRules.rulesError);

    // Exceeding MAX_CSV_INDEX_RULES fails.
    const tooManyRules = validateCsvMaskParams({
      index_rules: Array.from({ length: MAX_CSV_INDEX_RULES + 1 }, (_, i) => ({
        index: i,
        action: 'null',
      })),
    });
    expect(tooManyRules.valid).toBe(false);
    expect(tooManyRules.rulesError).toMatch(/at most 64/i);

    // Out-of-range and non-integer indices fail.
    const badIndices = validateCsvMaskParams({
      index_rules: [
        { index: 0, action: 'null' },
        { index: -1, action: 'null' },
        { index: MAX_CSV_FIELD_INDEX, action: 'null' },
        { index: 1.5, action: 'null' },
      ],
    });
    expect(badIndices.valid).toBe(false);
    expect(badIndices.firstInvalidIndexPos).toBe(1);
    expect(badIndices.indexErrors[0]).toBeUndefined();
    expect(badIndices.indexErrors[1]).toMatch(/integer between 0 and 1023/i);
    expect(badIndices.indexErrors[2]).toMatch(/integer between 0 and 1023/i);
    expect(badIndices.indexErrors[3]).toMatch(/integer between 0 and 1023/i);

    // Duplicate field indices flag all colliding positions.
    const dupIndices = validateCsvMaskParams({
      index_rules: [
        { index: 2, action: 'null' },
        { index: 5, action: 'null' },
        { index: 2, action: 'redact' },
      ],
    });
    expect(dupIndices.valid).toBe(false);
    expect(dupIndices.firstInvalidIndexPos).toBe(0);
    expect(dupIndices.indexErrors[0]).toBe('Duplicate field index 2.');
    expect(dupIndices.indexErrors[1]).toBeUndefined();
    expect(dupIndices.indexErrors[2]).toBe('Duplicate field index 2.');

    // Quote equal to delimiter fails even when delimiter is default.
    const matchingQuote = validateCsvMaskParams({
      delimiter: ';',
      quote_char: ';',
      index_rules: [{ index: 0, action: 'null' }],
    });
    expect(matchingQuote.valid).toBe(false);
    expect(matchingQuote.quoteError).toMatch(/differ from delimiter/i);
    expect(matchingQuote.firstError).toBe(matchingQuote.quoteError);
  });

  it('supports unique_email fake kind and custom email_domain validation, sanitization, summary, and diff', () => {
    expect(FAKE_KINDS).toContain('unique_email');
    expect(formatFakeKind('unique_email')).toBe('Unique email');
    expect(isEmailFakeKind('email')).toBe(true);
    expect(isEmailFakeKind('unique_email')).toBe(true);
    expect(isEmailFakeKind('full_name')).toBe(false);
    expect(isEmailFakeKind(undefined)).toBe(false);

    expect(validateEmailDomain('qa.example.test')).toBeNull();
    expect(validateEmailDomain('  QA.Example.Test  ')).toBeNull();
    expect(validateEmailDomain('sub-1.corp.example.com')).toBeNull();
    expect(validateEmailDomain('')).not.toBeNull();
    expect(validateEmailDomain('   ')).not.toBeNull();
    expect(validateEmailDomain('bad domain')).not.toBeNull();
    expect(validateEmailDomain('user@example.com')).not.toBeNull();
    expect(validateEmailDomain('localhost')).not.toBeNull();
    expect(validateEmailDomain('-bad.example.com')).not.toBeNull();
    expect(validateEmailDomain('bad..example.com')).not.toBeNull();
    expect(validateEmailDomain(`${'a'.repeat(250)}.com`)).not.toBeNull();

    expect(
      sanitizeTransformParamsForAction('fake', {
        kind: 'unique_email',
        email_domain: '  QA.Example.Test  ',
        link_group: 'patient_identity',
      }),
    ).toEqual({
      kind: 'unique_email',
      email_domain: 'qa.example.test',
      link_group: 'patient_identity',
    });

    expect(
      sanitizeTransformParamsForAction('fake', {
        kind: 'full_name',
        email_domain: 'qa.example.test',
      }),
    ).toEqual({
      kind: 'full_name',
    });

    expect(
      summarizeColumnParams({
        column: 'email',
        action: 'fake',
        transform_params: {
          kind: 'unique_email',
          email_domain: 'qa.example.test',
        },
      }),
    ).toBe('Unique email · qa.example.test');

    expect(
      summarizeColumnParams({
        column: 'email',
        action: 'fake',
        transform_params: {
          kind: 'email',
          email_domain: 'qa.example.test',
          link_group: 'patient_identity',
        },
      }),
    ).toBe('Email · qa.example.test · patient_identity');

    expect(
      formatTransformParamsForDiff({
        kind: 'unique_email',
        email_domain: 'qa.example.test',
      }),
    ).toEqual(['kind=unique_email', 'email_domain=qa.example.test']);

    expect(
      validateTransformParams(
        'fake',
        'lower-env',
        'phi.direct',
        { kind: 'unique_email', email_domain: 'qa.example.test' },
        'dbo.Patients.email',
      ),
    ).toBeNull();
    expect(
      validateTransformParams(
        'fake',
        'lower-env',
        'phi.direct',
        { kind: 'unique_email', email_domain: 'bad domain' },
        'dbo.Patients.email',
      ),
    ).toMatch(/email_domain|valid/i);
    expect(
      validateTransformParams(
        'fake',
        'lower-env',
        'phi.direct',
        { kind: 'full_name', email_domain: 'qa.example.test' },
        'dbo.Patients.name',
      ),
    ).toMatch(/email_domain/i);
  });

  it('seeds json_mask path rules from the highest-priority discovered JSON leaf path', () => {
    const schema: JsonColumnSchema = {
      table_ref: 'dbo.Patients',
      column_name: 'intake_notes',
      sampled_rows: 10,
      parse_error_rows: 0,
      truncated: false,
      nodes: [
        {
          path: '$',
          parent_path: null,
          key: '$',
          depth: 0,
          value_types: ['object'],
          present_count: 10,
          frequency: 1,
          is_leaf: false,
          masked_samples: [],
          sensitivity_hint: null,
        },
        {
          path: '$.meta.source',
          parent_path: '$',
          key: 'source',
          depth: 2,
          value_types: ['string'],
          present_count: 10,
          frequency: 1,
          is_leaf: true,
          masked_samples: ['E**'],
          sensitivity_hint: null,
        },
        {
          path: '$.member.email',
          parent_path: '$',
          key: 'email',
          depth: 2,
          value_types: ['string'],
          present_count: 9,
          frequency: 0.9,
          is_leaf: true,
          masked_samples: ['a***@e***.org'],
          sensitivity_hint: 'phi.direct',
        },
        {
          path: '$.member.dob',
          parent_path: '$',
          key: 'dob',
          depth: 2,
          value_types: ['string'],
          present_count: 8,
          frequency: 0.8,
          is_leaf: true,
          masked_samples: ['19**-**-**'],
          sensitivity_hint: 'phi.quasi',
        },
      ],
      sample_documents: [],
    };

    expect(pickPriorityDiscoveredJsonPath(schema)).toBe('$.member.email');
    expect(pickPriorityDiscoveredJsonPath(schema, new Set(['$.member.email']))).toBe(
      '$.member.dob',
    );
    expect(defaultPathRulesForAction('json_mask', undefined, schema)[0]!.path).toBe(
      '$.member.email',
    );
    expect(defaultPathRuleForAction('json_mask', undefined, undefined, schema).path).toBe(
      '$.member.email',
    );
    // Falls back cleanly when no discovered schema is available.
    expect(defaultPathRulesForAction('json_mask', undefined, null)[0]!.path).toBe('$.patient.ssn');
  });

  it('supports random_boolean labels, seeding, sanitizing, summarizing, diff formatting, and validation', () => {
    expect(formatColumnActionLabel('random_boolean')).toBe('Random boolean');
    expect(LEAF_COLUMN_ACTIONS).toContain('random_boolean');
    expect(POLICY_COLUMN_ACTIONS).toContain('random_boolean');
    expect(isLowerEnvLeafActionBlocked('random_boolean')).toBe(false);
    expect(allowedLowerEnvLeafActions()).toContain('random_boolean');

    expect(actionSupportsKeyName('random_boolean', null)).toBe(false);
    expect(actionSupportsKeyName('random_boolean', { consistent: false })).toBe(false);
    expect(actionSupportsKeyName('random_boolean', { consistent: true })).toBe(true);
    expect(actionSupportsConsistentWith('random_boolean', null)).toBe(false);
    expect(actionSupportsConsistentWith('random_boolean', { consistent: true })).toBe(true);

    expect(seedTransformParamsForAction('random_boolean', null)).toEqual({
      percent_true: 50,
      preserve_nulls: true,
    });

    expect(
      sanitizeTransformParamsForAction('random_boolean', {
        percent_true: 30,
        consistent: true,
        consistent_with: '  patient_id  ',
        preserve_nulls: false,
        min: 1,
        max: 10,
      }),
    ).toEqual({
      percent_true: 30,
      consistent: true,
      consistent_with: 'patient_id',
      preserve_nulls: false,
    });

    expect(
      sanitizeTransformParamsForAction('random_boolean', {
        percent_true: 25,
        consistent: false,
        consistent_with: 'patient_id',
      }),
    ).toEqual({
      percent_true: 25,
      consistent: false,
    });

    expect(
      summarizeColumnParams({
        column: 'is_vip_patient',
        action: 'random_boolean',
        transform_params: { percent_true: 30 },
      }),
    ).toBe('30% true');

    expect(
      summarizeColumnParams({
        column: 'is_vip_patient',
        action: 'random_boolean',
        transform_params: { percent_true: 75, consistent: true, preserve_nulls: false },
      }),
    ).toBe('75% true, keyed · overwrite nulls');

    expect(
      formatTransformParamsForDiff({
        percent_true: 30,
        consistent: true,
        preserve_nulls: false,
      }),
    ).toEqual(['consistent=true', 'preserve_nulls=false', 'percent_true=30']);

    expect(
      validateTransformParams(
        'random_boolean',
        'lower-env',
        'phi.direct',
        { percent_true: 30, preserve_nulls: true },
        'dbo.Patients.is_vip_patient',
      ),
    ).toBeNull();

    expect(
      validateTransformParams(
        'random_boolean',
        'lower-env',
        'phi.direct',
        { percent_true: -1 },
        'dbo.Patients.is_vip_patient',
      ),
    ).toMatch(/percent_true/i);

    expect(
      validateTransformParams(
        'random_boolean',
        'lower-env',
        'phi.direct',
        { percent_true: 100.5 },
        'dbo.Patients.is_vip_patient',
      ),
    ).toMatch(/percent_true/i);
  });

  it('splits COMPOSITE_LEAF_ACTIONS from LEAF_COLUMN_ACTIONS by excluding integer_key while keeping top-level and array_map support', () => {
    expect(LEAF_COLUMN_ACTIONS).toContain('integer_key');
    expect(ARRAY_MAP_ELEMENT_ACTIONS).toContain('integer_key');
    expect(COMPOSITE_LEAF_ACTIONS).not.toContain('integer_key');
    expect(COMPOSITE_LEAF_ACTIONS).toEqual(
      LEAF_COLUMN_ACTIONS.filter((action) => action !== 'integer_key'),
    );

    expect(isCompositeLeafActionSupported('integer_key')).toBe(false);
    expect(isCompositeLeafActionSupported('json_mask')).toBe(false);
    expect(isCompositeLeafActionSupported('array_map')).toBe(false);
    expect(isCompositeLeafActionSupported('tokenize')).toBe(true);
    expect(isCompositeLeafActionSupported('redact')).toBe(true);

    // Lower-env and regex composite selectors never expose integer_key in any environment.
    expect(allowedLowerEnvLeafActions()).not.toContain('integer_key');
    expect(
      allowedLowerEnvLeafActions({ environment: 'lower-env', classification: 'phi.direct' }),
    ).not.toContain('integer_key');
    expect(
      allowedLowerEnvLeafActions({ environment: 'lower-env', classification: 'secret' }),
    ).not.toContain('integer_key');
    expect(
      allowedRegexGroupActions({ environment: 'lower-env', classification: 'public' }),
    ).not.toContain('integer_key');
  });

  describe('validateIntegerKeyBounds and getIntegerKeyValidationError', () => {
    it('resolves native ranges for Int8, Int16, Int32, Int64, and UInt8 case-insensitively', () => {
      expect(getIntegerKeyNativeRange('Int8')).toEqual({ type: 'Int8', min: -128n, max: 127n });
      expect(getIntegerKeyNativeRange('int16')).toEqual({
        type: 'Int16',
        min: -32768n,
        max: 32767n,
      });
      expect(getIntegerKeyNativeRange('Int32')).toEqual({
        type: 'Int32',
        min: -2147483648n,
        max: 2147483647n,
      });
      expect(getIntegerKeyNativeRange('Int64')).toEqual({
        type: 'Int64',
        min: -9223372036854775808n,
        max: 9223372036854775807n,
      });
      expect(getIntegerKeyNativeRange('uint8')).toEqual({ type: 'UInt8', min: 0n, max: 255n });
      expect(getIntegerKeyNativeRange('Utf8')).toBeNull();
      expect(getIntegerKeyNativeRange(null)).toBeNull();
    });

    it('validates whole-integer syntax, blank min defaulting to 1, and effMin <= max', () => {
      expect(validateIntegerKeyBounds({ minDraft: '', maxDraft: '' }).error).toBeNull();
      expect(validateIntegerKeyBounds({ minDraft: '1.5', maxDraft: '10' }).error).toBe(
        'Minimum value must be a whole integer.',
      );
      expect(validateIntegerKeyBounds({ minDraft: '1', maxDraft: '10.2' }).error).toBe(
        'Maximum value must be a whole integer.',
      );
      expect(validateIntegerKeyBounds({ minDraft: '50', maxDraft: '10' }).error).toBe(
        'Minimum value must be less than or equal to maximum value.',
      );
      expect(validateIntegerKeyBounds({ minDraft: '', maxDraft: '0' }).error).toBe(
        'Blank minimum defaults to 1, so maximum value must be at least 1.',
      );
      expect(validateIntegerKeyBounds({ minDraft: '', maxDraft: '-5' }).error).toBe(
        'Blank minimum defaults to 1, so maximum value must be at least 1.',
      );
      expect(validateIntegerKeyBounds({ minDraft: '-10', maxDraft: '0' }).error).toBeNull();
    });

    it('enforces native bit-width bounds using BigInt without Int64 precision loss', () => {
      // UInt8: [0, 255]
      expect(
        validateIntegerKeyBounds({ minDraft: '0', maxDraft: '255', columnLogicalType: 'UInt8' })
          .error,
      ).toBeNull();
      expect(
        validateIntegerKeyBounds({ minDraft: '-1', maxDraft: '10', columnLogicalType: 'UInt8' })
          .error,
      ).toContain('outside native UInt8 range [0, 255]');
      expect(
        validateIntegerKeyBounds({ minDraft: '1', maxDraft: '300', columnLogicalType: 'UInt8' })
          .error,
      ).toContain('outside native UInt8 range [0, 255]');

      // Int8: [-128, 127]
      expect(
        validateIntegerKeyBounds({ minDraft: '-128', maxDraft: '127', columnLogicalType: 'Int8' })
          .error,
      ).toBeNull();
      expect(
        validateIntegerKeyBounds({ minDraft: '-129', maxDraft: '10', columnLogicalType: 'Int8' })
          .error,
      ).toContain('outside native Int8 range [-128, 127]');
      expect(
        validateIntegerKeyBounds({ minDraft: '1', maxDraft: '128', columnLogicalType: 'Int8' })
          .error,
      ).toContain('outside native Int8 range [-128, 127]');

      // Int16: [-32768, 32767]
      expect(
        validateIntegerKeyBounds({
          minDraft: '-32768',
          maxDraft: '32767',
          columnLogicalType: 'Int16',
        }).error,
      ).toBeNull();
      expect(
        validateIntegerKeyBounds({ minDraft: '1', maxDraft: '32768', columnLogicalType: 'Int16' })
          .error,
      ).toContain('outside native Int16 range [-32768, 32767]');

      // Int32: [-2147483648, 2147483647]
      expect(
        validateIntegerKeyBounds({
          minDraft: '-2147483648',
          maxDraft: '2147483647',
          columnLogicalType: 'Int32',
        }).error,
      ).toBeNull();
      expect(
        validateIntegerKeyBounds({
          minDraft: '1',
          maxDraft: '2147483648',
          columnLogicalType: 'Int32',
        }).error,
      ).toContain('outside native Int32 range [-2147483648, 2147483647]');

      // Int64: [-9223372036854775808, 9223372036854775807] (beyond JS MAX_SAFE_INTEGER)
      const int64Valid = validateIntegerKeyBounds({
        minDraft: '-9223372036854775808',
        maxDraft: '9223372036854775807',
        columnLogicalType: 'Int64',
      });
      expect(int64Valid.error).toBeNull();
      expect(int64Valid.parsedMin).toBe(-9223372036854775808n);
      expect(int64Valid.parsedMax).toBe(9223372036854775807n);

      expect(
        validateIntegerKeyBounds({
          minDraft: '-9223372036854775809',
          maxDraft: '10',
          columnLogicalType: 'Int64',
        }).error,
      ).toContain('outside native Int64 range [-9223372036854775808, 9223372036854775807]');
      expect(
        validateIntegerKeyBounds({
          minDraft: '1',
          maxDraft: '9223372036854775808',
          columnLogicalType: 'Int64',
        }).error,
      ).toContain('outside native Int64 range [-9223372036854775808, 9223372036854775807]');
    });

    it('emits a columnTypeWarning for unsupported column types and skips column checks when omitted', () => {
      const utf8Result = validateIntegerKeyBounds({
        minDraft: '1',
        maxDraft: '100',
        columnLogicalType: 'Utf8',
      });
      expect(utf8Result.error).toBeNull();
      expect(utf8Result.nativeRange).toBeNull();
      expect(utf8Result.columnTypeWarning).toContain('Column type Utf8 is not supported');

      const presetResult = validateIntegerKeyBounds({
        minDraft: '1',
        maxDraft: '300',
      });
      expect(presetResult.error).toBeNull();
      expect(presetResult.columnTypeWarning).toBeNull();
      expect(presetResult.nativeRange).toBeNull();
    });

    it('validates committed params via getIntegerKeyValidationError', () => {
      expect(getIntegerKeyValidationError('tokenize', { min_int: 50, max_int: 10 })).toBeNull();
      expect(getIntegerKeyValidationError('integer_key', { min_int: 50, max_int: 10 })).toBe(
        'Minimum value must be less than or equal to maximum value.',
      );
      expect(getIntegerKeyValidationError('integer_key', { max_int: 300 }, 'UInt8')).toContain(
        'outside native UInt8 range [0, 255]',
      );
    });

    it('identifies key-required actions via actionRequiresKeyName', () => {
      expect(actionRequiresKeyName('character_substitution')).toBe(true);
      expect(actionRequiresKeyName('integer_key')).toBe(true);
      expect(actionRequiresKeyName('tokenize')).toBe(false);
      expect(actionRequiresKeyName('fake')).toBe(false);
      expect(actionRequiresKeyName('date_shift')).toBe(false);
      expect(actionRequiresKeyName('redact')).toBe(false);
      expect(actionRequiresKeyName('keep')).toBe(false);
    });
  });

  describe('validateCompositeLeafRule and collectCompositeLeafValidationIssues parity with validate_composite_leaf_rule', () => {
    it('accepts valid configurations for every supported composite leaf action', () => {
      const validByAction: Partial<
        Record<ColumnAction, { key_name?: string; transform_params?: TransformParams | null }>
      > = {
        keep: {},
        drop: {},
        null: {},
        redact: { transform_params: { mask_char: '*', keep_last: 4 } },
        tokenize: { key_name: 'patient-key' },
        fake: {
          key_name: 'patient-key',
          transform_params: { kind: 'email', email_domain: 'qa.example.test' },
        },
        date_shift: { key_name: 'patient-key', transform_params: { max_days: 90 } },
        generalize: { transform_params: { mode: { bucket: 10 } } },
        cast: { transform_params: { target_type: 'utf8' } },
        character_scramble: {
          key_name: 'patient-key',
          transform_params: { consistent: true, preserve_case: true },
        },
        character_substitution: { key_name: 'patient-key' },
        find_and_replace: {
          transform_params: { find: 'SSN', replace: 'MASK', use_regex: false },
        },
        noise: {
          key_name: 'patient-key',
          transform_params: {
            noise_mode: 'additive',
            scale: 5,
            min: 0,
            max: 100,
            consistent: true,
          },
        },
        constant: { transform_params: { value: 'REDACTED', preserve_nulls: true } },
        custom_categorical: {
          transform_params: {
            values: [
              { value: 'Gold', weight: 2 },
              { value: 'Silver', weight: 1 },
            ],
          },
        },
        sequential_integer: { transform_params: { start: 1, step: 1 } },
        random_number: { transform_params: { min: 0, max: 100 } },
        random_boolean: { transform_params: { percent_true: 50 } },
        random_timestamp: {
          transform_params: {
            start_timestamp: '2024-01-01T00:00:00Z',
            end_timestamp: '2025-01-01T00:00:00Z',
          },
        },
      };

      for (const action of COMPOSITE_LEAF_ACTIONS) {
        const config = validByAction[action];
        expect(config, `missing test fixture for ${action}`).toBeDefined();
        const result = validateCompositeLeafRule({ action, ...config });
        expect(result.valid, `expected ${action} to be valid, got ${result.firstError}`).toBe(true);
        expect(result.firstError).toBeNull();
      }
    });

    it('enforces required key_name, unsupported key_name, and MAX_KEY_NAME_BYTES', () => {
      // Missing required key on character_substitution
      const missingKey = validateCompositeLeafRule({ action: 'character_substitution' });
      expect(missingKey.valid).toBe(false);
      expect(missingKey.keyError).toMatch(/Select a tokenization key/i);

      // Whitespace-only key on character_substitution
      const blankKey = validateCompositeLeafRule({
        action: 'character_substitution',
        key_name: '   ',
      });
      expect(blankKey.valid).toBe(false);
      expect(blankKey.keyError).toMatch(/Select a tokenization key/i);

      // Unsupported key_name on redact or non-consistent noise
      const unsupportedRedact = validateCompositeLeafRule({ action: 'redact', key_name: 'k1' });
      expect(unsupportedRedact.valid).toBe(false);
      expect(unsupportedRedact.keyError).toMatch(/does not accept a key reference/i);

      const unsupportedNoise = validateCompositeLeafRule({
        action: 'noise',
        key_name: 'k1',
        transform_params: { scale: 5, consistent: false },
      });
      expect(unsupportedNoise.valid).toBe(false);
      expect(unsupportedNoise.keyError).toMatch(/does not accept a key reference/i);

      // Oversized key_name (> 128 UTF-8 bytes)
      const oversizedKey = validateCompositeLeafRule({
        action: 'tokenize',
        key_name: 'k'.repeat(MAX_KEY_NAME_BYTES + 1),
      });
      expect(oversizedKey.valid).toBe(false);
      expect(oversizedKey.keyError).toContain(`${MAX_KEY_NAME_BYTES} bytes`);
    });

    it('rejects invalid parameters for custom_categorical, random_number, random_timestamp, find_and_replace, fake, and other leaf actions', () => {
      // custom_categorical
      expect(validateCompositeLeafRule({ action: 'custom_categorical' }).paramError).toMatch(
        /at least one category value/i,
      );
      expect(
        validateCompositeLeafRule({
          action: 'custom_categorical',
          transform_params: { values: [] },
        }).paramError,
      ).toMatch(/at least one category value/i);
      expect(
        validateCompositeLeafRule({
          action: 'custom_categorical',
          transform_params: { values: [{ value: '', weight: 1 }] },
        }).paramError,
      ).toMatch(/must be non-empty/i);
      expect(
        validateCompositeLeafRule({
          action: 'custom_categorical',
          transform_params: { values: [{ value: 'A', weight: 0 }] },
        }).paramError,
      ).toMatch(/weight must be an integer >= 1/i);
      expect(
        validateCompositeLeafRule({
          action: 'custom_categorical',
          transform_params: {
            values: Array.from({ length: MAX_CUSTOM_CATEGORIES + 1 }, (_, i) => ({
              value: `v${i}`,
              weight: 1,
            })),
          },
        }).paramError,
      ).toContain(`${MAX_CUSTOM_CATEGORIES}`);

      // random_number
      expect(validateCompositeLeafRule({ action: 'random_number' }).paramError).toMatch(
        /finite Min/i,
      );
      expect(
        validateCompositeLeafRule({
          action: 'random_number',
          transform_params: { min: 10, max: 10 },
        }).paramError,
      ).toMatch(/strictly less than Max/i);

      // random_timestamp
      expect(validateCompositeLeafRule({ action: 'random_timestamp' }).paramError).toMatch(
        /Start \(inclusive\) and End \(exclusive\)/i,
      );
      expect(
        validateCompositeLeafRule({
          action: 'random_timestamp',
          transform_params: {
            start_timestamp: '2026-01-01T00:00:00Z',
            end_timestamp: '2025-01-01T00:00:00Z',
          },
        }).paramError,
      ).toMatch(/strictly earlier/i);

      // find_and_replace
      expect(validateCompositeLeafRule({ action: 'find_and_replace' }).paramError).toMatch(
        /Find text is required/i,
      );
      expect(
        validateCompositeLeafRule(
          { action: 'find_and_replace' },
          { requireFindAndReplaceParams: false },
        ).valid,
      ).toBe(true);
      expect(
        validateCompositeLeafRule({
          action: 'find_and_replace',
          transform_params: { find: '(?=bad)', replace: 'X', use_regex: true },
        }).paramError,
      ).toMatch(/lookahead/i);

      // fake
      expect(
        validateCompositeLeafRule({
          action: 'fake',
          transform_params: { kind: 'first_name', email_domain: 'qa.example.test' },
        }).paramError,
      ).toMatch(/requires fake kind "email" or "unique_email"/i);
      expect(
        validateCompositeLeafRule({
          action: 'fake',
          transform_params: { kind: 'unique_email', email_domain: 'bad domain@!' },
        }).paramError,
      ).toMatch(/Email domain/i);

      // redact, noise, random_boolean, date_shift, generalize, sequential_integer
      expect(
        validateCompositeLeafRule({
          action: 'redact',
          transform_params: { keep_last: MAX_REDACT_KEEP_LAST + 1 },
        }).paramError,
      ).toContain(`${MAX_REDACT_KEEP_LAST}`);
      expect(
        validateCompositeLeafRule(
          { action: 'redact', transform_params: { keep_last: 5 } },
          { columnContext: { environment: 'lower-env', classification: 'phi.direct' } },
        ).paramError,
      ).toMatch(/<= 4 in lower-env/i);
      expect(
        validateCompositeLeafRule({
          action: 'noise',
          transform_params: { scale: 0 },
        }).paramError,
      ).toMatch(/strictly greater than 0/i);
      expect(
        validateCompositeLeafRule({
          action: 'random_boolean',
          transform_params: { percent_true: 150 },
        }).paramError,
      ).toMatch(/between 0 and 100/i);
      expect(
        validateCompositeLeafRule({
          action: 'date_shift',
          transform_params: { max_days: 0 },
        }).paramError,
      ).toMatch(/at least 1/i);
      expect(
        validateCompositeLeafRule({
          action: 'generalize',
          transform_params: { mode: { bucket: 1 } },
        }).paramError,
      ).toMatch(/at least 2/i);
      expect(
        validateCompositeLeafRule({
          action: 'sequential_integer',
          transform_params: { step: 0 },
        }).paramError,
      ).toMatch(/at least 1/i);
    });

    it('recursively collects structured locations across path_rules, index_rules, default_rule, regex_rules.groups, and array_map', () => {
      const jsonIssues = collectCompositeLeafValidationIssues('json_mask', {
        path_rules: [
          { path: '$.patient.ssn', action: 'character_substitution' },
          {
            path: '$.patient.score',
            action: 'random_number',
            transform_params: { min: 5, max: 5 },
          },
        ],
      });
      expect(jsonIssues).toHaveLength(2);
      expect(jsonIssues[0]?.location).toBe('path_rules[0] ($.patient.ssn)');
      expect(jsonIssues[1]?.location).toBe('path_rules[1] ($.patient.score)');

      const csvIssues = collectCompositeLeafValidationIssues('csv_mask', {
        index_rules: [{ index: 3, action: 'custom_categorical', transform_params: { values: [] } }],
        default_rule: { action: 'character_substitution' },
      });
      expect(csvIssues).toHaveLength(2);
      expect(csvIssues[0]?.location).toBe('index_rules[0] (field 3)');
      expect(csvIssues[1]?.location).toBe('default_rule');

      // csv_mask mirrors store.rs:7625,7653 by allowing find_and_replace when transform_params is omitted
      expect(
        collectCompositeLeafValidationIssues('csv_mask', {
          index_rules: [{ index: 0, action: 'find_and_replace' }],
          default_rule: { action: 'find_and_replace' },
        }),
      ).toEqual([]);
      // Explicit invalid transform_params on csv_mask find_and_replace is still rejected
      const csvExplicitFindReplaceIssues = collectCompositeLeafValidationIssues('csv_mask', {
        index_rules: [
          {
            index: 1,
            action: 'find_and_replace',
            transform_params: { find: '', replace: 'X', use_regex: false },
          },
        ],
        default_rule: {
          action: 'find_and_replace',
          transform_params: { find: '', replace: 'Y', use_regex: false },
        },
      });
      expect(csvExplicitFindReplaceIssues).toHaveLength(2);
      expect(csvExplicitFindReplaceIssues[0]?.location).toBe('index_rules[0] (field 1)');
      expect(csvExplicitFindReplaceIssues[1]?.location).toBe('default_rule');

      const regexIssues = collectCompositeLeafValidationIssues('regex_mask', {
        regex_rules: [
          {
            pattern: '([0-9]+)-([a-z]+)',
            groups: [
              { action: 'redact' },
              {
                action: 'fake',
                transform_params: { kind: 'email', email_domain: 'not-a-domain' },
              },
            ],
          },
        ],
      });
      expect(regexIssues).toHaveLength(1);
      expect(regexIssues[0]?.location).toBe('regex_rules[0].groups[1]');

      const arrayMapError = getCompositeLeafValidationError('array_map', {
        element_rule: {
          action: 'xml_mask',
          transform_params: {
            path_rules: [
              {
                path: '/record/ts',
                action: 'random_timestamp',
                transform_params: {
                  start_timestamp: '2026-01-01T00:00:00Z',
                  end_timestamp: '2025-01-01T00:00:00Z',
                },
              },
            ],
          },
        },
      });
      expect(arrayMapError).toContain('element_rule -> path_rules[0] (/record/ts)');
    });
  });
});
