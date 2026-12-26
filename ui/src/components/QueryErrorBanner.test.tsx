import { useRef, useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ModalDialog } from './ModalDialog';
import { QueryErrorBanner } from './QueryErrorBanner';
import { SlideOverDrawer } from './SlideOverDrawer';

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
    expect(retryButton).not.toHaveAttribute('aria-disabled');
    expect(retryButton).not.toHaveAttribute('aria-busy');
    await user.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('uses aria-disabled and aria-busy while refetching, keeps focus on Retry, and blocks duplicate activations', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    function RetryHarness() {
      const [isRetrying, setIsRetrying] = useState(false);

      return (
        <QueryErrorBanner
          error={new Error('Service unavailable')}
          title="Unable to load pipelines."
          isRetrying={isRetrying}
          onRetry={() => {
            onRetry();
            setIsRetrying(true);
          }}
        />
      );
    }

    render(<RetryHarness />);

    const retryButton = screen.getByRole('button', { name: 'Retry' });
    retryButton.focus();
    expect(document.activeElement).toBe(retryButton);

    await user.keyboard('{Enter}');
    expect(onRetry).toHaveBeenCalledTimes(1);

    const retryingButton = screen.getByRole('button', { name: 'Retrying…' });
    expect(retryingButton).toBe(retryButton);
    expect(retryingButton).not.toBeDisabled();
    expect(retryingButton).toHaveAttribute('aria-disabled', 'true');
    expect(retryingButton).toHaveAttribute('aria-busy', 'true');
    expect(retryingButton).toHaveClass(
      'aria-disabled:cursor-not-allowed',
      'aria-disabled:opacity-50',
    );
    expect(document.activeElement).toBe(retryingButton);

    // Clicking, pressing Enter, or pressing Space while retrying does not invoke onRetry again.
    await user.click(retryingButton);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(retryingButton);
  });

  it('restores focus to returnFocusRef or #main-content when unmounting after retry outside a modal', async () => {
    const user = userEvent.setup();

    function PageBannerHarness({ useReturnRef }: { useReturnRef: boolean }) {
      const [showError, setShowError] = useState(true);
      const headingRef = useRef<HTMLHeadingElement | null>(null);

      return (
        <main id="main-content" tabIndex={-1}>
          <h1 ref={headingRef} tabIndex={-1}>
            Pipelines
          </h1>
          {showError && (
            <QueryErrorBanner
              error={new Error('Timeout')}
              title="Unable to load pipelines."
              returnFocusRef={useReturnRef ? headingRef : undefined}
              onRetry={() => setShowError(false)}
            />
          )}
        </main>
      );
    }

    const withReturnRef = render(<PageBannerHarness useReturnRef />);
    const retryBtn = screen.getByRole('button', { name: 'Retry' });
    retryBtn.focus();
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Pipelines' }));
    withReturnRef.unmount();

    render(<PageBannerHarness useReturnRef={false} />);
    const fallbackRetryBtn = screen.getByRole('button', { name: 'Retry' });
    fallbackRetryBtn.focus();
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(document.getElementById('main-content'));
  });

  it('restores focus inside ModalDialog and SlideOverDrawer on unmount after retry without escaping to #main-content', async () => {
    const user = userEvent.setup();

    function ModalRetryHarness({
      useDrawer = false,
      useReturnRef = false,
    }: {
      useDrawer?: boolean;
      useReturnRef?: boolean;
    }) {
      const [showError, setShowError] = useState(true);
      const closeBtnRef = useRef<HTMLButtonElement | null>(null);
      const customTargetRef = useRef<HTMLButtonElement | null>(null);

      const content = (
        <>
          <h2 id="retry-modal-title">Retry Modal</h2>
          <button ref={closeBtnRef} type="button">
            Close
          </button>
          <button ref={customTargetRef} type="button">
            Loaded Action
          </button>
          {showError && (
            <QueryErrorBanner
              error={new Error('Upstream timeout')}
              title="Unable to load details."
              returnFocusRef={useReturnRef ? customTargetRef : undefined}
              onRetry={() => setShowError(false)}
            />
          )}
        </>
      );

      return (
        <main id="main-content" tabIndex={-1}>
          {useDrawer ? (
            <SlideOverDrawer
              open
              onClose={() => {}}
              labelledBy="retry-modal-title"
              initialFocusRef={closeBtnRef}
            >
              {content}
            </SlideOverDrawer>
          ) : (
            <ModalDialog
              open
              onClose={() => {}}
              labelledBy="retry-modal-title"
              initialFocusRef={closeBtnRef}
            >
              {content}
            </ModalDialog>
          )}
        </main>
      );
    }

    const modalDefault = render(<ModalRetryHarness />);
    const modalRetry = screen.getByRole('button', { name: 'Retry' });
    modalRetry.focus();
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).not.toBe(document.getElementById('main-content'));
    modalDefault.unmount();

    const drawerWithReturnRef = render(<ModalRetryHarness useDrawer useReturnRef />);
    const drawerRetry = screen.getByRole('button', { name: 'Retry' });
    drawerRetry.focus();
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Loaded Action' }));
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).not.toBe(document.getElementById('main-content'));
    drawerWithReturnRef.unmount();
  });

  it('supports compact warning tone with amber styling and working Retry button', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    render(
      <QueryErrorBanner
        tone="warning"
        compact
        testId="warning-banner"
        error={new Error('Pipeline API timed out')}
        title="Could not verify pipeline drift gates."
        onRetry={onRetry}
      />,
    );

    const alert = screen.getByTestId('warning-banner');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert.className).toContain('bg-amber-50');
    expect(alert).toHaveTextContent('Could not verify pipeline drift gates.');
    expect(alert).toHaveTextContent('Pipeline API timed out');

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('omits the Retry button when onRetry is undefined and forwards optional id', () => {
    render(
      <QueryErrorBanner
        id="secret-lookup-error"
        compact
        error={new Error('Lookup failed')}
        title="Could not load secrets"
      />,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('id', 'secret-lookup-error');
    expect(alert).toHaveTextContent('Could not load secrets');
    expect(alert).toHaveTextContent('Lookup failed');
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
  });
});
