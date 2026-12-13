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

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Recovered content')).toBeInTheDocument();
  });

  it('shows chunk-load recovery messaging when a dynamic import fails', () => {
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
    expect(alert).toHaveTextContent('A console view could not be loaded.');
    expect(alert).toHaveTextContent('Your session is still active.');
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
