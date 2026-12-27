import {
  createElement,
  lazy,
  type ComponentProps,
  type ComponentType,
  type LazyExoticComponent,
} from 'react';

/** Maximum number of automatic retries for failed dynamic imports (2 retries = 3 total attempts). */
export const MAX_LAZY_RETRIES = 2;

/** Default initial exponential backoff delay in milliseconds (250ms, then 500ms). */
const DEFAULT_LAZY_RETRY_BASE_DELAY_MS = 250;

const MAX_LAZY_RETRY_DELAY_MS = 1000;

let lazyRetryBaseDelayMs = DEFAULT_LAZY_RETRY_BASE_DELAY_MS;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyLazyComponent = ComponentType<any>;
type LazyModule<T extends AnyLazyComponent> = { default: T };
export type LazyImporter<T extends AnyLazyComponent> = () => Promise<LazyModule<T>>;

type LazyImportInterceptor = (
  id: string | undefined,
  importer: () => Promise<LazyModule<AnyLazyComponent>>,
) => Promise<LazyModule<AnyLazyComponent>>;

let lazyImportInterceptor: LazyImportInterceptor | null = null;

export interface ResettableLazyHandle {
  /** Unconditionally replace the cached `React.lazy` wrapper with a fresh instance. */
  reset: () => void;
  /** Replace the cached wrapper only if it previously failed. */
  resetIfFailed: () => void;
}

export type RetryableLazyComponent<T extends AnyLazyComponent> = T & ResettableLazyHandle;

export interface LazyWithRetryOptions {
  /** Optional stable identifier used by tests to target a specific lazy chunk. */
  id?: string;
  /** Override maximum retry count (defaults to {@link MAX_LAZY_RETRIES}). */
  maxRetries?: number;
}

const registeredLoaders = new Set<ResettableLazyHandle>();

/**
 * Tests shorten the retry backoff instead of waiting on real wall-clock timers.
 * @testOnly
 */
export function setLazyRetryBaseDelayMs(ms: number): void {
  lazyRetryBaseDelayMs = Math.max(0, ms);
}

/**
 * Test-only hook to intercept dynamic import calls before retry logic runs, enabling tests to
 * reject real `React.lazy` promises deterministically.
 * @testOnly
 */
export function setLazyImportInterceptor(interceptor: LazyImportInterceptor | null): void {
  lazyImportInterceptor = interceptor;
}

/**
 * Test-only helper to reset all registered module-level lazy wrappers between test cases.
 * @testOnly
 */
export function resetAllLazyLoaders(): void {
  for (const loader of registeredLoaders) {
    loader.reset();
  }
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function retryDelayMs(attemptIndex: number): number {
  const baseDelayMs =
    import.meta.env.MODE === 'test' ? lazyRetryBaseDelayMs : DEFAULT_LAZY_RETRY_BASE_DELAY_MS;
  return Math.min(baseDelayMs * 2 ** attemptIndex, MAX_LAZY_RETRY_DELAY_MS);
}

/**
 * Wraps `React.lazy` with automatic short exponential-backoff retries and a per-component
 * `.reset()` handle so `ErrorBoundary` recovery or screen re-entry replaces a permanently
 * rejected `React.lazy` promise instead of replaying it.
 */
export function lazyWithRetry<T extends AnyLazyComponent>(
  importer: LazyImporter<T>,
  options?: LazyWithRetryOptions,
): RetryableLazyComponent<T> {
  const maxRetries = options?.maxRetries ?? MAX_LAZY_RETRIES;
  const id = options?.id;

  let status: 'idle' | 'loading' | 'loaded' | 'failed' = 'idle';
  let generation = 0;

  const invokeImporter = (): Promise<LazyModule<T>> => {
    if (import.meta.env.MODE === 'test' && lazyImportInterceptor) {
      return lazyImportInterceptor(
        id,
        importer as () => Promise<LazyModule<AnyLazyComponent>>,
      ) as Promise<LazyModule<T>>;
    }
    return importer();
  };

  const createLazyComponent = (expectedGeneration: number): LazyExoticComponent<T> =>
    lazy(async () => {
      if (generation === expectedGeneration) {
        status = 'loading';
      }

      let lastError: unknown;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const mod = await invokeImporter();
          if (generation === expectedGeneration) {
            status = 'loaded';
          }
          return mod;
        } catch (err: unknown) {
          lastError = err;
          if (generation !== expectedGeneration) {
            throw err;
          }
          if (attempt < maxRetries) {
            await delay(retryDelayMs(attempt));
            if (generation !== expectedGeneration) {
              throw err;
            }
          }
        }
      }

      if (generation === expectedGeneration) {
        status = 'failed';
      }
      throw lastError;
    });

  let LazyComponent = createLazyComponent(generation);

  const Wrapped = ((props: ComponentProps<T>) =>
    createElement(LazyComponent, props)) as unknown as RetryableLazyComponent<T>;

  Wrapped.reset = () => {
    generation += 1;
    status = 'idle';
    LazyComponent = createLazyComponent(generation);
  };

  Wrapped.resetIfFailed = () => {
    if (status === 'failed') {
      Wrapped.reset();
    }
  };

  if (import.meta.env.MODE === 'test') {
    registeredLoaders.add(Wrapped);
  }
  return Wrapped;
}
