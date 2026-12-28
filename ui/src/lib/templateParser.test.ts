import { describe, expect, it } from 'vitest';
import type { PolicyColumnRule, PolicyDefinition } from '../api/types';
import { parsePolicyImportJson } from './policyJson';
import {
  evaluateTemplateRow,
  LIQUID_FILTERS,
  MAX_FILTER_CHAIN_DEPTH,
  MAX_TEMPLATE_BYTES,
  parseTemplate,
  validateTemplateExpression,
} from './templateParser';

function evalExpr(
  expr: string,
  values: Record<string, string | null>,
  onNullRef: 'empty' | 'propagate_null' = 'empty',
): string | null {
  const parsed = parseTemplate(expr);
  if (!parsed.ok) {
    throw new Error(`Expected valid template, got: ${parsed.error}`);
  }
  return evaluateTemplateRow(parsed.segments, onNullRef, (col) => values[col] ?? null);
}

describe('templateParser', () => {
  it('exposes all 19 supported Liquid filters', () => {
    expect(LIQUID_FILTERS).toHaveLength(19);
    expect(new Set(LIQUID_FILTERS.map((f) => f.name))).toEqual(
      new Set([
        'downcase',
        'upcase',
        'capitalize',
        'slice',
        'replace',
        'replace_first',
        'remove',
        'remove_first',
        'strip',
        'lstrip',
        'rstrip',
        'prepend',
        'append',
        'truncate',
        'truncatewords',
        'split',
        'size',
        'default',
        'url_encode',
      ]),
    );
  });

  it('evaluates all 19 Liquid filters accurately', () => {
    expect(evalExpr('{{ s | downcase }}', { s: 'Alice' })).toBe('alice');
    expect(evalExpr('{{ s | upcase }}', { s: 'Alice' })).toBe('ALICE');
    expect(evalExpr('{{ s | capitalize }}', { s: 'aLICE' })).toBe('Alice');
    expect(evalExpr('{{ s | slice: 0, 3 }}', { s: 'abcdef' })).toBe('abc');
    expect(evalExpr('{{ s | slice: -2, 2 }}', { s: 'abcdef' })).toBe('ef');
    expect(evalExpr("{{ s | replace: 'a', 'o' }}", { s: 'banana' })).toBe('bonono');
    expect(evalExpr("{{ s | replace_first: 'a', 'o' }}", { s: 'banana' })).toBe('bonana');
    expect(evalExpr("{{ s | remove: 'a' }}", { s: 'banana' })).toBe('bnn');
    expect(evalExpr("{{ s | remove_first: 'a' }}", { s: 'banana' })).toBe('bnana');
    expect(evalExpr('{{ s | strip }}', { s: '  hi  ' })).toBe('hi');
    expect(evalExpr('{{ s | lstrip }}', { s: '  hi  ' })).toBe('hi  ');
    expect(evalExpr('{{ s | rstrip }}', { s: '  hi  ' })).toBe('  hi');
    expect(evalExpr("{{ s | prepend: 'pre-' }}", { s: 'val' })).toBe('pre-val');
    expect(evalExpr("{{ s | append: '-suf' }}", { s: 'val' })).toBe('val-suf');
    expect(evalExpr('{{ s | truncate: 8 }}', { s: 'Hello, world!' })).toBe('Hello...');
    expect(evalExpr("{{ s | truncate: 8, '..' }}", { s: 'Hello, world!' })).toBe('Hello,..');
    expect(evalExpr('{{ s | truncatewords: 2 }}', { s: 'one two three four' })).toBe('one two...');
    expect(evalExpr("{{ s | split: ',' | size }}", { s: 'a,b,c' })).toBe('3');
    expect(evalExpr('{{ s | size }}', { s: 'hello' })).toBe('5');
    expect(evalExpr("{{ s | default: 'anon' }}", { s: '' })).toBe('anon');
    expect(evalExpr("{{ s | default: 'anon' }}", { s: 'bob' })).toBe('bob');
    expect(evalExpr('{{ s | url_encode }}', { s: 'a b+c' })).toBe('a+b%2Bc');
  });

  it('handles null references according to on_null_reference', () => {
    expect(
      evalExpr(
        '{{ first_name | downcase }}.{{ last_name | downcase }}@example.test',
        { first_name: 'Maya', last_name: null },
        'empty',
      ),
    ).toBe('maya.@example.test');
    expect(
      evalExpr(
        '{{ first_name | downcase }}.{{ last_name | downcase }}@example.test',
        { first_name: 'Maya', last_name: null },
        'propagate_null',
      ),
    ).toBeNull();
  });

  it('rejects control tags, syntax errors, unknown filters, and excessive bounds', () => {
    expect(parseTemplate('').ok).toBe(false);
    expect(parseTemplate('{% if x %}hi{% endif %}').ok).toBe(false);
    expect(parseTemplate('{{ first_name').ok).toBe(false);
    expect(parseTemplate('{{ }}').ok).toBe(false);
    expect(parseTemplate('{{ first_name | bogus_filter }}').ok).toBe(false);
    expect(parseTemplate('{{ first_name | slice: 1, 2, 3 }}').ok).toBe(false);
    expect(parseTemplate('x'.repeat(MAX_TEMPLATE_BYTES + 1)).ok).toBe(false);
    const deepChain = `{{ a${' | strip'.repeat(MAX_FILTER_CHAIN_DEPTH + 1)} }}`;
    expect(parseTemplate(deepChain).ok).toBe(false);
  });

  it('validates DAG ordering, cycles, dropped/self refs, and lower-env sibling guardrails', () => {
    const baseCols: PolicyColumnRule[] = [
      { column: 'first_name', action: 'fake', classification: 'phi.direct' },
      { column: 'last_name', action: 'fake', classification: 'phi.direct' },
      { column: 'ssn', action: 'keep', classification: 'phi.direct' },
      { column: 'legacy_note', action: 'drop', classification: 'public' },
      {
        column: 'username',
        action: 'template',
        classification: 'phi.direct',
        transform_params: { template: '{{ first_name | downcase }}.{{ last_name | downcase }}' },
      },
      {
        column: 'email',
        action: 'template',
        classification: 'phi.direct',
        transform_params: { template: '{{ username }}@example.test' },
      },
    ];

    // Valid transitive chain: first_name, last_name -> username -> email
    const okRes = validateTemplateExpression('{{ username }}@example.test', {
      targetColumn: 'email',
      tableColumns: baseCols,
      environment: 'lower-env',
    });
    expect(okRes.valid).toBe(true);
    expect(okRes.dependencyChips.map((c) => c.column)).toEqual([
      'first_name',
      'last_name',
      'username',
    ]);

    // Self-reference rejected
    const selfRes = validateTemplateExpression('{{ email }}@example.test', {
      targetColumn: 'email',
      tableColumns: baseCols,
      environment: 'lower-env',
    });
    expect(selfRes.valid).toBe(false);
    expect(selfRes.errors[0]).toContain('cannot reference itself');

    // Dropped sibling rejected
    const dropRes = validateTemplateExpression('{{ legacy_note }}', {
      targetColumn: 'email',
      tableColumns: baseCols,
      environment: 'lower-env',
    });
    expect(dropRes.valid).toBe(false);
    expect(dropRes.errors[0]).toContain('dropped sibling');

    // Lower-env unsafe sibling guardrail (ssn is phi.direct + keep)
    const guardrailRes = validateTemplateExpression('{{ ssn }}@example.test', {
      targetColumn: 'email',
      tableColumns: baseCols,
      environment: 'lower-env',
    });
    expect(guardrailRes.valid).toBe(false);
    expect(guardrailRes.errors[0]).toContain('Lower-env guardrail');

    // Cycle detection: username -> email -> username
    const cycleRes = validateTemplateExpression('{{ email | downcase }}', {
      targetColumn: 'username',
      tableColumns: baseCols,
      environment: 'lower-env',
    });
    expect(cycleRes.valid).toBe(false);
    expect(cycleRes.errors.some((e) => e.toLowerCase().includes('cyclic'))).toBe(true);
  });

  it('blocks referencing non-DP categorical PHI siblings in lower-env and allows DP-safe categorical', () => {
    const nonDpRes = validateTemplateExpression('{{ diagnosis }}', {
      targetColumn: 'summary',
      tableColumns: [
        { column: 'diagnosis', action: 'categorical', classification: 'phi.direct' },
        { column: 'summary', action: 'template', classification: 'phi.direct' },
      ],
      environment: 'lower-env',
    });
    expect(nonDpRes.valid).toBe(false);
    expect(nonDpRes.errors.some((e) => e.includes('Lower-env guardrail'))).toBe(true);

    const dpSafeRes = validateTemplateExpression('{{ diagnosis }}', {
      targetColumn: 'summary',
      tableColumns: [
        {
          column: 'diagnosis',
          action: 'categorical',
          classification: 'phi.direct',
          transform_params: {
            differential_privacy: true,
            dp_epsilon: 1.0,
            dp_min_category_count: 15,
          },
        },
        { column: 'summary', action: 'template', classification: 'phi.direct' },
      ],
      environment: 'lower-env',
    });
    expect(dpSafeRes.valid).toBe(true);
  });

  it('round-trips template action and params through policy JSON import', () => {
    const def: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'patients',
          columns: [
            { column: 'first_name', action: 'fake', classification: 'phi.direct' },
            { column: 'last_name', action: 'fake', classification: 'phi.direct' },
            {
              column: 'email',
              action: 'template',
              classification: 'phi.direct',
              transform_params: {
                template: '{{ first_name | downcase }}.{{ last_name | downcase }}@example.test',
                preserve_nulls: true,
                on_null_reference: 'propagate_null',
              },
            },
          ],
        },
      ],
    };

    const parsed = parsePolicyImportJson(JSON.stringify(def));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const emailRule = parsed.definition.tables[0]?.columns.find((c) => c.column === 'email');
      expect(emailRule?.action).toBe('template');
      expect(emailRule?.transform_params?.template).toBe(
        '{{ first_name | downcase }}.{{ last_name | downcase }}@example.test',
      );
      expect(emailRule?.transform_params?.on_null_reference).toBe('propagate_null');
    }
  });

  it('enforces per-row rendered byte cap and split part cap', () => {
    const rep = 'a'.repeat(256);
    const ampExpr = `{{ v | replace: 'a', '${rep}' | replace: 'a', '${rep}' | replace: 'a', '${rep}' }}`;
    const parsedAmp = parseTemplate(ampExpr);
    expect(parsedAmp.ok).toBe(true);
    if (parsedAmp.ok) {
      expect(() => evaluateTemplateRow(parsedAmp.segments, 'empty', () => 'a')).toThrow(RangeError);
    }

    const parsedSplit = parseTemplate("{{ v | split: '' | size }}");
    expect(parsedSplit.ok).toBe(true);
    if (parsedSplit.ok) {
      expect(() =>
        evaluateTemplateRow(parsedSplit.segments, 'empty', () => 'x'.repeat(5000)),
      ).toThrow(RangeError);
    }
  });
});
