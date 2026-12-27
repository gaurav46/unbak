/**
 * Shared client-side RBAC field validators mirrored from `crates/unbak-server/src/store.rs`:
 * - `validate_role_slug` (`^[a-z][a-z0-9_]{1,47}$`)
 * - `validate_username` (`^[A-Za-z0-9._-]{2,64}$`)
 * - `validate_email_address` (<= 254 UTF-8 bytes, no whitespace/control chars, addr-spec structure)
 *
 * Server-side validation remains the final authority for uniqueness and RFC 5322 edge cases.
 */

const ROLE_SLUG_MIN_LEN = 2;
const ROLE_SLUG_MAX_LEN = 48;
const ROLE_SLUG_START_RE = /^[a-z]/;
const ROLE_SLUG_CHARS_RE = /^[a-z0-9_]+$/;

const USERNAME_MIN_LEN = 2;
const USERNAME_MAX_LEN = 64;
const USERNAME_CHARS_RE = /^[A-Za-z0-9._-]+$/;

const MAX_EMAIL_ADDRESS_LEN = 254;
const WHITESPACE_RE = /\s/;
const utf8Encoder = new TextEncoder();

function hasControlOrWhitespace(value: string): boolean {
  if (WHITESPACE_RE.test(value)) {
    return true;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function hasValidEmailStructure(value: string): boolean {
  const atIndex = value.indexOf('@');
  if (atIndex <= 0 || atIndex !== value.lastIndexOf('@')) {
    return false;
  }
  const local = value.slice(0, atIndex);
  const domain = value.slice(atIndex + 1);
  if (!local || !domain || !domain.includes('.')) {
    return false;
  }
  return domain.split('.').every((label) => label.length > 0);
}

/**
 * Validates a custom role slug against `store.rs::validate_role_slug`:
 * 2–48 characters, starting with a lowercase ASCII letter, containing only `[a-z0-9_]`.
 */
export function validateRoleSlug(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'Role slug is required.';
  }
  if (trimmed.length < ROLE_SLUG_MIN_LEN || trimmed.length > ROLE_SLUG_MAX_LEN) {
    return `Role slug must be between ${ROLE_SLUG_MIN_LEN} and ${ROLE_SLUG_MAX_LEN} characters.`;
  }
  if (!ROLE_SLUG_START_RE.test(trimmed)) {
    return 'Role slug must start with a lowercase ASCII letter.';
  }
  if (!ROLE_SLUG_CHARS_RE.test(trimmed)) {
    return 'Role slug may only contain lowercase ASCII letters, digits, and `_`.';
  }
  return undefined;
}

/**
 * Validates a local login username against `store.rs::validate_username`:
 * 2–64 characters using only ASCII letters, digits, `.`, `_`, or `-`.
 */
export function validateUsername(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'Username is required.';
  }
  if (trimmed.length < USERNAME_MIN_LEN || trimmed.length > USERNAME_MAX_LEN) {
    return `Username must be between ${USERNAME_MIN_LEN} and ${USERNAME_MAX_LEN} characters.`;
  }
  if (!USERNAME_CHARS_RE.test(trimmed)) {
    return 'Username may only contain ASCII letters, digits, `.`, `_`, or `-`.';
  }
  return undefined;
}

/**
 * Validates an email address against `store.rs::validate_email_address`:
 * optional empty/whitespace values pass when `required` is `false`; non-empty values must be
 * at most 254 UTF-8 bytes, contain no whitespace or control characters, and have valid structure.
 */
export function validateEmailAddress(
  raw: string,
  options: { required: boolean },
): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return options.required ? 'Enter a valid email address.' : undefined;
  }
  if (utf8Encoder.encode(trimmed).length > MAX_EMAIL_ADDRESS_LEN) {
    return `Email address must be at most ${MAX_EMAIL_ADDRESS_LEN} UTF-8 bytes.`;
  }
  if (hasControlOrWhitespace(trimmed)) {
    return 'Email address must not contain whitespace or control characters.';
  }
  if (!hasValidEmailStructure(trimmed)) {
    return 'Enter a valid email address.';
  }
  return undefined;
}
