import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterAll, afterEach, beforeAll } from 'vitest';
import { resetGuideVisibilityFallback } from '../lib/connectorSetupGuideState';
import { setLazyImportInterceptor, setLazyRetryBaseDelayMs } from '../lib/lazyWithRetry';
import { setQueryRetryBaseDelayMs } from '../lib/queryRetry';
import { resetMockRealtimeBus } from '../lib/realtime/mockRealtimeBus';
import { resetMockState } from '../mocks/handlers';
import { server } from '../mocks/server';

configure({ asyncUtilTimeout: 5000 });
setQueryRetryBaseDelayMs(10);
setLazyRetryBaseDelayMs(5);

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' });
});

afterEach(() => {
  cleanup();
  setLazyImportInterceptor(null);
  server.resetHandlers();
  resetMockRealtimeBus();
  resetMockState();
  resetGuideVisibilityFallback();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

afterAll(() => {
  server.close();
});
