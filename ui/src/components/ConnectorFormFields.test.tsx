import { useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import {
  DEFAULT_PROBE_POLL_INTERVAL_MS,
  DEFAULT_PROBE_POLL_TIMEOUT_MS,
  setProbePollIntervalMs,
  setProbePollTimeoutMs,
} from '../api/hooks';
import type { ConnectionTestResponse } from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { server } from '../mocks/server';
import {
  CONNECTION_FIELD_ID_SUFFIX,
  SINK_FIELD_ID_SUFFIX,
  connectionToForm,
  emptyConnectionForm,
  emptySinkForm,
  sinkToForm,
  validateAndBuildConnectionPayload,
  validateAndBuildSinkPayload,
  type ConnectionFormState,
} from '../lib/connectorFormState';
import { ConnectionStructuredFields, SinkStructuredFields } from './ConnectorFormFields';
import { truncateExternalRef } from '../lib/secretMetadata';
import { TestResultBox } from './TestResultBox';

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

  it('preserves PostgreSQL TLS fields for require/prefer, enforces hasPemCertificateBlock, and blocks non-tls_client_cert secrets', () => {
    const validCaPem = '-----BEGIN CERTIFICATE-----\nMAMCAQE=\n-----END CERTIFICATE-----';
    const tlsSecretId = '00000000-0000-4000-8013-000000000111';
    const backupSecretId = '00000000-0000-4000-8013-000000000222';
    const keys = [
      {
        id: tlsSecretId,
        name: 'pg-mtls-client',
        purpose: 'tls_client_cert',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 2,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: backupSecretId,
        name: 'prod-backup-key',
        purpose: 'backup_cert',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-11-02T09:47:00Z',
        rotated_at: null,
        used_by: [],
      },
    ];

    const basePg = {
      ...emptyConnectionForm('postgres'),
      name: 'prod-claims-pg',
      host: 'pg.synthetic.example',
      port: '5432',
      database: 'claims',
    };

    // require with mTLS only (blank CA -> WebPKI roots) preserves tls_client_secret_id and omits ca_certificate.
    const requireMtlsOnly = validateAndBuildConnectionPayload(
      { ...basePg, sslMode: 'require', tlsClientSecretId: tlsSecretId },
      { requireName: true, validateUuid: true, keys },
    );
    expect(requireMtlsOnly.error).toBeUndefined();
    expect(requireMtlsOnly.config).toEqual({
      host: 'pg.synthetic.example',
      port: 5432,
      database: 'claims',
      sslmode: 'require',
      tls_client_secret_id: tlsSecretId,
    });

    // prefer with both CA and mTLS preserves both fields.
    const preferBoth = validateAndBuildConnectionPayload(
      { ...basePg, sslMode: 'prefer', caCertificate: validCaPem, tlsClientSecretId: tlsSecretId },
      { requireName: true, validateUuid: true, keys },
    );
    expect(preferBoth.error).toBeUndefined();
    expect(preferBoth.config).toEqual({
      host: 'pg.synthetic.example',
      port: 5432,
      database: 'claims',
      sslmode: 'prefer',
      ca_certificate: validCaPem,
      tls_client_secret_id: tlsSecretId,
    });

    // disable omits both TLS fields.
    const disabledTls = validateAndBuildConnectionPayload(
      { ...basePg, sslMode: 'disable', caCertificate: validCaPem, tlsClientSecretId: tlsSecretId },
      { requireName: true, validateUuid: true, keys },
    );
    expect(disabledTls.error).toBeUndefined();
    expect(disabledTls.config).toEqual({
      host: 'pg.synthetic.example',
      port: 5432,
      database: 'claims',
      sslmode: 'disable',
    });

    // Rejects empty, reversed, single-line, and private-key PEM blocks even on sslmode=require.
    for (const badPem of [
      '-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----',
      '-----END CERTIFICATE-----\nMAMCAQE=\n-----BEGIN CERTIFICATE-----',
      '-----BEGIN CERTIFICATE----- MAMCAQE= -----END CERTIFICATE-----',
    ]) {
      const badPemRes = validateAndBuildConnectionPayload(
        { ...basePg, sslMode: 'require', caCertificate: badPem },
        { requireName: true, validateUuid: false, keys },
      );
      expect(badPemRes.error).toBeDefined();
      expect(badPemRes.fieldErrors?.caCertificate).toMatch(/pem certificate block/i);
      expect(badPemRes.firstInvalidField).toBe('caCertificate');
    }

    const privateKeyRes = validateAndBuildConnectionPayload(
      {
        ...basePg,
        sslMode: 'require',
        caCertificate: '-----BEGIN PRIVATE KEY-----\nMAMCAQE=\n-----END PRIVATE KEY-----',
      },
      { requireName: true, validateUuid: false, keys },
    );
    expect(privateKeyRes.fieldErrors?.caCertificate).toMatch(/must not contain a private key/i);

    // Blocks submission when selected mTLS secret does not have purpose tls_client_cert.
    const wrongPurposeRes = validateAndBuildConnectionPayload(
      { ...basePg, sslMode: 'require', tlsClientSecretId: backupSecretId },
      { requireName: true, validateUuid: false, keys },
    );
    expect(wrongPurposeRes.error).toBeDefined();
    expect(wrongPurposeRes.fieldErrors?.tlsClientSecretId).toMatch(
      /prod-backup-key has purpose backup_cert/i,
    );
    expect(wrongPurposeRes.firstInvalidField).toBe('tlsClientSecretId');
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

  it('validates and serializes SSH tunnel fields on PostgreSQL connections and ClickHouse sinks', () => {
    const invalidPg = {
      ...emptyConnectionForm('postgres'),
      name: 'prod-pg-tunneled',
      host: '10.42.8.15',
      port: '5432',
      database: 'claims',
      sshTunnelMethod: 'ssh_key' as const,
      sshTunnelHost: '',
      sshTunnelPort: '70000',
      sshTunnelUser: '',
      sshTunnelHostKeyFingerprint: 'MD5:bad',
      sshTunnelSecretId: '',
    };

    const invalidRes = validateAndBuildConnectionPayload(invalidPg, {
      requireName: true,
      validateUuid: false,
    });
    expect(invalidRes.error).toBeDefined();
    expect(invalidRes.fieldErrors?.sshTunnelHost).toMatch(/tunnel host is required/i);
    expect(invalidRes.fieldErrors?.sshTunnelPort).toMatch(/between 1 and 65535/i);
    expect(invalidRes.fieldErrors?.sshTunnelUser).toMatch(/tunnel user is required/i);
    expect(invalidRes.fieldErrors?.sshTunnelHostKeyFingerprint).toMatch(/SHA256:/i);
    expect(invalidRes.fieldErrors?.sshTunnelSecretId).toMatch(/ssh tunnel secret is required/i);

    const fingerprint = 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU';
    const sshSecretId = '00000000-0000-4000-8013-000000000099';
    const validPg = {
      ...emptyConnectionForm('postgres'),
      name: 'prod-pg-tunneled',
      host: '10.42.8.15',
      port: '5432',
      database: 'claims',
      sshTunnelMethod: 'ssh_key' as const,
      sshTunnelHost: 'bastion.prod.example.com',
      sshTunnelPort: '22',
      sshTunnelUser: 'unbak-tunnel',
      sshTunnelHostKeyFingerprint: fingerprint,
      sshTunnelSecretId: sshSecretId,
    };

    const builtPg = validateAndBuildConnectionPayload(validPg, {
      requireName: true,
      validateUuid: true,
    });
    expect(builtPg.error).toBeUndefined();
    expect(builtPg.ssh_tunnel_secret_id).toBe(sshSecretId);
    expect(builtPg.config).toMatchObject({
      host: '10.42.8.15',
      port: 5432,
      database: 'claims',
      ssh_tunnel_method: 'ssh_key',
      ssh_tunnel_host: 'bastion.prod.example.com',
      ssh_tunnel_port: 22,
      ssh_tunnel_user: 'unbak-tunnel',
      ssh_tunnel_host_key_fingerprint: fingerprint,
    });

    const roundTrippedPg = connectionToForm({
      id: '00000000-0000-4000-8001-000000000010',
      name: builtPg.name,
      kind: builtPg.kind,
      config: builtPg.config,
      secret_id: null,
      ssh_tunnel_secret_id: builtPg.ssh_tunnel_secret_id,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });
    expect(roundTrippedPg.sshTunnelMethod).toBe('ssh_key');
    expect(roundTrippedPg.sshTunnelHost).toBe('bastion.prod.example.com');
    expect(roundTrippedPg.sshTunnelPort).toBe('22');
    expect(roundTrippedPg.sshTunnelUser).toBe('unbak-tunnel');
    expect(roundTrippedPg.sshTunnelHostKeyFingerprint).toBe(fingerprint);
    expect(roundTrippedPg.sshTunnelSecretId).toBe(sshSecretId);
    expect(roundTrippedPg.advancedJson).toBe('');

    const validCh = {
      ...emptySinkForm('clickhouse'),
      name: 'prod-ch-tunneled',
      endpoint: 'http://10.42.9.20:8123',
      database: 'clinical_sandbox',
      sshTunnelMethod: 'password' as const,
      sshTunnelHost: 'bastion.prod.example.com',
      sshTunnelPort: '2222',
      sshTunnelUser: 'ch-tunnel',
      sshTunnelHostKeyFingerprint: fingerprint,
      sshTunnelSecretId: sshSecretId,
    };
    const builtCh = validateAndBuildSinkPayload(validCh, {
      requireName: true,
      validateUuid: true,
    });
    expect(builtCh.error).toBeUndefined();
    expect(builtCh.ssh_tunnel_secret_id).toBe(sshSecretId);
    expect(builtCh.config.ssh_tunnel_port).toBe(2222);

    const roundTrippedCh = sinkToForm({
      id: '00000000-0000-4000-8002-000000000010',
      name: builtCh.name,
      kind: builtCh.kind,
      config: builtCh.config,
      object_store_url: null,
      secret_id: null,
      ssh_tunnel_secret_id: builtCh.ssh_tunnel_secret_id,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });
    expect(roundTrippedCh.sshTunnelMethod).toBe('password');
    expect(roundTrippedCh.sshTunnelPort).toBe('2222');
    expect(roundTrippedCh.advancedJson).toBe('');
  });

  it('scopes known keys per connector kind so unrelated and custom keys stay in advancedJson', () => {
    const icebergForm = sinkToForm({
      id: '00000000-0000-4000-8002-000000000020',
      name: 'iceberg-lake',
      kind: 'iceberg',
      object_store_url: 's3://synthetic-warehouse/iceberg/',
      config: {
        namespace: 'claims_lake',
        endpoint: 'https://minio.synthetic.example:9000',
        catalog_url: 'https://catalog.synthetic.example',
        database: 'keep_me_custom',
        retries: 3,
      },
      secret_id: null,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });

    expect(icebergForm.endpointUrl).toBe('https://minio.synthetic.example:9000');
    expect(icebergForm.catalogUri).toBe('https://catalog.synthetic.example');
    expect(icebergForm.endpoint).toBe('');
    expect(icebergForm.database).toBe('');
    expect(JSON.parse(icebergForm.advancedJson)).toEqual({
      database: 'keep_me_custom',
      retries: 3,
    });

    const clickhouseForm = sinkToForm({
      id: '00000000-0000-4000-8002-000000000021',
      name: 'ch-prod',
      kind: 'clickhouse',
      object_store_url: null,
      config: {
        url: 'http://clickhouse.synthetic.example:8123',
        database: 'clinical_sandbox',
        namespace: 'custom_ns',
      },
      secret_id: null,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });

    expect(clickhouseForm.endpoint).toBe('http://clickhouse.synthetic.example:8123');
    expect(clickhouseForm.namespace).toBe('');
    expect(JSON.parse(clickhouseForm.advancedJson)).toEqual({ namespace: 'custom_ns' });

    const mssqlForm = connectionToForm({
      id: '00000000-0000-4000-8001-000000000020',
      name: 'bak-s3',
      kind: 'mssql-bak',
      config: {
        uri: 's3://synthetic-backups/daily.bak',
        endpoint: 'https://s3.synthetic.example:9000',
        host: 'custom_host_metadata',
      },
      secret_id: null,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });

    expect(mssqlForm.endpointUrl).toBe('https://s3.synthetic.example:9000');
    expect(mssqlForm.host).toBe('');
    expect(JSON.parse(mssqlForm.advancedJson)).toEqual({ host: 'custom_host_metadata' });

    const pgForm = connectionToForm({
      id: '00000000-0000-4000-8001-000000000021',
      name: 'pg-prod',
      kind: 'postgres',
      config: {
        host: 'pg.synthetic.example',
        port: 5432,
        database: 'claims',
        region: 'custom_region_tag',
      },
      secret_id: null,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });

    expect(pgForm.region).toBe('');
    expect(JSON.parse(pgForm.advancedJson)).toEqual({ region: 'custom_region_tag' });
  });

  it('preserves Iceberg custom endpoint_url and endpoint on round-trip save and normalizes ClickHouse and mssql-bak aliases', () => {
    const icebergFromAlias = sinkToForm({
      id: '00000000-0000-4000-8002-000000000030',
      name: 'iceberg-minio',
      kind: 'iceberg',
      object_store_url: 's3://synthetic-warehouse/iceberg/',
      config: {
        namespace: 'claims_lake',
        endpoint: 'https://minio.synthetic.example:9000',
        catalog_url: 'https://catalog.synthetic.example',
      },
      secret_id: null,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });
    expect(icebergFromAlias.advancedJson).toBe('');
    const builtIceberg = validateAndBuildSinkPayload(
      { ...icebergFromAlias, namespace: 'claims_v2' },
      { requireName: true, validateUuid: false },
    );
    expect(builtIceberg.error).toBeUndefined();
    expect(builtIceberg.config).toEqual({
      namespace: 'claims_v2',
      catalog_uri: 'https://catalog.synthetic.example',
      endpoint_url: 'https://minio.synthetic.example:9000',
    });

    const icebergFromCanonical = sinkToForm({
      id: '00000000-0000-4000-8002-000000000031',
      name: 'iceberg-canonical',
      kind: 'iceberg',
      object_store_url: 's3://synthetic-warehouse/iceberg/',
      config: {
        namespace: 'claims_lake',
        endpoint_url: 'https://s3.synthetic.example:9443',
      },
      secret_id: null,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });
    const builtIcebergCanonical = validateAndBuildSinkPayload(icebergFromCanonical, {
      requireName: true,
      validateUuid: false,
    });
    expect(builtIcebergCanonical.error).toBeUndefined();
    expect(builtIcebergCanonical.config).toEqual({
      namespace: 'claims_lake',
      endpoint_url: 'https://s3.synthetic.example:9443',
    });

    const clickhouseFromAlias = sinkToForm({
      id: '00000000-0000-4000-8002-000000000032',
      name: 'ch-alias',
      kind: 'clickhouse',
      object_store_url: null,
      config: {
        url: 'http://clickhouse.synthetic.example:8123',
        database: 'clinical_sandbox',
      },
      secret_id: null,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });
    expect(clickhouseFromAlias.endpoint).toBe('http://clickhouse.synthetic.example:8123');
    expect(clickhouseFromAlias.advancedJson).toBe('');
    const builtCh = validateAndBuildSinkPayload(clickhouseFromAlias, {
      requireName: true,
      validateUuid: false,
    });
    expect(builtCh.error).toBeUndefined();
    expect(builtCh.config).toEqual({
      endpoint: 'http://clickhouse.synthetic.example:8123',
      database: 'clinical_sandbox',
    });

    const mssqlFromAlias = connectionToForm({
      id: '00000000-0000-4000-8001-000000000032',
      name: 'bak-alias',
      kind: 'mssql-bak',
      config: {
        uri: 's3://synthetic-backups/daily.bak',
        endpoint: 'https://minio.synthetic.example:9000',
      },
      secret_id: null,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });
    expect(mssqlFromAlias.endpointUrl).toBe('https://minio.synthetic.example:9000');
    expect(mssqlFromAlias.advancedJson).toBe('');
    const builtMssql = validateAndBuildConnectionPayload(mssqlFromAlias, {
      requireName: true,
      validateUuid: false,
    });
    expect(builtMssql.error).toBeUndefined();
    expect(builtMssql.config).toEqual({
      uri: 's3://synthetic-backups/daily.bak',
      endpoint_url: 'https://minio.synthetic.example:9000',
    });
  });

  it('ignores matching duplicate alias values and detects conflicting alias pairs', () => {
    const matchingCh = sinkToForm({
      id: '00000000-0000-4000-8002-000000000040',
      name: 'ch-matching',
      kind: 'clickhouse',
      object_store_url: null,
      config: {
        endpoint: 'http://clickhouse.synthetic.example:8123',
        url: 'http://clickhouse.synthetic.example:8123',
        database: 'clinical_sandbox',
      },
      secret_id: null,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });
    expect(matchingCh.aliasConflicts).toEqual({});
    expect(
      validateAndBuildSinkPayload(matchingCh, { requireName: true, validateUuid: false }).error,
    ).toBeUndefined();

    const conflictingCh = sinkToForm({
      id: '00000000-0000-4000-8002-000000000041',
      name: 'ch-conflict',
      kind: 'clickhouse',
      object_store_url: null,
      config: {
        endpoint: 'http://primary.synthetic.example:8123',
        url: 'http://alias.synthetic.example:8123',
        database: 'clinical_sandbox',
      },
      secret_id: null,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });
    expect(conflictingCh.aliasConflicts?.endpoint).toEqual({
      canonicalKey: 'endpoint',
      canonicalValue: 'http://primary.synthetic.example:8123',
      aliasKey: 'url',
      aliasValue: 'http://alias.synthetic.example:8123',
    });
    const builtCh = validateAndBuildSinkPayload(conflictingCh, {
      requireName: true,
      validateUuid: false,
    });
    expect(builtCh.firstInvalidField).toBe('endpoint');
    expect(builtCh.fieldErrors?.endpoint).toMatch(/conflicting endpoint and url/i);

    const conflictingIceberg = sinkToForm({
      id: '00000000-0000-4000-8002-000000000042',
      name: 'iceberg-conflict',
      kind: 'iceberg',
      object_store_url: 's3://synthetic-warehouse/iceberg/',
      config: {
        namespace: 'claims_lake',
        catalog_uri: 'https://catalog-a.synthetic.example',
        catalog_url: 'https://catalog-b.synthetic.example',
        endpoint_url: 'https://s3-a.synthetic.example',
        endpoint: 'https://s3-b.synthetic.example',
      },
      secret_id: null,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });
    const builtIceberg = validateAndBuildSinkPayload(conflictingIceberg, {
      requireName: true,
      validateUuid: false,
    });
    expect(builtIceberg.firstInvalidField).toBe('catalogUri');
    expect(builtIceberg.fieldErrors?.catalogUri).toMatch(
      /conflicting catalog_uri and catalog_url/i,
    );
    expect(builtIceberg.fieldErrors?.endpointUrl).toMatch(/conflicting endpoint_url and endpoint/i);

    const conflictingMssql = connectionToForm({
      id: '00000000-0000-4000-8001-000000000042',
      name: 'bak-conflict',
      kind: 'mssql-bak',
      config: {
        uri: 's3://synthetic-backups/daily.bak',
        endpoint_url: 'https://s3-a.synthetic.example',
        endpoint: 'https://s3-b.synthetic.example',
      },
      secret_id: null,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });
    const builtMssql = validateAndBuildConnectionPayload(conflictingMssql, {
      requireName: true,
      validateUuid: false,
    });
    expect(builtMssql.firstInvalidField).toBe('endpointUrl');
    expect(builtMssql.fieldErrors?.endpointUrl).toMatch(/conflicting endpoint_url and endpoint/i);
  });

  it('validates optional HTTP URLs for Iceberg catalogUri, Iceberg endpointUrl, and mssql-bak endpointUrl', () => {
    const badCatalog = validateAndBuildSinkPayload(
      {
        ...emptySinkForm('iceberg'),
        name: 'iceberg-bad-catalog',
        objectStoreUrl: 's3://synthetic-warehouse/iceberg/',
        namespace: 'claims_lake',
        catalogUri: 'ftp://catalog.synthetic.example',
      },
      { requireName: true, validateUuid: false },
    );
    expect(badCatalog.firstInvalidField).toBe('catalogUri');
    expect(badCatalog.fieldErrors?.catalogUri).toMatch(/http:\/\/ or https:\/\//i);
    expect(SINK_FIELD_ID_SUFFIX.catalogUri).toBe('catalog-uri');

    const badIcebergEndpoint = validateAndBuildSinkPayload(
      {
        ...emptySinkForm('iceberg'),
        name: 'iceberg-bad-endpoint',
        objectStoreUrl: 's3://synthetic-warehouse/iceberg/',
        namespace: 'claims_lake',
        endpointUrl: 's3://not-http.synthetic.example',
      },
      { requireName: true, validateUuid: false },
    );
    expect(badIcebergEndpoint.firstInvalidField).toBe('endpointUrl');
    expect(badIcebergEndpoint.fieldErrors?.endpointUrl).toMatch(/http:\/\/ or https:\/\//i);
    expect(SINK_FIELD_ID_SUFFIX.endpointUrl).toBe('endpoint-url');

    const badMssqlEndpoint = validateAndBuildConnectionPayload(
      {
        ...emptyConnectionForm('mssql-bak'),
        name: 'bak-bad-endpoint',
        uri: 's3://synthetic-backups/daily.bak',
        endpointUrl: 'minio.synthetic.example:9000',
      },
      { requireName: true, validateUuid: false },
    );
    expect(badMssqlEndpoint.firstInvalidField).toBe('endpointUrl');
    expect(badMssqlEndpoint.fieldErrors?.endpointUrl).toMatch(/http:\/\/ or https:\/\//i);
    expect(CONNECTION_FIELD_ID_SUFFIX.endpointUrl).toBe('endpoint-url');
  });

  it('renders Iceberg Endpoint URL, inline optional URL FieldErrors, and resolves alias conflicts in SinkStructuredFields and ConnectionStructuredFields', async () => {
    const user = userEvent.setup();

    function SinkHarness() {
      const [form, setForm] = useState(() =>
        sinkToForm({
          id: '00000000-0000-4000-8002-000000000050',
          name: 'iceberg-lake',
          kind: 'iceberg',
          object_store_url: 's3://synthetic-warehouse/iceberg/',
          config: {
            namespace: 'claims_lake',
            catalog_uri: 'https://catalog-a.synthetic.example',
            catalog_url: 'https://catalog-b.synthetic.example',
            endpoint_url: 'https://s3-a.synthetic.example',
            endpoint: 'https://s3-b.synthetic.example',
          },
          secret_id: null,
          created_by: '00000000-0000-4000-8000-000000000001',
          created_at: '2026-01-01T00:00:00Z',
        }),
      );
      const [errors, setErrors] = useState<Record<string, string>>({});
      return (
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            const built = validateAndBuildSinkPayload(form, {
              requireName: true,
              validateUuid: false,
            });
            setErrors((built.fieldErrors as Record<string, string>) ?? {});
          }}
        >
          <SinkStructuredFields
            idPrefix="edit-sink-test"
            value={form}
            onChange={(next) => {
              setForm(next);
              setErrors({});
            }}
            fieldErrors={errors}
            canReadKeys={false}
            canManageKeys={false}
            keys={[]}
          />
          <button type="submit">Save</button>
        </form>
      );
    }

    render(<SinkHarness />);

    expect(screen.getByLabelText(/endpoint url \(optional\)/i)).toHaveValue(
      'https://s3-a.synthetic.example',
    );
    expect(
      screen.getAllByRole('status').filter((el) => el.textContent.trim().length > 0),
    ).toHaveLength(2);

    // Resolve catalog conflict via alias choice button and endpoint conflict via canonical choice button.
    await user.click(
      screen.getByRole('button', {
        name: /use catalog_url: https:\/\/catalog-b\.synthetic\.example/i,
      }),
    );
    await user.click(
      screen.getByRole('button', {
        name: /use endpoint_url: https:\/\/s3-a\.synthetic\.example/i,
      }),
    );
    expect(
      screen.getAllByRole('status').filter((el) => el.textContent.trim().length > 0),
    ).toHaveLength(0);
    expect(screen.getByLabelText(/catalog uri \(optional\)/i)).toHaveValue(
      'https://catalog-b.synthetic.example',
    );

    // Enter invalid scheme in Catalog URI and submit -> renders inline FieldError and aria-invalid.
    const catalogInput = screen.getByLabelText(/catalog uri \(optional\)/i);
    await user.clear(catalogInput);
    await user.type(catalogInput, 'catalog.synthetic.example');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(catalogInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent(
      /catalog uri must start with http:\/\/ or https:\/\//i,
    );

    function ConnHarness() {
      const [form, setForm] = useState(() =>
        connectionToForm({
          id: '00000000-0000-4000-8001-000000000050',
          name: 'bak-s3',
          kind: 'mssql-bak',
          config: {
            uri: 's3://synthetic-backups/daily.bak',
            endpoint_url: 'https://s3-a.synthetic.example',
            endpoint: 'https://s3-b.synthetic.example',
          },
          secret_id: null,
          created_by: '00000000-0000-4000-8000-000000000001',
          created_at: '2026-01-01T00:00:00Z',
        }),
      );
      const [errors, setErrors] = useState<Record<string, string>>({});
      return (
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            const built = validateAndBuildConnectionPayload(form, {
              requireName: true,
              validateUuid: false,
            });
            setErrors((built.fieldErrors as Record<string, string>) ?? {});
          }}
        >
          <ConnectionStructuredFields
            idPrefix="edit-conn-test"
            value={form}
            onChange={(next) => {
              setForm(next);
              setErrors({});
            }}
            fieldErrors={errors}
            canReadKeys={false}
            canManageKeys={false}
            keys={[]}
          />
          <button type="submit">Save Connection</button>
        </form>
      );
    }

    render(<ConnHarness />);
    expect(
      screen
        .getAllByRole('status')
        .some((el) => /conflicting endpoint_url and endpoint/i.test(el.textContent)),
    ).toBe(true);

    // Typing directly clears the conflict and validates scheme on submit.
    const connEndpointInput = screen.getAllByLabelText(/endpoint url \(optional\)/i)[1];
    expect(connEndpointInput).toBeDefined();
    if (!connEndpointInput) return;
    await user.clear(connEndpointInput);
    await user.type(connEndpointInput, 'not-a-url');
    expect(
      screen.getAllByRole('status').filter((el) => el.textContent.trim().length > 0),
    ).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Save Connection' }));
    expect(connEndpointInput).toHaveAttribute('aria-invalid', 'true');
    expect(
      screen
        .getAllByRole('alert')
        .some((el) => /endpoint url must start with http:\/\/ or https:\/\//i.test(el.textContent)),
    ).toBe(true);
  });
});

function renderTestResultBox(
  result: ConnectionTestResponse,
  props?: Partial<Parameters<typeof TestResultBox>[0]>,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <LiveAnnouncerProvider>
        <TestResultBox result={result} {...props} />
      </LiveAnnouncerProvider>
    </QueryClientProvider>,
  );
}

describe('TestResultBox', () => {
  beforeEach(() => {
    setProbePollIntervalMs(40);
    setProbePollTimeoutMs(DEFAULT_PROBE_POLL_TIMEOUT_MS);
  });

  afterEach(() => {
    setProbePollIntervalMs(DEFAULT_PROBE_POLL_INTERVAL_MS);
    setProbePollTimeoutMs(DEFAULT_PROBE_POLL_TIMEOUT_MS);
  });
  it('exposes accessible status text for pass, warning, fatal, and skipped probe steps', () => {
    renderTestResultBox({
      ok: false,
      status: 'fatal',
      total_latency_ms: 42,
      steps: [
        { name: 'Config Validation', status: 'pass', message: 'Syntax valid', latency_ms: 1 },
        {
          name: 'Network Reachability',
          status: 'warning',
          message: 'High latency',
          latency_ms: 25,
        },
        { name: 'TLS & Credentials', status: 'fatal', message: 'Auth failed', latency_ms: 16 },
        { name: 'Read Access', status: 'skipped', message: 'Skipped after auth failure' },
      ],
    });

    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(4);

    const expected = [
      { statusText: 'Passed', name: 'Config Validation' },
      { statusText: 'Warning', name: 'Network Reachability' },
      { statusText: 'Failed', name: 'TLS & Credentials' },
      { statusText: 'Skipped', name: 'Read Access' },
    ];

    expected.forEach(({ statusText, name }, idx) => {
      const item = items[idx];
      expect(item).toBeDefined();
      if (!item) return;
      const srStatus = within(item).getByText(statusText);
      expect(srStatus).toHaveClass('sr-only');
      expect(item).toHaveTextContent(name);
      expect(item.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
    });
  });

  it('exposes accessible status text for running and skipped steps while worker probe is active', () => {
    renderTestResultBox({
      ok: false,
      status: 'warning',
      total_latency_ms: 12,
      job_id: '00000000-0000-4000-8099-000000000001',
      worker_id: 'worker-01',
      steps: [
        { name: 'Config Validation', status: 'pass', message: 'Syntax valid', latency_ms: 2 },
        {
          name: 'Worker verification',
          status: 'warning',
          message: 'Queued for worker execution',
          latency_ms: 10,
        },
      ],
    });

    const [passItem, runningItem, skippedItem] = screen.getAllByRole('listitem');
    expect(passItem).toBeDefined();
    expect(runningItem).toBeDefined();
    expect(skippedItem).toBeDefined();
    if (!passItem || !runningItem || !skippedItem) return;

    expect(within(passItem).getByText('Passed')).toHaveClass('sr-only');
    expect(within(runningItem).getByText('Running')).toHaveClass('sr-only');
    expect(runningItem).toHaveTextContent('TLS & Credentials');
    expect(runningItem.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();

    expect(within(skippedItem).getByText('Skipped')).toHaveClass('sr-only');
    expect(skippedItem).toHaveTextContent('Read Access');
    expect(skippedItem.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
  });

  it('renders SSH Tunnel step before TLS & Credentials when present', () => {
    renderTestResultBox({
      ok: true,
      status: 'pass',
      total_latency_ms: 85,
      worker_id: 'worker-01',
      steps: [
        { name: 'Config Validation', status: 'pass', message: 'Syntax valid', latency_ms: 1 },
        {
          name: 'SSH Tunnel',
          status: 'pass',
          message: 'Connected to bastion.prod.example.com:22',
          latency_ms: 42,
        },
        {
          name: 'TLS & Credentials',
          status: 'pass',
          message: 'Authenticated to PostgreSQL',
          latency_ms: 28,
        },
        { name: 'Read Access', status: 'pass', message: 'SELECT 1 succeeded', latency_ms: 14 },
      ],
    });

    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(4);
    expect(items[1]).toHaveTextContent('SSH Tunnel');
    expect(items[1]).toHaveTextContent('Connected to bastion.prod.example.com:22');
    expect(items[1]).toHaveTextContent('42 ms');
    expect(items[2]).toHaveTextContent('TLS & Credentials');
  });

  it('stops polling on 404, removes worker spinner, shows expiry alert, and wires Retry check and Re-run connection test', async () => {
    const user = userEvent.setup();
    const jobId = '00000000-0000-4000-8099-000000000404';
    let pollCount = 0;
    const onRetry = vi.fn();
    const onSaveWithoutLiveVerification = vi.fn();

    server.use(
      http.get(`${API_BASE}/probe-jobs/${jobId}`, () => {
        pollCount += 1;
        return HttpResponse.json(
          { error: { code: 'not_found', message: 'Probe job not found' } },
          { status: 404 },
        );
      }),
    );

    const { container } = renderTestResultBox(
      {
        ok: false,
        status: 'warning',
        total_latency_ms: 42,
        job_id: jobId,
        worker_id: 'worker-01',
        steps: [
          {
            name: 'Config Validation',
            status: 'pass',
            message: 'Endpoint and secret reference verified',
            latency_ms: 14,
          },
          {
            name: 'Worker verification',
            status: 'warning',
            message: 'Queued for worker execution',
            latency_ms: 28,
          },
        ],
      },
      { onRetry, onSaveWithoutLiveVerification },
    );

    const card = screen.getByTestId('test-result-box');
    expect(card.tagName).toBe('SECTION');
    expect(card).not.toHaveAttribute('role');

    const alert = await screen.findByRole('alert');
    expect(alert).not.toBe(card);
    expect(within(alert).queryAllByRole('button')).toHaveLength(0);
    expect(await within(card).findByText('Status check failed')).toBeInTheDocument();
    expect(
      within(alert).getByText(/verification job expired or the server restarted/i),
    ).toBeInTheDocument();
    expect(container.querySelector('.animate-spin')).toBeNull();
    expect(within(card).queryByText(/^queued for worker$/i)).not.toBeInTheDocument();
    expect(pollCount).toBe(1);

    await new Promise((r) => setTimeout(r, 150));
    expect(pollCount).toBe(1);

    // Save without live verification remains available for partial checks.
    expect(
      within(card).getByRole('button', { name: /save without live verification/i }),
    ).toBeInTheDocument();

    // Clicking Retry check re-queries the same job_id.
    await user.click(within(card).getByRole('button', { name: /retry check/i }));
    await waitFor(() => expect(pollCount).toBe(2));

    // Clicking Re-run connection test calls onRetry.
    await user.click(within(card).getByRole('button', { name: /re-run connection test/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('stops polling immediately on 403 and renders plain-language permission copy', async () => {
    const jobId = '00000000-0000-4000-8099-000000000403';
    let pollCount = 0;

    server.use(
      http.get(`${API_BASE}/probe-jobs/${jobId}`, () => {
        pollCount += 1;
        return HttpResponse.json(
          { error: { code: 'forbidden', message: 'Missing connections:manage permission' } },
          { status: 403 },
        );
      }),
    );

    const { container } = renderTestResultBox({
      ok: false,
      status: 'warning',
      total_latency_ms: 18,
      job_id: jobId,
      steps: [
        { name: 'Config Validation', status: 'pass', message: 'Syntax valid', latency_ms: 2 },
        { name: 'Worker verification', status: 'warning', message: 'Pending', latency_ms: 16 },
      ],
    });

    const card = screen.getByTestId('test-result-box');
    const alert = await screen.findByRole('alert');
    expect(await within(card).findByText('Status check failed')).toBeInTheDocument();
    expect(
      within(alert).getByText(/permission is required to check verification status/i),
    ).toBeInTheDocument();
    expect(container.querySelector('.animate-spin')).toBeNull();
    expect(pollCount).toBe(1);

    await new Promise((r) => setTimeout(r, 150));
    expect(pollCount).toBe(1);
  });

  it('stops polling after bounded retries on 500 and network errors and recovers via Retry check', async () => {
    const user = userEvent.setup();
    const jobId = '00000000-0000-4000-8099-000000000501';
    let pollCount = 0;
    let shouldSucceed = false;

    server.use(
      http.get(`${API_BASE}/probe-jobs/${jobId}`, () => {
        pollCount += 1;
        if (shouldSucceed) {
          return HttpResponse.json({
            id: jobId,
            target_kind: 'connection',
            connector_kind: 'postgres',
            status: 'completed',
            lease_owner: 'worker-01',
            steps: [],
            result: {
              ok: true,
              status: 'pass',
              total_latency_ms: 55,
              job_id: jobId,
              worker_id: 'worker-01',
              steps: [
                { name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 5 },
                { name: 'TLS & Credentials', status: 'pass', message: 'TLS OK', latency_ms: 20 },
                { name: 'Read Access', status: 'pass', message: 'Read OK', latency_ms: 30 },
              ],
            },
            created_at: '2026-12-21T00:00:00Z',
            finished_at: '2026-12-21T00:00:01Z',
          });
        }
        return HttpResponse.json(
          { error: { code: 'internal', message: 'Server error' } },
          { status: 500 },
        );
      }),
    );

    const { container } = renderTestResultBox({
      ok: false,
      status: 'warning',
      total_latency_ms: 20,
      job_id: jobId,
      worker_id: 'worker-01',
      steps: [
        { name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 5 },
        { name: 'Worker verification', status: 'warning', message: 'Pending', latency_ms: 15 },
      ],
    });

    const card = screen.getByTestId('test-result-box');
    const alert = await screen.findByRole('alert');
    expect(await within(card).findByText('Status check failed')).toBeInTheDocument();
    expect(
      within(alert).getByText(/server could not return probe status after multiple attempts/i),
    ).toBeInTheDocument();
    expect(container.querySelector('.animate-spin')).toBeNull();
    expect(pollCount).toBe(3);

    await new Promise((r) => setTimeout(r, 150));
    expect(pollCount).toBe(3);

    shouldSucceed = true;
    await user.click(within(card).getByRole('button', { name: /retry check/i }));
    expect(await screen.findByText('Verification passed')).toBeInTheDocument();
    expect(card).not.toHaveAttribute('role');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent('Verification passed.');
  });

  it('shows timeout recovery state when wall-clock timeout elapses and restores focus on Dismiss', async () => {
    setProbePollTimeoutMs(80);
    const user = userEvent.setup();
    const jobId = '00000000-0000-4000-8099-000000000888';

    server.use(
      http.get(`${API_BASE}/probe-jobs/${jobId}`, () =>
        HttpResponse.json({
          id: jobId,
          target_kind: 'connection',
          connector_kind: 'postgres',
          status: 'leased',
          lease_owner: 'worker-01',
          steps: [{ name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 4 }],
          created_at: '2026-12-21T00:00:00Z',
        }),
      ),
    );

    function Harness() {
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      const [open, setOpen] = useState(true);
      return (
        <>
          <button ref={triggerRef} type="button">
            Test row
          </button>
          {open && (
            <TestResultBox
              result={{
                ok: false,
                status: 'warning',
                total_latency_ms: 25,
                job_id: jobId,
                worker_id: 'worker-01',
                steps: [
                  { name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 4 },
                  {
                    name: 'Worker verification',
                    status: 'warning',
                    message: 'Running',
                    latency_ms: 21,
                  },
                ],
              }}
              onDismiss={() => setOpen(false)}
              returnFocusRef={triggerRef}
              onRetry={() => undefined}
            />
          )}
        </>
      );
    }

    const queryClient = new QueryClient();
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <Harness />
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('Status check timed out')).toBeInTheDocument();
    expect(
      screen.getByText(/automatic status checks stopped after waiting for a worker/i),
    ).toBeInTheDocument();
    expect(container.querySelector('.animate-spin')).toBeNull();

    await user.click(screen.getByRole('button', { name: /dismiss test result/i }));
    expect(screen.queryByText('Status check timed out')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /test row/i })).toHaveFocus();
  });

  it('announces polite transitions only on status changes without mutating role on the outer card or re-announcing identical poll ticks', async () => {
    const jobId = '00000000-0000-4000-8099-000000000777';
    let pollCount = 0;

    server.use(
      http.get(`${API_BASE}/probe-jobs/${jobId}`, () => {
        pollCount += 1;
        if (pollCount <= 2) {
          return HttpResponse.json({
            id: jobId,
            target_kind: 'connection',
            connector_kind: 'postgres',
            status: 'leased',
            lease_owner: 'worker-02',
            steps: [{ name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 4 }],
            created_at: '2026-12-21T00:00:00Z',
          });
        }
        return HttpResponse.json({
          id: jobId,
          target_kind: 'connection',
          connector_kind: 'postgres',
          status: 'completed',
          lease_owner: 'worker-02',
          steps: [],
          result: {
            ok: true,
            status: 'pass',
            total_latency_ms: 52,
            job_id: jobId,
            worker_id: 'worker-02',
            steps: [
              { name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 4 },
              { name: 'TLS & Credentials', status: 'pass', message: 'TLS OK', latency_ms: 18 },
              { name: 'Read Access', status: 'pass', message: 'Read OK', latency_ms: 30 },
            ],
          },
          created_at: '2026-12-21T00:00:00Z',
          finished_at: '2026-12-21T00:00:01Z',
        });
      }),
    );

    renderTestResultBox(
      {
        ok: false,
        status: 'warning',
        total_latency_ms: 14,
        job_id: jobId,
        steps: [
          { name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 4 },
          {
            name: 'Worker verification',
            status: 'warning',
            message: 'Queued for worker execution',
            latency_ms: 10,
          },
        ],
      },
      { onDismiss: vi.fn(), onRetry: vi.fn() },
    );

    const card = screen.getByTestId('test-result-box');
    const announcer = screen.getByTestId('live-announcer');

    // Outer card is a static semantic section with no role attribute and no alert node during polite progress.
    expect(card.tagName).toBe('SECTION');
    expect(card).not.toHaveAttribute('role');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(announcer).toHaveTextContent('Partial check: queued for worker.');

    // Transition to leased worker announces once; second identical leased poll tick does not alter text with NBSP.
    await waitFor(() => {
      expect(announcer.textContent).toBe('Partial check: running on worker worker-02.');
    });
    await waitFor(() => {
      expect(pollCount).toBeGreaterThanOrEqual(2);
    });
    expect(announcer.textContent).not.toBe('Partial check: running on worker worker-02.\u00A0');
    expect(card).not.toHaveAttribute('role');

    // Final transition to pass announces Verification passed without mutating outer card role.
    await waitFor(() => {
      expect(announcer.textContent).toBe('Verification passed.');
    });
    expect(card).not.toHaveAttribute('role');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renders fatal verification errors in a dedicated non-interactive role="alert" node separate from buttons', () => {
    renderTestResultBox(
      {
        ok: false,
        status: 'fatal',
        total_latency_ms: 30,
        steps: [
          { name: 'Config Validation', status: 'pass', message: 'Syntax valid', latency_ms: 2 },
          { name: 'TLS & Credentials', status: 'fatal', message: 'Auth failed', latency_ms: 28 },
        ],
      },
      { onDismiss: vi.fn(), onRetry: vi.fn() },
    );

    const card = screen.getByTestId('test-result-box');
    expect(card).not.toHaveAttribute('role');

    const alert = screen.getByRole('alert');
    expect(alert).not.toBe(card);
    expect(within(alert).queryAllByRole('button')).toHaveLength(0);
    expect(alert).toHaveTextContent(/verification failed: tls & credentials — auth failed/i);
    expect(screen.getByTestId('live-announcer')).toHaveTextContent('');
  });

  it('keeps focus on Save without live verification while saving, blocks duplicates, and native-disables during sibling retry', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();

    function Harness({
      retrying = false,
      savingOverride,
    }: {
      retrying?: boolean;
      savingOverride?: boolean;
    }) {
      const [saving, setSaving] = useState(false);
      return (
        <TestResultBox
          result={{
            ok: false,
            status: 'warning',
            total_latency_ms: 20,
            steps: [
              { name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 4 },
              {
                name: 'Worker verification',
                status: 'warning',
                message: 'Queued for worker execution',
                latency_ms: 16,
              },
            ],
          }}
          retrying={retrying}
          onSaveWithoutLiveVerification={() => {
            onSave();
            setSaving(true);
          }}
          savingWithoutLiveVerification={savingOverride ?? saving}
        />
      );
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <Harness />
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const saveButton = screen.getByRole('button', { name: /save without live verification/i });
    saveButton.focus();
    await user.keyboard('{Enter}');

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(saveButton).toHaveFocus();
    expect(saveButton).toHaveTextContent('Saving…');
    expect(saveButton).toHaveAttribute('aria-disabled', 'true');
    expect(saveButton).toHaveAttribute('aria-busy', 'true');
    expect(saveButton).not.toBeDisabled();

    await user.keyboard('{Enter}');
    await user.click(saveButton);
    expect(onSave).toHaveBeenCalledTimes(1);

    rerender(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <Harness retrying={true} savingOverride={false} />
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );
    expect(saveButton).toBeDisabled();
  });

  it('keeps focus on Retry check while re-checking and blocks duplicate activations', async () => {
    const user = userEvent.setup();
    const jobId = '00000000-0000-4000-8099-000000000414';
    let pollCount = 0;
    const deferred: { release?: () => void } = {};

    server.use(
      http.get(`${API_BASE}/probe-jobs/${jobId}`, async () => {
        pollCount += 1;
        if (pollCount === 1) {
          return HttpResponse.json({
            id: jobId,
            target_kind: 'connection',
            connector_kind: 'postgres',
            status: 'leased',
            lease_owner: 'worker-01',
            steps: [{ name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 4 }],
            created_at: '2026-12-21T00:00:00Z',
          });
        }
        if (pollCount === 2) {
          return HttpResponse.json(
            { error: { code: 'not_found', message: 'Probe job not found' } },
            { status: 404 },
          );
        }
        await new Promise<void>((resolve) => {
          deferred.release = resolve;
        });
        return HttpResponse.json(
          { error: { code: 'not_found', message: 'Probe job not found' } },
          { status: 404 },
        );
      }),
    );

    const result: ConnectionTestResponse = {
      ok: false,
      status: 'warning',
      total_latency_ms: 18,
      job_id: jobId,
      worker_id: 'worker-01',
      steps: [
        { name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 4 },
        {
          name: 'Worker verification',
          status: 'warning',
          message: 'Queued for worker execution',
          latency_ms: 14,
        },
      ],
    };

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <TestResultBox result={result} onRetry={vi.fn()} retrying={false} />
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const retryCheckButton = await screen.findByRole('button', { name: /retry check/i });
    retryCheckButton.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(retryCheckButton).toHaveAttribute('aria-busy', 'true');
    });
    expect(pollCount).toBe(3);
    expect(retryCheckButton).toHaveFocus();
    expect(retryCheckButton).toHaveTextContent('Checking…');
    expect(retryCheckButton).toHaveAttribute('aria-disabled', 'true');
    expect(retryCheckButton).not.toBeDisabled();

    await user.keyboard('{Enter}');
    await user.click(retryCheckButton);
    expect(pollCount).toBe(3);

    deferred.release?.();
    await waitFor(() => {
      expect(retryCheckButton).not.toHaveAttribute('aria-busy');
    });
    expect(retryCheckButton).not.toHaveAttribute('aria-disabled');
    expect(retryCheckButton).toHaveTextContent('Retry check');
  });

  it('keeps focus on Retry on Worker while retrying and blocks duplicate activations', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    function Harness() {
      const [retrying, setRetrying] = useState(false);
      return (
        <TestResultBox
          result={{
            ok: false,
            status: 'fatal',
            total_latency_ms: 30,
            steps: [
              { name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 2 },
              {
                name: 'TLS & Credentials',
                status: 'fatal',
                message: 'Auth failed',
                latency_ms: 28,
              },
            ],
          }}
          onRetry={() => {
            onRetry();
            setRetrying(true);
          }}
          retrying={retrying}
        />
      );
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <Harness />
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const retryWorkerButton = screen.getByRole('button', { name: /retry on worker/i });
    retryWorkerButton.focus();
    await user.keyboard('{Enter}');

    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(retryWorkerButton).toHaveFocus();
    expect(retryWorkerButton).toHaveAttribute('aria-disabled', 'true');
    expect(retryWorkerButton).toHaveAttribute('aria-busy', 'true');
    expect(retryWorkerButton).not.toBeDisabled();

    await user.keyboard('{Enter}');
    await user.click(retryWorkerButton);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('guards queued worker probes with neutral Queued for worker pill, hidden Save without live verification, disabled Queued… button, and omitted preflight latency', async () => {
    const user = userEvent.setup();
    const jobId = '00000000-0000-4000-8099-000000000901';
    const onRetry = vi.fn();
    const onSaveWithoutLiveVerification = vi.fn();

    server.use(
      http.get(`${API_BASE}/probe-jobs/${jobId}`, () =>
        HttpResponse.json({
          id: jobId,
          target_kind: 'connection',
          connector_kind: 'postgres',
          status: 'pending',
          steps: [],
          created_at: '2026-12-21T00:00:00Z',
        }),
      ),
    );

    renderTestResultBox(
      {
        ok: false,
        status: 'warning',
        total_latency_ms: 47,
        job_id: jobId,
        steps: [
          { name: 'Config Validation', status: 'pass', message: 'Syntax valid', latency_ms: 2 },
          {
            name: 'Worker verification',
            status: 'warning',
            message: 'Queued for worker execution',
            latency_ms: 45,
          },
        ],
      },
      { onRetry, onSaveWithoutLiveVerification },
    );

    const card = screen.getByTestId('test-result-box');
    const pill = within(card).getByText('Queued for worker');
    expect(pill).toHaveClass('border-sky-200', 'bg-sky-50', 'text-sky-800');
    expect(within(card).queryByText('Partial check')).not.toBeInTheDocument();
    expect(within(card).queryByText('47 ms')).not.toBeInTheDocument();
    expect(
      within(card).queryByRole('button', { name: /save without live verification/i }),
    ).not.toBeInTheDocument();

    const queuedButton = within(card).getByRole('button', { name: /queued…/i });
    expect(queuedButton).toHaveAttribute('aria-disabled', 'true');
    expect(queuedButton).toHaveAttribute('aria-busy', 'true');
    await user.click(queuedButton);
    expect(onRetry).not.toHaveBeenCalled();

    // Remains guarded after poll confirms status === 'pending'.
    await waitFor(() => {
      expect(within(card).getByText('Queued for worker')).toBeInTheDocument();
    });
    expect(within(card).queryByText('47 ms')).not.toBeInTheDocument();
    expect(
      within(card).queryByRole('button', { name: /save without live verification/i }),
    ).not.toBeInTheDocument();
  });

  it('guards leased worker probes with neutral Verifying on worker pill, worker badge, hidden Save without live verification, disabled Verifying… button, and omitted preflight latency', async () => {
    const user = userEvent.setup();
    const jobId = '00000000-0000-4000-8099-000000000902';
    const onRetry = vi.fn();
    const onSaveWithoutLiveVerification = vi.fn();

    server.use(
      http.get(`${API_BASE}/probe-jobs/${jobId}`, () =>
        HttpResponse.json({
          id: jobId,
          target_kind: 'connection',
          connector_kind: 'postgres',
          status: 'leased',
          lease_owner: 'worker-us-east-01',
          steps: [
            {
              name: 'Network Reachability',
              status: 'pass',
              message: 'TCP connection succeeded',
              latency_ms: 14,
            },
          ],
          created_at: '2026-12-21T00:00:00Z',
        }),
      ),
    );

    renderTestResultBox(
      {
        ok: false,
        status: 'warning',
        total_latency_ms: 63,
        job_id: jobId,
        steps: [
          {
            name: 'Network Reachability',
            status: 'pass',
            message: 'TCP connection succeeded',
            latency_ms: 14,
          },
          { name: 'SSH Tunnel', status: 'skipped', message: 'Pending worker lease' },
          {
            name: 'Worker verification',
            status: 'warning',
            message: 'Queued for worker execution',
            latency_ms: 49,
          },
        ],
      },
      { onRetry, onSaveWithoutLiveVerification },
    );

    const card = screen.getByTestId('test-result-box');
    const pill = await within(card).findByText('Verifying on worker');
    expect(pill).toHaveClass('border-sky-200', 'bg-sky-50', 'text-sky-800');
    expect(within(card).getByText('worker-us-east-01')).toBeInTheDocument();
    expect(within(card).queryByText('63 ms')).not.toBeInTheDocument();
    expect(
      within(card).queryByRole('button', { name: /save without live verification/i }),
    ).not.toBeInTheDocument();

    const verifyingButton = within(card).getByRole('button', { name: /verifying…/i });
    expect(verifyingButton).toHaveAttribute('aria-disabled', 'true');
    expect(verifyingButton).toHaveAttribute('aria-busy', 'true');
    await user.click(verifyingButton);
    expect(onRetry).not.toHaveBeenCalled();

    // SSH Tunnel step is synthesized as running before TLS & Credentials.
    const items = within(card).getAllByRole('listitem');
    expect(items[1]).toHaveTextContent('SSH Tunnel');
    expect(within(items[1]!).getByText('Running')).toHaveClass('sr-only');
    expect(items[2]).toHaveTextContent('TLS & Credentials');
    expect(items[2]).toHaveTextContent('Waiting for SSH Tunnel');
  });

  it('preserves SSH Tunnel as warning and TLS & Credentials as skipped when polling pauses before SSH Tunnel completes', async () => {
    setProbePollTimeoutMs(80);
    const jobId = '00000000-0000-4000-8099-000000000903';
    const onRetry = vi.fn();
    const onSaveWithoutLiveVerification = vi.fn();

    server.use(
      http.get(`${API_BASE}/probe-jobs/${jobId}`, () =>
        HttpResponse.json({
          id: jobId,
          target_kind: 'connection',
          connector_kind: 'postgres',
          status: 'leased',
          lease_owner: 'worker-us-east-01',
          steps: [
            {
              name: 'Network Reachability',
              status: 'pass',
              message: 'TCP connection succeeded',
              latency_ms: 14,
            },
          ],
          created_at: '2026-12-21T00:00:00Z',
        }),
      ),
    );

    renderTestResultBox(
      {
        ok: false,
        status: 'warning',
        total_latency_ms: 14,
        job_id: jobId,
        worker_id: 'worker-us-east-01',
        steps: [
          {
            name: 'Network Reachability',
            status: 'pass',
            message: 'TCP connection succeeded',
            latency_ms: 14,
          },
          { name: 'SSH Tunnel', status: 'skipped', message: 'Pending worker lease' },
          {
            name: 'Worker verification',
            status: 'warning',
            message: 'Running on worker',
            latency_ms: 0,
          },
        ],
      },
      { onRetry, onSaveWithoutLiveVerification },
    );

    const card = screen.getByTestId('test-result-box');
    expect(await within(card).findByText('Status check timed out')).toBeInTheDocument();

    const items = within(card).getAllByRole('listitem');
    expect(items).toHaveLength(4);
    expect(items[1]).toHaveTextContent('SSH Tunnel');
    expect(within(items[1]!).getByText('Warning')).toHaveClass('sr-only');
    expect(items[1]).toHaveTextContent('Last known state before status check stopped');

    expect(items[2]).toHaveTextContent('TLS & Credentials');
    expect(within(items[2]!).getByText('Skipped')).toHaveClass('sr-only');
    expect(items[2]).toHaveTextContent('Waiting for SSH Tunnel');

    expect(items[3]).toHaveTextContent('Read Access');
    expect(within(items[3]!).getByText('Skipped')).toHaveClass('sr-only');

    expect(
      within(card).getByRole('button', { name: /save without live verification/i }),
    ).toBeEnabled();
    expect(within(card).getByRole('button', { name: /retry check/i })).toBeEnabled();
    expect(within(card).getByRole('button', { name: /re-run connection test/i })).toBeEnabled();
  });

  it('renders settled partial checks with amber Partial check pill, Save without live verification, and Retry on Worker', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const onSaveWithoutLiveVerification = vi.fn();

    renderTestResultBox(
      {
        ok: false,
        status: 'warning',
        total_latency_ms: 33,
        steps: [
          { name: 'Config Validation', status: 'pass', message: 'Syntax valid', latency_ms: 3 },
          {
            name: 'TLS & Credentials',
            status: 'warning',
            message: 'No secret attached; live auth skipped',
            latency_ms: 30,
          },
        ],
      },
      { onRetry, onSaveWithoutLiveVerification },
    );

    const card = screen.getByTestId('test-result-box');
    const pill = within(card).getByText('Partial check');
    expect(pill).toHaveClass('border-amber-200', 'bg-amber-50', 'text-amber-800');
    expect(within(card).getByText('33 ms')).toBeInTheDocument();
    expect(
      within(card).getByRole('button', { name: /save without live verification/i }),
    ).toBeEnabled();

    const retryButton = within(card).getByRole('button', { name: /retry on worker/i });
    await user.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('labels settled passed probes as Re-run test, shows worker total latency, and hides Save without live verification', async () => {
    const user = userEvent.setup();
    const jobId = '00000000-0000-4000-8099-000000000904';
    const onRetry = vi.fn();
    const onSaveWithoutLiveVerification = vi.fn();

    server.use(
      http.get(`${API_BASE}/probe-jobs/${jobId}`, () =>
        HttpResponse.json({
          id: jobId,
          target_kind: 'connection',
          connector_kind: 'postgres',
          status: 'completed',
          lease_owner: 'worker-us-east-01',
          steps: [],
          result: {
            ok: true,
            status: 'pass',
            total_latency_ms: 128,
            job_id: jobId,
            worker_id: 'worker-us-east-01',
            steps: [
              { name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 8 },
              { name: 'TLS & Credentials', status: 'pass', message: 'TLS OK', latency_ms: 60 },
              { name: 'Read Access', status: 'pass', message: 'SELECT 1 OK', latency_ms: 60 },
            ],
          },
          created_at: '2026-12-21T00:00:00Z',
          finished_at: '2026-12-21T00:00:01Z',
        }),
      ),
    );

    renderTestResultBox(
      {
        ok: false,
        status: 'warning',
        total_latency_ms: 12,
        job_id: jobId,
        steps: [
          { name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 8 },
          { name: 'Worker verification', status: 'warning', message: 'Queued', latency_ms: 4 },
        ],
      },
      { onRetry, onSaveWithoutLiveVerification },
    );

    const card = screen.getByTestId('test-result-box');
    expect(await within(card).findByText('Verification passed')).toBeInTheDocument();
    expect(within(card).getByText('128 ms')).toBeInTheDocument();
    expect(within(card).queryByText('12 ms')).not.toBeInTheDocument();
    expect(
      within(card).queryByRole('button', { name: /save without live verification/i }),
    ).not.toBeInTheDocument();

    const rerunButton = within(card).getByRole('button', { name: /^re-run test$/i });
    await user.click(rerunButton);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('sums step latencies or omits header latency instead of falling back to initial.total_latency_ms when terminal probeJob lacks result', async () => {
    const completedWithStepsJobId = '00000000-0000-4000-8099-000000000905';
    const failedWithoutLatencyJobId = '00000000-0000-4000-8099-000000000906';

    server.use(
      http.get(`${API_BASE}/probe-jobs/${completedWithStepsJobId}`, () =>
        HttpResponse.json({
          id: completedWithStepsJobId,
          target_kind: 'connection',
          connector_kind: 'postgres',
          status: 'completed',
          lease_owner: 'worker-01',
          result: null,
          steps: [
            { name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 11 },
            { name: 'TLS & Credentials', status: 'pass', message: 'TLS OK', latency_ms: 29 },
          ],
          created_at: '2026-12-21T00:00:00Z',
          finished_at: '2026-12-21T00:00:01Z',
        }),
      ),
      http.get(`${API_BASE}/probe-jobs/${failedWithoutLatencyJobId}`, () =>
        HttpResponse.json({
          id: failedWithoutLatencyJobId,
          target_kind: 'connection',
          connector_kind: 'postgres',
          status: 'failed',
          lease_owner: 'worker-01',
          error_detail: 'Connection refused by database host',
          result: null,
          steps: [],
          created_at: '2026-12-21T00:00:00Z',
          finished_at: '2026-12-21T00:00:01Z',
        }),
      ),
    );

    const first = renderTestResultBox({
      ok: false,
      status: 'warning',
      total_latency_ms: 999,
      job_id: completedWithStepsJobId,
      steps: [
        { name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 11 },
        { name: 'Worker verification', status: 'warning', message: 'Queued', latency_ms: 988 },
      ],
    });

    expect(await within(first.container).findByText('Verification passed')).toBeInTheDocument();
    expect(within(first.container).getByText('40 ms')).toBeInTheDocument();
    expect(within(first.container).queryByText('999 ms')).not.toBeInTheDocument();
    first.unmount();

    const second = renderTestResultBox({
      ok: false,
      status: 'warning',
      total_latency_ms: 888,
      job_id: failedWithoutLatencyJobId,
      steps: [
        { name: 'Config Validation', status: 'pass', message: 'Valid', latency_ms: 10 },
        { name: 'Worker verification', status: 'warning', message: 'Queued', latency_ms: 878 },
      ],
    });

    expect(await within(second.container).findByText('Verification failed')).toBeInTheDocument();
    expect(within(second.container).queryByText('888 ms')).not.toBeInTheDocument();
    expect(within(second.container).queryByText(/\b\d+\s*ms\b/)).not.toBeInTheDocument();
  });
});

describe('UrlAliasConflictNotice focus restoration', () => {
  function renderConnectionWithConflict() {
    const initial = connectionToForm({
      id: '00000000-0000-4000-8001-000000000091',
      name: 'bak-conflict',
      kind: 'mssql-bak',
      config: {
        uri: 's3://synthetic-backups/daily.bak',
        endpoint_url: 'https://s3-primary.synthetic.example',
        endpoint: 'https://s3-alias.synthetic.example',
      },
      secret_id: null,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });

    function Harness() {
      const [form, setForm] = useState(initial);
      return (
        <ConnectionStructuredFields
          idPrefix="conn-conflict"
          value={form}
          onChange={setForm}
          canReadKeys={false}
          canManageKeys={false}
          keys={[]}
        />
      );
    }

    return render(<Harness />);
  }

  function renderClickHouseSinkWithConflict() {
    const initial = sinkToForm({
      id: '00000000-0000-4000-8002-000000000091',
      name: 'ch-conflict',
      kind: 'clickhouse',
      object_store_url: null,
      config: {
        endpoint: 'http://primary.synthetic.example:8123',
        url: 'http://alias.synthetic.example:8123',
        database: 'clinical_sandbox',
      },
      secret_id: null,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });

    function Harness() {
      const [form, setForm] = useState(initial);
      return (
        <SinkStructuredFields
          idPrefix="ch-conflict"
          value={form}
          onChange={setForm}
          canReadKeys={false}
          canManageKeys={false}
          keys={[]}
        />
      );
    }

    return render(<Harness />);
  }

  function renderIcebergSinkWithConflicts() {
    const initial = sinkToForm({
      id: '00000000-0000-4000-8002-000000000092',
      name: 'iceberg-conflict',
      kind: 'iceberg',
      object_store_url: 's3://synthetic-warehouse/iceberg/',
      config: {
        namespace: 'claims_lake',
        catalog_uri: 'https://catalog-primary.synthetic.example',
        catalog_url: 'https://catalog-alias.synthetic.example',
        endpoint_url: 'https://s3-primary.synthetic.example',
        endpoint: 'https://s3-alias.synthetic.example',
      },
      secret_id: null,
      created_by: '00000000-0000-4000-8000-000000000001',
      created_at: '2026-01-01T00:00:00Z',
    });

    function Harness() {
      const [form, setForm] = useState(initial);
      return (
        <SinkStructuredFields
          idPrefix="iceberg-conflict"
          value={form}
          onChange={setForm}
          canReadKeys={false}
          canManageKeys={false}
          keys={[]}
        />
      );
    }

    return render(<Harness />);
  }

  it.each([
    {
      label: 'canonical button with Enter',
      buttonName: 'Use endpoint_url: https://s3-primary.synthetic.example',
      key: '{Enter}',
      expectedValue: 'https://s3-primary.synthetic.example',
    },
    {
      label: 'alias button with Space',
      buttonName: 'Use endpoint: https://s3-alias.synthetic.example',
      key: ' ',
      expectedValue: 'https://s3-alias.synthetic.example',
    },
  ])(
    'restores focus to mssql-bak Endpoint URL input when activating $label',
    async ({ buttonName, key, expectedValue }) => {
      const user = userEvent.setup();
      renderConnectionWithConflict();

      const button = screen.getByRole('button', { name: buttonName });
      button.focus();
      expect(button).toHaveFocus();

      await user.keyboard(key);

      expect(screen.queryByRole('button', { name: buttonName })).not.toBeInTheDocument();
      const input = screen.getByLabelText('Endpoint URL (optional)');
      expect(input).toHaveValue(expectedValue);
      expect(input).toHaveFocus();
    },
  );

  it.each([
    {
      label: 'canonical button with Enter',
      buttonName: 'Use endpoint: http://primary.synthetic.example:8123',
      key: '{Enter}',
      expectedValue: 'http://primary.synthetic.example:8123',
    },
    {
      label: 'alias button with Space',
      buttonName: 'Use url: http://alias.synthetic.example:8123',
      key: ' ',
      expectedValue: 'http://alias.synthetic.example:8123',
    },
  ])(
    'restores focus to ClickHouse Endpoint URL input when activating $label',
    async ({ buttonName, key, expectedValue }) => {
      const user = userEvent.setup();
      renderClickHouseSinkWithConflict();

      const button = screen.getByRole('button', { name: buttonName });
      button.focus();
      expect(button).toHaveFocus();

      await user.keyboard(key);

      expect(screen.queryByRole('button', { name: buttonName })).not.toBeInTheDocument();
      const input = screen.getByLabelText('Endpoint URL');
      expect(input).toHaveValue(expectedValue);
      expect(input).toHaveFocus();
    },
  );

  it.each([
    {
      label: 'canonical button with Enter',
      buttonName: 'Use catalog_uri: https://catalog-primary.synthetic.example',
      key: '{Enter}',
      expectedValue: 'https://catalog-primary.synthetic.example',
    },
    {
      label: 'alias button with Space',
      buttonName: 'Use catalog_url: https://catalog-alias.synthetic.example',
      key: ' ',
      expectedValue: 'https://catalog-alias.synthetic.example',
    },
  ])(
    'restores focus to Iceberg Catalog URI input when activating $label',
    async ({ buttonName, key, expectedValue }) => {
      const user = userEvent.setup();
      renderIcebergSinkWithConflicts();

      const button = screen.getByRole('button', { name: buttonName });
      button.focus();
      expect(button).toHaveFocus();

      await user.keyboard(key);

      expect(screen.queryByRole('button', { name: buttonName })).not.toBeInTheDocument();
      const input = screen.getByLabelText('Catalog URI (optional)');
      expect(input).toHaveValue(expectedValue);
      expect(input).toHaveFocus();
    },
  );

  it.each([
    {
      label: 'canonical button with Enter',
      buttonName: 'Use endpoint_url: https://s3-primary.synthetic.example',
      key: '{Enter}',
      expectedValue: 'https://s3-primary.synthetic.example',
    },
    {
      label: 'alias button with Space',
      buttonName: 'Use endpoint: https://s3-alias.synthetic.example',
      key: ' ',
      expectedValue: 'https://s3-alias.synthetic.example',
    },
  ])(
    'restores focus to Iceberg Endpoint URL input when activating $label',
    async ({ buttonName, key, expectedValue }) => {
      const user = userEvent.setup();
      renderIcebergSinkWithConflicts();

      const button = screen.getByRole('button', { name: buttonName });
      button.focus();
      expect(button).toHaveFocus();

      await user.keyboard(key);

      expect(screen.queryByRole('button', { name: buttonName })).not.toBeInTheDocument();
      const input = screen.getByLabelText('Endpoint URL (optional)');
      expect(input).toHaveValue(expectedValue);
      expect(input).toHaveFocus();
    },
  );

  it('keeps focus on the URL input when editing directly clears the conflict notice', async () => {
    const user = userEvent.setup();
    renderClickHouseSinkWithConflict();

    const input = screen.getByLabelText('Endpoint URL');
    expect(
      screen.getByRole('button', {
        name: 'Use endpoint: http://primary.synthetic.example:8123',
      }),
    ).toBeInTheDocument();

    await user.click(input);
    await user.paste('/custom');

    expect(
      screen.queryByRole('button', {
        name: 'Use endpoint: http://primary.synthetic.example:8123',
      }),
    ).not.toBeInTheDocument();
    expect(input).toHaveValue('http://primary.synthetic.example:8123/custom');
    expect(input).toHaveFocus();
  });

  it('does not steal focus when changing connector kind unmounts the conflict notice', async () => {
    const user = userEvent.setup();
    renderConnectionWithConflict();

    const kindSelect = screen.getByLabelText('Source Kind');
    expect(
      screen.getByRole('button', {
        name: 'Use endpoint_url: https://s3-primary.synthetic.example',
      }),
    ).toBeInTheDocument();

    await user.selectOptions(kindSelect, 'postgres');

    expect(
      screen.queryByRole('button', {
        name: 'Use endpoint_url: https://s3-primary.synthetic.example',
      }),
    ).not.toBeInTheDocument();
    expect(kindSelect).toHaveFocus();
  });

  it('does not steal focus when changing sink kind unmounts the conflict notice', async () => {
    const user = userEvent.setup();
    renderClickHouseSinkWithConflict();

    const kindSelect = screen.getByLabelText('Sink Engine');
    expect(
      screen.getByRole('button', {
        name: 'Use endpoint: http://primary.synthetic.example:8123',
      }),
    ).toBeInTheDocument();

    await user.selectOptions(kindSelect, 'iceberg');

    expect(
      screen.queryByRole('button', {
        name: 'Use endpoint: http://primary.synthetic.example:8123',
      }),
    ).not.toBeInTheDocument();
    expect(kindSelect).toHaveFocus();
  });

  it('renders inline loading, error with Retry, and preserves existing secretId in ConnectionStructuredFields and SinkStructuredFields', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const existingSecretId = '00000000-0000-4000-8013-000000000099';

    const { rerender } = render(
      <ConnectionStructuredFields
        idPrefix="conn-keys-state"
        value={{ ...emptyConnectionForm(), secretId: existingSecretId }}
        onChange={vi.fn()}
        canReadKeys
        canManageKeys
        keys={[]}
        keysQueryStatus={{ isLoading: true, onRetry }}
      />,
    );

    expect(
      screen.getAllByRole('status').some((el) => /loading secrets/i.test(el.textContent)),
    ).toBe(true);

    rerender(
      <ConnectionStructuredFields
        idPrefix="conn-keys-state"
        value={{ ...emptyConnectionForm(), secretId: existingSecretId }}
        onChange={vi.fn()}
        canReadKeys
        canManageKeys
        keys={[]}
        keysQueryStatus={{
          isLoading: false,
          error: new Error('Key vault offline'),
          onRetry,
        }}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(/could not load secrets/i);
    expect(screen.getByRole('alert')).toHaveTextContent(/key vault offline/i);
    expect(screen.getByLabelText('Secret Key')).toHaveValue(existingSecretId);

    await user.click(screen.getByRole('button', { name: /^retry$/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <SinkStructuredFields
        idPrefix="sink-keys-state"
        value={{ ...emptySinkForm(), secretId: existingSecretId }}
        onChange={vi.fn()}
        canReadKeys
        canManageKeys
        keys={[]}
        keysQueryStatus={{
          isLoading: false,
          error: new Error('Key vault offline'),
          onRetry,
        }}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(/could not load secrets/i);
    expect(screen.getByLabelText('Secret Key')).toHaveValue(existingSecretId);
  });
});

describe('ConnectorFormFields Azure account contract and S3 Iceberg region', () => {
  it('validates Azure Storage Account Name for mssql-bak sources', () => {
    const missing = validateAndBuildConnectionPayload(
      {
        ...emptyConnectionForm('mssql-bak'),
        name: 'az-missing',
        uri: 'az://backups/sql/',
      },
      { requireName: true, validateUuid: false },
    );
    expect(missing.fieldErrors?.accountName).toMatch(/storage account name is required/i);

    const invalidFormat = validateAndBuildConnectionPayload(
      {
        ...emptyConnectionForm('mssql-bak'),
        name: 'az-bad-acct',
        uri: 'az://backups/sql/',
        accountName: 'Bad_Acct',
      },
      { requireName: true, validateUuid: false },
    );
    expect(invalidFormat.fieldErrors?.accountName).toMatch(/3 to 24 lowercase/i);

    const conflicting = validateAndBuildConnectionPayload(
      {
        ...emptyConnectionForm('mssql-bak'),
        name: 'az-conflict',
        uri: 'abfss://backups@prodstorage01.dfs.core.windows.net/sql/',
        accountName: 'otheracct02',
      },
      { requireName: true, validateUuid: false },
    );
    expect(conflicting.fieldErrors?.accountName).toMatch(/does not match uri authority/i);

    const fromAuthority = validateAndBuildConnectionPayload(
      {
        ...emptyConnectionForm('mssql-bak'),
        name: 'az-authority',
        uri: 'abfss://backups@prodstorage01.dfs.core.windows.net/sql/',
      },
      { requireName: true, validateUuid: false },
    );
    expect(fromAuthority.error).toBeUndefined();
    expect(fromAuthority.config.uri).toBe(
      'abfss://backups@prodstorage01.dfs.core.windows.net/sql/',
    );

    const withCustomEndpoint = validateAndBuildConnectionPayload(
      {
        ...emptyConnectionForm('mssql-bak'),
        name: 'azurite',
        uri: 'az://backups/sql/',
        endpointUrl: 'http://127.0.0.1:10000/devstoreaccount1',
      },
      { requireName: true, validateUuid: false },
    );
    expect(withCustomEndpoint.error).toBeUndefined();

    const validExplicit = validateAndBuildConnectionPayload(
      {
        ...emptyConnectionForm('mssql-bak'),
        name: 'az-explicit',
        uri: 'az://backups/sql/',
        accountName: 'prodstorage01',
      },
      { requireName: true, validateUuid: false },
    );
    expect(validExplicit.error).toBeUndefined();
    expect(validExplicit.config.account_name).toBe('prodstorage01');
  });

  it('validates Azure Storage Account Name and persists S3 region for iceberg sinks', () => {
    const missing = validateAndBuildSinkPayload(
      {
        ...emptySinkForm('iceberg'),
        name: 'ice-az-missing',
        objectStoreUrl: 'az://warehouse/iceberg/',
        namespace: 'clinical',
      },
      { requireName: true, validateUuid: false },
    );
    expect(missing.fieldErrors?.accountName).toMatch(/storage account name is required/i);

    const validAzure = validateAndBuildSinkPayload(
      {
        ...emptySinkForm('iceberg'),
        name: 'ice-az-ok',
        objectStoreUrl: 'az://warehouse/iceberg/',
        accountName: 'prodstorage01',
        namespace: 'clinical',
      },
      { requireName: true, validateUuid: false },
    );
    expect(validAzure.error).toBeUndefined();
    expect(validAzure.config.account_name).toBe('prodstorage01');

    const validS3Region = validateAndBuildSinkPayload(
      {
        ...emptySinkForm('iceberg'),
        name: 'ice-s3-eu',
        objectStoreUrl: 's3://eu-warehouse/iceberg/',
        namespace: 'clinical',
        region: 'eu-west-1',
      },
      { requireName: true, validateUuid: false },
    );
    expect(validS3Region.error).toBeUndefined();
    expect(validS3Region.config.region).toBe('eu-west-1');
  });

  it('hydrates account_name and region without leaking them into advancedJson', () => {
    const connForm = connectionToForm({
      id: '00000000-0000-4000-8000-000000000001',
      name: 'az-bak',
      kind: 'mssql-bak',
      config: {
        uri: 'az://backups/sql/',
        account_name: 'prodstorage01',
      },
      secret_id: null,
      ssh_tunnel_secret_id: null,
      created_at: '2026-11-01T00:00:00Z',
    });
    expect(connForm.accountName).toBe('prodstorage01');
    expect(connForm.advancedJson).toBe('');

    const sinkForm = sinkToForm({
      id: '00000000-0000-4000-8000-000000000002',
      name: 'ice-s3',
      kind: 'iceberg',
      object_store_url: 's3://eu-warehouse/iceberg/',
      config: {
        namespace: 'clinical',
        region: 'eu-west-1',
        account_name: 'prodstorage01',
      },
      secret_id: null,
      ssh_tunnel_secret_id: null,
      created_at: '2026-11-01T00:00:00Z',
    });
    expect(sinkForm.region).toBe('eu-west-1');
    expect(sinkForm.accountName).toBe('prodstorage01');
    expect(sinkForm.advancedJson).toBe('');
  });

  it('reveals Storage Account Name with inline authority detection on Azure Backup URI', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [form, setForm] = useState(() => emptyConnectionForm('mssql-bak'));
      return (
        <ConnectionStructuredFields
          idPrefix="test-az-conn"
          value={form}
          onChange={setForm}
          canReadKeys={false}
          canManageKeys={false}
          keys={[]}
        />
      );
    }
    render(
      <LiveAnnouncerProvider>
        <Harness />
      </LiveAnnouncerProvider>,
    );

    expect(screen.queryByLabelText('Storage Account Name')).not.toBeInTheDocument();

    const uriInput = screen.getByLabelText('Backup URI');
    await user.click(uriInput);
    await user.paste('abfss://backups@prodstorage01.dfs.core.windows.net/sql/');

    expect(screen.getByText(/Detected Azure storage account:/i)).toBeInTheDocument();
    const acctInput = screen.getByLabelText('Storage Account Name');
    expect(acctInput).toHaveValue('prodstorage01');
  });

  it('reveals Storage Account Name for Azure and Region (optional) for S3 in iceberg sink form', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [form, setForm] = useState(() => emptySinkForm('iceberg'));
      return (
        <SinkStructuredFields
          idPrefix="test-ice-sink"
          value={form}
          onChange={setForm}
          canReadKeys={false}
          canManageKeys={false}
          keys={[]}
        />
      );
    }
    render(
      <LiveAnnouncerProvider>
        <Harness />
      </LiveAnnouncerProvider>,
    );

    expect(screen.queryByLabelText('Storage Account Name')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Region (optional)')).not.toBeInTheDocument();

    const urlInput = screen.getByLabelText('Object Store URL');
    await user.click(urlInput);
    await user.paste('s3://eu-warehouse/iceberg/');

    expect(screen.getByLabelText('Region (optional)')).toBeInTheDocument();
    expect(screen.queryByLabelText('Storage Account Name')).not.toBeInTheDocument();

    await user.clear(urlInput);
    await user.paste('az://warehouse/iceberg/');

    expect(screen.getByLabelText('Storage Account Name')).toBeInTheDocument();
    expect(screen.queryByLabelText('Region (optional)')).not.toBeInTheDocument();
  });

  it('rejects disallowed secretId and sshTunnelSecretId purposes for both connections and sinks', () => {
    const backupCertId = '00000000-0000-4000-8013-000000000301';
    const connCredId = '00000000-0000-4000-8013-000000000302';
    const sshCredId = '00000000-0000-4000-8013-000000000303';
    const tokenKeyId = '00000000-0000-4000-8013-000000000304';
    const keys = [
      {
        id: backupCertId,
        name: 'tde-backup-cert',
        purpose: 'backup_cert',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: connCredId,
        name: 'pg-readonly-cred',
        purpose: 'connection_credential',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: sshCredId,
        name: 'bastion-ssh-key',
        purpose: 'ssh_tunnel_credential',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: tokenKeyId,
        name: 'patient-token-key',
        purpose: 'tokenization',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
    ];

    // 1. postgres rejects backup_cert as secretId.
    const pgBadSecret = validateAndBuildConnectionPayload(
      {
        ...emptyConnectionForm('postgres'),
        name: 'clinical-pg',
        host: 'pg.synthetic.example',
        database: 'claims',
        secretId: backupCertId,
      },
      { requireName: true, validateUuid: false, keys },
    );
    expect(pgBadSecret.error).toMatch(/tde-backup-cert has purpose backup_cert/i);
    expect(pgBadSecret.fieldErrors?.secretId).toMatch(/tde-backup-cert has purpose backup_cert/i);
    expect(pgBadSecret.firstInvalidField).toBe('secretId');

    // 2. mssql-bak allows backup_cert but rejects tokenization.
    const mssqlValidBackupCert = validateAndBuildConnectionPayload(
      {
        ...emptyConnectionForm('mssql-bak'),
        name: 'clinical-bak',
        uri: 'sample.bak',
        secretId: backupCertId,
      },
      { requireName: true, validateUuid: false, keys },
    );
    expect(mssqlValidBackupCert.error).toBeUndefined();

    const mssqlBadToken = validateAndBuildConnectionPayload(
      {
        ...emptyConnectionForm('mssql-bak'),
        name: 'clinical-bak',
        uri: 'sample.bak',
        secretId: tokenKeyId,
      },
      { requireName: true, validateUuid: false, keys },
    );
    expect(mssqlBadToken.fieldErrors?.secretId).toMatch(
      /patient-token-key has purpose tokenization/i,
    );
    expect(mssqlBadToken.firstInvalidField).toBe('secretId');

    // 3. postgres rejects non-ssh_tunnel_credential for sshTunnelSecretId.
    const pgBadSsh = validateAndBuildConnectionPayload(
      {
        ...emptyConnectionForm('postgres'),
        name: 'clinical-pg',
        host: 'pg.synthetic.example',
        database: 'claims',
        secretId: connCredId,
        sshTunnelMethod: 'ssh_key',
        sshTunnelHost: 'bastion.synthetic.example',
        sshTunnelPort: '22',
        sshTunnelUser: 'unbak-tunnel',
        sshTunnelHostKeyFingerprint: 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU',
        sshTunnelSecretId: connCredId,
      },
      { requireName: true, validateUuid: false, keys },
    );
    expect(pgBadSsh.fieldErrors?.sshTunnelSecretId).toMatch(
      /pg-readonly-cred has purpose connection_credential/i,
    );
    expect(pgBadSsh.firstInvalidField).toBe('sshTunnelSecretId');

    // 4. clickhouse sink rejects backup_cert as secretId and rejects non-ssh_tunnel_credential for sshTunnelSecretId.
    const chBadSecret = validateAndBuildSinkPayload(
      {
        ...emptySinkForm('clickhouse'),
        name: 'analytics-ch',
        endpoint: 'https://ch.synthetic.example:8443',
        database: 'clinical',
        secretId: backupCertId,
      },
      { requireName: true, validateUuid: false, keys },
    );
    expect(chBadSecret.fieldErrors?.secretId).toMatch(/tde-backup-cert has purpose backup_cert/i);
    expect(chBadSecret.firstInvalidField).toBe('secretId');

    const chBadSsh = validateAndBuildSinkPayload(
      {
        ...emptySinkForm('clickhouse'),
        name: 'analytics-ch',
        endpoint: 'https://ch.synthetic.example:8443',
        database: 'clinical',
        secretId: connCredId,
        sshTunnelMethod: 'ssh_key',
        sshTunnelHost: 'bastion.synthetic.example',
        sshTunnelPort: '22',
        sshTunnelUser: 'unbak-tunnel',
        sshTunnelHostKeyFingerprint: 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU',
        sshTunnelSecretId: backupCertId,
      },
      { requireName: true, validateUuid: false, keys },
    );
    expect(chBadSsh.fieldErrors?.sshTunnelSecretId).toMatch(
      /tde-backup-cert has purpose backup_cert/i,
    );
    expect(chBadSsh.firstInvalidField).toBe('sshTunnelSecretId');

    // 5. clickhouse sink with valid connection_credential + ssh_tunnel_credential succeeds.
    const chValid = validateAndBuildSinkPayload(
      {
        ...emptySinkForm('clickhouse'),
        name: 'analytics-ch',
        endpoint: 'https://ch.synthetic.example:8443',
        database: 'clinical',
        secretId: connCredId,
        sshTunnelMethod: 'ssh_key',
        sshTunnelHost: 'bastion.synthetic.example',
        sshTunnelPort: '22',
        sshTunnelUser: 'unbak-tunnel',
        sshTunnelHostKeyFingerprint: 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU',
        sshTunnelSecretId: sshCredId,
      },
      { requireName: true, validateUuid: false, keys },
    );
    expect(chValid.error).toBeUndefined();
    expect(chValid.secret_id).toBe(connCredId);
    expect(chValid.ssh_tunnel_secret_id).toBe(sshCredId);
  });

  it('validates raw custom workerZone drafts, maps workerZone to the custom input ID suffix, and normalizes valid tags', () => {
    expect(CONNECTION_FIELD_ID_SUFFIX.workerZone).toBe('worker-zone-custom');
    expect(SINK_FIELD_ID_SUFFIX.workerZone).toBe('worker-zone-custom');

    for (const invalidZone of ['-bad_zone', 'us-east-']) {
      const badConn = validateAndBuildConnectionPayload(
        {
          ...emptyConnectionForm(),
          name: 'vpc-source',
          kind: 'mssql-bak',
          uri: 's3://synthetic-backups/vpc/',
          workerZone: invalidZone,
        },
        { requireName: true, validateUuid: false },
      );
      expect(badConn.error).toMatch(/lowercase letters, digits, and hyphens/i);
      expect(badConn.fieldErrors?.workerZone).toMatch(/lowercase letters, digits, and hyphens/i);
      expect(badConn.firstInvalidField).toBe('workerZone');

      const badSink = validateAndBuildSinkPayload(
        {
          ...emptySinkForm('clickhouse'),
          name: 'vpc-sink',
          endpoint: 'https://ch.synthetic.example:8443',
          database: 'analytics',
          workerZone: invalidZone,
        },
        { requireName: true, validateUuid: false },
      );
      expect(badSink.error).toMatch(/lowercase letters, digits, and hyphens/i);
      expect(badSink.fieldErrors?.workerZone).toMatch(/lowercase letters, digits, and hyphens/i);
      expect(badSink.firstInvalidField).toBe('workerZone');
    }

    const validConn = validateAndBuildConnectionPayload(
      {
        ...emptyConnectionForm(),
        name: 'vpc-source',
        kind: 'mssql-bak',
        uri: 's3://synthetic-backups/vpc/',
        workerZone: '  AP-South-1  ',
      },
      { requireName: true, validateUuid: false },
    );
    expect(validConn.error).toBeUndefined();
    expect(validConn.worker_zone).toBe('ap-south-1');

    const validSink = validateAndBuildSinkPayload(
      {
        ...emptySinkForm('clickhouse'),
        name: 'vpc-sink',
        endpoint: 'https://ch.synthetic.example:8443',
        database: 'analytics',
        workerZone: 'AP-South-1',
      },
      { requireName: true, validateUuid: false },
    );
    expect(validSink.error).toBeUndefined();
    expect(validSink.worker_zone).toBe('ap-south-1');
  });

  it('sanitizes kind switches by preserving name, resetting kind-specific fields, clearing incompatible secrets, and showing an inline notice', async () => {
    const user = userEvent.setup();
    const backupCertId = '00000000-0000-4000-8013-000000000401';
    const connCredId = '00000000-0000-4000-8013-000000000402';
    const keys = [
      {
        id: backupCertId,
        name: 'prod-backup-cert',
        purpose: 'backup_cert',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: connCredId,
        name: 'prod-pg-cred',
        purpose: 'connection_credential',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
    ];

    function ConnHarness() {
      const [form, setForm] = useState(() => emptyConnectionForm('mssql-bak'));
      return (
        <ConnectionStructuredFields
          idPrefix="switch-conn"
          value={form}
          onChange={setForm}
          canReadKeys
          canManageKeys={false}
          keys={keys}
        />
      );
    }

    render(
      <LiveAnnouncerProvider>
        <ConnHarness />
      </LiveAnnouncerProvider>,
    );

    const nameInput = screen.getByLabelText('Connection Name');
    await user.click(nameInput);
    await user.paste('clinical-source-01');
    const uriInput = screen.getByLabelText('Backup URI');
    await user.click(uriInput);
    await user.paste('s3://bucket/clinical.bak');
    const secretSelect = screen.getByLabelText('Secret Key');
    await user.selectOptions(secretSelect, backupCertId);
    expect(secretSelect).toHaveValue(backupCertId);

    // Switch Source Kind to postgres -> keeps name, clears backup_cert secretId, shows inline notice.
    await user.selectOptions(screen.getByLabelText('Source Kind'), 'postgres');
    expect(screen.getByLabelText('Connection Name')).toHaveValue('clinical-source-01');
    expect(screen.getByLabelText('Secret Key')).toHaveValue('');
    const notice = screen.getByText(/previous backup \/ tde certificate secret/i);
    expect(notice.closest('[role="status"]')).not.toBeNull();
    expect(notice).toHaveTextContent(/prod-backup-cert/i);
    expect(notice).toHaveTextContent(/postgresql/i);

    // Selecting a compatible secret clears the notice, and switching back to mssql-bak resets postgres fields and keeps compatible secret.
    await user.selectOptions(screen.getByLabelText('Secret Key'), connCredId);
    expect(
      screen.queryByText(/previous backup \/ tde certificate secret/i),
    ).not.toBeInTheDocument();
    const hostInput = screen.getByLabelText('Host');
    await user.click(hostInput);
    await user.paste('pg.synthetic.example');

    await user.selectOptions(screen.getByLabelText('Source Kind'), 'mssql-bak');
    expect(screen.getByLabelText('Connection Name')).toHaveValue('clinical-source-01');
    expect(screen.getByLabelText('Backup URI')).toHaveValue('');
    expect(screen.getByLabelText('Secret Key')).toHaveValue(connCredId);
  });

  it('shows Copy failed with an alert icon and live announcement when SSH keyscan clipboard write rejects', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockRejectedValue(new Error('Clipboard blocked'));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const execCommandMock = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, 'execCommand', {
      value: execCommandMock,
      configurable: true,
    });

    function Harness() {
      const [form, setForm] = useState<ReturnType<typeof emptyConnectionForm>>(() => ({
        ...emptyConnectionForm('postgres'),
        sshTunnelMethod: 'ssh_key',
        sshTunnelHost: 'bastion.synthetic.example',
        sshTunnelPort: '2222',
      }));
      return (
        <ConnectionStructuredFields
          idPrefix="test-pg-ssh-copy"
          value={form}
          onChange={setForm}
          canReadKeys={false}
          canManageKeys={false}
          keys={[]}
        />
      );
    }

    render(
      <LiveAnnouncerProvider>
        <Harness />
      </LiveAnnouncerProvider>,
    );

    const copyBtn = screen.getByRole('button', { name: /copy ssh-keyscan command/i });
    await user.click(copyBtn);

    await waitFor(() => {
      expect(copyBtn).toHaveTextContent('Copy failed');
    });
    expect(copyBtn).toHaveAttribute('aria-label', 'Failed to copy ssh-keyscan command');
    expect(copyBtn.querySelector('.lucide-circle-alert')).not.toBeNull();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /failed to copy ssh-keyscan command/i,
    );
  });

  it('locks protected PostgreSQL target, TLS, and bastion fields for Operator in edit mode and unlocks when secrets change', async () => {
    const user = userEvent.setup();
    const primarySecretId = '00000000-0000-4000-8013-000000000301';
    const altPrimarySecretId = '00000000-0000-4000-8013-000000000302';
    const tlsSecretId = '00000000-0000-4000-8013-000000000303';
    const sshSecretId = '00000000-0000-4000-8013-000000000304';
    const altSshSecretId = '00000000-0000-4000-8013-000000000305';
    const keys = [
      {
        id: primarySecretId,
        name: 'pg-prod-reader',
        purpose: 'connection_credential',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 3,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: altPrimarySecretId,
        name: 'pg-staging-reader',
        purpose: 'connection_credential',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: tlsSecretId,
        name: 'pg-client-cert',
        purpose: 'tls_client_cert',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 2,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: sshSecretId,
        name: 'bastion-ssh-key',
        purpose: 'ssh_tunnel_credential',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: altSshSecretId,
        name: 'bastion-ssh-key-alt',
        purpose: 'ssh_tunnel_credential',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
    ];

    function Harness({ canManageKeys, mode }: { canManageKeys: boolean; mode: 'add' | 'edit' }) {
      const [form, setForm] = useState<ReturnType<typeof emptyConnectionForm>>(() => ({
        ...emptyConnectionForm('postgres'),
        name: 'prod-clinical-pg',
        host: 'pg.synthetic.example',
        port: '5432',
        database: 'clinical_prod',
        sslMode: 'verify-full',
        caCertificate: '-----BEGIN CERTIFICATE-----\nMAMCAQE=\n-----END CERTIFICATE-----',
        tlsClientSecretId: tlsSecretId,
        secretId: primarySecretId,
        sshTunnelMethod: 'ssh_key',
        sshTunnelHost: 'bastion.synthetic.example',
        sshTunnelPort: '22',
        sshTunnelUser: 'unbak-tunnel',
        sshTunnelHostKeyFingerprint: 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU',
        sshTunnelSecretId: sshSecretId,
      }));
      return (
        <ConnectionStructuredFields
          mode={mode}
          baselineSecrets={
            mode === 'edit'
              ? {
                  secretId: primarySecretId,
                  tlsClientSecretId: tlsSecretId,
                  sshTunnelSecretId: sshSecretId,
                }
              : null
          }
          idPrefix="pg-lock"
          value={form}
          onChange={setForm}
          canReadKeys={true}
          canManageKeys={canManageKeys}
          keys={keys}
          onCreateSecret={vi.fn()}
          onCreateSshTunnelSecret={vi.fn()}
          onCreateTlsSecret={vi.fn()}
        />
      );
    }

    const { rerender } = render(
      <LiveAnnouncerProvider>
        <Harness canManageKeys={false} mode="edit" />
      </LiveAnnouncerProvider>,
    );

    // Plain-language lock notice is shown without raw permission codes.
    const lockNoticeText = screen.getByText(/target, tls, and bastion settings are locked/i);
    const lockNotice = lockNoticeText.closest('[role="status"]');
    expect(lockNotice).not.toBeNull();
    expect(lockNotice).toHaveTextContent(/ask an admin/i);
    expect(lockNotice?.textContent ?? '').not.toMatch(/keys:manage/i);

    // Protected target, TLS, and bastion fields are disabled.
    expect(screen.getByLabelText('Source Kind')).toBeDisabled();
    expect(screen.getByLabelText('Host')).toBeDisabled();
    expect(screen.getByLabelText('Port')).toBeDisabled();
    expect(screen.getByLabelText('SSL Mode')).toBeDisabled();
    expect(screen.getByLabelText('SSH Tunnel Method')).toBeDisabled();
    expect(screen.getByLabelText('Tunnel Host')).toBeDisabled();
    expect(screen.getByLabelText('Tunnel Port')).toBeDisabled();
    expect(screen.getByLabelText('Tunnel User')).toBeDisabled();
    expect(screen.getByLabelText('Host Key Fingerprint')).toBeDisabled();

    // Non-target fields and secret selectors remain editable.
    expect(screen.getByLabelText('Connection Name')).toBeEnabled();
    expect(screen.getByLabelText('Database')).toBeEnabled();
    expect(screen.getByLabelText('CA Certificate (PEM)')).toBeEnabled();
    expect(screen.getByLabelText('Secret Key')).toBeEnabled();
    expect(screen.getByLabelText('TLS Client Certificate Secret')).toBeEnabled();
    expect(screen.getByLabelText('SSH Tunnel Secret')).toBeEnabled();

    // + New Secret and + New mTLS Secret tooltips use plain language without keys:manage.
    const newSecretButtons = screen.getAllByRole('button', { name: '+ New Secret' });
    for (const btn of newSecretButtons) {
      expect(btn).not.toBeDisabled();
      expect(btn).toHaveAttribute('aria-disabled', 'true');
      expect(btn).toHaveAttribute('title', 'Ask an Admin to create a new secret');
      expect(btn).toHaveAccessibleDescription('Ask an Admin to create a new secret');
    }
    const newMtlsButton = screen.getByRole('button', { name: '+ New mTLS Secret' });
    expect(newMtlsButton).not.toBeDisabled();
    expect(newMtlsButton).toHaveAttribute('aria-disabled', 'true');
    expect(newMtlsButton).toHaveAttribute('title', 'Ask an Admin to create a new mTLS secret');
    expect(newMtlsButton).toHaveAccessibleDescription('Ask an Admin to create a new mTLS secret');

    // Changing SSH Tunnel Secret unlocks bastion fields while target fields remain locked by primary/mTLS secrets.
    await user.selectOptions(screen.getByLabelText('SSH Tunnel Secret'), altSshSecretId);
    expect(screen.getByLabelText('SSH Tunnel Method')).toBeEnabled();
    expect(screen.getByLabelText('Tunnel Host')).toBeEnabled();
    expect(screen.getByLabelText('Host')).toBeDisabled();
    expect(screen.getByLabelText('SSL Mode')).toBeDisabled();

    // Changing primary secret and clearing mTLS secret unlocks all target fields and hides the lock notice.
    await user.selectOptions(screen.getByLabelText('Secret Key'), altPrimarySecretId);
    expect(screen.getByLabelText('Host')).toBeDisabled(); // still locked by retained mTLS secret
    await user.selectOptions(screen.getByLabelText('TLS Client Certificate Secret'), '');
    expect(screen.getByLabelText('Source Kind')).toBeEnabled();
    expect(screen.getByLabelText('Host')).toBeEnabled();
    expect(screen.getByLabelText('Port')).toBeEnabled();
    expect(screen.getByLabelText('SSL Mode')).toBeEnabled();
    expect(
      screen.queryByText(/target, tls, and bastion settings are locked/i),
    ).not.toBeInTheDocument();

    // Admin with keys:manage sees all fields unlocked and no lock notice even when secrets are retained.
    rerender(
      <LiveAnnouncerProvider>
        <Harness canManageKeys={true} mode="edit" />
      </LiveAnnouncerProvider>,
    );
    expect(screen.getByLabelText('Source Kind')).toBeEnabled();
    expect(screen.getByLabelText('Host')).toBeEnabled();
    expect(screen.getByLabelText('SSH Tunnel Method')).toBeEnabled();
    expect(
      screen.queryByText(/target, tls, and bastion settings are locked/i),
    ).not.toBeInTheDocument();

    // Add mode for Operator is completely unlocked.
    rerender(
      <LiveAnnouncerProvider>
        <Harness canManageKeys={false} mode="add" />
      </LiveAnnouncerProvider>,
    );
    expect(screen.getByLabelText('Source Kind')).toBeEnabled();
    expect(screen.getByLabelText('Host')).toBeEnabled();
    expect(screen.getByLabelText('SSH Tunnel Method')).toBeEnabled();
    expect(
      screen.queryByText(/target, tls, and bastion settings are locked/i),
    ).not.toBeInTheDocument();
  });

  it('locks protected sink target fields for Operator in edit mode and unlocks on secret change', async () => {
    const user = userEvent.setup();
    const secretId = '00000000-0000-4000-8013-000000000401';
    const keys = [
      {
        id: secretId,
        name: 'iceberg-s3-creds',
        purpose: 'connection_credential',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
    ];

    function SinkHarness() {
      const [form, setForm] = useState<ReturnType<typeof emptySinkForm>>(() => ({
        ...emptySinkForm('iceberg'),
        name: 'lake-sink',
        objectStoreUrl: 's3://synthetic-warehouse/iceberg/',
        namespace: 'claims_lake',
        catalogUri: 'https://catalog.synthetic.example',
        endpointUrl: 'https://s3.synthetic.example',
        region: 'us-east-1',
        secretId,
      }));
      return (
        <SinkStructuredFields
          mode="edit"
          baselineSecrets={{ secretId }}
          idPrefix="sink-lock"
          value={form}
          onChange={setForm}
          canReadKeys={true}
          canManageKeys={false}
          keys={keys}
        />
      );
    }

    render(
      <LiveAnnouncerProvider>
        <SinkHarness />
      </LiveAnnouncerProvider>,
    );

    expect(
      screen.getByText(/target, tls, and bastion settings are locked/i).closest('[role="status"]'),
    ).not.toBeNull();
    expect(screen.getByLabelText('Sink Engine')).toBeDisabled();
    expect(screen.getByLabelText('Object Store URL')).toBeDisabled();
    expect(screen.getByLabelText('Catalog URI (optional)')).toBeDisabled();
    expect(screen.getByLabelText('Endpoint URL (optional)')).toBeDisabled();
    expect(screen.getByLabelText('Region (optional)')).toBeDisabled();
    expect(screen.getByLabelText('Sink Name')).toBeEnabled();
    expect(screen.getByLabelText('Namespace')).toBeEnabled();

    // Clearing the bound secret unlocks all target fields immediately.
    await user.selectOptions(screen.getByLabelText('Secret Key'), '');
    expect(screen.getByLabelText('Sink Engine')).toBeEnabled();
    expect(screen.getByLabelText('Object Store URL')).toBeEnabled();
    expect(screen.getByLabelText('Catalog URI (optional)')).toBeEnabled();
    expect(screen.getByLabelText('Endpoint URL (optional)')).toBeEnabled();
    expect(screen.getByLabelText('Region (optional)')).toBeEnabled();
  });
});

describe('ConnectorFormFields polite confirmation live regions', () => {
  it('mounts a persistent polite status region for valid PostgreSQL mTLS secret confirmation', async () => {
    const user = userEvent.setup();
    const tlsSecretId = '00000000-0000-4000-8013-000000000511';
    const keys = [
      {
        id: tlsSecretId,
        name: 'pg-mtls-client-cert',
        purpose: 'tls_client_cert',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: '00000000-0000-4000-8001-000000000005',
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
    ];

    function Harness() {
      const [form, setForm] = useState(() => ({
        ...emptyConnectionForm('postgres'),
        sslMode: 'require',
      }));
      return (
        <ConnectionStructuredFields
          idPrefix="test-pg-mtls-live"
          value={form}
          onChange={setForm}
          canReadKeys
          canManageKeys={false}
          keys={keys}
        />
      );
    }

    render(<Harness />);

    await user.click(
      screen.getByRole('button', { name: /client authentication \(mtls, optional\)/i }),
    );

    const statusRegionsBefore = screen.getAllByRole('status');
    expect(statusRegionsBefore.length).toBeGreaterThan(0);
    for (const region of statusRegionsBefore) {
      expect(region).toHaveAttribute('aria-live', 'polite');
      expect(region).toHaveAttribute('aria-atomic', 'true');
      expect(region).toBeEmptyDOMElement();
    }

    const tlsSelect = screen.getByLabelText(/tls client certificate secret/i);
    await user.selectOptions(tlsSelect, tlsSecretId);

    const populatedStatus = screen
      .getByText(/valid tls_client_cert secret — preserved on save for sslmode=require/i)
      .closest('[role="status"]');
    expect(populatedStatus).not.toBeNull();
    expect(statusRegionsBefore).toContain(populatedStatus);
  });

  it('mounts a persistent polite status region for detected Azure storage account in ConnectionStructuredFields', async () => {
    const user = userEvent.setup();

    function Harness() {
      const [form, setForm] = useState(() => emptyConnectionForm('mssql-bak'));
      return (
        <ConnectionStructuredFields
          idPrefix="test-conn-az-live"
          value={form}
          onChange={setForm}
          canReadKeys={false}
          canManageKeys={false}
          keys={[]}
        />
      );
    }

    render(<Harness />);

    const statusRegionsBefore = screen.getAllByRole('status');
    expect(statusRegionsBefore.length).toBeGreaterThan(0);
    for (const region of statusRegionsBefore) {
      expect(region).toHaveAttribute('aria-live', 'polite');
      expect(region).toHaveAttribute('aria-atomic', 'true');
      expect(region).toBeEmptyDOMElement();
    }

    const uriInput = screen.getByLabelText('Backup URI');
    await user.click(uriInput);
    await user.paste('abfss://backups@prodstorage01.dfs.core.windows.net/sql/');

    const populatedStatus = screen
      .getByText(/detected azure storage account:/i)
      .closest('[role="status"]');
    expect(populatedStatus).not.toBeNull();
    expect(populatedStatus).toHaveTextContent(
      /detected azure storage account: prodstorage01 \(from uri authority\)\./i,
    );
    expect(statusRegionsBefore).toContain(populatedStatus);
  });

  it('mounts a persistent polite status region for detected Azure storage account in SinkStructuredFields', async () => {
    const user = userEvent.setup();

    function Harness() {
      const [form, setForm] = useState(() => emptySinkForm('iceberg'));
      return (
        <SinkStructuredFields
          idPrefix="test-sink-az-live"
          value={form}
          onChange={setForm}
          canReadKeys={false}
          canManageKeys={false}
          keys={[]}
        />
      );
    }

    render(<Harness />);

    const statusRegionsBefore = screen.getAllByRole('status');
    expect(statusRegionsBefore.length).toBeGreaterThan(0);
    for (const region of statusRegionsBefore) {
      expect(region).toHaveAttribute('aria-live', 'polite');
      expect(region).toHaveAttribute('aria-atomic', 'true');
      expect(region).toBeEmptyDOMElement();
    }

    const urlInput = screen.getByLabelText('Object Store URL');
    await user.click(urlInput);
    await user.paste('abfss://warehouse@lakeacct01.dfs.core.windows.net/iceberg/');

    const populatedStatus = screen
      .getByText(/detected azure storage account:/i)
      .closest('[role="status"]');
    expect(populatedStatus).not.toBeNull();
    expect(populatedStatus).toHaveTextContent(
      /detected azure storage account: lakeacct01 \(from uri authority\)\./i,
    );
    expect(statusRegionsBefore).toContain(populatedStatus);
  });

  it('wires conditional aria-controls and mounted panel IDs on Advanced JSON and PostgreSQL mTLS disclosures', async () => {
    const user = userEvent.setup();

    function Harness() {
      const [form, setForm] = useState(() => ({
        ...emptyConnectionForm('postgres'),
        sslMode: 'require',
      }));
      return (
        <ConnectionStructuredFields
          idPrefix="test-pg-disclosures"
          value={form}
          onChange={setForm}
          canReadKeys
          canManageKeys={false}
          keys={[]}
        />
      );
    }

    render(<Harness />);

    const advancedBtn = screen.getByRole('button', {
      name: /advanced json \(optional, no secrets\)/i,
    });
    expect(advancedBtn).toHaveAttribute('aria-expanded', 'false');
    expect(advancedBtn).not.toHaveAttribute('aria-controls');

    await user.click(advancedBtn);
    expect(advancedBtn).toHaveAttribute('aria-expanded', 'true');
    const advancedControlsId = advancedBtn.getAttribute('aria-controls');
    expect(advancedControlsId).toBeTruthy();
    const advancedPanel = document.getElementById(advancedControlsId!);
    expect(advancedPanel).toBeInTheDocument();
    expect(advancedPanel).toContainElement(
      screen.getByRole('textbox', { name: /advanced json \(optional, no secrets\)/i }),
    );

    await user.click(advancedBtn);
    expect(advancedBtn).toHaveAttribute('aria-expanded', 'false');
    expect(advancedBtn).not.toHaveAttribute('aria-controls');

    const mtlsBtn = screen.getByRole('button', {
      name: /client authentication \(mtls, optional\)/i,
    });
    expect(mtlsBtn).toHaveAttribute('aria-expanded', 'false');
    expect(mtlsBtn).not.toHaveAttribute('aria-controls');

    await user.click(mtlsBtn);
    expect(mtlsBtn).toHaveAttribute('aria-expanded', 'true');
    const mtlsControlsId = mtlsBtn.getAttribute('aria-controls');
    expect(mtlsControlsId).toBeTruthy();
    const mtlsPanel = document.getElementById(mtlsControlsId!);
    expect(mtlsPanel).toBeInTheDocument();
    expect(mtlsPanel).toContainElement(screen.getByLabelText('TLS Client Certificate Secret'));

    await user.click(mtlsBtn);
    expect(mtlsBtn).toHaveAttribute('aria-expanded', 'false');
    expect(mtlsBtn).not.toHaveAttribute('aria-controls');
  });

  it('shows backend short labels, provenance badges, truncated external_ref, and accurate copy across primary, SSH tunnel, and mTLS pickers', async () => {
    const user = userEvent.setup();
    const awsRef = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/clinical-pg-cred';
    const vaultRef = 'secret/data/unbak/bastion/prod-ssh-private-key#private_key';
    const gcpRef = 'projects/clinical-prod-12345/secrets/pg-mtls-client-cert/versions/latest';

    const keys = [
      {
        id: '00000000-0000-4000-8013-000000000901',
        name: 'local-pg-cred',
        purpose: 'connection_credential',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope' as const,
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: null,
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: '00000000-0000-4000-8013-000000000902',
        name: 'aws-pg-cred',
        purpose: 'connection_credential',
        kek_id: '',
        storage_backend: 'aws_secrets_manager' as const,
        external_ref: awsRef,
        algorithm: 'EXTERNAL',
        version: 3,
        created_by: null,
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: '00000000-0000-4000-8013-000000000903',
        name: 'vault-bastion-key',
        purpose: 'ssh_tunnel_credential',
        kek_id: '',
        storage_backend: 'hashicorp_vault' as const,
        external_ref: vaultRef,
        algorithm: 'EXTERNAL',
        version: 2,
        created_by: null,
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: '00000000-0000-4000-8013-000000000904',
        name: 'gcp-mtls-cert',
        purpose: 'tls_client_cert',
        kek_id: '',
        storage_backend: 'gcp_secret_manager' as const,
        external_ref: gcpRef,
        algorithm: 'EXTERNAL',
        version: 5,
        created_by: null,
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
    ];

    function Harness() {
      const [form, setForm] = useState<ConnectionFormState>(() => ({
        ...emptyConnectionForm('postgres'),
        sslMode: 'require',
        sshTunnelMethod: 'ssh_key',
        sshTunnelHost: 'bastion.synthetic.example',
      }));
      return (
        <ConnectionStructuredFields
          idPrefix="test-provenance"
          value={form}
          onChange={setForm}
          canReadKeys
          canManageKeys
          keys={keys}
          onCreateSecret={vi.fn()}
          onCreateSshTunnelSecret={vi.fn()}
          onCreateTlsSecret={vi.fn()}
        />
      );
    }

    render(<Harness />);

    // Open mTLS disclosure and verify subtitle does not claim envelope-encrypted.
    const mtlsTrigger = screen.getByRole('button', {
      name: /client authentication \(mtls, optional\)/i,
    });
    expect(mtlsTrigger.textContent).not.toMatch(/envelope-encrypted/i);
    await user.click(mtlsTrigger);

    // Verify + New Secret and + New mTLS Secret button titles do not hardcode "envelope-encrypted".
    const newSecretButtons = screen.getAllByRole('button', { name: /\+ new (mtls )?secret/i });
    expect(newSecretButtons.length).toBe(3);
    for (const btn of newSecretButtons) {
      expect(btn.getAttribute('title') ?? '').not.toMatch(/envelope-encrypted/i);
    }

    // 1. Primary secret picker options and provenance summary.
    const primarySelect = screen.getByLabelText('Secret Key');
    expect(
      within(primarySelect).getByRole('option', {
        name: 'local-pg-cred (Connection credential · v1)',
      }),
    ).toBeInTheDocument();
    expect(
      within(primarySelect).getByRole('option', {
        name: 'aws-pg-cred (Connection credential · v3 · AWS SM)',
      }),
    ).toBeInTheDocument();

    // Select internal secret -> shows Internal Envelope badge and encryption helper text.
    await user.selectOptions(primarySelect, '00000000-0000-4000-8013-000000000901');
    expect(screen.getByText('Internal Envelope')).toBeInTheDocument();
    expect(
      screen.getByText(/envelope-encrypted in unbak under unbak_kek_file/i),
    ).toBeInTheDocument();

    // Select AWS SM external secret -> shows AWS Secrets Manager badge, truncated ref, and pointer copy.
    await user.selectOptions(primarySelect, '00000000-0000-4000-8013-000000000902');
    expect(screen.getByText('AWS Secrets Manager')).toBeInTheDocument();
    expect(screen.getByText(/stores only a reference pointer/i)).toBeInTheDocument();
    const awsRefButton = screen.getByRole('button', {
      name: truncateExternalRef(awsRef),
    });
    await user.click(awsRefButton);
    expect(screen.getByText(awsRef)).toBeInTheDocument();

    // 2. SSH tunnel secret picker -> shows Vault short label and provenance badge.
    const sshSelect = screen.getByLabelText('SSH Tunnel Secret');
    expect(
      within(sshSelect).getByRole('option', {
        name: 'vault-bastion-key (SSH tunnel credential · v2 · Vault)',
      }),
    ).toBeInTheDocument();
    await user.selectOptions(sshSelect, '00000000-0000-4000-8013-000000000903');
    expect(screen.getByText('HashiCorp Vault')).toBeInTheDocument();
    const vaultRefButton = screen.getByRole('button', {
      name: truncateExternalRef(vaultRef),
    });
    await user.click(vaultRefButton);
    expect(screen.getByText(vaultRef)).toBeInTheDocument();

    // 3. mTLS client certificate picker -> shows GCP SM short label and provenance badge.
    const mtlsSelect = screen.getByLabelText('TLS Client Certificate Secret');
    expect(
      within(mtlsSelect).getByRole('option', {
        name: 'gcp-mtls-cert (TLS client certificate · v5 · GCP SM)',
      }),
    ).toBeInTheDocument();
    await user.selectOptions(mtlsSelect, '00000000-0000-4000-8013-000000000904');
    expect(screen.getByText('Google Cloud Secret Manager')).toBeInTheDocument();
    const gcpRefButton = screen.getByRole('button', {
      name: truncateExternalRef(gcpRef),
    });
    await user.click(gcpRefButton);
    expect(screen.getByText(gcpRef)).toBeInTheDocument();
  });
});
