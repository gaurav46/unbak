import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { QueryErrorBanner } from './QueryErrorBanner';

describe('QueryErrorBanner', () => {
  it('renders an accessible alert with title, error message, and working Retry button', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    render(
      <QueryErrorBanner
        error={new Error('The server did not respond. Your session is still active.')}
        title="Unable to load source connections."
        onRetry={onRetry}
      />,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Unable to load source connections.');
    expect(alert).toHaveTextContent('The server did not respond. Your session is still active.');

    const retryButton = screen.getByRole('button', { name: 'Retry' });
    expect(retryButton).toBeEnabled();
    await user.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('disables the button and shows Retrying… while refetching', () => {
    render(
      <QueryErrorBanner
        error={new Error('Service unavailable')}
        title="Unable to load pipelines."
        onRetry={vi.fn()}
        isRetrying
      />,
    );

    const button = screen.getByRole('button', { name: 'Retrying…' });
    expect(button).toBeDisabled();
  });
});
