import { lazy, Suspense, useRef, useState, type ComponentType } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from './ErrorBoundary';
import { LoadingStatus } from './LiveStatusRegion';

function ThrowingChild({ shouldThrow, error }: { shouldThrow: boolean; error?: Error }) {
  if (shouldThrow) {
    throw error ?? new Error('Simulated render exception');
  }
  return <div>Recovered content</div>;
}

describe('ErrorBoundary', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('catches render exceptions, shows an accessible alert fallback, and recovers on Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();
    const onReset = vi.fn();

    function Harness() {
      const [shouldThrow, setShouldThrow] = useState(true);
      return (
        <ErrorBoundary
          title="Unable to display Pipelines."
          onReset={() => {
            onReset();
            setShouldThrow(false);
          }}
        >
          <ThrowingChild shouldThrow={shouldThrow} />
        </ErrorBoundary>
      );
    }

    render(<Harness />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Unable to display Pipelines.');
    expect(alert).toHaveTextContent('Your session is still active.');
    expect(alert).not.toHaveTextContent('Simulated render exception');
    expect(
      screen.getByRole('heading', { level: 2, name: 'Unable to display Pipelines.' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Reload & sign in again' }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Recovered content')).toBeInTheDocument();
  });

  it('shows chunk-load recovery messaging and honest Reload & sign in again footer when a dynamic import fails', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    render(
      <ErrorBoundary title="Unable to display Policy.">
        <ThrowingChild
          shouldThrow
          error={
            new TypeError('Failed to fetch dynamically imported module: PolicyEditorScreen.js')
          }
        />
      </ErrorBoundary>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Unable to display Policy.');
    expect(alert).toHaveTextContent(
      'This view could not be loaded after a brief network interruption. Your session is still active. Click Try again to reload this screen in place, or choose another screen from the navigation rail.',
    );
    expect(alert).toHaveTextContent(
      'Still not loading after a recent deployment? Reloading the console clears your active session and requires signing in again.',
    );
    expect(alert).not.toHaveTextContent('PolicyEditorScreen.js');
    expect(alert).not.toHaveTextContent('Failed to fetch');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload & sign in again' })).toBeInTheDocument();
  });

  it('renders an h1 heading and Reload & sign in again action in fullScreen mode', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    render(
      <ErrorBoundary fullScreen showReload title="The unbak console ran into an unexpected error.">
        <ThrowingChild shouldThrow />
      </ErrorBoundary>,
    );

    const alert = screen.getByRole('alert');
    expect(
      screen.getByRole('heading', {
        level: 1,
        name: 'The unbak console ran into an unexpected error.',
      }),
    ).toBeInTheDocument();
    expect(alert).toHaveTextContent(
      'Reloading the console clears your active session and requires signing in again.',
    );
    expect(screen.getByRole('button', { name: 'Reload & sign in again' })).toBeInTheDocument();
  });

  it('resets automatically when its key changes (e.g. switching screens in AppShell)', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const { rerender } = render(
      <ErrorBoundary key="pipelines" title="Unable to display Pipelines.">
        <ThrowingChild shouldThrow />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Unable to display Pipelines.');

    rerender(
      <ErrorBoundary key="connections" title="Unable to display Connections.">
        <ThrowingChild shouldThrow={false} />
      </ErrorBoundary>,
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Recovered content')).toBeInTheDocument();
  });

  it('keeps focus on the persistent focus-ring-visible wrapper for synchronous static recovery and preserves Tab order', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    function Harness() {
      const [shouldThrow, setShouldThrow] = useState(true);
      return (
        <div>
          <button type="button">Before boundary</button>
          <ErrorBoundary
            title="Unable to display section."
            className="custom-boundary"
            onReset={() => setShouldThrow(false)}
          >
            <ThrowingChild shouldThrow={shouldThrow} />
          </ErrorBoundary>
          <button type="button">After boundary</button>
        </div>
      );
    }

    render(<Harness />);

    const retryButton = screen.getByRole('button', { name: 'Try again' });
    const wrapper = retryButton.closest<HTMLElement>('[tabindex="-1"]');
    expect(wrapper).not.toBeNull();
    expect(wrapper).toHaveClass('min-w-0', 'focus-ring-visible', 'custom-boundary');

    retryButton.focus();
    await user.keyboard('{Enter}');

    expect(screen.getByText('Recovered content')).toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(wrapper);

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'After boundary' }));
  });

  it('moves focus to the recovered focusable heading or first interactive control on synchronous keyboard recovery', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    function RecoveredPanel({ shouldThrow }: { shouldThrow: boolean }) {
      if (shouldThrow) {
        throw new Error('Simulated crash');
      }
      return (
        <section>
          <h2 tabIndex={-1}>Pipelines overview</h2>
          <button type="button">Create pipeline</button>
          <button type="button">Refresh runs</button>
        </section>
      );
    }

    function Harness() {
      const [shouldThrow, setShouldThrow] = useState(true);
      return (
        <ErrorBoundary title="Unable to display Pipelines." onReset={() => setShouldThrow(false)}>
          <RecoveredPanel shouldThrow={shouldThrow} />
        </ErrorBoundary>
      );
    }

    render(<Harness />);

    const retryButton = screen.getByRole('button', { name: 'Try again' });
    retryButton.focus();
    await user.keyboard(' ');

    const heading = screen.getByRole('heading', { level: 2, name: 'Pipelines overview' });
    expect(document.activeElement).toBe(heading);

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Create pipeline' }));
  });

  it('anchors focus on the boundary container during Suspense loading and hands off once the lazy child mounts', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let resolveChunk: ((mod: { default: ComponentType }) => void) | null = null;
    let shouldFail = true;

    const createLazyPanel = () =>
      lazy(() => {
        if (shouldFail) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: SubsettingPanelBody.js'),
          );
        }
        return new Promise<{ default: ComponentType }>((resolve) => {
          resolveChunk = resolve;
        });
      });

    function Harness() {
      const [LazyPanel, setLazyPanel] = useState(() => createLazyPanel());
      return (
        <div>
          <button type="button">Page header action</button>
          <ErrorBoundary
            title="Unable to load subsetting configuration."
            onReset={() => {
              shouldFail = false;
              setLazyPanel(() => createLazyPanel());
            }}
          >
            <Suspense
              fallback={<LoadingStatus as="p">Loading subsetting configuration…</LoadingStatus>}
            >
              <LazyPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      );
    }

    render(<Harness />);

    const retryButton = await screen.findByRole('button', { name: 'Try again' });
    const wrapper = retryButton.closest<HTMLElement>('[tabindex="-1"]');
    expect(wrapper).not.toBeNull();

    retryButton.focus();
    await user.keyboard('{Enter}');

    // During Suspense fallback, focus stays anchored on the persistent wrapper (never document.body).
    expect(screen.getByRole('status')).toHaveTextContent('Loading subsetting configuration…');
    expect(document.activeElement).toBe(wrapper);
    expect(document.activeElement).not.toBe(document.body);

    // Resolve the lazy chunk and confirm focus hands off to the first interactive control inside.
    await act(() => {
      resolveChunk?.({
        default: function RecoveredSubsettingBody() {
          return (
            <div>
              <h4>Target tables</h4>
              <button type="button">Add target table</button>
              <button type="button">Estimate volume</button>
            </div>
          );
        },
      });
      return Promise.resolve();
    });

    const addButton = await screen.findByRole('button', { name: 'Add target table' });
    await waitFor(() => {
      expect(document.activeElement).toBe(addButton);
    });

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Estimate volume' }));
  });

  it('does not steal focus if the user moves focus away during async Suspense loading', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let resolveChunk: ((mod: { default: ComponentType }) => void) | null = null;
    let shouldFail = true;

    const createLazyPanel = () =>
      lazy(() => {
        if (shouldFail) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: SlowPanel.js'),
          );
        }
        return new Promise<{ default: ComponentType }>((resolve) => {
          resolveChunk = resolve;
        });
      });

    function Harness() {
      const [LazyPanel, setLazyPanel] = useState(() => createLazyPanel());
      return (
        <div>
          <button type="button">Outside navigation</button>
          <ErrorBoundary
            title="Unable to load panel."
            onReset={() => {
              shouldFail = false;
              setLazyPanel(() => createLazyPanel());
            }}
          >
            <Suspense fallback={<LoadingStatus as="p">Loading panel…</LoadingStatus>}>
              <LazyPanel />
            </Suspense>
          </ErrorBoundary>
        </div>
      );
    }

    render(<Harness />);

    const retryButton = await screen.findByRole('button', { name: 'Try again' });
    retryButton.focus();
    await user.keyboard('{Enter}');

    expect(screen.getByRole('status')).toHaveTextContent('Loading panel…');

    // User intentionally moves focus to an outside control while the chunk is still loading.
    const outsideButton = screen.getByRole('button', { name: 'Outside navigation' });
    outsideButton.focus();
    expect(document.activeElement).toBe(outsideButton);

    await act(() => {
      resolveChunk?.({
        default: function LoadedPanel() {
          return <button type="button">Loaded panel action</button>;
        },
      });
      return Promise.resolve();
    });

    await screen.findByRole('button', { name: 'Loaded panel action' });
    expect(document.activeElement).toBe(outsideButton);
  });

  it('hands off focus to recoveryFocusRef when connected and focusable, and falls back to the container otherwise', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    function Harness({ disableTarget = false }: { disableTarget?: boolean }) {
      const [shouldThrow, setShouldThrow] = useState(true);
      const targetRef = useRef<HTMLButtonElement | null>(null);
      return (
        <div>
          <button ref={targetRef} type="button" disabled={disableTarget}>
            Semantic recovery target
          </button>
          <ErrorBoundary
            title="Unable to display section."
            recoveryFocusRef={targetRef}
            onReset={() => setShouldThrow(false)}
          >
            <ThrowingChild shouldThrow={shouldThrow} />
          </ErrorBoundary>
        </div>
      );
    }

    const { unmount } = render(<Harness />);
    const retryButton = screen.getByRole('button', { name: 'Try again' });
    retryButton.focus();
    await user.keyboard('{Enter}');

    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Semantic recovery target' }),
    );
    unmount();

    // When recoveryFocusRef is disabled, fall back to the persistent boundary container.
    render(<Harness disableTarget />);
    const retryButton2 = screen.getByRole('button', { name: 'Try again' });
    const wrapper2 = retryButton2.closest<HTMLElement>('[tabindex="-1"]');
    retryButton2.focus();
    await user.keyboard('{Enter}');

    expect(document.activeElement).toBe(wrapper2);
  });

  it('does not steal focus when Try again is triggered while focus is outside the boundary', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    function Harness() {
      const [shouldThrow, setShouldThrow] = useState(true);
      return (
        <div>
          <button type="button">Unrelated toolbar control</button>
          <ErrorBoundary title="Unable to display section." onReset={() => setShouldThrow(false)}>
            <ThrowingChild shouldThrow={shouldThrow} />
          </ErrorBoundary>
        </div>
      );
    }

    render(<Harness />);

    const outsideButton = screen.getByRole('button', { name: 'Unrelated toolbar control' });
    outsideButton.focus();
    expect(document.activeElement).toBe(outsideButton);

    // Programmatic click while activeElement remains on the unrelated outside control.
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(screen.getByText('Recovered content')).toBeInTheDocument();
    expect(document.activeElement).toBe(outsideButton);
  });

  it('disconnects the recovery observer after its bounded timeout when recovered content has no focusable descendants', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();

    try {
      function Harness() {
        const [shouldThrow, setShouldThrow] = useState(true);
        const [showLateControl, setShowLateControl] = useState(false);
        return (
          <div>
            <ErrorBoundary
              title="Unable to display static section."
              onReset={() => setShouldThrow(false)}
            >
              {shouldThrow ? (
                <ThrowingChild shouldThrow />
              ) : (
                <div>
                  <p>Recovered static content</p>
                  {showLateControl && <button type="button">Late action</button>}
                </div>
              )}
            </ErrorBoundary>
            <button type="button" onClick={() => setShowLateControl(true)}>
              Append late control
            </button>
          </div>
        );
      }

      render(<Harness />);

      const retryButton = screen.getByRole('button', { name: 'Try again' });
      const wrapper = retryButton.closest<HTMLElement>('[tabindex="-1"]');
      expect(wrapper).not.toBeNull();

      retryButton.focus();
      fireEvent.click(retryButton);

      expect(screen.getByText('Recovered static content')).toBeInTheDocument();
      expect(document.activeElement).toBe(wrapper);

      // Advance past the bounded recovery observer timeout while focus remains on the wrapper.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });

      // Later DOM mutations inside the boundary must not hijack focus once the observer has stopped.
      fireEvent.click(screen.getByRole('button', { name: 'Append late control' }));
      expect(screen.getByRole('button', { name: 'Late action' })).toBeInTheDocument();
      expect(document.activeElement).toBe(wrapper);
    } finally {
      vi.useRealTimers();
    }
  });
});
