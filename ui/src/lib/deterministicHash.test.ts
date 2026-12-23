import { describe, expect, it, vi } from 'vitest';
import { DeterministicHasher, hashDeterministicValue } from './deterministicHash';

describe('deterministicHash', () => {
  it('produces a deterministic 32-char lowercase hex digest without calling JSON.stringify', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const payload = {
        id: '00000000-0000-4000-8000-000000000001',
        nested: { active: true, count: 42, note: null },
        items: ['alpha', 2, false],
      };

      const digest1 = hashDeterministicValue(payload);
      const digest2 = hashDeterministicValue(payload);

      expect(digest1).toMatch(/^[0-9a-f]{32}$/);
      expect(digest1).toBe(digest2);
      expect(stringifySpy).not.toHaveBeenCalled();
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it('is invariant to object property key order at all nesting levels', () => {
    const a = {
      first: 1,
      second: { x: 'a', y: 'b', z: [true, false] },
      third: null,
    };
    const b = {
      third: null,
      second: { z: [true, false], y: 'b', x: 'a' },
      first: 1,
    };

    expect(hashDeterministicValue(a)).toBe(hashDeterministicValue(b));
  });

  it('omits undefined object properties while preserving undefined array elements', () => {
    const withUndefined = { a: 1, b: undefined, nested: { keep: 'yes', drop: undefined } };
    const withoutUndefined = { a: 1, nested: { keep: 'yes' } };
    const withNull = { a: 1, b: null, nested: { keep: 'yes' } };

    expect(hashDeterministicValue(withUndefined)).toBe(hashDeterministicValue(withoutUndefined));
    expect(hashDeterministicValue(withUndefined)).not.toBe(hashDeterministicValue(withNull));

    expect(hashDeterministicValue([1, undefined])).not.toBe(hashDeterministicValue([1]));
    expect(hashDeterministicValue([1, undefined])).not.toBe(hashDeterministicValue([1, null]));
  });

  it('encodes non-ASCII UTF-16 code units distinctly', () => {
    // Characters sharing the same low byte (0x41) as 'A' but with non-zero high byte:
    // '\u0141' (Ł, 0x0141) vs '\u0241' (Ɂ, 0x0241) vs 'A' (0x0041)
    const ascii = hashDeterministicValue('A');
    const latinExtA = hashDeterministicValue('\u0141');
    const latinExtB = hashDeterministicValue('\u0241');
    const cjk = hashDeterministicValue('患者データ');
    const emoji = hashDeterministicValue('🔒');

    expect(ascii).toMatch(/^[0-9a-f]{32}$/);
    expect(latinExtA).toMatch(/^[0-9a-f]{32}$/);
    expect(latinExtB).toMatch(/^[0-9a-f]{32}$/);
    expect(cjk).toMatch(/^[0-9a-f]{32}$/);
    expect(emoji).toMatch(/^[0-9a-f]{32}$/);

    const unique = new Set([ascii, latinExtA, latinExtB, cjk, emoji]);
    expect(unique.size).toBe(5);
  });

  it('normalizes non-finite numbers to NaN while distinguishing them from strings and finite numbers', () => {
    const nanHash = hashDeterministicValue(Number.NaN);
    const posInfHash = hashDeterministicValue(Number.POSITIVE_INFINITY);
    const negInfHash = hashDeterministicValue(Number.NEGATIVE_INFINITY);
    const stringNanHash = hashDeterministicValue('NaN');
    const zeroHash = hashDeterministicValue(0);

    expect(nanHash).toMatch(/^[0-9a-f]{32}$/);
    expect(posInfHash).toBe(nanHash);
    expect(negInfHash).toBe(nanHash);
    expect(nanHash).not.toBe(stringNanHash);
    expect(nanHash).not.toBe(zeroHash);
  });

  it('distinguishes primitive types and supports incremental DeterministicHasher usage', () => {
    expect(hashDeterministicValue(undefined)).not.toBe(hashDeterministicValue(null));
    expect(hashDeterministicValue(true)).not.toBe(hashDeterministicValue(false));
    expect(hashDeterministicValue(1)).not.toBe(hashDeterministicValue('1'));
    expect(hashDeterministicValue([])).not.toBe(hashDeterministicValue({}));

    const hasher = new DeterministicHasher();
    hasher.writeValue({ key: 'value' });
    expect(hasher.digestHex()).toBe(hashDeterministicValue({ key: 'value' }));
  });
});
