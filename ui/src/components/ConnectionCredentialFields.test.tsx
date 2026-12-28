import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  inferDefaultConnectionCredentialFormat,
  resolveDatabaseUsernameGuidance,
} from '../lib/connectionCredentialFormat';
import {
  ConnectionCredentialFields,
  connectionCredentialFieldId,
  createEmptyConnectionCredential,
  validateAndSerializeConnectionCredential,
} from './ConnectionCredentialFields';

describe('inferDefaultConnectionCredentialFormat', () => {
  it('selects aws_s3 for s3:// and s3a:// URIs regardless of connector kind', () => {
    expect(inferDefaultConnectionCredentialFormat('mssql-bak', 's3://clinical-backups/prod/')).toBe(
      'aws_s3',
    );
    expect(inferDefaultConnectionCredentialFormat('iceberg', 'S3A://lakehouse/warehouse')).toBe(
      'aws_s3',
    );
  });

  it('selects azure_blob for az://, abfs://, and abfss:// URIs', () => {
    expect(inferDefaultConnectionCredentialFormat('mssql-bak', 'az://backups/daily')).toBe(
      'azure_blob',
    );
    expect(inferDefaultConnectionCredentialFormat('iceberg', 'abfs://container/warehouse')).toBe(
      'azure_blob',
    );
    expect(inferDefaultConnectionCredentialFormat('iceberg', 'abfss://container/warehouse')).toBe(
      'azure_blob',
    );
  });

  it('selects database for postgres and clickhouse connectors even if a stale URI is present', () => {
    expect(inferDefaultConnectionCredentialFormat('postgres')).toBe('database');
    expect(inferDefaultConnectionCredentialFormat('postgres', 's3://stale-bucket/prefix')).toBe(
      'database',
    );
    expect(inferDefaultConnectionCredentialFormat('clickhouse', 'az://stale-container/path')).toBe(
      'database',
    );
  });

  it('falls back to raw for file://, gs://, or unknown connector kinds', () => {
    expect(inferDefaultConnectionCredentialFormat('mssql-bak', 'file:///backups/a.bak')).toBe(
      'raw',
    );
    expect(inferDefaultConnectionCredentialFormat('mssql-bak', 'gs://bucket/prefix')).toBe('raw');
    expect(inferDefaultConnectionCredentialFormat('mssql-bak', '')).toBe('raw');
  });
});

describe('resolveDatabaseUsernameGuidance', () => {
  it('returns ClickHouse username guidance with unbak_writer and default user hint', () => {
    expect(resolveDatabaseUsernameGuidance('clickhouse')).toEqual({
      placeholder: 'e.g. unbak_writer',
      hint: 'Leave blank to use the ClickHouse default user.',
    });
    expect(resolveDatabaseUsernameGuidance('  ClickHouse  ')).toEqual({
      placeholder: 'e.g. unbak_writer',
      hint: 'Leave blank to use the ClickHouse default user.',
    });
  });

  it('returns PostgreSQL username guidance with unbak_ro and postgres default hint', () => {
    expect(resolveDatabaseUsernameGuidance('postgres')).toEqual({
      placeholder: 'e.g. unbak_ro',
      hint: 'Leave blank to default to postgres.',
    });
    expect(resolveDatabaseUsernameGuidance('  POSTGRES  ')).toEqual({
      placeholder: 'e.g. unbak_ro',
      hint: 'Leave blank to default to postgres.',
    });
  });

  it('returns neutral guidance when connector kind is absent or unrecognized', () => {
    const expected = {
      placeholder: 'e.g. unbak_writer or unbak_ro',
      hint: 'Leave blank to use the engine default (postgres for PostgreSQL, default for ClickHouse).',
    };
    expect(resolveDatabaseUsernameGuidance()).toEqual(expected);
    expect(resolveDatabaseUsernameGuidance(null)).toEqual(expected);
    expect(resolveDatabaseUsernameGuidance('')).toEqual(expected);
    expect(resolveDatabaseUsernameGuidance('mssql-bak')).toEqual(expected);
  });
});

describe('ConnectionCredentialFields rendering', () => {
  it('renders connector-tailored database username placeholder and hint without pre-filling value', () => {
    const { rerender } = render(
      <ConnectionCredentialFields
        idPrefix="test-cred"
        variant="create"
        value={createEmptyConnectionCredential('database')}
        onChange={vi.fn()}
        connectorKind="clickhouse"
      />,
    );

    const usernameInput = screen.getByLabelText(/username \(optional\)/i);
    expect(usernameInput).toHaveValue('');
    expect(usernameInput).toHaveAttribute('placeholder', 'e.g. unbak_writer');
    expect(screen.getByText('Leave blank to use the ClickHouse default user.')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/postgres|unbak_reader/i);

    rerender(
      <ConnectionCredentialFields
        idPrefix="test-cred"
        variant="create"
        value={createEmptyConnectionCredential('database')}
        onChange={vi.fn()}
        connectorKind="postgres"
      />,
    );
    expect(usernameInput).toHaveAttribute('placeholder', 'e.g. unbak_ro');
    expect(screen.getByText('Leave blank to default to postgres.')).toBeInTheDocument();

    rerender(
      <ConnectionCredentialFields
        idPrefix="test-cred"
        variant="edit"
        value={createEmptyConnectionCredential('database')}
        onChange={vi.fn()}
      />,
    );
    expect(usernameInput).toHaveAttribute('placeholder', 'e.g. unbak_writer or unbak_ro');
    expect(
      screen.getByText(
        'Leave blank to use the engine default (postgres for PostgreSQL, default for ClickHouse).',
      ),
    ).toBeInTheDocument();
  });

  it('applies sm:border-l only to index 2 in the credential format picker to avoid doubled left border on mobile', () => {
    render(
      <ConnectionCredentialFields
        idPrefix="test-cred"
        variant="create"
        value={createEmptyConnectionCredential('database')}
        onChange={vi.fn()}
      />,
    );

    const formatGroup = screen.getByRole('group', { name: /credential format/i });
    const buttons = within(formatGroup).getAllByRole('button');
    expect(buttons).toHaveLength(4);

    // Index 0: no left border
    expect(buttons[0]!.className.split(/\s+/)).not.toContain('border-l');
    expect(buttons[0]!.className.split(/\s+/)).not.toContain('sm:border-l');

    // Index 1: unconditional left border
    expect(buttons[1]!.className.split(/\s+/)).toContain('border-l');
    expect(buttons[1]!.className.split(/\s+/)).toContain('border-outline');

    // Index 2 (Database Credentials): sm:border-l only (no unconditional border-l)
    const idx2Classes = buttons[2]!.className.split(/\s+/);
    expect(idx2Classes).not.toContain('border-l');
    expect(idx2Classes).toContain('sm:border-l');
    expect(idx2Classes).toContain('sm:border-outline');
    expect(idx2Classes).toContain('border-t');

    // Index 3: unconditional left border
    expect(buttons[3]!.className.split(/\s+/)).toContain('border-l');
    expect(buttons[3]!.className.split(/\s+/)).toContain('border-outline');
  });
});

describe('validateAndSerializeConnectionCredential', () => {
  it('serializes AWS / S3 credentials with required and optional keys', () => {
    const empty = createEmptyConnectionCredential('aws_s3');
    expect(validateAndSerializeConnectionCredential(empty, { required: true })).toEqual({
      payload: null,
      error: 'Enter an AWS Access Key ID.',
      errorField: 'accessKeyId',
    });
    expect(validateAndSerializeConnectionCredential(empty, { required: false })).toEqual({
      payload: null,
      error: null,
    });

    const missingSecret = { ...empty, accessKeyId: 'AKIAEXAMPLE123' };
    expect(validateAndSerializeConnectionCredential(missingSecret, { required: true })).toEqual({
      payload: null,
      error: 'Enter an AWS Secret Access Key.',
      errorField: 'secretAccessKey',
    });

    const partialOptional = { ...empty, region: 'us-west-2' };
    expect(validateAndSerializeConnectionCredential(partialOptional, { required: false })).toEqual({
      payload: null,
      error: 'Enter an AWS Access Key ID.',
      errorField: 'accessKeyId',
    });

    const minimal = {
      ...empty,
      accessKeyId: '  AKIAEXAMPLE123  ',
      secretAccessKey: '  synthetic-secret-key  ',
    };
    const minimalResult = validateAndSerializeConnectionCredential(minimal, { required: true });
    expect(minimalResult.error).toBeNull();
    expect(JSON.parse(minimalResult.payload!)).toEqual({
      access_key_id: 'AKIAEXAMPLE123',
      secret_access_key: 'synthetic-secret-key',
    });

    const full = {
      ...minimal,
      sessionToken: '  sts-session-token  ',
      region: '  eu-central-1  ',
    };
    const fullResult = validateAndSerializeConnectionCredential(full, { required: true });
    expect(fullResult.error).toBeNull();
    expect(JSON.parse(fullResult.payload!)).toEqual({
      access_key_id: 'AKIAEXAMPLE123',
      secret_access_key: 'synthetic-secret-key',
      session_token: 'sts-session-token',
      region: 'eu-central-1',
    });
  });

  it('serializes Azure Blob SAS tokens without leading ? and supports Bearer tokens', () => {
    const empty = createEmptyConnectionCredential('azure_blob');
    expect(validateAndSerializeConnectionCredential(empty, { required: true })).toEqual({
      payload: null,
      error: 'Enter an Azure Blob SAS token.',
      errorField: 'sasToken',
    });
    expect(validateAndSerializeConnectionCredential(empty, { required: false })).toEqual({
      payload: null,
      error: null,
    });

    const onlyQuestionMarks = { ...empty, sasToken: ' ??? ' };
    expect(
      validateAndSerializeConnectionCredential(onlyQuestionMarks, { required: false }),
    ).toEqual({
      payload: null,
      error: 'Enter a valid Azure Blob SAS token (query parameters after ?).',
      errorField: 'sasToken',
    });

    const withLeadingQuestion = {
      ...empty,
      sasToken: ' ?sv=2022-11-02&ss=b&srt=co&sp=rl&sig=synthetic ',
    };
    const sasResult = validateAndSerializeConnectionCredential(withLeadingQuestion, {
      required: true,
    });
    expect(sasResult.error).toBeNull();
    expect(JSON.parse(sasResult.payload!)).toEqual({
      sas_token: 'sv=2022-11-02&ss=b&srt=co&sp=rl&sig=synthetic',
    });

    const bearerEmpty = { ...empty, azureMode: 'bearer' as const };
    expect(validateAndSerializeConnectionCredential(bearerEmpty, { required: true })).toEqual({
      payload: null,
      error: 'Enter an Azure Blob bearer token.',
      errorField: 'bearerToken',
    });
    const bearerResult = validateAndSerializeConnectionCredential(
      { ...bearerEmpty, bearerToken: '  oauth-bearer-token  ' },
      { required: true },
    );
    expect(bearerResult.error).toBeNull();
    expect(JSON.parse(bearerResult.payload!)).toEqual({
      token: 'oauth-bearer-token',
    });
  });

  it('serializes Database Credentials with optional username and required password', () => {
    const empty = createEmptyConnectionCredential('database');
    expect(validateAndSerializeConnectionCredential(empty, { required: true })).toEqual({
      payload: null,
      error: 'Enter a database password.',
      errorField: 'password',
    });
    expect(validateAndSerializeConnectionCredential(empty, { required: false })).toEqual({
      payload: null,
      error: null,
    });

    const userOnly = { ...empty, username: 'unbak_reader' };
    expect(validateAndSerializeConnectionCredential(userOnly, { required: false })).toEqual({
      payload: null,
      error: 'Enter a database password alongside the username.',
      errorField: 'password',
    });

    const passwordOnly = validateAndSerializeConnectionCredential(
      { ...empty, password: 'synthetic-db-password' },
      { required: true },
    );
    expect(passwordOnly.error).toBeNull();
    expect(JSON.parse(passwordOnly.payload!)).toEqual({
      password: 'synthetic-db-password',
    });

    const withUser = validateAndSerializeConnectionCredential(
      { ...empty, username: ' unbak_reader ', password: 'synthetic-db-password' },
      { required: true },
    );
    expect(withUser.error).toBeNull();
    expect(JSON.parse(withUser.payload!)).toEqual({
      username: 'unbak_reader',
      password: 'synthetic-db-password',
    });
  });

  it('preserves raw token payloads and maps field IDs deterministically', () => {
    const empty = createEmptyConnectionCredential('raw');
    expect(validateAndSerializeConnectionCredential(empty, { required: true })).toEqual({
      payload: null,
      error: 'Enter the credential secret to envelope-encrypt.',
      errorField: 'rawValue',
    });
    expect(validateAndSerializeConnectionCredential(empty, { required: false })).toEqual({
      payload: null,
      error: null,
    });

    expect(
      validateAndSerializeConnectionCredential(
        { ...empty, rawValue: 'plain-token-value' },
        { required: true },
      ),
    ).toEqual({
      payload: 'plain-token-value',
      error: null,
    });

    expect(connectionCredentialFieldId('create-conn', 'accessKeyId')).toBe(
      'create-conn-access-key-id',
    );
    expect(connectionCredentialFieldId('create-conn', 'secretAccessKey')).toBe(
      'create-conn-secret-access-key',
    );
    expect(connectionCredentialFieldId('create-conn', 'sasToken')).toBe('create-conn-sas-token');
    expect(connectionCredentialFieldId('create-conn', 'bearerToken')).toBe(
      'create-conn-bearer-token',
    );
    expect(connectionCredentialFieldId('create-conn', 'password')).toBe('create-conn-password');
    expect(connectionCredentialFieldId('create-conn', 'rawValue')).toBe('create-conn-raw-value');
  });
});
