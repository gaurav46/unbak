import {
  verifyAuditEntriesBatch,
  type AuditBatchVerificationResult,
  type AuditEntryVerificationInput,
} from './pqcDsa';

export interface PqcVerifyWorkerRequest {
  entries: readonly AuditEntryVerificationInput[];
  keysById: Record<string, string>;
}

export type PqcVerifyWorkerResponse =
  | {
      ok: true;
      result: AuditBatchVerificationResult;
    }
  | {
      ok: false;
      error: string;
    };

interface WorkerGlobalScopeLike {
  onmessage: ((event: MessageEvent<PqcVerifyWorkerRequest>) => void) | null;
  postMessage(message: PqcVerifyWorkerResponse): void;
}

const workerScope = globalThis as unknown as WorkerGlobalScopeLike;

workerScope.onmessage = (event: MessageEvent<PqcVerifyWorkerRequest>) => {
  try {
    const { entries, keysById } = event.data;
    const result = verifyAuditEntriesBatch(entries, keysById);
    workerScope.postMessage({ ok: true, result });
  } catch (err) {
    workerScope.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
