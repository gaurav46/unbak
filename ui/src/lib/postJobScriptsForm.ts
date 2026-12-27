import type { PostJobFailurePolicy, PostJobScriptInput } from '../api/types';

export const MAX_POST_JOB_SCRIPTS_PER_PIPELINE = 32;
const MAX_POST_JOB_SCRIPT_NAME_BYTES = 128;
export const MIN_POST_JOB_SCRIPT_TIMEOUT_SECS = 1;
export const MAX_POST_JOB_SCRIPT_TIMEOUT_SECS = 3600;
export const DEFAULT_POST_JOB_SCRIPT_TIMEOUT_SECS = 120;
const MAX_POST_JOB_SCRIPT_SQL_BYTES = 64 * 1024;

const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

export interface PostJobScriptDraft {
  clientKey: string;
  id?: string | null;
  name: string;
  sql: string;
  enabled: boolean;
  timeout_secs: string;
  on_failure: PostJobFailurePolicy;
}

export type PostJobScriptFieldName = 'name' | 'timeout_secs' | 'sql';

export interface PostJobScriptFieldErrors {
  name?: string;
  timeout_secs?: string;
  sql?: string;
}

export interface PostJobScriptsValidationResult {
  isValid: boolean;
  listError: string | null;
  byClientKey: Record<string, PostJobScriptFieldErrors>;
  firstInvalidClientKey: string | null;
  firstInvalidIndex: number | null;
  firstInvalidField: PostJobScriptFieldName | null;
}

export interface PostJobScriptFocusRequest {
  clientKey: string | null;
  fieldId: string;
  nonce: number;
}

export function getPostJobScriptFieldId(
  idPrefix: string,
  index: number,
  field: PostJobScriptFieldName,
): string {
  switch (field) {
    case 'name':
      return `${idPrefix}-post-job-name-${index}`;
    case 'timeout_secs':
      return `${idPrefix}-post-job-timeout-${index}`;
    case 'sql':
      return `${idPrefix}-post-job-sql-${index}`;
  }
}

export function getPostJobListErrorId(idPrefix: string): string {
  return `${idPrefix}-post-job-list-error`;
}

export function postJobScriptsToDrafts(
  scripts: ReadonlyArray<{
    id?: string | null;
    name: string;
    sql: string;
    enabled: boolean;
    timeout_secs: number;
    on_failure: PostJobFailurePolicy;
  }>,
): PostJobScriptDraft[] {
  return scripts.map((script, idx) => ({
    clientKey: script.id ?? `existing-${idx}-${script.name}`,
    id: script.id ?? null,
    name: script.name,
    sql: script.sql,
    enabled: script.enabled,
    timeout_secs: String(script.timeout_secs),
    on_failure: script.on_failure,
  }));
}

export function draftsToPostJobScriptInputs(
  drafts: ReadonlyArray<PostJobScriptDraft>,
): PostJobScriptInput[] {
  return drafts.map((draft) => {
    const parsedTimeout = Number.parseInt(draft.timeout_secs.trim(), 10);
    return {
      ...(draft.id ? { id: draft.id } : {}),
      name: draft.name.trim(),
      sql: draft.sql,
      enabled: draft.enabled,
      timeout_secs: Math.max(
        MIN_POST_JOB_SCRIPT_TIMEOUT_SECS,
        Math.min(
          MAX_POST_JOB_SCRIPT_TIMEOUT_SECS,
          Number.isFinite(parsedTimeout) ? parsedTimeout : DEFAULT_POST_JOB_SCRIPT_TIMEOUT_SECS,
        ),
      ),
      on_failure: draft.on_failure,
    };
  });
}

export function validatePostJobScripts(
  drafts: ReadonlyArray<PostJobScriptDraft>,
): PostJobScriptsValidationResult {
  const listError =
    drafts.length > MAX_POST_JOB_SCRIPTS_PER_PIPELINE
      ? `A pipeline may configure at most ${MAX_POST_JOB_SCRIPTS_PER_PIPELINE} post-job scripts.`
      : null;

  const byClientKey: Record<string, PostJobScriptFieldErrors> = {};
  const seenNames = new Set<string>();
  let firstInvalidClientKey: string | null = null;
  let firstInvalidIndex: number | null = null;
  let firstInvalidField: PostJobScriptFieldName | null = null;

  const recordFirstInvalid = (clientKey: string, index: number, field: PostJobScriptFieldName) => {
    if (firstInvalidClientKey === null) {
      firstInvalidClientKey = clientKey;
      firstInvalidIndex = index;
      firstInvalidField = field;
    }
  };

  for (let index = 0; index < drafts.length; index += 1) {
    const draft = drafts[index]!;
    const fieldErrors: PostJobScriptFieldErrors = {};

    const trimmedName = draft.name.trim();
    if (!trimmedName) {
      fieldErrors.name = 'Script name is required.';
      recordFirstInvalid(draft.clientKey, index, 'name');
    } else if (utf8ByteLength(trimmedName) > MAX_POST_JOB_SCRIPT_NAME_BYTES) {
      fieldErrors.name = `Script name must be at most ${MAX_POST_JOB_SCRIPT_NAME_BYTES} characters.`;
      recordFirstInvalid(draft.clientKey, index, 'name');
    } else {
      const normalized = trimmedName.toLowerCase();
      if (seenNames.has(normalized)) {
        fieldErrors.name = `Duplicate script name "${trimmedName}". Names must be unique.`;
        recordFirstInvalid(draft.clientKey, index, 'name');
      } else {
        seenNames.add(normalized);
      }
    }

    const trimmedTimeout = draft.timeout_secs.trim();
    if (!trimmedTimeout) {
      fieldErrors.timeout_secs = `Timeout is required (${MIN_POST_JOB_SCRIPT_TIMEOUT_SECS}–${MAX_POST_JOB_SCRIPT_TIMEOUT_SECS} seconds).`;
      recordFirstInvalid(draft.clientKey, index, 'timeout_secs');
    } else if (!/^\d+$/.test(trimmedTimeout)) {
      fieldErrors.timeout_secs = `Timeout must be a whole number between ${MIN_POST_JOB_SCRIPT_TIMEOUT_SECS} and ${MAX_POST_JOB_SCRIPT_TIMEOUT_SECS} seconds.`;
      recordFirstInvalid(draft.clientKey, index, 'timeout_secs');
    } else {
      const parsedTimeout = Number.parseInt(trimmedTimeout, 10);
      if (
        !Number.isSafeInteger(parsedTimeout) ||
        parsedTimeout < MIN_POST_JOB_SCRIPT_TIMEOUT_SECS ||
        parsedTimeout > MAX_POST_JOB_SCRIPT_TIMEOUT_SECS
      ) {
        fieldErrors.timeout_secs = `Timeout must be between ${MIN_POST_JOB_SCRIPT_TIMEOUT_SECS} and ${MAX_POST_JOB_SCRIPT_TIMEOUT_SECS} seconds.`;
        recordFirstInvalid(draft.clientKey, index, 'timeout_secs');
      }
    }

    if (!draft.sql.trim()) {
      fieldErrors.sql = 'SQL statements are required.';
      recordFirstInvalid(draft.clientKey, index, 'sql');
    } else if (utf8ByteLength(draft.sql) > MAX_POST_JOB_SCRIPT_SQL_BYTES) {
      fieldErrors.sql = `SQL statements exceed the maximum size of 64 KiB (${MAX_POST_JOB_SCRIPT_SQL_BYTES} bytes).`;
      recordFirstInvalid(draft.clientKey, index, 'sql');
    }

    if (fieldErrors.name || fieldErrors.timeout_secs || fieldErrors.sql) {
      byClientKey[draft.clientKey] = fieldErrors;
    }
  }

  return {
    isValid: listError === null && Object.keys(byClientKey).length === 0,
    listError,
    byClientKey,
    firstInvalidClientKey,
    firstInvalidIndex,
    firstInvalidField,
  };
}

export function refreshPostJobScriptsValidation(
  previous: PostJobScriptsValidationResult | null,
  nextDrafts: ReadonlyArray<PostJobScriptDraft>,
): PostJobScriptsValidationResult | null {
  if (!previous) return null;
  const fresh = validatePostJobScripts(nextDrafts);
  const filteredByClientKey: Record<string, PostJobScriptFieldErrors> = {};
  let firstInvalidClientKey: string | null = null;
  let firstInvalidIndex: number | null = null;
  let firstInvalidField: PostJobScriptFieldName | null = null;

  for (let index = 0; index < nextDrafts.length; index += 1) {
    const key = nextDrafts[index]!.clientKey;
    if (!(key in previous.byClientKey)) continue;
    const errors = fresh.byClientKey[key];
    if (!errors) continue;
    filteredByClientKey[key] = errors;
    if (firstInvalidClientKey === null) {
      firstInvalidClientKey = key;
      firstInvalidIndex = index;
      firstInvalidField = errors.name ? 'name' : errors.timeout_secs ? 'timeout_secs' : 'sql';
    }
  }

  if (fresh.listError === null && Object.keys(filteredByClientKey).length === 0) {
    return null;
  }

  return {
    isValid: false,
    listError: fresh.listError,
    byClientKey: filteredByClientKey,
    firstInvalidClientKey,
    firstInvalidIndex,
    firstInvalidField,
  };
}
