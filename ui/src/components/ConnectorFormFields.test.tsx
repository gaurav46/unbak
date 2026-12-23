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
  TestResultBox,
  connectionToForm,
  emptyConnectionForm,
  emptySinkForm,
  sinkToForm,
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
});
