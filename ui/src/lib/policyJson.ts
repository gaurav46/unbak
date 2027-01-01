import type {
  ArrayElementRuleParam,
  ClassificationLabel,
  ColumnAction,
  CustomCategoryValue,
  FakeKind,
  GeneralizeMode,
  IncrementalWriteStrategy,
  LogicalTypeParam,
  NoiseMode,
  NoMatchFallback,
  ParseErrorFallback,
  PathRuleParam,
  PolicyColumnRule,
  PolicyDefinition,
  PolicyExport,
  PolicyIncrementalConfig,
  PolicyRowRule,
  PolicyTableRule,
  PolicyVirtualForeignKey,
  RegexCaptureGroupParam,
  RegexRuleParam,
  RowColumnOverride,
  RowColumnOverrideSpec,
  TransformParams,
} from '../api/types';
import {
  ARRAY_MAP_ELEMENT_ACTIONS,
  COMPOSITE_LEAF_ACTIONS,
  FAKE_KINDS,
  MAX_GEO_GRID_SIZE_KM,
  MAX_GEO_MIN_CELL_COUNT,
  MIN_GEO_GRID_SIZE_KM,
  NO_MATCH_FALLBACKS,
  NOISE_MODES,
  PARSE_ERROR_FALLBACKS,
  SIMPLE_CAST_TYPES,
  isEmailFakeKind,
  validateEmailDomain,
  validateGeoGroupName,
  validateLinkGroupName,
  validateSequenceGroupName,
} from './transformParams';

export const POLICY_COLUMN_ACTIONS: readonly ColumnAction[] = [
  'keep',
  'drop',
  'null',
  'redact',
  'tokenize',
  'integer_key',
  'fake',
  'date_shift',
  'generalize',
  'cast',
  'json_mask',
  'xml_mask',
  'html_mask',
  'csv_mask',
  'character_scramble',
  'character_substitution',
  'regex_mask',
  'find_and_replace',
  'noise',
  'constant',
  'categorical',
  'custom_categorical',
  'sequential_integer',
  'random_number',
  'random_boolean',
  'random_timestamp',
  'template',
  'algebraic',
  'cross_table_sum',
  'continuous',
  'event_timestamps',
  'geo',
  'array_map',
];

export const POLICY_ROW_OVERRIDE_ACTIONS: readonly ColumnAction[] = POLICY_COLUMN_ACTIONS.filter(
  (action) =>
    action !== 'drop' &&
    action !== 'cross_table_sum' &&
    action !== 'event_timestamps' &&
    action !== 'geo',
);

export const POLICY_CLASSIFICATION_LABELS: readonly ClassificationLabel[] = [
  'phi.direct',
  'phi.quasi',
  'pii',
  'secret',
  'confidential',
  'public',
  'free_text_possible_phi',
];

export const MAX_POLICY_IMPORT_BYTES = 1_048_576;

const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const COLUMN_ACTION_SET: ReadonlySet<string> = new Set(POLICY_COLUMN_ACTIONS);
const ROW_OVERRIDE_ACTION_SET: ReadonlySet<string> = new Set(POLICY_ROW_OVERRIDE_ACTIONS);
const CLASSIFICATION_LABEL_SET: ReadonlySet<string> = new Set(POLICY_CLASSIFICATION_LABELS);
const FAKE_KIND_SET: ReadonlySet<string> = new Set(FAKE_KINDS);
const SIMPLE_CAST_TYPE_SET: ReadonlySet<string> = new Set(SIMPLE_CAST_TYPES);
const COMPOSITE_LEAF_ACTION_SET: ReadonlySet<string> = new Set(COMPOSITE_LEAF_ACTIONS);
const ARRAY_MAP_ELEMENT_ACTION_SET: ReadonlySet<string> = new Set(ARRAY_MAP_ELEMENT_ACTIONS);
const PARSE_ERROR_FALLBACK_SET: ReadonlySet<string> = new Set(PARSE_ERROR_FALLBACKS);
const NO_MATCH_FALLBACK_SET: ReadonlySet<string> = new Set(NO_MATCH_FALLBACKS);
const NOISE_MODE_SET: ReadonlySet<string> = new Set(NOISE_MODES);
export const ALLOWED_TRANSFORM_PARAM_KEYS: ReadonlySet<string> = new Set([
  'mask_char',
  'keep_last',
  'format_preserving',
  'min_int',
  'max_int',
  'kind',
  'link_group',
  'role',
  'geo_group',
  'grid_size_km',
  'min_cell_count',
  'email_domain',
  'max_days',
  'generalize_over_89',
  'mode',
  'target_type',
  'path_rules',
  'on_parse_error',
  'preserve_case',
  'consistent',
  'consistent_with',
  'regex_rules',
  'replace_all',
  'on_no_match',
  'find',
  'replace',
  'use_regex',
  'noise_mode',
  'scale',
  'min',
  'max',
  'percent_true',
  'start_timestamp',
  'end_timestamp',
  'value',
  'preserve_nulls',
  'values',
  'max_categories',
  'start',
  'step',
  'partition_by',
  'max_partitions',
  'differential_privacy',
  'dp_epsilon',
  'dp_min_category_count',
  'template',
  'on_null_reference',
  'epsilon',
  'min_partition_size',
  'expression',
  'algebraic_on_null',
  'on_divide_by_zero',
  'child_table',
  'child_column',
  'child_key_columns',
  'parent_key_columns',
  'foreign_key_name',
  'on_empty_group',
  'delimiter',
  'quote_char',
  'preserve_quotes',
  'index_rules',
  'default_rule',
  'sequence_group',
  'sequence_order',
  'element_rule',
  'preserve_null_elements',
  'on_element_error',
]);
const ALLOWED_ROW_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  'action',
  'key_name',
  'transform_params',
  'preset_id',
]);
const ALLOWED_PATH_RULE_KEYS: ReadonlySet<string> = new Set([
  'path',
  'action',
  'key_name',
  'transform_params',
]);
const ALLOWED_REGEX_RULE_KEYS: ReadonlySet<string> = new Set(['pattern', 'groups']);
const ALLOWED_REGEX_GROUP_KEYS: ReadonlySet<string> = new Set([
  'action',
  'key_name',
  'transform_params',
]);
const ALLOWED_ARRAY_ELEMENT_RULE_KEYS: ReadonlySet<string> = new Set([
  'action',
  'key_name',
  'transform_params',
]);

function validateGeneralizeMode(
  raw: unknown,
  context: string,
): { ok: true; value: GeneralizeMode } | { ok: false; error: string } {
  if (
    raw === 'zip3_safe_harbor' ||
    raw === 'year_only' ||
    raw === 'month_only' ||
    raw === 'day_only' ||
    raw === 'hour_only' ||
    raw === 'minute_only' ||
    raw === 'second_only'
  ) {
    return { ok: true, value: raw };
  }
  if (isRecord(raw) && typeof raw.bucket === 'number' && Number.isInteger(raw.bucket)) {
    const keys = Object.keys(raw);
    if (keys.length === 1 && keys[0] === 'bucket') {
      return { ok: true, value: { bucket: raw.bucket } };
    }
  }
  return {
    ok: false,
    error: `Invalid transform_params.mode for ${context}: expected "zip3_safe_harbor", "year_only", "month_only", "day_only", "hour_only", "minute_only", "second_only", or {"bucket": integer}.`,
  };
}

function validateLogicalTypeParam(
  raw: unknown,
  context: string,
): { ok: true; value: LogicalTypeParam } | { ok: false; error: string } {
  if (typeof raw === 'string' && SIMPLE_CAST_TYPE_SET.has(raw)) {
    return { ok: true, value: raw as LogicalTypeParam };
  }
  if (isRecord(raw)) {
    const keys = Object.keys(raw);
    if (keys.length === 1 && keys[0] === 'decimal' && isRecord(raw.decimal)) {
      const { precision, scale } = raw.decimal;
      if (
        typeof precision === 'number' &&
        Number.isInteger(precision) &&
        typeof scale === 'number' &&
        Number.isInteger(scale)
      ) {
        return { ok: true, value: { decimal: { precision, scale } } };
      }
    }
    if (
      keys.length === 1 &&
      keys[0] === 'fixed_size_binary' &&
      typeof raw.fixed_size_binary === 'number' &&
      Number.isInteger(raw.fixed_size_binary)
    ) {
      return { ok: true, value: { fixed_size_binary: raw.fixed_size_binary } };
    }
  }
  return {
    ok: false,
    error: `Invalid transform_params.target_type for ${context}.`,
  };
}

function validateTransformParams(
  raw: unknown,
  context: string,
): { ok: true; value: TransformParams | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (!isRecord(raw)) {
    return {
      ok: false,
      error: `Invalid transform_params for ${context}: expected an object or null.`,
    };
  }
  const params: TransformParams = {};
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || !ALLOWED_TRANSFORM_PARAM_KEYS.has(key)) {
      return {
        ok: false,
        error: `Unknown transform_params field "${key}" for ${context}.`,
      };
    }
  }
  if (raw.mask_char !== undefined && raw.mask_char !== null) {
    if (typeof raw.mask_char !== 'string') {
      return {
        ok: false,
        error: `Invalid transform_params.mask_char for ${context}: expected a string.`,
      };
    }
    params.mask_char = raw.mask_char;
  }
  if (raw.keep_last !== undefined && raw.keep_last !== null) {
    if (
      typeof raw.keep_last !== 'number' ||
      !Number.isInteger(raw.keep_last) ||
      raw.keep_last < 0
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.keep_last for ${context}: expected a non-negative integer.`,
      };
    }
    params.keep_last = raw.keep_last;
  }
  if (raw.format_preserving !== undefined && raw.format_preserving !== null) {
    if (typeof raw.format_preserving !== 'boolean') {
      return {
        ok: false,
        error: `Invalid transform_params.format_preserving for ${context}: expected a boolean.`,
      };
    }
    params.format_preserving = raw.format_preserving;
  }
  if (raw.min_int !== undefined && raw.min_int !== null) {
    if (
      typeof raw.min_int !== 'number' ||
      !Number.isInteger(raw.min_int) ||
      !Number.isSafeInteger(raw.min_int)
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.min_int for ${context}: expected an integer.`,
      };
    }
    params.min_int = raw.min_int;
  }
  if (raw.max_int !== undefined && raw.max_int !== null) {
    if (
      typeof raw.max_int !== 'number' ||
      !Number.isInteger(raw.max_int) ||
      !Number.isSafeInteger(raw.max_int)
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.max_int for ${context}: expected an integer.`,
      };
    }
    params.max_int = raw.max_int;
  }
  if (
    params.min_int !== undefined &&
    params.min_int !== null &&
    params.max_int !== undefined &&
    params.max_int !== null &&
    params.min_int > params.max_int
  ) {
    return {
      ok: false,
      error: `Invalid transform_params for ${context}: min_int (${params.min_int}) must be <= max_int (${params.max_int}).`,
    };
  }
  if (raw.kind !== undefined && raw.kind !== null) {
    if (typeof raw.kind !== 'string' || !FAKE_KIND_SET.has(raw.kind)) {
      return {
        ok: false,
        error: `Invalid transform_params.kind "${describeValue(raw.kind)}" for ${context}.`,
      };
    }
    params.kind = raw.kind as FakeKind;
  }
  if (raw.link_group !== undefined && raw.link_group !== null) {
    if (typeof raw.link_group !== 'string') {
      return {
        ok: false,
        error: `Invalid transform_params.link_group for ${context}: expected a string.`,
      };
    }
    const groupErr = validateLinkGroupName(raw.link_group);
    if (groupErr) {
      return {
        ok: false,
        error: `Invalid transform_params.link_group for ${context}: ${groupErr}`,
      };
    }
    params.link_group = raw.link_group.trim();
  }
  if (raw.role !== undefined && raw.role !== null) {
    if (raw.role !== 'latitude' && raw.role !== 'longitude') {
      return {
        ok: false,
        error: `Invalid transform_params.role "${describeValue(raw.role)}" for ${context}: expected "latitude" or "longitude".`,
      };
    }
    params.role = raw.role;
  }
  if (raw.geo_group !== undefined && raw.geo_group !== null) {
    if (typeof raw.geo_group !== 'string') {
      return {
        ok: false,
        error: `Invalid transform_params.geo_group for ${context}: expected a string.`,
      };
    }
    const geoGroupErr = validateGeoGroupName(raw.geo_group);
    if (geoGroupErr) {
      return {
        ok: false,
        error: `Invalid transform_params.geo_group for ${context}: ${geoGroupErr}`,
      };
    }
    params.geo_group = raw.geo_group.trim();
  }
  if (raw.grid_size_km !== undefined && raw.grid_size_km !== null) {
    if (
      typeof raw.grid_size_km !== 'number' ||
      !Number.isFinite(raw.grid_size_km) ||
      raw.grid_size_km < MIN_GEO_GRID_SIZE_KM ||
      raw.grid_size_km > MAX_GEO_GRID_SIZE_KM
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.grid_size_km for ${context}: expected a finite number between ${MIN_GEO_GRID_SIZE_KM} and ${MAX_GEO_GRID_SIZE_KM}.`,
      };
    }
    params.grid_size_km = raw.grid_size_km;
  }
  if (raw.min_cell_count !== undefined && raw.min_cell_count !== null) {
    if (
      typeof raw.min_cell_count !== 'number' ||
      !Number.isInteger(raw.min_cell_count) ||
      raw.min_cell_count < 1 ||
      raw.min_cell_count > MAX_GEO_MIN_CELL_COUNT
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.min_cell_count for ${context}: expected an integer between 1 and ${MAX_GEO_MIN_CELL_COUNT}.`,
      };
    }
    params.min_cell_count = raw.min_cell_count;
  }
  if (raw.email_domain !== undefined && raw.email_domain !== null) {
    if (typeof raw.email_domain !== 'string') {
      return {
        ok: false,
        error: `Invalid transform_params.email_domain for ${context}: expected a string.`,
      };
    }
    if (!isEmailFakeKind(params.kind)) {
      return {
        ok: false,
        error: `Invalid transform_params.email_domain for ${context}: email_domain is only valid for fake kind "email" or "unique_email".`,
      };
    }
    const domainErr = validateEmailDomain(raw.email_domain);
    if (domainErr) {
      return {
        ok: false,
        error: `Invalid transform_params.email_domain for ${context}: ${domainErr}`,
      };
    }
    params.email_domain = raw.email_domain.trim().toLowerCase();
  }
  if (raw.max_days !== undefined && raw.max_days !== null) {
    if (typeof raw.max_days !== 'number' || !Number.isInteger(raw.max_days) || raw.max_days < 0) {
      return {
        ok: false,
        error: `Invalid transform_params.max_days for ${context}: expected a non-negative integer.`,
      };
    }
    params.max_days = raw.max_days;
  }
  if (raw.generalize_over_89 !== undefined && raw.generalize_over_89 !== null) {
    if (typeof raw.generalize_over_89 !== 'boolean') {
      return {
        ok: false,
        error: `Invalid transform_params.generalize_over_89 for ${context}: expected a boolean.`,
      };
    }
    params.generalize_over_89 = raw.generalize_over_89;
  }
  if (raw.mode !== undefined && raw.mode !== null) {
    const modeRes = validateGeneralizeMode(raw.mode, context);
    if (!modeRes.ok) return modeRes;
    params.mode = modeRes.value;
  }
  if (raw.target_type !== undefined && raw.target_type !== null) {
    const typeRes = validateLogicalTypeParam(raw.target_type, context);
    if (!typeRes.ok) return typeRes;
    params.target_type = typeRes.value;
  }
  if (raw.path_rules !== undefined && raw.path_rules !== null) {
    if (!Array.isArray(raw.path_rules) || raw.path_rules.length === 0) {
      return {
        ok: false,
        error: `Invalid transform_params.path_rules for ${context}: expected a non-empty array.`,
      };
    }
    const rules: PathRuleParam[] = [];
    for (let idx = 0; idx < raw.path_rules.length; idx += 1) {
      const entry: unknown = raw.path_rules[idx];
      const entryCtx = `${context}.path_rules[${idx}]`;
      if (!isRecord(entry)) {
        return {
          ok: false,
          error: `Invalid ${entryCtx}: expected an object.`,
        };
      }
      for (const k of Object.keys(entry)) {
        if (FORBIDDEN_OBJECT_KEYS.has(k) || !ALLOWED_PATH_RULE_KEYS.has(k)) {
          return {
            ok: false,
            error: `Unknown field "${k}" in ${entryCtx}.`,
          };
        }
      }
      if (!isNonEmptyString(entry.path)) {
        return {
          ok: false,
          error: `Invalid ${entryCtx}.path: expected a non-empty string.`,
        };
      }
      if (typeof entry.action !== 'string' || !COMPOSITE_LEAF_ACTION_SET.has(entry.action)) {
        return {
          ok: false,
          error:
            entry.action === 'integer_key'
              ? `Invalid ${entryCtx}.action "integer_key": integer_key is not supported inside composite transforms.`
              : `Invalid ${entryCtx}.action "${describeValue(entry.action)}": expected a supported composite leaf action.`,
        };
      }
      if (!isOptionalNullableString(entry.key_name)) {
        return {
          ok: false,
          error: `Invalid ${entryCtx}.key_name: expected a string or null.`,
        };
      }
      const subParamsRes = validateTransformParams(entry.transform_params, entryCtx);
      if (!subParamsRes.ok) return subParamsRes;
      const rule: PathRuleParam = {
        path: entry.path,
        action: entry.action as ColumnAction,
      };
      if (entry.key_name !== undefined && entry.key_name !== null) {
        rule.key_name = entry.key_name;
      }
      if (subParamsRes.value) {
        rule.transform_params = subParamsRes.value;
      }
      rules.push(rule);
    }
    params.path_rules = rules;
  }
  if (raw.on_parse_error !== undefined && raw.on_parse_error !== null) {
    if (
      typeof raw.on_parse_error !== 'string' ||
      !PARSE_ERROR_FALLBACK_SET.has(raw.on_parse_error)
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.on_parse_error "${describeValue(raw.on_parse_error)}" for ${context}.`,
      };
    }
    params.on_parse_error = raw.on_parse_error as ParseErrorFallback;
  }
  if (raw.element_rule !== undefined && raw.element_rule !== null) {
    const elemCtx = `${context}.element_rule`;
    if (!isRecord(raw.element_rule)) {
      return {
        ok: false,
        error: `Invalid ${elemCtx}: expected an object.`,
      };
    }
    for (const k of Object.keys(raw.element_rule)) {
      if (FORBIDDEN_OBJECT_KEYS.has(k) || !ALLOWED_ARRAY_ELEMENT_RULE_KEYS.has(k)) {
        return {
          ok: false,
          error: `Unknown field "${k}" in ${elemCtx}.`,
        };
      }
    }
    if (
      typeof raw.element_rule.action !== 'string' ||
      !ARRAY_MAP_ELEMENT_ACTION_SET.has(raw.element_rule.action)
    ) {
      return {
        ok: false,
        error: `Invalid ${elemCtx}.action "${describeValue(raw.element_rule.action)}": expected a supported single-pass element action.`,
      };
    }
    if (!isOptionalNullableString(raw.element_rule.key_name)) {
      return {
        ok: false,
        error: `Invalid ${elemCtx}.key_name: expected a string or null.`,
      };
    }
    const subParamsRes = validateTransformParams(raw.element_rule.transform_params, elemCtx);
    if (!subParamsRes.ok) return subParamsRes;
    const elemRule: ArrayElementRuleParam = {
      action: raw.element_rule.action as ColumnAction,
    };
    if (raw.element_rule.key_name !== undefined && raw.element_rule.key_name !== null) {
      elemRule.key_name = raw.element_rule.key_name;
    }
    if (subParamsRes.value) {
      elemRule.transform_params = subParamsRes.value;
    }
    params.element_rule = elemRule;
  }
  if (raw.preserve_null_elements !== undefined && raw.preserve_null_elements !== null) {
    if (typeof raw.preserve_null_elements !== 'boolean') {
      return {
        ok: false,
        error: `Invalid transform_params.preserve_null_elements for ${context}: expected a boolean.`,
      };
    }
    params.preserve_null_elements = raw.preserve_null_elements;
  }
  if (raw.on_element_error !== undefined && raw.on_element_error !== null) {
    if (
      typeof raw.on_element_error !== 'string' ||
      !PARSE_ERROR_FALLBACK_SET.has(raw.on_element_error)
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.on_element_error "${describeValue(raw.on_element_error)}" for ${context}.`,
      };
    }
    params.on_element_error = raw.on_element_error as ParseErrorFallback;
  }
  if (raw.delimiter !== undefined && raw.delimiter !== null) {
    if (typeof raw.delimiter !== 'string' || Array.from(raw.delimiter).length !== 1) {
      return {
        ok: false,
        error: `Invalid transform_params.delimiter for ${context}: expected a single-character string.`,
      };
    }
    params.delimiter = raw.delimiter;
  }
  if (raw.quote_char !== undefined && raw.quote_char !== null) {
    if (typeof raw.quote_char !== 'string' || Array.from(raw.quote_char).length > 1) {
      return {
        ok: false,
        error: `Invalid transform_params.quote_char for ${context}: expected an empty or single-character string.`,
      };
    }
    params.quote_char = raw.quote_char;
  }
  if (raw.preserve_quotes !== undefined && raw.preserve_quotes !== null) {
    if (typeof raw.preserve_quotes !== 'boolean') {
      return {
        ok: false,
        error: `Invalid transform_params.preserve_quotes for ${context}: expected a boolean.`,
      };
    }
    params.preserve_quotes = raw.preserve_quotes;
  }
  if (raw.index_rules !== undefined && raw.index_rules !== null) {
    if (!Array.isArray(raw.index_rules)) {
      return {
        ok: false,
        error: `Invalid transform_params.index_rules for ${context}: expected an array.`,
      };
    }
    const indexRules: NonNullable<TransformParams['index_rules']> = [];
    for (let idx = 0; idx < raw.index_rules.length; idx += 1) {
      const entry: unknown = raw.index_rules[idx];
      const entryCtx = `${context}.index_rules[${idx}]`;
      if (!isRecord(entry)) {
        return {
          ok: false,
          error: `Invalid ${entryCtx}: expected an object.`,
        };
      }
      if (
        typeof entry.index !== 'number' ||
        !Number.isInteger(entry.index) ||
        entry.index < 0 ||
        entry.index >= 1024
      ) {
        return {
          ok: false,
          error: `Invalid ${entryCtx}.index: expected an integer in 0..1023.`,
        };
      }
      if (typeof entry.action !== 'string' || !COMPOSITE_LEAF_ACTION_SET.has(entry.action)) {
        return {
          ok: false,
          error:
            entry.action === 'integer_key'
              ? `Invalid ${entryCtx}.action "integer_key": integer_key is not supported inside composite transforms.`
              : `Invalid ${entryCtx}.action "${describeValue(entry.action)}": expected a supported composite leaf action.`,
        };
      }
      if (!isOptionalNullableString(entry.key_name)) {
        return {
          ok: false,
          error: `Invalid ${entryCtx}.key_name: expected a string or null.`,
        };
      }
      const subParamsRes = validateTransformParams(entry.transform_params, entryCtx);
      if (!subParamsRes.ok) return subParamsRes;
      const rule: NonNullable<TransformParams['index_rules']>[number] = {
        index: entry.index,
        action: entry.action as ColumnAction,
      };
      if (entry.key_name !== undefined && entry.key_name !== null) {
        rule.key_name = entry.key_name;
      }
      if (subParamsRes.value) {
        rule.transform_params = subParamsRes.value;
      }
      indexRules.push(rule);
    }
    params.index_rules = indexRules;
  }
  if (raw.default_rule !== undefined && raw.default_rule !== null) {
    const defCtx = `${context}.default_rule`;
    if (!isRecord(raw.default_rule)) {
      return {
        ok: false,
        error: `Invalid ${defCtx}: expected an object.`,
      };
    }
    if (
      typeof raw.default_rule.action !== 'string' ||
      !COMPOSITE_LEAF_ACTION_SET.has(raw.default_rule.action)
    ) {
      return {
        ok: false,
        error:
          raw.default_rule.action === 'integer_key'
            ? `Invalid ${defCtx}.action "integer_key": integer_key is not supported inside composite transforms.`
            : `Invalid ${defCtx}.action "${describeValue(raw.default_rule.action)}": expected a supported composite leaf action.`,
      };
    }
    if (!isOptionalNullableString(raw.default_rule.key_name)) {
      return {
        ok: false,
        error: `Invalid ${defCtx}.key_name: expected a string or null.`,
      };
    }
    const subParamsRes = validateTransformParams(raw.default_rule.transform_params, defCtx);
    if (!subParamsRes.ok) return subParamsRes;
    const defRule: NonNullable<TransformParams['default_rule']> = {
      action: raw.default_rule.action as ColumnAction,
    };
    if (raw.default_rule.key_name !== undefined && raw.default_rule.key_name !== null) {
      defRule.key_name = raw.default_rule.key_name;
    }
    if (subParamsRes.value) {
      defRule.transform_params = subParamsRes.value;
    }
    params.default_rule = defRule;
  }
  if (raw.preserve_case !== undefined && raw.preserve_case !== null) {
    if (typeof raw.preserve_case !== 'boolean') {
      return {
        ok: false,
        error: `Invalid transform_params.preserve_case for ${context}: expected a boolean.`,
      };
    }
    params.preserve_case = raw.preserve_case;
  }
  if (raw.consistent !== undefined && raw.consistent !== null) {
    if (typeof raw.consistent !== 'boolean') {
      return {
        ok: false,
        error: `Invalid transform_params.consistent for ${context}: expected a boolean.`,
      };
    }
    params.consistent = raw.consistent;
  }
  if (raw.consistent_with !== undefined && raw.consistent_with !== null) {
    if (typeof raw.consistent_with !== 'string' || raw.consistent_with.trim().length === 0) {
      return {
        ok: false,
        error: `Invalid transform_params.consistent_with for ${context}: expected a non-empty column name.`,
      };
    }
    params.consistent_with = raw.consistent_with.trim();
  }
  if (raw.max_categories !== undefined && raw.max_categories !== null) {
    if (
      typeof raw.max_categories !== 'number' ||
      !Number.isInteger(raw.max_categories) ||
      raw.max_categories < 1 ||
      raw.max_categories > 100000
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.max_categories for ${context}: expected an integer between 1 and 100000.`,
      };
    }
    params.max_categories = raw.max_categories;
  }
  if (raw.partition_by !== undefined && raw.partition_by !== null) {
    if (!Array.isArray(raw.partition_by)) {
      return {
        ok: false,
        error: `Invalid transform_params.partition_by for ${context}: expected an array of non-empty column names.`,
      };
    }
    const parsedPartitionBy: string[] = [];
    const seen = new Set<string>();
    for (const entry of raw.partition_by) {
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        return {
          ok: false,
          error: `Invalid transform_params.partition_by for ${context}: expected non-empty column names.`,
        };
      }
      const trimmed = entry.trim();
      if (seen.has(trimmed)) {
        return {
          ok: false,
          error: `Invalid transform_params.partition_by for ${context}: duplicate column "${trimmed}".`,
        };
      }
      seen.add(trimmed);
      parsedPartitionBy.push(trimmed);
    }
    if (parsedPartitionBy.length > 0) {
      params.partition_by = parsedPartitionBy;
    }
  }
  if (raw.max_partitions !== undefined && raw.max_partitions !== null) {
    if (
      typeof raw.max_partitions !== 'number' ||
      !Number.isInteger(raw.max_partitions) ||
      raw.max_partitions < 1 ||
      raw.max_partitions > 10000
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.max_partitions for ${context}: expected an integer between 1 and 10000.`,
      };
    }
    params.max_partitions = raw.max_partitions;
  }
  if (raw.differential_privacy !== undefined && raw.differential_privacy !== null) {
    if (typeof raw.differential_privacy !== 'boolean') {
      return {
        ok: false,
        error: `Invalid transform_params.differential_privacy for ${context}: expected a boolean.`,
      };
    }
    params.differential_privacy = raw.differential_privacy;
  }
  if (raw.dp_epsilon !== undefined && raw.dp_epsilon !== null) {
    if (
      typeof raw.dp_epsilon !== 'number' ||
      !Number.isFinite(raw.dp_epsilon) ||
      raw.dp_epsilon < 0.1 ||
      raw.dp_epsilon > 10.0
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.dp_epsilon for ${context}: expected a finite number between 0.1 and 10.0.`,
      };
    }
    params.dp_epsilon = raw.dp_epsilon;
  }
  if (raw.dp_min_category_count !== undefined && raw.dp_min_category_count !== null) {
    if (
      typeof raw.dp_min_category_count !== 'number' ||
      !Number.isInteger(raw.dp_min_category_count) ||
      raw.dp_min_category_count < 2 ||
      raw.dp_min_category_count > 10000
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.dp_min_category_count for ${context}: expected an integer between 2 and 10000.`,
      };
    }
    params.dp_min_category_count = raw.dp_min_category_count;
  }
  if (
    params.differential_privacy !== true &&
    (params.dp_epsilon !== undefined || params.dp_min_category_count !== undefined)
  ) {
    return {
      ok: false,
      error: `Invalid transform_params for ${context}: dp_epsilon and dp_min_category_count require differential_privacy: true.`,
    };
  }
  if (raw.values !== undefined && raw.values !== null) {
    if (!Array.isArray(raw.values) || raw.values.length === 0 || raw.values.length > 1024) {
      return {
        ok: false,
        error: `Invalid transform_params.values for ${context}: expected a non-empty array of up to 1024 category entries.`,
      };
    }
    const parsedValues: CustomCategoryValue[] = [];
    for (let idx = 0; idx < raw.values.length; idx += 1) {
      const entry: unknown = raw.values[idx];
      const entryCtx = `${context}.values[${idx}]`;
      if (!isRecord(entry)) {
        return {
          ok: false,
          error: `Invalid ${entryCtx}: expected an object.`,
        };
      }
      for (const k of Object.keys(entry)) {
        if (FORBIDDEN_OBJECT_KEYS.has(k) || (k !== 'value' && k !== 'weight')) {
          return {
            ok: false,
            error: `Unknown field "${k}" in ${entryCtx}.`,
          };
        }
      }
      if (typeof entry.value !== 'string') {
        return {
          ok: false,
          error: `Invalid ${entryCtx}.value: expected a string.`,
        };
      }
      const nextEntry: CustomCategoryValue = { value: entry.value };
      if (entry.weight !== undefined && entry.weight !== null) {
        if (
          typeof entry.weight !== 'number' ||
          !Number.isInteger(entry.weight) ||
          entry.weight < 1
        ) {
          return {
            ok: false,
            error: `Invalid ${entryCtx}.weight: expected a positive integer.`,
          };
        }
        nextEntry.weight = entry.weight;
      }
      parsedValues.push(nextEntry);
    }
    params.values = parsedValues;
  }
  if (raw.regex_rules !== undefined && raw.regex_rules !== null) {
    if (!Array.isArray(raw.regex_rules) || raw.regex_rules.length === 0) {
      return {
        ok: false,
        error: `Invalid transform_params.regex_rules for ${context}: expected a non-empty array.`,
      };
    }
    const regexRules: RegexRuleParam[] = [];
    for (let idx = 0; idx < raw.regex_rules.length; idx += 1) {
      const entry: unknown = raw.regex_rules[idx];
      const entryCtx = `${context}.regex_rules[${idx}]`;
      if (!isRecord(entry)) {
        return {
          ok: false,
          error: `Invalid ${entryCtx}: expected an object.`,
        };
      }
      for (const k of Object.keys(entry)) {
        if (FORBIDDEN_OBJECT_KEYS.has(k) || !ALLOWED_REGEX_RULE_KEYS.has(k)) {
          return {
            ok: false,
            error: `Unknown field "${k}" in ${entryCtx}.`,
          };
        }
      }
      if (!isNonEmptyString(entry.pattern)) {
        return {
          ok: false,
          error: `Invalid ${entryCtx}.pattern: expected a non-empty string.`,
        };
      }
      if (!Array.isArray(entry.groups)) {
        return {
          ok: false,
          error: `Invalid ${entryCtx}.groups: expected an array.`,
        };
      }
      const groups: RegexCaptureGroupParam[] = [];
      for (let gIdx = 0; gIdx < entry.groups.length; gIdx += 1) {
        const gEntry: unknown = entry.groups[gIdx];
        const gCtx = `${entryCtx}.groups[${gIdx}]`;
        if (!isRecord(gEntry)) {
          return {
            ok: false,
            error: `Invalid ${gCtx}: expected an object.`,
          };
        }
        for (const k of Object.keys(gEntry)) {
          if (FORBIDDEN_OBJECT_KEYS.has(k) || !ALLOWED_REGEX_GROUP_KEYS.has(k)) {
            return {
              ok: false,
              error: `Unknown field "${k}" in ${gCtx}.`,
            };
          }
        }
        if (typeof gEntry.action !== 'string' || !COMPOSITE_LEAF_ACTION_SET.has(gEntry.action)) {
          return {
            ok: false,
            error:
              gEntry.action === 'integer_key'
                ? `Invalid ${gCtx}.action "integer_key": integer_key is not supported inside composite transforms.`
                : `Invalid ${gCtx}.action "${describeValue(gEntry.action)}": expected a supported composite leaf action.`,
          };
        }
        if (!isOptionalNullableString(gEntry.key_name)) {
          return {
            ok: false,
            error: `Invalid ${gCtx}.key_name: expected a string or null.`,
          };
        }
        const subParamsRes = validateTransformParams(gEntry.transform_params, gCtx);
        if (!subParamsRes.ok) return subParamsRes;
        const group: RegexCaptureGroupParam = {
          action: gEntry.action as ColumnAction,
        };
        if (gEntry.key_name !== undefined && gEntry.key_name !== null) {
          group.key_name = gEntry.key_name;
        }
        if (subParamsRes.value) {
          group.transform_params = subParamsRes.value;
        }
        groups.push(group);
      }
      regexRules.push({ pattern: entry.pattern, groups });
    }
    params.regex_rules = regexRules;
  }
  if (raw.replace_all !== undefined && raw.replace_all !== null) {
    if (typeof raw.replace_all !== 'boolean') {
      return {
        ok: false,
        error: `Invalid transform_params.replace_all for ${context}: expected a boolean.`,
      };
    }
    params.replace_all = raw.replace_all;
  }
  if (raw.on_no_match !== undefined && raw.on_no_match !== null) {
    if (typeof raw.on_no_match !== 'string' || !NO_MATCH_FALLBACK_SET.has(raw.on_no_match)) {
      return {
        ok: false,
        error: `Invalid transform_params.on_no_match "${describeValue(raw.on_no_match)}" for ${context}.`,
      };
    }
    params.on_no_match = raw.on_no_match as NoMatchFallback;
  }
  if (raw.find !== undefined && raw.find !== null) {
    if (typeof raw.find !== 'string') {
      return {
        ok: false,
        error: `Invalid transform_params.find for ${context}: expected a string.`,
      };
    }
    if (new TextEncoder().encode(raw.find).byteLength > 4096) {
      return {
        ok: false,
        error: `Invalid transform_params.find for ${context}: exceeds maximum of 4096 UTF-8 bytes.`,
      };
    }
    params.find = raw.find;
  }
  if (raw.replace !== undefined && raw.replace !== null) {
    if (typeof raw.replace !== 'string') {
      return {
        ok: false,
        error: `Invalid transform_params.replace for ${context}: expected a string.`,
      };
    }
    if (new TextEncoder().encode(raw.replace).byteLength > 4096) {
      return {
        ok: false,
        error: `Invalid transform_params.replace for ${context}: exceeds maximum of 4096 UTF-8 bytes.`,
      };
    }
    params.replace = raw.replace;
  }
  if (raw.use_regex !== undefined && raw.use_regex !== null) {
    if (typeof raw.use_regex !== 'boolean') {
      return {
        ok: false,
        error: `Invalid transform_params.use_regex for ${context}: expected a boolean.`,
      };
    }
    params.use_regex = raw.use_regex;
  }
  if (raw.noise_mode !== undefined && raw.noise_mode !== null) {
    if (typeof raw.noise_mode !== 'string' || !NOISE_MODE_SET.has(raw.noise_mode)) {
      return {
        ok: false,
        error: `Invalid transform_params.noise_mode "${describeValue(raw.noise_mode)}" for ${context}: expected "additive" or "multiplicative".`,
      };
    }
    params.noise_mode = raw.noise_mode as NoiseMode;
  }
  if (raw.scale !== undefined && raw.scale !== null) {
    if (typeof raw.scale !== 'number' || !Number.isFinite(raw.scale) || raw.scale <= 0) {
      return {
        ok: false,
        error: `Invalid transform_params.scale for ${context}: expected a finite number greater than 0.`,
      };
    }
    params.scale = raw.scale;
  }
  if (raw.min !== undefined && raw.min !== null) {
    if (typeof raw.min !== 'number' || !Number.isFinite(raw.min)) {
      return {
        ok: false,
        error: `Invalid transform_params.min for ${context}: expected a finite number.`,
      };
    }
    params.min = raw.min;
  }
  if (raw.max !== undefined && raw.max !== null) {
    if (typeof raw.max !== 'number' || !Number.isFinite(raw.max)) {
      return {
        ok: false,
        error: `Invalid transform_params.max for ${context}: expected a finite number.`,
      };
    }
    params.max = raw.max;
  }
  if (raw.percent_true !== undefined && raw.percent_true !== null) {
    if (
      typeof raw.percent_true !== 'number' ||
      !Number.isFinite(raw.percent_true) ||
      raw.percent_true < 0 ||
      raw.percent_true > 100
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.percent_true for ${context}: expected a finite number between 0 and 100.`,
      };
    }
    params.percent_true = raw.percent_true;
  }
  if (
    params.min !== undefined &&
    params.max !== undefined &&
    params.min !== null &&
    params.max !== null &&
    params.min > params.max
  ) {
    return {
      ok: false,
      error: `Invalid transform_params bounds for ${context}: min (${params.min}) cannot be greater than max (${params.max}).`,
    };
  }
  if (raw.value !== undefined && raw.value !== null) {
    if (typeof raw.value !== 'string') {
      return {
        ok: false,
        error: `Invalid transform_params.value for ${context}: expected a string.`,
      };
    }
    params.value = raw.value;
  }
  if (raw.preserve_nulls !== undefined && raw.preserve_nulls !== null) {
    if (typeof raw.preserve_nulls !== 'boolean') {
      return {
        ok: false,
        error: `Invalid transform_params.preserve_nulls for ${context}: expected a boolean.`,
      };
    }
    params.preserve_nulls = raw.preserve_nulls;
  }
  if (raw.start !== undefined && raw.start !== null) {
    if (typeof raw.start !== 'number' || !Number.isInteger(raw.start)) {
      return {
        ok: false,
        error: `Invalid transform_params.start for ${context}: expected an integer.`,
      };
    }
    params.start = raw.start;
  }
  if (raw.step !== undefined && raw.step !== null) {
    if (typeof raw.step !== 'number' || !Number.isInteger(raw.step) || raw.step < 1) {
      return {
        ok: false,
        error: `Invalid transform_params.step for ${context}: expected a positive integer >= 1.`,
      };
    }
    params.step = raw.step;
  }
  if (raw.template !== undefined && raw.template !== null) {
    if (typeof raw.template !== 'string' || raw.template.length === 0) {
      return {
        ok: false,
        error: `Invalid transform_params.template for ${context}: expected a non-empty string.`,
      };
    }
    params.template = raw.template;
  }
  if (raw.on_null_reference !== undefined && raw.on_null_reference !== null) {
    if (raw.on_null_reference !== 'empty' && raw.on_null_reference !== 'propagate_null') {
      return {
        ok: false,
        error: `Invalid transform_params.on_null_reference "${describeValue(raw.on_null_reference)}" for ${context}: expected "empty" or "propagate_null".`,
      };
    }
    params.on_null_reference = raw.on_null_reference;
  }
  if (raw.epsilon !== undefined && raw.epsilon !== null) {
    if (
      typeof raw.epsilon !== 'number' ||
      !Number.isFinite(raw.epsilon) ||
      raw.epsilon < 0.1 ||
      raw.epsilon > 10.0
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.epsilon for ${context}: expected a finite number between 0.1 and 10.0.`,
      };
    }
    params.epsilon = raw.epsilon;
  }
  if (raw.min_partition_size !== undefined && raw.min_partition_size !== null) {
    if (
      typeof raw.min_partition_size !== 'number' ||
      !Number.isInteger(raw.min_partition_size) ||
      raw.min_partition_size < 2 ||
      raw.min_partition_size > 10000
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.min_partition_size for ${context}: expected an integer between 2 and 10000.`,
      };
    }
    params.min_partition_size = raw.min_partition_size;
  }
  if (
    params.differential_privacy !== true &&
    (params.epsilon !== undefined || params.min_partition_size !== undefined)
  ) {
    return {
      ok: false,
      error: `Invalid transform_params for ${context}: epsilon and min_partition_size require differential_privacy: true.`,
    };
  }
  if (raw.expression !== undefined && raw.expression !== null) {
    if (typeof raw.expression !== 'string' || raw.expression.trim().length === 0) {
      return {
        ok: false,
        error: `Invalid transform_params.expression for ${context}: expected a non-empty string.`,
      };
    }
    params.expression = raw.expression;
  }
  if (raw.algebraic_on_null !== undefined && raw.algebraic_on_null !== null) {
    if (raw.algebraic_on_null !== 'propagate_null' && raw.algebraic_on_null !== 'zero') {
      return {
        ok: false,
        error: `Invalid transform_params.algebraic_on_null "${describeValue(raw.algebraic_on_null)}" for ${context}: expected "propagate_null" or "zero".`,
      };
    }
    params.algebraic_on_null = raw.algebraic_on_null;
  }
  if (raw.on_divide_by_zero !== undefined && raw.on_divide_by_zero !== null) {
    if (raw.on_divide_by_zero !== 'null' && raw.on_divide_by_zero !== 'error') {
      return {
        ok: false,
        error: `Invalid transform_params.on_divide_by_zero "${describeValue(raw.on_divide_by_zero)}" for ${context}: expected "null" or "error".`,
      };
    }
    params.on_divide_by_zero = raw.on_divide_by_zero;
  }
  if (raw.child_table !== undefined && raw.child_table !== null) {
    if (typeof raw.child_table !== 'string' || raw.child_table.trim().length === 0) {
      return {
        ok: false,
        error: `Invalid transform_params.child_table for ${context}: expected a non-empty string.`,
      };
    }
    params.child_table = raw.child_table.trim();
  }
  if (raw.child_column !== undefined && raw.child_column !== null) {
    if (typeof raw.child_column !== 'string' || raw.child_column.trim().length === 0) {
      return {
        ok: false,
        error: `Invalid transform_params.child_column for ${context}: expected a non-empty string.`,
      };
    }
    params.child_column = raw.child_column.trim();
  }
  if (raw.child_key_columns !== undefined && raw.child_key_columns !== null) {
    if (
      !Array.isArray(raw.child_key_columns) ||
      raw.child_key_columns.length === 0 ||
      !raw.child_key_columns.every((c) => typeof c === 'string' && c.trim().length > 0)
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.child_key_columns for ${context}: expected a non-empty array of column names.`,
      };
    }
    params.child_key_columns = raw.child_key_columns.map((c: string) => c.trim());
  }
  if (raw.parent_key_columns !== undefined && raw.parent_key_columns !== null) {
    if (
      !Array.isArray(raw.parent_key_columns) ||
      raw.parent_key_columns.length === 0 ||
      !raw.parent_key_columns.every((c) => typeof c === 'string' && c.trim().length > 0)
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.parent_key_columns for ${context}: expected a non-empty array of column names.`,
      };
    }
    params.parent_key_columns = raw.parent_key_columns.map((c: string) => c.trim());
  }
  if (raw.foreign_key_name !== undefined && raw.foreign_key_name !== null) {
    if (typeof raw.foreign_key_name !== 'string' || raw.foreign_key_name.trim().length === 0) {
      return {
        ok: false,
        error: `Invalid transform_params.foreign_key_name for ${context}: expected a non-empty string.`,
      };
    }
    params.foreign_key_name = raw.foreign_key_name.trim();
  }
  if (raw.on_empty_group !== undefined && raw.on_empty_group !== null) {
    if (raw.on_empty_group !== 'zero' && raw.on_empty_group !== 'null') {
      return {
        ok: false,
        error: `Invalid transform_params.on_empty_group "${describeValue(raw.on_empty_group)}" for ${context}: expected "zero" or "null".`,
      };
    }
    params.on_empty_group = raw.on_empty_group;
  }
  if (raw.sequence_group !== undefined && raw.sequence_group !== null) {
    if (typeof raw.sequence_group !== 'string') {
      return {
        ok: false,
        error: `Invalid transform_params.sequence_group for ${context}: expected a string.`,
      };
    }
    const seqErr = validateSequenceGroupName(raw.sequence_group);
    if (seqErr) {
      return {
        ok: false,
        error: `Invalid transform_params.sequence_group for ${context}: ${seqErr}`,
      };
    }
    params.sequence_group = raw.sequence_group.trim();
  }
  if (raw.sequence_order !== undefined && raw.sequence_order !== null) {
    if (
      typeof raw.sequence_order !== 'number' ||
      !Number.isInteger(raw.sequence_order) ||
      raw.sequence_order < 1 ||
      raw.sequence_order > 65535
    ) {
      return {
        ok: false,
        error: `Invalid transform_params.sequence_order for ${context}: expected an integer between 1 and 65535.`,
      };
    }
    params.sequence_order = raw.sequence_order;
  }
  if (raw.start_timestamp !== undefined && raw.start_timestamp !== null) {
    if (typeof raw.start_timestamp !== 'string' || raw.start_timestamp.trim().length === 0) {
      return {
        ok: false,
        error: `Invalid transform_params.start_timestamp for ${context}: expected a non-empty ISO 8601 date, time, or timestamp string.`,
      };
    }
    params.start_timestamp = raw.start_timestamp.trim();
  }
  if (raw.end_timestamp !== undefined && raw.end_timestamp !== null) {
    if (typeof raw.end_timestamp !== 'string' || raw.end_timestamp.trim().length === 0) {
      return {
        ok: false,
        error: `Invalid transform_params.end_timestamp for ${context}: expected a non-empty ISO 8601 date, time, or timestamp string.`,
      };
    }
    params.end_timestamp = raw.end_timestamp.trim();
  }
  return { ok: true, value: Object.keys(params).length > 0 ? params : null };
}

export type ParsePolicyImportResult =
  | {
      ok: true;
      definition: PolicyDefinition;
    }
  | {
      ok: false;
      error: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isOptionalNullableString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string';
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return value;
  const serialized = JSON.stringify(value);
  return serialized ?? typeof value;
}

function slugifyPolicyName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : 'policy';
}

/**
 * Build a deterministic, filesystem-safe JSON filename for an exported policy version.
 */
export function policyExportFilename(policyName: string, version: number, isDirty = false): string {
  const slug = slugifyPolicyName(policyName);
  const suffix = isDirty ? '-draft' : '';
  return `${slug}-v${version}${suffix}.json`;
}

/**
 * Serialize a `PolicyExport` bundle as pretty-printed JSON.
 * When `draftOverride` is provided (unsaved local edits exist), it is merged into
 * `version.definition` without mutating the source `PolicyExport` object.
 */
export function formatPolicyExportJson(
  exported: PolicyExport,
  draftOverride?: PolicyDefinition,
): string {
  const payload: PolicyExport = draftOverride
    ? {
        ...exported,
        version: {
          ...exported.version,
          definition: draftOverride,
        },
      }
    : exported;
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export const MAX_POLICY_COLUMN_COMMENT_LEN = 500;
const MAX_OUTPUT_COLUMN_NAME_LEN = 128;
const RESERVED_OUTPUT_COLUMN_PREFIX = '_unbak_';
const OUTPUT_COLUMN_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function normalizeColumnComment(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function validateColumnRule(
  raw: unknown,
  tableKey: string,
  index: number,
  seenColumns: Set<string>,
  seenOutputNames: Set<string>,
): { ok: true; rule: PolicyColumnRule } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return {
      ok: false,
      error: `Invalid column rule at ${tableKey}.columns[${index}]: expected an object.`,
    };
  }

  if (!isNonEmptyString(raw.column)) {
    return {
      ok: false,
      error: `Invalid column name at ${tableKey}.columns[${index}]: must be a non-empty string.`,
    };
  }
  const column = raw.column.trim();
  if (seenColumns.has(column)) {
    return {
      ok: false,
      error: `Duplicate column "${column}" in table ${tableKey}.`,
    };
  }
  seenColumns.add(column);

  if (typeof raw.action !== 'string' || !COLUMN_ACTION_SET.has(raw.action)) {
    return {
      ok: false,
      error: `Invalid column action "${describeValue(raw.action)}" for ${tableKey}.${column}. Expected one of: ${POLICY_COLUMN_ACTIONS.join(', ')}.`,
    };
  }
  const action = raw.action as ColumnAction;

  let classification: ClassificationLabel | null = null;
  if (raw.classification !== undefined && raw.classification !== null) {
    if (
      typeof raw.classification !== 'string' ||
      !CLASSIFICATION_LABEL_SET.has(raw.classification)
    ) {
      return {
        ok: false,
        error: `Invalid classification label "${describeValue(raw.classification)}" for ${tableKey}.${column}. Expected one of: ${POLICY_CLASSIFICATION_LABELS.join(', ')}.`,
      };
    }
    classification = raw.classification as ClassificationLabel;
  }

  if (!isOptionalNullableString(raw.entity_type)) {
    return {
      ok: false,
      error: `Invalid entity_type for ${tableKey}.${column}: expected a string or null.`,
    };
  }

  if (!isOptionalNullableString(raw.key_name)) {
    return {
      ok: false,
      error: `Invalid key_name for ${tableKey}.${column}: expected a string or null.`,
    };
  }

  if (!isOptionalNullableString(raw.preset_id)) {
    return {
      ok: false,
      error: `Invalid preset_id for ${tableKey}.${column}: expected a string or null.`,
    };
  }

  if (!isOptionalNullableString(raw.comment)) {
    return {
      ok: false,
      error: `Invalid comment for ${tableKey}.${column}: expected a string or null.`,
    };
  }
  if (
    typeof raw.comment === 'string' &&
    Array.from(raw.comment).length > MAX_POLICY_COLUMN_COMMENT_LEN
  ) {
    return {
      ok: false,
      error: `Invalid comment for ${tableKey}.${column}: must be at most ${MAX_POLICY_COLUMN_COMMENT_LEN} characters.`,
    };
  }
  const normalizedComment = normalizeColumnComment(raw.comment);

  if (!isOptionalNullableString(raw.output_name)) {
    return {
      ok: false,
      error: `Invalid output_name for ${tableKey}.${column}: expected a string or null.`,
    };
  }

  let normalizedOutputName: string | undefined;
  if (action !== 'drop') {
    let resolvedOutputName = column;
    if (typeof raw.output_name === 'string') {
      const trimmedOutputName = raw.output_name.trim();
      if (trimmedOutputName.length === 0) {
        return {
          ok: false,
          error: `Invalid output_name for ${tableKey}.${column}: must not be blank.`,
        };
      }
      if (
        trimmedOutputName.length > MAX_OUTPUT_COLUMN_NAME_LEN ||
        !OUTPUT_COLUMN_NAME_REGEX.test(trimmedOutputName)
      ) {
        return {
          ok: false,
          error: `Invalid output_name "${trimmedOutputName}" for ${tableKey}.${column}: must be a valid identifier (1..=${MAX_OUTPUT_COLUMN_NAME_LEN} ASCII letters, digits, or "_", starting with a letter or "_").`,
        };
      }
      if (trimmedOutputName.toLowerCase().startsWith(RESERVED_OUTPUT_COLUMN_PREFIX)) {
        return {
          ok: false,
          error: `Invalid output_name "${trimmedOutputName}" for ${tableKey}.${column}: cannot use the reserved "${RESERVED_OUTPUT_COLUMN_PREFIX}" metadata column prefix.`,
        };
      }
      resolvedOutputName = trimmedOutputName;
      if (trimmedOutputName !== column) {
        normalizedOutputName = trimmedOutputName;
      }
    }
    const outputNameKey = resolvedOutputName.toLowerCase();
    if (seenOutputNames.has(outputNameKey)) {
      return {
        ok: false,
        error: `Duplicate output column name "${resolvedOutputName}" in table ${tableKey}.`,
      };
    }
    seenOutputNames.add(outputNameKey);
  }

  if (raw.fk_override !== undefined && typeof raw.fk_override !== 'boolean') {
    return {
      ok: false,
      error: `Invalid fk_override for ${tableKey}.${column}: expected a boolean.`,
    };
  }

  if (raw.locked_for_children !== undefined && typeof raw.locked_for_children !== 'boolean') {
    return {
      ok: false,
      error: `Invalid locked_for_children for ${tableKey}.${column}: expected a boolean.`,
    };
  }

  const paramsRes = validateTransformParams(raw.transform_params, `${tableKey}.${column}`);
  if (!paramsRes.ok) {
    return paramsRes;
  }

  const rule: PolicyColumnRule = {
    column,
    action,
    classification,
    ...(raw.entity_type !== undefined ? { entity_type: raw.entity_type } : {}),
    ...(raw.key_name !== undefined ? { key_name: raw.key_name } : {}),
    ...(paramsRes.value !== null ? { transform_params: paramsRes.value } : {}),
    ...(raw.preset_id !== undefined && raw.preset_id !== null ? { preset_id: raw.preset_id } : {}),
    ...(normalizedComment !== undefined ? { comment: normalizedComment } : {}),
    ...(normalizedOutputName !== undefined ? { output_name: normalizedOutputName } : {}),
    ...(raw.fk_override !== undefined ? { fk_override: raw.fk_override } : {}),
    ...(raw.locked_for_children !== undefined
      ? { locked_for_children: raw.locked_for_children }
      : {}),
  };

  return { ok: true, rule };
}

function validateRowRule(
  raw: unknown,
  tableKey: string,
  index: number,
): { ok: true; rule: PolicyRowRule } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return {
      ok: false,
      error: `Invalid row rule at ${tableKey}.rows[${index}]: expected an object.`,
    };
  }

  if (!isOptionalNullableString(raw.exclude_when)) {
    return {
      ok: false,
      error: `Invalid exclude_when at ${tableKey}.rows[${index}]: expected a string or null.`,
    };
  }

  if (!isOptionalNullableString(raw.when)) {
    return {
      ok: false,
      error: `Invalid when predicate at ${tableKey}.rows[${index}]: expected a string or null.`,
    };
  }

  const columnOverrides: Record<string, RowColumnOverride> = {};
  if (raw.column_overrides !== undefined && raw.column_overrides !== null) {
    if (!isRecord(raw.column_overrides)) {
      return {
        ok: false,
        error: `Invalid column_overrides at ${tableKey}.rows[${index}]: expected an object mapping column names to actions or override specs.`,
      };
    }
    for (const [colName, rawOverride] of Object.entries(raw.column_overrides)) {
      if (!isNonEmptyString(colName)) {
        return {
          ok: false,
          error: `Invalid column_overrides key at ${tableKey}.rows[${index}]: column name must be non-empty.`,
        };
      }
      const trimmedCol = colName.trim();
      if (FORBIDDEN_OBJECT_KEYS.has(trimmedCol)) {
        return {
          ok: false,
          error: `Unsafe key "${trimmedCol}" is not allowed in policy JSON.`,
        };
      }
      if (typeof rawOverride === 'string') {
        if (!COLUMN_ACTION_SET.has(rawOverride)) {
          return {
            ok: false,
            error: `Invalid row override action "${describeValue(rawOverride)}" for ${tableKey}.${trimmedCol}.`,
          };
        }
        if (!ROW_OVERRIDE_ACTION_SET.has(rawOverride)) {
          return {
            ok: false,
            error: `Row override on ${tableKey}.${trimmedCol} cannot use "drop"; use "null" instead.`,
          };
        }
        if (
          rawOverride === 'json_mask' ||
          rawOverride === 'xml_mask' ||
          rawOverride === 'html_mask'
        ) {
          return {
            ok: false,
            error: `Row override on ${tableKey}.${trimmedCol} with action "${rawOverride}" requires an override object with transform_params.path_rules.`,
          };
        }
        if (rawOverride === 'csv_mask') {
          return {
            ok: false,
            error: `Row override on ${tableKey}.${trimmedCol} with action "csv_mask" requires an override object with transform_params.index_rules or transform_params.default_rule.`,
          };
        }
        if (rawOverride === 'regex_mask') {
          return {
            ok: false,
            error: `Row override on ${tableKey}.${trimmedCol} with action "regex_mask" requires an override object with transform_params.regex_rules.`,
          };
        }
        if (rawOverride === 'find_and_replace') {
          return {
            ok: false,
            error: `Row override on ${tableKey}.${trimmedCol} with action "find_and_replace" requires an override object with non-empty transform_params.find.`,
          };
        }
        columnOverrides[trimmedCol] = rawOverride as ColumnAction;
      } else if (isRecord(rawOverride)) {
        for (const key of Object.keys(rawOverride)) {
          if (FORBIDDEN_OBJECT_KEYS.has(key)) {
            return {
              ok: false,
              error: `Unsafe key "${key}" is not allowed in policy JSON.`,
            };
          }
          if (!ALLOWED_ROW_OVERRIDE_KEYS.has(key)) {
            return {
              ok: false,
              error: `Unknown row override field "${key}" for ${tableKey}.${trimmedCol}.`,
            };
          }
        }
        if (typeof rawOverride.action !== 'string' || !COLUMN_ACTION_SET.has(rawOverride.action)) {
          return {
            ok: false,
            error: `Invalid row override action "${describeValue(rawOverride.action)}" for ${tableKey}.${trimmedCol}.`,
          };
        }
        if (!ROW_OVERRIDE_ACTION_SET.has(rawOverride.action)) {
          return {
            ok: false,
            error: `Row override on ${tableKey}.${trimmedCol} cannot use "drop"; use "null" instead.`,
          };
        }
        const action = rawOverride.action as ColumnAction;
        if (!isOptionalNullableString(rawOverride.key_name)) {
          return {
            ok: false,
            error: `Invalid key_name in row override for ${tableKey}.${trimmedCol}: expected a string or null.`,
          };
        }
        if (!isOptionalNullableString(rawOverride.preset_id)) {
          return {
            ok: false,
            error: `Invalid preset_id in row override for ${tableKey}.${trimmedCol}: expected a string or null.`,
          };
        }
        const paramsRes = validateTransformParams(
          rawOverride.transform_params,
          `row override ${tableKey}.${trimmedCol}`,
        );
        if (!paramsRes.ok) {
          return paramsRes;
        }
        if (
          (action === 'json_mask' || action === 'xml_mask' || action === 'html_mask') &&
          (!paramsRes.value?.path_rules || paramsRes.value.path_rules.length === 0)
        ) {
          return {
            ok: false,
            error: `Row override on ${tableKey}.${trimmedCol} with action "${action}" requires transform_params.path_rules with at least one path rule.`,
          };
        }
        if (
          action === 'csv_mask' &&
          (!paramsRes.value?.index_rules || paramsRes.value.index_rules.length === 0) &&
          !paramsRes.value?.default_rule
        ) {
          return {
            ok: false,
            error: `Row override on ${tableKey}.${trimmedCol} with action "csv_mask" requires transform_params.index_rules or transform_params.default_rule.`,
          };
        }
        if (
          action === 'regex_mask' &&
          (!paramsRes.value?.regex_rules || paramsRes.value.regex_rules.length === 0)
        ) {
          return {
            ok: false,
            error: `Row override on ${tableKey}.${trimmedCol} with action "regex_mask" requires transform_params.regex_rules with at least one regex rule.`,
          };
        }
        if (action === 'find_and_replace' && !paramsRes.value?.find) {
          return {
            ok: false,
            error: `Row override on ${tableKey}.${trimmedCol} with action "find_and_replace" requires non-empty transform_params.find.`,
          };
        }
        const spec: RowColumnOverrideSpec = {
          action,
          ...(rawOverride.key_name !== undefined && rawOverride.key_name !== null
            ? { key_name: rawOverride.key_name }
            : {}),
          ...(paramsRes.value !== null ? { transform_params: paramsRes.value } : {}),
          ...(rawOverride.preset_id !== undefined && rawOverride.preset_id !== null
            ? { preset_id: rawOverride.preset_id }
            : {}),
        };
        columnOverrides[trimmedCol] = spec;
      } else {
        return {
          ok: false,
          error: `Invalid row override action "${describeValue(rawOverride)}" for ${tableKey}.${trimmedCol}.`,
        };
      }
    }
  }

  const rule: PolicyRowRule = {
    ...(raw.exclude_when !== undefined ? { exclude_when: raw.exclude_when } : {}),
    ...(raw.when !== undefined ? { when: raw.when } : {}),
    column_overrides: columnOverrides,
  };

  return { ok: true, rule };
}

function validateTableRule(
  raw: unknown,
  index: number,
  seenTables: Set<string>,
): { ok: true; rule: PolicyTableRule } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return {
      ok: false,
      error: `Invalid table entry at tables[${index}]: expected an object.`,
    };
  }

  if (!isNonEmptyString(raw.schema_name) || !isNonEmptyString(raw.table_name)) {
    return {
      ok: false,
      error: `Invalid table at tables[${index}]: schema_name and table_name must be non-empty strings.`,
    };
  }

  const schemaName = raw.schema_name.trim();
  const tableName = raw.table_name.trim();
  const key = `${schemaName}.${tableName}`;
  if (seenTables.has(key)) {
    return {
      ok: false,
      error: `Duplicate table "${key}" in policy definition.`,
    };
  }
  seenTables.add(key);

  if (!isOptionalNullableString(raw.entity_type)) {
    return {
      ok: false,
      error: `Invalid entity_type for table ${key}: expected a string or null.`,
    };
  }

  if (!isOptionalNullableString(raw.entity_key_column)) {
    return {
      ok: false,
      error: `Invalid entity_key_column for table ${key}: expected a string or null.`,
    };
  }

  if (!Array.isArray(raw.columns)) {
    return {
      ok: false,
      error: `Invalid columns for table ${key}: expected an array.`,
    };
  }

  const seenColumns = new Set<string>();
  const seenOutputNames = new Set<string>();
  const columns: PolicyColumnRule[] = [];
  for (let i = 0; i < raw.columns.length; i += 1) {
    const colResult = validateColumnRule(raw.columns[i], key, i, seenColumns, seenOutputNames);
    if (!colResult.ok) return colResult;
    columns.push(colResult.rule);
  }

  const rows: PolicyRowRule[] = [];
  if (raw.rows !== undefined) {
    if (!Array.isArray(raw.rows)) {
      return {
        ok: false,
        error: `Invalid rows for table ${key}: expected an array.`,
      };
    }
    for (let i = 0; i < raw.rows.length; i += 1) {
      const rowResult = validateRowRule(raw.rows[i], key, i);
      if (!rowResult.ok) return rowResult;
      rows.push(rowResult.rule);
    }
  }

  const mode =
    raw.mode === undefined
      ? undefined
      : raw.mode === 'de_identify' ||
          raw.mode === 'full_refresh_append' ||
          raw.mode === 'truncate' ||
          raw.mode === 'preserve_destination' ||
          raw.mode === 'incremental'
        ? raw.mode
        : null;
  if (mode === null) {
    return {
      ok: false,
      error: `Invalid mode for table ${key}: expected "de_identify", "full_refresh_append", "truncate", "preserve_destination", or "incremental".`,
    };
  }

  let incremental: PolicyIncrementalConfig | null | undefined;
  if (raw.incremental !== undefined && raw.incremental !== null) {
    if (!isRecord(raw.incremental)) {
      return {
        ok: false,
        error: `Invalid incremental config for table ${key}: expected an object or null.`,
      };
    }
    const replicationMethod =
      raw.incremental.replication_method === undefined
        ? 'watermark'
        : raw.incremental.replication_method === 'watermark' ||
            raw.incremental.replication_method === 'wal_cdc'
          ? raw.incremental.replication_method
          : null;
    if (replicationMethod === null) {
      return {
        ok: false,
        error: `Invalid incremental.replication_method for table ${key}: expected "watermark" or "wal_cdc".`,
      };
    }
    const rawWatermarkCol =
      typeof raw.incremental.watermark_column === 'string'
        ? raw.incremental.watermark_column.trim()
        : '';
    if (replicationMethod === 'watermark' && !rawWatermarkCol) {
      return {
        ok: false,
        error: `Invalid incremental.watermark_column for table ${key}: must be a non-empty string.`,
      };
    }
    const writeStrategy: IncrementalWriteStrategy | null =
      raw.incremental.write_strategy === undefined
        ? 'upsert'
        : raw.incremental.write_strategy === 'upsert' ||
            raw.incremental.write_strategy === 'append_only'
          ? raw.incremental.write_strategy
          : null;
    if (writeStrategy === null) {
      return {
        ok: false,
        error: `Invalid incremental.write_strategy for table ${key}: expected "upsert" or "append_only".`,
      };
    }
    const deleteMode =
      raw.incremental.delete_mode === undefined
        ? 'tombstone'
        : raw.incremental.delete_mode === 'tombstone' ||
            raw.incremental.delete_mode === 'hard_delete'
          ? raw.incremental.delete_mode
          : null;
    if (deleteMode === null) {
      return {
        ok: false,
        error: `Invalid incremental.delete_mode for table ${key}: expected "tombstone" or "hard_delete".`,
      };
    }
    let lookbackSeconds: number | null | undefined;
    if (
      raw.incremental.lookback_seconds !== undefined &&
      raw.incremental.lookback_seconds !== null
    ) {
      if (
        typeof raw.incremental.lookback_seconds !== 'number' ||
        !Number.isInteger(raw.incremental.lookback_seconds) ||
        raw.incremental.lookback_seconds < 0
      ) {
        return {
          ok: false,
          error: `Invalid incremental.lookback_seconds for table ${key}: expected a non-negative integer.`,
        };
      }
      lookbackSeconds = raw.incremental.lookback_seconds;
    }
    incremental = {
      ...(replicationMethod !== 'watermark' ? { replication_method: replicationMethod } : {}),
      watermark_column: rawWatermarkCol,
      write_strategy: writeStrategy,
      ...(deleteMode !== 'tombstone' ? { delete_mode: deleteMode } : {}),
      ...(lookbackSeconds !== undefined ? { lookback_seconds: lookbackSeconds } : {}),
    };
  }
  if (mode === 'incremental' && !incremental) {
    return {
      ok: false,
      error: `Table ${key} uses "incremental" mode and requires an incremental configuration with watermark_column.`,
    };
  }

  if (!isOptionalNullableString(raw.where_filter)) {
    return {
      ok: false,
      error: `Invalid where_filter for table ${key}: expected a string or null.`,
    };
  }
  const whereFilter =
    typeof raw.where_filter === 'string' && raw.where_filter.trim().length > 0
      ? raw.where_filter.trim()
      : undefined;
  if (whereFilter !== undefined && (mode === 'truncate' || mode === 'preserve_destination')) {
    return {
      ok: false,
      error: `Table ${key} cannot set where_filter when mode is "${mode}".`,
    };
  }

  const rule: PolicyTableRule = {
    schema_name: schemaName,
    table_name: tableName,
    ...(mode !== undefined ? { mode } : {}),
    ...(incremental !== undefined ? { incremental } : {}),
    ...(raw.entity_type !== undefined ? { entity_type: raw.entity_type } : {}),
    ...(raw.entity_key_column !== undefined ? { entity_key_column: raw.entity_key_column } : {}),
    columns,
    rows,
    ...(whereFilter !== undefined ? { where_filter: whereFilter } : {}),
  };

  return { ok: true, rule };
}

function validateVirtualForeignKeys(
  raw: unknown,
  seenNames: Set<string>,
  contextLabel: string,
): { ok: true; entries: PolicyVirtualForeignKey[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      error: `${contextLabel}: virtual_foreign_keys must be an array.`,
    };
  }
  const entries: PolicyVirtualForeignKey[] = [];
  for (const vfk of raw) {
    if (
      !isRecord(vfk) ||
      !isNonEmptyString(vfk.name) ||
      !isNonEmptyString(vfk.child_schema) ||
      !isNonEmptyString(vfk.child_table) ||
      !isNonEmptyString(vfk.parent_schema) ||
      !isNonEmptyString(vfk.parent_table) ||
      !Array.isArray(vfk.child_columns) ||
      !Array.isArray(vfk.parent_columns) ||
      vfk.child_columns.length === 0 ||
      vfk.child_columns.length !== vfk.parent_columns.length ||
      !vfk.child_columns.every((c) => isNonEmptyString(c)) ||
      !vfk.parent_columns.every((c) => isNonEmptyString(c))
    ) {
      return {
        ok: false,
        error: `${contextLabel}: each virtual_foreign_keys entry must have non-empty name, child_schema, child_table, parent_schema, parent_table, and equal-length non-empty child_columns and parent_columns.`,
      };
    }
    const trimmedName = vfk.name.trim();
    if (seenNames.has(trimmedName)) {
      return {
        ok: false,
        error: `${contextLabel}: duplicate virtual foreign key name "${trimmedName}".`,
      };
    }
    seenNames.add(trimmedName);
    entries.push({
      name: trimmedName,
      child_schema: vfk.child_schema.trim(),
      child_table: vfk.child_table.trim(),
      child_columns: vfk.child_columns.map((c) => c.trim()),
      parent_schema: vfk.parent_schema.trim(),
      parent_table: vfk.parent_table.trim(),
      parent_columns: vfk.parent_columns.map((c) => c.trim()),
    });
  }
  return { ok: true, entries };
}

class ForbiddenPolicyJsonKeyError extends Error {
  readonly key: string;

  constructor(key: string) {
    super(`Unsafe key "${key}" is not allowed in policy JSON.`);
    this.key = key;
  }
}

/**
 * Parse and validate an imported policy JSON string.
 * Accepts either a full `PolicyExport` bundle (`{ version: { definition: { tables } } }`)
 * or a standalone `PolicyDefinition` object (`{ tables }`).
 */
export function parsePolicyImportJson(raw: string): ParsePolicyImportResult {
  if (
    raw.length > MAX_POLICY_IMPORT_BYTES ||
    new TextEncoder().encode(raw).byteLength > MAX_POLICY_IMPORT_BYTES
  ) {
    return { ok: false, error: 'Policy JSON file exceeds the 1 MiB maximum size limit.' };
  }

  if (raw.trim().length === 0) {
    return { ok: false, error: 'Policy JSON file is empty.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw, (key, value: unknown) => {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new ForbiddenPolicyJsonKeyError(key);
      }
      return value;
    });
  } catch (err) {
    if (err instanceof ForbiddenPolicyJsonKeyError) {
      return { ok: false, error: err.message };
    }
    const detail = err instanceof Error ? err.message : 'syntax error';
    return { ok: false, error: `Invalid JSON file: ${detail}.` };
  }

  if (!isRecord(parsed)) {
    return {
      ok: false,
      error: 'Policy JSON must be an object (PolicyExport bundle or PolicyDefinition).',
    };
  }

  let definitionCandidate: unknown;
  if (Object.hasOwn(parsed, 'version')) {
    if (!isRecord(parsed.version) || !Object.hasOwn(parsed.version, 'definition')) {
      return {
        ok: false,
        error: 'PolicyExport JSON is missing a valid version.definition object.',
      };
    }
    if (parsed.export_version !== undefined && typeof parsed.export_version !== 'string') {
      return {
        ok: false,
        error: 'PolicyExport export_version must be a string.',
      };
    }
    definitionCandidate = parsed.version.definition;
  } else if (Object.hasOwn(parsed, 'tables')) {
    definitionCandidate = parsed;
  } else {
    return {
      ok: false,
      error:
        'JSON must be a PolicyExport bundle (with version.definition) or a PolicyDefinition object (with tables).',
    };
  }

  if (!isRecord(definitionCandidate) || !Array.isArray(definitionCandidate.tables)) {
    return {
      ok: false,
      error: 'Policy definition must include a "tables" array.',
    };
  }

  if (definitionCandidate.tables.length === 0) {
    return {
      ok: false,
      error: 'Policy definition must select at least one table.',
    };
  }

  const seenTables = new Set<string>();
  const tables: PolicyTableRule[] = [];
  for (let i = 0; i < definitionCandidate.tables.length; i += 1) {
    const tableResult = validateTableRule(definitionCandidate.tables[i], i, seenTables);
    if (!tableResult.ok) return tableResult;
    tables.push(tableResult.rule);
  }

  const seenVfkNames = new Set<string>();
  let topLevelVirtualForeignKeys: PolicyDefinition['virtual_foreign_keys'];
  if (definitionCandidate.virtual_foreign_keys !== undefined) {
    const vfkResult = validateVirtualForeignKeys(
      definitionCandidate.virtual_foreign_keys,
      seenVfkNames,
      'Invalid policy definition',
    );
    if (!vfkResult.ok) return vfkResult;
    topLevelVirtualForeignKeys = vfkResult.entries;
  }

  let subsetting: PolicyDefinition['subsetting'];
  if (definitionCandidate.subsetting !== undefined && definitionCandidate.subsetting !== null) {
    const rawSub = definitionCandidate.subsetting;
    if (!isRecord(rawSub)) {
      return { ok: false, error: 'Invalid subsetting configuration: expected an object or null.' };
    }
    const hasTargets = Object.hasOwn(rawSub, 'targets') && rawSub.targets !== undefined;
    const hasLegacy =
      Object.hasOwn(rawSub, 'target_schema') ||
      Object.hasOwn(rawSub, 'target_table') ||
      Object.hasOwn(rawSub, 'sample_percent') ||
      Object.hasOwn(rawSub, 'root_predicate');
    if (hasTargets && hasLegacy) {
      return {
        ok: false,
        error:
          'Invalid subsetting: cannot specify both "targets" and legacy scalar fields (target_schema, target_table, sample_percent, root_predicate).',
      };
    }

    const targets: NonNullable<PolicyDefinition['subsetting']>['targets'] = [];
    const seenTargetKeys = new Set<string>();

    const validateAndPushTarget = (
      rawTarget: Record<string, unknown>,
      context: string,
    ): { ok: true } | { ok: false; error: string } => {
      if (!isNonEmptyString(rawTarget.target_schema) || !isNonEmptyString(rawTarget.target_table)) {
        return {
          ok: false,
          error: `Invalid ${context}: target_schema and target_table must be non-empty strings.`,
        };
      }
      if (
        typeof rawTarget.sample_percent !== 'number' ||
        !Number.isFinite(rawTarget.sample_percent) ||
        rawTarget.sample_percent < 0.01 ||
        rawTarget.sample_percent > 100
      ) {
        return {
          ok: false,
          error: `Invalid ${context}: sample_percent must be a finite number between 0.01 and 100.`,
        };
      }
      if (!isOptionalNullableString(rawTarget.root_predicate)) {
        return {
          ok: false,
          error: `Invalid ${context}: root_predicate must be a string or null.`,
        };
      }
      const targetSchema = rawTarget.target_schema.trim();
      const targetTable = rawTarget.target_table.trim();
      const key = `${targetSchema}.${targetTable}`;
      if (seenTargetKeys.has(key)) {
        return {
          ok: false,
          error: `Invalid subsetting: duplicate target table "${key}".`,
        };
      }
      seenTargetKeys.add(key);
      targets.push({
        target_schema: targetSchema,
        target_table: targetTable,
        sample_percent: rawTarget.sample_percent,
        ...(rawTarget.root_predicate !== undefined
          ? { root_predicate: rawTarget.root_predicate }
          : {}),
      });
      return { ok: true };
    };

    if (hasTargets) {
      if (!Array.isArray(rawSub.targets) || rawSub.targets.length === 0) {
        return {
          ok: false,
          error: 'Invalid subsetting: targets must be a non-empty array.',
        };
      }
      for (let i = 0; i < rawSub.targets.length; i += 1) {
        const entry: unknown = rawSub.targets[i];
        if (!isRecord(entry)) {
          return {
            ok: false,
            error: `Invalid subsetting.targets[${i}]: expected an object.`,
          };
        }
        const res = validateAndPushTarget(entry, `subsetting.targets[${i}]`);
        if (!res.ok) return res;
      }
    } else if (hasLegacy) {
      const res = validateAndPushTarget(rawSub, 'subsetting');
      if (!res.ok) return res;
    } else {
      return {
        ok: false,
        error: 'Invalid subsetting: targets must be a non-empty array.',
      };
    }

    if (!isNonEmptyString(rawSub.seed_ref)) {
      return { ok: false, error: 'Invalid subsetting: seed_ref must be a non-empty string.' };
    }
    const lookupMode =
      rawSub.lookup_mode === undefined
        ? 'full'
        : rawSub.lookup_mode === 'full' || rawSub.lookup_mode === 'referenced_only'
          ? rawSub.lookup_mode
          : null;
    if (lookupMode === null) {
      return {
        ok: false,
        error: 'Invalid subsetting: lookup_mode must be "full" or "referenced_only".',
      };
    }
    const outOfSubsetMode =
      rawSub.out_of_subset_mode === undefined
        ? 'full'
        : rawSub.out_of_subset_mode === 'full' || rawSub.out_of_subset_mode === 'truncate'
          ? rawSub.out_of_subset_mode
          : null;
    if (outOfSubsetMode === null) {
      return {
        ok: false,
        error: 'Invalid subsetting: out_of_subset_mode must be "full" or "truncate".',
      };
    }
    const cycleBreakEdges: NonNullable<
      NonNullable<PolicyDefinition['subsetting']>['cycle_break_edges']
    > = [];
    if (rawSub.cycle_break_edges !== undefined) {
      if (!Array.isArray(rawSub.cycle_break_edges)) {
        return {
          ok: false,
          error: 'Invalid subsetting: cycle_break_edges must be an array.',
        };
      }
      for (const edge of rawSub.cycle_break_edges) {
        if (
          !isRecord(edge) ||
          !isNonEmptyString(edge.from_schema) ||
          !isNonEmptyString(edge.from_table) ||
          !isNonEmptyString(edge.constraint_name)
        ) {
          return {
            ok: false,
            error:
              'Invalid subsetting: each cycle_break_edges entry must have non-empty from_schema, from_table, and constraint_name.',
          };
        }
        cycleBreakEdges.push({
          from_schema: edge.from_schema.trim(),
          from_table: edge.from_table.trim(),
          constraint_name: edge.constraint_name.trim(),
        });
      }
    }
    let virtualForeignKeys:
      NonNullable<PolicyDefinition['subsetting']>['virtual_foreign_keys'] | undefined;
    if (rawSub.virtual_foreign_keys !== undefined) {
      const vfkResult = validateVirtualForeignKeys(
        rawSub.virtual_foreign_keys,
        seenVfkNames,
        'Invalid subsetting',
      );
      if (!vfkResult.ok) return vfkResult;
      virtualForeignKeys = vfkResult.entries;
    }
    subsetting = {
      targets,
      seed_ref: rawSub.seed_ref.trim(),
      lookup_mode: lookupMode,
      out_of_subset_mode: outOfSubsetMode,
      cycle_break_edges: cycleBreakEdges,
      ...(virtualForeignKeys !== undefined ? { virtual_foreign_keys: virtualForeignKeys } : {}),
    };
  }

  return {
    ok: true,
    definition: {
      tables,
      ...(subsetting !== undefined ? { subsetting } : {}),
      ...(topLevelVirtualForeignKeys !== undefined
        ? { virtual_foreign_keys: topLevelVirtualForeignKeys }
        : {}),
    },
  };
}
