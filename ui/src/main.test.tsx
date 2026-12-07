import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const renderMock = vi.fn();
const createRootMock = vi.fn(() => ({ render: renderMock }));
const workerStartMock = vi.fn(() => Promise.resolve());

vi.mock('react-dom/client', () => ({
  createRoot: createRootMock,
}));

vi.mock('./mocks/browser', () => ({
  worker: {
    start: workerStartMock,
  },
}));

describe('main.tsx bootstrap', () => {
  beforeEach(() => {
    vi.resetModules();
    renderMock.mockClear();
    createRootMock.mockClear();
    workerStartMock.mockClear();
    document.body.innerHTML = '<div id="root"></div>';
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    document.body.innerHTML = '';
  });

  it('starts MSW worker in dev mode when VITE_USE_MOCKS is not false and mounts App', async () => {
    vi.stubEnv('VITE_USE_MOCKS', 'true');
    await import('./main');
    await vi.waitFor(() => {
      expect(renderMock).toHaveBeenCalledTimes(1);
    });
    expect(workerStartMock).toHaveBeenCalledWith({ onUnhandledRequest: 'bypass' });
    expect(createRootMock).toHaveBeenCalledWith(document.getElementById('root'));
  });

  it('skips MSW worker when VITE_USE_MOCKS is false and still mounts App', async () => {
    vi.stubEnv('VITE_USE_MOCKS', 'false');
    await import('./main');
    await vi.waitFor(() => {
      expect(renderMock).toHaveBeenCalledTimes(1);
    });
    expect(workerStartMock).not.toHaveBeenCalled();
    expect(createRootMock).toHaveBeenCalledWith(document.getElementById('root'));
  });
});
