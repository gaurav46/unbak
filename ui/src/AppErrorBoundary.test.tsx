import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

let crashMode: 'none' | 'render' | 'chunk' = 'none';

vi.mock('./screens/PipelinesRunsScreen', () => ({
  PipelinesRunsScreen: () => {
    if (crashMode === 'render') {
      throw new Error('Simulated Pipelines render crash');
    }
    if (crashMode === 'chunk') {
      throw new TypeError(
        'Failed to fetch dynamically imported module: PipelinesRunsScreen-abc123.js',
      );
    }
    return <div>Pipelines screen loaded</div>;
  },
}));

import { renderAppAs } from './test/renderApp';

describe('App screen-level ErrorBoundary', () => {
  afterEach(() => {
    crashMode = 'none';
    vi.restoreAllMocks();
  });

  it('catches a screen render exception inside AppShell, preserves the session, and recovers on Try again or screen switch', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();
    crashMode = 'render';

    renderAppAs('casey.admin', 'pipelines');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Unable to display Pipelines & Runs.');
    expect(alert).toHaveTextContent('Your session is still active.');
    // User stays signed in and navigation rail remains usable.
    expect(screen.getByText('casey.admin')).toBeInTheDocument();

    // Clicking Try again recovers when the error clears.
    crashMode = 'none';
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Pipelines screen loaded')).toBeInTheDocument();
  });

  it('catches a chunk load failure during screen switching and resets when switching back to another screen', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    renderAppAs('casey.admin', 'connections');
    expect(await screen.findByText('Source Connections')).toBeInTheDocument();

    crashMode = 'chunk';
    await user.click(screen.getByRole('button', { name: /Pipelines/i }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Unable to display Pipelines & Runs.');
    expect(alert).toHaveTextContent('A console view could not be loaded.');
    expect(screen.getByText('casey.admin')).toBeInTheDocument();

    // Switching to another screen automatically resets the keyed ErrorBoundary.
    await user.click(screen.getByRole('button', { name: /Connections/i }));
    expect(await screen.findByText('Source Connections')).toBeInTheDocument();
    expect(screen.queryByText('Unable to display Pipelines & Runs.')).not.toBeInTheDocument();
  });
});
