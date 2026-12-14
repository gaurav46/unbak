import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { AsyncSection } from './AsyncSection';

describe('AsyncSection', () => {
  it('renders LoadingStatus with role="status" and suppresses error, empty, and children while loading', () => {
    render(
      <AsyncSection
        isLoading
        error={new Error('should not show')}
        isEmpty
        loadingLabel="Loading pipelines…"
        empty={<p>Empty fallback</p>}
      >
        <p>Loaded body</p>
      </AsyncSection>,
    );

    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Loading pipelines…');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('Empty fallback')).not.toBeInTheDocument();
    expect(screen.queryByText('Loaded body')).not.toBeInTheDocument();
  });

  it('renders QueryErrorBanner with Retry when error is present and suppresses empty and children', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    render(
      <AsyncSection
        isLoading={false}
        error={new Error('Gateway timeout')}
        isEmpty
        onRetry={onRetry}
        errorTitle="Unable to load snapshots."
        empty={<p>Empty fallback</p>}
      >
        <p>Loaded body</p>
      </AsyncSection>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Unable to load snapshots.');
    expect(alert).toHaveTextContent('Gateway timeout');
    expect(screen.queryByText('Empty fallback')).not.toBeInTheDocument();
    expect(screen.queryByText('Loaded body')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders empty slot only when !isLoading && !error && isEmpty', () => {
    render(
      <AsyncSection isLoading={false} isEmpty empty={<p>No items yet</p>}>
        <p>Loaded body</p>
      </AsyncSection>,
    );

    expect(screen.getByText('No items yet')).toBeInTheDocument();
    expect(screen.queryByText('Loaded body')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renders children when !isLoading && !error && !isEmpty', () => {
    render(
      <AsyncSection isLoading={false} isEmpty={false} empty={<p>No items yet</p>}>
        <p>Loaded body</p>
      </AsyncSection>,
    );

    expect(screen.getByText('Loaded body')).toBeInTheDocument();
    expect(screen.queryByText('No items yet')).not.toBeInTheDocument();
  });

  it('supports custom loadingContent and errorContent overrides', () => {
    const { rerender } = render(
      <AsyncSection
        isLoading
        loadingContent={<div role="status">Custom spinner</div>}
        errorContent={<p>Custom inline error</p>}
      >
        <p>Loaded body</p>
      </AsyncSection>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Custom spinner');

    rerender(
      <AsyncSection
        isLoading={false}
        error={new Error('failed')}
        errorContent={<p>Custom inline error</p>}
      >
        <p>Loaded body</p>
      </AsyncSection>,
    );
    expect(screen.getByText('Custom inline error')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
