import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ConnectionTestResponse } from '../api/types';
import {
  TestResultBox,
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

function renderTestResultBox(result: ConnectionTestResponse) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TestResultBox result={result} />
    </QueryClientProvider>,
  );
}

describe('TestResultBox', () => {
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
});
