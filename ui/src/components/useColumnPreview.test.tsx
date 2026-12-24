import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as apiHooks from '../api/hooks';
import type {
  PolicyColumnRule,
  PolicyPreviewRequest,
  PolicyPreviewResponse,
  PolicyTableRule,
} from '../api/types';
import {
  PREVIEW_DEBOUNCE_MS,
  useColumnPreview,
  type UseColumnPreviewOptions,
} from './useColumnPreview';

const SAMPLE_COLUMN_RULE: PolicyColumnRule = {
  column: 'mrn',
  action: 'tokenize',
  classification: 'phi.direct',
  key_name: 'patient-token-key',
  entity_type: 'patient',
};

const SAMPLE_TABLE_RULE: PolicyTableRule = {
  schema_name: 'dbo',
  table_name: 'Patients',
  entity_type: 'patient',
  entity_key_column: 'patient_id',
  columns: [SAMPLE_COLUMN_RULE],
  rows: [],
};

function makePreviewResponse(overrides?: Partial<PolicyPreviewResponse>): PolicyPreviewResponse {
  return {
    policy_id: 'pol-1',
    snapshot_id: 'snap-1',
    schema_name: 'dbo',
    table_name: 'Patients',
    audit_entry_id: null,
    sample_source: 'catalog_masked',
    total_cached_rows: 1,
    matched_rows: 1,
    rows: [],
    columns: [
      {
        column: 'mrn',
        logical_type: 'utf8',
        classification: 'phi.direct',
        action: 'tokenize',
        key_name: 'patient-token-key',
        sample_source: 'catalog_masked',
        dropped: false,
        warnings: [],
        samples: [{ input: 'MRN-***123', output: 'tok_a1b2c3' }],
      },
    ],
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useColumnPreview', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('debounces preview requests by PREVIEW_DEBOUNCE_MS and resolves preview state', async () => {
    const response = makePreviewResponse();
    const previewSpy = vi.spyOn(apiHooks, 'previewPolicyColumns').mockResolvedValue(response);

    const { result } = renderHook(() =>
      useColumnPreview({
        policyId: 'pol-1',
        snapshotId: 'snap-1',
        tableRule: SAMPLE_TABLE_RULE,
        columnRule: SAMPLE_COLUMN_RULE,
      }),
    );

    expect(result.current.isLoading).toBe(true);
    expect(result.current.preview).toBeNull();
    expect(result.current.columnResult).toBeNull();
    expect(result.current.error).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PREVIEW_DEBOUNCE_MS - 1);
    });
    expect(previewSpy).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(previewSpy).toHaveBeenCalledTimes(1);
    expect(previewSpy).toHaveBeenCalledWith(
      'pol-1',
      {
        table_rule: {
          schema_name: 'dbo',
          table_name: 'Patients',
          entity_type: 'patient',
          entity_key_column: 'patient_id',
          columns: [SAMPLE_COLUMN_RULE],
          rows: [],
        },
        snapshot_id: 'snap-1',
        column: 'mrn',
        use_unmasked: false,
        reason: null,
      },
      expect.any(AbortSignal),
    );
    expect(result.current.isLoading).toBe(false);
    expect(result.current.preview).toEqual(response);
    expect(result.current.columnResult).toEqual(response.columns[0]);
    expect(result.current.error).toBeNull();
  });

  it('aborts pending timers and in-flight requests on rapid input changes and ignores stale responses', async () => {
    const firstDeferred = createDeferred<PolicyPreviewResponse>();
    const secondResponse = makePreviewResponse({
      columns: [
        {
          column: 'mrn',
          logical_type: 'utf8',
          classification: 'phi.direct',
          action: 'redact',
          key_name: null,
          sample_source: 'catalog_masked',
          dropped: false,
          warnings: [],
          samples: [{ input: 'MRN-***123', output: '******123' }],
        },
      ],
    });
    const signals: AbortSignal[] = [];

    const previewSpy = vi
      .spyOn(apiHooks, 'previewPolicyColumns')
      .mockImplementation((_policyId, _body, signal) => {
        if (signal) signals.push(signal);
        if (signals.length === 1) return firstDeferred.promise;
        return Promise.resolve(secondResponse);
      });

    const { result, rerender } = renderHook(
      (props: UseColumnPreviewOptions) => useColumnPreview(props),
      {
        initialProps: {
          policyId: 'pol-1',
          snapshotId: 'snap-1',
          tableRule: SAMPLE_TABLE_RULE,
          columnRule: SAMPLE_COLUMN_RULE,
        },
      },
    );

    // Rapid change before debounce expires cancels the first timer without calling the API.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PREVIEW_DEBOUNCE_MS - 50);
    });
    const intermediateRule: PolicyColumnRule = { ...SAMPLE_COLUMN_RULE, key_name: 'key-v2' };
    rerender({
      policyId: 'pol-1',
      snapshotId: 'snap-1',
      tableRule: { ...SAMPLE_TABLE_RULE, columns: [intermediateRule] },
      columnRule: intermediateRule,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PREVIEW_DEBOUNCE_MS);
    });
    expect(previewSpy).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    // Changing inputs while request 1 is in flight aborts signal 1 and starts request 2.
    const finalRule: PolicyColumnRule = {
      ...SAMPLE_COLUMN_RULE,
      action: 'redact',
      key_name: null,
    };
    rerender({
      policyId: 'pol-1',
      snapshotId: 'snap-1',
      tableRule: { ...SAMPLE_TABLE_RULE, columns: [finalRule] },
      columnRule: finalRule,
    });
    expect(signals[0]?.aborted).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PREVIEW_DEBOUNCE_MS);
    });
    expect(previewSpy).toHaveBeenCalledTimes(2);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.columnResult?.action).toBe('redact');

    // Late resolution of the aborted first request must not overwrite newer state.
    await act(async () => {
      firstDeferred.resolve(makePreviewResponse());
      await Promise.resolve();
    });
    expect(result.current.columnResult?.action).toBe('redact');
    expect(result.current.isLoading).toBe(false);
  });

  it('does not fetch and reports isLoading as false when enabled is false', async () => {
    const previewSpy = vi
      .spyOn(apiHooks, 'previewPolicyColumns')
      .mockResolvedValue(makePreviewResponse());

    const { result } = renderHook(() =>
      useColumnPreview({
        policyId: 'pol-1',
        snapshotId: 'snap-1',
        tableRule: SAMPLE_TABLE_RULE,
        columnRule: SAMPLE_COLUMN_RULE,
        enabled: false,
      }),
    );

    expect(result.current.isLoading).toBe(false);
    expect(result.current.preview).toBeNull();
    expect(result.current.columnResult).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PREVIEW_DEBOUNCE_MS * 2);
    });

    expect(previewSpy).not.toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);
  });

  it('clears stale preview data on error and refetches when retry is invoked', async () => {
    const initialResponse = makePreviewResponse();
    const failure = new Error('preview engine unavailable');
    const recoveredResponse = makePreviewResponse({
      columns: [
        {
          column: 'mrn',
          logical_type: 'utf8',
          classification: 'phi.direct',
          action: 'tokenize',
          key_name: 'patient-token-key',
          sample_source: 'catalog_masked',
          dropped: false,
          warnings: [],
          samples: [{ input: 'MRN-***123', output: 'tok_recovered' }],
        },
      ],
    });

    const previewSpy = vi
      .spyOn(apiHooks, 'previewPolicyColumns')
      .mockResolvedValueOnce(initialResponse)
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(recoveredResponse);

    const { result, rerender } = renderHook(
      (props: UseColumnPreviewOptions) => useColumnPreview(props),
      {
        initialProps: {
          policyId: 'pol-1',
          snapshotId: 'snap-1',
          tableRule: SAMPLE_TABLE_RULE,
          columnRule: SAMPLE_COLUMN_RULE,
        },
      },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PREVIEW_DEBOUNCE_MS);
    });
    expect(result.current.columnResult?.samples[0]?.output).toBe('tok_a1b2c3');
    expect(result.current.error).toBeNull();

    // Trigger a failing request while retaining previous columnResult until failure settles.
    const nextRule: PolicyColumnRule = { ...SAMPLE_COLUMN_RULE, key_name: 'failing-key' };
    rerender({
      policyId: 'pol-1',
      snapshotId: 'snap-1',
      tableRule: { ...SAMPLE_TABLE_RULE, columns: [nextRule] },
      columnRule: nextRule,
    });
    expect(result.current.isLoading).toBe(true);
    expect(result.current.columnResult?.samples[0]?.output).toBe('tok_a1b2c3');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PREVIEW_DEBOUNCE_MS);
    });
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBe(failure);
    expect(result.current.preview).toBeNull();
    expect(result.current.columnResult).toBeNull();

    // Calling retry refetches with identical inputs and recovers.
    act(() => {
      result.current.retry();
    });
    expect(result.current.isLoading).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PREVIEW_DEBOUNCE_MS);
    });
    expect(previewSpy).toHaveBeenCalledTimes(3);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.columnResult?.samples[0]?.output).toBe('tok_recovered');
  });

  it('forwards useUnmasked and reason payload parameters and exposes audit_entry_id', async () => {
    const unmaskedResponse = makePreviewResponse({
      audit_entry_id: 'aud-preview-001',
      columns: [
        {
          column: 'mrn',
          logical_type: 'utf8',
          classification: 'phi.direct',
          action: 'tokenize',
          key_name: 'patient-token-key',
          sample_source: 'catalog_unmasked',
          dropped: false,
          warnings: [],
          samples: [{ input: 'SYNTH-MRN-001', output: 'tok_unmasked' }],
        },
      ],
    });
    let capturedBody: PolicyPreviewRequest | null = null;
    vi.spyOn(apiHooks, 'previewPolicyColumns').mockImplementation((_policyId, body) => {
      capturedBody = body;
      return Promise.resolve(unmaskedResponse);
    });

    const { result } = renderHook(() =>
      useColumnPreview({
        policyId: 'pol-1',
        snapshotId: 'snap-1',
        tableRule: SAMPLE_TABLE_RULE,
        columnRule: SAMPLE_COLUMN_RULE,
        useUnmasked: true,
        reason: 'Approver verification of MRN tokenization',
      }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PREVIEW_DEBOUNCE_MS);
    });

    expect(capturedBody).toEqual({
      table_rule: {
        schema_name: 'dbo',
        table_name: 'Patients',
        entity_type: 'patient',
        entity_key_column: 'patient_id',
        columns: [SAMPLE_COLUMN_RULE],
        rows: [],
      },
      snapshot_id: 'snap-1',
      column: 'mrn',
      use_unmasked: true,
      reason: 'Approver verification of MRN tokenization',
    });
    expect(result.current.preview?.audit_entry_id).toBe('aud-preview-001');
    expect(result.current.columnResult?.sample_source).toBe('catalog_unmasked');
  });
});
