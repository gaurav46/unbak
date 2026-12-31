import { describe, expect, it } from 'vitest';
import type { JsonColumnSchema, PathRuleParam } from '../api/types';
import {
  buildHybridSchemaTree,
  buildSingleDocumentTree,
  compileJsonPathRuleMatcher,
  evaluateJsonMaskPreview,
  jsonPathRuleMatchesNormalizedPath,
} from './jsonDocumentPreview';

const SAMPLE_SCHEMA: JsonColumnSchema = {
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
      path: '$.patient',
      parent_path: '$',
      key: 'patient',
      depth: 1,
      value_types: ['object'],
      present_count: 10,
      frequency: 1,
      is_leaf: false,
      masked_samples: [],
      sensitivity_hint: null,
    },
    {
      path: '$.patient.ssn',
      parent_path: '$.patient',
      key: 'ssn',
      depth: 2,
      value_types: ['string'],
      present_count: 9,
      frequency: 0.9,
      is_leaf: true,
      masked_samples: ['***-**-****'],
      sensitivity_hint: 'phi.direct',
    },
    {
      path: '$.patient.contacts',
      parent_path: '$.patient',
      key: 'contacts',
      depth: 2,
      value_types: ['array'],
      present_count: 7,
      frequency: 0.7,
      is_leaf: false,
      masked_samples: [],
      sensitivity_hint: null,
    },
    {
      path: '$.patient.contacts[*].phone',
      parent_path: '$.patient.contacts',
      key: 'phone',
      depth: 4,
      value_types: ['string'],
      present_count: 7,
      frequency: 0.7,
      is_leaf: true,
      masked_samples: ['(***) ***-****'],
      sensitivity_hint: 'phi.direct',
    },
  ],
  sample_documents: [
    {
      patient: {
        ssn: '***-**-****',
        contacts: [{ phone: '(***) ***-****' }, { phone: '(***) ***-****' }],
      },
    },
  ],
};

describe('jsonDocumentPreview helpers', () => {
  it('builds a nested hybrid schema tree from flat discovered nodes', () => {
    const roots = buildHybridSchemaTree(SAMPLE_SCHEMA.nodes);
    expect(roots).toHaveLength(1);
    expect(roots[0]!.node.path).toBe('$');
    expect(roots[0]!.children.map((c) => c.node.path)).toEqual(['$.patient']);
    const patient = roots[0]!.children[0]!;
    expect(patient.children.map((c) => c.node.path)).toEqual([
      '$.patient.ssn',
      '$.patient.contacts',
    ]);
    const contacts = patient.children[1]!;
    expect(contacts.children.map((c) => c.node.path)).toEqual(['$.patient.contacts[*].phone']);
  });

  it('builds a single-document tree preserving array indices and normalized paths', () => {
    const root = buildSingleDocumentTree(SAMPLE_SCHEMA.sample_documents![0]);
    expect(root.instancePath).toBe('$');
    expect(root.normalizedPath).toBe('$');
    const patient = root.children[0]!;
    expect(patient.key).toBe('patient');
    const contacts = patient.children.find((c) => c.key === 'contacts')!;
    expect(contacts.children).toHaveLength(2);
    expect(contacts.children[0]!.instancePath).toBe('$.patient.contacts[0]');
    expect(contacts.children[0]!.normalizedPath).toBe('$.patient.contacts[*]');
    expect(contacts.children[0]!.children[0]!.instancePath).toBe('$.patient.contacts[0].phone');
    expect(contacts.children[0]!.children[0]!.normalizedPath).toBe('$.patient.contacts[*].phone');
    expect(contacts.children[0]!.children[0]!.leafValue).toBe('(***) ***-****');
  });

  it('matches exact, wildcard, and recursive-descent JSONPath rules against normalized paths', () => {
    expect(jsonPathRuleMatchesNormalizedPath('$.patient.ssn', '$.patient.ssn')).toBe(true);
    expect(jsonPathRuleMatchesNormalizedPath('$.patient.ssn', '$.patient.email')).toBe(false);
    expect(
      jsonPathRuleMatchesNormalizedPath(
        '$.patient.contacts[*].phone',
        '$.patient.contacts[*].phone',
      ),
    ).toBe(true);
    expect(
      jsonPathRuleMatchesNormalizedPath(
        '$.patient.contacts[0].phone',
        '$.patient.contacts[*].phone',
      ),
    ).toBe(true);
    expect(jsonPathRuleMatchesNormalizedPath('$..phone', '$.patient.contacts[*].phone')).toBe(true);
    expect(jsonPathRuleMatchesNormalizedPath('$.patient.*', '$.patient.ssn')).toBe(true);
  });

  it('produces identical results in compileJsonPathRuleMatcher and jsonPathRuleMatchesNormalizedPath across path kinds and preserves exact precedence', () => {
    const rulePaths = [
      '$.patient.ssn',
      '  $.patient.email  ',
      '$.patient.contacts[0].phone',
      '$.patient.contacts[*].phone',
      '$.patient.*',
      '$..phone',
      '$..*',
      "$['meta']['note.text']",
      'invalid.path',
      '   ',
    ];
    const targetPaths = [
      '$',
      '$.patient',
      '$.patient.ssn',
      '$.patient.email',
      '$.patient.contacts[*].phone',
      '$.patient.contacts[0].phone',
      '$.patient.contacts[*].label',
      '$.visit.department',
      "$.meta['note.text']",
    ];

    for (const rulePath of rulePaths) {
      const rule: PathRuleParam = { path: rulePath, action: 'redact' };
      const compiled = compileJsonPathRuleMatcher([rule]);
      for (const targetPath of targetPaths) {
        expect(Boolean(compiled.findMatchingRule(targetPath))).toBe(
          jsonPathRuleMatchesNormalizedPath(rulePath, targetPath),
        );
      }
    }

    // Exact path matches take precedence over earlier wildcard / recursive-descent rules.
    const orderedRules: PathRuleParam[] = [
      { path: '$..phone', action: 'null' },
      { path: '$.patient.*', action: 'drop' },
      { path: '$.patient.contacts[*].phone', action: 'redact' },
      { path: '$.patient.ssn', action: 'fake' },
      { path: '$.patient.ssn', action: 'constant' },
    ];
    const compiledOrdered = compileJsonPathRuleMatcher(orderedRules);
    expect(compiledOrdered.findMatchingRule('$.patient.ssn')?.action).toBe('fake');
    expect(compiledOrdered.findMatchingRule('$.patient.contacts[*].phone')?.action).toBe('redact');
    expect(compiledOrdered.findMatchingRule('$.patient.email')?.action).toBe('drop');
    expect(compiledOrdered.findMatchingRule('$.other.deep.phone')?.action).toBe('null');
    expect(compiledOrdered.findMatchingRule('$.visit.department')).toBeUndefined();
  });

  it('returns direct vs inherited match metadata from compileJsonPathRuleMatcher.resolveRule with exact precedence', () => {
    const orderedRules: PathRuleParam[] = [
      { path: '$..ssn', action: 'redact' },
      { path: '$.items[*].email', action: 'character_scramble' },
      { path: '$.patient.ssn', action: 'fake' },
    ];
    const matcher = compileJsonPathRuleMatcher(orderedRules);

    // Exact path override takes precedence over earlier recursive rule.
    expect(matcher.resolveRule('$.patient.ssn')).toEqual({
      rule: orderedRules[2],
      ruleIndex: 2,
      matchKind: 'direct',
      sourcePattern: '$.patient.ssn',
    });

    // Other leaves matched by $..ssn resolve as inherited with sourcePattern and ruleIndex.
    expect(matcher.resolveRule('$.guarantor.ssn')).toEqual({
      rule: orderedRules[0],
      ruleIndex: 0,
      matchKind: 'inherited',
      sourcePattern: '$..ssn',
    });

    // Exact-index leaf matched by $.items[*].email resolves as inherited.
    expect(matcher.resolveRule('$.items[0].email')).toEqual({
      rule: orderedRules[1],
      ruleIndex: 1,
      matchKind: 'inherited',
      sourcePattern: '$.items[*].email',
    });

    // Direct match on the wildcard path itself.
    expect(matcher.resolveRule('$.items[*].email')).toEqual({
      rule: orderedRules[1],
      ruleIndex: 1,
      matchKind: 'direct',
      sourcePattern: '$.items[*].email',
    });

    expect(matcher.resolveRule('$.visit.department')).toBeUndefined();
  });

  it('evaluates json_mask path rules client-side on masked sample documents with concrete array instance paths', () => {
    const rules: PathRuleParam[] = [
      {
        path: '$.patient.ssn',
        action: 'redact',
        transform_params: { mask_char: '#', keep_last: 2 },
      },
      { path: '$.patient.contacts[*].phone', action: 'null' },
    ];
    const result = evaluateJsonMaskPreview(SAMPLE_SCHEMA.sample_documents![0], rules);
    expect(result.matchedPaths.has('$.patient.ssn')).toBe(true);
    expect(result.matchedPaths.has('$.patient.contacts[0].phone')).toBe(true);
    expect(result.matchedPaths.has('$.patient.contacts[1].phone')).toBe(true);
    expect(result.matchedPaths.has('$.patient.contacts[*].phone')).toBe(false);
    expect(result.transformedPaths.has('$.patient.contacts[0].phone')).toBe(true);
    expect(result.transformedPaths.has('$.patient.contacts[1].phone')).toBe(true);
    const transformed = result.transformed as {
      patient: { ssn: string; contacts: Array<{ phone: unknown }> };
    };
    expect(transformed.patient.ssn).toContain('#');
    expect(transformed.patient.contacts[0]!.phone).toBeNull();
    expect(transformed.patient.contacts[1]!.phone).toBeNull();
  });

  it('tracks concrete instance paths for exact-index and recursive array rules without highlighting unmasked siblings', () => {
    const doc = {
      items: [
        { email: 'alice@example.com' },
        { email: 'billing@clinic.org' },
        { email: 'intake@clinic.org' },
      ],
    };

    const exactIndexResult = evaluateJsonMaskPreview(doc, [
      { path: '$.items[0].email', action: 'character_scramble' },
    ]);
    expect(exactIndexResult.matchedPaths).toEqual(new Set(['$.items[0].email']));
    expect(exactIndexResult.transformedPaths).toEqual(new Set(['$.items[0].email']));
    const exactTransformed = exactIndexResult.transformed as { items: Array<{ email: string }> };
    expect(exactTransformed.items[0]!.email).not.toBe('alice@example.com');
    expect(exactTransformed.items[1]!.email).toBe('billing@clinic.org');
    expect(exactTransformed.items[2]!.email).toBe('intake@clinic.org');

    const recursiveResult = evaluateJsonMaskPreview(doc, [{ path: '$..email', action: 'redact' }]);
    expect(recursiveResult.transformedPaths).toEqual(
      new Set(['$.items[0].email', '$.items[1].email', '$.items[2].email']),
    );
  });

  it('bounds deeply nested documents and ignores prototype-pollution keys', () => {
    let deep: Record<string, unknown> = { leaf: 'v' };
    for (let i = 0; i < 40; i += 1) {
      deep = { [`k${i}`]: deep };
    }
    const tree = buildSingleDocumentTree(deep);
    let maxDepth = 0;
    const walkDepth = (n: typeof tree) => {
      maxDepth = Math.max(maxDepth, n.depth);
      for (const c of n.children) walkDepth(c);
    };
    walkDepth(tree);
    expect(maxDepth).toBeLessThanOrEqual(16);

    const parsedWithProto = JSON.parse('{"__proto__":{"polluted":"yes"},"safe":"ok"}') as Record<
      string,
      unknown
    >;
    const preview = evaluateJsonMaskPreview(parsedWithProto, [
      { path: '$.__proto__.polluted', action: 'constant', transform_params: { value: 'bad' } },
      { path: '$..*', action: 'redact' },
    ]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.hasOwn(preview.transformed as Record<string, unknown>, '__proto__')).toBe(false);
  });

  it('skips and reports unsupported nested integer_key rules instead of fabricating a synthetic preview', () => {
    const doc = {
      patient: {
        id: '12345',
        ssn: '***-**-****',
      },
    };
    const rules: PathRuleParam[] = [
      {
        path: '$.patient.id',
        action: 'integer_key',
        transform_params: { min_int: 1000, max_int: 9999 },
      },
      {
        path: '$.patient.ssn',
        action: 'null',
      },
    ];

    const result = evaluateJsonMaskPreview(doc, rules);
    expect(result.unsupportedRules).toEqual([rules[0]]);
    expect(result.transformedPaths.has('$.patient.id')).toBe(false);
    expect(result.transformedPaths.has('$.patient.ssn')).toBe(true);
    const transformed = result.transformed as { patient: { id: string; ssn: unknown } };
    expect(transformed.patient.id).toBe('12345');
    expect(transformed.patient.ssn).toBeNull();
  });

  it('still records unsupported rules even when an earlier rule exhausts the preview step budget', () => {
    // 5000 elements guarantees the first wildcard rule exceeds MAX_PREVIEW_STEPS (4096).
    const doc = {
      items: Array.from({ length: 5000 }, (_, i) => ({ v: `val-${i}` })),
      target: '12345',
    };
    const unsupportedRule: PathRuleParam = {
      path: '$.target',
      action: 'integer_key',
    };
    const result = evaluateJsonMaskPreview(doc, [
      { path: '$.items[*].v', action: 'redact' },
      unsupportedRule,
    ]);
    expect(result.unsupportedRules).toEqual([unsupportedRule]);
  });
});
