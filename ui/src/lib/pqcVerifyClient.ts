import { base64ToBytes } from './pqcCommon';
import type { AuditBatchVerificationResult, AuditEntryVerificationInput } from './pqcDsa';
import type { PqcVerifyWorkerRequest } from './pqcVerify.worker';

export interface ClientAuditVerifyResult {
  checked: number;
  validCount: number;
  allValid: boolean;
  bySeq: Map<number, boolean>;
}

const FALLBACK_CHUNK_SIZE = 4;

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Audit verification aborted', 'AbortError');
  }
  const err = new Error('Audit verification aborted');
  err.name = 'AbortError';
  return err;
}

function isValidBatchResult(value: unknown): value is AuditBatchVerificationResult {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.checked === 'number' &&
    typeof candidate.validCount === 'number' &&
    typeof candidate.allValid === 'boolean' &&
    Array.isArray(candidate.results)
  );
}

function toClientResult(batch: AuditBatchVerificationResult): ClientAuditVerifyResult {
  const bySeq = new Map<number, boolean>();
  for (const item of batch.results) {
    bySeq.set(item.seq, item.valid);
  }
  return {
    checked: batch.checked,
    validCount: batch.validCount,
    allValid: batch.allValid,
    bySeq,
  };
}

function isReadonlyStringMap(
  keysById: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): keysById is ReadonlyMap<string, string> {
  return keysById instanceof Map;
}

function normalizeKeys(
  keysById: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): Record<string, string> {
  if (isReadonlyStringMap(keysById)) {
    return Object.fromEntries(keysById.entries());
  }
  return { ...keysById };
}

function normalizeEntries(
  entries: readonly AuditEntryVerificationInput[],
): AuditEntryVerificationInput[] {
  return entries.map((entry) => ({
    seq: entry.seq,
    entry_hash: entry.entry_hash,
    pqc_key_id: entry.pqc_key_id ?? null,
    pqc_signature_b64: entry.pqc_signature_b64 ?? null,
  }));
}

function verifyAuditEntriesChunked(
  entries: readonly AuditEntryVerificationInput[],
  keysRecord: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<ClientAuditVerifyResult> {
  return new Promise<ClientAuditVerifyResult>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const decodedKeys = new Map<string, Uint8Array | null>();
    const getKeyBytes = (keyId: string): Uint8Array | null => {
      if (decodedKeys.has(keyId)) {
        return decodedKeys.get(keyId) ?? null;
      }
      const keyB64 = keysRecord[keyId];
      if (!keyB64) {
        decodedKeys.set(keyId, null);
        return null;
      }
      try {
        const bytes = base64ToBytes(keyB64);
        decodedKeys.set(keyId, bytes);
        return bytes;
      } catch {
        decodedKeys.set(keyId, null);
        return null;
      }
    };

    const bySeq = new Map<number, boolean>();
    let validCount = 0;
    let index = 0;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let settled = false;

    const cleanup = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError());
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    let verifySignatureWithBytes:
      ((publicKey: Uint8Array, entryHash: string, signatureB64: string) => boolean) | null = null;

    const processChunk = () => {
      timerId = null;
      if (settled) return;
      if (signal?.aborted) {
        onAbort();
        return;
      }

      const end = Math.min(index + FALLBACK_CHUNK_SIZE, entries.length);
      for (; index < end; index += 1) {
        const entry = entries[index]!;
        const vk = entry.pqc_key_id ? getKeyBytes(entry.pqc_key_id) : null;
        const valid = Boolean(
          vk &&
          entry.pqc_signature_b64 &&
          verifySignatureWithBytes?.(vk, entry.entry_hash, entry.pqc_signature_b64),
        );
        bySeq.set(entry.seq, valid);
        if (valid) validCount += 1;
      }

      if (index < entries.length) {
        timerId = setTimeout(processChunk, 0);
      } else {
        settled = true;
        cleanup();
        resolve({
          checked: entries.length,
          validCount,
          allValid: validCount === entries.length,
          bySeq,
        });
      }
    };

    void import('./pqcDsa').then(
      ({ verifyAuditEntrySignatureWithBytes }) => {
        if (settled) return;
        if (signal?.aborted) {
          onAbort();
          return;
        }
        verifySignatureWithBytes = verifyAuditEntrySignatureWithBytes;
        timerId = setTimeout(processChunk, 0);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/**
 * Verify audit log ML-DSA-65 signatures off the main thread in a module Web Worker, terminating the
 * worker on completion or abort. Falls back to chunked async verification when Web Workers are
 * unavailable (e.g., jsdom/Vitest) or fail to start.
 */
export function verifyAuditEntriesInWorker(
  entries: readonly AuditEntryVerificationInput[],
  keysById: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<ClientAuditVerifyResult> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  const normalizedEntries = normalizeEntries(entries);
  const keysRecord = normalizeKeys(keysById);

  if (typeof Worker === 'undefined') {
    return verifyAuditEntriesChunked(normalizedEntries, keysRecord, signal);
  }

  let worker: Worker;
  try {
    worker = new Worker(new URL('./pqcVerify.worker.ts', import.meta.url), {
      type: 'module',
    });
  } catch {
    return verifyAuditEntriesChunked(normalizedEntries, keysRecord, signal);
  }

  return new Promise<ClientAuditVerifyResult>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      worker.terminate();
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError());
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const fallbackToChunked = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted) {
        reject(createAbortError());
        return;
      }
      verifyAuditEntriesChunked(normalizedEntries, keysRecord, signal).then(resolve, reject);
    };

    worker.onmessage = (event: MessageEvent<unknown>) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted) {
        reject(createAbortError());
        return;
      }
      const payload = event.data;
      if (payload !== null && typeof payload === 'object') {
        const record = payload as Record<string, unknown>;
        if (record.ok === true && isValidBatchResult(record.result)) {
          resolve(toClientResult(record.result));
          return;
        }
        if (record.ok === false) {
          const message =
            typeof record.error === 'string' && record.error.length > 0
              ? record.error
              : 'Audit verification worker failed';
          reject(new Error(message));
          return;
        }
      }
      reject(new Error('Malformed response from audit verification worker'));
    };

    worker.onerror = (event: ErrorEvent) => {
      event.preventDefault?.();
      fallbackToChunked();
    };

    worker.onmessageerror = () => {
      fallbackToChunked();
    };

    const request: PqcVerifyWorkerRequest = {
      entries: normalizedEntries,
      keysById: keysRecord,
    };

    try {
      worker.postMessage(request);
    } catch {
      fallbackToChunked();
    }
  });
}
