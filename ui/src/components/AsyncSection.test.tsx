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

  it('omits the Retry button in QueryErrorBanner when onRetry is not provided', () => {
    render(
      <AsyncSection
        isLoading={false}
        error={new Error('Unable to parse response')}
        errorTitle="Unable to load snapshots."
      >
        <p>Loaded body</p>
      </AsyncSection>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Unable to load snapshots.');
    expect(alert).toHaveTextContent('Unable to parse response');
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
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

  it('renders structured skeleton presets for cards, table, list, and compact variants', () => {
    const { container, rerender } = render(
      <AsyncSection
        isLoading
        loadingVariant="cards"
        loadingCount={4}
        loadingLabel="Loading pipelines…"
      >
        <p>Loaded body</p>
      </AsyncSection>,
    );

    let status = screen.getByRole('status');
    expect(status).toHaveTextContent('Loading pipelines…');
    expect(container.querySelectorAll('.min-h-\\[188px\\]')).toHaveLength(4);
    expect(container.querySelector('[aria-hidden="true"]')).toBeInTheDocument();

    rerender(
      <AsyncSection isLoading loadingVariant="table" loadingCount={6} loadingLabel="Loading runs…">
        <p>Loaded body</p>
      </AsyncSection>,
    );
    status = screen.getByRole('status');
    expect(status).toHaveTextContent('Loading runs…');
    expect(container.querySelectorAll('.min-h-\\[52px\\]')).toHaveLength(6);

    rerender(
      <AsyncSection
        isLoading
        loadingVariant="list"
        loadingCount={3}
        loadingLabel="Loading alert channels…"
      >
        <p>Loaded body</p>
      </AsyncSection>,
    );
    status = screen.getByRole('status');
    expect(status).toHaveTextContent('Loading alert channels…');
    expect(container.querySelectorAll('.min-h-\\[72px\\]')).toHaveLength(3);

    rerender(
      <AsyncSection
        isLoading
        loadingVariant="compact"
        loadingCount={5}
        loadingLabel="Loading catalog tree…"
      >
        <p>Loaded body</p>
      </AsyncSection>,
    );
    status = screen.getByRole('status');
    expect(status).toHaveTextContent('Loading catalog tree…');
    expect(container.querySelectorAll('.min-h-\\[40px\\]')).toHaveLength(5);
  });

  it('forwards errorTestId and errorCompact to QueryErrorBanner', () => {
    render(
      <AsyncSection
        isLoading={false}
        error={new Error('Snapshot service timeout')}
        errorTitle="Unable to load snapshots"
        errorTestId="custom-error-banner"
        errorCompact
      >
        <p>Loaded body</p>
      </AsyncSection>,
    );

    const banner = screen.getByTestId('custom-error-banner');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent('Unable to load snapshots');
    expect(banner).toHaveTextContent('Snapshot service timeout');
    expect(banner.className).toContain('px-3.5');
  });
});
