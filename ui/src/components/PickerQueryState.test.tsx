import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PickerQueryState, QueryBackedSelect } from './PickerQueryState';

describe('PickerQueryState', () => {
  it('renders LoadingStatus with role="status" and suppresses error, fallback, empty, and children while loading', () => {
    render(
      <PickerQueryState
        isLoading
        error={new Error('should not show')}
        isEmpty
        loadingLabel="Loading pipelines…"
        emptyContent={<p>No pipelines yet</p>}
        fallbackContent={<input aria-label="Fallback input" />}
      >
        <p>Ready picker</p>
      </PickerQueryState>,
    );

    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Loading pipelines…');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Fallback input')).not.toBeInTheDocument();
    expect(screen.queryByText('No pipelines yet')).not.toBeInTheDocument();
    expect(screen.queryByText('Ready picker')).not.toBeInTheDocument();
  });

  it('renders compact QueryErrorBanner with Retry when error is present and suppresses empty and children', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    render(
      <PickerQueryState
        isLoading={false}
        error={new Error('Backend unavailable')}
        isEmpty
        onRetry={onRetry}
        errorTitle="Could not load pipelines"
        emptyContent={<p>No pipelines yet</p>}
      >
        <p>Ready picker</p>
      </PickerQueryState>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Could not load pipelines');
    expect(alert).toHaveTextContent('Backend unavailable');
    expect(screen.queryByText('No pipelines yet')).not.toBeInTheDocument();
    expect(screen.queryByText('Ready picker')).not.toBeInTheDocument();

    const retryButton = screen.getByRole('button', { name: 'Retry' });
    await user.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders fallbackContent alongside the error banner when provided and disables Retry while isFetching', () => {
    render(
      <PickerQueryState
        isLoading={false}
        error={new Error('Timeout')}
        isFetching
        onRetry={vi.fn()}
        errorTitle="Could not load secrets"
        fallbackContent={<input aria-label="Preserved secret UUID" defaultValue="sec-123" />}
      >
        <p>Ready picker</p>
      </PickerQueryState>,
    );

    expect(screen.getByLabelText('Preserved secret UUID')).toHaveValue('sec-123');
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load secrets');
    const retryingButton = screen.getByRole('button', { name: 'Retrying…' });
    expect(retryingButton).toHaveAttribute('aria-disabled', 'true');
    expect(retryingButton).toHaveAttribute('aria-busy', 'true');
    expect(retryingButton).not.toBeDisabled();
    expect(screen.queryByText('Ready picker')).not.toBeInTheDocument();
  });

  it('renders emptyContent only when !isLoading && !error && isEmpty', () => {
    render(
      <PickerQueryState
        isLoading={false}
        isEmpty
        emptyContent={<p>No pipelines configured yet.</p>}
      >
        <p>Ready picker</p>
      </PickerQueryState>,
    );

    expect(screen.getByText('No pipelines configured yet.')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('Ready picker')).not.toBeInTheDocument();
  });

  it('renders children when ready', () => {
    render(
      <PickerQueryState
        isLoading={false}
        isEmpty={false}
        emptyContent={<p>No pipelines configured yet.</p>}
      >
        <p>Ready picker</p>
      </PickerQueryState>,
    );

    expect(screen.getByText('Ready picker')).toBeInTheDocument();
    expect(screen.queryByText('No pipelines configured yet.')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('QueryBackedSelect', () => {
  it('renders loading, error with Retry, and Select states cleanly', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const { rerender } = render(
      <QueryBackedSelect
        aria-label="Signing secret"
        isLoading
        loadingLabel="Loading signing secrets…"
      >
        <option value="">None</option>
      </QueryBackedSelect>,
    );

    expect(screen.getByRole('status')).toHaveTextContent('Loading signing secrets…');
    expect(screen.queryByLabelText('Signing secret')).not.toBeInTheDocument();

    rerender(
      <QueryBackedSelect
        aria-label="Signing secret"
        isLoading={false}
        error={new Error('Key service down')}
        onRetry={onRetry}
        errorTitle="Could not load signing secrets"
      >
        <option value="">None</option>
      </QueryBackedSelect>,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load signing secrets');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <QueryBackedSelect
        aria-label="Signing secret"
        isLoading={false}
        value="sec-1"
        onChange={vi.fn()}
      >
        <option value="">None</option>
        <option value="sec-1">prod-hmac (v1)</option>
      </QueryBackedSelect>,
    );

    expect(screen.getByLabelText('Signing secret')).toHaveValue('sec-1');
  });
});
