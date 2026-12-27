import { describe, expect, it } from 'vitest';
import { validateEmailAddress, validateRoleSlug, validateUsername } from './rbacValidation';

describe('validateRoleSlug', () => {
  it('requires a non-empty slug', () => {
    expect(validateRoleSlug('')).toBe('Role slug is required.');
    expect(validateRoleSlug('   ')).toBe('Role slug is required.');
  });

  it('enforces 2 to 48 character bounds', () => {
    expect(validateRoleSlug('a')).toBe('Role slug must be between 2 and 48 characters.');
    expect(validateRoleSlug('ab')).toBeUndefined();
    expect(validateRoleSlug(`a${'b'.repeat(47)}`)).toBeUndefined();
    expect(validateRoleSlug(`a${'b'.repeat(48)}`)).toBe(
      'Role slug must be between 2 and 48 characters.',
    );
  });

  it('enforces a leading lowercase ASCII letter and lowercase snake_case characters', () => {
    expect(validateRoleSlug('1role')).toBe('Role slug must start with a lowercase ASCII letter.');
    expect(validateRoleSlug('_role')).toBe('Role slug must start with a lowercase ASCII letter.');
    expect(validateRoleSlug('Audit-Lead')).toBe(
      'Role slug must start with a lowercase ASCII letter.',
    );
    expect(validateRoleSlug('audit-lead')).toBe(
      'Role slug may only contain lowercase ASCII letters, digits, and `_`.',
    );
    expect(validateRoleSlug('audit_Lead')).toBe(
      'Role slug may only contain lowercase ASCII letters, digits, and `_`.',
    );
    expect(validateRoleSlug('audit lead')).toBe(
      'Role slug may only contain lowercase ASCII letters, digits, and `_`.',
    );
    expect(validateRoleSlug('  compliance_auditor_2  ')).toBeUndefined();
  });
});

describe('validateUsername', () => {
  it('requires a non-empty username', () => {
    expect(validateUsername('')).toBe('Username is required.');
    expect(validateUsername('   ')).toBe('Username is required.');
  });

  it('enforces 2 to 64 character bounds', () => {
    expect(validateUsername('a')).toBe('Username must be between 2 and 64 characters.');
    expect(validateUsername('ab')).toBeUndefined();
    expect(validateUsername('a'.repeat(64))).toBeUndefined();
    expect(validateUsername('a'.repeat(65))).toBe('Username must be between 2 and 64 characters.');
  });

  it('enforces ASCII letters, digits, dot, underscore, and hyphen only', () => {
    expect(validateUsername('taylor.auditor')).toBeUndefined();
    expect(validateUsername('A_b-1.2')).toBeUndefined();
    expect(validateUsername('  casey.admin  ')).toBeUndefined();
    expect(validateUsername('bad user!')).toBe(
      'Username may only contain ASCII letters, digits, `.`, `_`, or `-`.',
    );
    expect(validateUsername('user@acme.io')).toBe(
      'Username may only contain ASCII letters, digits, `.`, `_`, or `-`.',
    );
    expect(validateUsername('üser')).toBe(
      'Username may only contain ASCII letters, digits, `.`, `_`, or `-`.',
    );
  });
});

describe('validateEmailAddress', () => {
  it('handles required vs optional empty values', () => {
    expect(validateEmailAddress('', { required: true })).toBe('Enter a valid email address.');
    expect(validateEmailAddress('   ', { required: true })).toBe('Enter a valid email address.');
    expect(validateEmailAddress('', { required: false })).toBeUndefined();
    expect(validateEmailAddress('   ', { required: false })).toBeUndefined();
  });

  it('enforces the 254-byte maximum length', () => {
    const valid254 = `${'a'.repeat(64)}@${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(63)}.com`;
    expect(valid254.length).toBe(254);
    expect(validateEmailAddress(valid254, { required: true })).toBeUndefined();

    const invalid255 = `${valid254}x`;
    expect(invalid255.length).toBe(255);
    expect(validateEmailAddress(invalid255, { required: true })).toBe(
      'Email address must be at most 254 UTF-8 bytes.',
    );
    expect(validateEmailAddress(invalid255, { required: false })).toBe(
      'Email address must be at most 254 UTF-8 bytes.',
    );

    const multiByteOver254 = `${'é'.repeat(124)}@acme.io`;
    expect(multiByteOver254.length).toBeLessThanOrEqual(254);
    expect(new TextEncoder().encode(multiByteOver254).length).toBeGreaterThan(254);
    expect(validateEmailAddress(multiByteOver254, { required: true })).toBe(
      'Email address must be at most 254 UTF-8 bytes.',
    );
  });

  it('rejects internal whitespace and control characters', () => {
    expect(validateEmailAddress('taylor @acme.io', { required: false })).toBe(
      'Email address must not contain whitespace or control characters.',
    );
    expect(validateEmailAddress('taylor\t@acme.io', { required: true })).toBe(
      'Email address must not contain whitespace or control characters.',
    );
    expect(validateEmailAddress('taylor\r\n@acme.io', { required: true })).toBe(
      'Email address must not contain whitespace or control characters.',
    );
    expect(validateEmailAddress('taylor\u0000@acme.io', { required: false })).toBe(
      'Email address must not contain whitespace or control characters.',
    );
    expect(validateEmailAddress('taylor@acme.io\u007f', { required: false })).toBe(
      'Email address must not contain whitespace or control characters.',
    );
  });

  it('validates email address structure without rejecting valid RFC 5322 forms', () => {
    expect(validateEmailAddress('taylor.auditor@acme.io', { required: true })).toBeUndefined();
    expect(
      validateEmailAddress('  user+tag@sub.example.co.uk  ', { required: false }),
    ).toBeUndefined();
    expect(validateEmailAddress('taylor@invalid', { required: false })).toBe(
      'Enter a valid email address.',
    );
    expect(validateEmailAddress('taylor', { required: true })).toBe('Enter a valid email address.');
    expect(validateEmailAddress('@acme.io', { required: true })).toBe(
      'Enter a valid email address.',
    );
    expect(validateEmailAddress('taylor@', { required: true })).toBe(
      'Enter a valid email address.',
    );
    expect(validateEmailAddress('taylor@a@acme.io', { required: true })).toBe(
      'Enter a valid email address.',
    );
    expect(validateEmailAddress('taylor@.acme.io', { required: true })).toBe(
      'Enter a valid email address.',
    );
    expect(validateEmailAddress('taylor@acme.io.', { required: true })).toBe(
      'Enter a valid email address.',
    );
    expect(validateEmailAddress('taylor@acme..io', { required: true })).toBe(
      'Enter a valid email address.',
    );
  });
});
