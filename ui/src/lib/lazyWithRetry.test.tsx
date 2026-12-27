import { Suspense } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { lazyWithRetry, MAX_LAZY_RETRIES } from './lazyWithRetry';

describe('lazyWithRetry', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('automatically retries transient dynamic import rejections up to MAX_LAZY_RETRIES times', async () => {
    let attempts = 0;
    const importer = vi.fn(() => {
      attempts += 1;
      if (attempts <= MAX_LAZY_RETRIES) {
        return Promise.reject(
          new TypeError(
            `Failed to fetch dynamically imported module: Chunk-attempt-${attempts}.js`,
          ),
        );
      }
      return Promise.resolve({ default: () => <div>Recovered automatically</div> });
    });

    const LazyView = lazyWithRetry(importer);

    render(
      <ErrorBoundary title="Unable to display View.">
        <Suspense fallback={<div>Loading…</div>}>
          <LazyView />
        </Suspense>
      </ErrorBoundary>,
    );

    expect(await screen.findByText('Recovered automatically')).toBeInTheDocument();
    expect(importer).toHaveBeenCalledTimes(MAX_LAZY_RETRIES + 1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('surfaces failure after exhausting retries and recovers when reset() is called via ErrorBoundary onReset', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFail = true;
    const importer = vi.fn(() => {
      if (shouldFail) {
        return Promise.reject(
          new TypeError('Failed to fetch dynamically imported module: View-v1.js'),
        );
      }
      return Promise.resolve({ default: () => <div>Loaded after reset</div> });
    });

    const LazyView = lazyWithRetry(importer);

    render(
      <ErrorBoundary title="Unable to display View." onReset={() => LazyView.reset()}>
        <Suspense fallback={<div>Loading…</div>}>
          <LazyView />
        </Suspense>
      </ErrorBoundary>,
    );

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Unable to display View.');
    expect(importer).toHaveBeenCalledTimes(MAX_LAZY_RETRIES + 1);

    shouldFail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('Loaded after reset')).toBeInTheDocument();
    expect(importer).toHaveBeenCalledTimes(MAX_LAZY_RETRIES + 2);
  });

  it('resetIfFailed() resets a failed loader but preserves an already-loaded loader', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    let shouldFail = true;
    const importer = vi.fn(() => {
      if (shouldFail) {
        return Promise.reject(
          new TypeError('Failed to fetch dynamically imported module: Panel.js'),
        );
      }
      return Promise.resolve({ default: () => <div>Panel ready</div> });
    });

    const LazyPanel = lazyWithRetry(importer);

    const { rerender } = render(
      <ErrorBoundary key="first" title="Unable to display Panel.">
        <Suspense fallback={<div>Loading…</div>}>
          <LazyPanel />
        </Suspense>
      </ErrorBoundary>,
    );

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(importer).toHaveBeenCalledTimes(MAX_LAZY_RETRIES + 1);

    // Navigating away calls resetIfFailed() which replaces the rejected React.lazy wrapper.
    shouldFail = false;
    LazyPanel.resetIfFailed();

    rerender(
      <ErrorBoundary key="second" title="Unable to display Panel.">
        <Suspense fallback={<div>Loading…</div>}>
          <LazyPanel />
        </Suspense>
      </ErrorBoundary>,
    );

    expect(await screen.findByText('Panel ready')).toBeInTheDocument();
    const callsAfterSuccess = importer.mock.calls.length;

    // Once loaded, resetIfFailed() is a no-op and does not trigger a fresh import.
    LazyPanel.resetIfFailed();
    rerender(
      <ErrorBoundary key="third" title="Unable to display Panel.">
        <Suspense fallback={<div>Loading…</div>}>
          <LazyPanel />
        </Suspense>
      </ErrorBoundary>,
    );
    expect(screen.getByText('Panel ready')).toBeInTheDocument();
    expect(importer).toHaveBeenCalledTimes(callsAfterSuccess);
  });

  it('resetIfFailed() does not cancel in-flight retries when called while loading', async () => {
    let attempts = 0;
    let rejectFirstAttempt: ((err: Error) => void) | null = null;
    const importer = vi.fn(() => {
      attempts += 1;
      if (attempts === 1) {
        return new Promise<{ default: () => React.JSX.Element }>((_resolve, reject) => {
          rejectFirstAttempt = reject;
        });
      }
      if (attempts <= MAX_LAZY_RETRIES) {
        return Promise.reject(
          new TypeError(`Failed to fetch dynamically imported module: Shared-${attempts}.js`),
        );
      }
      return Promise.resolve({ default: () => <div>Recovered after mid-flight reset</div> });
    });

    const LazyShared = lazyWithRetry(importer);

    render(
      <ErrorBoundary title="Unable to display Shared.">
        <Suspense fallback={<div>Loading…</div>}>
          <LazyShared />
        </Suspense>
      </ErrorBoundary>,
    );

    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(importer).toHaveBeenCalledTimes(1);

    // Simulates StrictMode cleanup or a sibling consumer unmounting mid-load.
    LazyShared.resetIfFailed();

    // Rejecting the first attempt must still trigger automatic retries rather than failing immediately.
    rejectFirstAttempt!(new TypeError('Failed to fetch dynamically imported module: Shared-1.js'));

    expect(await screen.findByText('Recovered after mid-flight reset')).toBeInTheDocument();
    expect(importer).toHaveBeenCalledTimes(MAX_LAZY_RETRIES + 1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
