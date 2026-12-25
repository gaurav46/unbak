import { Check, Lock } from 'lucide-react';
import { FormField, TextInput } from './FormControls';

export type ConnectionCredentialFormat = 'aws_s3' | 'azure_blob' | 'database' | 'raw';

export type AzureBlobAuthMode = 'sas' | 'bearer';

export interface ConnectionCredentialValue {
  format: ConnectionCredentialFormat;
  // AWS / S3 Access Keys
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  region: string;
  // Azure Blob SAS / Token
  azureMode: AzureBlobAuthMode;
  sasToken: string;
  bearerToken: string;
  // Database Credentials
  username: string;
  password: string;
  // Raw Token / Password
  rawValue: string;
}

export type ConnectionCredentialErrorField =
  'accessKeyId' | 'secretAccessKey' | 'sasToken' | 'bearerToken' | 'password' | 'rawValue';

export interface ConnectionCredentialValidationResult {
  payload: string | null;
  error: string | null;
  errorField?: ConnectionCredentialErrorField;
}

export function createEmptyConnectionCredential(
  format: ConnectionCredentialFormat = 'raw',
): ConnectionCredentialValue {
  return {
    format,
    accessKeyId: '',
    secretAccessKey: '',
    sessionToken: '',
    region: '',
    azureMode: 'sas',
    sasToken: '',
    bearerToken: '',
    username: '',
    password: '',
    rawValue: '',
  };
}

/**
 * Infers the most appropriate default credential format from the active connector kind and URI.
 */
export function inferDefaultConnectionCredentialFormat(
  kind: string,
  uri?: string,
): ConnectionCredentialFormat {
  const normalizedKind = kind.trim().toLowerCase();
  if (normalizedKind === 'postgres' || normalizedKind === 'clickhouse') {
    return 'database';
  }
  const normalizedUri = (uri ?? '').trim().toLowerCase();
  if (normalizedUri.startsWith('s3://') || normalizedUri.startsWith('s3a://')) {
    return 'aws_s3';
  }
  if (
    normalizedUri.startsWith('az://') ||
    normalizedUri.startsWith('abfs://') ||
    normalizedUri.startsWith('abfss://')
  ) {
    return 'azure_blob';
  }
  return 'raw';
}

export function connectionCredentialFieldId(
  idPrefix: string,
  field: ConnectionCredentialErrorField,
): string {
  switch (field) {
    case 'accessKeyId':
      return `${idPrefix}-access-key-id`;
    case 'secretAccessKey':
      return `${idPrefix}-secret-access-key`;
    case 'sasToken':
      return `${idPrefix}-sas-token`;
    case 'bearerToken':
      return `${idPrefix}-bearer-token`;
    case 'password':
      return `${idPrefix}-password`;
    case 'rawValue':
      return `${idPrefix}-raw-value`;
    default: {
      const _exhaustive: never = field;
      return _exhaustive;
    }
  }
}

/**
 * Validates and serializes connection credential fields right before client-side ML-KEM-768
 * sealing.
 *
 * Matches `ProbeCredentials::from_secret_bytes` in `crates/unbak-worker/src/probes.rs`:
 * - `aws_s3` -> JSON `{"access_key_id", "secret_access_key", "session_token"?, "region"?}`
 * - `azure_blob` (`sas`) -> JSON `{"sas_token"}` (leading `?` stripped)
 * - `azure_blob` (`bearer`) -> JSON `{"token"}`
 * - `database` -> JSON `{"username"?, "password"}`
 * - `raw` -> raw token or password string (backward-compatible)
 */
export function validateAndSerializeConnectionCredential(
  value: ConnectionCredentialValue,
  options: { required: boolean },
): ConnectionCredentialValidationResult {
  switch (value.format) {
    case 'aws_s3': {
      const accessKeyId = value.accessKeyId.trim();
      const secretAccessKey = value.secretAccessKey.trim();
      const sessionToken = value.sessionToken.trim();
      const region = value.region.trim();
      const anyFilled =
        accessKeyId.length > 0 ||
        secretAccessKey.length > 0 ||
        sessionToken.length > 0 ||
        region.length > 0;

      if (!anyFilled) {
        if (options.required) {
          return {
            payload: null,
            error: 'Enter an AWS Access Key ID.',
            errorField: 'accessKeyId',
          };
        }
        return { payload: null, error: null };
      }

      if (!accessKeyId) {
        return {
          payload: null,
          error: 'Enter an AWS Access Key ID.',
          errorField: 'accessKeyId',
        };
      }
      if (!secretAccessKey) {
        return {
          payload: null,
          error: 'Enter an AWS Secret Access Key.',
          errorField: 'secretAccessKey',
        };
      }

      const serialized: Record<string, string> = {
        access_key_id: accessKeyId,
        secret_access_key: secretAccessKey,
      };
      if (sessionToken) {
        serialized.session_token = sessionToken;
      }
      if (region) {
        serialized.region = region;
      }
      return { payload: JSON.stringify(serialized), error: null };
    }

    case 'azure_blob': {
      if (value.azureMode === 'sas') {
        const rawTrimmed = value.sasToken.trim();
        if (!rawTrimmed) {
          if (options.required) {
            return {
              payload: null,
              error: 'Enter an Azure Blob SAS token.',
              errorField: 'sasToken',
            };
          }
          return { payload: null, error: null };
        }
        const stripped = rawTrimmed.replace(/^\?+/, '').trim();
        if (!stripped) {
          return {
            payload: null,
            error: 'Enter a valid Azure Blob SAS token (query parameters after ?).',
            errorField: 'sasToken',
          };
        }
        return {
          payload: JSON.stringify({ sas_token: stripped }),
          error: null,
        };
      }

      const bearerToken = value.bearerToken.trim();
      if (!bearerToken) {
        if (options.required) {
          return {
            payload: null,
            error: 'Enter an Azure Blob bearer token.',
            errorField: 'bearerToken',
          };
        }
        return { payload: null, error: null };
      }
      return {
        payload: JSON.stringify({ token: bearerToken }),
        error: null,
      };
    }

    case 'database': {
      const username = value.username.trim();
      const hasPassword = value.password.length > 0;

      if (!username && !hasPassword) {
        if (options.required) {
          return {
            payload: null,
            error: 'Enter a database password.',
            errorField: 'password',
          };
        }
        return { payload: null, error: null };
      }
      if (!hasPassword) {
        return {
          payload: null,
          error: 'Enter a database password alongside the username.',
          errorField: 'password',
        };
      }

      const serialized: Record<string, string> = {};
      if (username) {
        serialized.username = username;
      }
      serialized.password = value.password;
      return { payload: JSON.stringify(serialized), error: null };
    }

    case 'raw': {
      if (!value.rawValue.trim()) {
        if (options.required) {
          return {
            payload: null,
            error: 'Enter the credential secret to envelope-encrypt.',
            errorField: 'rawValue',
          };
        }
        return { payload: null, error: null };
      }
      return { payload: value.rawValue, error: null };
    }

    default: {
      const _exhaustive: never = value.format;
      return _exhaustive;
    }
  }
}

const FORMAT_OPTIONS: readonly { value: ConnectionCredentialFormat; label: string }[] = [
  { value: 'aws_s3', label: 'AWS / S3 Access Keys' },
  { value: 'azure_blob', label: 'Azure Blob SAS / Token' },
  { value: 'database', label: 'Database Credentials' },
  { value: 'raw', label: 'Raw Token' },
];

export interface ConnectionCredentialFieldsProps {
  idPrefix: string;
  variant: 'create' | 'edit';
  value: ConnectionCredentialValue;
  onChange: (next: ConnectionCredentialValue) => void;
  error?: string | null;
  errorField?: ConnectionCredentialErrorField;
  disabled?: boolean;
}

export function ConnectionCredentialFields({
  idPrefix,
  variant,
  value,
  onChange,
  error,
  errorField,
  disabled = false,
}: ConnectionCredentialFieldsProps) {
  const isEdit = variant === 'edit';
  const isStructured = value.format !== 'raw';

  const helperText = isEdit
    ? isStructured
      ? 'Leave blank to keep the current credential. Serialized to JSON and sealed in browser with ML-KEM-768 before upload; plaintext is never shown again.'
      : 'Leave blank to keep the current credential. Sealed in browser with ML-KEM-768 before upload; plaintext is never shown again.'
    : isStructured
      ? 'Serialized to JSON and encrypted in your browser before storage; plaintext is never shown again.'
      : 'Encrypted in your browser before storage; plaintext is never shown again.';

  const fieldErrorFor = (field: ConnectionCredentialErrorField): string | undefined =>
    error && errorField === field ? error : undefined;

  return (
    <div className="space-y-3.5">
      <div>
        <span className="block text-xs font-medium text-slate-700">Credential Format</span>
        <div
          role="group"
          aria-label="Credential Format"
          className="mt-1.5 grid grid-cols-2 overflow-hidden rounded-lg border border-outline sm:grid-cols-4"
        >
          {FORMAT_OPTIONS.map((option, idx) => {
            const active = value.format === option.value;
            return (
              <button
                key={option.value}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                onClick={() => onChange({ ...value, format: option.value })}
                className={`focus-ring-visible inline-flex items-center justify-center gap-1 px-2 py-2 text-center text-[11px] leading-tight transition-colors disabled:opacity-50 ${
                  idx > 0 ? 'border-l border-outline' : ''
                } ${idx >= 2 ? 'border-t border-outline sm:border-t-0' : ''} ${
                  active
                    ? 'bg-indigo-100 font-semibold text-indigo-900'
                    : 'bg-white font-medium text-slate-700 hover:bg-slate-50'
                }`}
              >
                {active && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                <span>{option.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {value.format === 'aws_s3' && (
        <div className="space-y-3">
          <FormField
            id={connectionCredentialFieldId(idPrefix, 'accessKeyId')}
            label="Access Key ID"
            error={fieldErrorFor('accessKeyId')}
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                autoComplete="off"
                spellCheck={false}
                required={!isEdit}
                disabled={disabled}
                value={value.accessKeyId}
                onChange={(e) => onChange({ ...value, accessKeyId: e.target.value })}
                placeholder="AKIAIOSFODNN7EXAMPLE"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>

          <FormField
            id={connectionCredentialFieldId(idPrefix, 'secretAccessKey')}
            label={isEdit ? 'New Secret Access Key (write-only)' : 'Secret Access Key (write-only)'}
            error={fieldErrorFor('secretAccessKey')}
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="password"
                autoComplete="new-password"
                required={!isEdit}
                disabled={disabled}
                value={value.secretAccessKey}
                onChange={(e) => onChange({ ...value, secretAccessKey: e.target.value })}
                placeholder={
                  isEdit
                    ? 'Leave blank to keep current AWS secret access key'
                    : 'AWS secret access key'
                }
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FormField id={`${idPrefix}-session-token`} label="Session Token (optional)">
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  type="password"
                  autoComplete="new-password"
                  disabled={disabled}
                  value={value.sessionToken}
                  onChange={(e) => onChange({ ...value, sessionToken: e.target.value })}
                  placeholder="Temporary STS session token"
                  className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                />
              )}
            </FormField>

            <FormField id={`${idPrefix}-region`} label="Region (optional)">
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={disabled}
                  value={value.region}
                  onChange={(e) => onChange({ ...value, region: e.target.value })}
                  placeholder="us-east-1"
                  className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                />
              )}
            </FormField>
          </div>
        </div>
      )}

      {value.format === 'azure_blob' && (
        <div className="space-y-3">
          <div>
            <span className="block text-xs font-medium text-slate-700">Azure Auth Method</span>
            <div
              role="group"
              aria-label="Azure Auth Method"
              className="mt-1.5 inline-flex overflow-hidden rounded-lg border border-outline"
            >
              <button
                type="button"
                disabled={disabled}
                aria-pressed={value.azureMode === 'sas'}
                onClick={() => onChange({ ...value, azureMode: 'sas' })}
                className={`focus-ring-visible inline-flex items-center gap-1.5 border-r border-outline px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                  value.azureMode === 'sas'
                    ? 'bg-indigo-100 font-semibold text-indigo-900'
                    : 'bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                {value.azureMode === 'sas' && (
                  <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>SAS Token</span>
              </button>
              <button
                type="button"
                disabled={disabled}
                aria-pressed={value.azureMode === 'bearer'}
                onClick={() => onChange({ ...value, azureMode: 'bearer' })}
                className={`focus-ring-visible inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                  value.azureMode === 'bearer'
                    ? 'bg-indigo-100 font-semibold text-indigo-900'
                    : 'bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                {value.azureMode === 'bearer' && (
                  <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>Bearer Token</span>
              </button>
            </div>
          </div>

          {value.azureMode === 'sas' ? (
            <FormField
              id={connectionCredentialFieldId(idPrefix, 'sasToken')}
              label={isEdit ? 'New SAS Token (write-only)' : 'SAS Token (write-only)'}
              hint="Leading ? is trimmed automatically before encryption."
              error={fieldErrorFor('sasToken')}
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  type="password"
                  autoComplete="new-password"
                  required={!isEdit}
                  disabled={disabled}
                  value={value.sasToken}
                  onChange={(e) => onChange({ ...value, sasToken: e.target.value })}
                  placeholder={
                    isEdit
                      ? 'Leave blank to keep current SAS token'
                      : 'sv=2022-11-02&ss=b&srt=co&sp=rl&se=...'
                  }
                  className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                />
              )}
            </FormField>
          ) : (
            <FormField
              id={connectionCredentialFieldId(idPrefix, 'bearerToken')}
              label={isEdit ? 'New Bearer Token (write-only)' : 'Bearer Token (write-only)'}
              error={fieldErrorFor('bearerToken')}
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  type="password"
                  autoComplete="new-password"
                  required={!isEdit}
                  disabled={disabled}
                  value={value.bearerToken}
                  onChange={(e) => onChange({ ...value, bearerToken: e.target.value })}
                  placeholder={
                    isEdit
                      ? 'Leave blank to keep current bearer token'
                      : 'Azure AD / Entra ID OAuth bearer token'
                  }
                  className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
                />
              )}
            </FormField>
          )}
        </div>
      )}

      {value.format === 'database' && (
        <div className="space-y-3">
          <FormField id={`${idPrefix}-username`} label="Username (optional)">
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                autoComplete="off"
                spellCheck={false}
                disabled={disabled}
                value={value.username}
                onChange={(e) => onChange({ ...value, username: e.target.value })}
                placeholder="e.g. unbak_reader (defaults to postgres if omitted)"
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>

          <FormField
            id={connectionCredentialFieldId(idPrefix, 'password')}
            label={isEdit ? 'New Password (write-only)' : 'Password (write-only)'}
            error={fieldErrorFor('password')}
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="password"
                autoComplete="new-password"
                required={!isEdit}
                disabled={disabled}
                value={value.password}
                onChange={(e) => onChange({ ...value, password: e.target.value })}
                placeholder={
                  isEdit ? 'Leave blank to keep current database password' : 'Database password'
                }
                className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
              />
            )}
          </FormField>
        </div>
      )}

      {value.format === 'raw' && (
        <FormField
          id={connectionCredentialFieldId(idPrefix, 'rawValue')}
          label={isEdit ? 'New Secret Value (write-only)' : 'Secret Value (write-only)'}
          error={fieldErrorFor('rawValue')}
        >
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="password"
              autoComplete="new-password"
              required={!isEdit}
              disabled={disabled}
              value={value.rawValue}
              onChange={(e) => onChange({ ...value, rawValue: e.target.value })}
              placeholder={
                isEdit
                  ? 'Leave blank to keep current secret value'
                  : 'Password, access key, or raw JSON payload'
              }
              className="mt-1 w-full rounded-md px-2.5 py-1.5 text-sm font-mono"
            />
          )}
        </FormField>
      )}

      <p className="flex items-start gap-1.5 text-[11px] text-slate-600">
        <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
        <span>{helperText}</span>
      </p>
    </div>
  );
}
