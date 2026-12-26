import { useRef, useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { PqcKeySummary } from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { PqcKeyStatusBanner } from './PqcKeyStatusBanner';

const SAMPLE_KEM_KEY: PqcKeySummary = {
  active: true,
  algorithm: 'ML-KEM-768',
  created_at: '2026-12-01T00:00:00Z',
  fingerprint_sha256: '0123456789abcdef0123456789abcdef',
  key_id: 'kem-2026-01',
  public_key_b64: 'AAAA',
  purpose: 'credential_kem',
  standard: 'FIPS 203',
};

describe('PqcKeyStatusBanner', () => {
  it('renders SecureContextBanner when Web Crypto is unavailable', () => {
    render(
      <LiveAnnouncerProvider>
        <PqcKeyStatusBanner
          ariaLabel="Activation security status"
          webCryptoAvailable={false}
          isError={false}
          error={null}
          isRetrying={false}
          onRetry={vi.fn()}
          readyLabel="Encrypted ready"
          loadingLabel="Preparing encrypted submission…"
        />
      </LiveAnnouncerProvider>,
    );

    const region = screen.getByRole('region', { name: 'Activation security status' });
    expect(region).toHaveClass('bg-amber-50');
    expect(within(region).getByRole('alert')).toHaveTextContent(/secure connection required/i);
  });

  it('renders neutral connecting state while the server key is loading', () => {
    render(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable={true}
        isError={false}
        error={null}
        isRetrying={false}
        onRetry={vi.fn()}
        readyLabel="Encrypted ready"
        loadingLabel="Preparing encrypted submission…"
      />,
    );

    const region = screen.getByRole('region', { name: 'Activation security status' });
    expect(region).toHaveClass('bg-slate-50');
    expect(within(region).getByRole('status')).toHaveTextContent(/connecting to unbak-server…/i);
    expect(region).toHaveTextContent(/preparing encrypted submission…/i);
  });

  it('renders rose Server unreachable alert with Retry button and disables it while retrying', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    const { rerender } = render(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable={true}
        isError={true}
        error={new Error('Cannot reach unbak-server to fetch the encryption key.')}
        isRetrying={false}
        onRetry={onRetry}
        readyLabel="Encrypted ready"
        loadingLabel="Preparing encrypted submission…"
      />,
    );

    const region = screen.getByRole('region', { name: 'Activation security status' });
    expect(region).toHaveClass('bg-rose-50');
    const alert = within(region).getByRole('alert');
    expect(alert).toHaveTextContent(/server unreachable/i);
    expect(
      within(alert).getByText('Cannot reach unbak-server to fetch the encryption key.'),
    ).toHaveClass('wrap-break-word');
    const retryBtn = within(region).getByRole('button', { name: /^retry$/i });
    expect(retryBtn).toBeEnabled();
    await user.click(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable={true}
        isError={true}
        error={new Error('Cannot reach unbak-server to fetch the encryption key.')}
        isRetrying={true}
        onRetry={onRetry}
        readyLabel="Encrypted ready"
        loadingLabel="Preparing encrypted submission…"
      />,
    );

    expect(within(region).getByRole('button', { name: /retrying…/i })).toBeDisabled();
  });

  it('omits Security details toggle by default when showSecurityDetails is not set', () => {
    render(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable={true}
        isError={false}
        error={null}
        isRetrying={false}
        kemKey={SAMPLE_KEM_KEY}
        onRetry={vi.fn()}
        readyLabel="Password encrypted with ML-KEM-768 before leaving your browser."
        loadingLabel="Preparing encrypted account activation…"
      />,
    );

    const region = screen.getByRole('region', { name: 'Activation security status' });
    expect(region).toHaveClass('bg-emerald-50');
    expect(region).toHaveTextContent(
      /password encrypted with ML-KEM-768 before leaving your browser/i,
    );
    expect(
      within(region).queryByRole('button', { name: /security details/i }),
    ).not.toBeInTheDocument();
  });

  it('renders active emerald banner with focusable expandable Security details when enabled', async () => {
    const user = userEvent.setup();

    render(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable={true}
        isError={false}
        error={null}
        isRetrying={false}
        kemKey={SAMPLE_KEM_KEY}
        onRetry={vi.fn()}
        readyLabel="Encrypted sign-in active"
        loadingLabel="Preparing encrypted sign-in…"
        showSecurityDetails
        detailsId="activation-security-details"
      />,
    );

    const region = screen.getByRole('region', { name: 'Activation security status' });
    expect(region).toHaveClass('bg-emerald-50');
    expect(region).toHaveTextContent(/encrypted sign-in active/i);
    expect(region).not.toHaveTextContent(/kem-2026-01/);

    const detailsToggle = within(region).getByRole('button', { name: /security details/i });
    expect(detailsToggle).toHaveClass('focus-ring-visible');
    expect(detailsToggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(detailsToggle);
    expect(detailsToggle).toHaveAttribute('aria-expanded', 'true');
    expect(detailsToggle).toHaveAttribute('aria-controls', 'activation-security-details');
    expect(region).toHaveTextContent(/ML-KEM-768 \+ ML-DSA-65/);
    expect(region).toHaveTextContent(/kem-2026-01/);
  });

  it('keeps a persistent polite role="status" node across connecting, error, and ready states without duplicating alerts', () => {
    const { rerender } = render(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable={true}
        isError={false}
        error={null}
        isRetrying={false}
        onRetry={vi.fn()}
        readyLabel="Encrypted ready"
        loadingLabel="Preparing encrypted submission…"
      />,
    );

    const region = screen.getByRole('region', { name: 'Activation security status' });
    const statusNode = within(region).getByRole('status');
    expect(statusNode).toHaveAttribute('aria-live', 'polite');
    expect(statusNode).toHaveAttribute('aria-atomic', 'true');
    expect(statusNode).toHaveTextContent(/connecting to unbak-server…/i);
    expect(statusNode).toHaveTextContent(/preparing encrypted submission…/i);

    rerender(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable={true}
        isError={true}
        error={new Error('Cannot reach unbak-server to fetch the encryption key.')}
        isRetrying={false}
        onRetry={vi.fn()}
        readyLabel="Encrypted ready"
        loadingLabel="Preparing encrypted submission…"
      />,
    );

    expect(within(region).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    expect(within(region).getByRole('status')).toBe(statusNode);
    expect(statusNode).toHaveTextContent('');

    rerender(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable={true}
        isError={false}
        error={null}
        isRetrying={false}
        kemKey={SAMPLE_KEM_KEY}
        onRetry={vi.fn()}
        readyLabel="Encrypted ready"
        loadingLabel="Preparing encrypted submission…"
      />,
    );

    expect(within(region).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(region).getByRole('status')).toBe(statusNode);
    expect(statusNode).toHaveAttribute('aria-live', 'polite');
    expect(statusNode).toHaveAttribute('aria-atomic', 'true');
    expect(statusNode).toHaveTextContent(/^encrypted ready$/i);
  });

  it('restores focus to retryReturnFocusRef or retryFallbackRef on recovery and preserves focus when retry fails', async () => {
    const user = userEvent.setup();

    function RetryHarness({
      showInput = true,
      succeedOnRetry = true,
      fallbackToMainContent = true,
    }: {
      showInput?: boolean;
      succeedOnRetry?: boolean;
      fallbackToMainContent?: boolean;
    }) {
      const [isError, setIsError] = useState(true);
      const inputRef = useRef<HTMLInputElement | null>(null);
      const fallbackRef = useRef<HTMLDivElement | null>(null);

      return (
        <div>
          <div id="main-content" tabIndex={-1}>
            Main content
          </div>
          <div ref={fallbackRef} tabIndex={-1} data-testid="fallback-target">
            <PqcKeyStatusBanner
              ariaLabel="Activation security status"
              webCryptoAvailable={true}
              isError={isError}
              error={
                isError ? new Error('Cannot reach unbak-server to fetch the encryption key.') : null
              }
              isRetrying={false}
              kemKey={isError ? undefined : SAMPLE_KEM_KEY}
              onRetry={() => {
                if (succeedOnRetry) {
                  setIsError(false);
                }
              }}
              readyLabel="Encrypted ready"
              loadingLabel="Preparing encrypted submission…"
              retryReturnFocusRef={inputRef}
              retryFallbackRef={
                showInput ? fallbackRef : fallbackToMainContent ? fallbackRef : undefined
              }
              fallbackToMainContent={fallbackToMainContent}
            />
            {showInput && <input ref={inputRef} aria-label="Target field" />}
          </div>
        </div>
      );
    }

    // Failed retry keeps error active and does not steal focus from Retry button.
    const { unmount } = render(<RetryHarness succeedOnRetry={false} />);
    const failedRetryBtn = screen.getByRole('button', { name: /^retry$/i });
    await user.click(failedRetryBtn);
    expect(failedRetryBtn).toHaveFocus();
    expect(screen.getByLabelText('Target field')).not.toHaveFocus();
    unmount();

    // Successful retry moves focus to retryReturnFocusRef.
    const second = render(<RetryHarness showInput={true} succeedOnRetry={true} />);
    await user.click(screen.getByRole('button', { name: /^retry$/i }));
    expect(screen.getByLabelText('Target field')).toHaveFocus();
    second.unmount();

    // When retryReturnFocusRef is unmounted, falls back to retryFallbackRef.
    const third = render(<RetryHarness showInput={false} succeedOnRetry={true} />);
    await user.click(screen.getByRole('button', { name: /^retry$/i }));
    expect(screen.getByTestId('fallback-target')).toHaveFocus();
    third.unmount();

    // When fallbackToMainContent={false} and no dialog-local target is mounted, focus never escapes to #main-content.
    const fourth = render(
      <RetryHarness showInput={false} succeedOnRetry={true} fallbackToMainContent={false} />,
    );
    await user.click(screen.getByRole('button', { name: /^retry$/i }));
    expect(document.getElementById('main-content')).not.toHaveFocus();
    fourth.unmount();
  });
});
