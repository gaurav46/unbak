import { useId, useMemo, useRef, useState, type KeyboardEvent, type Ref } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { useKeyMetadata, useKeys } from '../api/hooks';
import type { DeadLetterMode, DeadLetterPolicy } from '../api/types';
import { useSession } from '../context/SessionContext';
import { useDismissFocusRestore, useListRemovalFocus } from '../lib/useDismissFocusRestore';
import {
  FieldError,
  FormField,
  OutlinedButton,
  Select,
  TextInput,
  mergeDescribedBy,
} from './FormControls';

const DEFAULT_MAX_REJECTED_ROWS_PER_PARTITION = 500;
const MAX_REJECTED_ROWS_PER_PARTITION_LIMIT = 1_000_000;
const MAX_DEAD_LETTER_URI_LEN = 512;
const MAX_DEAD_LETTER_ALLOWED_COLUMNS = 128;
const MAX_ENCRYPTION_KEY_ID_LEN = 128;
const MAX_ALLOWED_COLUMN_LEN = 128;

const ENCRYPTION_KEY_ID_RE = /^[A-Za-z0-9._:-]+$/;
const OBJECT_STORE_BUCKET_RE = /^[A-Za-z0-9._-]+$/;
const AZURE_ACCOUNT_NAME_RE = /^[a-z0-9]{3,24}$/;
const POSITIVE_INT_RE = /^\d+$/;
const CUSTOM_KEY_SENTINEL = '__custom_key_id__';

export interface DeadLetterPolicyDraft {
  mode: DeadLetterMode;
  uriPrefixInput: string;
  encryptionKeyIdInput: string;
  encryptionKeyVersionInput: string;
  maxRejectedRowsInput: string;
  allowedColumns: string[];
  allowedColumnInput: string;
}

export interface DeadLetterPolicyValidation {
  uriPrefixError: string | null;
  encryptionKeyIdError: string | null;
  encryptionKeyVersionError: string | null;
  maxRejectedRowsError: string | null;
  allowedColumnsError: string | null;
  parsedMaxRejectedRows: number | null;
  parsedEncryptionKeyVersion: number | null;
  normalizedAllowedColumns: string[];
  error: string | null;
}

function hasWhitespaceOrControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || /\s/.test(value[i]!)) {
      return true;
    }
  }
  return false;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function isValidObjectStoreBucket(bucket: string): boolean {
  return (
    bucket.length > 0 &&
    !bucket.startsWith('.') &&
    !bucket.endsWith('.') &&
    !bucket.startsWith('-') &&
    !bucket.endsWith('-') &&
    !bucket.includes('..') &&
    OBJECT_STORE_BUCKET_RE.test(bucket)
  );
}

function authorityHasEmbeddedCredentials(scheme: string, authority: string): boolean {
  if (scheme === 'abfs' || scheme === 'abfss') {
    const lastAt = authority.lastIndexOf('@');
    if (lastAt >= 0) {
      const userinfo = authority.slice(0, lastAt);
      return userinfo.length === 0 || userinfo.includes(':') || userinfo.includes('@');
    }
    return false;
  }
  return authority.includes('@');
}

function validateDeadLetterUriPrefix(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'Object-store URI prefix is required in Quarantine & continue mode.';
  }
  if (utf8ByteLength(trimmed) > MAX_DEAD_LETTER_URI_LEN) {
    return `Object-store URI prefix must not exceed ${MAX_DEAD_LETTER_URI_LEN} bytes.`;
  }
  if (
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    hasWhitespaceOrControl(trimmed)
  ) {
    return "URI prefix must not contain query parameters, fragments, backslashes, whitespace, control characters, or '..' segments.";
  }

  const schemeSepIdx = trimmed.indexOf('://');
  if (schemeSepIdx <= 0) {
    return 'URI prefix must use s3://, gs://, az://, abfs://, or abfss://.';
  }
  const scheme = trimmed.slice(0, schemeSepIdx).toLowerCase();
  const rest = trimmed.slice(schemeSepIdx + 3);

  if (scheme === 's3' || scheme === 'gs') {
    const slashIdx = rest.indexOf('/');
    const bucket = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
    if (bucket.includes('@') || !isValidObjectStoreBucket(bucket)) {
      return 'URI prefix contains an invalid bucket name.';
    }
    return null;
  }

  if (scheme === 'az' || scheme === 'abfs' || scheme === 'abfss') {
    const slashIdx = rest.indexOf('/');
    const authority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
    if (!authority) {
      return 'Azure object-store URI is missing a container name.';
    }
    if (authorityHasEmbeddedCredentials(scheme, authority)) {
      return 'Azure object-store URI must not contain embedded URL credentials.';
    }
    const atIdx = authority.indexOf('@');
    if (atIdx >= 0) {
      const container = authority.slice(0, atIdx);
      const hostPart = authority.slice(atIdx + 1);
      if (!isValidObjectStoreBucket(container)) {
        return 'Azure object-store URI contains an invalid container name.';
      }
      const hostLower = hostPart.toLowerCase();
      const hostNoPort = hostLower.endsWith(':443') ? hostLower.slice(0, -4) : hostLower;
      let account: string;
      if (hostNoPort.endsWith('.dfs.core.windows.net')) {
        account = hostNoPort.slice(0, -'.dfs.core.windows.net'.length);
      } else if (hostNoPort.endsWith('.blob.core.windows.net')) {
        account = hostNoPort.slice(0, -'.blob.core.windows.net'.length);
      } else {
        return 'Azure @-authority host must end with .dfs.core.windows.net or .blob.core.windows.net.';
      }
      if (!AZURE_ACCOUNT_NAME_RE.test(account)) {
        return 'Invalid Azure storage account name; expected 3–24 lowercase ASCII alphanumeric characters.';
      }
      return null;
    }
    if (!isValidObjectStoreBucket(authority)) {
      return 'Azure object-store URI contains an invalid container name.';
    }
    return null;
  }

  return 'URI prefix must use s3://, gs://, az://, abfs://, or abfss:// (file:// is not permitted).';
}

function validateAllowedColumnEntry(rawCol: string): string | null {
  const trimmed = rawCol.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_ALLOWED_COLUMN_LEN ||
    hasWhitespaceOrControl(trimmed) ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  ) {
    return 'Allowed columns must be 1–128 non-whitespace characters without control characters or path separators.';
  }
  if (trimmed.toLowerCase().startsWith('_unbak_')) {
    return 'Allowed columns must not include reserved _unbak_* metadata columns.';
  }
  return null;
}

function splitPendingAllowedColumns(input: string): string[] {
  return input
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function createDeadLetterPolicyDraft(
  policy: DeadLetterPolicy | null | undefined,
): DeadLetterPolicyDraft {
  if (!policy) {
    return {
      mode: 'fail_partition',
      uriPrefixInput: '',
      encryptionKeyIdInput: '',
      encryptionKeyVersionInput: '',
      maxRejectedRowsInput: String(DEFAULT_MAX_REJECTED_ROWS_PER_PARTITION),
      allowedColumns: [],
      allowedColumnInput: '',
    };
  }
  return {
    mode: policy.mode,
    uriPrefixInput: policy.uri_prefix ?? '',
    encryptionKeyIdInput: policy.encryption_key_id ?? '',
    encryptionKeyVersionInput:
      policy.encryption_key_version != null ? String(policy.encryption_key_version) : '',
    maxRejectedRowsInput:
      policy.max_rejected_rows_per_partition != null
        ? String(policy.max_rejected_rows_per_partition)
        : String(DEFAULT_MAX_REJECTED_ROWS_PER_PARTITION),
    allowedColumns: [...(policy.allowed_columns ?? [])],
    allowedColumnInput: '',
  };
}

export function areDeadLetterPolicyDraftsEqual(
  a: DeadLetterPolicyDraft,
  b: DeadLetterPolicyDraft,
): boolean {
  if (
    a.mode !== b.mode ||
    a.uriPrefixInput !== b.uriPrefixInput ||
    a.encryptionKeyIdInput !== b.encryptionKeyIdInput ||
    a.encryptionKeyVersionInput !== b.encryptionKeyVersionInput ||
    a.maxRejectedRowsInput !== b.maxRejectedRowsInput ||
    a.allowedColumnInput !== b.allowedColumnInput ||
    a.allowedColumns.length !== b.allowedColumns.length
  ) {
    return false;
  }
  for (let i = 0; i < a.allowedColumns.length; i += 1) {
    if (a.allowedColumns[i] !== b.allowedColumns[i]) {
      return false;
    }
  }
  return true;
}

export function validateDeadLetterPolicyDraft(
  draft: DeadLetterPolicyDraft,
): DeadLetterPolicyValidation {
  if (draft.mode === 'fail_partition') {
    return {
      uriPrefixError: null,
      encryptionKeyIdError: null,
      encryptionKeyVersionError: null,
      maxRejectedRowsError: null,
      allowedColumnsError: null,
      parsedMaxRejectedRows: null,
      parsedEncryptionKeyVersion: null,
      normalizedAllowedColumns: [],
      error: null,
    };
  }

  const uriPrefixError = validateDeadLetterUriPrefix(draft.uriPrefixInput);

  const trimmedKeyId = draft.encryptionKeyIdInput.trim();
  let encryptionKeyIdError: string | null = null;
  if (!trimmedKeyId) {
    encryptionKeyIdError = 'Encryption key is required in Quarantine & continue mode.';
  } else if (
    trimmedKeyId.length > MAX_ENCRYPTION_KEY_ID_LEN ||
    !ENCRYPTION_KEY_ID_RE.test(trimmedKeyId)
  ) {
    encryptionKeyIdError =
      'Encryption key ID must be 1–128 safe ASCII characters ([A-Za-z0-9._:-]).';
  }

  const trimmedKeyVersion = draft.encryptionKeyVersionInput.trim();
  let parsedEncryptionKeyVersion: number | null = null;
  let encryptionKeyVersionError: string | null = null;
  if (trimmedKeyVersion !== '') {
    if (!POSITIVE_INT_RE.test(trimmedKeyVersion)) {
      encryptionKeyVersionError = 'Key version must be a whole number >= 1.';
    } else {
      const parsed = Number.parseInt(trimmedKeyVersion, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        encryptionKeyVersionError = 'Key version must be >= 1.';
      } else {
        parsedEncryptionKeyVersion = parsed;
      }
    }
  }

  const trimmedMaxRows = draft.maxRejectedRowsInput.trim();
  let parsedMaxRejectedRows: number | null = DEFAULT_MAX_REJECTED_ROWS_PER_PARTITION;
  let maxRejectedRowsError: string | null = null;
  if (trimmedMaxRows !== '') {
    if (!POSITIVE_INT_RE.test(trimmedMaxRows)) {
      maxRejectedRowsError = `Max rejected rows per partition must be an integer between 1 and ${MAX_REJECTED_ROWS_PER_PARTITION_LIMIT.toLocaleString()}.`;
      parsedMaxRejectedRows = null;
    } else {
      const parsed = Number.parseInt(trimmedMaxRows, 10);
      if (
        !Number.isSafeInteger(parsed) ||
        parsed < 1 ||
        parsed > MAX_REJECTED_ROWS_PER_PARTITION_LIMIT
      ) {
        maxRejectedRowsError = `Max rejected rows per partition must be between 1 and ${MAX_REJECTED_ROWS_PER_PARTITION_LIMIT.toLocaleString()}.`;
        parsedMaxRejectedRows = null;
      } else {
        parsedMaxRejectedRows = parsed;
      }
    }
  }

  const combinedColumns = [
    ...draft.allowedColumns,
    ...splitPendingAllowedColumns(draft.allowedColumnInput),
  ];
  let allowedColumnsError: string | null = null;
  const normalizedAllowedColumns: string[] = [];
  const seenLower = new Set<string>();

  if (combinedColumns.length > MAX_DEAD_LETTER_ALLOWED_COLUMNS) {
    allowedColumnsError = `Allowed columns must not exceed ${MAX_DEAD_LETTER_ALLOWED_COLUMNS} columns.`;
  } else {
    for (const rawCol of combinedColumns) {
      const entryError = validateAllowedColumnEntry(rawCol);
      if (entryError) {
        allowedColumnsError = entryError;
        break;
      }
      const trimmed = rawCol.trim();
      const lower = trimmed.toLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        normalizedAllowedColumns.push(trimmed);
      }
    }
  }

  const error =
    uriPrefixError ??
    encryptionKeyIdError ??
    encryptionKeyVersionError ??
    maxRejectedRowsError ??
    allowedColumnsError;

  return {
    uriPrefixError,
    encryptionKeyIdError,
    encryptionKeyVersionError,
    maxRejectedRowsError,
    allowedColumnsError,
    parsedMaxRejectedRows,
    parsedEncryptionKeyVersion,
    normalizedAllowedColumns,
    error,
  };
}

export function serializeDeadLetterPolicy(
  draft: DeadLetterPolicyDraft,
  validation: DeadLetterPolicyValidation,
): DeadLetterPolicy {
  if (draft.mode === 'fail_partition') {
    return {
      mode: 'fail_partition',
      uri_prefix: null,
      encryption_key_id: null,
      encryption_key_version: null,
      max_rejected_rows_per_partition: null,
      allowed_columns: [],
    };
  }
  return {
    mode: 'quarantine_continue',
    uri_prefix: draft.uriPrefixInput.trim() || null,
    encryption_key_id: draft.encryptionKeyIdInput.trim() || null,
    encryption_key_version: validation.parsedEncryptionKeyVersion,
    max_rejected_rows_per_partition:
      validation.parsedMaxRejectedRows ?? DEFAULT_MAX_REJECTED_ROWS_PER_PARTITION,
    allowed_columns: validation.normalizedAllowedColumns,
  };
}

export function getFirstDeadLetterErrorFieldId(
  idPrefix: string,
  validation: DeadLetterPolicyValidation,
): string | null {
  if (validation.uriPrefixError) return `${idPrefix}-dlq-uri-prefix`;
  if (validation.encryptionKeyIdError) return `${idPrefix}-dlq-encryption-key`;
  if (validation.encryptionKeyVersionError) return `${idPrefix}-dlq-key-version`;
  if (validation.maxRejectedRowsError) return `${idPrefix}-dlq-max-rejected`;
  if (validation.allowedColumnsError) return `${idPrefix}-dlq-allowed-columns`;
  return null;
}

export interface PipelineDeadLetterPolicySectionProps {
  idPrefix: string;
  testId?: string;
  sectionRef?: Ref<HTMLDivElement>;
  draft: DeadLetterPolicyDraft;
  validation: DeadLetterPolicyValidation;
  disabled?: boolean;
  onChange: (patch: Partial<DeadLetterPolicyDraft>) => void;
}

export function PipelineDeadLetterPolicySection({
  idPrefix,
  testId,
  sectionRef,
  draft,
  validation,
  disabled = false,
  onChange,
}: PipelineDeadLetterPolicySectionProps) {
  const { hasPermission } = useSession();
  const canReadKeys = hasPermission('keys:read');
  const canReadKeyMetadata = canReadKeys || hasPermission('keys:manage');
  const isQuarantine = draft.mode === 'quarantine_continue';

  const keysQuery = useKeys(canReadKeys && isQuarantine);
  const keyMetadataQuery = useKeyMetadata(canReadKeyMetadata && isQuarantine);

  const [useManualKeyInput, setUseManualKeyInput] = useState(false);
  const encryptionKeySelectRef = useRef<HTMLSelectElement | null>(null);
  const encryptionKeyInputRef = useRef<HTMLInputElement | null>(null);
  const allowedColumnsInputRef = useRef<HTMLInputElement | null>(null);

  const sectionHeadingId = `${idPrefix}-dead-letter-heading`;
  const uriPrefixId = `${idPrefix}-dlq-uri-prefix`;
  const uriPrefixHintId = `${idPrefix}-dlq-uri-prefix-hint`;
  const encryptionKeyId = `${idPrefix}-dlq-encryption-key`;
  const encryptionKeyHintId = `${idPrefix}-dlq-encryption-key-hint`;
  const keyVersionId = `${idPrefix}-dlq-key-version`;
  const maxRejectedId = `${idPrefix}-dlq-max-rejected`;
  const maxRejectedHintId = `${idPrefix}-dlq-max-rejected-hint`;
  const allowedColumnsId = `${idPrefix}-dlq-allowed-columns`;
  const allowedColumnsHintId = `${idPrefix}-dlq-allowed-columns-hint`;
  const allowedColumnsErrorId = useId();

  const keyOptions = useMemo(() => {
    const options: { value: string; label: string }[] = [];
    const seen = new Set<string>();

    const activeKekId = keyMetadataQuery.data?.active_kek_id?.trim();
    if (activeKekId) {
      seen.add(activeKekId);
      options.push({
        value: activeKekId,
        label: `${activeKekId} (active KEK)`,
      });
    }

    const keys = keysQuery.data ?? [];
    for (const key of keys) {
      const value = key.kek_id?.trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      options.push({
        value,
        label: `${value} (KEK)`,
      });
    }

    return options;
  }, [keysQuery.data, keyMetadataQuery.data?.active_kek_id]);

  const trimmedEncryptionKeyId = draft.encryptionKeyIdInput.trim();
  const hasUnlistedCurrentKey =
    trimmedEncryptionKeyId.length > 0 &&
    trimmedEncryptionKeyId !== CUSTOM_KEY_SENTINEL &&
    !keyOptions.some((opt) => opt.value === trimmedEncryptionKeyId);

  const showKeySelect = !useManualKeyInput && canReadKeyMetadata && keyOptions.length > 0;
  const showChooseFromListButton = !showKeySelect && canReadKeyMetadata && keyOptions.length > 0;
  const hasKeyQueryError = Boolean(
    canReadKeyMetadata && (keysQuery.error || keyMetadataQuery.error),
  );
  const isRetryingKeys = Boolean(keysQuery.isFetching || keyMetadataQuery.isFetching);

  const { armRemovalFocus: armAllowedColumnRemovalFocus, getItemRef: getAllowedColumnRemoveRef } =
    useListRemovalFocus({
      itemCount: draft.allowedColumns.length,
      fallbackRef: allowedColumnsInputRef,
      fallbackToMainContent: false,
    });

  const armChooseFromListFocusRestore = useDismissFocusRestore({
    isVisible: showChooseFromListButton,
    returnFocusRef: encryptionKeySelectRef,
    fallbackRef: encryptionKeyInputRef,
    fallbackToMainContent: false,
  });

  const armManualKeyFocusRestore = useDismissFocusRestore({
    isVisible: showKeySelect,
    returnFocusRef: encryptionKeyInputRef,
    fallbackToMainContent: false,
  });

  const armRetryKeysFocusRestore = useDismissFocusRestore({
    isVisible: hasKeyQueryError,
    returnFocusRef: encryptionKeySelectRef,
    fallbackRef: encryptionKeyInputRef,
    fallbackToMainContent: false,
  });

  const handleRetryKeyQueries = () => {
    if (disabled || isRetryingKeys) return;
    armRetryKeysFocusRestore();
    if (canReadKeys) {
      void keysQuery.refetch();
    }
    void keyMetadataQuery.refetch();
  };

  const commitAllowedColumnInput = (rawText: string) => {
    const tokens = splitPendingAllowedColumns(rawText);
    if (tokens.length === 0) {
      if (draft.allowedColumnInput !== '') {
        onChange({ allowedColumnInput: '' });
      }
      return;
    }

    const nextColumns = [...draft.allowedColumns];
    const seenLower = new Set(nextColumns.map((col) => col.toLowerCase()));
    const rejectedTokens: string[] = [];

    for (const token of tokens) {
      if (
        validateAllowedColumnEntry(token) !== null ||
        nextColumns.length >= MAX_DEAD_LETTER_ALLOWED_COLUMNS
      ) {
        rejectedTokens.push(token);
        continue;
      }
      const lower = token.toLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        nextColumns.push(token);
      }
    }

    onChange({
      allowedColumns: nextColumns,
      allowedColumnInput: rejectedTokens.join(', '),
    });
  };

  const handleAllowedColumnsKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      commitAllowedColumnInput(draft.allowedColumnInput);
    } else if (
      e.key === 'Backspace' &&
      draft.allowedColumnInput === '' &&
      draft.allowedColumns.length > 0
    ) {
      e.preventDefault();
      onChange({ allowedColumns: draft.allowedColumns.slice(0, -1) });
    }
  };

  const handleRemoveAllowedColumn = (colToRemove: string, index: number) => {
    armAllowedColumnRemovalFocus(index);
    onChange({
      allowedColumns: draft.allowedColumns.filter((col) => col !== colToRemove),
    });
  };

  const allowedColumnsDescribedBy = mergeDescribedBy(
    allowedColumnsHintId,
    validation.allowedColumnsError ? allowedColumnsErrorId : undefined,
  );

  return (
    <div
      ref={sectionRef}
      tabIndex={sectionRef ? -1 : undefined}
      role="group"
      aria-labelledby={sectionHeadingId}
      data-testid={testId ?? `${idPrefix}-dead-letter-policy`}
      className="rounded-lg border border-slate-200 bg-white p-3.5 space-y-3 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-600 focus-visible:ring-offset-1"
    >
      <div className="flex items-center justify-between gap-2">
        <span
          id={sectionHeadingId}
          className="text-[11px] font-bold uppercase tracking-wide text-slate-700"
        >
          Dead-Letter Quarantine
        </span>
        <span className="text-[11px] text-indigo-700 font-medium">Rejected row handling</span>
      </div>

      <div className="space-y-1.5">
        <div
          role="group"
          aria-label="Dead-letter quarantine mode"
          className="inline-flex rounded-lg border border-outline bg-slate-50 p-1 gap-1"
        >
          <button
            type="button"
            disabled={disabled}
            aria-pressed={draft.mode === 'fail_partition'}
            data-testid={`${idPrefix}-dlq-mode-fail`}
            onClick={() => onChange({ mode: 'fail_partition' })}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 ${
              draft.mode === 'fail_partition'
                ? 'bg-indigo-50 ring-1 ring-inset ring-indigo-600 text-indigo-900 shadow-2xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Fail partition
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-pressed={draft.mode === 'quarantine_continue'}
            data-testid={`${idPrefix}-dlq-mode-quarantine`}
            onClick={() => onChange({ mode: 'quarantine_continue' })}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 ${
              draft.mode === 'quarantine_continue'
                ? 'bg-indigo-50 ring-1 ring-inset ring-indigo-600 text-indigo-900 shadow-2xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Quarantine &amp; continue
          </button>
        </div>

        {!isQuarantine && (
          <p className="text-[11px] text-slate-500">
            Rows that fail validation stop the partition immediately. Switch to Quarantine &amp;
            continue to write encrypted rejected rows to object storage.
          </p>
        )}
      </div>

      {isQuarantine && (
        <div className="space-y-3 pt-1">
          {/* 1. Object-store URI prefix */}
          <FormField
            id={uriPrefixId}
            label="Object-store URI prefix"
            labelClassName="mb-1 text-slate-700 font-medium"
            error={validation.uriPrefixError}
            errorLive="polite"
            errorCompact
            extraDescribedBy={uriPrefixHintId}
          >
            {(fieldProps) => (
              <>
                <TextInput
                  {...fieldProps}
                  type="text"
                  required
                  placeholder="s3://bucket-name/dlq/prefix/"
                  disabled={disabled}
                  value={draft.uriPrefixInput}
                  onChange={(e) => onChange({ uriPrefixInput: e.target.value })}
                  className="w-full rounded-md px-2.5 py-1.5 text-xs font-mono"
                />
                <p id={uriPrefixHintId} className="mt-1 text-[11px] text-slate-500">
                  Supports s3://, gs://, az://, abfs://, or abfss://
                </p>
              </>
            )}
          </FormField>

          {/* 2. Encryption key & optional Key version */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-start">
            <div className="sm:col-span-2">
              <FormField
                id={encryptionKeyId}
                label="Encryption key"
                labelClassName="mb-1 text-slate-700 font-medium"
                error={validation.encryptionKeyIdError}
                errorLive="polite"
                errorCompact
                extraDescribedBy={encryptionKeyHintId}
              >
                {(fieldProps) => (
                  <>
                    {showKeySelect ? (
                      <Select
                        {...fieldProps}
                        ref={encryptionKeySelectRef}
                        required
                        disabled={disabled}
                        value={trimmedEncryptionKeyId}
                        onChange={(e) => {
                          if (e.target.value === CUSTOM_KEY_SENTINEL) {
                            armManualKeyFocusRestore();
                            setUseManualKeyInput(true);
                            return;
                          }
                          onChange({ encryptionKeyIdInput: e.target.value });
                        }}
                        className="w-full rounded-md px-2.5 py-1.5 text-xs"
                      >
                        <option value="">Select encryption key…</option>
                        {hasUnlistedCurrentKey && (
                          <option value={trimmedEncryptionKeyId}>
                            {trimmedEncryptionKeyId} (unlisted)
                          </option>
                        )}
                        {keyOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                        <option value={CUSTOM_KEY_SENTINEL}>Enter key ID manually…</option>
                      </Select>
                    ) : (
                      <TextInput
                        {...fieldProps}
                        ref={encryptionKeyInputRef}
                        type="text"
                        required
                        placeholder="e.g. dlq-kek"
                        disabled={disabled}
                        value={draft.encryptionKeyIdInput}
                        onChange={(e) => onChange({ encryptionKeyIdInput: e.target.value })}
                        className="w-full rounded-md px-2.5 py-1.5 text-xs font-mono"
                      />
                    )}
                    <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px] text-slate-500">
                      <span
                        id={encryptionKeyHintId}
                        role="status"
                        aria-live="polite"
                        aria-atomic="true"
                      >
                        {!canReadKeyMetadata
                          ? 'Enter an approved key ID (keys:read not granted).'
                          : keysQuery.isLoading || keyMetadataQuery.isLoading
                            ? 'Loading available keys…'
                            : (keyMetadataQuery.error || keysQuery.error) && keyOptions.length === 0
                              ? 'Could not load key list; enter a key ID directly.'
                              : keyMetadataQuery.error || keysQuery.error
                                ? 'Some key metadata could not be loaded; verify or enter a KEK ID directly.'
                                : 'Required to encrypt quarantined records.'}
                      </span>
                      {(hasKeyQueryError || showChooseFromListButton) && (
                        <div className="flex items-center gap-2 shrink-0">
                          {hasKeyQueryError && (
                            <OutlinedButton
                              tone="warning"
                              size="sm"
                              disabled={disabled}
                              pending={isRetryingKeys}
                              data-testid={`${idPrefix}-dlq-keys-retry`}
                              onClick={handleRetryKeyQueries}
                              className="shrink-0"
                            >
                              <RefreshCw
                                className={`h-3 w-3 ${isRetryingKeys ? 'animate-spin' : ''}`}
                                aria-hidden="true"
                              />
                              <span>{isRetryingKeys ? 'Retrying…' : 'Retry'}</span>
                            </OutlinedButton>
                          )}
                          {showChooseFromListButton && (
                            <button
                              type="button"
                              disabled={disabled}
                              onClick={() => {
                                armChooseFromListFocusRestore();
                                setUseManualKeyInput(false);
                              }}
                              className="inline-flex min-h-6 shrink-0 items-center font-medium text-indigo-700 hover:text-indigo-900 underline underline-offset-2 cursor-pointer disabled:opacity-50"
                            >
                              Choose from list
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </>
                )}
              </FormField>
            </div>

            <div className="sm:col-span-1">
              <FormField
                id={keyVersionId}
                label="Key version"
                labelClassName="mb-1 text-slate-700 font-medium whitespace-nowrap"
                error={validation.encryptionKeyVersionError}
                errorLive="polite"
                errorCompact
              >
                {(fieldProps) => (
                  <TextInput
                    {...fieldProps}
                    type="number"
                    min={1}
                    placeholder="Latest"
                    disabled={disabled}
                    value={draft.encryptionKeyVersionInput}
                    onChange={(e) => onChange({ encryptionKeyVersionInput: e.target.value })}
                    className="w-full rounded-md px-2.5 py-1.5 text-xs font-mono tabular-nums"
                  />
                )}
              </FormField>
            </div>
          </div>

          {/* 3 & 4. Max rejected rows per partition & Allowed columns */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
            <FormField
              id={maxRejectedId}
              label="Max rejected rows per partition"
              labelClassName="mb-1 text-slate-700 font-medium"
              error={validation.maxRejectedRowsError}
              errorLive="polite"
              errorCompact
              extraDescribedBy={maxRejectedHintId}
            >
              {(fieldProps) => (
                <>
                  <TextInput
                    {...fieldProps}
                    type="number"
                    min={1}
                    max={MAX_REJECTED_ROWS_PER_PARTITION_LIMIT}
                    placeholder={String(DEFAULT_MAX_REJECTED_ROWS_PER_PARTITION)}
                    disabled={disabled}
                    value={draft.maxRejectedRowsInput}
                    onChange={(e) => onChange({ maxRejectedRowsInput: e.target.value })}
                    className="w-full rounded-md px-2.5 py-1.5 text-xs font-mono tabular-nums"
                  />
                  <p id={maxRejectedHintId} className="mt-1 text-[11px] text-slate-500">
                    Range: 1 to 1,000,000 (default 500)
                  </p>
                </>
              )}
            </FormField>

            {/* 4. Allowed columns (optional) */}
            <div className="flex flex-col">
              <label htmlFor={allowedColumnsId} className="mb-1 text-slate-700 font-medium">
                Allowed columns (optional)
              </label>
              <div
                className={`min-h-[34px] w-full rounded-md border bg-white px-2 py-1 flex flex-wrap items-center gap-1.5 focus-within:outline-2 focus-within:outline-offset-2 ${
                  validation.allowedColumnsError
                    ? 'border-rose-600 focus-within:border-rose-600 focus-within:outline-rose-600'
                    : 'border-outline focus-within:border-indigo-600 focus-within:outline-indigo-600'
                }`}
              >
                {draft.allowedColumns.map((col, index) => (
                  <span
                    key={col}
                    className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 py-0 pl-2 pr-0.5 font-mono text-[11px] text-slate-800"
                  >
                    {col}
                    <button
                      ref={getAllowedColumnRemoveRef(index)}
                      type="button"
                      disabled={disabled}
                      aria-label={`Remove ${col}`}
                      onClick={() => handleRemoveAllowedColumn(col, index)}
                      className="inline-flex min-h-6 min-w-6 items-center justify-center rounded text-slate-500 hover:text-slate-900 focus-ring-visible cursor-pointer disabled:opacity-50"
                    >
                      <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </span>
                ))}
                <input
                  ref={allowedColumnsInputRef}
                  id={allowedColumnsId}
                  type="text"
                  disabled={disabled}
                  value={draft.allowedColumnInput}
                  aria-invalid={validation.allowedColumnsError ? true : undefined}
                  aria-describedby={allowedColumnsDescribedBy}
                  placeholder={
                    draft.allowedColumns.length === 0
                      ? 'Add column name, press Enter…'
                      : 'Add column…'
                  }
                  onChange={(e) => onChange({ allowedColumnInput: e.target.value })}
                  onKeyDown={handleAllowedColumnsKeyDown}
                  onBlur={() => commitAllowedColumnInput(draft.allowedColumnInput)}
                  className="min-w-[120px] flex-1 border-0 bg-transparent p-0.5 text-xs font-mono text-on-surface placeholder:text-placeholder placeholder:opacity-100 focus:outline-hidden focus:ring-0 disabled:text-slate-500"
                />
              </div>
              <FieldError
                id={allowedColumnsErrorId}
                error={validation.allowedColumnsError}
                live="polite"
                compact
              />
              <p id={allowedColumnsHintId} className="mt-1 text-[11px] text-slate-500">
                Columns copied into quarantined rows. Reserved metadata columns are excluded.
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
