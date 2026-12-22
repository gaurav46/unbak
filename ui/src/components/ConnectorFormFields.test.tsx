import { describe, expect, it } from 'vitest';
import {
  emptyConnectionForm,
  emptySinkForm,
  validateAndBuildConnectionPayload,
  validateAndBuildSinkPayload,
} from './ConnectorFormFields';

describe('ConnectorFormFields validation', () => {
  it('returns field-keyed errors for invalid mssql-bak connection fields', () => {
    const form = {
      ...emptyConnectionForm(),
      name: '',
      kind: 'mssql-bak',
      uri: 'http://not-valid-scheme',
      secretId: 'not-a-uuid',
      advancedJson: '{bad json',
    };

    const result = validateAndBuildConnectionPayload(form, {
      requireName: true,
      validateUuid: true,
    });

    expect(result.error).toBeDefined();
    expect(result.fieldErrors?.name).toMatch(/name is required/i);
    expect(result.fieldErrors?.uri).toMatch(/backup uri must start with/i);
    expect(result.fieldErrors?.secretId).toMatch(/valid uuid/i);
    expect(result.fieldErrors?.advancedJson).toMatch(/not valid json/i);
    expect(result.firstInvalidField).toBe('name');
  });

  it('returns uri as firstInvalidField when name is valid and backup URI is invalid', () => {
    const form = {
      ...emptyConnectionForm(),
      name: 'prod-mssql',
      kind: 'mssql-bak',
      uri: 'https://bad-scheme.example/backup.bak',
    };

    const result = validateAndBuildConnectionPayload(form, {
      requireName: true,
      validateUuid: false,
    });

    expect(result.error).toBeDefined();
    expect(Object.keys(result.fieldErrors ?? {})).toEqual(['uri']);
    expect(result.fieldErrors?.uri).toMatch(/backup uri must start with/i);
    expect(result.firstInvalidField).toBe('uri');
  });

  it('returns field-keyed errors for postgres host, port, and database', () => {
    const form = {
      ...emptyConnectionForm(),
      name: 'clinical-pg',
      kind: 'postgres',
      host: '',
      port: '99999',
      database: '',
    };

    const result = validateAndBuildConnectionPayload(form, {
      requireName: true,
      validateUuid: false,
    });

    expect(result.error).toBeDefined();
    expect(result.fieldErrors?.host).toMatch(/host is required/i);
    expect(result.fieldErrors?.port).toMatch(/port must be/i);
    expect(result.fieldErrors?.database).toMatch(/database is required/i);
    expect(result.firstInvalidField).toBe('host');
  });

  it('returns field-keyed errors for iceberg sink objectStoreUrl, namespace, and advancedJson', () => {
    const form = {
      ...emptySinkForm(),
      name: 'lake-sink',
      kind: 'iceberg',
      objectStoreUrl: 'http://invalid-scheme',
      namespace: '',
      advancedJson: 'not-json',
    };

    const result = validateAndBuildSinkPayload(form, {
      requireName: true,
      validateUuid: false,
    });

    expect(result.error).toBeDefined();
    expect(result.fieldErrors?.objectStoreUrl).toMatch(/object store url must use/i);
    expect(result.fieldErrors?.namespace).toMatch(/namespace is required/i);
    expect(result.fieldErrors?.advancedJson).toMatch(/not valid json/i);
    expect(result.firstInvalidField).toBeDefined();
  });

  it('returns field-keyed error for invalid clickhouse endpoint', () => {
    const form = {
      ...emptySinkForm(),
      name: 'ch-sink',
      kind: 'clickhouse',
      endpoint: 'ftp://wrong-scheme:8443',
    };

    const result = validateAndBuildSinkPayload(form, {
      requireName: true,
      validateUuid: false,
    });

    expect(result.error).toBeDefined();
    expect(result.fieldErrors?.endpoint).toMatch(/endpoint url must start with/i);
    expect(result.firstInvalidField).toBe('endpoint');
  });
});
