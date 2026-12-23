import type {
  ColumnAction,
  FakeKind,
  GeneralizeMode,
  LogicalTypeParam,
  ParseErrorFallback,
  PathRuleParam,
  PolicyColumnRule,
  RowColumnOverride,
  RowColumnOverrideSpec,
  TransformParams,
  TransformPresetRecord,
} from '../api/types';

export const MAX_LINK_GROUP_LEN = 64;

const LINK_GROUP_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Validate a `fake` transform `link_group` name.
 * Returns `null` when valid, or an actionable error message when invalid.
 */
export function validateLinkGroupName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'Link group must be non-empty.';
  }
  if (trimmed.length > MAX_LINK_GROUP_LEN) {
    return `Link group must be at most ${MAX_LINK_GROUP_LEN} characters.`;
  }
  if (!LINK_GROUP_PATTERN.test(trimmed)) {
    return 'Link group may only contain ASCII letters, numbers, underscores, and hyphens.';
  }
  return null;
}

export const LEAF_COLUMN_ACTIONS: readonly ColumnAction[] = [
  'keep',
  'drop',
  'null',
  'redact',
  'tokenize',
  'fake',
  'date_shift',
  'generalize',
  'cast',
];

export const PARSE_ERROR_FALLBACKS: readonly ParseErrorFallback[] = [
  'null',
  'redact',
  'fail_run',
  'keep',
];

export function formatParseErrorFallback(fallback: ParseErrorFallback): string {
  switch (fallback) {
    case 'null':
      return 'Nullify (safe default)';
    case 'redact':
      return 'Redact entire payload';
    case 'fail_run':
      return 'Fail run';
    case 'keep':
      return 'Keep raw payload';
  }
}

export function defaultPathRulesForAction(action: 'json_mask' | 'xml_mask'): PathRuleParam[] {
  return [
    {
      path: action === 'json_mask' ? '$.patient.ssn' : '/record/patient/ssn',
      action: 'redact',
      transform_params: { mask_char: '*', keep_last: 4 },
    },
  ];
}

export const FAKE_KINDS: readonly FakeKind[] = [
  'first_name',
  'last_name',
  'full_name',
  'email',
  'phone',
  'address',
  'mrn',
  'city',
  'company',
];

export const SIMPLE_CAST_TYPES: readonly Extract<LogicalTypeParam, string>[] = [
  'boolean',
  'int8',
  'int16',
  'int32',
  'int64',
  'u_int8',
  'float32',
  'float64',
  'utf8',
  'large_utf8',
  'binary',
  'large_binary',
  'date32',
  'time64_nanosecond',
  'timestamp_microsecond',
  'timestamp_nanosecond',
  'uuid',
];

export function actionSupportsKeyName(action: ColumnAction): boolean {
  return action === 'tokenize' || action === 'fake' || action === 'date_shift';
}

export function formatFakeKind(kind: FakeKind): string {
  switch (kind) {
    case 'first_name':
      return 'First name';
    case 'last_name':
      return 'Last name';
    case 'full_name':
      return 'Full name';
    case 'email':
      return 'Email';
    case 'phone':
      return 'Phone';
    case 'address':
      return 'Address';
    case 'mrn':
      return 'MRN';
    case 'city':
      return 'City';
    case 'company':
      return 'Company';
  }
}

function formatGeneralizeMode(mode: GeneralizeMode): string {
  if (mode === 'zip3_safe_harbor') return 'ZIP3 Safe Harbor';
  if (mode === 'year_only') return 'Year only';
  return `Bucket(${mode.bucket})`;
}

function formatLogicalTypeParam(target: LogicalTypeParam): string {
  if (typeof target === 'string') return target;
  if ('decimal' in target) {
    return `decimal(${target.decimal.precision},${target.decimal.scale})`;
  }
  return `fixed_size_binary(${target.fixed_size_binary})`;
}

/**
 * Strip fields from `params` that do not belong to `action`, returning `null` if empty.
 */
export function sanitizeTransformParamsForAction(
  action: ColumnAction,
  params: TransformParams | null | undefined,
): TransformParams | null {
  if (!params) return null;
  const clean: TransformParams = {};
  switch (action) {
    case 'redact':
      if (params.mask_char !== undefined && params.mask_char !== null) {
        clean.mask_char = params.mask_char;
      }
      if (params.keep_last !== undefined && params.keep_last !== null) {
        clean.keep_last = params.keep_last;
      }
      break;
    case 'tokenize':
      if (params.format_preserving !== undefined && params.format_preserving !== null) {
        clean.format_preserving = params.format_preserving;
      }
      break;
    case 'fake':
      if (params.kind !== undefined && params.kind !== null) {
        clean.kind = params.kind;
      }
      if (params.link_group !== undefined && params.link_group !== null) {
        const trimmedGroup = params.link_group.trim();
        if (trimmedGroup.length > 0) {
          clean.link_group = trimmedGroup;
        }
      }
      break;
    case 'date_shift':
      if (params.max_days !== undefined && params.max_days !== null) {
        clean.max_days = params.max_days;
      }
      if (params.generalize_over_89 !== undefined && params.generalize_over_89 !== null) {
        clean.generalize_over_89 = params.generalize_over_89;
      }
      break;
    case 'generalize':
      if (params.mode !== undefined && params.mode !== null) {
        clean.mode = params.mode;
      }
      break;
    case 'cast':
      if (params.target_type !== undefined && params.target_type !== null) {
        clean.target_type = params.target_type;
      }
      break;
    case 'json_mask':
    case 'xml_mask': {
      if (Array.isArray(params.path_rules)) {
        clean.path_rules = params.path_rules.map((sub) => {
          const leafAction: ColumnAction =
            sub.action === 'json_mask' || sub.action === 'xml_mask' ? 'null' : sub.action;
          const nextSub: PathRuleParam = {
            path: sub.path,
            action: leafAction,
          };
          if (actionSupportsKeyName(leafAction) && sub.key_name?.trim()) {
            nextSub.key_name = sub.key_name.trim();
          }
          const subParams = sanitizeTransformParamsForAction(leafAction, sub.transform_params);
          if (subParams) {
            nextSub.transform_params = subParams;
          }
          return nextSub;
        });
      }
      if (params.on_parse_error !== undefined && params.on_parse_error !== null) {
        clean.on_parse_error = params.on_parse_error;
      }
      break;
    }
    case 'keep':
    case 'drop':
    case 'null':
      return null;
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

interface ApplyRuleActionChangeOptions {
  /**
   * Explicit key override. When omitted (`undefined`), any existing `key_name` is preserved
   * when `nextAction` supports keys. When provided (`string | null`), that value is trimmed
   * (or cleared to `null` if blank) when `nextAction` supports keys.
   */
  keyName?: string | null;
}

type RuleActionChangePatch = Pick<
  PolicyColumnRule,
  'action' | 'key_name' | 'transform_params' | 'preset_id'
>;

/**
 * Compute a server-valid column rule patch when changing a column's transform action:
 * updates `action`, strips incompatible `transform_params`, clears `preset_id`, and
 * preserves, applies, or clears `key_name` according to `actionSupportsKeyName`.
 */
export function applyRuleActionChange(
  current: Pick<PolicyColumnRule, 'key_name' | 'transform_params'>,
  nextAction: ColumnAction,
  options?: ApplyRuleActionChangeOptions,
): RuleActionChangePatch {
  const nextKeyName = actionSupportsKeyName(nextAction)
    ? options?.keyName !== undefined
      ? options.keyName?.trim() || null
      : (current.key_name ?? null)
    : null;
  const sanitized = sanitizeTransformParamsForAction(nextAction, current.transform_params);
  const nextTransformParams =
    (nextAction === 'json_mask' || nextAction === 'xml_mask') &&
    (!sanitized?.path_rules || sanitized.path_rules.length === 0)
      ? {
          path_rules: defaultPathRulesForAction(nextAction),
          on_parse_error: sanitized?.on_parse_error ?? 'null',
        }
      : sanitized;
  return {
    action: nextAction,
    key_name: nextKeyName,
    transform_params: nextTransformParams,
    preset_id: null,
  };
}

/**
 * Concise summary string for the Parameters column pill in the Policy Editor table.
 */
export function summarizeColumnParams(
  col: PolicyColumnRule,
  presetsById?: ReadonlyMap<string, TransformPresetRecord>,
): string {
  const params = col.transform_params;
  switch (col.action) {
    case 'tokenize': {
      const modeLabel = params?.format_preserving ? 'FPE' : 'Standard';
      return col.key_name ? `${col.key_name} · ${modeLabel}` : modeLabel;
    }
    case 'redact': {
      const maskChar = params?.mask_char ?? '*';
      const keepLast = params?.keep_last ?? 4;
      return `Mask '${maskChar}' · Last ${keepLast}`;
    }
    case 'fake': {
      const kindLabel = params?.kind ? formatFakeKind(params.kind) : 'Auto';
      const linkGroup = params?.link_group?.trim() || null;
      const parts: string[] = [];
      if (col.key_name) {
        parts.push(col.key_name);
      }
      parts.push(kindLabel);
      if (linkGroup) {
        parts.push(linkGroup);
      }
      return parts.join(' · ');
    }
    case 'date_shift': {
      const parts: string[] = [];
      if (params?.max_days !== undefined && params.max_days !== null) {
        parts.push(`±${params.max_days}d`);
      } else {
        parts.push('±180d');
      }
      if (params?.generalize_over_89) {
        parts.push('Age > 89');
      }
      if (col.key_name && parts.length < 2) {
        parts.unshift(col.key_name);
      }
      return parts.join(' · ');
    }
    case 'generalize': {
      if (params?.mode) {
        return formatGeneralizeMode(params.mode);
      }
      if (col.preset_id && presetsById?.has(col.preset_id)) {
        return presetsById.get(col.preset_id)!.name;
      }
      return 'Auto';
    }
    case 'cast': {
      return params?.target_type ? `Cast · ${formatLogicalTypeParam(params.target_type)}` : 'Auto';
    }
    case 'json_mask':
    case 'xml_mask': {
      const count = params?.path_rules?.length ?? 0;
      const fallback = params?.on_parse_error ?? 'null';
      const pathLabel = `${count} ${count === 1 ? 'path' : 'paths'}`;
      return `${pathLabel} · fallback: ${fallback}`;
    }
    case 'keep':
    case 'drop':
    case 'null':
      return '—';
  }
}

/**
 * Human-readable description of a single semi-structured path rule's action,
 * optional key_name, and nested transform_params for approval diffs.
 */
export function formatPathRuleActionForDiff(rule: PathRuleParam): string {
  const details: string[] = [];
  const trimmedKey = rule.key_name?.trim();
  if (trimmedKey) {
    details.push(`key=${trimmedKey}`);
  }
  details.push(...formatTransformParamsForDiff(rule.transform_params));
  return details.length > 0 ? `${rule.action}(${details.join(', ')})` : rule.action;
}

/**
 * Human-readable description of explicit `transform_params` for approval diffs.
 */
export function formatTransformParamsForDiff(params: TransformParams | null | undefined): string[] {
  if (!params) return [];
  const parts: string[] = [];
  if (params.mask_char !== undefined && params.mask_char !== null) {
    parts.push(`mask_char=${params.mask_char}`);
  }
  if (params.keep_last !== undefined && params.keep_last !== null) {
    parts.push(`keep_last=${params.keep_last}`);
  }
  if (params.format_preserving !== undefined && params.format_preserving !== null) {
    parts.push(`fpe=${params.format_preserving}`);
  }
  if (params.kind !== undefined && params.kind !== null) {
    parts.push(`kind=${params.kind}`);
  }
  if (params.link_group !== undefined && params.link_group !== null && params.link_group.trim()) {
    parts.push(`link_group=${params.link_group.trim()}`);
  }
  if (params.max_days !== undefined && params.max_days !== null) {
    parts.push(`max_days=${params.max_days}`);
  }
  if (params.generalize_over_89 !== undefined && params.generalize_over_89 !== null) {
    parts.push(`over_89=${params.generalize_over_89}`);
  }
  if (params.mode !== undefined && params.mode !== null) {
    parts.push(`mode=${formatGeneralizeMode(params.mode)}`);
  }
  if (params.target_type !== undefined && params.target_type !== null) {
    parts.push(`target_type=${formatLogicalTypeParam(params.target_type)}`);
  }
  if (params.path_rules && params.path_rules.length > 0) {
    parts.push(
      `paths=[${params.path_rules.map((r) => `${r.path}:${formatPathRuleActionForDiff(r)}`).join(', ')}]`,
    );
  }
  if (params.on_parse_error !== undefined && params.on_parse_error !== null) {
    parts.push(`on_parse_error=${params.on_parse_error}`);
  }
  return parts;
}

/**
 * Normalize a legacy bare `ColumnAction` string or structured `RowColumnOverrideSpec`
 * into a `RowColumnOverrideSpec` object.
 */
export function normalizeRowOverride(override: RowColumnOverride): RowColumnOverrideSpec {
  if (typeof override === 'string') {
    return { action: override };
  }
  return {
    action: override.action,
    ...(override.key_name !== undefined && override.key_name !== null
      ? { key_name: override.key_name }
      : {}),
    ...(override.transform_params !== undefined && override.transform_params !== null
      ? { transform_params: override.transform_params }
      : {}),
    ...(override.preset_id !== undefined && override.preset_id !== null
      ? { preset_id: override.preset_id }
      : {}),
  };
}

/**
 * Compact a `RowColumnOverrideSpec` into a bare `ColumnAction` string when no key,
 * transform parameters, or preset metadata are set; otherwise return the structured object.
 */
export function compactRowOverride(spec: RowColumnOverrideSpec): RowColumnOverride {
  const keyName = actionSupportsKeyName(spec.action) ? spec.key_name?.trim() || null : null;
  const params = sanitizeTransformParamsForAction(spec.action, spec.transform_params);
  const presetId = spec.preset_id?.trim() || null;
  if (!keyName && !params && !presetId) {
    return spec.action;
  }
  return {
    action: spec.action,
    ...(keyName ? { key_name: keyName } : {}),
    ...(params ? { transform_params: params } : {}),
    ...(presetId ? { preset_id: presetId } : {}),
  };
}

/**
 * Format a concise inline summary for a conditional row override chip (e.g.
 * `redact (keep_last=0, mask_char=*)` or `tokenize (key=hipaa-v1, fpe=true)`).
 */
export function formatRowOverrideSummary(override: RowColumnOverride): string {
  if (typeof override === 'string') {
    return override;
  }
  const details: string[] = [];
  if (override.key_name?.trim()) {
    details.push(`key=${override.key_name.trim()}`);
  }
  details.push(...formatTransformParamsForDiff(override.transform_params));
  if (details.length === 0) {
    return override.action;
  }
  return `${override.action} (${details.join(', ')})`;
}
