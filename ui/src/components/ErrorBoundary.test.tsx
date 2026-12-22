import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from './ErrorBoundary';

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
});
